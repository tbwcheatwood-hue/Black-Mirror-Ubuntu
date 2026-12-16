'use strict';
/**
 * Benchmark laboratory: real, reproducible measurements against a live
 * inference server. Nothing is fabricated — every number comes from either
 * wall-clock timing of real HTTP requests or server-reported timings/usage.
 *
 * One benchmark run = n repetitions of:
 *   1. fresh engine start (model load time = spawn → readiness)
 *   2. prompt-processing measurement: N-token prompt, max_tokens=1
 *   3. generation measurement: max_tokens=M, streaming
 *   4. memory/GPU telemetry sample of the managed server process during generation
 *
 * A sweep expands selected engines, KV-cache types, CPU thread counts and batch
 * sizes into a deterministic matrix. Every combination runs sequentially (one
 * server at a time) and is stored as a normal result carrying sweep metadata.
 */
const path = require('path');
const { sleep } = require('../core/util');

const VALID_KV_CACHE_TYPES = ['f16', 'q8_0', 'q4_0'];
const MAX_SWEEP_RUNS = 512;

class BenchRunner {
  constructor(controller, registry, logger, opts = {}) {
    this.controller = controller;
    this.registry = registry;
    this.logger = logger;
    this.store = opts.store; // JsonStore for results
    this.fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    this.telemetrySampler = opts.telemetrySampler || opts.memorySampler || (async () => null);
    this.onProgress = opts.onProgress || (() => {});
    this._runSeq = 0;
  }

  results() {
    return (this.store.data.results || []);
  }

  sweeps() {
    return (this.store.data.sweeps || []);
  }

  /**
   * Run one benchmark configuration, or run an entire sweep when cfg contains a
   * sweep matrix. Single runs keep their original return shape.
   *
   * @param {object} cfg { engineId, engineTag, modelPath, params, port, bind,
   *   promptTokens, genTokens, reps, label, sweep? }
   * @param {function} buildPrompt fn(nTokens) -> string producing ~n tokens
   */
  async run(cfg, buildPrompt) {
    if (isSweepConfig(cfg)) return this.runSweep(cfg, buildPrompt);
    return this._runOne(cfg, buildPrompt, null);
  }

  /**
   * Run every combination in cfg.sweep sequentially. A failure in one
   * combination is recorded and the matrix continues, so the comparison table
   * stays honest about which configurations actually completed.
   */
  async runSweep(cfg, buildPrompt) {
    if (!cfg || typeof cfg !== 'object') throw new Error('Sweep configuration is required');
    if (!cfg.modelPath) throw new Error('Sweep requires a modelPath');
    const expanded = expandSweepMatrix(cfg);
    const sweepId = `sweep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const modelLabel = cfg.modelPath ? path.basename(String(cfg.modelPath)) : 'model';
    const sweep = {
      id: sweepId,
      ts: Date.now(),
      label: cfg.label || `${modelLabel} · matrix sweep`,
      modelPath: cfg.modelPath,
      dimensions: expanded.dimensions,
      total: expanded.total,
      runIds: [],
      winnerId: null,
      rows: [],
      best: null
    };
    this.onProgress({ stage: 'sweep-start', sweepId, total: sweep.total, label: sweep.label });

    for (let i = 0; i < expanded.runs.length; i++) {
      const combo = expanded.runs[i];
      const runCfg = { ...cfg, ...combo, params: combo.params };
      const meta = {
        sweepId,
        sweepIndex: i + 1,
        sweepTotal: sweep.total,
        matrix: combo.matrix || null
      };
      this.onProgress({
        stage: 'sweep', sweepId, index: i + 1, of: sweep.total,
        label: combo.label, engineId: combo.engineId
      });
      let run;
      try {
        run = await this._runOne(runCfg, buildPrompt, meta);
      } catch (e) {
        run = this._recordFailedRun(runCfg, e, meta);
      }
      sweep.runIds.push(run.id);
    }

    const runs = this.results().filter(r => r.sweepId === sweepId);
    const aggregate = aggregateSweep(runs);
    sweep.winnerId = aggregate.winnerId;
    sweep.rows = aggregate.rows;
    sweep.best = aggregate.winner;
    sweep.okRuns = aggregate.ok;
    sweep.failedRuns = aggregate.failed;
    const sweeps = this.store.data.sweeps || (this.store.data.sweeps = []);
    sweeps.unshift(sweep);
    if (sweeps.length > 50) sweeps.length = 50;
    this.store.save();
    this.onProgress({ stage: 'sweep-done', sweepId, winnerId: sweep.winnerId, total: sweep.total });
    return sweep;
  }

  async _runOne(cfg, buildPrompt, meta) {
    const reps = Math.max(1, Math.min(10, cfg.reps || 2));
    this._runSeq = (this._runSeq || 0) + 1;
    const run = {
      id: `bench-${Date.now()}-${this._runSeq}`,
      ts: Date.now(),
      label: cfg.label || `${cfg.engineId}${cfg.engineTag ? '@' + cfg.engineTag : ''}`,
      engineId: cfg.engineId,
      engineTag: cfg.engineTag || null,
      modelPath: cfg.modelPath,
      params: { ...(cfg.params || {}) },
      port: cfg.port,
      promptTokens: cfg.promptTokens,
      genTokens: cfg.genTokens,
      reps,
      environment: this._env(),
      measurements: []
    };
    if (meta && meta.sweepId) {
      run.sweepId = meta.sweepId;
      run.sweepIndex = meta.sweepIndex;
      run.sweepTotal = meta.sweepTotal;
      if (meta.matrix) run.matrix = meta.matrix;
    }
    this.onProgress({ stage: 'start', runId: run.id, sweepId: run.sweepId || null });

    for (let i = 0; i < reps; i++) {
      this.onProgress({
        stage: 'rep', runId: run.id, rep: i + 1, of: reps,
        sweepId: run.sweepId || null
      });
      const m = await this._oneRep(cfg, buildPrompt, i + 1);
      run.measurements.push(m);
    }

    run.summary = this._summarize(run.measurements);
    const results = this.store.data.results || (this.store.data.results = []);
    results.push(run);
    this.store.save();
    this.onProgress({ stage: 'done', runId: run.id, sweepId: run.sweepId || null });
    return run;
  }

  _recordFailedRun(cfg, error, meta) {
    this._runSeq = (this._runSeq || 0) + 1;
    const run = {
      id: `bench-${Date.now()}-${this._runSeq}`,
      ts: Date.now(),
      label: cfg.label || `${cfg.engineId}${cfg.engineTag ? '@' + cfg.engineTag : ''}`,
      engineId: cfg.engineId,
      engineTag: cfg.engineTag || null,
      modelPath: cfg.modelPath,
      params: { ...(cfg.params || {}) },
      port: cfg.port,
      promptTokens: cfg.promptTokens,
      genTokens: cfg.genTokens,
      reps: Math.max(1, Math.min(10, cfg.reps || 2)),
      environment: this._env(),
      measurements: [],
      failed: true,
      error: String(error && error.message ? error.message : error).slice(0, 800),
      summary: this._summarize([])
    };
    if (meta && meta.sweepId) {
      run.sweepId = meta.sweepId;
      run.sweepIndex = meta.sweepIndex;
      run.sweepTotal = meta.sweepTotal;
      if (meta.matrix) run.matrix = meta.matrix;
    }
    const results = this.store.data.results || (this.store.data.results = []);
    results.push(run);
    this.store.save();
    this.onProgress({ stage: 'failed', runId: run.id, sweepId: run.sweepId || null, error: run.error });
    return run;
  }

  _env() {
    const os = require('os');
    return {
      platform: process.platform,
      cpuModel: os.cpus()[0] ? os.cpus()[0].model.trim() : 'unknown',
      cores: os.cpus().length,
      totalMemGB: Number((os.totalmem() / 1024 ** 3).toFixed(1))
    };
  }

  async _oneRep(cfg, buildPrompt, repIndex = 1) {
    const started = Date.now();
    let server;
    let loadMs = null;
    let promptTps = null, promptWallMs = null;
    let genTps = null, genServerTps = null, genWallMs = null;
    let ttftMs = null, genDoneMs = null;
    let peakRss = null;
    let peakVramBytes = null;
    let peakGpuTempC = null;
    let ok = false;
    try {
      server = await this.controller.start({
        engineId: cfg.engineId,
        modelPath: cfg.modelPath,
        port: cfg.port,
        bind: cfg.bind || '127.0.0.1',
        params: cfg.params
      });
      loadMs = Date.now() - started; // spawn → readiness (health 200)
      const base = server.baseUrl;

      // ---- prompt processing: big prompt, 1 output token ----
      const prompt = typeof buildPrompt === 'function'
        ? buildPrompt(cfg.promptTokens || 512)
        : 'the quick brown fox jumps over the lazy dog '.repeat(Math.ceil((cfg.promptTokens || 512) / 9));
      const t0 = Date.now();
      const res1 = await this.fetchImpl(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'benchmark', stream: false, max_tokens: 1,
          messages: [{ role: 'user', content: prompt }]
        })
      });
      promptWallMs = Date.now() - t0;
      if (res1.ok) {
        const j1 = await res1.json();
        if (j1.timings && j1.timings.prompt_n) {
          promptTps = j1.timings.prompt_n / (j1.timings.prompt_ms / 1000);
        } else if (j1.usage && j1.usage.prompt_tokens) {
          promptTps = j1.usage.prompt_tokens / (promptWallMs / 1000);
        }
      }

      // ---- generation: stream tokens, track wall time + telemetry ----
      const sampleTelemetry = async () => {
        try {
          const s = await this.telemetrySampler();
          if (!s) return;
          const rss = firstNumber(s.memoryBytes, s.peakRss, s.rssBytes);
          if (rss !== null && (peakRss === null || rss > peakRss)) peakRss = rss;
          const vram = firstNumber(s.vramBytes, s.peakVramBytes, s.vramUsedBytes, s.memoryUsedBytes);
          if (vram !== null && (peakVramBytes === null || vram > peakVramBytes)) peakVramBytes = vram;
          const temp = firstNumber(s.gpuTempC, s.temperatureC, s.peakGpuTempC, s.tempC);
          if (temp !== null && (peakGpuTempC === null || temp > peakGpuTempC)) peakGpuTempC = temp;
        } catch (_) { /* telemetry is best-effort, never fails a run */ }
      };
      const memTimer = setInterval(sampleTelemetry, 300);
      await sampleTelemetry();
      const t1 = Date.now();
      let completionTokens = 0;
      try {
        const res2 = await this.fetchImpl(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'benchmark', stream: true, max_tokens: cfg.genTokens || 128,
            messages: [{ role: 'user', content: 'Write a detailed story about a mirror.' }]
          })
        });
        // Consume the SSE stream incrementally: first-chunk latency (TTFT),
        // token count from final usage, server-reported gen speed.
        const reader = res2.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (ttftMs === null && value && value.length) ttftMs = Date.now() - t1;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data: ')) continue;
            const payload = line.slice(6);
            if (payload === '[DONE]') continue;
            try {
              const j = JSON.parse(payload);
              if (j.usage && j.usage.completion_tokens) completionTokens = j.usage.completion_tokens;
              if (j.timings && j.timings.predicted_n) {
                genServerTps = j.timings.predicted_n / (j.timings.predicted_ms / 1000);
              }
            } catch (_) { /* partial line */ }
          }
        }
        genDoneMs = Date.now() - t1;
        genWallMs = genDoneMs;
        if (completionTokens && genWallMs) genTps = completionTokens / (genWallMs / 1000);
      } finally {
        clearInterval(memTimer);
        await sampleTelemetry();
      }
    } finally {
      if (server) {
        try { await this.controller.stop(server.id); } catch (_) { /* ignore */ }
        await sleep(300);
      }
    }

    ok = loadMs !== null && (genTps !== null || genServerTps !== null);
    const pp512 = round(promptTps);
    const tg128 = round(genTps ?? genServerTps);
    return {
      rep: repIndex, loadMs,
      promptTps: round(promptTps), promptWallMs,
      genTps: round(genTps), genServerTps: round(genServerTps), genWallMs,
      pp512, tg128,
      ttftMs, totalMs: genDoneMs !== null ? (genDoneMs + (promptWallMs || 0)) : null,
      peakRss, peakVramBytes, peakGpuTempC, ok
    };
  }

  _summarize(measurements) {
    const ok = measurements.filter(m => m.ok);
    const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
    const max = arr => {
      const vals = arr.filter(v => v !== null && v !== undefined && !isNaN(v));
      return vals.length ? Math.max(...vals) : null;
    };
    const promptTps = round(avg(ok.map(m => m.promptTps)));
    const genTps = round(avg(ok.map(m => m.genTps ?? m.genServerTps)));
    return {
      reps: measurements.length,
      okReps: ok.length,
      loadMs: round(avg(ok.map(m => m.loadMs))),
      promptTps,
      genTps,
      pp512: promptTps,
      tg128: genTps,
      ttftMs: round(avg(ok.map(m => m.ttftMs))),
      totalMs: round(avg(ok.map(m => m.totalMs))),
      peakRss: ok.length ? max(ok.map(m => m.peakRss)) : null,
      peakVramBytes: ok.length ? max(ok.map(m => m.peakVramBytes)) : null,
      peakGpuTempC: ok.length ? max(ok.map(m => m.peakGpuTempC)) : null
    };
  }

  remove(id) {
    this.store.data.results = (this.store.data.results || []).filter(r => r.id !== id);
    this.store.save();
    return true;
  }

  /** CSV export for all saved runs, or only the given ids (sweep/group selection). */
  csv(ids) {
    const all = this.results();
    const selected = Array.isArray(ids) && ids.length
      ? all.filter(r => ids.includes(r.id))
      : all;
    return resultsToCsv(selected);
  }
}

/**
 * Expand cfg.sweep into a deterministic Cartesian product of engines × KV-cache
 * types × thread counts × batch sizes. Values are validated before any server
 * starts so a typo cannot launch a huge unintended matrix.
 */
function expandSweepMatrix(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('Sweep configuration is required');
  const sweep = (cfg.sweep && typeof cfg.sweep === 'object') ? cfg.sweep : {};
  const baseParams = { ...(cfg.params || {}) };

  const rawEngines = sweep.engines !== undefined ? sweep.engines
    : (cfg.engines !== undefined ? cfg.engines : (cfg.engineId ? [cfg.engineId] : []));
  const engines = normalizeEngines(rawEngines, cfg);
  if (!engines.length) throw new Error('Sweep requires at least one engine');

  const rawKv = sweep.kvCacheTypes !== undefined ? sweep.kvCacheTypes
    : (sweep.kvCacheQuants !== undefined ? sweep.kvCacheQuants
      : (cfg.kvCacheTypes !== undefined ? cfg.kvCacheTypes : [baseParams.kvCacheType || 'f16']));
  const kvCacheTypes = normalizeStringList(rawKv, 'KV cache type');
  if (!kvCacheTypes.length) throw new Error('Sweep requires at least one KV cache type');
  for (const kv of kvCacheTypes) {
    if (!VALID_KV_CACHE_TYPES.includes(kv)) {
      throw new Error(`Unsupported KV cache type "${kv}" (allowed: ${VALID_KV_CACHE_TYPES.join(', ')})`);
    }
  }

  const rawThreads = sweep.threads !== undefined ? sweep.threads
    : (sweep.threadCounts !== undefined ? sweep.threadCounts
      : (cfg.threads !== undefined ? cfg.threads : (baseParams.threads !== undefined ? [baseParams.threads] : [6])));
  const threads = normalizeIntList(rawThreads, 'thread count', 1, 64);
  if (!threads.length) throw new Error('Sweep requires at least one thread count');

  const rawBatches = sweep.batchSizes !== undefined ? sweep.batchSizes
    : (sweep.batches !== undefined ? sweep.batches
      : (cfg.batchSizes !== undefined ? cfg.batchSizes : (baseParams.batchSize !== undefined ? [baseParams.batchSize] : [512])));
  const batchSizes = normalizeIntList(rawBatches, 'batch size', 1, 65536);
  if (!batchSizes.length) throw new Error('Sweep requires at least one batch size');

  const total = engines.length * kvCacheTypes.length * threads.length * batchSizes.length;
  if (total > MAX_SWEEP_RUNS) {
    throw new Error(`Sweep matrix has ${total} combinations; limit is ${MAX_SWEEP_RUNS}. Reduce the selected values.`);
  }

  const runs = [];
  for (const eng of engines) {
    for (const kv of kvCacheTypes) {
      for (const th of threads) {
        for (const bs of batchSizes) {
          const params = { ...baseParams, kvCacheType: kv, threads: th, batchSize: bs };
          const labelBase = cfg.label ? `${cfg.label} · ` : '';
          runs.push({
            engineId: eng.id,
            engineTag: eng.tag !== undefined ? eng.tag : (cfg.engineTag || null),
            params,
            label: `${labelBase}${eng.id} · kv ${kv} · t${th} · b${bs}`,
            sweepIndex: runs.length + 1,
            sweepTotal: total,
            sweepKey: `${eng.id}|${eng.tag || ''}|${kv}|${th}|${bs}`,
            matrix: { engineId: eng.id, engineTag: eng.tag !== undefined ? eng.tag : (cfg.engineTag || null), kvCacheType: kv, threads: th, batchSize: bs }
          });
        }
      }
    }
  }
  return {
    runs,
    total,
    dimensions: {
      engines: engines.map(e => ({ engineId: e.id, engineTag: e.tag !== undefined ? e.tag : null })),
      kvCacheTypes,
      threads,
      batchSizes
    }
  };
}

function isSweepConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (cfg.sweep && typeof cfg.sweep === 'object') return true;
  return Array.isArray(cfg.engines) || Array.isArray(cfg.kvCacheTypes) ||
    Array.isArray(cfg.threadCounts) || Array.isArray(cfg.batchSizes);
}

function normalizeEngines(raw, cfg) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let id = null, tag;
    if (typeof item === 'string') id = item.trim();
    else if (item && typeof item === 'object') {
      id = String(item.engineId || item.id || '').trim();
      if (item.engineTag !== undefined) tag = item.engineTag;
      else if (item.tag !== undefined) tag = item.tag;
    }
    if (!id) throw new Error('Sweep engine entries must be non-empty engine ids');
    const key = `${id}|${tag === undefined ? (cfg.engineTag || '') : (tag || '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, tag });
  }
  return out;
}

function normalizeStringList(raw, label) {
  const list = rawToList(raw);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (!s) throw new Error(`Sweep ${label} must not be empty`);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizeIntList(raw, label, min, max) {
  const list = rawToList(raw);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = String(item).trim();
    if (!s) continue;
    if (!/^-?\d+$/.test(s)) throw new Error(`Sweep ${label} values must be integers (got "${s}")`);
    const n = Number(s);
    if (n < min || n > max) throw new Error(`Sweep ${label} ${n} is outside the allowed range ${min}..${max}`);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function rawToList(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return raw.split(',');
  return [raw];
}

/** Collapse runs into side-by-side comparison rows and select the fastest OK run. */
function aggregateSweep(runs) {
  const list = (Array.isArray(runs) ? runs : []).filter(Boolean);
  const rows = list.map(r => {
    const s = r.summary || {};
    const p = r.params || {};
    const okReps = typeof s.okReps === 'number' ? s.okReps : 0;
    return {
      id: r.id,
      ts: r.ts || null,
      sweepId: r.sweepId || null,
      sweepIndex: r.sweepIndex ?? null,
      label: r.label || r.id,
      engineId: r.engineId || null,
      engineTag: r.engineTag || null,
      modelPath: r.modelPath || null,
      kvCacheType: p.kvCacheType || null,
      threads: p.threads ?? null,
      batchSize: p.batchSize ?? null,
      contextLength: p.contextLength ?? null,
      gpuLayers: p.gpuLayers ?? null,
      flashAttention: !!p.flashAttention,
      tensorSplit: p.tensorSplit != null ? String(p.tensorSplit) : '',
      pp512: s.pp512 ?? s.promptTps ?? null,
      tg128: s.tg128 ?? s.genTps ?? null,
      ttftMs: s.ttftMs ?? null,
      peakVramBytes: s.peakVramBytes ?? null,
      peakGpuTempC: s.peakGpuTempC ?? null,
      peakRss: s.peakRss ?? null,
      loadMs: s.loadMs ?? null,
      okReps,
      reps: s.reps ?? r.reps ?? 0,
      failed: !!(r.failed || r.error || okReps === 0),
      error: r.error || null
    };
  });
  const okRows = rows.filter(r => !r.failed && r.okReps > 0 && r.tg128 !== null && r.tg128 !== undefined);
  const ranked = [...okRows].sort(compareSweepRows);
  const winner = ranked[0] || null;
  return {
    total: rows.length,
    ok: okRows.length,
    failed: rows.length - okRows.length,
    rows,
    winnerId: winner ? winner.id : null,
    winner
  };
}

function compareSweepRows(a, b) {
  const desc = (x, y) => {
    const vx = x === null || x === undefined || isNaN(x) ? -Infinity : Number(x);
    const vy = y === null || y === undefined || isNaN(y) ? -Infinity : Number(y);
    if (vx === vy) return 0;
    return vx > vy ? -1 : 1;
  };
  const asc = (x, y) => {
    const vx = x === null || x === undefined || isNaN(x) ? Infinity : Number(x);
    const vy = y === null || y === undefined || isNaN(y) ? Infinity : Number(y);
    if (vx === vy) return 0;
    return vx < vy ? -1 : 1;
  };
  return desc(a.tg128, b.tg128) ||
    desc(a.pp512, b.pp512) ||
    asc(a.ttftMs, b.ttftMs) ||
    asc(a.peakVramBytes, b.peakVramBytes) ||
    asc(a.loadMs, b.loadMs);
}

const CSV_COLUMNS = [
  'id', 'ts', 'sweepId', 'label', 'engineId', 'engineTag', 'modelPath',
  'contextLength', 'gpuLayers', 'threads', 'batchSize', 'kvCacheType',
  'flashAttention', 'tensorSplit', 'pp512', 'tg128', 'ttftMs',
  'peakVramBytes', 'peakGpuTempC', 'peakRss', 'loadMs', 'okReps', 'reps', 'error'
];

/** CSV export of saved benchmark runs (side-by-side comparison friendly). */
function resultsToCsv(runs) {
  const list = Array.isArray(runs) ? runs.filter(Boolean) : [];
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of list) {
    const s = r.summary || {};
    const p = r.params || {};
    const row = {
      id: r.id,
      ts: r.ts,
      sweepId: r.sweepId || '',
      label: r.label || '',
      engineId: r.engineId || '',
      engineTag: r.engineTag || '',
      modelPath: r.modelPath || '',
      contextLength: p.contextLength,
      gpuLayers: p.gpuLayers,
      threads: p.threads,
      batchSize: p.batchSize,
      kvCacheType: p.kvCacheType,
      flashAttention: !!p.flashAttention,
      tensorSplit: p.tensorSplit != null ? p.tensorSplit : '',
      pp512: s.pp512 ?? s.promptTps,
      tg128: s.tg128 ?? s.genTps,
      ttftMs: s.ttftMs,
      peakVramBytes: s.peakVramBytes,
      peakGpuTempC: s.peakGpuTempC,
      peakRss: s.peakRss,
      loadMs: s.loadMs,
      okReps: s.okReps ?? 0,
      reps: s.reps ?? r.reps ?? 0,
      error: r.error || ''
    };
    lines.push(CSV_COLUMNS.map(k => csvCell(row[k])).join(','));
  }
  return lines.join('\n');
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function firstNumber(...values) {
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function round(v) { return v === null || v === undefined || isNaN(v) ? null : Number(v.toFixed(2)); }

module.exports = {
  BenchRunner,
  round,
  expandSweepMatrix,
  isSweepConfig,
  aggregateSweep,
  resultsToCsv,
  VALID_KV_CACHE_TYPES,
  MAX_SWEEP_RUNS
};
