'use strict';
/* Model Library view + Hugging Face GGUF Hub. */
const LibraryView = (() => {
  const $ = id => document.getElementById(id);
  const state = {
    models: [], categories: [], scanDirs: [], filter: {},
    hfResults: [], hfRepoFiles: {}, hfExpanded: new Set(), hfLoading: new Set(), hfErrors: {},
    hfDownloads: [], hfDestDir: null, hfSearching: false,
    hfFit: { availableBytes: null, source: null, label: 'memory', detail: '' },
    hfNotified: new Set()
  };
  const QUANT_ORDER = ['F32','F16','BF16','Q8_0','Q6_K','Q5_K_M','Q5_K_S','Q4_K_M','Q4_K_S','Q4_0','IQ4_XS','Q3_K_L','Q3_K_M','Q3_K_S','IQ3_M','IQ3_XS','Q2_K','IQ2_S','IQ2_XS','IQ1_S'];

  const scheduleLibraryRefresh = BMUtil.debounce(() => { refresh(false).catch(() => {}); }, 600);

  async function init() {
    $('btn-refresh-library').addEventListener('click', () => refresh(true).catch(e => toast(e.message, 'err')));
    $('lib-search').addEventListener('input', BMUtil.debounce(() => { state.filter.search = $('lib-search').value; render(); }, 200));
    ensureKindFilter();
    $('lib-arch').addEventListener('change', () => { state.filter.arch = $('lib-arch').value || undefined; render(); });
    $('lib-cat').addEventListener('change', () => { state.filter.category = $('lib-cat').value || undefined; render(); });
    $('lib-fav').addEventListener('change', () => { state.filter.favorites = $('lib-fav').checked; render(); });
    $('btn-add-scan-dir').addEventListener('click', addScanDir);
    $('btn-import-gguf').addEventListener('click', importGguf);

    const searchBtn = $('btn-hf-search');
    if (searchBtn) searchBtn.addEventListener('click', runHfSearch);
    const queryInput = $('hf-query');
    if (queryInput) queryInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runHfSearch(); } });
    const chooseBtn = $('btn-hf-choose-dest');
    if (chooseBtn) chooseBtn.addEventListener('click', async () => {
      try { const dir = await chooseHfDest(); if (dir) renderHfDestinations(); }
      catch (e) { toast(e.message, 'err'); }
    });
    const destSel = $('hf-dest');
    if (destSel) destSel.addEventListener('change', () => { state.hfDestDir = destSel.value || null; });

    if (typeof window.Bridge.on === 'function') {
      window.Bridge.on('library-download-progress', onDownloadProgress);
      window.Bridge.on('monitor-sample', sample => {
        updateFitFromSample(sample);
        if (state.hfExpanded.size) renderHfResults();
      });
    }

    await refresh(true);
    await loadHfDownloads();
    await updateFitContext();
  }

  function ensureKindFilter() {
    let sel = $('lib-kind');
    if (!sel) {
      sel = BMUtil.el('select', { id: 'lib-kind', 'aria-label': 'Filter by file type' }, [
        BMUtil.el('option', { value: '', text: 'All file types' }),
        BMUtil.el('option', { value: 'model', text: 'Base models' }),
        BMUtil.el('option', { value: 'lora', text: 'LoRA adapters' }),
        BMUtil.el('option', { value: 'mmproj', text: 'mmproj projectors' })
      ]);
      const search = $('lib-search');
      if (search && search.parentNode) search.parentNode.insertBefore(sel, search.nextSibling);
    }
    sel.addEventListener('change', () => { state.filter.kind = sel.value || undefined; render(); });
    return sel;
  }

  async function refresh(fromUser) {
    if (fromUser) toast('Refreshing library…');
    const res = await window.Bridge.library.refresh();
    state.models = res.models || [];
    state.categories = await window.Bridge.library.categories();
    try { state.scanDirs = await window.Bridge.library.listScanDirs() || []; } catch (_) { state.scanDirs = []; }
    fillFilters();
    render();
    renderScanDirs();
    renderHfDestinations();
    if (fromUser) toast(`Library: ${res.total} models indexed${res.invalid ? `, ${res.invalid} with errors` : ''}`, 'ok');
  }

  function fillFilters() {
    const archs = [...new Set(state.models.map(m => m.architecture).filter(Boolean))].sort();
    $('lib-arch').innerHTML = '<option value="">All architectures</option>' + archs.map(a => `<option value="${BMUtil.esc(a)}">${BMUtil.esc(a)}</option>`).join('');
    $('lib-cat').innerHTML = '<option value="">All categories</option>' + state.categories.map(c => `<option value="${BMUtil.esc(c.name)}">${BMUtil.esc(c.name)} (${c.count})</option>`).join('');
  }

  function render() {
    const grid = $('library-grid');
    let models = state.models;
    const f = state.filter;
    if (f.search) { const s = f.search.toLowerCase(); models = models.filter(m => (m.name || '').toLowerCase().includes(s) || (m.fileName || '').toLowerCase().includes(s) || (m.architecture || '').toLowerCase().includes(s)); }
    if (f.kind) models = models.filter(m => m.kind === f.kind);
    if (f.arch) models = models.filter(m => m.architecture === f.arch);
    if (f.category) models = models.filter(m => (m.categories || []).includes(f.category));
    if (f.favorites) models = models.filter(m => m.favorite);

    $('lib-summary').textContent = `${models.length} of ${state.models.length} models`;
    grid.innerHTML = '';
    const sorted = [...models].sort((a, b) => {
      if (!!a.favorite !== !!b.favorite) return a.favorite ? -1 : 1;
      const qa = QUANT_ORDER.indexOf(a.quant), qb = QUANT_ORDER.indexOf(b.quant);
      if (qa !== qb && qa >= 0 && qb >= 0) return qb - qa;
      return (a.fileName || '').localeCompare(b.fileName || '');
    });
    for (const m of sorted) grid.appendChild(card(m));
    if (!sorted.length) grid.appendChild(BMUtil.el('div', { class: 'dim', text: 'No models found. Add a scan directory (Models are indexed in place — files are never copied or modified).' }));
  }

  function card(m) {
    const c = BMUtil.el('div', { class: 'model-card glass' + (m.invalid ? ' invalid' : '') + (m.favorite ? ' selected' : ''), onclick: () => showDetail(m).catch(e => toast(e.message, 'err')) });
    const head = BMUtil.el('div', { class: 'model-name' }, [
      BMUtil.el('button', { class: 'fav', text: m.favorite ? '★' : '☆', title: 'Toggle favorite', onclick: async (e) => {
        e.stopPropagation();
        try { await window.Bridge.library.toggleFavorite(m.path); await refresh(false); }
        catch (err) { toast(err.message, 'err'); }
      } }),
      BMUtil.el('span', { text: m.name || m.fileName })
    ]);
    c.appendChild(head);
    if (m.invalid) {
      c.appendChild(BMUtil.el('div', { class: 'model-err', text: '⚠ ' + m.error }));
    } else {
      const meta = BMUtil.el('div', { class: 'model-meta' }, [
        BMUtil.el('span', { class: 'badge', text: m.architecture || '?' }),
        BMUtil.el('span', { class: 'badge badge-warn', text: m.quant || '?' }),
        BMUtil.el('span', { class: 'badge', text: BMUtil.formatBytes(m.sizeBytes) })
      ]);
      if (m.isMoE) meta.appendChild(BMUtil.el('span', { class: 'badge badge-on', text: `MoE ${m.expertCount}e` }));
      if (m.split) meta.appendChild(BMUtil.el('span', { class: 'badge', text: `split ${m.split.index}/${m.split.total}${m.splitComplete === false ? ' (incomplete)' : ''}` }));
      if (m.kind === 'mmproj') meta.appendChild(BMUtil.el('span', { class: 'badge badge-remote', text: 'mmproj projector' }));
      if (m.kind === 'lora') meta.appendChild(BMUtil.el('span', { class: 'badge badge-warn', text: m.adapterType ? `LoRA adapter (${m.adapterType})` : 'LoRA adapter' }));
      if (m.mmprojPath) meta.appendChild(BMUtil.el('span', { class: 'badge badge-remote', text: `mmproj: ${m.mmprojFileName || 'paired'}` }));
      if (m.supportsTools) meta.appendChild(BMUtil.el('span', { class: 'badge', text: 'tools' }));
      if (m.supportsThinking) meta.appendChild(BMUtil.el('span', { class: 'badge', text: 'thinking' }));
      if (m.origin && m.origin.repoId) meta.appendChild(BMUtil.el('span', { class: 'badge badge-remote', text: 'HF' }));
      c.appendChild(meta);
      const param = m.parameterSize || m.parameters || '';
      c.appendChild(BMUtil.el('div', { class: 'small dim', text: `ctx ${Number(m.ctxTrain || 0).toLocaleString()} · ${m.nLayers} layers · ${param} ${(m.categories || []).join(', ')}`.trim() }));
    }
    c.appendChild(BMUtil.el('div', { class: 'small dim mono', text: m.fileName, style: 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }));
    return c;
  }

  function fmtToken(v) {
    if (v === undefined || v === null) return '—';
    return Array.isArray(v) ? `[${v.join(', ')}]` : String(v);
  }

  async function showDetail(m) {
    const wrap = modal(`Model details — ${m.name || m.fileName}`);
    if (m.invalid) {
      wrap.appendChild(BMUtil.el('p', { class: 'model-err', text: m.error || 'Could not parse this file.' }));
      wrap.appendChild(BMUtil.el('p', { class: 'dim small', text: 'Black Mirror never modifies or deletes model files. If the file is truncated (a download that did not finish), re-download it with your usual tools.' }));
      return;
    }
    const reasoning = (m.reasoningTags || []).map(t => `${t.open} … ${t.close}`).join(', ');
    const rows = [
      ['File', m.path], ['File type', m.kind === 'lora' ? `LoRA adapter${m.adapterType ? ' (' + m.adapterType + ')' : ''}${m.loraRank != null ? ` · rank ${m.loraRank}` : ''}` : (m.kind === 'mmproj' ? 'mmproj projector' : 'base model')], ['Architecture', m.architecture], ['Quantization', m.quant],
      ['Size', m.splitTotalBytes ? `${BMUtil.formatBytes(m.splitTotalBytes)} across ${m.split.total} shards (${BMUtil.formatBytes(m.sizeBytes)} this shard)` : `${BMUtil.formatBytes(m.sizeBytes)} (${m.sizeMB} MB)`],
      ['Split shards', m.split ? `${m.split.total} · loading shard ${m.split.index}${m.splitComplete === false ? ` · MISSING: ${m.splitMissingShards.join(', ')}` : ''}` : 'single file'],
      ['Layers', m.nLayers], ['Trainable context', Number(m.ctxTrain || 0).toLocaleString()],
      ['MoE', m.isMoE ? `${m.expertCount} experts (${m.expertUsed} used/token)` : 'no'],
      ['Tokenizer', m.hasTokenizer ? (m.tokenizerModel || 'yes') : 'not embedded'],
      ['GGUF version', m.ggufVersion], ['License', m.license || '—'],
      ['Categories', (m.categories || []).join(', ') || '—'],
      ['Chat template', m.chatTemplate ? `embedded (${m.chatTemplateLength || m.chatTemplate.length} characters)` : 'not embedded'],
      ['BOS / EOS tokens', `${fmtToken(m.bosTokenId)} / ${fmtToken(m.eosTokenId)}`],
      ['Tool calling', m.supportsTools ? `supported (${m.toolCallStyle || 'template'}${(m.toolCallMarkers || []).length ? ': ' + m.toolCallMarkers.join(' ') : ''})` : 'not detected in metadata'],
      ['Thinking / reasoning', reasoning || (m.supportsThinking ? 'supported (no known tag pair found)' : 'not detected')],
      ['Vision / multimodal', m.kind === 'mmproj' ? 'this IS a projector file (load with its parent model)' : (m.mmprojPath ? `projector paired: ${m.mmprojFileName}${m.mmprojAuto ? ' (auto)' : ' (linked)'}` : (m.hasVision ? 'vision metadata present; no projector paired yet' : 'not detected'))],
      ['Hugging Face origin', m.origin && m.origin.repoId ? `${m.origin.repoId} · ${m.origin.path || ''}${m.origin.sha256 ? (m.origin.verified ? ' · SHA256 verified' : ' · SHA256 recorded') : ''}` : 'local file']
    ];
    for (const [k, v] of rows) {
      wrap.appendChild(BMUtil.el('div', { class: 'hw-row' }, [
        BMUtil.el('span', { class: 'k', text: k }),
        BMUtil.el('span', { class: 'mono', text: String(v) })
      ]));
    }
    if (m.chatTemplate) {
      const preview = m.chatTemplate.length > 8000 ? m.chatTemplate.slice(0, 8000) + '\n…' : m.chatTemplate;
      wrap.appendChild(BMUtil.el('details', { style: 'margin-top:12px' }, [
        BMUtil.el('summary', { class: 'small dim', text: 'View embedded chat template' }),
        BMUtil.el('pre', { class: 'small mono', style: 'white-space:pre-wrap;max-height:220px;overflow:auto;background:rgba(0,0,0,0.25);padding:8px;border-radius:8px', text: preview })
      ]));
    }

    if (m.kind === 'lora') {
      wrap.appendChild(BMUtil.el('p', { class: 'dim small', style: 'margin-top:12px', text: 'LoRA adapter: attach this file to a base model in the server launch form. It is not loaded as a standalone model.' }));
      return;
    }

    // memory estimate at default context
    try {
      const { estimate, verdict } = await window.Bridge.library.assess(m.path, 8192, 1);
      const box = BMUtil.el('div', { class: `assess-box assess-${verdict.level}`, style: 'margin-top:12px' }, [
        BMUtil.el('strong', { text: `Estimated load: ${BMUtil.formatBytes(estimate.totalBytes)} (weights ${BMUtil.formatBytes(estimate.weightsBytes)} + KV ${BMUtil.formatBytes(estimate.kvBytes)} + overhead)` }),
        BMUtil.el('ul', {}, verdict.notes.map(n => BMUtil.el('li', { text: n })))
      ]);
      wrap.appendChild(box);
    } catch (_) { /* preview mode without assess */ }

    // projector pairing
    if (m.kind !== 'mmproj') {
      try {
        const candidates = await window.Bridge.library.mmprojFor(m.path) || [];
        if (candidates.length || m.mmprojPath) {
          const sec = BMUtil.el('div', { style: 'margin-top:14px' });
          sec.appendChild(BMUtil.el('h4', { text: 'Multimodal projector (--mmproj)' }));
          sec.appendChild(BMUtil.el('p', { class: 'small dim', text: m.mmprojPath ? `Currently linked: ${m.mmprojFileName}${m.mmprojAuto ? ' (auto-paired)' : ' (manual link)'}. It is passed automatically on launch.` : 'No projector is linked. Choose one to pass it automatically on launch.' }));
          const sel = BMUtil.el('select');
          sel.appendChild(BMUtil.el('option', { value: '', text: 'Auto — best match' }));
          const seen = new Set();
          for (const c of candidates) {
            seen.add(c.path);
            sel.appendChild(BMUtil.el('option', { value: c.path, text: c.fileName }));
          }
          if (m.mmprojPath && !seen.has(m.mmprojPath)) {
            sel.appendChild(BMUtil.el('option', { value: m.mmprojPath, text: m.mmprojFileName || m.mmprojPath }));
          }
          sel.value = m.mmprojAuto ? '' : (m.mmprojPath || '');
          const saveBtn = BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save projector link', onclick: async () => {
            try {
              const linked = await window.Bridge.library.linkMmproj(m.path, sel.value || null);
              toast(linked ? `Projector linked: ${linked.split(/[\\/]/).pop()}` : 'Automatic pairing restored', 'ok');
              await refresh(false);
            } catch (e) { toast(e.message, 'err'); }
          } });
          sec.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;align-items:center;margin-top:8px' }, [sel, saveBtn]));
          wrap.appendChild(sec);
        }
      } catch (_) { /* preview */ }
    }

    // per-model profile editor
    const prof = await window.Bridge.library.getProfile(m.path);
    const profBox = BMUtil.el('div', { style: 'margin-top:14px' }, [BMUtil.el('h4', { text: 'Model profile (context override & saved settings)' })]);
    const fields = [
      ['contextLength', 'Context length', prof ? prof.contextLength : 8192],
      ['threads', 'CPU threads', prof ? prof.threads : null],
      ['gpuLayers', 'GPU layers (-ngl)', prof ? prof.gpuLayers : null]
    ];
    const grid = BMUtil.el('div', { class: 'launch-grid' });
    const inputs = {};
    for (const [key, label, val] of fields) {
      inputs[key] = BMUtil.el('input', { type: 'number', value: val ?? '' });
      grid.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: label }), inputs[key]]));
    }
    profBox.appendChild(grid);
    const btnRow = BMUtil.el('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [
      BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save profile', onclick: async () => {
        try {
          const patch = { ...(prof || {}) };
          for (const [k] of fields) if (inputs[k].value !== '') patch[k] = Number(inputs[k].value);
          delete patch.savedAt;
          await window.Bridge.library.saveProfile(m.path, patch);
          toast('Profile saved for this model', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      } }),
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Delete profile', onclick: async () => {
        try { await window.Bridge.library.deleteProfile(m.path); toast('Profile removed'); }
        catch (e) { toast(e.message, 'err'); }
      } })
    ]);
    profBox.appendChild(btnRow);
    wrap.appendChild(profBox);
  }

  /* ---------- Hugging Face Hub ---------- */

  function updateFitFromSample(sample) {
    if (!sample) return;
    const gpu = sample.gpu;
    if (gpu && gpu.memoryTotalBytes && gpu.memoryUsedBytes != null) {
      const free = Math.max(0, gpu.memoryTotalBytes - gpu.memoryUsedBytes);
      state.hfFit = { availableBytes: free, source: 'vram', label: 'VRAM', detail: `${BMUtil.formatBytes(free)} free VRAM${gpu.name ? ' on ' + gpu.name : ''}` };
    } else if (sample.memory && sample.memory.freeBytes) {
      state.hfFit = { availableBytes: sample.memory.freeBytes, source: 'ram', label: 'RAM', detail: `${BMUtil.formatBytes(sample.memory.freeBytes)} free RAM (no live GPU memory telemetry)` };
    }
    renderHfFitContext();
  }

  async function updateFitContext() {
    try {
      const sample = await window.Bridge.monitorSample();
      updateFitFromSample(sample);
    } catch (_) { /* monitor sample may be unavailable */ }
  }

  function renderHfFitContext() {
    const el = $('hf-fit-context');
    if (!el) return;
    el.textContent = state.hfFit.availableBytes
      ? `Fit check: ${state.hfFit.detail}`
      : 'Fit check: memory telemetry unavailable';
  }

  function fitForFile(file) {
    const estBytes = (file.fit && file.fit.estimatedBytes != null) ? file.fit.estimatedBytes
      : (file.estimate && file.estimate.totalBytes != null ? file.estimate.totalBytes : null);
    if (!estBytes || !state.hfFit.availableBytes) {
      return { cls: 'badge', text: 'fit unknown', title: 'Memory telemetry or estimate is unavailable' };
    }
    const ratio = estBytes / state.hfFit.availableBytes;
    let level = 'ok', label = 'Fits';
    if (ratio > 1) { level = 'danger'; label = 'Too large'; }
    else if (ratio > 0.9) { level = 'warning'; label = 'Very tight'; }
    else if (ratio > 0.75) { level = 'caution'; label = 'Tight fit'; }
    const cls = level === 'ok' ? 'badge badge-on' : (level === 'caution' || level === 'warning') ? 'badge badge-warn' : 'badge badge-err';
    const kind = state.hfFit.label || 'memory';
    return {
      cls,
      text: `${label} · ${Math.round(ratio * 100)}% of ${BMUtil.formatBytes(state.hfFit.availableBytes)} ${kind}`,
      title: `Estimated ${BMUtil.formatBytes(estBytes)} vs ${BMUtil.formatBytes(state.hfFit.availableBytes)} free ${kind} (pre-download estimate)`
    };
  }

  function renderHfDestinations() {
    const sel = $('hf-dest');
    if (!sel) return;
    const dirs = [...(state.scanDirs || [])];
    if (state.hfDestDir && !dirs.includes(state.hfDestDir)) dirs.unshift(state.hfDestDir);
    if (!state.hfDestDir && dirs.length) state.hfDestDir = dirs[0];
    sel.innerHTML = '';
    if (!dirs.length) sel.appendChild(BMUtil.el('option', { value: '', text: 'Choose a folder…' }));
    for (const d of dirs) sel.appendChild(BMUtil.el('option', { value: d, text: d }));
    sel.value = state.hfDestDir || '';
  }

  async function chooseHfDest() {
    let dir = null;
    if (typeof window.Bridge.pickDirectory === 'function') {
      dir = await window.Bridge.pickDirectory();
      if (!dir) return null;
    } else {
      const linux = window.Bridge.platform === 'linux';
      dir = await uiPrompt('Download folder', {
        placeholder: linux ? '/home/you/models' : 'C:\\models',
        hint: 'Downloaded GGUF files are written into this folder as new files. The folder is added as a scan directory so the model appears in the Library.'
      });
      if (!dir) return null;
    }
    try {
      const dirs = await window.Bridge.library.listScanDirs() || [];
      if (!dirs.includes(dir)) await window.Bridge.library.addScanDir(dir);
      state.scanDirs = await window.Bridge.library.listScanDirs() || [dir];
    } catch (_) { if (!state.scanDirs.includes(dir)) state.scanDirs.push(dir); }
    state.hfDestDir = dir;
    renderScanDirs();
    renderHfDestinations();
    return dir;
  }

  async function ensureHfDestDir() {
    const sel = $('hf-dest');
    if (sel && sel.value) state.hfDestDir = sel.value;
    if (state.hfDestDir) return state.hfDestDir;
    const dir = await chooseHfDest();
    if (!dir) { toast('Choose a download folder first', 'warn'); return null; }
    return dir;
  }

  async function runHfSearch() {
    if (!window.Bridge.library.hfSearch) { toast('Hugging Face search is not available in this build', 'warn'); return; }
    const btn = $('btn-hf-search');
    const opts = {
      query: ($('hf-query') && $('hf-query').value || '').trim(),
      parameterSize: ($('hf-param') && $('hf-param').value) || '',
      quant: ($('hf-quant') && $('hf-quant').value) || '',
      limit: 20
    };
    state.hfSearching = true;
    state.hfResults = [];
    state.hfRepoFiles = {};
    state.hfExpanded.clear();
    state.hfErrors = {};
    if (btn) { btn.disabled = true; btn.textContent = '⟳ Searching…'; }
    renderHfResults();
    try {
      const results = await window.Bridge.library.hfSearch(opts);
      state.hfResults = Array.isArray(results) ? results : [];
      toast(`Hugging Face: ${state.hfResults.length} GGUF repositories`, 'ok');
    } catch (e) {
      toast(`Hugging Face search failed: ${e.message}`, 'err');
      state.hfResults = [];
      state.hfErrors.__search = e.message;
    } finally {
      state.hfSearching = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Search HF'; }
      renderHfResults();
    }
  }

  async function loadRepoFiles(repoId) {
    if (state.hfRepoFiles[repoId] || state.hfLoading.has(repoId)) return;
    if (!window.Bridge.library.hfRepoFiles) { state.hfErrors[repoId] = 'Repository file listing is not available'; renderHfResults(); return; }
    state.hfLoading.add(repoId);
    state.hfErrors[repoId] = null;
    renderHfResults();
    try {
      await updateFitContext();
      const files = await window.Bridge.library.hfRepoFiles(repoId, {
        availableBytes: state.hfFit.availableBytes || undefined,
        contextLength: 8192,
        kvCacheType: 'f16',
        source: state.hfFit.source || undefined
      });
      state.hfRepoFiles[repoId] = Array.isArray(files) ? files : [];
    } catch (e) {
      state.hfErrors[repoId] = e.message;
    } finally {
      state.hfLoading.delete(repoId);
      renderHfResults();
    }
  }

  async function toggleRepo(repoId) {
    if (state.hfExpanded.has(repoId)) {
      state.hfExpanded.delete(repoId);
      renderHfResults();
      return;
    }
    state.hfExpanded.add(repoId);
    renderHfResults();
    await loadRepoFiles(repoId);
  }

  function renderHfResults() {
    const box = $('hf-results');
    if (!box) return;
    box.innerHTML = '';
    if (state.hfSearching) {
      box.appendChild(BMUtil.el('div', { class: 'dim small', text: 'Searching Hugging Face Hub…' }));
      return;
    }
    if (!state.hfResults.length) {
      const msg = state.hfErrors.__search ? `Search failed: ${state.hfErrors.__search}` : 'No GGUF repositories found. Try a broader query or clear the filters.';
      box.appendChild(BMUtil.el('div', { class: state.hfErrors.__search ? 'model-err' : 'dim small', text: msg }));
      return;
    }
    for (const repo of state.hfResults) {
      const expanded = state.hfExpanded.has(repo.repoId);
      const card = BMUtil.el('div', { class: 'hf-repo' });
      const badges = [];
      if (repo.downloads != null) badges.push(BMUtil.el('span', { class: 'badge', text: `↓ ${Number(repo.downloads).toLocaleString()}` }));
      if (repo.likes != null) badges.push(BMUtil.el('span', { class: 'badge', text: `♥ ${Number(repo.likes).toLocaleString()}` }));
      for (const p of (repo.parameterSizes || []).slice(0, 3)) badges.push(BMUtil.el('span', { class: 'badge badge-remote', text: p }));
      for (const q of (repo.quants || []).slice(0, 4)) badges.push(BMUtil.el('span', { class: 'badge badge-warn', text: q }));
      if (repo.mmprojCount) badges.push(BMUtil.el('span', { class: 'badge', text: `mmproj ×${repo.mmprojCount}` }));
      const openBtn = BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm',
        text: expanded ? 'Hide GGUF files' : 'Show GGUF files',
        onclick: () => toggleRepo(repo.repoId)
      });
      const head = BMUtil.el('div', { class: 'hf-repo-head' }, [
        BMUtil.el('span', { class: 'hf-repo-id', text: repo.repoId }),
        ...badges,
        BMUtil.el('span', { style: 'flex:1' }),
        openBtn
      ]);
      card.appendChild(head);
      if (expanded) {
        const filesBox = BMUtil.el('div', { class: 'hf-files' });
        if (state.hfLoading.has(repo.repoId)) {
          filesBox.appendChild(BMUtil.el('div', { class: 'dim small', text: 'Loading GGUF file list and LFS checksums…' }));
        } else if (state.hfErrors[repo.repoId]) {
          filesBox.appendChild(BMUtil.el('div', { class: 'model-err', text: `Could not list files: ${state.hfErrors[repo.repoId]}` }));
          filesBox.appendChild(BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Retry', onclick: () => { state.hfRepoFiles[repo.repoId] = null; loadRepoFiles(repo.repoId); } }));
        } else {
          const files = state.hfRepoFiles[repo.repoId] || [];
          if (!files.length) filesBox.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No GGUF files found in this repository.' }));
          for (const f of files) filesBox.appendChild(hfFileRow(repo, f));
        }
        card.appendChild(filesBox);
      }
      box.appendChild(card);
    }
  }

  function hfFileRow(repo, f) {
    const row = BMUtil.el('div', { class: 'hf-file-row' });
    const fit = fitForFile(f);
    const bits = [
      BMUtil.el('span', { class: 'badge badge-warn', text: f.quant || '?' }),
      BMUtil.el('span', { class: 'hf-file-name mono', text: f.path || f.fileName, title: f.path || f.fileName }),
      f.parameterSize ? BMUtil.el('span', { class: 'badge', text: f.parameterSize }) : null,
      f.sizeBytes != null ? BMUtil.el('span', { class: 'badge', text: BMUtil.formatBytes(f.sizeBytes) }) : null,
      f.isMmproj ? BMUtil.el('span', { class: 'badge badge-remote', text: 'mmproj projector' }) : null,
      (!f.isMmproj && f.pairedMmprojPath) ? BMUtil.el('span', { class: 'badge badge-remote', text: `pairs with ${f.pairedMmprojFileName || 'mmproj'}` }) : null,
      BMUtil.el('span', { class: fit.cls, text: fit.text, title: fit.title }),
      f.sha256 ? BMUtil.el('span', { class: 'badge', text: 'SHA256', title: `LFS SHA256: ${f.sha256}` }) : null
    ];
    for (const b of bits) if (b) row.appendChild(b);
    const dl = BMUtil.el('button', {
      class: 'btn btn-primary btn-sm',
      text: f.isMmproj ? 'Download projector' : (f.pairedMmprojPath ? 'Download + mmproj' : 'Download'),
      onclick: () => { startHfDownload(repo, f); }
    });
    row.appendChild(dl);
    return row;
  }

  async function startHfDownload(repo, file) {
    if (!window.Bridge.library.hfDownloadStart) { toast('Downloads are not available in this build', 'warn'); return; }
    const destDir = await ensureHfDestDir();
    if (!destDir) return;
    const task = {
      repoId: repo.repoId,
      path: file.path,
      fileName: file.fileName,
      url: file.downloadUrl || undefined,
      sizeBytes: file.sizeBytes || undefined,
      expectedSha256: file.sha256 || file.expectedSha256 || undefined,
      destinationDir: destDir
    };
    try {
      const rec = await window.Bridge.library.hfDownloadStart(task);
      upsertDownload(rec);
      toast(`Download started: ${file.fileName}`, 'ok');
      if (!file.isMmproj && file.pairedMmprojPath) {
        const paired = (state.hfRepoFiles[repo.repoId] || []).find(x => x.path === file.pairedMmprojPath || x.fileName === file.pairedMmprojFileName);
        if (paired) {
          try {
            const pRec = await window.Bridge.library.hfDownloadStart({
              repoId: repo.repoId,
              path: paired.path,
              fileName: paired.fileName,
              url: paired.downloadUrl || undefined,
              sizeBytes: paired.sizeBytes || undefined,
              expectedSha256: paired.sha256 || paired.expectedSha256 || undefined,
              destinationDir: destDir
            });
            upsertDownload(pRec);
          } catch (e) { toast(`Projector download failed to start: ${e.message}`, 'warn'); }
        }
      }
    } catch (e) {
      toast(`Download failed: ${e.message}`, 'err');
    }
  }

  function onDownloadProgress(rec) {
    if (!rec) return;
    upsertDownload(rec);
  }

  function upsertDownload(rec) {
    if (!rec || !rec.id) return;
    const i = state.hfDownloads.findIndex(d => d.id === rec.id);
    if (i >= 0) state.hfDownloads[i] = { ...state.hfDownloads[i], ...rec };
    else state.hfDownloads.unshift(rec);
    renderHfDownloads();
    if (rec.status === 'completed' && !state.hfNotified.has('done:' + rec.id)) {
      state.hfNotified.add('done:' + rec.id);
      toast(`Downloaded ${rec.fileName || 'model'}${rec.verified ? ' (SHA256 verified)' : ''}`, 'ok');
      scheduleLibraryRefresh();
    } else if (rec.status === 'error' && !state.hfNotified.has('err:' + rec.id)) {
      state.hfNotified.add('err:' + rec.id);
      toast(`Download failed: ${rec.error || rec.fileName || rec.id}`, 'err');
    }
  }

  async function loadHfDownloads() {
    try {
      if (window.Bridge.library.hfDownloads) {
        state.hfDownloads = await window.Bridge.library.hfDownloads() || [];
        renderHfDownloads();
      }
    } catch (_) { /* optional */ }
  }

  function renderHfDownloads() {
    const box = $('hf-downloads');
    if (!box) return;
    box.innerHTML = '';
    const list = state.hfDownloads || [];
    if (!list.length) return;
    box.appendChild(BMUtil.el('div', { class: 'small dim', text: 'Downloads' }));
    for (const d of list) {
      const row = BMUtil.el('div', { class: 'hf-download-row' });
      const statusCls = d.status === 'completed' ? 'badge badge-on'
        : d.status === 'error' ? 'badge badge-err'
        : d.status === 'paused' ? 'badge badge-warn'
        : d.status === 'canceled' ? 'badge' : 'badge badge-warn';
      const head = BMUtil.el('div', { class: 'hf-download-head' }, [
        BMUtil.el('span', { class: 'mono small', text: d.fileName || d.path || d.id }),
        BMUtil.el('span', { class: statusCls, text: d.status }),
        d.verified ? BMUtil.el('span', { class: 'badge badge-on', text: 'SHA256 verified' }) : null,
        d.percent != null ? BMUtil.el('span', { class: 'small dim', text: `${d.percent}%` }) : null,
        BMUtil.el('span', { style: 'flex:1' }),
        BMUtil.el('span', { class: 'small dim', text: `${BMUtil.formatBytes(d.downloadedBytes || 0)}${d.totalBytes ? ' / ' + BMUtil.formatBytes(d.totalBytes) : ''}` })
      ]);
      row.appendChild(head);
      if (['downloading', 'paused', 'verifying', 'queued', 'canceled'].includes(d.status) || d.status === 'error') {
        const pct = d.percent != null ? d.percent : (d.totalBytes ? Math.round((d.downloadedBytes || 0) / d.totalBytes * 100) : 0);
        row.appendChild(BMUtil.el('div', { class: 'hf-progress' }, [
          BMUtil.el('div', { style: `width:${Math.max(0, Math.min(100, pct))}%` })
        ]));
      }
      if (d.error) row.appendChild(BMUtil.el('div', { class: 'model-err small', text: d.error }));
      if (d.destPath) row.appendChild(BMUtil.el('div', { class: 'small dim mono', text: d.destPath }));
      const actions = BMUtil.el('div', { class: 'hf-download-actions' });
      const doAction = async (fn, okMsg) => {
        try { const updated = await fn(d.id); if (updated) upsertDownload(updated); if (okMsg) toast(okMsg, 'ok'); }
        catch (e) { toast(e.message, 'err'); }
      };
      if (['downloading', 'verifying', 'queued'].includes(d.status)) {
        actions.appendChild(BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Pause', onclick: () => doAction(id => window.Bridge.library.hfDownloadPause(id), 'Download paused') }));
        actions.appendChild(BMUtil.el('button', { class: 'btn btn-danger btn-sm', text: 'Cancel', onclick: () => doAction(id => window.Bridge.library.hfDownloadCancel(id), 'Download canceled') }));
      } else if (['paused', 'error', 'canceled'].includes(d.status)) {
        actions.appendChild(BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: d.status === 'paused' ? 'Resume' : 'Retry', onclick: () => doAction(id => window.Bridge.library.hfDownloadResume(id), d.status === 'paused' ? 'Download resumed' : 'Download restarted') }));
        if (d.status !== 'canceled') actions.appendChild(BMUtil.el('button', { class: 'btn btn-danger btn-sm', text: 'Cancel', onclick: () => doAction(id => window.Bridge.library.hfDownloadCancel(id), 'Download canceled') }));
      }
      if (actions.children.length) row.appendChild(actions);
      box.appendChild(row);
    }
  }

  async function addScanDir() {
    let dir = null;
    if (typeof window.Bridge.pickDirectory === 'function') {
      dir = await window.Bridge.pickDirectory();
      if (!dir) return;
    } else {
      const linux = window.Bridge.platform === 'linux';
      dir = await uiPrompt('Add scan directory', {
        placeholder: linux ? '/mnt/models' : 'C:\\models',
        hint: 'Scanned recursively (up to 6 levels) for .gguf files. Files are indexed in place — never copied or modified.'
      });
      if (!dir) return;
    }
    try {
      await window.Bridge.library.addScanDir(dir);
      await refresh(true);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function importGguf() {
    let p = null;
    if (typeof window.Bridge.pickFile === 'function') {
      p = await window.Bridge.pickFile();
      if (!p) return;
    } else {
      const linux = window.Bridge.platform === 'linux';
      p = await uiPrompt('Import GGUF (no copy)', {
        placeholder: linux ? '/mnt/models/model.gguf' : 'D:\\llm\\model.gguf',
        hint: 'The file is registered in place; it is never copied, moved or modified.'
      });
      if (!p) return;
    }
    try {
      await window.Bridge.library.importFile(p);
      await refresh(true);
      toast('Imported (registered in place, file untouched)', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  function renderScanDirs() {
    const box = $('scan-dirs');
    if (!box) return;
    box.innerHTML = '';
    for (const d of state.scanDirs || []) {
      box.appendChild(BMUtil.el('span', { class: 'scan-dir-chip' }, [
        BMUtil.el('span', { text: '📂 ' + d }),
        BMUtil.el('button', { text: '✕', onclick: async () => { try { await window.Bridge.library.removeScanDir(d); await refresh(false); } catch (e) { toast(e.message, 'err'); } } })
      ]));
    }
  }

  return { init, refresh };
})();
