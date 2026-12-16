'use strict';
/**
 * Engine adapters: per-family logic for building server command lines,
 * probing versions, listing models and checking readiness.
 *
 * The registry supplies declarative JSON descriptors; adapters supply the
 * imperative glue. New families can be added by dropping a descriptor + an
 * adapter hook — no other code changes required.
 *
 * INVARIANT: user-configured values (especially context length) are passed
 * to the engine exactly as configured. Adapters must never silently reduce
 * or alter them.
 */
const crypto = require('crypto');
const path = require('path');
const { findExecutable, findInstalledBinary } = require('../core/util');
const { parseRpcWorkerList } = require('../cluster/rpc');

/** Speculative-decoding flags can truncate tool-call JSON, so Agent Mode drops them. */
function isSpeculativeFlag(token) {
  const t = String(token || '');
  return t === '-md' || t.startsWith('-md=') || /^--(?:spec|draft)(?:[-_]|$)/i.test(t);
}

/** Remove speculative-decoding flags and their values from an argv list. */
function stripSpeculativeFlags(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    if (!isSpeculativeFlag(token)) {
      out.push(token);
      continue;
    }
    if (token.includes('=')) continue;
    const next = list[i + 1];
    if (next !== undefined && !String(next).startsWith('-')) i++;
  }
  return out;
}

/**
 * llama.cpp v1.0 removed several legacy flags. Old saved launch profiles and
 * custom-binary defaults may still contain them; strip them before spawning
 * so llama-server does not reject the command line as an unknown argument.
 * `--allow-unauthenticated-tools` is never emitted: non-loopback tool servers
 * get an auto-generated API key instead.
 */
const LEGACY_REMOVED_FLAGS = new Map([
  ['--defrag-thold', true],
  ['-dt', true],
  ['--direct-io', true],
  ['-dio', true],
  ['--no-direct-io', false],
  ['-ndio', false],
  ['--mlock', false],
  ['--mmap', false],
  ['--no-mmap', false]
]);
const UNSAFE_SERVER_FLAGS = new Set(['--allow-unauthenticated-tools']);

function flagName(token) {
  const s = String(token);
  const i = s.indexOf('=');
  return i >= 0 ? s.slice(0, i) : s;
}

/** Remove removed legacy flags (and their values) from an argv list. */
function stripLegacyFlags(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    const name = flagName(token);
    if (UNSAFE_SERVER_FLAGS.has(name)) continue;
    if (LEGACY_REMOVED_FLAGS.has(name)) {
      const takesValue = LEGACY_REMOVED_FLAGS.get(name);
      if (!token.includes('=') && takesValue) {
        const next = list[i + 1];
        if (next !== undefined && !String(next).startsWith('-')) i++;
      }
      continue;
    }
    out.push(token);
  }
  return out;
}

/** Loopback bind hosts may run unauthenticated; anything else is network-exposed. */
function isLoopbackBind(host) {
  const h = String(host == null ? '' : host).trim().toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '[::1]' ||
      h === '0:0:0:0:0:0:0:1' || h === '[0:0:0:0:0:0:0:1]' ||
      h.endsWith('.sock')) return true;
  if (h.startsWith('127.')) {
    const parts = h.split('.');
    return parts.length === 4 && parts.every(part => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
  }
  return false;
}

/** Generate a per-launch bearer key for non-loopback tool servers. */
function generateApiKey() {
  return 'bm-' + crypto.randomBytes(24).toString('hex');
}

/** Split a CLI flag string, honouring simple single/double quotes. */
function splitArgs(text) {
  const out = [];
  let cur = '';
  let quote = null;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && i + 1 < s.length) { cur += s[++i]; continue; }
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

const DRAFT_MAX_MIN = 1;
const DRAFT_MAX_MAX = 256;
const LORA_SCALE_MIN = 0;
const LORA_SCALE_MAX = 2;

function normalizeDraftMax(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(DRAFT_MAX_MAX, Math.max(DRAFT_MAX_MIN, Math.round(n)));
}

function clampLoraScale(value) {
  if (value === undefined || value === null || value === '') return 1;
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(LORA_SCALE_MAX, Math.max(LORA_SCALE_MIN, Math.round(n * 1000) / 1000));
}

function formatLoraScale(scale) {
  const n = Number(scale);
  if (!Number.isFinite(n)) return '1';
  return String(Number(n.toFixed(4)));
}

/** Normalize LoRA attachments to [{ path, scale }] with scales clamped 0..2. */
function normalizeLoraAdapters(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    let rawPath = null;
    let rawScale = 1;
    if (typeof entry === 'string') rawPath = entry;
    else if (entry && typeof entry === 'object') {
      rawPath = entry.path || entry.filePath || entry.file || entry.adapter || null;
      rawScale = entry.scale;
    }
    const p = rawPath == null ? '' : String(rawPath).trim();
    if (!p || p.includes('\u0000')) continue;
    out.push({ path: p, scale: clampLoraScale(rawScale) });
  }
  return out;
}

/**
 * Parameter schema shared by all engines (used to build the Settings UI).
 * Each field: id, label, type, min, max, step, default, engineKey.
 */
const PARAM_SCHEMA = [
  { id: 'contextLength', label: 'Context length', type: 'int', min: 512, max: 1048576, step: 512, default: 8192 },
  { id: 'threads', label: 'CPU threads', type: 'int', min: 1, max: 64, step: 1, default: 6 },
  { id: 'threadsBatch', label: 'Batch/prompt threads', type: 'int', min: 1, max: 64, step: 1, default: 6 },
  { id: 'gpuLayers', label: 'GPU layers (-ngl)', type: 'int', min: 0, max: 999, step: 1, default: 0 },
  { id: 'batchSize', label: 'Batch size', type: 'int', min: 32, max: 8192, step: 32, default: 512 },
  { id: 'parallelSlots', label: 'Parallel slots (--parallel)', type: 'int', min: 1, max: 16, step: 1, default: 1 },
  { id: 'kvUnified', label: 'Unified KV cache (--kv-unified)', type: 'bool', default: false },
  { id: 'cacheReuse', label: 'Prefix cache reuse (--cache-reuse, 0=off)', type: 'int', min: 0, max: 8192, step: 16, default: 0 },
  { id: 'slotSaveEnabled', label: 'Enable KV slot save/restore (--slot-save-path)', type: 'bool', default: false },
  { id: 'slotSavePath', label: 'Slot cache directory (blank = managed data dir)', type: 'string', default: '' },
  { id: 'temperature', label: 'Temperature', type: 'float', min: 0, max: 2, step: 0.05, default: 0.8 },
  { id: 'topP', label: 'Top P', type: 'float', min: 0, max: 1, step: 0.01, default: 0.95 },
  { id: 'topK', label: 'Top K', type: 'int', min: 0, max: 200, step: 1, default: 40 },
  { id: 'repeatPenalty', label: 'Repeat penalty', type: 'float', min: 1, max: 2, step: 0.01, default: 1.1 },
  { id: 'maxTokens', label: 'Max output tokens', type: 'int', min: 16, max: 131072, step: 16, default: 2048 },
  { id: 'kvCacheType', label: 'KV cache type', type: 'enum', options: ['f16', 'f8_e4m3', 'q8_0', 'q4_0'], default: 'f16' },
  { id: 'useMmap', label: 'Memory-map model file', type: 'bool', default: true },
  { id: 'flashAttention', label: 'Flash attention', type: 'bool', default: false },
  { id: 'thinkingMode', label: 'Thinking mode', type: 'enum', options: ['auto', 'on', 'off'], default: 'auto' },
  { id: 'toolCalling', label: 'Tool calling (--jinja)', type: 'bool', default: true },
  { id: 'cpuMoeLayers', label: 'CPU expert offload (MoE layers, 0=off)', type: 'int', min: 0, max: 999, step: 1, default: 0 },
  { id: 'cpuMoe', label: 'Keep all MoE experts on CPU (-cmoe)', type: 'bool', default: false },
  { id: 'moeCacheMib', label: 'MoE GPU expert cache (MiB, 0=off, --moe-cache-mib)', type: 'int', min: 0, max: 1048576, step: 64, default: 0 },
  { id: 'moeCacheCpuShare', label: 'MoE cache miss CPU share (0–1, --moe-cache-cpu-share)', type: 'float', min: 0, max: 1, step: 0.05, default: 0 },
  { id: 'mainGpu', label: 'Main GPU index (--main-gpu, -1 = engine default)', type: 'int', min: -1, max: 16, step: 1, default: -1 },
  { id: 'tensorSplit', label: 'Tensor split (comma ratios, e.g. 3,1)', type: 'string', default: '' },
  { id: 'splitMode', label: 'Multi-GPU split mode', type: 'enum', options: ['none', 'layer', 'row'], default: 'none' },
  { id: 'gpuDeviceIds', label: 'Visible GPU indices (0,1 → CUDA/HIP/Vulkan visibility env)', type: 'string', default: '' },
  { id: 'gpuDevices', label: 'GPU devices (--device, engine-specific names)', type: 'string', default: '' },
  { id: 'mmprojPath', label: 'Multimodal projector (mmproj file)', type: 'path', default: null },
  { id: 'extraArgs', label: 'Extra launch arguments (advanced, space-separated)', type: 'string', default: '' }
];

class EngineError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'EngineError';
    this.code = code || 'engine';
  }
}

/** Parse a comma/space separated GPU index list ("0,1" or "1 2"). */
function parseGpuDeviceIndices(value) {
  if (Array.isArray(value)) return value.map(Number).filter(n => Number.isInteger(n) && n >= 0);
  return String(value == null ? '' : value)
    .split(/[,\s]+/)
    .map(s => s.trim())
    .filter(s => /^\d+$/.test(s))
    .map(Number);
}

/**
 * Environment variables that restrict an engine backend to selected GPU
 * indices. llama.cpp respects CUDA_VISIBLE_DEVICES, HIP_VISIBLE_DEVICES and
 * GGML_VK_VISIBLE_DEVICES (Vulkan); an empty/invalid selection emits nothing.
 */
function gpuSelectionEnv(engine, params) {
  const ids = parseGpuDeviceIndices(params && (params.gpuDeviceIds ?? params.visibleGpuIds));
  if (!ids.length) return {};
  const accel = String((engine && engine.acceleration) || '').toLowerCase();
  const id = String((engine && engine.id) || '').toLowerCase();
  const joined = ids.join(',');
  if (accel.includes('cuda') || id.includes('cuda')) return { CUDA_VISIBLE_DEVICES: joined };
  if (accel.includes('rocm') || accel.includes('hip') || id.includes('rocm')) return { HIP_VISIBLE_DEVICES: joined };
  if (accel.includes('vulkan') || id.includes('vulkan')) return { GGML_VK_VISIBLE_DEVICES: joined };
  return {};
}

/** Family: llama.cpp — llama-server with CLI flags. */
class LlamaCppAdapter {
  /**
   * @param {object} descriptor declarative engine descriptor
   * @param {object} installed install state { customPath, activeVersionDir }
   * @param {object} [capabilities] capabilities.probe() result — gates flag
   *   emission so flags unknown to the installed build are never sent.
   */
  constructor(descriptor, installed, capabilities) {
    this.d = descriptor;
    this.installed = installed || {};
    this.caps = capabilities || null;
    this._supported = capabilities
      ? require('./capabilities').supportedServerFlags(capabilities)
      : null;
  }

  /** Emit a flag only when the probed binary supports it (null = omit). */
  _flag(id, flag, ...values) {
    if (this._supported && !this._supported.has(id)) return null;
    return values.length ? [flag, ...values.map(String)] : [flag];
  }

  /**
   * Emit newer llama.cpp flags unless the capability probe explicitly reports
   * the flag as unsupported. Older probes do not know these ids, so absence
   * must not silently disable a feature the user deliberately configured.
   */
  _flagLoose(id, flag, ...values) {
    const probed = this.caps && this.caps.helpFlags;
    if (probed && Object.prototype.hasOwnProperty.call(probed, id) && probed[id] === false) return null;
    return values.length ? [flag, ...values.map(String)] : [flag];
  }

  executablePath() {
    const bin = this.d.serverBinary;
    const exe = process.platform === 'win32' ? bin + '.exe' : bin;
    // 1) explicit custom path from user settings
    if (this.installed.customPath) {
      const p = findExecutable(this.installed.customPath);
      if (p) return p;
      throw new EngineError(`Configured executable not found: ${this.installed.customPath}`, 'binary-missing');
    }
    // 2) active installed version dir (root, bin/, build/bin/, or one wrapper folder)
    const active = this.installed.activeVersionDir;
    if (active) {
      const p = findInstalledBinary(active, exe);
      if (p) return p;
    }
    // 3) PATH
    const onPath = findExecutable(exe);
    if (onPath) return onPath;
    throw new EngineError(
      `llama-server not found for engine "${this.d.id}". Install it in Inference Engines, or set a custom executable path.`,
      'binary-missing');
  }

  /**
   * Map Black Mirror params → llama-server CLI args.
   * Every user value is passed through verbatim; undefined values are omitted.
   * Context length is passed EXACTLY as configured. No silent reduction.
   */
  buildServerArgs(modelPath, params, network) {
    const p = params || {};
    const num = (v, dflt) => (typeof v === 'number' && !isNaN(v) ? v : dflt);
    const args = ['-m', modelPath, '--host', network.bind, '--port', String(network.port)];
    // Tool calling needs llama.cpp's Jinja chat-template path so the model
    // receives tool definitions and emits OpenAI-format tool_calls. Enabled
    // by default; an explicit toolCalling:false keeps the legacy template.
    const toolCalling = p.toolCalling !== false;
    // Agent Mode / tool calling is sensitive to truncated tool-call JSON, so
    // speculative decoding is suppressed whenever either is active.
    const speculativeSuppressed = toolCalling || p.agentMode === true || p.agentMode === 'on';
    // Default flags registered with a custom binary apply before explicit
    // profile flags, so a user's launch/profile parameters can override them.
    if (this.installed && this.installed.customDefaultFlags) {
      const defaults = stripLegacyFlags(splitArgs(this.installed.customDefaultFlags));
      args.push(...(speculativeSuppressed ? stripSpeculativeFlags(defaults) : defaults));
    }
    const jinja = toolCalling ? this._flag('jinja', '--jinja') : null;
    if (jinja) args.push(...jinja);

    args.push('--ctx-size', String(num(p.contextLength, 8192)));
    if (p.threads !== undefined && p.threads !== null) args.push('--threads', String(p.threads));
    if (p.threadsBatch !== undefined && p.threadsBatch !== null) args.push('--threads-batch', String(p.threadsBatch));
    if (p.gpuLayers !== undefined && p.gpuLayers !== null) args.push('--n-gpu-layers', String(p.gpuLayers));
    if (p.batchSize !== undefined && p.batchSize !== null) args.push('--batch-size', String(p.batchSize));
    if (p.parallelSlots !== undefined && p.parallelSlots !== null && p.parallelSlots > 1) {
      const par = this._flag('parallelSlots', '--parallel', p.parallelSlots);
      if (par) args.push(...par);
    }
    if (p.kvUnified === true) {
      const unified = this._flagLoose('kvUnified', '--kv-unified');
      if (unified) args.push(...unified);
    }
    const cacheReuse = Number(p.cacheReuse);
    if (Number.isFinite(cacheReuse) && cacheReuse > 0) {
      const cr = this._flagLoose('cacheReuse', '--cache-reuse', Math.floor(cacheReuse));
      if (cr) args.push(...cr);
    }
    const slotSavePath = p.slotSavePath !== undefined && p.slotSavePath !== null
      ? String(p.slotSavePath).trim() : '';
    const slotSaving = p.slotSaveEnabled !== false && slotSavePath.length > 0;
    if (slotSaving) {
      if (/[\u0000\r\n]/.test(slotSavePath)) {
        throw new EngineError('Slot cache path contains invalid characters', 'bad-slot-path');
      }
      const sp = this._flagLoose('slotSavePath', '--slot-save-path', slotSavePath);
      if (sp) args.push(...sp);
    }
    const kType = p.kvCacheTypeK || p.kvCacheType;
    const vType = p.kvCacheTypeV || p.kvCacheType;
    const kQuant = !!(kType && kType !== 'f16');
    const vQuant = !!(vType && vType !== 'f16');
    // llama.cpp v1.0 FP8 KV cache: always use the short -ctk/-ctv flags.
    if (kQuant) {
      const k = this._flag('kvCacheK', '-ctk', kType);
      if (k) args.push(...k);
    }
    if (vQuant) {
      const v = this._flag('kvCacheV', '-ctv', vType);
      if (v) args.push(...v);
    }
    if (p.useMmap === false) {
      // --no-mmap was removed in favor of --load-mode none.
      const loadMode = this._flag('loadMode', '--load-mode', 'none');
      if (loadMode) args.push(...loadMode);
    }
    if (p.flashAttention || kQuant || vQuant) {
      // Quantized and FP8 KV caches require flash attention; use auto when
      // the user did not explicitly enable it (or on).
      const fa = this._flag('flashAttention', '-fa', p.flashAttention ? 'on' : 'auto');
      if (fa) args.push(...fa);
    }
    // Thinking mode (llama.cpp b12359+):
    //   on   → structured reasoning extraction + reasoning switch on
    //   off  → --reasoning off and --reasoning-budget 0 (forces end-of-think)
    //   auto → leave server defaults; per-request kwargs still apply
    if (p.thinkingMode === 'on') {
      const rf = this._flag('thinking', '--reasoning-format', 'deepseek');
      if (rf) args.push(...rf);
      const rs = this._flag('reasoningSwitch', '--reasoning', 'on');
      if (rs) args.push(...rs);
    } else if (p.thinkingMode === 'off') {
      const rs = this._flag('reasoningSwitch', '--reasoning', 'off');
      if (rs) args.push(...rs);
      const rb = this._flag('reasoningBudget', '--reasoning-budget', 0);
      if (rb) args.push(...rb);
      // Keep jinja for chat_template_kwargs / budget when tool calling is on.
      if (toolCalling && !args.includes('--jinja')) {
        const jinjaOff = this._flag('jinja', '--jinja');
        if (jinjaOff) args.push(...jinjaOff);
      }
    }
    if (p.cpuMoeLayers) {
      const moe = this._flag('cpuMoeLayers', '--n-cpu-moe', p.cpuMoeLayers);
      if (moe) args.push(...moe);
    }
    if (p.cpuMoe === true) {
      const moeAll = this._flag('cpuMoe', '-cmoe');
      if (moeAll) args.push(...moeAll);
    }
    if (p.moeCacheMib !== undefined && p.moeCacheMib !== null && p.moeCacheMib !== '') {
      const mib = Number(p.moeCacheMib);
      if (Number.isFinite(mib) && mib > 0) {
        const cache = this._flag('moeCacheMib', '--moe-cache-mib', Math.round(mib));
        if (cache) args.push(...cache);
      }
    }
    if (p.moeCacheCpuShare !== undefined && p.moeCacheCpuShare !== null && p.moeCacheCpuShare !== '') {
      const share = Number(p.moeCacheCpuShare);
      if (Number.isFinite(share) && share > 0) {
        const clamped = Math.min(1, Math.max(0, share));
        const cpuShare = this._flag('moeCacheCpuShare', '--moe-cache-cpu-share', clamped);
        if (cpuShare) args.push(...cpuShare);
      }
    }
    if (p.mainGpu !== undefined && p.mainGpu !== null && p.mainGpu !== '' && Number(p.mainGpu) >= 0) {
      const mg = this._flag('mainGpu', '--main-gpu', p.mainGpu);
      if (mg) args.push(...mg);
    }
    if (p.tensorSplit && String(p.tensorSplit).trim()) {
      const ts = this._flag('tensorSplit', '--tensor-split', String(p.tensorSplit).trim());
      if (ts) args.push(...ts);
    }
    if (p.splitMode && p.splitMode !== 'none') {
      const sm = this._flag('splitMode', '--split-mode', p.splitMode);
      if (sm) args.push(...sm);
    }
    if (p.gpuDevices && String(p.gpuDevices).trim()) {
      const dv = this._flag('gpuDevices', '--device', String(p.gpuDevices).trim());
      if (dv) args.push(...dv);
    }
    if (p.mmprojPath) {
      const mm = this._flag('mmproj', '--mmproj', p.mmprojPath);
      if (mm) args.push(...mm);
    }
    // Distributed inference: llama-server accepts a comma-separated list of
    // remote rpc-server endpoints. Disabled/invalid entries are ignored.
    const rpcWorkers = parseRpcWorkerList(
      p.rpcWorkers !== undefined ? p.rpcWorkers : (p.rpcEndpoints !== undefined ? p.rpcEndpoints : p.rpcWorkerIds)
    );
    if (rpcWorkers.length) args.push('--rpc', rpcWorkers.join(','));
    // Speculative decoding (llama.cpp -md): only emitted when tool calling /
    // Agent Mode is not active. Draft paths are passed verbatim as one arg.
    if (!speculativeSuppressed && p.draftModelId) {
      const draftPath = String(p.draftModelId).trim();
      if (draftPath && !draftPath.includes('\u0000')) {
        args.push('-md', draftPath);
        const draftMax = normalizeDraftMax(p.draftMax);
        if (draftMax != null) args.push('--draft-max', String(draftMax));
      }
    }
    // LoRA adapters: --lora for scale 1, --lora-scaled <path>:<scale> otherwise.
    const loras = normalizeLoraAdapters(p.loras || p.loraAdapters);
    for (const lora of loras) {
      if (lora.scale === 1) args.push('--lora', lora.path);
      else args.push('--lora-scaled', `${lora.path}:${formatLoraScale(lora.scale)}`);
    }
    if (p.extraArgs) {
      // Use the same quote-aware splitter as custom defaults so paths with
      // spaces survive (and no shell ever sees these arguments).
      const extra = stripLegacyFlags(splitArgs(p.extraArgs));
      for (const a of (speculativeSuppressed ? stripSpeculativeFlags(extra) : extra)) args.push(a);
    }
    // llama.cpp v1.0+ refuses built-in server tools/MCP on a non-loopback host
    // without authentication. Auto-generate and pass an API key (never
    // --allow-unauthenticated-tools) so the server starts securely. The key is
    // written back to params so controller/server listings can expose it to
    // local clients.
    const nonLoopback = !isLoopbackBind(network && network.bind);
    const toolsEnabled = p.toolCalling !== false
      || p.mcpEnabled === true
      || (Array.isArray(p.mcpServers) && p.mcpServers.length > 0);
    if (nonLoopback && toolsEnabled) {
      const key = (typeof p.apiKey === 'string' && p.apiKey.trim()) ? p.apiKey.trim() : generateApiKey();
      try { p.apiKey = key; } catch (_) { /* non-extensible params still get the CLI flag */ }
      args.push('--api-key', key);
    }
    return args;
  }

  /**
   * Backend-specific environment for the spawned process. GPU selection uses
   * the visibility variables understood by CUDA, ROCm/HIP and Vulkan builds.
   */
  buildServerEnv(network, dataDir, params, descriptor) {
    return gpuSelectionEnv(descriptor || this.d, params || {});
  }

  /**
   * Chat-time sampling params (sent per request, OpenAI body).
   * thinkingMode: 'off' explicitly disables thinking via chat_template_kwargs
   * (llama.cpp + --jinja); 'auto' leaves the model's default untouched.
   */
  buildRequestOverrides(params) {
    const p = params || {};
    const out = {};
    if (p.temperature !== undefined) out.temperature = p.temperature;
    if (p.topP !== undefined) out.top_p = p.topP;
    if (p.topK !== undefined) out.top_k = p.topK;           // llama.cpp extension
    if (p.repeatPenalty !== undefined) out.repeat_penalty = p.repeatPenalty; // llama.cpp extension
    if (p.maxTokens !== undefined) out.max_tokens = p.maxTokens;
    if (p.thinkingMode === 'off') {
      // Explicit disable — never merely omit the parameter.
      // chat_template_kwargs covers Qwen3/Qwen3.5 jinja templates;
      // reasoning_budget 0 covers models that open a think tag by default.
      out.chat_template_kwargs = { enable_thinking: false };
      out.reasoning_budget = 0;
      out.think = false;
    } else if (p.thinkingMode === 'on') {
      out.chat_template_kwargs = { enable_thinking: true };
      out.think = true;
    }
    return out;
  }

  static parseVersionOutput(text, regexStr) {
    const re = new RegExp(regexStr);
    const m = String(text || '').match(re);
    if (m) return { build: m[1], commit: m[2] || null, label: `b${m[1]}${m[2] ? ' (' + m[2] + ')' : ''}` };
    // llama.cpp b12678+: "version: 1.0.0-dev (build 12678, commit c74c71a6f)"
    const modern = String(text || '').match(/version:\s*\S+\s*\(build\s+(\d+),\s*commit\s+([0-9a-f]+)\)/i);
    if (modern) return { build: modern[1], commit: modern[2], label: `b${modern[1]} (${modern[2]})` };
    return null;
  }

  async listModels() {
    return null; // llama.cpp loads explicit GGUF paths; library-driven
  }
}

/** Family: Ollama — externally managed service, models from its registry. */
class OllamaAdapter {
  constructor(descriptor, installed) {
    this.d = descriptor;
    this.installed = installed || {};
  }

  executablePath() {
    const exe = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
    if (this.installed.customPath) {
      const p = findExecutable(this.installed.customPath);
      if (p) return p;
      throw new EngineError(`Configured ollama executable not found: ${this.installed.customPath}`, 'binary-missing');
    }
    const active = this.installed.activeVersionDir;
    if (active) {
      const p = findInstalledBinary(active, exe);
      if (p) return p;
    }
    const onPath = findExecutable(exe);
    if (onPath) return onPath;
    throw new EngineError('Ollama not found. Install it (Inference Engines → Install) or set a custom path.', 'binary-missing');
  }

  buildServerArgs() {
    const args = ['serve'];
    if (this.installed && this.installed.customDefaultFlags) args.push(...splitArgs(this.installed.customDefaultFlags));
    return args;
  }

  /**
   * Isolate a Black Mirror-managed Ollama from any system install.
   * Models land under the app data directory, not ~/.ollama.
   */
  buildServerEnv(network, dataDir) {
    const path = require('path');
    const host = `${network && network.bind ? network.bind : '127.0.0.1'}:${network && network.port ? network.port : 11434}`;
    const env = { OLLAMA_HOST: host };
    if (dataDir) env.OLLAMA_MODELS = path.join(dataDir, 'ollama-models');
    return env;
  }

  /**
   * thinkingMode tri-state: 'on' → think:true, 'off' → think:false (explicit
   * disable — Ollama models with thinking enabled by default REQUIRE the
   * explicit false, omission would leave them thinking), 'auto'/undefined →
   * engine default.
   */
  buildRequestOverrides(params, model, thinkingMode) {
    const p = params || {};
    const opts = {};
    if (p.temperature !== undefined) opts.temperature = p.temperature;
    if (p.topP !== undefined) opts.top_p = p.topP;
    if (p.topK !== undefined) opts.top_k = p.topK;
    if (p.repeatPenalty !== undefined) opts.repeat_penalty = p.repeatPenalty;
    if (p.maxTokens !== undefined) opts.num_predict = p.maxTokens;
    if (p.contextLength !== undefined) opts.num_ctx = p.contextLength; // exact, never reduced
    const out = { options: opts };
    if (thinkingMode === 'on') out.think = true;
    else if (thinkingMode === 'off') out.think = false;
    return out;
  }

  static parseVersionOutput(text, regexStr) {
    const m = text.match(new RegExp(regexStr));
    return m ? { build: m[1], commit: null, label: m[1] } : null;
  }

  async listModels(baseUrl, fetchImpl) {
    const res = await (fetchImpl || fetch)(`${baseUrl}/api/tags`);
    if (!res.ok) throw new EngineError(`Ollama API error ${res.status}`, 'api');
    const data = await res.json();
    return (data.models || []).map(m => ({
      id: m.name,
      displayName: m.name,
      sizeBytes: m.size,
      quant: (m.details && m.details.quantization_level) || null,
      architecture: (m.details && m.details.family) || null,
      parameterSize: (m.details && m.details.parameter_size) || null
    }));
  }
}

/** Family: Lemonade — portable server, OpenAI-compatible on its own port. */
class LemonadeAdapter {
  constructor(descriptor, installed) {
    this.d = descriptor;
    this.installed = installed || {};
  }

  _binaryNames() {
    const bases = [this.d && this.d.serverBinary, 'lemond', 'lemonade-server'].filter(Boolean);
    const names = [];
    for (const base of bases) {
      const exe = process.platform === 'win32'
        ? (base.endsWith('.exe') ? base : `${base}.exe`)
        : base;
      if (!names.includes(exe)) names.push(exe);
    }
    return names;
  }

  _resolveExecutable() {
    const names = this._binaryNames();
    if (this.installed.customPath) return findExecutable(this.installed.customPath);
    const active = this.installed.activeVersionDir;
    if (active) {
      for (const exe of names) {
        const p = findInstalledBinary(active, exe);
        if (p) return p;
      }
    }
    for (const exe of names) {
      const onPath = findExecutable(exe);
      if (onPath) return onPath;
    }
    return null;
  }

  _usesLegacyServer() {
    const resolved = this._resolveExecutable();
    if (resolved) return path.basename(resolved).toLowerCase().startsWith('lemonade-server');
    // Keep argument selection testable when a configured path is not present.
    return Boolean(this.installed.customPath
      && path.basename(String(this.installed.customPath)).toLowerCase().startsWith('lemonade-server'));
  }

  executablePath() {
    const resolved = this._resolveExecutable();
    if (resolved) return resolved;
    if (this.installed.customPath) {
      throw new EngineError(`Configured lemonade executable not found: ${this.installed.customPath}`, 'binary-missing');
    }
    throw new EngineError('Lemonade Server not found. Install it from Inference Engines.', 'binary-missing');
  }

  buildServerArgs(modelName, params, network) {
    // Legacy lemonade-server used a `serve` subcommand; current embeddable
    // builds ship the standalone lemond daemon, which takes flags directly.
    const args = this._usesLegacyServer() ? ['serve'] : [];
    if (network && network.port) args.push('--port', String(network.port));
    if (this.installed && this.installed.customDefaultFlags) args.push(...splitArgs(this.installed.customDefaultFlags));
    if (network && network.bind && network.bind !== '127.0.0.1') args.push('--host', network.bind);
    if (params && params.extraArgs) {
      for (const a of String(params.extraArgs).split(/\s+/).filter(Boolean)) args.push(a);
    }
    return args;
  }

  buildRequestOverrides(params) {
    const p = params || {};
    const out = {};
    if (p.temperature !== undefined) out.temperature = p.temperature;
    if (p.topP !== undefined) out.top_p = p.topP;
    if (p.maxTokens !== undefined) out.max_tokens = p.maxTokens;
    return out;
  }

  static parseVersionOutput(text, regexStr) {
    const m = text.match(new RegExp(regexStr));
    return m ? { build: m[1], commit: null, label: m[1] } : null;
  }

  async listModels(baseUrl, fetchImpl) {
    const res = await (fetchImpl || fetch)(`${baseUrl}/api/v1/models`);
    if (!res.ok) throw new EngineError(`Lemonade API error ${res.status}`, 'api');
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.models || data.data || []);
    return list.map(m => ({
      id: m.id || m.model || m.name,
      displayName: m.name || m.id || m.model,
      sizeBytes: m.size || null,
      quant: null, architecture: null, parameterSize: null
    }));
  }
}

/**
 * Family: LM Studio — the server runs inside LM Studio's own daemon, so its
 * descriptor is lifecycle "attach" (see ServerController): Black Mirror
 * connects to it and never spawns, loads or stops anything. Chat requests
 * address models by the key LM Studio lists.
 */
class LmStudioAdapter {
  constructor(descriptor, installed) {
    this.d = descriptor;
    this.installed = installed || {};
  }

  executablePath() {
    const exe = this.d.serverBinary || 'lms';
    if (this.installed.customPath) {
      const p = findExecutable(this.installed.customPath);
      if (p) return p;
      throw new EngineError(`Configured executable not found: ${this.installed.customPath}`, 'binary-missing');
    }
    const onPath = findExecutable(exe);
    if (onPath) return onPath;
    throw new EngineError(`${this.d.displayName || 'LM Studio'} CLI ("${exe}") not found. Install it or set a custom executable path.`, 'binary-missing');
  }

  buildRequestOverrides(params) {
    const p = params || {};
    const out = {};
    if (p.temperature !== undefined) out.temperature = p.temperature;
    if (p.topP !== undefined) out.top_p = p.topP;
    if (p.maxTokens !== undefined) out.max_tokens = p.maxTokens;
    return out;
  }

  static parseVersionOutput(text, regexStr) {
    const m = String(text || '').match(new RegExp(regexStr));
    return m ? { build: m[1], commit: null, label: m[1] } : null;
  }

  /**
   * Models in the engine's library that can answer chat requests, with their
   * current load state (embedding models are left out). Also the reachability
   * check: an unreachable server fails with guidance on how to start it.
   */
  async listModels(baseUrl, fetchImpl, opts = {}) {
    const fetchFn = fetchImpl || fetch;
    const apiKey = opts && opts.apiKey ? String(opts.apiKey) : '';
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const positive = v => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    let res;
    try {
      res = await fetchFn(`${baseUrl}/api/v0/models`, { headers, signal: AbortSignal.timeout(8000) });
    } catch (e) {
      throw new EngineError(
        `LM Studio's local server is not reachable at ${baseUrl} (${e.message}). Start it in LM Studio (Developer → Start Server) or run "lms server start".`,
        'unreachable');
    }
    if (!res.ok) throw new EngineError(`LM Studio API error ${res.status} at ${baseUrl}`, 'api');
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.models || data.data || []);
    // /api/v1/models is the newer LM Studio REST API. It reports loaded
    // instances with the real loaded context_length when v0 omits it.
    const v1ByKey = new Map();
    try {
      const v1res = await fetchFn(`${baseUrl}/api/v1/models`, { headers, signal: AbortSignal.timeout(8000) });
      if (v1res && v1res.ok) {
        const v1 = await v1res.json();
        const v1list = Array.isArray(v1) ? v1 : (v1.models || v1.data || []);
        for (const m of (Array.isArray(v1list) ? v1list : [])) {
          if (!m || typeof m !== 'object') continue;
          const key = m.key || m.id || m.model || m.name;
          if (key) v1ByKey.set(String(key), m);
        }
      }
    } catch (_) { /* older LM Studio: use /api/v0/models only */ }
    const out = [];
    const seen = new Set();
    for (const m of (Array.isArray(list) ? list : [])) {
      if (!m || (m.type || 'llm') === 'embeddings') continue;
      const key = m.id || m.model || m.name;
      if (!key) continue;
      seen.add(String(key));
      const v1m = v1ByKey.get(String(key)) || null;
      const instances = v1m && Array.isArray(v1m.loaded_instances) ? v1m.loaded_instances : [];
      const v1Context = instances.length
        ? positive(instances[0] && instances[0].config && instances[0].config.context_length)
        : null;
      const loadedContextLength = positive(m.loaded_context_length) || v1Context;
      const maxContextLength = positive(m.max_context_length) || (v1m ? positive(v1m.max_context_length) : null);
      const isLoaded = m.state === 'loaded' || instances.length > 0;
      out.push({
        id: key,
        displayName: (v1m && v1m.display_name) || key,
        state: isLoaded ? 'loaded' : (m.state || 'not-loaded'),
        quant: m.quantization || null,
        architecture: m.arch || null,
        parameterSize: null,
        loadedContextLength,
        maxContextLength,
        // A loaded model's real limit is the loaded context. Never substitute the
        // model maximum there: LM Studio may load it with a smaller default.
        contextLength: loadedContextLength || (isLoaded ? null : maxContextLength) || null
      });
    }
    // Models that only /api/v1/models lists (newer LM Studio versions).
    for (const [key, v1m] of v1ByKey) {
      if (seen.has(key)) continue;
      if ((v1m.type || 'llm') === 'embeddings') continue;
      const instances = Array.isArray(v1m.loaded_instances) ? v1m.loaded_instances : [];
      const loadedContextLength = instances.length
        ? positive(instances[0] && instances[0].config && instances[0].config.context_length)
        : null;
      const maxContextLength = positive(v1m.max_context_length);
      const isLoaded = instances.length > 0;
      out.push({
        id: key,
        displayName: v1m.display_name || key,
        state: isLoaded ? 'loaded' : 'not-loaded',
        quant: v1m.quantization || null,
        architecture: v1m.architecture || v1m.arch || null,
        parameterSize: null,
        loadedContextLength,
        maxContextLength,
        contextLength: loadedContextLength || (isLoaded ? null : maxContextLength) || null
      });
    }
    return out;
  }
}

const FAMILY_CLASSES = {
  'llama.cpp': LlamaCppAdapter,
  'ollama': OllamaAdapter,
  'lemonade': LemonadeAdapter,
  'lmstudio': LmStudioAdapter
};

function createAdapter(descriptor, installed, capabilities) {
  const Cls = FAMILY_CLASSES[descriptor.family];
  if (!Cls) throw new EngineError(`Unknown engine family "${descriptor.family}"`, 'family');
  return new Cls(descriptor, installed, capabilities);
}

module.exports = {
  PARAM_SCHEMA, EngineError, LlamaCppAdapter, OllamaAdapter, LemonadeAdapter, LmStudioAdapter,
  createAdapter, FAMILY_CLASSES, parseGpuDeviceIndices, gpuSelectionEnv, splitArgs,
  stripLegacyFlags, isLoopbackBind, generateApiKey, LEGACY_REMOVED_FLAGS,
  normalizeLoraAdapters, clampLoraScale, normalizeDraftMax
};
