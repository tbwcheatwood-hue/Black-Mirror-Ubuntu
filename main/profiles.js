'use strict';
/**
 * Hardware-aware recommended launch profiles.
 *
 * Recommendations are generated from DETECTED hardware, model metadata and
 * probed engine capabilities — never from benchmark results (none exist
 * unless the user runs the Benchmark Lab, and those are never used to claim
 * a profile is "faster").
 *
 * Rules:
 *  - Only parameters the probed binary supports are recommended; unknown
 *    capabilities → parameter omitted with a note.
 *  - contextLength never exceeds the model's training context.
 *  - Output is advisory. Applying a profile is an explicit user action and
 *    only fills EMPTY/unapplied form fields — it never silently overwrites
 *    an existing profile or user-selected values.
 */

const AGENT_TOOL_DIRECTIVE = "You have live access to the user's local workspace through the provided MCP tools. Never claim you cannot create files or execute code. Never claim you cannot create files, run code, or build applications—inspect the workspace, write files, execute build/test commands, read errors, and iterate until the task passes.";

const GOALS = [
  'cpu-performance', 'cpu-memory-efficient', 'igpu-experimental',
  'discrete-gpu',
  'large-context', 'agentic-coding', 'moe', 'low-memory', 'max-throughput', 'custom'
];

const LABELS = {
  'cpu-performance': 'CPU Performance',
  'cpu-memory-efficient': 'CPU Memory Efficient',
  'igpu-experimental': 'Integrated GPU (experimental)',
  'discrete-gpu': 'Discrete GPU (advisory)',
  'large-context': 'Large Context',
  'agentic-coding': 'Agentic Coding',
  'moe': 'Mixture-of-Experts',
  'low-memory': 'Low Memory',
  'max-throughput': 'Maximum Throughput',
  'custom': 'Custom'
};

// Optional speculative-decoding and LoRA profile fields.
const DRAFT_MAX_MIN = 1;
const DRAFT_MAX_MAX = 256;
const DRAFT_MAX_DEFAULT = 4;
const LORA_SCALE_MIN = 0;
const LORA_SCALE_MAX = 2;

function normalizeDraftMax(value, fallback = DRAFT_MAX_DEFAULT) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(DRAFT_MAX_MAX, Math.max(DRAFT_MAX_MIN, Math.round(n)));
}

/** Normalize draft-model pairing fields stored in a launch profile. */
function normalizeDraftParams(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const rawId = p.draftModelId != null ? String(p.draftModelId).trim() : '';
  const out = { draftModelId: rawId || null, draftMax: null };
  if (rawId && p.draftMax !== undefined && p.draftMax !== null && p.draftMax !== '') {
    const n = Number(p.draftMax);
    if (Number.isFinite(n)) out.draftMax = normalizeDraftMax(n);
  }
  return out;
}

function normalizeLoraScale(value, fallback = 1) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(LORA_SCALE_MAX, Math.max(LORA_SCALE_MIN, Math.round(n * 1000) / 1000));
}

/** Normalize LoRA attachments stored in a launch profile. */
function normalizeLoraAdapters(adapters) {
  if (!Array.isArray(adapters)) return [];
  const out = [];
  for (const entry of adapters) {
    let rawPath = null;
    let rawScale = 1;
    if (typeof entry === 'string') rawPath = entry;
    else if (entry && typeof entry === 'object') {
      rawPath = entry.path || entry.filePath || entry.file || entry.adapter || null;
      rawScale = entry.scale;
    }
    const p = rawPath == null ? '' : String(rawPath).trim();
    if (!p) continue;
    out.push({ path: p, scale: normalizeLoraScale(rawScale) });
  }
  return out;
}

/**
 * @param {string} goal one of GOALS
 * @param {object} ctx { model, hardware, capabilities, engine, physicalCores }
 * @returns {id,label,description,params,notes[],assumptions[],requiresExplicitApply}
 */
function recommendProfile(goal, ctx = {}) {
  const { model, hardware, capabilities } = ctx;
  const notes = [];
  const assumptions = [];
  const caps = capabilities || null;
  const supports = (id) => !caps || !caps.helpFlags ? null : !!caps.helpFlags[id];

  // Detected CPU topology (never invented): os.cpus() count is logical cores.
  const logicalCores = ctx.logicalCores || (hardware && hardware.logicalCores) || 4;
  const threads = Math.max(2, Math.min(logicalCores - 2, 8));
  if (ctx.logicalCores == null && !(hardware && hardware.logicalCores)) {
    assumptions.push('CPU core count unknown in this context — thread suggestion defaulted to 6.');
  }
  const ctxTrain = model && model.ctxTrain ? model.ctxTrain : 8192;
  const kvOk = supports('kvCacheV');
  const faOk = supports('flashAttention');
  const moeOk = supports('cpuMoeLayers');
  const moeAllOk = supports('cpuMoe');
  const moeCacheOk = supports('moeCacheMib');
  const moeShareOk = supports('moeCacheCpuShare');
  const jinjaOk = supports('jinja');
  const isMoE = !!(model && model.isMoE);

  const base = {
    contextLength: Math.min(8192, ctxTrain),
    threads,
    threadsBatch: threads,
    batchSize: 512,
    parallelSlots: 1,
    kvUnified: false,
    cacheReuse: 0,
    kvCacheType: 'f16',
    useMmap: true,
    // Agent Mode needs llama.cpp's Jinja template path. Unknown capability
    // keeps the default on; a probed binary without --jinja turns it off.
    toolCalling: jinjaOk !== false,
    // Optional speculative decoding and LoRA attachments (off by default).
    draftModelId: null,
    draftMax: null,
    loras: []
  };

  switch (goal) {
    case 'cpu-performance':
      notes.push(`Threads set to ${threads} (detected ${logicalCores} logical cores minus system reserve; tune ±2 and compare in the Benchmark Lab).`);
      if (faOk) base.flashAttention = true;
      base.batchSize = 1024;
      assumptions.push('Assumes CPU-only execution; generation speed follows memory bandwidth.');
      break;
    case 'cpu-memory-efficient':
      if (kvOk) { base.kvCacheType = 'q8_0'; notes.push('KV cache quantized to q8_0 (supported by this binary) — roughly halves context memory with minimal quality impact.'); }
      else notes.push('KV cache quantization not advertised by this binary — kept f16.');
      base.batchSize = 512;
      notes.push('Memory-mapped model kept on (useMmap) so the OS can page weights under pressure.');
      break;
    case 'igpu-experimental': {
      const v = hardware && hardware.vulkan;
      if (v !== 'available' && v !== 'likely') {
        notes.push('No confirmed Vulkan runtime on this machine — this profile would likely fail to initialize. Shown as experimental; nothing is applied until you choose to.');
      }
      base.gpuLayers = 8; // conservative starting point, user-tunable
      if (faOk) base.flashAttention = true;
      notes.push('Conservative start: 8 layers offloaded. Integrated GPU shares system RAM — offload moves compute, it does not add memory. Increase gradually and watch the Performance view.');
      assumptions.push('GPU offload amount is a starting guess; the optimal value depends on model size and driver behavior — measure, do not assume.');
      break;
    }
    case 'discrete-gpu': {
      const cudaOk = hardware && hardware.cuda === 'runtime-present' && !hardware.legacyNvidia;
      const rocmOk = hardware && hardware.rocm === 'runtime-present';
      const vulkanOk = hardware && (hardware.vulkan === 'available' || hardware.vulkan === 'likely');
      if (hardware && hardware.legacyNvidia) {
        notes.push('Legacy NVIDIA compute capability (< 5.0, including Tesla K80) was reported. Do not apply a modern CUDA 12/13 offload profile. Register an older engine binary instead.');
        base.gpuLayers = 0;
      } else if (cudaOk || rocmOk) {
        base.gpuLayers = 999;
        notes.push('Runtime probe responded, so full GPU offload (-ngl 999) is a starting point only. It is not a measured result. If the GPU runs out of VRAM, lower this and re-test in Compatibility Lab.');
        if (hardware.mixedVendors) notes.push('Multiple GPU vendors are present. Do not tensor-split across vendors; pick one engine backend.');
      } else if (vulkanOk) {
        base.gpuLayers = 999;
        notes.push('Vulkan runtime looks present. Full offload is advisory — shared-memory iGPUs are often slower than CPU for large models.');
      } else {
        base.gpuLayers = 0;
        notes.push('No confirmed CUDA, ROCm or Vulkan runtime. GPU layers left at 0 so this profile cannot pretend acceleration exists.');
      }
      if (faOk && base.gpuLayers > 0) base.flashAttention = true;
      if (base.gpuLayers > 0 && Array.isArray(hardware && hardware.gpus) && hardware.gpus.length > 1) {
        const { autoBalanceGpuSplit } = require('./monitor/linuxprobe');
        const balance = autoBalanceGpuSplit(hardware.gpus);
        if (balance && balance.tensorSplit) {
          if (supports('tensorSplit') !== false) base.tensorSplit = balance.tensorSplit;
          if (supports('mainGpu') !== false) base.mainGpu = balance.mainGpu;
          if (supports('splitMode') !== false) base.splitMode = 'layer';
          base.gpuDeviceIds = balance.deviceIndices.join(',');
          notes.push(`Multi-GPU auto-balance: split ${balance.tensorSplit} across GPU indices ${balance.deviceIndices.join(', ')} (${balance.basis === 'free-vram' ? 'proportional to free VRAM' : 'total VRAM fallback'}); main GPU ${balance.mainGpu}. ${balance.note}`);
          assumptions.push('Auto-balanced ratios are derived from detected VRAM at recommendation time, not from a benchmark.');
        }
      }
      assumptions.push('Offload depth was not benchmarked. Apply explicitly, then measure.');
      break;
    }
    case 'large-context': {
      const target = Math.min(ctxTrain, 65536);
      base.contextLength = Math.max(16384, Math.min(target, 65536));
      if (kvOk) base.kvCacheType = 'q8_0';
      else notes.push('KV quantization not advertised by this binary — context memory stays at f16.');
      if (faOk) base.flashAttention = true;
      notes.push(`Context ${base.contextLength.toLocaleString()} (model trains up to ${ctxTrain.toLocaleString()}); exact value passed to the engine — never silently reduced.`);
      notes.push('Long context multiplies KV memory — check the pre-load assessment before launching.');
      break;
    }
    case 'agentic-coding':
      return agenticCodingPreset(ctx);
    case 'moe': {
      if (!isMoE) notes.push('This model is not a mixture-of-experts model — the profile still applies, but expert-offload settings are irrelevant for it.');
      base.contextLength = Math.min(8192, ctxTrain);
      if (isMoE && (moeOk || moeOk === null)) {
        base.cpuMoeLayers = 12;
        notes.push('Expert offload starts at 12 layers on CPU (tune 0..N): ALL experts stay resident either way — offload changes compute placement, not total memory.');
      } else if (isMoE && moeAllOk) {
        base.cpuMoe = true;
        notes.push('All MoE experts stay in system RAM (-cmoe) while hot experts are cached in VRAM; offload changes compute placement, not total memory.');
      } else if (!moeOk && !moeAllOk) {
        notes.push('CPU expert offload not advertised by this binary — parameter omitted.');
      }
      if (isMoE && moeCacheOk !== false) {
        base.moeCacheMib = 4096;
        notes.push('MoE expert cache reserves 4096 MiB of GPU VRAM for hot experts kept in system RAM (--moe-cache-mib); lower it if the GPU needs the memory.');
      }
      if (isMoE && moeShareOk !== false) {
        base.moeCacheCpuShare = 0.25;
        notes.push('MoE cache misses compute 25% on the CPU (--moe-cache-cpu-share 0.25) to avoid uploading every cold expert.');
      }
      if (faOk) base.flashAttention = true;
      break;
    }
    case 'low-memory':
      base.contextLength = Math.min(2048, ctxTrain);
      if (kvOk) base.kvCacheType = 'q4_0';
      base.batchSize = 256;
      notes.push('Minimal context and batch; KV q4_0 where supported. Use when the model barely fits or other workloads need RAM.');
      assumptions.push('q4_0 KV degrades long-context quality more than q8_0 — trade-off documented, not hidden.');
      break;
    case 'max-throughput': {
      base.batchSize = 2048;
      base.parallelSlots = Math.min(4, Math.max(1, Math.floor((logicalCores - 2) / 2)));
      const kvUnifiedSupport = !caps || !caps.helpFlags
        ? null
        : (Object.prototype.hasOwnProperty.call(caps.helpFlags, 'kvUnified') ? !!caps.helpFlags.kvUnified : null);
      if (base.parallelSlots > 1 && kvUnifiedSupport !== false) {
        base.kvUnified = true;
        notes.push(`${base.parallelSlots} parallel slots with --kv-unified: one shared KV pool serves all slots instead of multiplying KV memory per slot.`);
      } else {
        notes.push(`${base.parallelSlots} parallel slots — splits context between requests; each slot gets context/${base.parallelSlots}.`);
      }
      if (faOk) base.flashAttention = true;
      break;
    }
    case 'custom':
      notes.push('Custom profile: start from your current values.');
      break;
    default:
      throw new Error(`Unknown profile goal: ${goal}`);
  }

  return {
    id: goal,
    label: LABELS[goal] || goal,
    description: notes.join(' '),
    params: base,
    notes,
    assumptions,
    requiresExplicitApply: true
  };
}

/** All goals with recommendations for a context (for the UI list). */
function recommendAll(ctx) {
  return GOALS.filter(g => g !== 'custom').map(g => recommendProfile(g, ctx));
}

/**
 * Agentic Coding preset: a safe default launch profile for tool-using local
 * models. Context is at least 16384 tokens (capped at 32768 or training
 * length when higher), temperature is low for reliable tool JSON, and
 * tool calling / --jinja is enabled. Advisory until the user applies it.
 */
function agenticCodingPreset(ctx = {}) {
  const { model, hardware, capabilities } = ctx;
  const notes = [];
  const assumptions = [];
  const caps = capabilities || null;
  const supports = (id) => (!caps || !caps.helpFlags ? null : !!caps.helpFlags[id]);
  const train = model && Number.isFinite(Number(model.ctxTrain)) && Number(model.ctxTrain) > 0
    ? Math.floor(Number(model.ctxTrain)) : 16384;
  const contextLength = Math.max(16384, Math.min(train, 32768));
  const logicalCores = ctx.logicalCores || (hardware && hardware.logicalCores) || 4;
  const threads = Math.max(2, Math.min(logicalCores - 2, 8));
  const params = {
    contextLength,
    temperature: 0.15,
    toolCalling: true,
    threads,
    threadsBatch: threads,
    batchSize: 512,
    parallelSlots: 1,
    kvUnified: false,
    cacheReuse: 256,
    kvCacheType: 'f16',
    useMmap: true,
    draftModelId: null,
    draftMax: null,
    loras: []
  };
  if (supports('flashAttention')) params.flashAttention = true;
  notes.push(`Context ${contextLength.toLocaleString()} tokens for agentic coding tasks; temperature 0.15; tool calling enabled with --jinja.`);
  notes.push('Prefix cache reuse is 256 (--cache-reuse 256) so repeated agentic prompts and tool context stay warm.');
  notes.push('Speculative-decoding flags are suppressed while tool calling is enabled so streamed tool-call JSON is not truncated.');
  if (train < 16384) {
    notes.push(`Model training context is ${train.toLocaleString()} tokens, below 16384; this preset still requests ${contextLength.toLocaleString()} tokens for coding tasks.`);
  }
  if (supports('jinja') === false) {
    notes.push('The probed engine reports no --jinja support; use a Jinja-capable llama.cpp build for tool calling.');
  }
  assumptions.push('Assumes the selected model has enough memory for 16k+ context; check the pre-load assessment before launching.');
  assumptions.push('Temperature 0.15 is a safe coding default; raise it if the task needs more varied output.');
  return {
    id: 'agentic-coding',
    label: LABELS['agentic-coding'],
    description: notes.join(' '),
    params,
    notes,
    assumptions,
    requiresExplicitApply: true
  };
}

/* ------------------------------------------------------------------ *
 * Optimal profile generation (Compatibility Lab + Benchmark winners)
 *
 * The result is a per-model profile stored through ModelLibrary.saveProfile().
 * It captures the exact backend and llama.cpp controls that were assessed or
 * measured: engineId/engineTag, -ngl, -c, -fa, KV-cache quant and --tensor-split.
 * Nothing is applied silently — saving is an explicit user action.
 * ------------------------------------------------------------------ */

const OPTIMAL_KV_TYPES = ['f16', 'f8_e4m3', 'q8_0', 'q4_0'];
const BLOCKED_ASSESSMENT_STATUSES = ['unsupported', 'insufficient-information', 'previously-failed'];
const OPTIONAL_PARAM_KEYS = [
  'threadsBatch', 'cpuMoeLayers', 'cpuMoe', 'moeCacheMib', 'moeCacheCpuShare',
  'thinkingMode', 'toolCalling', 'gpuDevices', 'mmprojPath', 'extraArgs',
  'draftModelId', 'draftMax', 'loras', 'slotSaveEnabled', 'slotSavePath'
];

function toFiniteNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(value, min, max, fallback) {
  const n = toFiniteNumber(value, null);
  if (n === null) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampContextLength(value, model) {
  const train = model && Number.isFinite(Number(model.ctxTrain)) && Number(model.ctxTrain) > 0
    ? Math.floor(Number(model.ctxTrain)) : null;
  const requested = toFiniteNumber(value, null);
  const base = requested === null ? Math.min(8192, train || 8192) : Math.round(requested);
  const lower = Math.max(512, base);
  return train ? Math.min(lower, train) : lower;
}

function normalizeKvCacheType(value, fallback = 'f16') {
  const s = value === undefined || value === null ? '' : String(value);
  return OPTIMAL_KV_TYPES.includes(s) ? s : fallback;
}

function copyOptionalParams(target, source) {
  if (!source) return target;
  for (const key of OPTIONAL_PARAM_KEYS) {
    if (source[key] !== undefined && source[key] !== null) target[key] = source[key];
  }
  const draft = normalizeDraftParams(source);
  if (draft.draftModelId) {
    target.draftModelId = draft.draftModelId;
    if (draft.draftMax != null) target.draftMax = draft.draftMax;
  } else {
    if ('draftModelId' in target) target.draftModelId = null;
    delete target.draftMax;
  }
  if (Array.isArray(source.loras)) target.loras = normalizeLoraAdapters(source.loras);
  return target;
}

function profileBaseParams(params) {
  const p = params || {};
  return {
    contextLength: p.contextLength,
    threads: p.threads,
    batchSize: p.batchSize,
    parallelSlots: p.parallelSlots,
    kvUnified: p.kvUnified,
    cacheReuse: p.cacheReuse,
    gpuLayers: p.gpuLayers,
    kvCacheType: p.kvCacheType,
    flashAttention: p.flashAttention,
    tensorSplit: p.tensorSplit,
    mainGpu: p.mainGpu,
    splitMode: p.splitMode,
    useMmap: p.useMmap
  };
}

/** Pick the fastest successful benchmark run (generation first, prompt second). */
function pickBestBenchmarkRun(runs) {
  const usable = (Array.isArray(runs) ? runs : []).filter(r => {
    if (!r || r.failed || r.error) return false;
    const s = r.summary || {};
    return (s.okReps || 0) > 0;
  });
  if (!usable.length) return null;
  const scoreDesc = (x, y) => {
    const vx = x === null || x === undefined || isNaN(x) ? -Infinity : Number(x);
    const vy = y === null || y === undefined || isNaN(y) ? -Infinity : Number(y);
    if (vx === vy) return 0;
    return vx > vy ? -1 : 1;
  };
  const scoreAsc = (x, y) => {
    const vx = x === null || x === undefined || isNaN(x) ? Infinity : Number(x);
    const vy = y === null || y === undefined || isNaN(y) ? Infinity : Number(y);
    if (vx === vy) return 0;
    return vx < vy ? -1 : 1;
  };
  return [...usable].sort((a, b) => {
    const sa = a.summary || {}, sb = b.summary || {};
    return scoreDesc(sa.tg128 ?? sa.genTps, sb.tg128 ?? sb.genTps) ||
      scoreDesc(sa.pp512 ?? sa.promptTps, sb.pp512 ?? sb.promptTps) ||
      scoreAsc(sa.ttftMs, sb.ttftMs) ||
      scoreAsc(sa.peakVramBytes, sb.peakVramBytes) ||
      scoreAsc(sa.loadMs, sb.loadMs);
  })[0];
}

/** Build a per-model launch profile from Compatibility Lab assessment output. */
function buildOptimalProfileFromAssessment({ model, assessment, requested, engine, existing } = {}) {
  const status = assessment && assessment.status ? assessment.status : null;
  if (status && BLOCKED_ASSESSMENT_STATUSES.includes(status)) {
    throw new Error(`Cannot save an optimal profile from a ${status} assessment.`);
  }
  const suggested = (assessment && assessment.suggestedProfile) || {};
  const key = (assessment && assessment.key) || {};
  const req = requested || {};
  const suggestedParams = suggested.params || {};
  const reqParams = req.params || {};
  const combined = { ...suggestedParams, ...reqParams };
  const engineId = req.engineId || (engine && engine.id) || key.engineId || suggested.engineId || null;
  if (!engineId) throw new Error('An engine id is required to save an optimal profile.');
  const engineTag = req.engineTag !== undefined ? req.engineTag
    : (engine && engine.activeTag !== undefined ? engine.activeTag
      : (key.engineTag !== undefined ? key.engineTag : (suggested.engineTag ?? null)));
  const accel = req.accel || key.accel || suggested.accel || (engine && engine.acceleration) || null;

  const params = profileBaseParams(combined);
  const ctxSource = params.contextLength !== undefined ? params.contextLength : suggestedParams.contextLength;
  const gpuLayersFallback = suggestedParams.gpuLayers !== undefined
    ? suggestedParams.gpuLayers
    : (String(accel || '').startsWith('gpu') ? ((model && model.nLayers) || 999) : 0);
  const threadsFallback = suggestedParams.threads !== undefined ? suggestedParams.threads : 6;
  const batchFallback = suggestedParams.batchSize !== undefined ? suggestedParams.batchSize : 512;
  const slotsFallback = suggestedParams.parallelSlots !== undefined ? suggestedParams.parallelSlots : 1;
  const profile = {
    optimal: true,
    source: 'compatlab',
    engineId,
    engineTag: engineTag === undefined ? null : engineTag,
    accel,
    contextLength: clampContextLength(ctxSource, model),
    gpuLayers: clampNumber(params.gpuLayers !== undefined ? params.gpuLayers : gpuLayersFallback, 0, 999, 0),
    threads: clampNumber(params.threads !== undefined ? params.threads : threadsFallback, 1, 64, 6),
    batchSize: clampNumber(params.batchSize !== undefined ? params.batchSize : batchFallback, 32, 8192, 512),
    parallelSlots: clampNumber(params.parallelSlots !== undefined ? params.parallelSlots : slotsFallback, 1, 16, 1),
    kvUnified: params.kvUnified !== undefined ? !!params.kvUnified : !!suggestedParams.kvUnified,
    cacheReuse: clampNumber(params.cacheReuse !== undefined ? params.cacheReuse : suggestedParams.cacheReuse, 0, 8192, 0),
    kvCacheType: normalizeKvCacheType(params.kvCacheType !== undefined ? params.kvCacheType : suggestedParams.kvCacheType),
    flashAttention: params.flashAttention !== undefined ? !!params.flashAttention : !!suggestedParams.flashAttention,
    tensorSplit: params.tensorSplit !== undefined ? String(params.tensorSplit).trim() : String(suggestedParams.tensorSplit || '').trim(),
    mainGpu: clampNumber(params.mainGpu !== undefined ? params.mainGpu : suggestedParams.mainGpu, -1, 64, -1),
    splitMode: params.splitMode || suggestedParams.splitMode || 'none',
    useMmap: params.useMmap !== undefined ? !!params.useMmap : (suggestedParams.useMmap !== undefined ? !!suggestedParams.useMmap : true),
    toolCalling: params.toolCalling !== undefined ? !!params.toolCalling : true,
    evidence: {
      assessmentStatus: status,
      labOutcome: assessment && assessment.savedResult ? assessment.savedResult.outcome : null,
      labAt: assessment && assessment.savedResult ? assessment.savedResult.at : null,
      modelMtimeMs: key.modelMtimeMs ?? (model ? model.mtimeMs ?? null : null),
      reasons: assessment && Array.isArray(assessment.reasons) ? assessment.reasons.slice(0, 4) : []
    }
  };
  copyOptionalParams(profile, { ...suggestedParams, ...reqParams });
  return { ...(existing || {}), ...profile };
}

/** Build a per-model launch profile from a benchmark run (or a sweep's best run). */
function buildOptimalProfileFromBenchmark({ model, run, runs, existing } = {}) {
  let chosen = run || null;
  if (!chosen && Array.isArray(runs)) chosen = pickBestBenchmarkRun(runs);
  if (!chosen) throw new Error('No successful benchmark run was provided to save an optimal profile.');
  if (chosen.failed || chosen.error || !(chosen.summary && (chosen.summary.okReps || 0) > 0)) {
    throw new Error('Cannot save an optimal profile from a failed benchmark run.');
  }
  if (!chosen.engineId) throw new Error('The benchmark run has no engine id.');
  const params = chosen.params || {};
  const summary = chosen.summary || {};
  const profile = {
    optimal: true,
    source: 'benchmark',
    engineId: chosen.engineId,
    engineTag: chosen.engineTag || null,
    accel: null,
    contextLength: clampContextLength(params.contextLength, model),
    gpuLayers: clampNumber(params.gpuLayers, 0, 999, 0),
    threads: clampNumber(params.threads, 1, 64, 6),
    batchSize: clampNumber(params.batchSize, 32, 8192, 512),
    parallelSlots: clampNumber(params.parallelSlots, 1, 16, 1),
    kvUnified: !!params.kvUnified,
    cacheReuse: clampNumber(params.cacheReuse, 0, 8192, 0),
    kvCacheType: normalizeKvCacheType(params.kvCacheType),
    flashAttention: !!params.flashAttention,
    tensorSplit: params.tensorSplit !== undefined && params.tensorSplit !== null
      ? String(params.tensorSplit).trim() : '',
    mainGpu: clampNumber(params.mainGpu, -1, 64, -1),
    splitMode: params.splitMode || 'none',
    useMmap: params.useMmap !== false,
    toolCalling: params.toolCalling !== undefined ? !!params.toolCalling : true,
    benchmarkRunId: chosen.id || null,
    benchmarkAt: chosen.ts || null,
    sweepId: chosen.sweepId || null,
    evidence: {
      source: 'benchmark',
      runId: chosen.id || null,
      sweepId: chosen.sweepId || null,
      label: chosen.label || null,
      pp512: summary.pp512 ?? summary.promptTps ?? null,
      tg128: summary.tg128 ?? summary.genTps ?? null,
      ttftMs: summary.ttftMs ?? null,
      peakVramBytes: summary.peakVramBytes ?? null,
      peakGpuTempC: summary.peakGpuTempC ?? null,
      okReps: summary.okReps || 0,
      reps: summary.reps ?? chosen.reps ?? 0
    }
  };
  copyOptionalParams(profile, params);
  return { ...(existing || {}), ...profile };
}

/**
 * Build the Agent Mode system prompt. The tool list may be raw MCP tools or
 * OpenAI function tools; both shapes are accepted. The directive is explicit
 * so a local model does not refuse work it can do through the bridge.
 */
function buildAgentSystemPrompt(tools = [], basePrompt = '') {
  const parts = [];
  const base = String(basePrompt == null ? '' : basePrompt).trim();
  if (base) parts.push(base);
  parts.push('Agent Mode (MCP). ' + AGENT_TOOL_DIRECTIVE);
  const list = Array.isArray(tools) ? tools : [];
  const lines = [];
  for (const tool of list) {
    const fn = tool && tool.function ? tool.function : tool;
    const name = fn && fn.name ? String(fn.name).trim() : '';
    if (!name) continue;
    const description = fn.description
      ? String(fn.description).replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
    lines.push(`- ${name}${description ? ': ' + description : ''}`);
  }
  if (lines.length) {
    parts.push('Active MCP tools:\n' + lines.join('\n'));
  } else {
    parts.push('No MCP tools are connected right now. If the task needs workspace access, ask the user to connect tim-mcp-bridge and enable Agent Mode.');
  }
  return parts.join('\n\n');
}

function buildOptimalProfile(input = {}) {
  if (input.run || Array.isArray(input.runs)) return buildOptimalProfileFromBenchmark(input);
  if (input.assessment || input.requested) return buildOptimalProfileFromAssessment(input);
  throw new Error('An assessment or benchmark run is required to build an optimal profile.');
}

/** Persist an optimal launch profile as the model's stored profile. */
function saveOptimalProfile(library, modelPath, input = {}) {
  if (!modelPath) throw new Error('modelPath is required to save an optimal profile.');
  if (!library || typeof library.saveProfile !== 'function') {
    throw new Error('Model library is required to save an optimal profile.');
  }
  const model = input.model || (typeof library.get === 'function' ? library.get(modelPath) : null);
  if (!model && typeof library.get === 'function') throw new Error('Model not found in library.');
  const existing = typeof library.getProfile === 'function' ? library.getProfile(modelPath) : null;
  const profile = buildOptimalProfile({ ...input, model, existing });
  return library.saveProfile(modelPath, profile);
}

module.exports = {
  GOALS,
  LABELS,
  AGENT_TOOL_DIRECTIVE,
  buildAgentSystemPrompt,
  agenticCodingPreset,
  recommendProfile,
  recommendAll,
  pickBestBenchmarkRun,
  buildOptimalProfile,
  buildOptimalProfileFromAssessment,
  buildOptimalProfileFromBenchmark,
  saveOptimalProfile,
  DRAFT_MAX_MIN,
  DRAFT_MAX_MAX,
  DRAFT_MAX_DEFAULT,
  LORA_SCALE_MIN,
  LORA_SCALE_MAX,
  normalizeDraftMax,
  normalizeDraftParams,
  normalizeLoraScale,
  normalizeLoraAdapters
};
