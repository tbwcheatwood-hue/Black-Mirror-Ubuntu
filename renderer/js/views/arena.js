'use strict';
/* Side-by-Side Model Arena: two independent streams, live metrics, unified diff. */

/** Pure arena helpers (also exported for Node tests). */
const ArenaUI = (() => {
  const QUANT_RE = /(IQ\d_[A-Z0-9]+|Q\d(?:_[A-Z0-9]+)*|F16|BF16|F32|MXFP4)/i;

  function modelLabel(server) {
    if (!server) return '';
    const raw = server.displayName
      || (server.model ? String(server.model).split(/[/\\]/).pop() : '')
      || '';
    return String(raw).replace(/\.gguf$/i, '') || 'model';
  }

  function quantFromName(name) {
    const m = String(name || '').match(QUANT_RE);
    return m ? m[1].toUpperCase() : null;
  }

  function serverLabel(server) {
    if (!server) return 'server';
    const bits = [modelLabel(server)];
    const quant = quantFromName(server.model || server.displayName || '');
    if (quant) bits.push(quant);
    if (server.engineId) bits.push(server.engineId);
    if (server.port != null) bits.push(':' + server.port);
    return bits.join(' · ');
  }

  function splitLines(text) {
    const s = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (s === '') return [];
    return s.split('\n');
  }

  /**
   * Line-based unified diff with a small LCS matrix. No external dependency.
   * Returns '' when both texts are identical.
   */
  function computeUnifiedDiff(a, b, context = 3) {
    const A = splitLines(a);
    const B = splitLines(b);
    if (A.length === B.length && A.every((line, i) => line === B[i])) return '';
    const n = A.length;
    const m = B.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = A[i] === B[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) {
        ops.push({ t: ' ', line: A[i], ai: i, bi: j });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ t: '-', line: A[i], ai: i, bi: j });
        i++;
      } else {
        ops.push({ t: '+', line: B[j], ai: i, bi: j });
        j++;
      }
    }
    while (i < n) { ops.push({ t: '-', line: A[i], ai: i, bi: j }); i++; }
    while (j < m) { ops.push({ t: '+', line: B[j], ai: i, bi: j }); j++; }

    const changed = [];
    for (let k = 0; k < ops.length; k++) if (ops[k].t !== ' ') changed.push(k);
    if (!changed.length) return '';
    const ctx = Math.max(0, Number(context) || 0);
    const ranges = [];
    let start = changed[0];
    let end = start;
    for (let c = 1; c < changed.length; c++) {
      const idx = changed[c];
      if (idx - start <= ctx * 2 + 1) {
        end = idx;
      } else {
        ranges.push([start, end]);
        start = idx;
        end = idx;
      }
    }
    ranges.push([start, end]);

    const out = ['--- a', '+++ b'];
    for (const [s, e] of ranges) {
      const from = Math.max(0, s - ctx);
      const to = Math.min(ops.length - 1, e + ctx);
      let oldCount = 0;
      let newCount = 0;
      let oldStart = null;
      let newStart = null;
      for (let k = from; k <= to; k++) {
        const op = ops[k];
        if (op.t !== '+') {
          if (oldStart === null) oldStart = op.ai + 1;
          oldCount++;
        }
        if (op.t !== '-') {
          if (newStart === null) newStart = op.bi + 1;
          newCount++;
        }
      }
      if (oldStart === null) oldStart = ops[from].ai + 1;
      if (newStart === null) newStart = ops[from].bi + 1;
      out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
      for (let k = from; k <= to; k++) out.push(ops[k].t + ops[k].line);
    }
    return out.join('\n');
  }

  function diffStats(diff) {
    const lines = String(diff || '').split('\n');
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
    return { added, removed };
  }

  function formatMetrics(metrics = {}) {
    const ttft = metrics.ttftMs != null && Number.isFinite(Number(metrics.ttftMs))
      ? `${Math.round(Number(metrics.ttftMs))} ms`
      : '—';
    let tpsText = '—';
    if (metrics.tps != null && Number.isFinite(Number(metrics.tps))) {
      tpsText = `${Number(metrics.tps).toFixed(1)} tok/s`;
    } else if (metrics.liveTps != null && Number.isFinite(Number(metrics.liveTps))) {
      tpsText = `~${Number(metrics.liveTps).toFixed(1)} tok/s`;
    }
    const tokens = metrics.totalTokens != null
      ? `${metrics.totalTokens} tok`
      : (metrics.completionTokens != null ? `${metrics.completionTokens} tok` : '— tok');
    return `TTFT ${ttft} · ${tpsText} · ${tokens}`;
  }

  return {
    modelLabel,
    quantFromName,
    serverLabel,
    computeUnifiedDiff,
    diffStats,
    formatMetrics
  };
})();

if (typeof window !== 'undefined') window.ArenaUI = ArenaUI;

const ArenaView = (() => {
  const $ = id => (typeof document !== 'undefined' ? document.getElementById(id) : null);
  const state = {
    servers: [],
    running: false,
    coordinator: null,
    content: { a: '', b: '' },
    wired: false
  };

  function paneEl(suffix, base) {
    return $(`arena-${base}-${suffix}`);
  }

  function setPaneStatus(id, text, cls) {
    const badge = paneEl('status', id);
    if (!badge) return;
    badge.textContent = text;
    badge.className = 'badge' + (cls ? ' ' + cls : '');
  }

  function setPaneMetrics(id, metrics) {
    const el = paneEl('metrics', id);
    if (el) el.textContent = ArenaUI.formatMetrics(metrics || {});
  }

  function renderPaneContent(id, text, live) {
    const el = paneEl('content', id);
    if (!el) return;
    el.innerHTML = '';
    if (!text) {
      el.appendChild(BMUtil.el('span', { class: 'dim small', text: live ? 'Waiting for tokens…' : 'Response appears here.' }));
    } else if (typeof BMMarkdown !== 'undefined' && BMMarkdown.render) {
      el.appendChild(BMMarkdown.render(text));
      if (live) el.appendChild(BMUtil.el('span', { class: 'stream-cursor' }));
    } else {
      el.textContent = text;
    }
    el.scrollTop = el.scrollHeight;
  }

  function updateDiff() {
    const panel = $('arena-diff-panel');
    const out = $('arena-diff-output');
    const stats = $('arena-diff-stats');
    const toggle = $('arena-diff-toggle');
    if (!panel || !out) return;
    if (!toggle || !toggle.checked) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');
    const a = state.content.a || '';
    const b = state.content.b || '';
    const diff = ArenaUI.computeUnifiedDiff(a, b);
    out.textContent = diff || 'No differences between the two responses.';
    if (stats) {
      const st = ArenaUI.diffStats(diff);
      stats.textContent = diff ? `+${st.added} −${st.removed}` : 'identical';
    }
  }

  function populateSelects() {
    const selA = $('arena-sel-a');
    const selB = $('arena-sel-b');
    if (!selA || !selB) return;
    const usable = state.servers.filter(s => s && (s.status === 'running' || s.status === 'starting'));
    const prevA = selA.value;
    const prevB = selB.value;
    const fill = (sel, fallbackIndex) => {
      sel.innerHTML = '';
      if (!usable.length) {
        sel.appendChild(BMUtil.el('option', { value: '', text: 'No running servers' }));
        return;
      }
      for (const s of usable) {
        sel.appendChild(BMUtil.el('option', { value: s.id, text: ArenaUI.serverLabel(s) }));
      }
      const ids = usable.map(s => s.id);
      const preferred = sel === selA ? prevA : prevB;
      if (ids.includes(preferred)) sel.value = preferred;
      else if (usable[fallbackIndex]) sel.value = usable[fallbackIndex].id;
      else sel.value = usable[0].id;
    };
    fill(selA, 0);
    fill(selB, usable.length > 1 ? 1 : 0);
  }

  async function refresh() {
    if (typeof window === 'undefined' || !window.Bridge || !window.Bridge.servers) return;
    try {
      state.servers = await window.Bridge.servers.list();
    } catch (_) {
      state.servers = [];
    }
    populateSelects();
  }

  function wire() {
    if (state.wired) return;
    state.wired = true;
    const runBtn = $('arena-run');
    const stopAll = $('arena-stop-all');
    const diffToggle = $('arena-diff-toggle');
    if (runBtn) runBtn.addEventListener('click', run);
    if (stopAll) stopAll.addEventListener('click', stopAllStreams);
    if (diffToggle) diffToggle.addEventListener('change', updateDiff);
    for (const id of ['a', 'b']) {
      const stop = paneEl('stop', id);
      if (stop) stop.addEventListener('click', () => stopPane(id));
    }
    const prompt = $('arena-prompt');
    if (prompt) {
      prompt.addEventListener('keydown', e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          run();
        }
      });
    }
    if (typeof window !== 'undefined' && window.Bridge && typeof window.Bridge.on === 'function') {
      try { window.Bridge.on('server-state', servers => { state.servers = servers || []; populateSelects(); }); } catch (_) { /* optional */ }
    }
  }

  function setRunning(running) {
    state.running = running;
    const runBtn = $('arena-run');
    const stopAll = $('arena-stop-all');
    if (runBtn) {
      runBtn.disabled = running;
      runBtn.textContent = running ? '⟳ Streaming…' : '▶ Run both';
    }
    if (stopAll) stopAll.disabled = !running;
    for (const id of ['a', 'b']) {
      const stop = paneEl('stop', id);
      if (stop) stop.disabled = !running;
    }
  }

  function serverById(id) {
    return state.servers.find(s => s.id === id) || null;
  }

  function makeTarget(id, server, prompt) {
    return {
      id,
      label: ArenaUI.serverLabel(server),
      baseUrl: server.baseUrl,
      model: ArenaUI.modelLabel(server),
      messages: [{ role: 'user', content: prompt }],
      params: { ...(server.params || {}) },
      thinking: (server.params && server.params.thinkingMode) || 'auto',
      engineFamily: server.family || null,
      onDelta: text => {
        state.content[id] += text;
        renderPaneContent(id, state.content[id], true);
        updateDiff();
      }
    };
  }

  function finishPane(id, entry) {
    const stop = paneEl('stop', id);
    if (stop) stop.disabled = true;
    if (entry.ok) {
      const result = entry.result || {};
      const content = result.content || state.content[id] || '';
      state.content[id] = content;
      renderPaneContent(id, content, false);
      setPaneMetrics(id, entry.metrics);
      if (entry.stopped || result.stopped) setPaneStatus(id, 'stopped', 'badge-warn');
      else setPaneStatus(id, 'done', 'badge-on');
    } else {
      setPaneMetrics(id, entry.metrics);
      setPaneStatus(id, entry.stopped ? 'stopped' : 'error', entry.stopped ? 'badge-warn' : 'badge-err');
      if (!state.content[id]) renderPaneContent(id, '✕ ' + (entry.error || 'Request failed'), false);
    }
    updateDiff();
  }

  async function run() {
    if (state.running) return;
    const promptEl = $('arena-prompt');
    const prompt = promptEl ? promptEl.value.trim() : '';
    if (!prompt) { toast('Enter a prompt to compare both models', 'warn'); return; }
    const serverA = serverById(($('arena-sel-a') || {}).value);
    const serverB = serverById(($('arena-sel-b') || {}).value);
    if (!serverA || !serverB) {
      toast('Launch at least one model server first', 'warn');
      return;
    }
    if (!serverA.baseUrl || !serverB.baseUrl) {
      toast('Both arena panes need an OpenAI-compatible endpoint', 'warn');
      return;
    }
    const status = $('arena-status');
    if (status) status.textContent = serverA.id === serverB.id
      ? 'Both panes use the same server — pick two different servers for a true comparison.'
      : 'Streaming both responses in parallel…';
    state.content = { a: '', b: '' };
    renderPaneContent('a', '', true);
    renderPaneContent('b', '', true);
    setPaneStatus('a', 'streaming', 'badge-warn');
    setPaneStatus('b', 'streaming', 'badge-warn');
    const emptyMetrics = { ttftMs: null, tps: null, totalTokens: null };
    setPaneMetrics('a', emptyMetrics);
    setPaneMetrics('b', emptyMetrics);
    updateDiff();
    setRunning(true);

    const coordinatorFactory = (typeof createArenaCoordinator === 'function')
      ? createArenaCoordinator
      : (typeof window !== 'undefined' && window.createArenaCoordinator);
    if (typeof coordinatorFactory !== 'function') {
      setRunning(false);
      toast('Streaming client is unavailable', 'err');
      return;
    }
    try {
      const coordinator = coordinatorFactory(
        [makeTarget('a', serverA, prompt), makeTarget('b', serverB, prompt)],
        {
          onUpdate: (id, metrics) => setPaneMetrics(id, metrics),
          onDone: (id, entry) => finishPane(id, entry),
          onError: (id, err) => {
            if (!state.content[id]) renderPaneContent(id, '✕ ' + (err && err.message ? err.message : String(err)), false);
          }
        }
      );
      state.coordinator = coordinator;
      await coordinator.start();
      if (status) status.textContent = 'Run complete.';
    } catch (e) {
      if (status) status.textContent = 'Arena run failed: ' + (e && e.message ? e.message : String(e));
      toast(e && e.message ? e.message : String(e), 'err');
    } finally {
      state.coordinator = null;
      setRunning(false);
    }
  }

  function stopPane(id) {
    if (state.coordinator) state.coordinator.abort(id);
  }

  function stopAllStreams() {
    if (state.coordinator) state.coordinator.abortAll();
  }

  function init() {
    wire();
    return refresh();
  }

  return { init, refresh, run, stopPane, stopAllStreams, _state: state };
})();

if (typeof window !== 'undefined') window.ArenaView = ArenaView;

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ArenaView, ArenaUI };
}
