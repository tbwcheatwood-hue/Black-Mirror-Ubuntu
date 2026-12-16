'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const audio = require('../main/voice/audio');
const { Config } = require('../main/core/config');
const { dispatch } = require('../main/core/rpc-dispatch');
const { validateIpcArgs } = require('../main/core/security');
const { normalizeVoiceSettings, saveVoiceSettings, DEFAULT_VOICE_SETTINGS } = require('../renderer/js/views/settings');
const { VoiceUI } = require('../renderer/js/views/chat');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-voice-' + name + '-'));
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

describe('Voice chunking and helpers', () => {
  test('chunkText splits paragraphs and sentences within predictable limits', () => {
    const text = 'First sentence. Second sentence! Third sentence? Another one here.\n\nNew paragraph with a long tail that keeps going.';
    const chunks = audio.chunkText(text, { maxChars: 60 });
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 60, `chunk too long: ${chunk.length}`);
      assert.ok(chunk.length > 0);
    }
    assert.match(chunks.join(' '), /First sentence\./);
    assert.match(chunks.join(' '), /New paragraph/);
    assert.match(chunks.join(' '), /long tail/);
    assert.deepEqual(audio.chunkText('   '), []);
    assert.deepEqual(audio.chunkText(''), []);
  });

  test('a single long unbroken sentence is hard-split under maxChars', () => {
    const long = 'x'.repeat(140);
    const chunks = audio.chunkText(long, { maxChars: 50 });
    assert.equal(chunks.join(''), long);
    for (const c of chunks) assert.ok(c.length <= 50);
  });

  test('renderer VoiceUI chunking matches main sentence chunking', () => {
    const text = 'Hello there. How are you today? This is a test.\n\nSecond paragraph!';
    assert.deepEqual(VoiceUI.chunkText(text, { maxChars: 80 }), audio.chunkText(text, { maxChars: 80 }));
  });

  test('hotkey parsing and matching handles modifiers, space and aliases', () => {
    const parsed = VoiceUI.parseHotkey('Ctrl+Shift+Space');
    assert.deepEqual(parsed, { key: 'space', ctrl: true, shift: true, alt: false, meta: false, raw: 'Ctrl+Shift+Space' });
    assert.equal(VoiceUI.matchesHotkey({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }, parsed), true);
    assert.equal(VoiceUI.matchesHotkey({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }, parsed), false);
    assert.equal(VoiceUI.matchesHotkey({ key: 'Esc', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }, 'Esc'), true);
    assert.equal(VoiceUI.parseHotkey(''), null);
  });

  test('base64 helper decodes WAV bytes', () => {
    const bytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]);
    const decoded = new Uint8Array(VoiceUI.base64ToArrayBuffer(bytes.toString('base64')));
    assert.deepEqual([...decoded], [...bytes]);
  });

  test('makeTestWav produces a valid silent PCM WAV', () => {
    const wav = audio.makeTestWav({ sampleRate: 16000, seconds: 0.1 });
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.ok(wav.length > 44);
  });

  test('normalizeVoiceConfig clamps speed and keeps defaults', () => {
    const cfg = audio.normalizeVoiceConfig({ ttsSpeed: 99, autoSpeak: true, ttsUrl: 'not-a-url', extra: 'drop' });
    assert.equal(cfg.ttsSpeed, 4);
    assert.equal(cfg.ttsUrl, audio.VOICE_DEFAULTS.ttsUrl);
    assert.equal(cfg.autoSpeak, true);
    assert.equal(cfg.extra, undefined);
    assert.equal(audio.normalizeVoiceConfig({ ttsSpeed: 0.01 }).ttsSpeed, 0.25);
    assert.equal(audio.normalizeVoiceConfig({}).ttsUrl, audio.VOICE_DEFAULTS.ttsUrl);
  });
});

describe('Local TTS /v1/audio/speech', () => {
  test('synthesizeSpeech sends OpenAI-compatible audio payload and returns WAV bytes', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return new Response(Buffer.from('RIFF-test-audio'), { status: 200, headers: { 'content-type': 'audio/wav' } });
    };
    const res = await audio.synthesizeSpeech('Hello local voice.', {
      ttsUrl: 'http://127.0.0.1:8084',
      model: 'tts-model',
      voice: 'alice',
      speed: 99,
      responseFormat: 'wav',
      fetchImpl
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:8084/v1/audio/speech');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    assert.deepEqual(calls[0].body, {
      model: 'tts-model',
      input: 'Hello local voice.',
      speed: 4,
      response_format: 'wav',
      voice: 'alice'
    });
    assert.equal(res.mime, 'audio/wav');
    assert.equal(res.format, 'wav');
    assert.equal(res.bytes, 15);
    assert.equal(res.audio.toString(), 'RIFF-test-audio');
  });

  test('TTS base URL with /v1 is not doubled and voice is optional', async () => {
    let seenUrl = null;
    let seenBody = null;
    const fetchImpl = async (url, init) => {
      seenUrl = url;
      seenBody = JSON.parse(init.body);
      return new Response(Buffer.from([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/pcm' } });
    };
    const res = await audio.synthesizeSpeech('PCM test', {
      ttsUrl: 'http://127.0.0.1:8084/v1/',
      model: 'tts',
      voice: '',
      speed: 0.1,
      responseFormat: 'pcm',
      fetchImpl
    });
    assert.equal(seenUrl, 'http://127.0.0.1:8084/v1/audio/speech');
    assert.equal(seenBody.speed, 0.25);
    assert.equal(seenBody.response_format, 'pcm');
    assert.equal('voice' in seenBody, false);
    assert.equal(res.mime, 'audio/pcm');
  });

  test('TTS surfaces HTTP, JSON and empty-audio errors', async () => {
    await assert.rejects(() => audio.synthesizeSpeech('hi', {
      ttsUrl: 'http://127.0.0.1:8084',
      fetchImpl: async () => new Response('model missing', { status: 404 })
    }), /TTS endpoint error \(HTTP 404\).*model missing/);

    await assert.rejects(() => audio.synthesizeSpeech('hi', {
      ttsUrl: 'http://127.0.0.1:8084',
      fetchImpl: async () => jsonResponse({ error: 'not audio' }, 200)
    }), /returned JSON instead of audio/);

    await assert.rejects(() => audio.synthesizeSpeech('hi', {
      ttsUrl: 'http://127.0.0.1:8084',
      fetchImpl: async () => new Response(Buffer.alloc(0), { status: 200, headers: { 'content-type': 'audio/wav' } })
    }), /returned empty audio/);

    await assert.rejects(() => audio.synthesizeSpeech('   ', { fetchImpl: async () => { throw new Error('should not fetch'); } }), /Text is required/);
    await assert.rejects(() => audio.synthesizeSpeech('hi', { ttsUrl: 'ftp://localhost', fetchImpl: async () => { throw new Error('should not fetch'); } }), /http:\/\/ or https:\/\//);
  });

  test('testTts returns base64 audio and metadata', async () => {
    const result = await audio.testTts({
      ttsUrl: 'http://127.0.0.1:8084',
      fetchImpl: async () => new Response(Buffer.from('WAVDATA'), { status: 200, headers: { 'content-type': 'audio/wav' } })
    });
    assert.equal(result.ok, true);
    assert.equal(result.bytes, 7);
    assert.equal(result.mime, 'audio/wav');
    assert.equal(Buffer.from(result.audioBase64, 'base64').toString(), 'WAVDATA');
  });
});

describe('Local STT /v1/audio/transcriptions', () => {
  test('transcribeAudio uploads multipart file/model/language and parses JSON text', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ text: '  hello from local whisper  ' });
    };
    const res = await audio.transcribeAudio(Buffer.from('fake-webm-bytes'), {
      sttUrl: 'http://127.0.0.1:8085',
      model: 'whisper-large',
      language: 'en',
      mime: 'audio/webm',
      filename: 'speech.webm',
      fetchImpl
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:8085/v1/audio/transcriptions');
    assert.equal(calls[0].init.method, 'POST');
    const form = calls[0].init.body;
    assert.equal(form.get('model'), 'whisper-large');
    assert.equal(form.get('language'), 'en');
    const file = form.get('file');
    assert.equal(file.name, 'speech.webm');
    assert.equal(file.type, 'audio/webm');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from('fake-webm-bytes'));
    assert.equal(res.text, 'hello from local whisper');
  });

  test('transcribeAudio accepts base64 data URLs and plain-text responses', async () => {
    let seen = null;
    const fetchImpl = async (url, init) => {
      seen = init.body;
      return new Response('plain transcript', { status: 200, headers: { 'content-type': 'text/plain' } });
    };
    const res = await audio.transcribeAudio('data:audio/wav;base64,' + Buffer.from('wav-bytes').toString('base64'), {
      sttUrl: 'http://127.0.0.1:8085/v1',
      model: 'whisper',
      fetchImpl
    });
    assert.equal(res.text, 'plain transcript');
    const file = seen.get('file');
    assert.equal(file.name, 'audio.wav');
    assert.equal(file.type, 'audio/wav');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from('wav-bytes'));
  });

  test('transcribeAudio surfaces server errors and rejects empty audio', async () => {
    await assert.rejects(() => audio.transcribeAudio(Buffer.alloc(0), { fetchImpl: async () => { throw new Error('nope'); } }), /Audio data is required/);
    await assert.rejects(() => audio.transcribeAudio(Buffer.from('xx'), {
      sttUrl: 'http://127.0.0.1:8085',
      fetchImpl: async () => new Response('bad request', { status: 400 })
    }), /STT endpoint error \(HTTP 400\).*bad request/);
  });

  test('testStt sends a valid silent WAV test clip', async () => {
    let seenForm = null;
    const result = await audio.testStt({
      sttUrl: 'http://127.0.0.1:8085',
      model: 'whisper',
      fetchImpl: async (_url, init) => {
        seenForm = init.body;
        return jsonResponse({ text: '' });
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.mime, 'audio/wav');
    const file = seenForm.get('file');
    assert.equal(file.name, 'voice-test.wav');
    assert.equal(file.type, 'audio/wav');
    assert.ok(result.bytes > 44);
  });
});

describe('Voice discovery via /props', () => {
  test('discoverVoices normalizes arrays, objects and default voice', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ voices: ['af_sky', { id: 'am_adam', name: 'Adam' }], voice: 'af_sky' });
    };
    const res = await audio.discoverVoices('http://127.0.0.1:8084/v1', { fetchImpl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:8084/props');
    assert.equal(calls[0].init.method, 'GET');
    assert.deepEqual(res.voices, ['af_sky', 'am_adam']);
    assert.equal(res.defaultVoice, 'af_sky');
    assert.equal(res.source, 'props');
  });

  test('discoverVoices degrades gracefully when endpoint is unavailable', async () => {
    const res = await audio.discoverVoices('http://127.0.0.1:8084', {
      fetchImpl: async () => new Response('missing', { status: 404 })
    });
    assert.deepEqual(res.voices, []);
    assert.equal(res.defaultVoice, null);
    assert.match(res.error, /HTTP 404/);
    await assert.rejects(() => audio.discoverVoices('ftp://x', { throwOnError: true }), /http:\/\/ or https:\/\//);
  });
});

describe('Voice config persistence', () => {
  test('new Config exposes voice defaults', () => {
    const dir = tmpdir('defaults');
    const cfg = new Config(dir);
    const v = cfg.voice();
    for (const key of Object.keys(audio.VOICE_DEFAULTS)) assert.equal(v[key], audio.VOICE_DEFAULTS[key]);
    assert.deepEqual(cfg.data.voice, audio.VOICE_DEFAULTS);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('migration fills missing fields, clamps speed and drops unknown keys', () => {
    const dir = tmpdir('migrate');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      version: 1,
      voice: { ttsSpeed: 99, ttsUrl: 'bogus', autoSpeak: true, extra: 'x' }
    }));
    const cfg = new Config(dir);
    const v = cfg.voice();
    assert.equal(v.ttsSpeed, 4);
    assert.equal(v.ttsUrl, audio.VOICE_DEFAULTS.ttsUrl);
    assert.equal(v.autoSpeak, true);
    assert.equal(v.sttUrl, audio.VOICE_DEFAULTS.sttUrl);
    assert.equal(v.extra, undefined);
    assert.equal(cfg.data.voice.ttsSpeed, 4);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('voice settings persist through set/get and reload', () => {
    const dir = tmpdir('persist');
    const cfg = new Config(dir);
    cfg.set('voice.ttsSpeed', 0.01);
    assert.equal(cfg.voice().ttsSpeed, 0.25);
    cfg.set('voice.ttsVoice', ' amazon ');
    cfg.set('voice', {
      enabled: true,
      ttsUrl: 'http://127.0.0.1:9001/v1',
      ttsModel: 'local-tts',
      ttsVoice: 'alice',
      ttsSpeed: 1.75,
      sttUrl: 'http://127.0.0.1:9002',
      sttModel: 'whisper-local',
      sttLanguage: 'en',
      autoSpeak: true,
      pttHotkey: 'Alt+V'
    });
    const cfg2 = new Config(dir);
    assert.equal(cfg2.voice().ttsUrl, 'http://127.0.0.1:9001/v1');
    assert.equal(cfg2.voice().ttsVoice, 'alice');
    assert.equal(cfg2.voice().ttsSpeed, 1.75);
    assert.equal(cfg2.voice().sttUrl, 'http://127.0.0.1:9002');
    assert.equal(cfg2.voice().autoSpeak, true);
    assert.equal(cfg2.voice().pttHotkey, 'Alt+V');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('settings normalize/save helpers clamp speed and persist voice object', async () => {
    const saved = normalizeVoiceSettings({
      ttsUrl: ' http://127.0.0.1:8084/v1/ ',
      ttsSpeed: 9,
      autoSpeak: true,
      pttHotkey: ' Ctrl+V '
    });
    assert.equal(saved.ttsUrl, 'http://127.0.0.1:8084/v1');
    assert.equal(saved.ttsSpeed, 4);
    assert.equal(saved.autoSpeak, true);
    assert.equal(saved.pttHotkey, 'Ctrl+V');
    assert.equal(normalizeVoiceSettings({ ttsSpeed: 'nope' }).ttsSpeed, DEFAULT_VOICE_SETTINGS.ttsSpeed);
    assert.throws(() => normalizeVoiceSettings({ ttsUrl: 'ftp://127.0.0.1' }), /http:\/\/ or https:\/\//);
    const calls = [];
    const bridge = { setConfig: async (key, value) => { calls.push([key, value]); return value; } };
    const result = await saveVoiceSettings(bridge, { ttsVoice: 'alice', ttsSpeed: 1.5 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'voice');
    assert.equal(calls[0][1].ttsVoice, 'alice');
    assert.equal(calls[0][1].ttsSpeed, 1.5);
    assert.deepEqual(result, calls[0][1]);
    await assert.rejects(() => saveVoiceSettings(null, {}), /Settings bridge is unavailable/);
  });
});

describe('Voice IPC validation and dispatch', () => {
  test('validateIpcArgs accepts valid voice calls and rejects malformed payloads', () => {
    assert.equal(validateIpcArgs('voice:status', []).ok, true);
    assert.equal(validateIpcArgs('voice:status', ['extra']).ok, false);
    assert.equal(validateIpcArgs('voice:speak', ['hello', {}]).ok, true);
    assert.equal(validateIpcArgs('voice:speak', ['', {}]).ok, false);
    assert.equal(validateIpcArgs('voice:speak', [123]).ok, false);
    assert.equal(validateIpcArgs('voice:speak', ['hello', 'bad']).ok, false);
    assert.equal(validateIpcArgs('voice:transcribe', ['AAAA', { mime: 'audio/webm' }]).ok, true);
    assert.equal(validateIpcArgs('voice:transcribe', ['', {}]).ok, false);
    assert.equal(validateIpcArgs('voice:voices', []).ok, true);
    assert.equal(validateIpcArgs('voice:voices', [{ ttsUrl: 'http://127.0.0.1:8084' }]).ok, true);
    assert.equal(validateIpcArgs('voice:testTts', ['bad']).ok, false);
    assert.equal(validateIpcArgs('voice:testStt', [{}]).ok, true);
  });

  test('dispatch routes voice status/speak/transcribe/voices/test calls through config and fetch', async () => {
    const requests = [];
    const core = {
      config: {
        voice: () => audio.normalizeVoiceConfig({
          ttsUrl: 'http://127.0.0.1:8084',
          ttsModel: 'tts-local',
          ttsVoice: 'alice',
          ttsSpeed: 1.0,
          sttUrl: 'http://127.0.0.1:8085',
          sttModel: 'whisper-local',
          sttLanguage: 'en'
        }),
        get: () => ({})
      },
      voiceFetchImpl: async (url, init) => {
        requests.push({ url, init });
        if (url.endsWith('/v1/audio/speech')) {
          return new Response(Buffer.from('RIFF-IPC'), { status: 200, headers: { 'content-type': 'audio/wav' } });
        }
        if (url.endsWith('/v1/audio/transcriptions')) {
          return jsonResponse({ text: 'transcribed locally' });
        }
        if (url.endsWith('/props')) {
          return jsonResponse({ voices: ['alice', 'bob'], default_voice: 'alice' });
        }
        return new Response('no', { status: 404 });
      }
    };

    const status = await dispatch(core, 'voice:status', []);
    assert.equal(status.ttsVoice, 'alice');

    const spoke = await dispatch(core, 'voice:speak', ['Hello from dispatch.', { speed: 2 }]);
    assert.equal(Buffer.from(spoke.audioBase64, 'base64').toString(), 'RIFF-IPC');
    assert.equal(spoke.mime, 'audio/wav');
    const speechReq = requests.find(r => r.url.endsWith('/audio/speech'));
    const speechBody = JSON.parse(speechReq.init.body);
    assert.equal(speechBody.model, 'tts-local');
    assert.equal(speechBody.voice, 'alice');
    assert.equal(speechBody.speed, 2);

    await dispatch(core, 'voice:speak', ['Config-shaped options.', { ttsVoice: 'bob', ttsSpeed: 1.5, ttsModel: 'tts-alt' }]);
    const cfgBody = JSON.parse(requests.filter(r => r.url.endsWith('/audio/speech')).at(-1).init.body);
    assert.equal(cfgBody.model, 'tts-alt');
    assert.equal(cfgBody.voice, 'bob');
    assert.equal(cfgBody.speed, 1.5);

    const transcribed = await dispatch(core, 'voice:transcribe', [Buffer.from('audio').toString('base64'), { mime: 'audio/wav' }]);
    assert.equal(transcribed.text, 'transcribed locally');
    const sttReq = requests.find(r => r.url.endsWith('/audio/transcriptions'));
    assert.equal(sttReq.init.body.get('model'), 'whisper-local');
    assert.equal(sttReq.init.body.get('language'), 'en');

    const voices = await dispatch(core, 'voice:voices', [{}]);
    assert.deepEqual(voices.voices, ['alice', 'bob']);
    assert.equal(voices.defaultVoice, 'alice');

    const ttsTest = await dispatch(core, 'voice:testTts', [{}]);
    assert.equal(ttsTest.ok, true);
    assert.equal(ttsTest.bytes, 8);

    const sttTest = await dispatch(core, 'voice:testStt', [{}]);
    assert.equal(sttTest.ok, true);
    assert.equal(sttTest.text, 'transcribed locally');
  });
});
