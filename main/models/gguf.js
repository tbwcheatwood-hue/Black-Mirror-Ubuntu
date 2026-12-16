'use strict';
/**
 * GGUF metadata parser.
 *
 * Reads only the header + key/value metadata of a .gguf file (never tensor
 * weights) so the model library can index thousands of files quickly without
 * copying or modifying anything.
 *
 * Supports GGUF versions 2 and 3 (identical layout since v2 uses 64-bit
 * counts already; v3 merely makes the float default explicit).
 *
 * Plain Node module — no Electron, no dependencies. Fully unit-testable.
 */
const fs = require('fs');

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian
const GGUF_METADATA_VERSION = 2;

// Common reasoning/thinking delimiters emitted by chat templates. Each entry
// is checked literally against the embedded tokenizer.chat_template so the
// library can report the convention without guessing from model names.
const REASONING_TAG_CONVENTIONS = [
  { name: 'think', open: '<think>', close: '</think>' },
  { name: 'thinking', open: '<thinking>', close: '</thinking>' },
  { name: 'thought', open: '<|thought|>', close: '<|/thought|>' },
  { name: 'thought_plain', open: '<thought>', close: '</thought>' },
  { name: 'reasoning', open: '<reasoning>', close: '</reasoning>' },
  { name: 'reasoning_pipe', open: '<|reasoning|>', close: '<|/reasoning|>' },
  { name: 'begin_of_thought', open: '<|begin_of_thought|>', close: '<|end_of_thought|>' },
  { name: 'thinking_pipe', open: '<|thinking|>', close: '<|/thinking|>' },
  { name: 'reflection', open: '<|reflection|>', close: '<|/reflection|>' },
  { name: 'analysis', open: '<analysis>', close: '</analysis>' },
  { name: 'harmony-analysis', open: '<|channel|>analysis', close: '<|end|>' }
];

const TOOL_CALL_MARKERS = [
  '<tool_call>', '</tool_call>', '<|tool_call|>', '<|tool_call_start|>', '<|tool_call_end|>',
  '<|tool_calls_section_begin|>', '<function_call>', '</function_call>', '<|python_tag|>',
  '<|recipient|>'
];

function plainNumber(v) {
  if (typeof v === 'bigint') {
    return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(v) : v.toString();
  }
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function tokenIdValue(v) {
  if (Array.isArray(v)) return [...v].map(plainNumber).filter(x => x !== null);
  return plainNumber(v);
}

function stringTags(md) {
  const raw = md['general.tags'];
  if (!Array.isArray(raw)) return [];
  return [...raw].filter(v => typeof v === 'string');
}

/**
 * Detect LoRA/adapter metadata without guessing from tensor weights (only
 * header metadata is read). Filename heuristics are applied separately by
 * isLoraFile() for files whose metadata omits general.type.
 */
function detectLoraMetadata(md = {}) {
  const rawType = md['general.type'];
  const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  const rawArch = md['general.architecture'];
  const arch = typeof rawArch === 'string' ? rawArch.trim().toLowerCase() : '';
  const typeHint = type === 'adapter' || type === 'lora' ||
    /(?:^|[^a-z0-9])(?:lora|adapter)(?:[^a-z0-9]|$)/i.test(type) ||
    /(?:^|[^a-z0-9])(?:lora|adapter)(?:[^a-z0-9]|$)/i.test(arch);
  const tags = stringTags(md);
  const tagHint = tags.some(t => /(?:^|[^a-z0-9])(?:lora|adapter)(?:[^a-z0-9]|$)/i.test(t));
  const keys = Object.keys(md);
  const keyHint = keys.some(k => /^(?:lora|adapter)(?:[._-]|$)/i.test(k));
  const rank = plainNumber(md['lora.rank'] ?? md['adapter.rank'] ?? md['lora.alpha'] ?? null);
  return {
    isLora: typeHint || tagHint || keyHint,
    adapterType: typeHint ? (type || 'adapter') : null,
    loraRank: typeof rank === 'number' ? rank : null
  };
}

/** Is this GGUF a LoRA adapter (metadata or filename hint)? */
function isLoraFile(fileName, metadata) {
  if (metadata && typeof metadata === 'object') {
    if (metadata.isLora === true || metadata.kind === 'lora') return true;
    if (metadata.metadata && typeof metadata.metadata === 'object' && detectLoraMetadata(metadata.metadata).isLora) return true;
    if (detectLoraMetadata(metadata).isLora) return true;
  }
  return /(?:^|[._\-\s])(?:lora|adapter)(?:$|[._\-\s])/i.test(String(fileName || ''));
}

function detectReasoningTags(chatTemplate, md) {
  const hay = typeof chatTemplate === 'string' ? chatTemplate : '';
  const tags = stringTags(md);
  const reasoningTags = REASONING_TAG_CONVENTIONS
    .filter(c => hay.includes(c.open) || (c.close && hay.includes(c.close)))
    .map(c => ({ name: c.name, open: c.open, close: c.close }));
  const tagHint = tags.some(t => /think|reason|thought/i.test(t));
  const templateHint = /enable_thinking|<think|<\|thought|reasoning/i.test(hay);
  return {
    reasoningTags,
    reasoningConventions: reasoningTags.map(t => t.name),
    supportsThinking: reasoningTags.length > 0 || tagHint || templateHint
  };
}

function detectToolCapabilities(chatTemplate, md) {
  const hay = typeof chatTemplate === 'string' ? chatTemplate : '';
  const tags = stringTags(md);
  const markers = TOOL_CALL_MARKERS.filter(m => hay.includes(m));
  const tagHint = tags.some(t => /tool|function.?call|function-calling/i.test(t));
  const keyHint = Object.keys(md).some(k => /tool.?call|function.?call/i.test(k));
  const templateHint = /\btools\b|tool_call|tool_calls|tool_call_id|function_call|<\|tool/i.test(hay);
  const supported = markers.length > 0 || tagHint || keyHint || templateHint;
  let style = 'none';
  if (markers.some(m => /^<tool_call>|<\|tool_call|<function_call>|<\|tool_calls/i.test(m))) style = 'xml';
  else if (supported) style = /tojson|\bjson\b/i.test(hay) ? 'json' : 'template';
  return { supported, style, markers };
}

/** Extract UI/library metadata from raw GGUF key/value pairs. */
function extractMetadata(md = {}) {
  const chatTemplate = typeof md['tokenizer.chat_template'] === 'string' ? md['tokenizer.chat_template'] : null;
  const arch = md['general.architecture'] || 'unknown';
  const tags = stringTags(md);
  const tool = detectToolCapabilities(chatTemplate, md);
  const reasoning = detectReasoningTags(chatTemplate, md);
  const keys = Object.keys(md);
  const lora = detectLoraMetadata(md);
  const hasVision = !!(
    md['clip.has_vision_encoder'] === true ||
    keys.some(k => k.startsWith('clip.') || k.startsWith('vision.') || k.startsWith('mmproj.')) ||
    /(?:^|[-_])(?:vl|vision|llava|mllama|multimodal)(?:$|[-_])/i.test(String(arch)) ||
    tags.some(t => /vision|multimodal|image-text/i.test(t))
  );
  return {
    metadataVersion: GGUF_METADATA_VERSION,
    chatTemplate,
    chatTemplateLength: chatTemplate ? chatTemplate.length : 0,
    tags,
    bosTokenId: tokenIdValue(md['tokenizer.ggml.bos_token_id']),
    eosTokenId: tokenIdValue(md['tokenizer.ggml.eos_token_id']),
    eotTokenId: tokenIdValue(md['tokenizer.ggml.eot_token_id']),
    eomTokenId: tokenIdValue(md['tokenizer.ggml.eom_token_id']),
    paddingTokenId: tokenIdValue(md['tokenizer.ggml.padding_token_id']),
    addBosToken: typeof md['tokenizer.ggml.add_bos_token'] === 'boolean' ? md['tokenizer.ggml.add_bos_token'] : null,
    addEosToken: typeof md['tokenizer.ggml.add_eos_token'] === 'boolean' ? md['tokenizer.ggml.add_eos_token'] : null,
    hasVision,
    isLora: lora.isLora,
    adapterType: lora.adapterType,
    loraRank: lora.loraRank,
    supportsTools: tool.supported,
    toolCallStyle: tool.style,
    toolCallMarkers: tool.markers,
    toolCallCapabilities: tool,
    reasoningTags: reasoning.reasoningTags,
    reasoningConventions: reasoning.reasoningConventions,
    supportsThinking: reasoning.supportsThinking,
    hasThinking: reasoning.supportsThinking
  };
}

const T = {
  UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5,
  FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12
};

class GgufParseError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'GgufParseError';
    this.code = code || 'parse';
  }
}

// general.file_type enum → human label (llama.cpp gguf common enum values).
const FILE_TYPE_MAP = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1',
  10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 14: 'Q4_K_S', 15: 'Q4_K_M',
  16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S',
  22: 'IQ3_XS', 23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M',
  28: 'IQ2_S', 29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16',
  36: 'TQ1_0', 37: 'TQ2_0', 38: 'MXFP4'
};

const ARITY = { [T.UINT8]: 1, [T.INT8]: 1, [T.UINT16]: 2, [T.INT16]: 2, [T.UINT32]: 4, [T.INT32]: 4, [T.FLOAT32]: 4, [T.BOOL]: 1, [T.UINT64]: 8, [T.INT64]: 8, [T.FLOAT64]: 8 };

class GgufReader {
  constructor(buffer) {
    this.buf = buffer;
    this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    this.pos = 0;
    this.strings = 0; // safety counters against malformed files
    this.values = 0;
  }

  _need(n) {
    if (this.pos + n > this.buf.byteLength) {
      throw new GgufParseError(`unexpected end of file at byte ${this.pos} (needed ${n} more)`, 'truncated');
    }
  }

  u8() { this._need(1); return this.view.getUint8(this.pos++); }
  i8() { this._need(1); const v = this.view.getInt8(this.pos); this.pos += 1; return v; }
  u16() { this._need(2); const v = this.view.getUint16(this.pos, true); this.pos += 2; return v; }
  i16() { this._need(2); const v = this.view.getInt16(this.pos, true); this.pos += 2; return v; }
  u32() { this._need(4); const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
  i32() { this._need(4); const v = this.view.getInt32(this.pos, true); this.pos += 4; return v; }
  f32() { this._need(4); const v = this.view.getFloat32(this.pos, true); this.pos += 4; return v; }
  f64() { this._need(8); const v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; }
  u64() { this._need(8); const v = this.view.getBigUint64(this.pos, true); this.pos += 8; return v; }
  i64() { this._need(8); const v = this.view.getBigInt64(this.pos, true); this.pos += 8; return v; }
  bool() { return this.u8() !== 0; }

  string() {
    const lenBig = this.u64();
    if (lenBig > BigInt(16 * 1024 * 1024)) {
      throw new GgufParseError(`string too long (${lenBig} bytes)`, 'malformed');
    }
    const len = Number(lenBig);
    this._need(len);
    const s = Buffer.from(this.buf.subarray(this.pos, this.pos + len)).toString('utf8');
    this.pos += len;
    this.strings++;
    return s;
  }

  value(type, depth = 0) {
    if (depth > 32) throw new GgufParseError('nested array too deep', 'malformed');
    if (++this.values > 2_000_000) throw new GgufParseError('value count sanity limit exceeded', 'malformed');
    switch (type) {
      case T.UINT8: return this.u8();
      case T.INT8: return this.i8();
      case T.UINT16: return this.u16();
      case T.INT16: return this.i16();
      case T.UINT32: return this.u32();
      case T.INT32: return this.i32();
      case T.FLOAT32: return this.f32();
      case T.BOOL: return this.bool();
      case T.STRING: return this.string();
      case T.ARRAY: {
        const elemType = this.u32();
        const countBig = this.u64();
        if (countBig > BigInt(10_000_000)) {
          throw new GgufParseError(`array too long (${countBig})`, 'malformed');
        }
        const count = Number(countBig);
        const arr = new Array(Math.min(count, 64)); // materialize at most 64 entries
        const limit = Math.min(count, 64);
        // Still must walk past every element to keep offsets correct.
        for (let i = 0; i < count; i++) {
          const v = this.value(elemType, depth + 1);
          if (i < limit) arr[i] = v;
        }
        arr.__count = count;
        return arr;
      }
      case T.UINT64: return this.u64();
      case T.INT64: return this.i64();
      case T.FLOAT64: return this.f64();
      default:
        throw new GgufParseError(`unknown value type ${type}`, 'malformed');
    }
  }

  parse() {
    this._need(8);
    const magic = this.view.getUint32(this.pos, true); this.pos += 4;
    if (magic !== GGUF_MAGIC) throw new GgufParseError('not a GGUF file (bad magic)', 'bad-magic');
    const version = this.u32();
    if (version < 1 || version > 3) throw new GgufParseError(`unsupported GGUF version ${version}`, 'version');
    const tensorCountBig = this.u64();
    const kvCountBig = this.u64();
    if (tensorCountBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new GgufParseError(`implausible tensor count ${tensorCountBig}`, 'malformed');
    }
    if (kvCountBig > BigInt(100_000)) {
      throw new GgufParseError(`implausible kv count ${kvCountBig}`, 'malformed');
    }
    const tensorCount = Number(tensorCountBig);
    const kvCount = Number(kvCountBig);

    const metadata = {};
    for (let i = 0; i < kvCount; i++) {
      const key = this.string();
      const type = this.u32();
      metadata[key] = this.value(type);
    }
    // We intentionally do NOT walk the tensor section: metadata was the goal.
    return { version, tensorCount, kvCount, metadata, headerBytes: this.pos };
  }
}

/** Parse a GGUF file from disk (reads header bytes only, in chunks). */
function readAt(fd, buffer, length) {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buffer, total, length - total, total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

/** Parse a GGUF file from disk (reads header bytes only, in growing chunks). */
function parseGguf(filePath, opts = {}) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const initial = 24;
    const head = Buffer.allocUnsafe(initial);
    const got = readAt(fd, head, initial);
    if (got < 8) throw new GgufParseError('file too small to be GGUF', 'truncated');
    const headView = new DataView(head.buffer, head.byteOffset, got);
    if (headView.getUint32(0, true) !== GGUF_MAGIC) {
      throw new GgufParseError('not a GGUF file (bad magic)', 'bad-magic');
    }
    const fsize = fs.fstatSync(fd).size;
    const requestedMax = Number(opts.maxBytes);
    const maxBytes = Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.max(initial, Math.floor(requestedMax))
      : 96 * 1024 * 1024;
    // Start small (64 KiB) so opening a multi-GB model never allocates the
    // maximum metadata buffer up front; grow only while metadata is truncated.
    let size = Math.min(fsize, 64 * 1024, maxBytes);
    if (size < initial) size = Math.min(Math.max(fsize, initial), maxBytes);
    let full = Buffer.allocUnsafe(size);
    let have = readAt(fd, full, size);
    for (;;) {
      const r = new GgufReader(full.subarray(0, have));
      try {
        return r.parse();
      } catch (e) {
        if (e.code === 'truncated' && have < fsize && size < maxBytes) {
          const next = Math.min(Math.max(size * 2, size + 1), fsize, maxBytes);
          if (next <= size) throw e;
          size = next;
          full = Buffer.allocUnsafe(size);
          have = readAt(fd, full, size);
          continue;
        }
        throw e;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function summaryNumber(value) {
  if (typeof value === 'bigint') {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/** Build a friendly, UI-ready summary from raw GGUF metadata. */
function summarize(filePath, stat) {
  const { version, metadata: md } = parseGguf(filePath);
  const arch = md['general.architecture'] || 'unknown';
  const A = k => md[`${arch}.${k}`];
  const rawFileType = md['general.file_type'];
  const fileTypeNumber = summaryNumber(rawFileType);
  const fileType = fileTypeNumber != null
    ? fileTypeNumber
    : (typeof rawFileType === 'string' ? rawFileType : null);
  const quant = fileTypeNumber != null
    ? (FILE_TYPE_MAP[fileTypeNumber] || `type_${fileTypeNumber}`)
    : (typeof rawFileType === 'string' ? rawFileType.replace(/^MOSTLY_/, '').toUpperCase() : null);

  const nLayers = summaryNumber(A('block_count'));
  const nEmbd = summaryNumber(A('embedding_length'));
  const nHead = summaryNumber(A('attention.head_count'));
  const nHeadKv = summaryNumber(A('attention.head_count_kv')) ?? nHead;
  const ctxTrain = summaryNumber(A('context_length'));
  const nFf = summaryNumber(A('feed_forward_length'));
  const expertCount = summaryNumber(A('expert_count')) ?? 0;
  const expertUsed = summaryNumber(A('expert_used_count')) ?? 0;
  const keyLength = summaryNumber(A('attention.key_length'));
  const valueLength = summaryNumber(A('attention.value_length'));

  const rawName = md['general.name'];
  const name = typeof rawName === 'string' && rawName
    ? rawName
    : (rawName != null ? String(rawName) : require('path').basename(filePath, '.gguf'));
  const sizeBytes = stat ? stat.size : require('fs').statSync(filePath).size;
  const extra = extractMetadata(md);

  return {
    path: filePath,
    fileName: require('path').basename(filePath),
    ggufVersion: version,
    architecture: typeof arch === 'string' ? arch : String(arch),
    name,
    quant,
    fileType,
    isMoE: expertCount > 0,
    expertCount,
    expertUsed,
    nLayers,
    nEmbd,
    nHead,
    nHeadKv,
    keyLength,
    valueLength,
    ctxTrain,
    nFf,
    sizeBytes,
    sizeMB: Math.round(sizeBytes / (1024 * 1024)),
    hasTokenizer: !!(md['tokenizer.ggml.model'] || md['tokenizer.ggml.tokens']),
    tokenizerModel: md['tokenizer.ggml.model'] || null,
    license: md['general.license'] || null,
    fineTune: md['general.fine_tune'] || null,
    parameters: md['general.size_label'] || null,
    parameterSize: md['general.size_label'] || null,
    ...extra
  };
}

/**
 * Detect split GGUF shards: `model-00001-of-00003.gguf` → base, index, total.
 * Returns null for non-split files. llama.cpp reads sibling shards
 * automatically when given the first shard, so the library only needs the
 * group facts (all shards share metadata; the first shard is the entry).
 */
function detectSplit(fileName) {
  const m = String(fileName).match(/^(.*?)-(\d{5})-of-(\d{5})\.gguf$/i);
  if (!m) return null;
  const index = parseInt(m[2], 10);
  const total = parseInt(m[3], 10);
  if (!(index >= 1 && total >= 1 && index <= total)) return null;
  return { base: m[1], index, total };
}

/** Is this file a multimodal projector (mmproj) rather than a loadable model? */
function isMmprojFile(fileName) {
  return /mmproj/i.test(String(fileName));
}

module.exports = {
  GgufParseError, GgufReader, parseGguf, summarize, FILE_TYPE_MAP, T, detectSplit, isMmprojFile, isLoraFile,
  GGUF_METADATA_VERSION, REASONING_TAG_CONVENTIONS, TOOL_CALL_MARKERS, extractMetadata,
  detectReasoningTags, detectToolCapabilities, detectLoraMetadata
};
