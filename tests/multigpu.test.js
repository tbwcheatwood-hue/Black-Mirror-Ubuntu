'use strict';
/**
 * Multi-GPU, KV-cache, OOM guardrail and thermal/VRAM warning tests.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { estimateMemory, maxContextForMemory, assess } = require('../main/models/estimate');
const { autoBalanceGpuSplit, parseNvidiaTelemetry } = require('../main/monitor/linuxprobe');
const { evaluateGpuWarnings, mergeGpuDevices } = require('../main/monitor/monitor');
const { LlamaCppAdapter, gpuSelectionEnv, parseGpuDeviceIndices } = require('../main/engines/adapters');
const { recommendProfile } = require('../main/profiles');
const { detectOOM, parseLine, aggregate } = require('../main/server/logparse');
const { ServerController, stepDownGpuLayers, nextOomRetryParams } = require('../main/server/controller');
const { Logger } = require('../main/core/log');
const { findFreePort } = require('../main/server/ports');

const MODEL = {
  sizeBytes: 8 * 1024 ** 3, quant: 'Q4_K_M', nLayers: 32,
  nEmbd: 4096, nHead: 32, nHeadKv: 8, keyLength: 128, valueLength: 128,
  ctxTrain: 131072, isMoE: false, expertCount: 0
};

describe('Multi-GPU KV-cache estimation', () => {
  test('q8_0 and q4_0 use real block sizes and report savings vs f16', () => {
    const f16 = estimateMemory(MODEL, { contextLength: 4096, kvCacheType: 'f16' });
    const q8 = estimateMemory(MODEL, { contextLength: 4096, kvCacheType: 'q8_0' });
    const q4 = estimateMemory(MODEL, { contextLength: 4096, kvCacheType: 'q4_0' });
    assert.equal(f16.kvPerTokenBytes, 4096);
    assert.equal(q8.kvPerTokenBytes, 2176); // 8 KV heads × 256 dims × 8.5 bits / 8
    assert.equal(q4.kvPerTokenBytes, 1152); // 8 KV heads × 256 dims × 4.5 bits / 8
    assert.equal(q8.kvBytesF16, f16.kvBytes);
    assert.equal(q8.kvSavingsPct, 46.9);
    assert.equal(q4.kvSavingsPct, 71.9);
    assert.equal(q4.kvBytes, 32 * 4096 * 1152);
    assert.ok(q8.kvBytes > q4.kvBytes);
  });

  test('max-context ceiling respects weights, overhead and quantized KV cache', () => {
    const weights = 1_000_000_000;
    const model = { ...MODEL, sizeBytes: weights };
    const overhead = 512 * 1024 * 1024;
    const kvPerTokenF16 = 32 * 4096; // layers × KV heads × (K+V dims) × 2 bytes
    const budget = weights + overhead + kvPerTokenF16 * 8192;
    assert.equal(maxContextForMemory(model, budget, { kvCacheType: 'f16' }), 8192);
    const q8Ceiling = maxContextForMemory(model, budget, { kvCacheType: 'q8_0' });
    assert.ok(q8Ceiling > 8192, 'q8_0 fits more context for the same memory');
    assert.equal(maxContextForMemory(model, 1, { kvCacheType: 'f16' }), 0);
    assert.equal(maxContextForMemory(model, 0, { kvCacheType: 'f16' }), null);

    const est = estimateMemory(model, { contextLength: 8192, kvCacheType: 'f16' });
    const verdict = assess(model, est, { freeBytes: budget, totalBytes: 44e9 }, 8192, 1, { kvCacheType: 'f16' });
    assert.equal(verdict.maxContextTokens, 8192);
    assert.equal(verdict.maxContextLimitedBy, 'available memory');
    assert.equal(verdict.requestedContextExceedsCeiling, false);
  });

  test('assessment warns when requested context is above the computed ceiling', () => {
    const weights = 1_000_000_000;
    const model = { ...MODEL, sizeBytes: weights };
    const budget = weights + 512 * 1024 * 1024 + 32 * 4096 * 4096;
    const est = estimateMemory(model, { contextLength: 12000, kvCacheType: 'f16' });
    const verdict = assess(model, est, { freeBytes: budget, totalBytes: 44e9 }, 12000, 1, { kvCacheType: 'f16' });
    assert.equal(verdict.maxContextTokens, 4096);
    assert.equal(verdict.requestedContextExceedsCeiling, true);
    assert.ok(verdict.notes.some(n => /estimated ceiling of 4,096 tokens/.test(n)));
    assert.equal(verdict.kvCacheType, 'f16');
  });
});

describe('Multi-GPU discovery and auto-balance', () => {
  test('parseNvidiaTelemetry reads per-card VRAM, temperature and utilization', () => {
    const text = [
      '0, NVIDIA GeForce RTX 4090, 24576 MiB, 1024 MiB, 23552 MiB, 42, 5',
      '1, NVIDIA GeForce RTX 4090, 24576 MiB, 20480 MiB, 4096 MiB, 83, 99'
    ].join('\n');
    const gpus = parseNvidiaTelemetry(text);
    assert.equal(gpus.length, 2);
    assert.equal(gpus[0].index, 0);
    assert.equal(gpus[0].vramTotalBytes, 24576 * 1024 * 1024);
    assert.equal(gpus[0].vramFreeBytes, 23552 * 1024 * 1024);
    assert.equal(gpus[1].vramUsedBytes, 20480 * 1024 * 1024);
    assert.equal(gpus[1].temperatureC, 83);
    assert.equal(gpus[1].utilizationPercent, 99);
    assert.equal(parseNvidiaTelemetry('[N/A], GPU, [N/A], [N/A], [N/A], [N/A], [N/A]')[0].vramFreeBytes, null);
  });

  test('autoBalanceGpuSplit distributes proportionally to free VRAM and picks the largest card as main', () => {
    const result = autoBalanceGpuSplit([
      { index: 0, name: 'GPU A', vramFreeBytes: 8e9, vramTotalBytes: 12e9 },
      { index: 1, name: 'GPU B', vramFreeBytes: 4e9, vramTotalBytes: 12e9 },
      { index: 2, name: 'iGPU', vramFreeBytes: 4e9, shared: true }
    ]);
    assert.deepEqual(result.ratios, [2, 1]);
    assert.equal(result.tensorSplit, '2,1');
    assert.equal(result.mainGpu, 0);
    assert.deepEqual(result.deviceIndices, [0, 1]);
    assert.equal(result.basis, 'free-vram');
    assert.match(result.note, /free VRAM/i);
  });

  test('autoBalanceGpuSplit falls back to total VRAM and reports honestly when no GPU memory is known', () => {
    const fallback = autoBalanceGpuSplit([
      { index: 1, vramTotalBytes: 8e9 },
      { index: 2, vramTotalBytes: 8e9 }
    ]);
    assert.equal(fallback.basis, 'total-vram');
    assert.equal(fallback.tensorSplit, '1,1');
    assert.equal(fallback.mainGpu, 1);
    assert.deepEqual(fallback.deviceIndices, [1, 2]);

    const none = autoBalanceGpuSplit([{ index: 0, vendor: 'intel', shared: true }]);
    assert.equal(none.basis, 'none');
    assert.equal(none.tensorSplit, '');
    assert.equal(none.mainGpu, null);
    assert.match(none.note, /No GPU with a reported VRAM figure/);
  });

  test('mergeGpuDevices attaches nvidia-smi live fields without duplicating cards', () => {
    const base = [
      { id: 'card0', index: 0, vendor: 'nvidia', name: 'RTX 4090', vramBytes: 12e9 },
      { id: 'card1', index: 1, vendor: 'intel', name: 'UHD 770', shared: true }
    ];
    const live = [{ index: 0, vendor: 'nvidia', name: 'RTX 4090', vramTotalBytes: 12e9, vramUsedBytes: 3e9, vramFreeBytes: 9e9, temperatureC: 55, utilizationPercent: 12 }];
    const merged = mergeGpuDevices(base, live);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].vramFreeBytes, 9e9);
    assert.equal(merged[0].temperatureC, 55);
    assert.equal(merged[0].cudaIndex, 0);
    assert.equal(merged[1].vendor, 'intel');
  });

  test('evaluateGpuWarnings triggers VRAM and thermal thresholds and stays quiet below them', () => {
    const hot = evaluateGpuWarnings([
      { name: 'GPU A', vramTotalBytes: 100, vramUsedBytes: 95, temperatureC: 84 }
    ], { vramWarnPct: 90, tempWarnC: 80 });
    assert.equal(hot.length, 2);
    assert.ok(hot.some(w => w.type === 'vram' && w.severity === 'danger' && /95% used/.test(w.message)));
    assert.ok(hot.some(w => w.type === 'thermal' && w.severity === 'warning' && /84°C/.test(w.message)));
    assert.deepEqual(evaluateGpuWarnings([
      { name: 'GPU B', vramTotalBytes: 100, vramUsedBytes: 40, temperatureC: 60 }
    ], { vramWarnPct: 90, tempWarnC: 80 }), []);
    const freeOnly = evaluateGpuWarnings([
      { name: 'GPU C', vramTotalBytes: 100, vramFreeBytes: 5 }
    ], { vramWarnPct: 90, tempWarnC: 80 });
    assert.ok(freeOnly.some(w => w.type === 'vram' && /95% used/.test(w.message)), 'free-only telemetry still warns');
  });
});

describe('Multi-GPU adapter flags and profile wiring', () => {
  test('gpuSelectionEnv maps indices to CUDA, HIP and Vulkan visibility variables', () => {
    assert.deepEqual(gpuSelectionEnv({ acceleration: 'gpu-cuda', id: 'llamacpp-cuda12' }, { gpuDeviceIds: '0,2' }), { CUDA_VISIBLE_DEVICES: '0,2' });
    assert.deepEqual(gpuSelectionEnv({ acceleration: 'gpu-rocm', id: 'llamacpp-rocm' }, { gpuDeviceIds: '1' }), { HIP_VISIBLE_DEVICES: '1' });
    assert.deepEqual(gpuSelectionEnv({ acceleration: 'gpu-vulkan', id: 'llamacpp-vulkan' }, { gpuDeviceIds: '0 1' }), { GGML_VK_VISIBLE_DEVICES: '0,1' });
    assert.deepEqual(gpuSelectionEnv({ acceleration: 'cpu', id: 'llamacpp-cpu' }, { gpuDeviceIds: '0' }), {});
    assert.deepEqual(gpuSelectionEnv({ acceleration: 'gpu-cuda' }, { gpuDeviceIds: 'abc' }), {});
    assert.deepEqual(parseGpuDeviceIndices('0, 2, bad, 3'), [0, 2, 3]);
  });

  test('llama.cpp CLI emits context, flash attention, KV quant, main GPU, split and tensor split', () => {
    const desc = { id: 'llamacpp-cuda12', family: 'llama.cpp', acceleration: 'gpu-cuda', serverBinary: 'llama-server' };
    const a = new LlamaCppAdapter(desc, {});
    const args = a.buildServerArgs('/m/x.gguf', {
      contextLength: 16384, gpuLayers: 33, flashAttention: true, kvCacheType: 'q4_0',
      mainGpu: 1, tensorSplit: '2,1', splitMode: 'layer', gpuDevices: 'CUDA0'
    }, { port: 9090, bind: '127.0.0.1' });
    assert.equal(args[args.indexOf('--ctx-size') + 1], '16384');
    assert.equal(args[args.indexOf('--n-gpu-layers') + 1], '33');
    assert.ok(args.includes('-fa') && args[args.indexOf('-fa') + 1] === 'on');
    assert.equal(args[args.indexOf('-ctk') + 1], 'q4_0');
    assert.equal(args[args.indexOf('-ctv') + 1], 'q4_0');
    assert.equal(args[args.indexOf('--main-gpu') + 1], '1');
    assert.equal(args[args.indexOf('--tensor-split') + 1], '2,1');
    assert.equal(args[args.indexOf('--split-mode') + 1], 'layer');
    assert.equal(args[args.indexOf('--device') + 1], 'CUDA0');
    assert.deepEqual(a.buildServerEnv({}, null, { gpuDeviceIds: '0,1' }, desc), { CUDA_VISIBLE_DEVICES: '0,1' });

    const splitTypes = a.buildServerArgs('/m/x.gguf', { contextLength: 2048, kvCacheTypeK: 'q8_0', kvCacheTypeV: 'f16' }, { port: 1, bind: '127.0.0.1' });
    assert.equal(splitTypes[splitTypes.indexOf('-ctk') + 1], 'q8_0');
    assert.ok(!splitTypes.includes('-ctv'), 'f16 V cache stays on the engine default');
    assert.ok(splitTypes.includes('-fa') && splitTypes[splitTypes.indexOf('-fa') + 1] === 'auto');
  });

  test('discrete-gpu profile recommends auto-balanced split fields for multi-GPU hosts', () => {
    const profile = recommendProfile('discrete-gpu', {
      model: { ...MODEL, ctxTrain: 32768 },
      hardware: {
        cuda: 'runtime-present', vulkan: 'likely', logicalCores: 12,
        gpus: [
          { index: 0, name: 'RTX A', vramFreeBytes: 8e9, vramTotalBytes: 12e9 },
          { index: 1, name: 'RTX B', vramFreeBytes: 4e9, vramTotalBytes: 12e9 }
        ]
      },
      capabilities: { helpFlags: { flashAttention: true, tensorSplit: true, mainGpu: true, splitMode: true } },
      logicalCores: 12
    });
    assert.equal(profile.params.tensorSplit, '2,1');
    assert.equal(profile.params.mainGpu, 0);
    assert.equal(profile.params.splitMode, 'layer');
    assert.equal(profile.params.gpuDeviceIds, '0,1');
    assert.ok(profile.notes.some(n => /Multi-GPU auto-balance/.test(n)));
    assert.ok(profile.assumptions.some(n => /not from a benchmark/.test(n)));
  });
});

describe('OOM detection and step-down guardrails', () => {
  test('detectOOM recognises CUDA, Vulkan and ROCm signatures', () => {
    const cuda = detectOOM('ggml_cuda_compute_forward: CUDA error: out of memory');
    assert.equal(cuda.kind, 'oom');
    assert.equal(cuda.backend, 'cuda');
    assert.equal(detectOOM('VK_ERROR_OUT_OF_DEVICE_MEMORY: vkAllocateMemory failed').backend, 'vulkan');
    assert.equal(detectOOM('hipErrorOutOfMemory: out of device memory').backend, 'rocm');
    assert.equal(detectOOM('llama_model_load: loaded model'), null);
    assert.equal(parseLine('CUDA error: out of memory').kind, 'oom');
    assert.equal(aggregate(['CUDA error: out of memory']).oom.backend, 'cuda');
  });

  test('stepDownGpuLayers halves down to zero and refuses to step below zero', () => {
    assert.equal(stepDownGpuLayers(999), 499);
    assert.equal(stepDownGpuLayers(20), 10);
    assert.equal(stepDownGpuLayers(2), 1);
    assert.equal(stepDownGpuLayers(1), 0);
    assert.equal(stepDownGpuLayers(0), null);
    assert.equal(stepDownGpuLayers(undefined), null);
    assert.equal(stepDownGpuLayers(99, { factor: 0.75 }), 74);
    assert.deepEqual(nextOomRetryParams({ gpuLayers: 20, contextLength: 8192 }), { gpuLayers: 10, contextLength: 8192 });
    assert.equal(nextOomRetryParams({ gpuLayers: 0 }), null);
  });

  test('controller detects startup OOM, emits an event and exposes the retry plan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-oom-'));
    const logger = new Logger(path.join(dir, 'logs'));
    const events = [];
    const ctl = new ServerController({
      descriptor: () => ({ id: 'x', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
      adapter: () => ({
        executablePath: () => process.execPath,
        buildServerArgs: () => ['-e', 'console.error("ggml_vulkan: out of memory"); setTimeout(() => process.exit(1), 20)']
      })
    }, logger, { dataDir: dir, readyTimeoutMs: 5000, onEvent: e => events.push(e) });
    const port = await findFreePort(21200 + Math.floor(Math.random() * 500), '127.0.0.1');
    await assert.rejects(
      () => ctl.start({ engineId: 'x', modelPath: '/m/oom.gguf', port, bind: '127.0.0.1', params: { gpuLayers: 20, contextLength: 4096 } }),
      e => e.code === 'oom' && /out of memory/i.test(e.message)
    );
    const oomEvent = events.find(e => e.event === 'server-oom');
    assert.ok(oomEvent, 'server-oom event emitted');
    assert.equal(oomEvent.backend, 'vulkan');
    assert.equal(oomEvent.fromGpuLayers, 20);
    assert.equal(oomEvent.suggestedGpuLayers, 10);
    assert.equal(oomEvent.canRetryLowerNgl, true);
    const rec = ctl.list()[0];
    assert.ok(rec.oom, 'public record carries OOM details');
    assert.equal(rec.suggestedParams.gpuLayers, 10);
    assert.equal(rec.canRetryLowerNgl, true);
    await ctl.stopAll('test-end');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('retryWithLowerNgl stops the failed attempt before starting with lower -ngl', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-oom-manual-'));
    const logger = new Logger(path.join(dir, 'logs'));
    const ctl = new ServerController({ descriptor: () => ({}), adapter: () => ({}) }, logger, { dataDir: dir });
    ctl.processes.set('srv-1', {
      id: 'srv-1', engineId: 'x', model: '/m/a.gguf', port: 1, bind: '127.0.0.1',
      params: { gpuLayers: 20, contextLength: 8192 }, status: 'crashed', mode: 'managed',
      displayName: 'a', logs: []
    });
    let stopped = null;
    let started = null;
    ctl.stop = async id => { stopped = id; return { confirmed: true }; };
    ctl.start = async opts => { started = opts; return { id: 'srv-2', status: 'running', params: opts.params }; };
    const result = await ctl.retryWithLowerNgl('srv-1');
    assert.equal(stopped, 'srv-1');
    assert.equal(started.params.gpuLayers, 10);
    assert.equal(started.autoRetryOnOOM, false);
    assert.equal(result.params.gpuLayers, 10);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('autoRetryOnOOM retries startup with stepped-down -ngl', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-oom-retry-'));
    const logger = new Logger(path.join(dir, 'logs'));
    const calls = [];
    const events = [];
    const ctl = new ServerController({ descriptor: () => ({}), adapter: () => ({}) }, logger, {
      dataDir: dir, onEvent: e => events.push(e)
    });
    ctl._startOnce = async opts => {
      calls.push(opts.params.gpuLayers);
      if (calls.length === 1) {
        const err = new Error('CUDA error: out of memory');
        err.code = 'oom';
        throw err;
      }
      return { id: 'srv-ok', status: 'running', params: opts.params };
    };
    const started = await ctl.start({
      engineId: 'x', modelPath: '/m/retry.gguf', port: 1, bind: '127.0.0.1',
      params: { gpuLayers: 40, contextLength: 8192 }, autoRetryOnOOM: true
    });
    assert.deepEqual(calls, [40, 20]);
    assert.equal(started.params.gpuLayers, 20);
    const retry = events.find(e => e.event === 'server-oom-retry');
    assert.ok(retry);
    assert.equal(retry.attempt, 1);
    assert.equal(retry.fromGpuLayers, 40);
    assert.equal(retry.toGpuLayers, 20);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
