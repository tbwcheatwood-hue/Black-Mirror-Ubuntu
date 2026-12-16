'use strict';
/* Servers view: launch form, lifecycle controls, live logs, external processes. */
function applyAgenticCodingPreset(values = {}) {
  const current = Number(values && values.contextLength);
  const contextLength = Number.isFinite(current) && current > 0 ? Math.max(16384, Math.round(current)) : 16384;
  return { toolCalling: true, contextLength, temperature: 0.15 };
}

const ServersView = (() => {
  const $ = id => document.getElementById(id);
  const state = { servers: [], gateway: null, paramSchema: [], config: null, selectedId: null, logTimer: null, logTail: null, clusterNodes: [], clusterTotalVramBytes: 0 };
  let selectionSeq = 0;
  let reloadSeq = 0;

  async function init() {
    state.config = await window.Bridge.getConfig();
    state.paramSchema = await window.Bridge.engines.paramSchema();
    if (window.Bridge.gateway && typeof window.Bridge.gateway.status === 'function') {
      try { state.gateway = await window.Bridge.gateway.status(); } catch (_) { /* gateway optional in previews */ }
    }
    $('btn-new-server').addEventListener('click', showLaunchForm);
    $('btn-connect-remote').addEventListener('click', showRemoteForm);
    setupClusterPanel();
    await reload();
    window.Bridge.on('server-state', onServerState);
    window.Bridge.on('server-event', onServerEvent);
    window.Bridge.on('server-log', onServerLog);
    if (window.Bridge.gateway && typeof window.Bridge.gateway.status === 'function') {
      window.Bridge.on('gateway-event', onGatewayEvent);
    }
    window.Bridge.on('monitor-sample', renderGpuWarnings);
    setupGpuWarnings();
    try { const sample = await window.Bridge.monitorSample(); if (sample) renderGpuWarnings(sample); } catch (_) { /* preview */ }
    onServerState(await window.Bridge.servers.list());
  }

  async function onGatewayEvent() {
    try {
      if (window.Bridge.gateway && window.Bridge.gateway.status) state.gateway = await window.Bridge.gateway.status();
    } catch (_) { /* keep last known state */ }
    render();
  }

  function setupGpuWarnings() {
    if ($('server-gpu-warnings')) return;
    const grid = $('servers-grid');
    if (!grid) return;
    grid.parentNode.insertBefore(BMUtil.el('div', { id: 'server-gpu-warnings', style: 'margin-bottom:10px' }), grid);
  }

  function renderGpuWarnings(sample) {
    const box = $('server-gpu-warnings');
    if (!box) return;
    const warnings = (sample && sample.gpu && sample.gpu.warnings) || [];
    if (!warnings.length) { box.innerHTML = ''; return; }
    box.innerHTML = '';
    for (const w of warnings) {
      box.appendChild(BMUtil.el('div', { class: `assess-box assess-${w.severity === 'danger' ? 'danger' : 'warning'}`, style: 'margin-bottom:6px;font-size:12px' }, [
        BMUtil.el('strong', { text: w.type === 'thermal' ? '⚠ GPU thermal warning: ' : '⚠ GPU VRAM warning: ' }),
        BMUtil.el('span', { text: w.message || '' })
      ]));
    }
  }

  /* ---------- distributed llama.cpp RPC workers ---------- */
  function setupClusterPanel() {
    if ($('cluster-panel')) return;
    const grid = $('servers-grid');
    if (!grid) return;
    const panel = BMUtil.el('div', { id: 'cluster-panel', class: 'panel glass cluster-panel', style: 'margin-bottom:10px' });
    grid.parentNode.insertBefore(panel, grid);
  }

  async function loadCluster() {
    try {
      if (window.Bridge.cluster && typeof window.Bridge.cluster.listNodes === 'function') {
        const data = await window.Bridge.cluster.listNodes();
        state.clusterNodes = Array.isArray(data && data.nodes) ? data.nodes : [];
        state.clusterTotalVramBytes = Number(data && data.totalVramBytes) || 0;
      }
    } catch (_) { /* cluster registry is optional in older bridges */ }
    renderClusterPanel();
  }

  function renderClusterPanel() {
    const panel = $('cluster-panel');
    if (!panel) return;
    panel.innerHTML = '';
    const head = BMUtil.el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' }, [
      BMUtil.el('h3', { style: 'margin:0', text: 'Cluster / RPC Workers' }),
      BMUtil.el('span', { class: 'badge', text: `${state.clusterNodes.length} node${state.clusterNodes.length === 1 ? '' : 's'}` }),
      BMUtil.el('span', { class: 'dim small', text: `Combined enabled VRAM: ${BMUtil.formatBytes(state.clusterTotalVramBytes || 0)}` })
    ]);
    panel.appendChild(head);
    panel.appendChild(BMUtil.el('p', { class: 'dim small', style: 'margin:4px 0 8px', text: 'Add LAN/Tailscale machines running llama.cpp rpc-server (default port 50052). Enabled workers can extend a llama-server launch with --rpc and add their reported VRAM to fit estimates. Black Mirror only pings TCP reachability; it never starts or stops remote workers.' }));

    const form = BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:8px' });
    const labelInput = BMUtil.el('input', { type: 'text', placeholder: 'Label (e.g. Desktop RTX 4090)', 'aria-label': 'RPC worker label', style: 'min-width:150px' });
    const hostInput = BMUtil.el('input', { type: 'text', placeholder: 'host / Tailscale IP', 'aria-label': 'RPC worker host', style: 'min-width:150px' });
    const defaultPort = (state.config && state.config.cluster && state.config.cluster.defaultRpcPort) || 50052;
    const portInput = BMUtil.el('input', { type: 'number', min: 1, max: 65535, step: 1, value: defaultPort, 'aria-label': 'RPC worker port', style: 'width:90px' });
    const vramInput = BMUtil.el('input', { type: 'number', min: 0, step: 256, placeholder: 'VRAM MB', 'aria-label': 'RPC worker reported VRAM in MB', style: 'width:110px' });
    const addBtn = BMUtil.el('button', {
      class: 'btn btn-primary btn-sm', text: '＋ Add RPC worker',
      onclick: async () => {
        const host = hostInput.value.trim();
        if (!host) { toast('Enter a host or IP address for the RPC worker', 'warn'); return; }
        addBtn.disabled = true;
        try {
          await window.Bridge.cluster.addNode({
            label: labelInput.value.trim(),
            host,
            port: Number(portInput.value),
            reportedVramMb: Number(vramInput.value) || 0,
            enabled: true
          });
          toast('RPC worker added', 'ok');
          await loadCluster();
        } catch (e) {
          toast(e.message, 'err');
        } finally {
          addBtn.disabled = false;
        }
      }
    });
    const testAllBtn = BMUtil.el('button', {
      class: 'btn btn-ghost btn-sm', text: '⇄ Test enabled',
      onclick: async () => {
        const enabled = state.clusterNodes.filter(n => n.enabled !== false);
        if (!enabled.length) { toast('No enabled RPC workers to test', 'warn'); return; }
        testAllBtn.disabled = true; testAllBtn.textContent = '⟳ Testing…';
        try {
          const results = [];
          for (const n of enabled) results.push(await window.Bridge.cluster.testNode(n.id));
          const okCount = results.filter(r => r.ok).length;
          toast(`${okCount}/${results.length} RPC worker${results.length === 1 ? '' : 's'} reachable`, okCount === results.length ? 'ok' : 'warn');
          await loadCluster();
        } catch (e) {
          toast(e.message, 'err');
        } finally {
          testAllBtn.disabled = false; testAllBtn.textContent = '⇄ Test enabled';
        }
      }
    });
    for (const [labelText, input] of [['Label', labelInput], ['Host', hostInput], ['Port', portInput], ['VRAM MB', vramInput]]) {
      form.appendChild(BMUtil.el('label', { style: 'display:flex;flex-direction:column;gap:3px;font-size:11px' }, [
        BMUtil.el('span', { class: 'dim', text: labelText }), input
      ]));
    }
    form.appendChild(addBtn);
    form.appendChild(testAllBtn);
    panel.appendChild(form);

    if (!state.clusterNodes.length) {
      panel.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No RPC workers configured yet.' }));
      return;
    }
    for (const node of state.clusterNodes) {
      const last = node.lastCheck;
      const statusText = !last ? 'not tested' : last.ok ? `✓ reachable ${last.latencyMs} ms` : `✕ ${last.error || 'unreachable'}`;
      const endpoint = node.endpoint || `${node.host}:${node.port}`;
      const row = BMUtil.el('div', { class: 'cluster-node-row', style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:5px 0;border-top:1px solid rgba(255,255,255,0.06)' });
      const cb = BMUtil.el('input', { type: 'checkbox', title: 'Enable this RPC worker' });
      cb.checked = node.enabled !== false;
      cb.addEventListener('change', async () => {
        try {
          await window.Bridge.cluster.setEnabled(node.id, cb.checked);
          toast(`${node.label}: ${cb.checked ? 'enabled' : 'disabled'}`, 'ok');
          await loadCluster();
        } catch (e) {
          cb.checked = !cb.checked;
          toast(e.message, 'err');
        }
      });
      const testBtn = BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm', text: '⇄ Test',
        onclick: async () => {
          testBtn.disabled = true; testBtn.textContent = '⟳';
          try {
            const res = await window.Bridge.cluster.testNode(node.id);
            toast(res.ok ? `✓ ${node.label} reachable in ${res.latencyMs} ms` : `✕ ${node.label}: ${res.error || 'unreachable'}`, res.ok ? 'ok' : 'err');
            await loadCluster();
          } catch (e) {
            toast(e.message, 'err');
          } finally {
            testBtn.disabled = false; testBtn.textContent = '⇄ Test';
          }
        }
      });
      const removeBtn = BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm', text: 'Remove',
        onclick: async () => {
          try {
            if (typeof uiConfirm === 'function' && !(await uiConfirm('Remove RPC worker', `Remove ${node.label} (${endpoint}) from the cluster list? Nothing on the remote machine is changed.`))) return;
            await window.Bridge.cluster.removeNode(node.id);
            toast('RPC worker removed', 'ok');
            await loadCluster();
          } catch (e) { toast(e.message, 'err'); }
        }
      });
      row.appendChild(cb);
      row.appendChild(BMUtil.el('span', { class: 'server-name', text: node.label || endpoint }));
      row.appendChild(BMUtil.el('span', { class: 'mono small', text: endpoint }));
      row.appendChild(BMUtil.el('span', { class: 'badge', text: `${BMUtil.formatBytes((Number(node.reportedVramMb) || 0) * 1024 * 1024)} VRAM` }));
      row.appendChild(BMUtil.el('span', { class: `small ${last && !last.ok ? 'model-err' : 'dim'}`, text: statusText }));
      row.appendChild(testBtn);
      row.appendChild(removeBtn);
      panel.appendChild(row);
    }
  }

  /* ---------- remote endpoint connect (never owned) ---------- */
  function showRemoteForm() {
    const wrap = modal('Connect to an OpenAI-compatible endpoint');
    const form = BMUtil.el('div', { class: 'launch-form' });
    form.appendChild(BMUtil.el('p', { class: 'dim small', text: 'Connect to an existing local or remote inference server without taking ownership. Black Mirror lists it, tests connectivity and lets you chat through it — it will never launch or terminate anything on the remote side.' }));
    const urlInput = BMUtil.el('input', { type: 'text', placeholder: 'http://192.168.1.10:8080/v1', 'aria-label': 'Endpoint base URL' });
    const labelInput = BMUtil.el('input', { type: 'text', placeholder: 'Display label (optional)', 'aria-label': 'Endpoint label' });
    form.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Base URL' }), urlInput]));
    form.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Label' }), labelInput]));
    const testOut = BMUtil.el('div', { class: 'dim small' });
    const testBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⇄ Test first' });
    const addBtn = BMUtil.el('button', { class: 'btn btn-primary', text: 'Connect' });
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true; testBtn.textContent = '⟳ Testing…';
      try {
        const url = urlInput.value.trim();
        const res = await window.Bridge.servers.testRemote(url);
        testOut.className = res.ok ? 'small' : 'small model-err';
        testOut.textContent = res.ok
          ? `✓ Reachable in ${res.latencyMs} ms — models: ${res.models.slice(0, 5).join(', ') || '(none listed)'}${res.models.length > 5 ? ` +${res.models.length - 5} more` : ''}`
          : `✕ ${res.error}`;
      } catch (e) {
        testOut.className = 'small model-err';
        testOut.textContent = '✕ ' + e.message;
      } finally {
        testBtn.disabled = false; testBtn.textContent = '⇄ Test first';
      }
    });
    addBtn.addEventListener('click', async () => {
      const url = urlInput.value.trim();
      if (!url) { toast('Enter an endpoint URL first', 'warn'); return; }
      try {
        const r = await window.Bridge.servers.addRemote({ label: labelInput.value.trim(), baseUrl: url });
        await window.Bridge.servers.testRemote(r.id);
        closeModal();
        toast('Endpoint connected (read-only ownership)', 'ok');
        reload();
      } catch (e) { toast(e.message, 'err'); }
    });
    form.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;align-items:center' }, [testBtn, testOut]));
    form.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;justify-content:flex-end' }, [addBtn]));
    wrap.appendChild(form);
  }

  function onServerEvent(e) {
    if (e.event === 'server-oom') {
      toast(`GPU out-of-memory (${e.backend || 'GPU'}) detected${e.suggestedGpuLayers != null ? ` — retry with -ngl ${e.suggestedGpuLayers}` : ''}`, 'warn');
      reload();
    } else if (e.event === 'server-oom-retry') {
      toast(`Retrying after OOM: lowering -ngl ${e.fromGpuLayers} → ${e.toGpuLayers} (attempt ${e.attempt}/${e.maxRetries})`, 'warn');
      reload();
    } else if (e.event === 'server-exit') {
      reload();
    }
  }

  function onServerState(servers) {
    state.servers = servers || [];
    if (state.selectedId && !state.servers.some(s => s.id === state.selectedId)) {
      state.selectedId = null;
      selectionSeq++;
    }
    render();
  }
  function onServerLog(e) {
    if (state.selectedId && e.id === state.selectedId) appendLog(e.line);
  }

  async function reload() {
    const seq = ++reloadSeq;
    const gwPromise = window.Bridge.gateway && typeof window.Bridge.gateway.status === 'function'
      ? window.Bridge.gateway.status().catch(() => state.gateway)
      : Promise.resolve(state.gateway);
    try {
      const [servers, gateway] = await Promise.all([window.Bridge.servers.list(), gwPromise]);
      if (seq !== reloadSeq) return;
      state.servers = servers;
      if (gateway) state.gateway = gateway;
      render();
      await renderExternal();
      if (seq === reloadSeq) await loadCluster();
    } catch (e) {
      if (seq === reloadSeq) toast(e.message, 'err');
    }
  }

  function render() {
    const grid = $('servers-grid');
    grid.innerHTML = '';
    if (state.gateway) grid.appendChild(gatewayCard());
    if (!state.servers.length) {
      grid.appendChild(BMUtil.el('div', { class: 'dim', text: 'No servers. Use “Launch model server” to load a model from your library.' }));
    }
    for (const s of state.servers) grid.appendChild(card(s));
  }

  function gatewayCard() {
    const g = state.gateway || {};
    const running = !!g.running;
    const c = BMUtil.el('div', { class: 'server-card glass gateway-card' });
    const head = BMUtil.el('div', { class: 'server-head' }, [
      BMUtil.el('span', { class: 'server-name', text: 'Unified OpenAI gateway' }),
      BMUtil.el('span', { class: `badge ${running ? 'badge-on' : g.error ? 'badge-err' : ''}`, text: running ? 'running' : 'stopped' }),
      BMUtil.el('span', { class: 'badge', text: g.authEnabled ? 'Bearer auth on' : 'auth off' }),
      BMUtil.el('span', { class: 'badge', text: g.autoLoad ? 'auto-load on' : 'auto-load off' }),
      running ? BMUtil.el('span', {
        class: 'server-addr mono', text: g.baseUrl, title: 'Copy API base URL',
        onclick: () => {
          if (navigator.clipboard) navigator.clipboard.writeText(g.baseUrl).catch(() => {});
          toast('Gateway URL copied', 'ok');
        }
      }) : null
    ]);
    c.appendChild(head);
    c.appendChild(BMUtil.el('div', {
      class: 'dim small',
      text: running
        ? `Routes /v1/models, /v1/chat/completions, /v1/completions and /v1/embeddings by model ID · idle unload ${g.idleTtlSeconds || 0}s · load timeout ${Math.round((g.requestTimeoutMs || 0) / 1000)}s`
        : (g.error || 'Gateway is stopped. Start it here or configure it in Settings → Unified OpenAI gateway.')
    }));
    if (g.error && running) c.appendChild(BMUtil.el('div', { class: 'model-err small', text: g.error }));
    const actions = BMUtil.el('div', { class: 'server-actions' });
    const act = (label, fn, cls = 'btn-ghost') => {
      const b = BMUtil.el('button', { class: `btn ${cls} btn-sm`, text: label, onclick: fn });
      actions.appendChild(b);
    };
    if (running) {
      act('■ Stop gateway', async () => {
        try { await window.Bridge.gateway.stop(); toast('Gateway stopped', 'ok'); await reload(); }
        catch (e) { toast(e.message, 'err'); }
      }, 'btn-danger');
    } else {
      act('▶ Start gateway', async () => {
        try { await window.Bridge.gateway.start(); toast('Gateway started', 'ok'); await reload(); }
        catch (e) { toast(e.message, 'err'); }
      }, 'btn-primary');
    }
    act('⚙ Gateway settings', () => { location.hash = 'settings'; });
    c.appendChild(actions);
    return c;
  }

  function card(s) {
    const running = s.status === 'running';
    const c = BMUtil.el('div', { class: 'server-card glass' + (state.selectedId === s.id ? ' selected' : '') });
    const badge = running ? 'badge badge-on' : (s.status === 'starting' || s.status === 'unreachable') ? 'badge badge-warn' : s.status === 'crashed' ? 'badge badge-err' : 'badge';
    const head = BMUtil.el('div', { class: 'server-head' }, [
      BMUtil.el('input', { type: 'radio', name: 'sel-server', style: 'display:none', checked: state.selectedId === s.id }),
      BMUtil.el('span', { class: 'server-name', text: s.displayName || s.model }),
      BMUtil.el('span', { class: badge, text: s.status }),
      BMUtil.el('span', { class: 'badge', text: `${s.engineId}` }),
      running ? BMUtil.el('span', { class: 'server-addr mono', text: s.baseUrl + '/v1', title: 'Copy API endpoint', onclick: () => { navigator.clipboard.writeText(s.baseUrl + '/v1'); toast('Endpoint copied', 'ok'); } }) : null,
      s.startedAt ? BMUtil.el('span', { class: 'dim small', text: s.mode === 'attached' ? 'engine-run server · attached (never stopped by Black Mirror)' : `up ${BMUtil.formatDuration((Date.now() - s.startedAt) / 1000)} · pid ${s.pid}` }) : null
    ]);
    head.addEventListener('click', () => selectServer(s));
    c.appendChild(head);

    if (s.params && s.params.apiKey) {
      const keyRow = BMUtil.el('div', { class: 'dim small', style: 'margin-top:4px;display:flex;gap:6px;align-items:center;flex-wrap:wrap' }, [
        BMUtil.el('span', { text: 'Bearer API key:' }),
        BMUtil.el('code', { class: 'mono', text: s.params.apiKey }),
        BMUtil.el('button', {
          class: 'btn btn-ghost btn-sm', text: 'Copy',
          onclick: () => {
            if (navigator.clipboard) navigator.clipboard.writeText(s.params.apiKey).catch(() => {});
            toast('API key copied', 'ok');
          }
        })
      ]);
      c.appendChild(keyRow);
    }

    if (s.oom) {
      const warn = BMUtil.el('div', { class: 'assess-box assess-warning', style: 'margin:8px 0' });
      warn.appendChild(BMUtil.el('strong', { text: `⚠ GPU out-of-memory (${s.oom.backend || 'GPU'})` }));
      warn.appendChild(BMUtil.el('div', { class: 'small', text: s.oom.message || 'The engine reported a GPU memory allocation failure.' }));
      if (s.canRetryLowerNgl && s.suggestedParams) {
        const fromNgL = s.params && s.params.gpuLayers != null ? s.params.gpuLayers : '?';
        const toNgL = s.suggestedParams.gpuLayers;
        warn.appendChild(BMUtil.el('div', { class: 'small', text: `Current offload: ${fromNgL} layers. Suggested retry: ${toNgL} layers.` }));
        warn.appendChild(BMUtil.el('button', {
          class: 'btn btn-primary btn-sm', style: 'margin-top:6px',
          text: `↘ Retry with -ngl ${toNgL}`,
          onclick: async () => {
            try {
              await window.Bridge.servers.retryLowerNgl(s.id);
              toast(`Restarted with -ngl ${toNgL}`, 'ok');
              reload();
            } catch (e) { toast(e.message, 'err'); }
          }
        }));
      } else {
        warn.appendChild(BMUtil.el('div', { class: 'small', text: 'No lower -ngl step is available (offload is already 0). Try a smaller model or lower context.' }));
      }
      c.appendChild(warn);
    }

    const actions = BMUtil.el('div', { class: 'server-actions' });
    const act = (label, fn, cls = 'btn-ghost', disabled) => {
      const b = BMUtil.el('button', { class: `btn ${cls} btn-sm`, text: label, onclick: fn });
      if (disabled) b.disabled = true;
      actions.appendChild(b);
    };
    if (s.mode === 'remote') {
      // Connect-only endpoints: test + forget. Never stoppable — they are
      // not owned by Black Mirror and may not even run on this machine.
      act('⇄ Test connection', async () => {
        try {
          const res = await window.Bridge.servers.testRemote(s.id);
          if (res.ok) toast(`Connected in ${res.latencyMs} ms · ${res.models.length} model(s)`, 'ok');
          else toast(`Unreachable: ${res.error}`, 'err');
        } catch (e) { toast(e.message, 'err'); }
        await reload();
      });
      act('✕ Forget', async () => {
        try {
          if (!(await uiConfirm('Forget endpoint', `Stop showing ${s.displayName || s.baseUrl}? Nothing on the remote is affected.`))) return;
          await window.Bridge.servers.removeRemote(s.id);
          await reload();
        } catch (e) { toast(e.message, 'err'); }
      });
      c.appendChild(actions);
      return c;
    }
    if (s.mode === 'attached') {
      // Engine-run server (LM Studio): nothing was spawned, so there is no
      // process to stop — detaching only forgets the endpoint here.
      act('✕ Detach', async () => { try { await window.Bridge.servers.stop(s.id); reload(); toast('Detached — the engine keeps running', 'ok'); } catch (e) { toast(e.message, 'err'); } }, 'btn-danger', !(running || s.status === 'unreachable'));
      act('▤ Logs', () => selectServer(s));
      c.appendChild(actions);
      return c;
    }
    act('■ Stop', async () => { try { await window.Bridge.servers.stop(s.id); reload(); toast('Server stopped', 'ok'); } catch (e) { toast(e.message, 'err'); } }, 'btn-danger', !running && s.status !== 'starting');
    act('⟳ Restart', async () => { try { await window.Bridge.servers.restart(s.id); reload(); toast('Restarted', 'ok'); } catch (e) { toast(e.message, 'err'); } }, 'btn-ghost', !running);
    act('▤ Logs', () => selectServer(s));
    c.appendChild(actions);
    if (running && (!s.family || s.family === 'llama.cpp')) {
      c.appendChild(slotDrawer(s));
    }
    return c;
  }

  /* ---------- compact KV-cache slots drawer ---------- */
  function slotDrawer(s) {
    const details = BMUtil.el('details', { class: 'slots-drawer' });
    details.appendChild(BMUtil.el('summary', { text: '▦ Slots & Cache' }));
    const body = BMUtil.el('div', { class: 'slots-drawer-body' });
    details.appendChild(body);
    let loaded = false;
    let loading = false;

    const cacheDir = () => (s.params && s.params.slotSavePath ? String(s.params.slotSavePath) : '');

    const runAction = async (action, slotId, filename, btn) => {
      btn.disabled = true;
      try {
        const bridge = window.Bridge.servers;
        const fn = bridge && bridge[action === 'save' ? 'saveSlot' : 'restoreSlot'];
        if (typeof fn !== 'function') throw new Error('Slot management is not available in this bridge');
        await fn.call(bridge, s.id, slotId, filename);
        toast(action === 'save' ? `Saved slot ${slotId} → ${filename}` : `Restored slot ${slotId} ← ${filename}`, 'ok');
      } catch (e) {
        toast(e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    };

    const renderSlots = async () => {
      if (loading) return;
      loading = true;
      body.innerHTML = '';
      body.appendChild(BMUtil.el('div', { class: 'dim small', text: 'Reading slots…' }));
      try {
        const bridge = window.Bridge.servers;
        if (!bridge || typeof bridge.listSlots !== 'function') {
          throw new Error('Slot management is not available in this bridge');
        }
        const data = await bridge.listSlots(s.id);
        const slots = Array.isArray(data) ? data : (data && Array.isArray(data.slots) ? data.slots : []);
        body.innerHTML = '';
        const toolbar = BMUtil.el('div', { class: 'slots-toolbar' }, [
          BMUtil.el('span', {
            class: 'dim small',
            text: cacheDir() ? `Cache directory: ${cacheDir()}` : 'Enable KV slot save/restore in the launch form to set a cache directory.'
          }),
          BMUtil.el('button', {
            class: 'btn btn-ghost btn-sm', text: '↻ Refresh',
            onclick: (e) => { e.preventDefault(); e.stopPropagation(); renderSlots(); }
          })
        ]);
        body.appendChild(toolbar);
        if (!slots.length) {
          body.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No slots reported by the server.' }));
          return;
        }
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i] || {};
          const slotId = slot.id !== undefined && slot.id !== null ? slot.id : i;
          const processing = !!slot.is_processing || slot.state === 1 || slot.state === 'processing';
          const bits = [];
          if (slot.n_ctx != null) bits.push(`n_ctx ${slot.n_ctx}`);
          if (slot.n_past != null) bits.push(`cached ${slot.n_past}`);
          if (slot.prompt) bits.push(String(slot.prompt).slice(0, 60));
          const row = BMUtil.el('div', { class: 'slots-row' });
          row.appendChild(BMUtil.el('div', { class: 'slots-row-head' }, [
            BMUtil.el('strong', { text: `Slot ${slotId}` }),
            BMUtil.el('span', { class: `badge ${processing ? 'badge-warn' : ''}`, text: processing ? 'processing' : 'idle' }),
            BMUtil.el('span', { class: 'dim small', text: bits.join(' · ') })
          ]));
          const nameInput = BMUtil.el('input', {
            type: 'text', placeholder: 'cache-name.bin', maxlength: '128',
            'aria-label': `Slot ${slotId} cache filename`
          });
          const saveBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Save cache' });
          const restoreBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Restore cache' });
          const checkName = () => {
            const filename = nameInput.value.trim();
            if (!filename) { toast('Enter a cache filename first', 'warn'); return null; }
            return filename;
          };
          saveBtn.addEventListener('click', () => {
            const filename = checkName();
            if (filename) runAction('save', slotId, filename, saveBtn);
          });
          restoreBtn.addEventListener('click', () => {
            const filename = checkName();
            if (filename) runAction('restore', slotId, filename, restoreBtn).then(() => renderSlots());
          });
          row.appendChild(BMUtil.el('div', { class: 'slots-row-controls' }, [nameInput, saveBtn, restoreBtn]));
          body.appendChild(row);
        }
      } catch (e) {
        body.innerHTML = '';
        body.appendChild(BMUtil.el('div', { class: 'small model-err', text: `Could not read slots: ${e.message}` }));
        body.appendChild(BMUtil.el('button', {
          class: 'btn btn-ghost btn-sm', text: '↻ Retry',
          onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); renderSlots(); }
        }));
      } finally {
        loading = false;
      }
    };

    details.addEventListener('toggle', () => {
      if (!details.open) return;
      if (!loaded) { loaded = true; renderSlots(); }
    });
    return details;
  }

  function selectServer(s) {
    state.selectedId = s.id;
    const seq = ++selectionSeq;
    $('log-server-title').textContent = `${s.displayName || s.model} (${s.id})`;
    render();
    window.Bridge.servers.logs(s.id).then(lines => {
      if (seq !== selectionSeq || state.selectedId !== s.id) return;
      ensureLogTail().setLines(lines);
    }).catch(e => { if (seq === selectionSeq) toast(e.message, 'err'); });
  }

  function ensureLogTail() {
    if (!state.logTail) {
      state.logTail = new LogTail({
        limit: 2000,
        render: lines => {
          const pre = $('server-log');
          if (!pre) return;
          pre.textContent = lines.join('\n') || '(no log lines yet)';
          pre.scrollTop = pre.scrollHeight;
        }
      });
    }
    return state.logTail;
  }

  function appendLog(line) {
    ensureLogTail().push(line);
  }

  async function renderExternal() {
    const box = $('external-procs');
    try {
      const procs = await window.Bridge.servers.external();
      if (!procs.length) { box.innerHTML = '<div class="dim small">None detected.</div>'; return; }
      box.innerHTML = '';
      for (const p of procs) {
        box.appendChild(BMUtil.el('div', { class: 'external-row' }, [
          BMUtil.el('span', { class: 'mono', text: `pid ${p.pid}` }),
          BMUtil.el('span', { text: p.name }),
          BMUtil.el('span', { class: 'dim', text: BMUtil.formatBytes(p.memoryBytes) }),
          BMUtil.el('span', { class: p.managed ? 'badge badge-on' : 'badge', text: p.managed ? 'managed by Black Mirror' : 'external (never touched)' })
        ]));
      }
    } catch (_) { box.innerHTML = '<div class="dim small">Process listing unavailable.</div>'; }
  }

  /* ---------- launch form ---------- */
  function showLaunchForm() {
    const wrap = modal('Launch model server');
    const form = BMUtil.el('div', { class: 'launch-form' });
    form.appendChild(BMUtil.el('p', { class: 'dim small', text: 'The context length you set here is passed to the engine exactly as configured — Black Mirror never silently reduces it.' }));

    (async () => {
      const [engines, libraryEntries] = await Promise.all([window.Bridge.engines.status(), window.Bridge.library.list({ onlyValid: true })]);
      await loadCluster();
      const usable = engines.filter(e => e.status === 'available');
      const allEntries = Array.isArray(libraryEntries) ? libraryEntries : [];
      const models = allEntries.filter(m => !m.kind || m.kind === 'model');
      const loras = allEntries.filter(m => m.kind === 'lora');

      // engine select
      const engineSel = BMUtil.el('select');
      for (const e of usable) engineSel.appendChild(BMUtil.el('option', { value: e.id, text: e.displayName }));
      if (!usable.length) {
        form.appendChild(BMUtil.el('p', { class: 'model-err', text: 'No usable engines installed. Install one in Inference Engines first.' }));
        return;
      }
      // model select (library models for gguf-path engines; server model list for ollama/lemonade)
      const modelSel = BMUtil.el('select');
      let gpuRow = null;
      let agentPresetRow = null;
      let rpcRow = null;
      let rpcUseCb = null;
      const rpcNodeChecks = new Map();
      let rpcEnabledNodes = [];
      let draftRow = null;
      let loraRow = null;
      const attachTokenRow = BMUtil.el('div', { style: 'display:none' });
      const attachTokenInput = BMUtil.el('input', { type: 'password', placeholder: 'optional API token' });
      attachTokenRow.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Engine API token (optional)' }), attachTokenInput]));
      const fillModels = async () => {
        modelSel.innerHTML = '';
        const eng = usable.find(e => e.id === engineSel.value);
        // Attach engines (LM Studio) run their own server: the port is where it
        // already listens and the launch parameters do not apply.
        const attach = !!(eng && eng.lifecycle === 'attach');
        if (attach) portInput.value = (eng.settings && eng.settings.port) || eng.defaultPort || portInput.value;
        attachTokenRow.style.display = attach ? '' : 'none';
        paramsGrid.style.display = attach ? 'none' : '';
        assessBox.style.display = attach ? 'none' : '';
        attachNote.style.display = attach ? '' : 'none';
        if (gpuRow) gpuRow.style.display = attach ? 'none' : '';
        if (agentPresetRow) agentPresetRow.style.display = attach ? 'none' : '';
        if (rpcRow) rpcRow.style.display = attach ? 'none' : '';
        const isLlama = !!(eng && (eng.family === 'llama.cpp' || /llama/i.test(String(eng.id || ''))));
        if (draftRow) draftRow.style.display = (attach || !isLlama) ? 'none' : '';
        if (loraRow) loraRow.style.display = (attach || !isLlama) ? 'none' : '';
        if (attach || eng.family === 'ollama' || eng.family === 'lemonade') {
          try {
            const override = attach
              ? { port: Number(portInput.value), ...(attachTokenInput.value.trim() ? { apiKey: attachTokenInput.value.trim() } : {}) }
              : undefined;
            const list = await window.Bridge.servers.engineModels(eng.id, override);
            for (const m of (list || [])) modelSel.appendChild(BMUtil.el('option', { value: m.id, text: `${m.displayName || m.id}${m.parameterSize ? ' · ' + m.parameterSize : ''}${m.quant ? ' · ' + m.quant : ''}${m.state === 'loaded' ? ' · loaded' : ''}${m.loadedContextLength ? ' · ' + Number(m.loadedContextLength).toLocaleString() + ' tok' : ''}` }));
          } catch (e) {
            modelSel.appendChild(BMUtil.el('option', { value: '__none__', text: `(service offline: ${e.message})` }));
          }
          // Chat needs a model key from the engine's library, so attach engines get no "engine manages its own" fallback.
          if (!attach) modelSel.appendChild(BMUtil.el('option', { value: '__none__', text: '(engine manages its own models)' }));
        } else {
          for (const m of models) {
            const splitTag = m.split ? ` · shard ${m.split.index}/${m.split.total}` : '';
            modelSel.appendChild(BMUtil.el('option', { value: m.path, text: `${m.name} · ${m.quant || '?'} · ${BMUtil.formatBytes(m.splitTotalBytes || m.sizeBytes)}${splitTag}` }));
          }
        }
        if (draftRow) { refreshDrafts(); updateDraftState(); }
        assessNow();
      };
      engineSel.addEventListener('change', fillModels);

      // params grid from schema + config defaults
      const paramsGrid = BMUtil.el('div', { class: 'launch-grid' });
      const inputs = {};
      let mmprojSel = null;
      for (const f of state.paramSchema) {
        const val = (state.config.params || {})[f.id] ?? f.default;
        let input;
        if (f.type === 'enum') {
          const optionText = (o) => {
            if (f.id === 'kvCacheType') {
              return ({
                f16: 'f16 — full precision',
                f8_e4m3: 'f8_e4m3 — OCP FP8 (8-bit)',
                q8_0: 'q8_0 — ~half memory',
                q4_0: 'q4_0 — ~quarter memory'
              })[o] || o;
            }
            return o === 'auto' ? 'auto (model default)' : o === 'on' ? 'on (enable reasoning)' : o === 'off' ? 'off (explicitly disable)' : o;
          };
          input = BMUtil.el('select', {}, f.options.map(o => BMUtil.el('option', { value: o, text: optionText(o), selected: o === val ? '' : null })));
        } else if (f.type === 'bool') {
          input = BMUtil.el('input', { type: 'checkbox' }); input.checked = !!val;
        } else if (f.type === 'path') {
          input = BMUtil.el('select');
          input.appendChild(BMUtil.el('option', { value: '', text: 'none' }));
          input.dataset.kind = 'mmproj';
          mmprojSel = input;
        } else if (f.type === 'string') {
          input = BMUtil.el('input', { type: 'text', placeholder: f.placeholder || '' }); input.value = val || '';
        } else {
          input = BMUtil.el('input', { type: 'number', min: f.min, max: f.max, step: f.step || 1, value: val });
        }
        inputs[f.id] = input;
        const label = BMUtil.el('label', {}, [BMUtil.el('span', { text: f.label }), input]);
        paramsGrid.appendChild(label);
      }
      // Multi-GPU helper: reads live per-card free VRAM from the monitor.
      gpuRow = BMUtil.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0 4px' });
      const gpuInfo = BMUtil.el('span', { class: 'dim small', text: 'Multi-GPU: set GPU indices, --main-gpu, --tensor-split, or let auto-balance read live VRAM.' });
      const autoGpuBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⚖ Auto-balance GPUs' });
      autoGpuBtn.addEventListener('click', async () => {
        autoGpuBtn.disabled = true; autoGpuBtn.textContent = '⟳ Reading GPU telemetry…';
        try {
          const res = await window.Bridge.gpu.autoBalance();
          if (!res || !res.tensorSplit) {
            gpuInfo.textContent = (res && res.note) || 'No GPU VRAM telemetry is available.';
            toast(gpuInfo.textContent, 'warn');
            return;
          }
          if (inputs.tensorSplit) inputs.tensorSplit.value = res.tensorSplit;
          if (inputs.mainGpu) inputs.mainGpu.value = String(res.mainGpu ?? 0);
          if (inputs.splitMode) inputs.splitMode.value = 'layer';
          if (inputs.gpuDeviceIds) inputs.gpuDeviceIds.value = (res.deviceIndices || []).join(',');
          gpuInfo.textContent = `Split ${res.tensorSplit} across GPU(s) ${res.deviceIndices.join(', ')} by ${res.basis === 'free-vram' ? 'free VRAM' : 'total VRAM'}; main GPU ${res.mainGpu}. ${res.note || ''}`;
          toast('Multi-GPU fields filled from live VRAM', 'ok');
        } catch (e) {
          gpuInfo.textContent = e.message;
          toast(e.message, 'err');
        } finally {
          autoGpuBtn.disabled = false; autoGpuBtn.textContent = '⚖ Auto-balance GPUs';
        }
      });
      gpuRow.appendChild(autoGpuBtn);
      gpuRow.appendChild(gpuInfo);

      // Cluster / RPC worker selection for this launch.
      let assessNow = async () => {};
      rpcEnabledNodes = state.clusterNodes.filter(n => n.enabled !== false);
      rpcRow = BMUtil.el('div', { class: 'rpc-launch-row', style: 'display:flex;flex-direction:column;gap:6px;margin:6px 0' });
      if (!rpcEnabledNodes.length) {
        rpcRow.appendChild(BMUtil.el('span', { class: 'dim small', text: 'Cluster / RPC workers: none enabled. Add and enable nodes in the Cluster / RPC Workers panel to pool remote VRAM.' }));
      } else {
        rpcUseCb = BMUtil.el('input', { type: 'checkbox' });
        rpcUseCb.checked = true;
        const useLabel = BMUtil.el('label', { style: 'display:flex;align-items:center;gap:6px;font-size:12px' }, [
          rpcUseCb,
          BMUtil.el('span', { text: `Enable --rpc workers (${rpcEnabledNodes.length} enabled) — pool ${BMUtil.formatBytes(rpcEnabledNodes.reduce((a, n) => a + (Number(n.reportedVramMb) || 0) * 1024 * 1024, 0))} VRAM` })
        ]);
        const listBox = BMUtil.el('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;margin-left:4px' });
        for (const node of rpcEnabledNodes) {
          const cb = BMUtil.el('input', { type: 'checkbox' });
          cb.checked = true;
          rpcNodeChecks.set(node.id, cb);
          const endpoint = node.endpoint || `${node.host}:${node.port}`;
          cb.addEventListener('change', () => assessNow());
          listBox.appendChild(BMUtil.el('label', { style: 'display:flex;align-items:center;gap:4px;font-size:12px' }, [
            cb,
            BMUtil.el('span', { class: 'mono', text: `${node.label || endpoint} (${endpoint})` })
          ]));
        }
        rpcUseCb.addEventListener('change', () => {
          listBox.style.opacity = rpcUseCb.checked ? '1' : '0.45';
          for (const cb of rpcNodeChecks.values()) cb.disabled = !rpcUseCb.checked;
          assessNow();
        });
        rpcRow.appendChild(useLabel);
        rpcRow.appendChild(listBox);
      }
      // Speculative decoding draft model (-md): only smaller base GGUFs are offered.
      const draftSel = BMUtil.el('select', { id: 'draft-model-select', 'aria-label': 'Draft model' });
      const draftMaxInput = BMUtil.el('input', { type: 'number', min: 1, max: 256, step: 1, placeholder: 'engine default', value: '' });
      const draftNote = BMUtil.el('span', { class: 'dim small' });
      const refreshDrafts = () => {
        const base = models.find(m => m.path === modelSel.value);
        const baseSize = base ? Number(base.splitTotalBytes || base.sizeBytes) : NaN;
        const prev = draftSel.value;
        draftSel.innerHTML = '';
        draftSel.appendChild(BMUtil.el('option', { value: '', text: 'none (off)' }));
        for (const m of models) {
          if (base && m.path === base.path) continue;
          const size = Number(m.splitTotalBytes || m.sizeBytes);
          if (Number.isFinite(baseSize) && baseSize > 0 && (!Number.isFinite(size) || size >= baseSize)) continue;
          draftSel.appendChild(BMUtil.el('option', { value: m.path, text: `${m.name || m.fileName} · ${m.quant || '?'} · ${BMUtil.formatBytes(size)}` }));
        }
        if (prev && Array.from(draftSel.options).some(o => o.value === prev)) draftSel.value = prev;
        else draftSel.value = '';
      };
      const updateDraftState = () => {
        const toolOn = !!(inputs.toolCalling && inputs.toolCalling.checked);
        draftSel.disabled = toolOn;
        draftMaxInput.disabled = toolOn;
        draftNote.textContent = toolOn
          ? 'Speculative decoding is suppressed while tool calling / Agent Mode is enabled.'
          : 'Draft decoding only pairs smaller GGUFs and runs when tool calling is off.';
      };
      draftRow = BMUtil.el('div', { class: 'draft-lora-row', style: 'display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap;margin:8px 0' }, [
        BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Draft model (speculative decoding, -md)' }), draftSel]),
        BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Draft max (--draft-max)' }), draftMaxInput]),
        draftNote
      ]);
      if (inputs.toolCalling) inputs.toolCalling.addEventListener('change', updateDraftState);
      modelSel.addEventListener('change', refreshDrafts);

      // LoRA adapter attachments with per-adapter scale sliders (0.0 - 2.0).
      const loraList = BMUtil.el('div', { class: 'lora-list' });
      const loraRows = [];
      const addLoraRow = (initialPath, initialScale) => {
        if (!loras.length) return;
        const sel = BMUtil.el('select', { 'aria-label': 'LoRA adapter' });
        sel.appendChild(BMUtil.el('option', { value: '', text: 'choose LoRA adapter…' }));
        for (const l of loras) {
          sel.appendChild(BMUtil.el('option', { value: l.path, text: `${l.fileName || l.name} · ${BMUtil.formatBytes(l.sizeBytes)}` }));
        }
        if (initialPath) sel.value = initialPath;
        const range = BMUtil.el('input', { type: 'range', min: '0', max: '2', step: '0.05', value: String(initialScale == null ? 1 : initialScale), 'aria-label': 'LoRA scale' });
        const val = BMUtil.el('span', { class: 'mono small', text: Number(range.value).toFixed(2) });
        range.addEventListener('input', () => { val.textContent = Number(range.value).toFixed(2); });
        const row = BMUtil.el('div', { class: 'lora-row', style: 'display:flex;gap:8px;align-items:center;margin:6px 0;flex-wrap:wrap' }, [
          sel, range, val,
          BMUtil.el('button', {
            class: 'btn btn-ghost btn-sm', text: '✕', title: 'Remove LoRA adapter',
            onclick: () => {
              const i = loraRows.findIndex(r => r.row === row);
              if (i >= 0) loraRows.splice(i, 1);
              row.remove();
            }
          })
        ]);
        loraList.appendChild(row);
        loraRows.push({ row, sel, range });
      };
      const addLoraBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '＋ Add LoRA adapter', onclick: () => addLoraRow('', 1) });
      if (!loras.length) addLoraBtn.disabled = true;
      loraRow = BMUtil.el('div', { class: 'lora-section', style: 'margin:8px 0' }, [
        BMUtil.el('div', { class: 'small dim', text: 'LoRA adapters (hot-swapped at launch; scale 0.0–2.0)' }),
        loraList,
        BMUtil.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px' }, [
          addLoraBtn,
          loras.length ? null : BMUtil.el('span', { class: 'dim small', text: 'No LoRA adapters indexed. Scan a folder containing LoRA .gguf files.' })
        ])
      ]);
      if (loras.length) addLoraRow('', 1);

      // populate mmproj candidates when a model is picked
      const refreshMmproj = async () => {
        if (!mmprojSel) return;
        try {
          const cands = await window.Bridge.library.mmprojFor(modelSel.value);
          mmprojSel.innerHTML = '<option value="">none</option>';
          for (const c of (cands || [])) mmprojSel.appendChild(BMUtil.el('option', { value: c.path, text: c.fileName }));
        } catch (_) { /* preview */ }
      };
      modelSel.addEventListener('change', refreshMmproj);

      // network
      const netGrid = BMUtil.el('div', { class: 'launch-grid' });
      const portInput = BMUtil.el('input', { type: 'number', value: state.config.network.defaultPort || 8081 });
      const bindSel = BMUtil.el('select', {}, [
        BMUtil.el('option', { value: '127.0.0.1', text: '127.0.0.1 — this machine only (recommended)' }),
        BMUtil.el('option', { value: '0.0.0.0', text: '0.0.0.0 — expose to LAN (auto API key with tool calling)' })
      ]);
      const idleDefault = state.config.gateway && state.config.gateway.idleTtlSeconds !== undefined
        ? state.config.gateway.idleTtlSeconds : 600;
      const idleInput = BMUtil.el('input', { type: 'number', min: 0, step: 1, value: idleDefault });
      netGrid.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'API port' }), portInput]));
      netGrid.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Network binding' }), bindSel]));
      netGrid.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Idle unload after (s, 0 = never)' }), idleInput]));
      netGrid.appendChild(BMUtil.el('div', {
        class: 'dim small',
        text: 'Non-loopback hosts (0.0.0.0, LAN or Tailscale IPs) with tool calling enabled automatically receive a per-launch --api-key. --allow-unauthenticated-tools is never used.'
      }));

      // assessment box
      const assessBox = BMUtil.el('div', { class: 'assess-box assess-ok' });
      assessNow = async () => {
        const model = models.find(m => m.path === modelSel.value);
        if (!model) { assessBox.className = 'assess-box assess-ok'; assessBox.textContent = 'Select a model to see the pre-load memory assessment.'; return; }
        try {
          const selectedRpcNodes = rpcUseCb && rpcUseCb.checked
            ? rpcEnabledNodes.filter(n => { const cb = rpcNodeChecks.get(n.id); return !cb || cb.checked; })
            : [];
          const assessOpts = {
            kvCacheType: inputs.kvCacheType ? inputs.kvCacheType.value : 'f16',
            flashAttention: !!(inputs.flashAttention && inputs.flashAttention.checked),
            rpcVramBytes: selectedRpcNodes.reduce((a, n) => a + (Number(n.reportedVramMb) || 0) * 1024 * 1024, 0),
            kvUnified: !!(inputs.kvUnified && inputs.kvUnified.checked)
          };
          const { estimate, verdict } = await window.Bridge.library.assess(model.path, Number(inputs.contextLength.value) || 8192, Number(inputs.parallelSlots.value) || 1, assessOpts);
          assessBox.className = `assess-box assess-${verdict.level}`;
          assessBox.innerHTML = '';
          assessBox.appendChild(BMUtil.el('strong', { text: `${verdict.level === 'ok' ? '✓ Fits comfortably' : verdict.level === 'caution' ? '◔ Heavier load' : verdict.level === 'warning' ? '⚠ High memory pressure' : '⚠ Likely to fail'} — estimated ${BMUtil.formatBytes(verdict.need)} (free: ${BMUtil.formatBytes(verdict.free)})` }));
          if (verdict.rpcVramBytes > 0) {
            assessBox.appendChild(BMUtil.el('div', { class: 'small', text: `Cluster pool: +${BMUtil.formatBytes(verdict.rpcVramBytes)} RPC worker VRAM included (combined free ${BMUtil.formatBytes(verdict.combinedFreeBytes ?? verdict.free)}, total ${BMUtil.formatBytes(verdict.combinedTotalBytes || 0)}).` }));
          }
          if (estimate && estimate.kvSavingsPct != null) {
            assessBox.appendChild(BMUtil.el('div', { class: 'small', text: estimate.kvCacheType === 'f16' ? 'KV cache is f16 (baseline).' : `KV cache ${estimate.kvCacheType}: ${BMUtil.formatBytes(estimate.kvBytes)} (${estimate.kvSavingsPct}% smaller than f16 ${BMUtil.formatBytes(estimate.kvBytesF16)}).` }));
          }
          if (verdict.maxContextTokens != null) {
            assessBox.appendChild(BMUtil.el('div', { class: 'small', text: `Estimated max context at current memory: ${verdict.maxContextTokens.toLocaleString()} tokens (limited by ${verdict.maxContextLimitedBy || 'available memory'}).` }));
          }
          if (verdict.requestedContextExceedsCeiling) {
            assessBox.appendChild(BMUtil.el('div', { class: 'small model-err', text: `Requested context ${Number(inputs.contextLength.value).toLocaleString()} exceeds the estimated ceiling.` }));
          }
          if (verdict.kvUnified) {
            assessBox.appendChild(BMUtil.el('div', { class: 'small', text: 'KV allocation: unified pool shared across parallel slots (--kv-unified).' }));
          }
          if (verdict.notes.length) assessBox.appendChild(BMUtil.el('ul', {}, verdict.notes.map(n => BMUtil.el('li', { text: n }))));
        } catch (_) { /* preview */ }
      };
      inputs.contextLength.addEventListener('change', assessNow);
      inputs.parallelSlots.addEventListener('change', assessNow);
      if (inputs.kvUnified) inputs.kvUnified.addEventListener('change', assessNow);
      if (inputs.kvCacheType) inputs.kvCacheType.addEventListener('change', assessNow);
      if (inputs.flashAttention) inputs.flashAttention.addEventListener('change', assessNow);
      modelSel.addEventListener('change', assessNow);

      const agentPresetBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⚡ Agentic Coding Preset', onclick: () => {
        const preset = applyAgenticCodingPreset({ contextLength: inputs.contextLength ? inputs.contextLength.value : undefined });
        if (inputs.toolCalling) inputs.toolCalling.checked = preset.toolCalling;
        if (inputs.contextLength) inputs.contextLength.value = String(preset.contextLength);
        if (inputs.temperature) inputs.temperature.value = String(preset.temperature);
        if (inputs.cacheReuse) inputs.cacheReuse.value = '256';
        assessNow();
        toast('Agentic Coding preset applied: --jinja, context 16384+, temperature 0.15, --cache-reuse 256', 'ok');
      } });
      agentPresetRow = BMUtil.el('div', { class: 'agent-preset-row', style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0' }, [
        agentPresetBtn,
        BMUtil.el('span', { class: 'dim small', text: 'Sets --jinja, context 16384+ and temperature 0.15 for Agent Mode.' })
      ]);
      form.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Inference engine' }), engineSel]));
      form.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Model' }), modelSel]));
      form.appendChild(agentPresetRow);
      form.appendChild(paramsGrid);
      form.appendChild(gpuRow);
      form.appendChild(rpcRow);
      form.appendChild(draftRow);
      form.appendChild(loraRow);
      form.appendChild(netGrid);
      form.appendChild(attachTokenRow);
      form.appendChild(assessBox);
      const attachNote = BMUtil.el('p', { class: 'dim small', style: 'display:none', text: 'This engine runs its own server and manages model loading and runtime settings itself — Black Mirror only attaches to it, so the launch parameters do not apply and nothing in the engine is started, stopped, loaded or unloaded.' });
      form.appendChild(attachNote);
      portInput.addEventListener('change', () => {
        const eng = usable.find(e => e.id === engineSel.value);
        if (eng && eng.lifecycle === 'attach') fillModels();
      });
      attachTokenInput.addEventListener('change', () => {
        const eng = usable.find(e => e.id === engineSel.value);
        if (eng && eng.lifecycle === 'attach') fillModels();
      });
      await fillModels();

      const launch = BMUtil.el('button', { class: 'btn btn-primary', text: '▶ Launch server', onclick: async () => {
        const chosenEngine = usable.find(e => e.id === engineSel.value) || {};
        const chosenFamily = String(chosenEngine.family || '');
        const params = {};
        // Attach engines manage their own runtime settings; only the optional
        // engine API token is passed through.
        if (chosenEngine.lifecycle === 'attach') {
          const token = attachTokenInput.value.trim();
          if (token) params.apiKey = token;
        } else {
          for (const f of state.paramSchema) {
            const v = inputs[f.id];
            params[f.id] = f.type === 'bool' ? v.checked : (f.type === 'int' || f.type === 'float' ? Number(v.value) : v.value);
          }
        }
        if (chosenEngine.lifecycle !== 'attach' && rpcUseCb && rpcUseCb.checked) {
          const ids = rpcEnabledNodes
            .filter(n => { const cb = rpcNodeChecks.get(n.id); return cb && cb.checked; })
            .map(n => n.id);
          if (ids.length) params.rpcWorkerIds = ids;
        }
        if (chosenFamily === 'llama.cpp') {
          if (draftSel.value) {
            params.draftModelId = draftSel.value;
            if (draftMaxInput.value !== '') params.draftMax = Number(draftMaxInput.value);
          }
          const chosenLoras = loraRows
            .map(r => ({ path: r.sel.value, scale: Number(r.range.value) }))
            .filter(x => x.path);
          if (chosenLoras.length) params.loras = chosenLoras;
        }
        try {
          const model = modelSel.value === '__none__' ? null : modelSel.value;
          const s = await window.Bridge.servers.start({
            engineId: engineSel.value,
            modelPath: model,
            port: Number(portInput.value),
            bind: bindSel.value,
            params,
            idleTtlSeconds: Math.max(0, Number(idleInput.value) || 0),
            modelDisplayName: model ? model.split(/[\\/]/).pop().replace(/\.gguf$/, '') : 'engine-managed'
          });
          closeModal();
          const keyNote = s && s.params && s.params.apiKey ? ' — API key generated (copy it from the server card)' : '';
          toast(`Server running on port ${s.port}${keyNote}`, 'ok');
          reload();
        } catch (e) {
          toast(e.message, 'err');
        }
      } });
      form.appendChild(launch);
    })();

    wrap.appendChild(form);
  }

  return {
    init,
    reload,
    openLaunchForm: showLaunchForm,
    focusServer: id => {
      const s = state.servers.find(x => x.id === id);
      if (!s) return false;
      selectServer(s);
      const card = Array.from($('servers-grid').children).find(el => el.textContent.includes(s.displayName || s.model || s.id));
      if (card && card.scrollIntoView) card.scrollIntoView({ block: 'center' });
      return true;
    }
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ServersView, applyAgenticCodingPreset };
}
