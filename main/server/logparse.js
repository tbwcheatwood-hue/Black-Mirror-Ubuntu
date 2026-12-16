'use strict';
/**
 * Parses inference-engine log output for performance data.
 * llama.cpp llama-server prints lines like:
 *   prompt eval time     =     482.31 ms /   128 tokens (    3.77 tokens per second)
 *   eval time            =   12403.55 ms /   256 tokens (   20.64 tokens per second)
 *   load time            =   ...
 * We extract tokens/second so the dashboard shows server-reported numbers
 * (never fabricated).
 */
const PROMPT_RE = /prompt eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens\s*\(\s*([\d.]+)\s*tokens per second\)/i;
const EVAL_RE = /eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+)\s*tokens\s*\(\s*([\d.]+)\s*tokens per second\)/i;
const LOAD_RE = /load time\s*=\s*([\d.]+)\s*ms/i;
const MODEL_LOADED_RE = /model loaded|load_tensors:.*loaded|service start|server is listening/i;

// Known GPU out-of-memory signatures from the three llama.cpp GPU backends
// (and the generic allocator failures that wrap them).
const OOM_PATTERNS = [
  {
    backend: 'cuda',
    re: /(?:CUDA error:\s*out of memory|CUDA_ERROR_OUT_OF_MEMORY|cuMemAlloc[^\n]*failed|cudaMalloc[^\n]*failed|cudaMallocAsync[^\n]*failed|CUBLAS_STATUS_ALLOC_FAILED|ggml_cuda[^\n]*(?:out of memory|alloc[^\n]*failed)|failed to allocate[^\n]*CUDA|CUDA[^\n]*out of memory)/i
  },
  {
    backend: 'vulkan',
    re: /(?:VK_ERROR_OUT_OF_DEVICE_MEMORY|VK_ERROR_OUT_OF_HOST_MEMORY|vk::[^\n]*(?:allocateMemory|OutOfDeviceMemory)|Vulkan[^\n]*out of (?:device )?memory|ggml_vulkan[^\n]*(?:out of memory|alloc[^\n]*failed)|failed to allocate[^\n]*Vulkan|vulkan[^\n]*device memory)/i
  },
  {
    backend: 'rocm',
    re: /(?:hipErrorOutOfMemory|HIP[^\n]*(?:out of memory|alloc[^\n]*failed)|ROCm[^\n]*out of memory|amdgpu[^\n]*(?:out of memory|VRAM)|ggml_hip[^\n]*(?:out of memory|alloc[^\n]*failed)|failed to allocate[^\n]*(?:HIP|ROCm))/i
  },
  {
    backend: 'unknown',
    re: /(?:(?:ggml|llama|ggml_gallocr_needs_realloc|alloc_tensor_range|failed to allocate)[^\n]*(?:out of memory|OOM|device memory|VRAM|buffer size|alloc failed)|(?:out of memory|OOM)[^\n]*(?:device|VRAM|ggml|model load))/i
  }
];

/** Detect a GPU out-of-memory failure in one server log line. */
function detectOOM(line) {
  const text = String(line || '');
  if (!text) return null;
  for (const p of OOM_PATTERNS) {
    if (p.re.test(text)) {
      return { kind: 'oom', backend: p.backend, message: text.trim() };
    }
  }
  return null;
}

/**
 * Feed a raw log line; returns one of:
 *  { kind: 'prompt_eval', ms, tokens, tps }
 *  { kind: 'eval',        ms, tokens, tps }
 *  { kind: 'load',        ms }
 *  { kind: 'ready' }
 *  { kind: 'oom', backend, message }
 *  null
 */
function parseLine(line) {
  const text = String(line == null ? '' : line);
  let m = text.match(PROMPT_RE);
  if (m) return { kind: 'prompt_eval', ms: parseFloat(m[1]), tokens: parseInt(m[2], 10), tps: parseFloat(m[3]) };
  m = text.match(EVAL_RE);
  if (m) return { kind: 'eval', ms: parseFloat(m[1]), tokens: parseInt(m[2], 10), tps: parseFloat(m[3]) };
  m = text.match(LOAD_RE);
  if (m) return { kind: 'load', ms: parseFloat(m[1]) };
  const oom = detectOOM(text);
  if (oom) return oom;
  if (MODEL_LOADED_RE.test(text) && !/eval/i.test(text)) return { kind: 'ready' };
  return null;
}

/** Aggregate parsed stats over a stream of lines. */
function aggregate(lines) {
  const stats = {
    promptTps: null, genTps: null, lastPromptMs: null, lastGenMs: null,
    loadMs: null, readySeen: false, oom: null
  };
  for (const line of (Array.isArray(lines) ? lines : [])) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.kind === 'prompt_eval') { stats.promptTps = p.tps; stats.lastPromptMs = p.ms; }
    else if (p.kind === 'eval') { stats.genTps = p.tps; stats.lastGenMs = p.ms; }
    else if (p.kind === 'load') stats.loadMs = p.ms;
    else if (p.kind === 'ready') stats.readySeen = true;
    else if (p.kind === 'oom' && !stats.oom) stats.oom = { backend: p.backend, message: p.message };
  }
  return stats;
}

module.exports = { parseLine, aggregate, detectOOM, OOM_PATTERNS, PROMPT_RE, EVAL_RE };
