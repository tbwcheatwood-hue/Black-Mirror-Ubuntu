'use strict';
/* Benchmark laboratory view: single runs + sequential matrix sweeps. */
const BenchmarksView = (() => {
  const $ = id => document.getElementById(id);
  const KV_OPTIONS = ['f16', 'q8_0', 'q4_0'];
  const state = { engines: [], models: [], results: [], config: null, _inputs: null };

  async function init() {
    state.config = await window.Bridge.getConfig();
    const [engines, models] = await Promise.all([
      window.Bridge.engines.status(),
      window.Bridge.library.list({ onlyValid: true })
    ]);
    // Benchmarks need a server Black Mirror starts with a fixed test model, so attach engines are left out.
    state.engines = engines.filter(e => e.status === 'available' && e.lifecycle !== 'attach');
    state.models = models;
    state.results = await window.Bridge.bench.results();
    renderForm();
    renderResults();
    window.Bridge.on('bench-progress', onProgress);
    $('btn-run-bench').addEventListener('click', runBench);
  }

  function onProgress(p) {
    const el = $('bench-progress');
    if (!el) return;
    if (p.stage === 'rep') el.textContent = `running rep ${p.rep}/${p.of}…`;
    else if (p.stage === 'sweep-start') el.textContent = `starting matrix sweep (${p.total} combinations)…`;
    else if (p.stage === 'sweep') el.textContent = `matrix ${p.index}/${p.of} — ${p.label || p.engineId || ''}`;
    else if (p.stage === 'sweep-done') el.textContent = `matrix sweep complete (${p.total} runs)`;
    else if (p.stage === 'failed') el.textContent = `run failed: ${p.error || ''}`;
    else if (p.stage === 'done') el.textContent = 'run complete';
    else el.textContent = p.stage;
  }

  function field(labelText, input) {
    return BMUtil.el('label', {}, [BMUtil.el('span', { text: labelText }), input]);
  }

  function numberInput(value, opts = {}) {
    const i = BMUtil.el('input', { type: 'number' });
    if (opts.min !== undefined) i.min = String(opts.min);
    if (opts.max !== undefined) i.max = String(opts.max);
    if (opts.step !== undefined) i.step = String(opts.step);
    i.value = value === undefined || value === null ? '' : String(value);
    return i;
  }

  function selectInput(options, value) {
    const s = BMUtil.el('select');
    for (const o of options) {
      const opt = BMUtil.el('option', { value: String(o.value), text: o.text });
      if (String(o.value) === String(value)) opt.selected = true;
      s.appendChild(opt);
    }
    return s;
  }

  function checkRow(value, label, checked) {
    const cb = BMUtil.el('input', { type: 'checkbox', value: String(value) });
    cb.checked = !!checked;
    const wrap = BMUtil.el('label', {
      class: 'check',
      style: 'display:flex;gap:6px;align-items:center;font-size:12px;padding:1px 0'
    }, [cb, BMUtil.el('span', { text: label })]);
    return { cb, wrap, value: String(value) };
  }

  function renderForm() {
    const box = $('bench-form');
    box.innerHTML = '';
    const d = state.config.params || {};
    const engineSel = selectInput(
      state.engines.map(e => ({ value: e.id, text: `${e.displayName}${e.version ? ' — ' + e.version.label : ''}` })),
      state.engines[0] ? state.engines[0].id : ''
    );
    const modelSel = selectInput(
      state.models.map(m => ({ value: m.path, text: `${m.name} · ${m.quant || '?'}` })),
      state.models[0] ? state.models[0].path : ''
    );
    const ctxInput = numberInput(d.contextLength || 8192, { min: 512, step: 512 });
    const threadsInput = numberInput(d.threads || 6, { min: 1, max: 64 });
    const nglInput = numberInput(d.gpuLayers || 0, { min: 0, max: 999 });
    const batchInput = numberInput(d.batchSize || 512, { min: 32, step: 32 });
    const kvSel = selectInput(KV_OPTIONS.map(o => ({ value: o, text: o })), d.kvCacheType || 'f16');
    const promptInput = numberInput(512, { min: 1 });
    const genInput = numberInput(128, { min: 1 });
    const repsInput = numberInput(2, { min: 1, max: 10 });

    const rows = [
      ['Inference engine', engineSel], ['Model', modelSel], ['Context length', ctxInput],
      ['CPU threads', threadsInput], ['GPU layers (-ngl)', nglInput], ['Batch size', batchInput],
      ['KV cache type', kvSel], ['Prompt tokens (processing test)', promptInput],
      ['Generation tokens', genInput], ['Repetitions per run', repsInput]
    ];
    for (const [label, input] of rows) box.appendChild(field(label, input));

    const sweepToggle = BMUtil.el('input', { type: 'checkbox' });
    const sweepLabel = BMUtil.el('label', {
      class: 'check',
      style: 'display:flex;gap:8px;align-items:center;font-size:12.5px;margin-top:2px'
    }, [sweepToggle, BMUtil.el('span', { text: 'Matrix sweep across engines / KV cache / threads / batch size' })]);
    box.appendChild(sweepLabel);

    const sweepBox = BMUtil.el('div', {
      style: 'display:none;border-top:1px solid var(--line-soft);padding-top:10px;margin-top:2px'
    });
    sweepBox.appendChild(BMUtil.el('div', {
      class: 'dim small',
      text: 'Every selected combination runs one at a time. Tick only the values you want to compare.'
    }));

    sweepBox.appendChild(BMUtil.el('div', { class: 'small', style: 'margin-top:8px;font-weight:600', text: 'Engines' }));
    const engineChecks = state.engines.map(e => checkRow(e.id, e.displayName, e.id === engineSel.value));
    const engineBox = BMUtil.el('div', { style: 'display:flex;flex-direction:column;gap:2px;margin-top:3px' }, engineChecks.map(x => x.wrap));
    sweepBox.appendChild(engineBox);

    sweepBox.appendChild(BMUtil.el('div', { class: 'small', style: 'margin-top:8px;font-weight:600', text: 'KV cache types' }));
    const kvChecks = KV_OPTIONS.map(o => checkRow(o, o, o === kvSel.value));
    const kvBox = BMUtil.el('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;margin-top:3px' }, kvChecks.map(x => x.wrap));
    sweepBox.appendChild(kvBox);

    const threadsSweep = BMUtil.el('input', { type: 'text' });
    threadsSweep.value = String(d.threads || 6);
    threadsSweep.placeholder = 'comma-separated, e.g. 4,6,8';
    sweepBox.appendChild(field('Thread counts', threadsSweep));

    const batchSweep = BMUtil.el('input', { type: 'text' });
    batchSweep.value = String(d.batchSize || 512);
    batchSweep.placeholder = 'comma-separated, e.g. 256,512,1024';
    sweepBox.appendChild(field('Batch sizes', batchSweep));

    const updateSweepVisibility = () => {
      sweepBox.style.display = sweepToggle.checked ? '' : 'none';
    };
    sweepToggle.addEventListener('change', updateSweepVisibility);
    box.appendChild(sweepBox);

    const exportRow = BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, [
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⤓ Export JSON', onclick: exportJson }),
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⤓ Export CSV', onclick: exportCsv })
    ]);
    box.appendChild(exportRow);

    state._inputs = {
      engineSel, modelSel, ctxInput, threadsInput, nglInput, batchInput, kvSel,
      promptInput, genInput, repsInput, sweepToggle, engineChecks, kvChecks,
      threadsSweep, batchSweep
    };
  }

  function parseIntList(text, fallback) {
    const parts = String(text == null ? '' : text).split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return [Number(fallback) || 1];
    return parts.map(p => (/^-?\d+$/.test(p) ? Number(p) : p));
  }

  async function runBench() {
    const i = state._inputs;
    const btn = $('btn-run-bench');
    btn.disabled = true;
    $('bench-progress').textContent = 'starting…';
    const promptTokens = Number(i.promptInput.value);
    const genTokens = Number(i.genInput.value);
    const reps = Number(i.repsInput.value);
    const baseParams = {
      ...(state.config.params || {}),
      contextLength: Number(i.ctxInput.value),
      threads: Number(i.threadsInput.value),
      gpuLayers: Number(i.nglInput.value),
      kvCacheType: i.kvSel.value,
      batchSize: Number(i.batchInput.value)
    };
    const port = (state.config.network.defaultPort || 8081) + 7; // dedicated bench port avoids conflicts
    try {
      if (i.sweepToggle.checked) {
        const engines = i.engineChecks.filter(x => x.cb.checked).map(x => x.cb.value);
        const kvCacheTypes = i.kvChecks.filter(x => x.cb.checked).map(x => x.cb.value);
        if (!engines.length) { toast('Select at least one engine for the sweep', 'warn'); return; }
        if (!kvCacheTypes.length) { toast('Select at least one KV cache type for the sweep', 'warn'); return; }
        const threads = parseIntList(i.threadsSweep.value, baseParams.threads);
        const batchSizes = parseIntList(i.batchSweep.value, baseParams.batchSize);
        const sweep = await window.Bridge.bench.runSweep({
          modelPath: i.modelSel.value,
          params: baseParams,
          port,
          promptTokens,
          genTokens,
          reps,
          sweep: { engines, kvCacheTypes, threads, batchSizes }
        });
        state.results = await window.Bridge.bench.results();
        renderResults();
        $('bench-progress').textContent = `matrix sweep complete — ${sweep.total} run(s)${sweep.winnerId ? ', winner selected' : ', no successful run'}`;
        toast(`Sweep complete — ${sweep.total} runs`, 'ok');
      } else {
        const run = await window.Bridge.bench.run({
          engineId: i.engineSel.value,
          modelPath: i.modelSel.value,
          params: baseParams,
          port,
          promptTokens,
          genTokens,
          reps,
          label: `${i.engineSel.value} @ ${i.modelSel.value.split(/[\\/]/).pop()}` +
            ` · ctx${i.ctxInput.value} · t${i.threadsInput.value} · ngl${i.nglInput.value} · ${i.kvSel.value}`
        });
        state.results = await window.Bridge.bench.results();
        renderResults();
        $('bench-progress').textContent = 'done';
        toast('Benchmark complete', 'ok');
        void run;
      }
    } catch (e) {
      $('bench-progress').textContent = '';
      toast(e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  function isOkRun(r) {
    return !!(r && !r.failed && !r.error && r.summary && (r.summary.okReps || 0) > 0);
  }

  function metric(r, key) {
    const s = (r && r.summary) || {};
    if (key === 'pp512') return s.pp512 !== undefined ? s.pp512 : (s.promptTps !== undefined ? s.promptTps : null);
    if (key === 'tg128') return s.tg128 !== undefined ? s.tg128 : (s.genTps !== undefined ? s.genTps : null);
    return s[key] !== undefined ? s[key] : null;
  }

  function num(v) {
    if (v === null || v === undefined || isNaN(v)) return null;
    return Number(v);
  }

  function pickWinnerId(runs) {
    const ok = runs.filter(isOkRun);
    if (!ok.length) return null;
    const cmpDesc = (a, b) => {
      const va = a === null ? -Infinity : a, vb = b === null ? -Infinity : b;
      if (va === vb) return 0;
      return va > vb ? -1 : 1;
    };
    const cmpAsc = (a, b) => {
      const va = a === null ? Infinity : a, vb = b === null ? Infinity : b;
      if (va === vb) return 0;
      return va < vb ? -1 : 1;
    };
    const sorted = [...ok].sort((a, b) =>
      cmpDesc(num(metric(a, 'tg128')), num(metric(b, 'tg128'))) ||
      cmpDesc(num(metric(a, 'pp512')), num(metric(b, 'pp512'))) ||
      cmpAsc(num(metric(a, 'ttftMs')), num(metric(b, 'ttftMs'))) ||
      cmpAsc(num(metric(a, 'peakVramBytes')), num(metric(b, 'peakVramBytes'))) ||
      cmpAsc(num(metric(a, 'loadMs')), num(metric(b, 'loadMs')))
    );
    return sorted[0].id;
  }

  function fmtTps(v) { return v === null || v === undefined || isNaN(v) ? '—' : Number(v).toFixed(1); }
  function fmtMs(v) { return v === null || v === undefined || isNaN(v) ? '—' : (Number(v) / 1000).toFixed(2) + ' s'; }
  function fmtTemp(v) { return v === null || v === undefined || isNaN(v) ? '—' : Number(v).toFixed(1) + ' °C'; }
  function fmtBytes(v) { return v === null || v === undefined || isNaN(v) ? '—' : BMUtil.formatBytes(Number(v)); }

  function buildSweepGroups(results) {
    const map = new Map();
    for (const r of results) {
      if (!r.sweepId) continue;
      if (!map.has(r.sweepId)) map.set(r.sweepId, []);
      map.get(r.sweepId).push(r);
    }
    return [...map.entries()]
      .map(([id, runs]) => ({ id, runs }))
      .sort((a, b) => ((b.runs[0] && b.runs[0].ts) || 0) - ((a.runs[0] && a.runs[0].ts) || 0));
  }

  async function saveOptimalForRun(r) {
    try {
      const p = await window.Bridge.profiles.saveOptimalProfile({ modelPath: r.modelPath, runId: r.id });
      const modelName = String(r.modelPath || '').split(/[\\/]/).pop();
      toast(
        `Optimal profile saved for ${modelName} — ${p.engineId || r.engineId}` +
        `${p.gpuLayers !== undefined ? ` · -ngl ${p.gpuLayers}` : ''}` +
        `${p.contextLength !== undefined ? ` · -c ${p.contextLength}` : ''}` +
        ` · ${p.kvCacheType || (r.params && r.params.kvCacheType) || 'f16'}` +
        `${p.flashAttention ? ' · -fa' : ''}` +
        `${p.tensorSplit ? ` · split ${p.tensorSplit}` : ''}`,
        'ok', 6500
      );
    } catch (e) { toast(e.message, 'err'); }
  }

  function renderResults() {
    const box = $('bench-results');
    box.innerHTML = '';
    if (!state.results.length) {
      box.appendChild(BMUtil.el('div', { class: 'dim', text: 'No results yet. Benchmarks run against real engines and take minutes, not seconds.' }));
      return;
    }
    const sorted = [...state.results].sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const groups = buildSweepGroups(sorted);
    if (groups.length) {
      box.appendChild(BMUtil.el('h3', { style: 'margin:4px 0 0', text: 'Matrix sweeps' }));
      for (const g of groups) box.appendChild(sweepCard(g));
    }
    const singles = sorted.filter(r => !r.sweepId);
    if (singles.length) {
      if (groups.length) box.appendChild(BMUtil.el('h3', { style: 'margin:10px 0 0', text: 'Single runs' }));
      for (const r of singles) box.appendChild(runCard(r));
    }
  }

  function sweepCard(group) {
    const runs = [...group.runs].sort((a, b) => (a.sweepIndex || 0) - (b.sweepIndex || 0));
    const okRuns = runs.filter(isOkRun);
    const winnerId = pickWinnerId(runs);
    const modelName = String((runs[0] && runs[0].modelPath) || 'model').split(/[\\/]/).pop();
    const el = BMUtil.el('div', { class: 'bench-run' });
    const head = BMUtil.el('div', { class: 'bench-run-head' }, [
      BMUtil.el('strong', { text: `Matrix sweep · ${modelName}` }),
      BMUtil.el('span', { class: 'dim small', text: new Date((runs[0] && runs[0].ts) || Date.now()).toLocaleString() }),
      BMUtil.el('span', { class: 'badge', text: `${okRuns.length}/${runs.length} runs ok` }),
      BMUtil.el('span', { class: 'spacer' }),
      BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm', text: 'delete sweep',
        onclick: async () => {
          try {
            for (const r of runs) { try { await window.Bridge.bench.remove(r.id); } catch (_) { /* keep going */ } }
            state.results = await window.Bridge.bench.results();
            renderResults();
          } catch (e) { toast(e.message, 'err'); }
        }
      })
    ]);
    el.appendChild(head);

    const wrap = BMUtil.el('div', { style: 'overflow-x:auto' });
    const tbl = BMUtil.el('table', { class: 'data-table' });
    const headers = ['Engine', 'KV', 'Threads', 'Batch', 'PP512 t/s', 'TG128 t/s', 'TTFT', 'Peak VRAM', 'GPU temp', 'Load', 'Status', ''];
    tbl.appendChild(BMUtil.el('thead', {}, [BMUtil.el('tr', {}, headers.map(h => BMUtil.el('th', { text: h })))]));
    const tb = BMUtil.el('tbody');
    for (const r of runs) {
      const win = r.id === winnerId;
      const status = win
        ? BMUtil.el('span', { class: 'badge badge-on', text: 'winner' })
        : isOkRun(r)
          ? BMUtil.el('span', { class: 'badge', text: 'ok' })
          : BMUtil.el('span', { class: 'badge badge-err', text: 'failed', title: r.error || '' });
      const actions = BMUtil.el('td');
      if (isOkRun(r)) {
        actions.appendChild(BMUtil.el('button', {
          class: 'btn btn-ghost btn-sm',
          text: win ? '★ Save optimal' : 'Save optimal',
          onclick: () => saveOptimalForRun(r)
        }));
      }
      const p = r.params || {};
      tb.appendChild(BMUtil.el('tr', {}, [
        BMUtil.el('td', { class: 'mono small', text: `${r.engineId}${r.engineTag ? '@' + r.engineTag : ''}` }),
        BMUtil.el('td', { class: 'mono small', text: p.kvCacheType || '—' }),
        BMUtil.el('td', { class: 'mono small', text: p.threads !== undefined ? String(p.threads) : '—' }),
        BMUtil.el('td', { class: 'mono small', text: p.batchSize !== undefined ? String(p.batchSize) : '—' }),
        BMUtil.el('td', { class: 'mono small', text: fmtTps(metric(r, 'pp512')) }),
        BMUtil.el('td', { class: 'mono small', text: fmtTps(metric(r, 'tg128')) }),
        BMUtil.el('td', { class: 'mono small', text: fmtMs(metric(r, 'ttftMs')) }),
        BMUtil.el('td', { class: 'mono small', text: fmtBytes(metric(r, 'peakVramBytes')) }),
        BMUtil.el('td', { class: 'mono small', text: fmtTemp(metric(r, 'peakGpuTempC')) }),
        BMUtil.el('td', { class: 'mono small', text: fmtMs(metric(r, 'loadMs')) }),
        BMUtil.el('td', {}, [status]),
        actions
      ]));
    }
    tbl.appendChild(tb);
    wrap.appendChild(tbl);
    el.appendChild(wrap);
    const failed = runs.filter(r => !isOkRun(r));
    if (failed.length) {
      el.appendChild(BMUtil.el('div', {
        class: 'small model-err', style: 'margin-top:6px',
        text: failed.map(r => `${r.label || r.id}: ${r.error || 'run failed'}`).join(' · ')
      }));
    }
    return el;
  }

  function runCard(r) {
    const s = r.summary || {};
    const ok = isOkRun(r);
    const el = BMUtil.el('div', { class: 'bench-run' });
    const head = BMUtil.el('div', { class: 'bench-run-head' }, [
      BMUtil.el('strong', { text: r.label || r.id }),
      BMUtil.el('span', { class: 'dim small', text: new Date(r.ts).toLocaleString() }),
      BMUtil.el('span', { class: 'badge' + (ok ? '' : ' badge-err'), text: ok ? `${s.okReps ?? '—'}/${r.reps} reps ok` : 'failed' }),
      BMUtil.el('span', { class: 'spacer' })
    ]);
    if (ok) {
      head.appendChild(BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm', text: '★ Save optimal',
        onclick: () => saveOptimalForRun(r)
      }));
    }
    head.appendChild(BMUtil.el('button', {
      class: 'btn btn-ghost btn-sm', text: 'delete',
      onclick: async () => {
        try {
          await window.Bridge.bench.remove(r.id);
          state.results = await window.Bridge.bench.results();
          renderResults();
        } catch (e) { toast(e.message, 'err'); }
      }
    }));
    el.appendChild(head);

    if (r.error) {
      el.appendChild(BMUtil.el('div', { class: 'small model-err', style: 'margin-bottom:8px', text: r.error }));
    }
    el.appendChild(BMUtil.el('div', { class: 'bench-metrics' }, [
      metricCard('Load time', fmtMs(s.loadMs)),
      metricCard('Time to first token', fmtMs(s.ttftMs)),
      metricCard('PP512 (prompt t/s)', fmtTps(metric(r, 'pp512'))),
      metricCard('TG128 (generation t/s)', fmtTps(metric(r, 'tg128'))),
      metricCard('Peak VRAM', fmtBytes(s.peakVramBytes)),
      metricCard('Peak GPU temp', fmtTemp(s.peakGpuTempC)),
      metricCard('Peak process memory', s.peakRss ? BMUtil.formatBytes(s.peakRss) : '—'),
      metricCard('Total response', fmtMs(s.totalMs))
    ]));
    const p = r.params || {};
    el.appendChild(BMUtil.el('div', {
      class: 'dim small mono', style: 'margin-top:8px',
      text: `${r.engineId}${r.engineTag ? '@' + r.engineTag : ''} · ctx ${p.contextLength ?? '—'} · t${p.threads ?? '—'} · ngl ${p.gpuLayers ?? '—'} · batch ${p.batchSize ?? '—'} · kv ${p.kvCacheType ?? '—'}${p.tensorSplit ? ' · split ' + p.tensorSplit : ''} · ${r.environment ? r.environment.cpuModel : '—'} · ${r.environment ? r.environment.totalMemGB : '—'} GB RAM`
    }));
    return el;
  }

  function metricCard(label, value) {
    return BMUtil.el('div', { class: 'bench-metric' }, [
      BMUtil.el('div', { class: 'v', text: value }),
      BMUtil.el('div', { class: 'k', text: label })
    ]);
  }

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportJson() {
    if (!state.results.length) { toast('No results to export', 'warn'); return; }
    const sweeps = buildSweepGroups(state.results).map(g => ({
      sweepId: g.id,
      total: g.runs.length,
      ok: g.runs.filter(isOkRun).length,
      winnerId: pickWinnerId(g.runs),
      runs: g.runs.map(r => ({
        id: r.id, ts: r.ts, sweepId: r.sweepId, sweepIndex: r.sweepIndex,
        label: r.label, engineId: r.engineId, engineTag: r.engineTag,
        modelPath: r.modelPath, params: r.params, summary: r.summary,
        failed: !!r.failed, error: r.error || null
      }))
    }));
    download(
      'black-mirror-benchmarks.json',
      JSON.stringify({ exportedAt: new Date().toISOString(), app: 'Black Mirror', results: state.results, sweeps }, null, 2),
      'application/json'
    );
    toast('Benchmark results exported', 'ok');
  }

  async function exportCsv() {
    if (!state.results.length) { toast('No results to export', 'warn'); return; }
    try {
      const csv = await window.Bridge.bench.csv(state.results.map(r => r.id));
      download('black-mirror-benchmarks.csv', csv || '', 'text/csv;charset=utf-8');
      toast('Benchmark CSV exported', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  return { init };
})();
