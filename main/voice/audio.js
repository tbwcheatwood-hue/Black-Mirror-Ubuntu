'use strict';
/**
 * Local voice helpers: sentence chunking, local OpenAI-compatible TTS
 * (/v1/audio/speech) and STT (/v1/audio/transcriptions), plus llama-server
 * voice discovery via GET /props.
 *
 * This module is plain Node and never touches external services by itself.
 * Callers pass (or tests mock) fetchImpl; no audio hardware is accessed here.
 */
const VOICE_DEFAULTS = Object.freeze({
  enabled: true,
  ttsUrl: 'http://127.0.0.1:8084',
  ttsModel: 'tts',
  ttsVoice: '',
  ttsSpeed: 1.0,
  sttUrl: 'http://127.0.0.1:8085',
  sttModel: 'whisper',
  sttLanguage: '',
  autoSpeak: false,
  pttHotkey: 'Ctrl+Shift+Space'
});

const MIN_SPEED = 0.25;
const MAX_SPEED = 4.0;
const MAX_CHUNK_CHARS = 320;
const AUDIO_FORMATS = new Set(['wav', 'pcm', 'mp3', 'opus', 'flac', 'aac']);

function clampSpeed(value, fallback = 1.0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, Math.round(n * 100) / 100));
}

function normalizeHttpUrl(raw, { label = 'Endpoint URL', allowEmpty = false, fallback = '' } = {}) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) {
    if (allowEmpty) return fallback;
    return fallback;
  }
  let parsed;
  try { parsed = new URL(text); } catch (_) {
    throw new Error(`${label} must start with http:// or https://`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must start with http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials`);
  }
  return text.replace(/\/+$/, '');
}

/** Normalize persisted voice settings without throwing on malformed old values. */
function normalizeVoiceConfig(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const urlOrFallback = (value, fallback, label) => {
    try {
      const normalized = normalizeHttpUrl(value, { label, allowEmpty: true, fallback });
      return normalized || fallback;
    } catch (_) {
      return fallback;
    }
  };
  const str = (value, fallback, max = 512) => {
    if (value === undefined || value === null) return fallback;
    const s = String(value).trim();
    return s ? s.slice(0, max) : '';
  };
  return {
    enabled: raw.enabled === undefined ? VOICE_DEFAULTS.enabled : !!raw.enabled,
    ttsUrl: urlOrFallback(raw.ttsUrl, VOICE_DEFAULTS.ttsUrl, 'TTS endpoint URL'),
    ttsModel: str(raw.ttsModel, VOICE_DEFAULTS.ttsModel, 128) || VOICE_DEFAULTS.ttsModel,
    ttsVoice: str(raw.ttsVoice, '', 128),
    ttsSpeed: clampSpeed(raw.ttsSpeed, VOICE_DEFAULTS.ttsSpeed),
    sttUrl: urlOrFallback(raw.sttUrl, VOICE_DEFAULTS.sttUrl, 'STT endpoint URL'),
    sttModel: str(raw.sttModel, VOICE_DEFAULTS.sttModel, 128) || VOICE_DEFAULTS.sttModel,
    sttLanguage: str(raw.sttLanguage, '', 32),
    autoSpeak: raw.autoSpeak === undefined ? VOICE_DEFAULTS.autoSpeak : !!raw.autoSpeak,
    pttHotkey: str(raw.pttHotkey, VOICE_DEFAULTS.pttHotkey, 64) || VOICE_DEFAULTS.pttHotkey
  };
}

/** `/v1` may be present or omitted on the configured base URL. */
function openAiEndpoint(baseUrl, suffix, label = 'Endpoint URL') {
  const base = normalizeHttpUrl(baseUrl, { label });
  if (!base) throw new Error(`${label} is required`);
  const root = /\/v1$/i.test(base) ? base : `${base}/v1`;
  return `${root}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
}

function propsEndpoint(baseUrl, label = 'TTS endpoint URL') {
  const base = normalizeHttpUrl(baseUrl, { label });
  if (!base) throw new Error(`${label} is required`);
  return `${base.replace(/\/v1$/i, '')}/props`;
}

/**
 * Split text into speech-friendly chunks at sentence and paragraph boundaries.
 * Chunks never exceed maxChars unless a single unbroken token is longer.
 */
function chunkText(text, opts = {}) {
  const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
  if (!raw) return [];
  const maxChars = Math.max(40, Math.min(2000, Math.floor(Number(opts.maxChars) || MAX_CHUNK_CHARS)));
  const paragraphs = raw.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const chunks = [];

  const splitLong = (sentence) => {
    const out = [];
    let rest = sentence.trim();
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf(' ', maxChars);
      if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
  };

  for (const paragraph of paragraphs) {
    const normalized = paragraph.replace(/\s+/g, ' ').trim();
    const sentences = normalized.match(/[^.!?。！？…]+[.!?。！？…]+["')\]]*\s*|[^.!?。！？…]+$/g) || [normalized];
    let current = '';
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;
      if (sentence.length > maxChars) {
        if (current) { chunks.push(current); current = ''; }
        for (const piece of splitLong(sentence)) chunks.push(piece);
        continue;
      }
      const candidate = current ? `${current} ${sentence}` : sentence;
      if (candidate.length > maxChars) {
        if (current) chunks.push(current);
        current = sentence;
      } else {
        current = candidate;
      }
    }
    if (current) chunks.push(current);
  }
  return chunks;
}

const chunkTextBySentence = chunkText;

function createAbort(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const ms = Number(timeoutMs);
  const timer = Number.isFinite(ms) && ms > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, ms)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else {
      onExternalAbort = () => controller.abort();
      try { externalSignal.addEventListener('abort', onExternalAbort, { once: true }); } catch (_) { /* ignore */ }
    }
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (_) { /* ignore */ }
      }
    }
  };
}

function mimeForFormat(format) {
  switch (String(format || '').toLowerCase()) {
    case 'pcm': return 'audio/pcm';
    case 'mp3': return 'audio/mpeg';
    case 'opus': return 'audio/ogg';
    case 'flac': return 'audio/flac';
    case 'aac': return 'audio/aac';
    default: return 'audio/wav';
  }
}

async function responseDetail(res) {
  try {
    const text = await res.text();
    return text ? `: ${text.replace(/\s+/g, ' ').trim().slice(0, 240)}` : '';
  } catch (_) {
    return '';
  }
}

/**
 * POST local /v1/audio/speech and return the raw audio buffer.
 * opts: { ttsUrl, model, voice, speed, responseFormat, timeoutMs, fetchImpl, signal }
 */
async function synthesizeSpeech(text, opts = {}) {
  const input = String(text == null ? '' : text).trim();
  if (!input) throw new Error('Text is required for speech synthesis');
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation available');
  const url = openAiEndpoint(opts.ttsUrl || opts.baseUrl || opts.url || VOICE_DEFAULTS.ttsUrl, '/audio/speech', 'TTS endpoint URL');
  const format = String(opts.responseFormat || opts.format || 'wav').toLowerCase();
  if (!AUDIO_FORMATS.has(format)) throw new Error(`Unsupported TTS response format: ${format}`);
  const model = String(opts.model || opts.ttsModel || 'tts').trim() || 'tts';
  const speed = clampSpeed(opts.speed !== undefined ? opts.speed : opts.ttsSpeed, 1.0);
  const voice = opts.voice !== undefined ? opts.voice : opts.ttsVoice;
  const body = {
    model,
    input,
    speed,
    response_format: format
  };
  if (voice !== undefined && voice !== null && String(voice).trim()) body.voice = String(voice).trim();

  const abort = createAbort(opts.timeoutMs === undefined ? 60000 : opts.timeoutMs, opts.signal);
  let res;
  let audioBuffer;
  let contentType = '';
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: abort.signal
    });
    if (!res || !res.ok) {
      const status = res && res.status ? res.status : 'unknown';
      const detail = res ? await responseDetail(res) : '';
      throw new Error(`TTS endpoint error (HTTP ${status})${detail}`);
    }
    contentType = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
    if (/application\/json/i.test(contentType)) {
      const snippet = await responseDetail(res);
      throw new Error(`TTS endpoint returned JSON instead of audio${snippet}`);
    }
    audioBuffer = Buffer.from(await res.arrayBuffer());
    if (!audioBuffer.length) throw new Error('TTS endpoint returned empty audio');
  } catch (e) {
    if (abort.didTimeout()) throw new Error('TTS request timed out');
    if (e && (e.name === 'AbortError' || /aborted/i.test(e.message || ''))) {
      throw new Error('TTS request was aborted');
    }
    if (/^TTS endpoint/.test(e.message || '') || /TTS endpoint returned/.test(e.message || '')) throw e;
    throw new Error(`TTS request failed: ${e.message}`);
  } finally {
    abort.cleanup();
  }
  const mime = /^audio\//i.test(contentType) ? contentType.split(';')[0].trim().toLowerCase() : mimeForFormat(format);
  return {
    audio: audioBuffer,
    buffer: audioBuffer,
    mime,
    contentType: contentType || mime,
    format,
    bytes: audioBuffer.length,
    url
  };
}

async function toAudioBuffer(audio) {
  if (Buffer.isBuffer(audio)) return audio;
  if (audio instanceof ArrayBuffer) return Buffer.from(audio);
  if (ArrayBuffer.isView(audio)) return Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  if (typeof audio === 'string') {
    let b64 = audio.trim();
    const comma = b64.indexOf(',');
    if (/^data:audio\//i.test(b64) && comma >= 0) b64 = b64.slice(comma + 1);
    b64 = b64.replace(/\s+/g, '');
    if (!b64) return Buffer.alloc(0);
    return Buffer.from(b64, 'base64');
  }
  if (audio && typeof audio.arrayBuffer === 'function') {
    return Buffer.from(await audio.arrayBuffer());
  }
  if (audio && typeof audio === 'object' && audio.data) {
    return toAudioBuffer(audio.data);
  }
  throw new Error('Unsupported audio input type');
}

/**
 * POST multipart audio to local /v1/audio/transcriptions.
 * opts: { sttUrl, model, language, mime, filename, timeoutMs, fetchImpl, signal }
 */
async function transcribeAudio(audio, opts = {}) {
  let buffer;
  try { buffer = await toAudioBuffer(audio); } catch (e) { throw new Error(`Invalid audio input: ${e.message}`); }
  if (!buffer || !buffer.length) throw new Error('Audio data is required for transcription');
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation available');
  const url = openAiEndpoint(opts.sttUrl || opts.baseUrl || opts.url || VOICE_DEFAULTS.sttUrl, '/audio/transcriptions', 'STT endpoint URL');
  let inferredMime = '';
  if (typeof audio === 'string') {
    const m = audio.trim().match(/^data:(audio\/[^;,]+)[;,]/i);
    if (m) inferredMime = m[1].toLowerCase();
  }
  const mime = String(opts.mime || opts.mimeType || inferredMime || 'audio/webm').trim() || 'audio/webm';
  const filename = String(opts.filename || (mime.includes('wav') ? 'audio.wav' : mime.includes('ogg') ? 'audio.ogg' : mime.includes('mp4') ? 'audio.mp4' : 'audio.webm'));
  if (typeof FormData !== 'function' || typeof Blob !== 'function') {
    throw new Error('Multipart audio upload is not supported in this runtime');
  }
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  form.append('model', String(opts.model || opts.sttModel || 'whisper').trim() || 'whisper');
  const language = opts.language !== undefined ? opts.language : opts.sttLanguage;
  if (language !== undefined && language !== null && String(language).trim()) {
    form.append('language', String(language).trim());
  }
  if (opts.prompt) form.append('prompt', String(opts.prompt));

  const abort = createAbort(opts.timeoutMs === undefined ? 120000 : opts.timeoutMs, opts.signal);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      body: form,
      signal: abort.signal
    });
    if (!res || !res.ok) {
      const status = res && res.status ? res.status : 'unknown';
      const detail = res ? await responseDetail(res) : '';
      throw new Error(`STT endpoint error (HTTP ${status})${detail}`);
    }
    const contentType = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
    let text = '';
    if (/application\/json/i.test(contentType)) {
      const data = await res.json();
      text = data && typeof data === 'object'
        ? (data.text ?? data.transcription ?? (data.data && data.data.text) ?? '')
        : data;
    } else {
      const raw = await res.text();
      try {
        const parsed = JSON.parse(raw);
        text = parsed && typeof parsed === 'object'
          ? (parsed.text ?? parsed.transcription ?? (parsed.data && parsed.data.text) ?? '')
          : raw;
      } catch (_) {
        text = raw;
      }
    }
    return {
      text: String(text == null ? '' : text).trim(),
      mime,
      bytes: buffer.length,
      url
    };
  } catch (e) {
    if (abort.didTimeout()) throw new Error('STT request timed out');
    if (e && (e.name === 'AbortError' || /aborted/i.test(e.message || ''))) {
      throw new Error('STT request was aborted');
    }
    if (/^STT endpoint/.test(e.message || '')) throw e;
    throw new Error(`STT request failed: ${e.message}`);
  } finally {
    abort.cleanup();
  }
}

function voiceNamesFrom(value) {
  const out = [];
  const add = (item) => {
    if (item === undefined || item === null) return;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
      return;
    }
    if (typeof item === 'object') {
      const name = item.id ?? item.name ?? item.voice ?? item.speaker ?? item.label;
      if (typeof name === 'string' && name.trim()) out.push(name.trim());
    }
  };
  if (Array.isArray(value)) for (const item of value) add(item);
  else if (typeof value === 'string') {
    for (const part of value.split(',')) add(part);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) add(item);
  }
  return out;
}

/** GET /props on a local llama-server TTS instance and normalize voice names. */
async function discoverVoices(baseUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation available');
  let url;
  try { url = propsEndpoint(baseUrl || opts.ttsUrl || VOICE_DEFAULTS.ttsUrl, 'TTS endpoint URL'); }
  catch (e) {
    if (opts.throwOnError) throw e;
    return { voices: [], defaultVoice: null, source: 'none', error: e.message };
  }
  const abort = createAbort(opts.timeoutMs === undefined ? 8000 : opts.timeoutMs, opts.signal);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: abort.signal });
    if (!res || !res.ok) {
      const status = res && res.status ? res.status : 'unknown';
      const detail = res ? await responseDetail(res) : '';
      throw new Error(`HTTP ${status}${detail}`);
    }
    const data = await res.json();
    const voices = [];
    const push = (item) => {
      for (const name of voiceNamesFrom(item)) voices.push(name);
    };
    if (data && typeof data === 'object') {
      push(data.voices);
      push(data.tts_voices);
      push(data.speakers);
      push(data.available_voices);
      if (data.default_generation_settings && typeof data.default_generation_settings === 'object') {
        push(data.default_generation_settings.voices);
        push(data.default_generation_settings.voice);
      }
      push(data.voice);
      push(data.default_voice);
      push(data.tts_voice);
      if (!voices.length && Array.isArray(data.models)) push(data.models);
    }
    const deduped = [...new Set(voices)];
    let defaultVoice = null;
    if (data && typeof data === 'object') {
      const candidates = [
        data.default_voice,
        data.voice,
        data.tts_voice,
        data.default_generation_settings && data.default_generation_settings.voice
      ];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) { defaultVoice = candidate.trim(); break; }
      }
    }
    if (!defaultVoice && deduped.length) defaultVoice = deduped[0];
    return { voices: deduped, defaultVoice, source: 'props', url };
  } catch (e) {
    const message = abort.didTimeout() ? 'Voice discovery timed out' : (e.message || String(e));
    if (opts.throwOnError) throw new Error(`Voice discovery failed: ${message}`);
    return { voices: [], defaultVoice: null, source: 'none', error: message, url };
  } finally {
    abort.cleanup();
  }
}

/** Small silent WAV used by the settings "Test STT" button and mocked tests. */
function makeTestWav({ sampleRate = 16000, seconds = 0.25 } = {}) {
  const rate = Math.max(8000, Math.round(Number(sampleRate) || 16000));
  const frames = Math.max(1, Math.round(rate * Math.max(0.05, Number(seconds) || 0.25)));
  const dataBytes = frames * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

async function testTts(opts = {}) {
  const res = await synthesizeSpeech(opts.text || 'Black Mirror voice test.', {
    ...opts,
    responseFormat: opts.responseFormat || 'wav'
  });
  return {
    ok: true,
    bytes: res.bytes,
    mime: res.mime,
    format: res.format,
    audioBase64: res.audio.toString('base64')
  };
}

async function testStt(opts = {}) {
  const wav = makeTestWav();
  const res = await transcribeAudio(wav, {
    ...opts,
    mime: 'audio/wav',
    filename: opts.filename || 'voice-test.wav'
  });
  return { ok: true, text: res.text, bytes: wav.length, mime: 'audio/wav' };
}

module.exports = {
  VOICE_DEFAULTS,
  MIN_SPEED,
  MAX_SPEED,
  clampSpeed,
  normalizeHttpUrl,
  normalizeVoiceConfig,
  openAiEndpoint,
  propsEndpoint,
  chunkText,
  chunkTextBySentence,
  synthesizeSpeech,
  transcribeAudio,
  discoverVoices,
  makeTestWav,
  testTts,
  testStt
};
