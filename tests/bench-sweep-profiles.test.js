'use strict';
/**
 * Subagent 5 verification:
 *  - parameter sweep matrix expansion + validation
 *  - sequential sweep execution with mock engine, peak VRAM/temp capture
 *  - aggregation + winner selection + CSV export
 *  - optimal profile generation from Compatibility Lab assessment and benchmark winners
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  BenchRunner, expandSweepMatrix, aggregateSweep, resultsToCsv, isSweepConfig
} = require('../main/benchmark/bench');
const {
  assessCompatibility, suggestOptimalParams
} = require('../main/compatlab/assessor');
const {
  pickBestBenchmarkRun, buildOptimalProfile, saveOptimalProfile
} = require('../main/profiles');
const { ServerController } = require('../main/server/controller');
const { Logger } = require('../main/core/log');
const { JsonStore } = require('../main/core/store');
const { findFreePort } = require('../main/server/ports');
const MOCK_ENGINE = path.join(__dirname, 'helpers', 'mockengine.js');

const GOOD_MODEL = {
  path: '/models/demo.gguf',
  invalid: false,
  architecture: 'llama',
  quant: 'Q4_K_M',
  isMoE: false,
  sizeBytes: 4e9,
  ctxTrain: 32768,
  nLayers: 32,
  mtimeMs: 1700000000000
};

const GOOD_ENGINE = {
  id: 'llamacpp-vulkan',
  displayName: 'llama.cpp (Vulkan)',
  family: 'llama.cpp',
  acceleration: 'gpu-vulkan',
  installed: true,
  status: 'available',
  statusCategory: 'experimental',
  activeTag: 'b12359',
  probedHelpFlags: { flashAttention: true, kvCacheK: true, kvCacheV: true },
  probedCapabilities: {
    probed: true,
    kvCacheTypes: ['f16', 'q8_0', 'q4_0'],
    flashAttention: true,
    devices: [{ backend: 'ggml_vulkan', description: 'Test GPU' }]
  }
};

describe('Sweep matrix expansion', () => {
  test('builds the Cartesian product of engines × KV quants × threads × batch sizes', () => {
    const cfg = {
      engineId: 'llamacpp-cpu',
      params: { contextLength: 4096, threads: 6, batchSize: 512, kvCacheType: 'f16', gpuLayers: 0 },
      sweep: {
        engines: ['llamacpp-cuda12', 'llamacpp-vulkan'],
        kvCacheTypes: ['f16', 'q8_0'],
        threads: [4, 8],
        batchSizes: [256, 512]
      }
    };
    assert.equal(isSweepConfig(cfg), true);
    const m = expandSweepMatrix(cfg);
    assert.equal(m.total, 16);
    assert.equal(m.runs.length, 16);
    assert.equal(new Set(m.runs.map(r => r.sweepKey)).size, 16, 'every combination is unique');
    const first = m.runs[0];
    assert.equal(first.engineId, 'llamacpp-cuda12');
    assert.equal(first.params.kvCacheType, 'f16');
    assert.equal(first.params.threads, 4);
    assert.equal(first.params.batchSize, 256);
    assert.equal(first.params.contextLength, 4096, 'base params are preserved');
    assert.equal(first.sweepIndex, 1);
    assert.equal(first.sweepTotal, 16);
    assert.match(first.label, /llamacpp-cuda12/);
    const last = m.runs[m.runs.length - 1];
    assert.equal(last.engineId, 'llamacpp-vulkan');
    assert.equal(last.params.kvCacheType, 'q8_0');
    assert.equal(last.params.threads, 8);
    assert.equal(last.params.batchSize, 512);
    assert.deepEqual(m.dimensions.threads, [4, 8]);
    assert.deepEqual(m.dimensions.batchSizes, [256, 512]);
    assert.equal(m.dimensions.engines.length, 2);
  });

  test('accepts comma-separated strings and engine objects', () => {
    const m = expandSweepMatrix({
      params: { contextLength: 2048 },
      sweep: {
        engines: [{ id: 'llamacpp-cpu', tag: 'b1' }, { engineId: 'llamacpp-vulkan', engineTag: 'b2' }],
        kvCacheTypes: 'f16, q8_0',
        threads: '2,4',
        batchSizes: '128,256'
      }
    });
    assert.equal(m.total, 16);
    assert.equal(m.runs[0].engineTag, 'b1');
    assert.equal(m.runs[0].params.kvCacheType, 'f16');
    assert.equal(m.runs[0].params.threads, 2);
    assert.equal(m.runs[0].params.batchSize, 128);
  });

  test('validates engines, KV formats, thread counts and batch sizes before running', () => {
    const base = {
      engineId: 'x',
      params: { contextLength: 2048 },
      sweep: { engines: ['x'], kvCacheTypes: ['f16'], threads: [4], batchSizes: [128] }
    };
    assert.throws(() => expandSweepMatrix({ ...base, sweep: { ...base.sweep, engines: [] } }), /at least one engine/i);
    assert.throws(() => expandSweepMatrix({ ...base, sweep: { ...base.sweep, kvCacheTypes: ['q5_bad'] } }), /Unsupported KV cache type/i);
    assert.throws(() => expandSweepMatrix({ ...base, sweep: { ...base.sweep, threads: [0] } }), /thread count/i);
    assert.throws(() => expandSweepMatrix({ ...base, sweep: { ...base.sweep, batchSizes: ['abc'] } }), /batch size/i);
  });
});

describe('Sweep aggregation and CSV export', () => {
  const runs = [
    {
      id: 'r1', ts: 1, sweepId: 's1', sweepIndex: 1, label: 'cpu low',
      engineId: 'llamacpp-cpu', engineTag: 'b1', modelPath: '/models/demo.gguf',
      params: { contextLength: 4096, gpuLayers: 0, threads: 4, batchSize: 256, kvCacheType: 'f16', flashAttention: false, tensorSplit: '' },
      summary: { okReps: 1, reps: 1, pp512: 300, tg128: 20, ttftMs: 800, peakVramBytes: null, peakGpuTempC: null, loadMs: 2000 }
    },
    {
      id: 'r2', ts: 2, sweepId: 's1', sweepIndex: 2, label: 'gpu high, "quoted"',
      engineId: 'llamacpp-vulkan', engineTag: 'b2', modelPath: '/models/demo.gguf',
      params: { contextLength: 4096, gpuLayers: 32, threads: 8, batchSize: 512, kvCacheType: 'q8_0', flashAttention: true, tensorSplit: '2,1' },
      summary: { okReps: 2, reps: 2, pp512: 400, tg128: 40, ttftMs: 500, peakVramBytes: 5e9, peakGpuTempC: 72, loadMs: 2500 }
    },
    {
      id: 'r3', ts: 3, sweepId: 's1', sweepIndex: 3, label: 'failed',
      engineId: 'llamacpp-cuda12', engineTag: null, modelPath: '/models/demo.gguf',
      params: { contextLength: 4096, gpuLayers: 32, threads: 8, batchSize: 512, kvCacheType: 'f16', flashAttention: true, tensorSplit: '' },
      failed: true, error: 'CUDA OOM',
      summary: { okReps: 0, reps: 1 }
    }
  ];

  test('aggregateSweep produces comparison rows, failure counts and the fastest winner', () => {
    const agg = aggregateSweep(runs);
    assert.equal(agg.total, 3);
    assert.equal(agg.ok, 2);
    assert.equal(agg.failed, 1);
    assert.equal(agg.winnerId, 'r2');
    assert.equal(agg.winner.engineId, 'llamacpp-vulkan');
    const row = agg.rows.find(r => r.id === 'r2');
    assert.equal(row.pp512, 400);
    assert.equal(row.tg128, 40);
    assert.equal(row.ttftMs, 500);
    assert.equal(row.peakVramBytes, 5e9);
    assert.equal(row.peakGpuTempC, 72);
    assert.equal(row.kvCacheType, 'q8_0');
    assert.equal(row.tensorSplit, '2,1');
    assert.equal(agg.rows.find(r => r.id === 'r3').failed, true);
  });

  test('resultsToCsv includes pp512/tg128/VRAM/temp columns and escapes commas/quotes', () => {
    const csv = resultsToCsv([runs[1]]);
    const lines = csv.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /pp512,tg128,ttftMs,peakVramBytes,peakGpuTempC/);
    assert.match(lines[1], /"gpu high, ""quoted"""/);
    assert.match(lines[1], /,400,40,500,5000000000,72,/);
  });
});

describe('Sequential sweep execution (mock engine)', () => {
  test('runs each matrix combination one at a time and persists telemetry/sweep metadata', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sweep-'));
    const logger = new Logger(path.join(dir, 'logs'));
    const registry = {
      descriptor: () => ({ id: 'llamacpp-cpu', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
      adapter: () => ({
        executablePath: () => process.execPath,
        buildServerArgs: (m, p, netw) => [MOCK_ENGINE, '--port', String(netw.port), '--speed', '120']
      })
    };
    const ctl = new ServerController(registry, logger, { dataDir: dir, readyTimeoutMs: 20000 });
    const store = new JsonStore(path.join(dir, 'benchmarks.json'), { results: [] });
    store.load();
    const runner = new BenchRunner(ctl, registry, logger, {
      store,
      memorySampler: async () => ({ memoryBytes: 256 * 1024 * 1024, vramBytes: 1024 * 1024 * 1024, gpuTempC: 57 })
    });
    const port = await findFreePort(19920, '127.0.0.1');
    try {
      const sweep = await runner.runSweep({
        engineId: 'llamacpp-cpu',
        modelPath: '/models/demo.gguf',
        port,
        params: { contextLength: 2048, gpuLayers: 0 },
        promptTokens: 8,
        genTokens: 8,
        reps: 1,
        sweep: { engines: ['llamacpp-cpu'], kvCacheTypes: ['f16', 'q8_0'], threads: [2], batchSizes: [64] }
      }, n => 'word '.repeat(Math.max(2, Math.ceil(n / 2))));

      assert.equal(sweep.total, 2);
      assert.equal(sweep.runIds.length, 2);
      assert.ok(sweep.winnerId, 'a successful winner is selected');
      const persisted = runner.results().filter(r => r.sweepId === sweep.id);
      assert.equal(persisted.length, 2);
      for (const r of persisted) {
        assert.equal(r.sweepTotal, 2);
        assert.ok(r.summary.okReps >= 1);
        assert.ok(r.summary.pp512 > 0, 'pp512 recorded');
        assert.ok(r.summary.tg128 > 0, 'tg128 recorded');
        assert.equal(r.summary.peakVramBytes, 1024 * 1024 * 1024, 'peak VRAM recorded');
        assert.equal(r.summary.peakGpuTempC, 57, 'peak GPU temperature recorded');
        assert.ok(r.summary.ttftMs > 0, 'TTFT recorded');
      }
      assert.deepEqual(
        persisted.map(r => r.params.kvCacheType).sort(),
        ['f16', 'q8_0']
      );
      assert.equal(runner.sweeps().length, 1);
      assert.equal(runner.csv([sweep.runIds[0]]).split('\n').length, 2, 'csv exports selected run');
      runner.remove(persisted[0].id);
      assert.equal(runner.results().length, 1);
    } finally {
      await ctl.stopAll('test').catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Optimal profile generation', () => {
  function assessmentFor(overrides = {}) {
    return assessCompatibility({
      model: GOOD_MODEL,
      engine: GOOD_ENGINE,
      hardware: { vulkan: 'likely', logicalCores: 12 },
      memory: { totalBytes: 64e9, freeBytes: 32e9 },
      savedResult: null,
      requested: {
        accel: 'gpu-vulkan',
        params: {
          contextLength: 16384,
          threads: 8,
          gpuLayers: 24,
          batchSize: 512,
          kvCacheType: 'q8_0',
          flashAttention: true,
          tensorSplit: '2,1'
        },
        ...overrides.requested
      }
    });
  }

  test('assessor output includes a concrete suggested profile', () => {
    const r = assessCompatibility({
      model: GOOD_MODEL, engine: GOOD_ENGINE, hardware: { vulkan: 'likely', logicalCores: 12 },
      memory: { totalBytes: 64e9, freeBytes: 32e9 }, savedResult: null,
      requested: { accel: 'gpu-vulkan', params: { contextLength: 999999, threads: 8, gpuLayers: 20, kvCacheType: 'q8_0', flashAttention: true, tensorSplit: '3,1' } }
    });
    assert.ok(r.suggestedProfile, 'assessment carries suggestedProfile');
    assert.equal(r.suggestedProfile.engineId, 'llamacpp-vulkan');
    assert.equal(r.suggestedProfile.params.contextLength, GOOD_MODEL.ctxTrain, 'context clamped to model training length');
    assert.equal(r.suggestedProfile.params.gpuLayers, 20);
    assert.equal(r.suggestedProfile.params.kvCacheType, 'q8_0');
    assert.equal(r.suggestedProfile.params.flashAttention, true);
    assert.equal(r.suggestedProfile.params.tensorSplit, '3,1');
  });

  test('saveOptimalProfile persists backend, -ngl, -c, -fa, KV quant and tensor split from assessment', () => {
    const r = assessmentFor();
    assert.equal(r.status, 'experimental');
    const requested = {
      engineId: 'llamacpp-vulkan',
      engineTag: 'b12359',
      accel: 'gpu-vulkan',
      params: {
        contextLength: 16384, threads: 8, gpuLayers: 24, batchSize: 512,
        kvCacheType: 'q8_0', flashAttention: true, tensorSplit: '2,1'
      }
    };
    let saved = null;
    const fakeLib = {
      get: () => GOOD_MODEL,
      getProfile: () => ({ temperature: 0.7 }),
      saveProfile: (p, profile) => { saved = { ...profile, savedAt: 123 }; return saved; }
    };
    const profile = saveOptimalProfile(fakeLib, '/models/demo.gguf', {
      assessment: r, requested, engine: GOOD_ENGINE
    });
    assert.equal(saved, profile, 'profile was persisted through library.saveProfile');
    assert.equal(profile.optimal, true);
    assert.equal(profile.source, 'compatlab');
    assert.equal(profile.engineId, 'llamacpp-vulkan');
    assert.equal(profile.engineTag, 'b12359');
    assert.equal(profile.gpuLayers, 24);
    assert.equal(profile.contextLength, 16384);
    assert.equal(profile.flashAttention, true);
    assert.equal(profile.kvCacheType, 'q8_0');
    assert.equal(profile.tensorSplit, '2,1');
    assert.equal(profile.evidence.assessmentStatus, 'experimental');
    assert.equal(profile.temperature, 0.7, 'existing unrelated profile fields are preserved');
    assert.throws(() => buildOptimalProfile({
      model: GOOD_MODEL,
      assessment: { status: 'unsupported', reasons: ['no'] },
      requested: { engineId: 'llamacpp-cpu', params: {} }
    }), /Cannot save an optimal profile/);
  });

  test('suggestOptimalParams defaults CPU profiles to no GPU offload and valid KV', () => {
    const s = suggestOptimalParams({
      model: GOOD_MODEL,
      engine: { id: 'llamacpp-cpu', acceleration: 'cpu', installed: true, probedCapabilities: { probed: true } },
      hardware: { logicalCores: 8 },
      requested: { accel: 'cpu', params: {} }
    });
    assert.equal(s.params.gpuLayers, 0);
    assert.equal(s.params.kvCacheType, 'f16');
    assert.equal(s.params.flashAttention, false);
    assert.equal(s.params.contextLength, 8192);
    assert.equal(s.params.tensorSplit, '');
  });

  test('benchmark winner selects fastest successful run and saves its launch parameters', () => {
    const runs = [
      {
        id: 'b1', ts: 10, engineId: 'llamacpp-vulkan', engineTag: 'b1',
        modelPath: '/models/demo.gguf',
        params: { contextLength: 8192, threads: 6, gpuLayers: 32, batchSize: 512, kvCacheType: 'q8_0', flashAttention: true, tensorSplit: '2,1' },
        summary: { okReps: 2, reps: 2, pp512: 350, tg128: 30, ttftMs: 600, peakVramBytes: 5e9, peakGpuTempC: 70, loadMs: 2000 }
      },
      {
        id: 'b2', ts: 20, engineId: 'llamacpp-cuda12', engineTag: 'b2',
        modelPath: '/models/demo.gguf',
        params: { contextLength: 8192, threads: 6, gpuLayers: 40, batchSize: 512, kvCacheType: 'f16', flashAttention: true, tensorSplit: '' },
        summary: { okReps: 2, reps: 2, pp512: 500, tg128: 55, ttftMs: 300, peakVramBytes: 6e9, peakGpuTempC: 75, loadMs: 2100 }
      },
      {
        id: 'b3', ts: 30, engineId: 'llamacpp-cpu', engineTag: null,
        modelPath: '/models/demo.gguf', failed: true, error: 'boom', params: {}, summary: { okReps: 0 }
      }
    ];
    assert.equal(pickBestBenchmarkRun(runs).id, 'b2');
    let saved = null;
    const fakeLib = {
      get: () => GOOD_MODEL,
      getProfile: () => null,
      saveProfile: (p, profile) => { saved = { ...profile, savedAt: 456 }; return saved; }
    };
    const profile = saveOptimalProfile(fakeLib, '/models/demo.gguf', { runs });
    assert.equal(profile.source, 'benchmark');
    assert.equal(profile.engineId, 'llamacpp-cuda12');
    assert.equal(profile.engineTag, 'b2');
    assert.equal(profile.gpuLayers, 40);
    assert.equal(profile.contextLength, 8192);
    assert.equal(profile.flashAttention, true);
    assert.equal(profile.kvCacheType, 'f16');
    assert.equal(profile.tensorSplit, '');
    assert.equal(profile.benchmarkRunId, 'b2');
    assert.equal(profile.evidence.tg128, 55);
    assert.equal(profile.evidence.peakVramBytes, 6e9);
    assert.equal(profile.evidence.peakGpuTempC, 75);

    const fromSpecific = buildOptimalProfile({ model: GOOD_MODEL, run: runs[0] });
    assert.equal(fromSpecific.engineId, 'llamacpp-vulkan');
    assert.equal(fromSpecific.tensorSplit, '2,1');
    assert.equal(fromSpecific.gpuLayers, 32);
    assert.equal(saved.source, 'benchmark');
    assert.throws(() => buildOptimalProfile({ model: GOOD_MODEL, run: runs[2] }), /failed benchmark run/);
  });
});
