'use strict';
/* Performance dashboard: live cards, sparkline charts, pre-load assessment. */
const PerformanceView = (() => {
  const $ = id => document.getElementById(id);
  const state = { samples: [], config: null, models: [] };
  const HISTORY = 120;

  async function init() {
    state.config = await window.Bridge.getConfig();
    state.models = await window.Bridge.library.list({ onlyValid: true });
    renderAssessForm();
    setupGpuWarnings();
    window.Bridge.on('monitor-sample', onSample);
    // pull one sample immediately (real bridge) or from the mock
    try { const s = await window.Bridge.monitorSample(); if (s) onSample(s); } catch (_) { /* preview: wait for pushed samples */ }
  }

  function setupGpuWarnings() {
    if ($('perf-gpu-warnings')) return;
    const grid = $('perf-cards');
    if (!grid) return;
    grid.parentNode.insertBefore(BMUtil.el('div', { id: 'perf-gpu-warnings', style: 'margin-bottom:10px' }), grid);
  }

  function renderGpuWarnings(s) {
    const box = $('perf-gpu-warnings');
    if (!box) return;
    const warnings = (s && s.gpu && s.gpu.warnings) || [];
    if (!warnings.length) { box.innerHTML = ''; return; }
    box.innerHTML = '';
    for (const w of warnings) {
      box.appendChild(BMUtil.el('div', { class: `assess-box assess-${w.severity === 'danger' ? 'danger' : 'warning'}`, style: 'margin-bottom:6px;font-size:12px' }, [
        BMUtil.el('strong', { text: w.type === 'thermal' ? '⚠ GPU thermal threshold: ' : '⚠ GPU VRAM threshold: ' }),
        BMUtil.el('span', { text: w.message || '' })
      ]));
    }
  }

  function onSample(s) {
    if (!s || !s.cpu || !s.memory) return;
    state.samples.push(s);
    if (state.samples.length > HISTORY) state.samples.shift();
    renderCards(s);
    renderGpuWarnings(s);
    drawChart('chart-cpu', state.samples.map(x => x.cpu.percent), 100);
    drawChart('chart-mem', state.samples.map(x => x.memory.usedPct), 100);
    renderProcesses(s);
    if (Array.isArray(s.servers) && s.servers.length) {
      $('perf-uptime').textContent = s.servers.map(x => `server up ${BMUtil.formatDuration(x.uptimeSec)}`).join(' · ');
    }
  }

  function renderCards(s) {
    const managed = Array.isArray(s.managedProcesses) ? s.managedProcesses : [];
    const cards = [
      { label: 'CPU', value: s.cpu.percent != null ? s.cpu.percent.toFixed(1) + '%' : '—', sub: `${s.cpu.cores} threads · ${s.cpu.model}` },
      { label: 'RAM used', value: s.memory.usedPct.toFixed(1) + '%', sub: `${BMUtil.formatBytes(s.memory.totalBytes - s.memory.freeBytes)} of ${BMUtil.formatBytes(s.memory.totalBytes)} · free ${BMUtil.formatBytes(s.memory.freeBytes)}` },
      { label: 'Committed', value: s.memory.committedTotalBytes ? `${Math.round(100 * (1 - s.memory.committedFreeBytes / s.memory.committedTotalBytes))}%` : 'n/a', sub: s.memory.committedTotalBytes ? `${BMUtil.formatBytes(s.memory.committedUsedBytes ?? 0)} used of ${BMUtil.formatBytes(s.memory.committedTotalBytes)} limit` : 'not available on this platform' },
      { label: 'Pagefile', value: s.memory.pagefileAllocatedBytes ? `${Math.round(100 * (s.memory.pagefileUsedBytes || 0) / s.memory.pagefileAllocatedBytes)}%` : 'n/a', sub: s.memory.pagefileAllocatedBytes ? `${BMUtil.formatBytes(s.memory.pagefileUsedBytes || 0)} of ${BMUtil.formatBytes(s.memory.pagefileAllocatedBytes)} in use` : 'not measurable here' },
      (() => {
        const g = s.gpu || {};
        const bits = [];
        if (g.name) bits.push(g.name);
        if (g.memoryTotalBytes != null) bits.push(`VRAM ${g.memoryUsedBytes != null ? BMUtil.formatBytes(g.memoryUsedBytes) : '?'} / ${BMUtil.formatBytes(g.memoryTotalBytes)}${g.memoryFreeBytes != null ? ` (free ${BMUtil.formatBytes(g.memoryFreeBytes)})` : ''}`);
        if (g.temperatureC != null) bits.push(`${g.temperatureC}°C`);
        return { label: 'GPU', value: g.available && g.utilizationPercent != null ? g.utilizationPercent + '%' : (g.temperatureC != null ? `${g.temperatureC}°C` : 'n/a'), sub: bits.length ? bits.join(' · ') : (g.note || '').slice(0, 120) };
      })(),
      { label: 'Model memory', value: managed.length ? BMUtil.formatBytes(managed.reduce((a, p) => a + (Number(p.memoryBytes) || 0), 0)) : '—', sub: managed.length ? `${managed.length} managed process${managed.length === 1 ? '' : 'es'}` : 'no managed inference process' },
      { label: 'System uptime', value: BMUtil.formatDuration(s.uptimeSec), sub: '' }
    ];
    const liveDevices = Array.isArray(s.gpu && s.gpu.devices) ? s.gpu.devices.filter(d => d && (d.vramTotalBytes != null || d.temperatureC != null)) : [];
    if (liveDevices.length > 1) {
      for (const [i, d] of liveDevices.entries()) {
        cards.push({
          label: `GPU ${d.index ?? i}`,
          value: d.temperatureC != null ? `${d.temperatureC}°C` : (d.utilizationPercent != null ? `${d.utilizationPercent}%` : 'n/a'),
          sub: `${d.name || 'GPU'} · VRAM ${d.vramUsedBytes != null ? BMUtil.formatBytes(d.vramUsedBytes) : '?'} / ${d.vramTotalBytes != null ? BMUtil.formatBytes(d.vramTotalBytes) : '?'}${d.vramFreeBytes != null ? ` · free ${BMUtil.formatBytes(d.vramFreeBytes)}` : ''}`
        });
      }
    }
    $('perf-cards').innerHTML = cards.map(c => `
      <div class="perf-card glass">
        <div class="perf-label">${BMUtil.esc(c.label)}</div>
        <div class="perf-value">${BMUtil.esc(c.value)}</div>
        <div class="perf-sub">${BMUtil.esc(c.sub)}</div>
      </div>`).join('');
  }

  function drawChart(canvasId, data, max) {
    const canvas = $(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    // grid
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let y = 0; y <= 4; y++) {
      ctx.beginPath(); ctx.moveTo(0, y * h / 4); ctx.lineTo(w, y * h / 4); ctx.stroke();
    }
    if (!data.length) return;
    const lastX = ((data.length - 1) / Math.max(1, HISTORY - 1)) * w;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(139,92,246,0.5)');
    grad.addColorStop(1, 'rgba(139,92,246,0.05)');
    ctx.beginPath();
    data.forEach((v, i) => {
      const x = (i / Math.max(1, HISTORY - 1)) * w;
      const y = h - Math.min(1, (v || 0) / max) * (h - 6) - 3;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#8b5cf6';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.lineTo(lastX, h); ctx.lineTo(0, h); ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  function renderProcesses(s) {
    const box = $('perf-processes');
    const managed = Array.isArray(s.managedProcesses) ? s.managedProcesses : [];
    if (!managed.length) { box.innerHTML = '<div class="dim small">No managed inference processes are running.</div>'; return; }
    box.innerHTML = managed.map(p => `
      <div class="proc-row mono"><span class="badge badge-on">managed</span><span>pid ${p.pid}</span><span>${BMUtil.formatBytes(p.memoryBytes)} RSS</span></div>
    `).join('');
  }

  function renderAssessForm() {
    const box = $('preload-assess');
    const modelSel = BMUtil.el('select', {}, state.models.map(m => BMUtil.el('option', { value: m.path, text: `${m.name} · ${m.quant} · ${BMUtil.formatBytes(m.sizeBytes)}` })));
    const ctxInput = BMUtil.el('input', { type: 'number', value: state.config.params.contextLength, step: 512 });
    const slotsInput = BMUtil.el('input', { type: 'number', value: state.config.params.parallelSlots, min: 1 });
    const kvTypes = ['f16', 'q8_0', 'q4_0'];
    const initialKv = state.config.params.kvCacheType || 'f16';
    const kvSel = BMUtil.el('select', {}, kvTypes.map(k => BMUtil.el('option', { value: k, text: k, selected: k === initialKv ? '' : null })));
    const faChk = BMUtil.el('input', { type: 'checkbox' });
    faChk.checked = !!state.config.params.flashAttention;
    const out = BMUtil.el('div', { class: 'assess-box assess-ok', style: 'margin-top:10px' });
    const run = async () => {
      try {
        const { estimate, verdict } = await window.Bridge.library.assess(modelSel.value, Number(ctxInput.value), Number(slotsInput.value), { kvCacheType: kvSel.value, flashAttention: faChk.checked });
        out.className = `assess-box assess-${verdict.level}`;
        out.innerHTML = '';
        out.appendChild(BMUtil.el('strong', { text: `${BMUtil.formatBytes(estimate.totalBytes)} estimated at load (KV ${BMUtil.formatBytes(estimate.kvBytes)} scales with context × ${slotsInput.value} slot(s)) — ${verdict.level === 'ok' ? 'comfortably fits' : 'see notes'}. This is advisory only; loading is never blocked.` }));
        if (estimate && estimate.kvSavingsPct != null) {
          out.appendChild(BMUtil.el('div', { class: 'small', text: estimate.kvCacheType === 'f16' ? 'KV cache is f16 (baseline).' : `KV cache ${estimate.kvCacheType}: ${estimate.kvSavingsPct}% smaller than f16 (${BMUtil.formatBytes(estimate.kvBytes)} vs ${BMUtil.formatBytes(estimate.kvBytesF16)}).` }));
        }
        if (verdict.maxContextTokens != null) {
          out.appendChild(BMUtil.el('div', { class: 'small', text: `Estimated max context at current memory: ${verdict.maxContextTokens.toLocaleString()} tokens (limited by ${verdict.maxContextLimitedBy || 'available memory'}).` }));
        }
        if (verdict.requestedContextExceedsCeiling) {
          out.appendChild(BMUtil.el('div', { class: 'small model-err', text: `Requested context ${Number(ctxInput.value).toLocaleString()} exceeds the estimated ceiling.` }));
        }
        if (verdict.notes.length) out.appendChild(BMUtil.el('ul', {}, verdict.notes.map(n => BMUtil.el('li', { text: n }))));
      } catch (e) {
        out.textContent = e.message;
      }
    };
    [modelSel, ctxInput, slotsInput, kvSel, faChk].forEach(el => el.addEventListener('change', run));
    box.appendChild(BMUtil.el('div', { class: 'launch-grid' }, [
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Model' }), modelSel]),
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Context length (-c)' }), ctxInput]),
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Parallel slots' }), slotsInput]),
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'KV cache quant' }), kvSel]),
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Flash attention (-fa)' }), faChk])
    ]));
    box.appendChild(out);
    run();
  }

  return { init };
})();
