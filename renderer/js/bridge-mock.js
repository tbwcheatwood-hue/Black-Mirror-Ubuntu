'use strict';
/**
 * Bridge: the single seam between the UI and the backend.
 * In Electron, window.blackMirror comes from preload.cjs.
 * In a plain browser (interface preview / screenshots), MockBridge provides
 * simulated data with a local in-browser fake inference stream, so the UI
 * can be previewed and screenshotted without Electron.
 */
class MockBridge {
  constructor() {
    this.preview = true;
    let stored = [];
    try { stored = JSON.parse(localStorage.getItem('bm-mock-convs') || 'null') || []; } catch (_) { stored = []; }
    this._convs = Array.isArray(stored) ? stored : [];
    this._servers = [];
    this._remotes = [];
    this._rpcNodes = [
      { id: 'rpc-1', label: 'Desktop RTX 4090', host: '192.168.1.42', port: 50052, reportedVramMb: 24564, enabled: true, addedAt: Date.now() - 86400000, status: 'reachable', lastCheck: { ok: true, latencyMs: 4, error: null, checkedAt: Date.now() - 120000 } },
      { id: 'rpc-2', label: 'Laptop (tailnet)', host: '100.101.102.103', port: 50052, reportedVramMb: 12288, enabled: false, addedAt: Date.now() - 43200000, status: 'unknown', lastCheck: null }
    ];
    this._gatewayRunning = true;
    this._downloads = new Map();
    this._config = {
      firstRunDone: true,
      defaultEngineId: 'llamacpp-vulkan',
      network: { bind: '127.0.0.1', defaultPort: 8081 },
      gateway: { enabled: true, bind: '127.0.0.1', port: 11435, apiKey: null, autoLoad: true, requestTimeoutMs: 180000, idleTtlSeconds: 600, swapOnLoad: true },
      daemon: { host: '127.0.0.1', port: 8788 },
      params: { contextLength: 8192, threads: 6, gpuLayers: 8, batchSize: 512, parallelSlots: 1, kvUnified: false, cacheReuse: 0, slotSaveEnabled: false, slotSavePath: '', temperature: 0.8, topP: 0.95, topK: 40, repeatPenalty: 1.1, maxTokens: 2048, kvCacheType: 'f16', useMmap: true, flashAttention: false, thinkingMode: 'on' },
      chat: { stream: true, showThinking: true },
      voice: { enabled: true, ttsUrl: 'http://127.0.0.1:8084', ttsModel: 'tts', ttsVoice: '', ttsSpeed: 1.0, sttUrl: 'http://127.0.0.1:8085', sttModel: 'whisper', sttLanguage: '', autoSpeak: false, pttHotkey: 'Ctrl+Shift+Space' },
      monitor: { intervalMs: 2000 },
      guardrails: { autoRetryOOM: true, maxRetries: 3, stepDownFactor: 0.5, vramWarnPct: 90, tempWarnC: 80 },
      mcp: { servers: [], approvals: {} },
      logging: { level: 'info' }
    };
    this._models = [
      { path: 'C:\\models\\qwen3-30b-a3b-instruct-q4_k_m.gguf', fileName: 'qwen3-30b-a3b-instruct-q4_k_m.gguf', name: 'Qwen3 30B A3B Instruct', architecture: 'qwen3moe', quant: 'Q4_K_M', sizeBytes: 18.6e9, sizeMB: 17738, nLayers: 48, ctxTrain: 40960, isMoE: true, expertCount: 128, expertUsed: 8, favorite: true, hasProfile: false, categories: ['coding'], error: null, invalid: false },
      { path: 'C:\\models\\qwen3-8b-q6_k.gguf', fileName: 'qwen3-8b-q6_k.gguf', name: 'Qwen3 8B', architecture: 'qwen3', quant: 'Q6_K', sizeBytes: 6.7e9, sizeMB: 6387, nLayers: 36, ctxTrain: 40960, isMoE: false, favorite: true, hasProfile: true, categories: ['general'], error: null, invalid: false },
      { path: 'C:\\models\\llama-3.1-8b-instruct-q8_0.gguf', fileName: 'llama-3.1-8b-instruct-q8_0.gguf', name: 'Llama 3.1 8B Instruct', architecture: 'llama', quant: 'Q8_0', sizeBytes: 8.5e9, sizeMB: 8105, nLayers: 32, ctxTrain: 131072, isMoE: false, favorite: false, hasProfile: false, categories: ['general'], error: null, invalid: false },
      { path: 'C:\\models\\deepseek-r1-distill-qwen-14b-q4_k_m.gguf', fileName: 'deepseek-r1-distill-qwen-14b-q4_k_m.gguf', name: 'DeepSeek R1 Distill 14B', architecture: 'qwen2', quant: 'Q4_K_M', sizeBytes: 9.0e9, sizeMB: 8580, nLayers: 48, ctxTrain: 131072, isMoE: false, favorite: false, hasProfile: false, categories: ['reasoning'], error: null, invalid: false },
      { path: 'C:\\models\\mistral-nemo-12b-q5_k_m.gguf', fileName: 'mistral-nemo-12b-q5_k_m.gguf', name: 'Mistral Nemo 12B', architecture: 'mistral', quant: 'Q5_K_M', sizeBytes: 8.7e9, sizeMB: 8298, nLayers: 40, ctxTrain: 131072, isMoE: false, favorite: false, hasProfile: false, categories: [], error: null, invalid: false },
      { path: 'C:\\models\\incomplete-dl.gguf', fileName: 'incomplete-dl.gguf', name: 'incomplete-dl.gguf', sizeBytes: 1.2e9, sizeMB: 1144, invalid: true, error: 'File appears truncated or still downloading', favorite: false, hasProfile: false, categories: [] }
    ];
    this._engines = [
      { id: 'llamacpp-cpu', displayName: 'llama.cpp (CPU)', acceleration: 'cpu', defaultPort: 8081, status: 'available', installed: true, activeTag: 'b12359', versions: [{ tag: 'b12359', label: 'b12359', active: true, installedAt: 1764000000000 }], version: { label: 'b12359 (8f3c21d)' }, error: null, capabilities: { thinking: 'reasoning-format', images: false }, hardware: { notes: 'Pure CPU inference — the safe default on Intel UHD 770 systems.' }, probedCapabilities: { probed: true, thinking: 'reasoning-format', chatTemplate: 'jinja', images: false, kvCacheTypes: ['f16','q8_0','q4_0'], flashAttention: true, cpuMoeOffload: true, devices: [], note: null } },
      { id: 'llamacpp-vulkan', displayName: 'llama.cpp (Vulkan)', acceleration: 'gpu-vulkan', defaultPort: 8082, status: 'available', installed: true, activeTag: 'b12359', versions: [{ tag: 'b12359', label: 'b12359', active: true, installedAt: 1764000000000 }], version: { label: 'b12359 (8f3c21d)' }, error: null, capabilities: { thinking: 'reasoning-format', images: false }, hardware: { notes: 'UHD 770 exposes Vulkan via the Intel driver; partial offload works best.' }, probedCapabilities: { probed: true, thinking: 'reasoning-format', chatTemplate: 'jinja', images: false, kvCacheTypes: ['f16','q8_0','q4_0'], flashAttention: true, cpuMoeOffload: true, devices: [{ backend: 'ggml_vulkan', description: 'Intel(R) UHD Graphics 770' }], note: 'detected devices: Intel(R) UHD Graphics 770' } },
      { id: 'llamacpp-sycl', displayName: 'llama.cpp (SYCL)', acceleration: 'gpu-sycl', defaultPort: 8083, status: 'not-installed', installed: false, versions: [], error: null, capabilities: {}, hardware: { notes: 'Requires Intel compute runtime (Level Zero). Reported honestly when the device is missing.' } },
      { id: 'ollama', displayName: 'Ollama', acceleration: 'engine-managed', defaultPort: 11434, status: 'not-installed', installed: false, versions: [], error: null, capabilities: { thinking: 'request-flag', images: true }, hardware: { notes: 'Externally managed service; Black Mirror controls only processes it started.' } },
      { id: 'lemonade', displayName: 'Lemonade Server', acceleration: 'engine-managed', defaultPort: 8000, status: 'not-installed', installed: false, versions: [], error: null, capabilities: {}, hardware: { notes: 'AMD Lemonade — embeddable, portable, OpenAI-compatible.' } }
    ];
  }

  _persistConvs() {
    try { localStorage.setItem('bm-mock-convs', JSON.stringify(this._convs)); } catch (_) { /* storage is optional in preview */ }
  }

  getConfig() { return Promise.resolve(structuredClone(this._config)); }
  setConfig(path, v) {
    const parts = String(path || '').split('.').filter(Boolean);
    if (!parts.length) return Promise.resolve(v);
    let cur = this._config;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = v;
    return Promise.resolve(v);
  }
  setParams(patch) { Object.assign(this._config.params, patch); return Promise.resolve(this._config.params); }

  library = {
    refresh: () => Promise.resolve({ total: this._models.length, added: 0, invalid: 1, models: this._models }),
    list: () => Promise.resolve(this._models),
    get: (p) => Promise.resolve(this._models.find(m => m.path === p) || null),
    addScanDir: () => Promise.resolve('C:\\models'),
    removeScanDir: () => Promise.resolve(true),
    listScanDirs: () => Promise.resolve(['C:\\models', 'D:\\llm\\gguf']),
    mmprojFor: () => Promise.resolve([]),
    importFile: () => Promise.resolve(this._models[0]),
    toggleFavorite: (p) => {
      const m = this._models.find(x => x.path === p);
      if (m) m.favorite = !m.favorite;
      return Promise.resolve(!!m && m.favorite);
    },
    setCategories: () => Promise.resolve(true),
    categories: () => Promise.resolve([{ name: 'general', count: 2 }, { name: 'coding', count: 1 }, { name: 'reasoning', count: 1 }]),
    getProfile: () => Promise.resolve(null),
    saveProfile: () => Promise.resolve({ savedAt: Date.now() }),
    deleteProfile: () => Promise.resolve(true),
    linkMmproj: (p, mm) => Promise.resolve(mm || null),
    assess: (p, contextLength, slots, opts = {}) => {
      const m = this._models.find(x => x.path === p) || this._models[0];
      const total = 44e9, free = 21.4e9;
      const ctx = contextLength || 8192;
      const kvCacheType = opts.kvCacheType || 'f16';
      const kvMul = { f16: 1, bf16: 1, f8_e4m3: 0.5, q8_0: 8.5 / 16, q4_0: 4.5 / 16 }[kvCacheType] ?? 1;
      const kvPerToken = (m.nLayers || 32) * 512;
      const kvBytesF16 = Math.round(kvPerToken * ctx);
      const kv = Math.round(kvBytesF16 * kvMul);
      const kvUnified = !!opts.kvUnified;
      const slotScale = kvUnified ? 1 : Math.max(1, (slots || 1) * 0.92 + 0.08);
      const need = Math.round(m.sizeBytes + kv * slotScale + 1.2e9);
      const ratio = need / total;
      const ceiling = Math.max(0, Math.min(m.ctxTrain || 40960, Math.floor((free - m.sizeBytes - 1.2e9) / (kvPerToken * kvMul * (kvUnified ? 1 : Math.max(1, slots || 1))))));
      return Promise.resolve({
        estimate: { weightsBytes: m.sizeBytes, kvBytes: kv, kvAllocationBytes: Math.round(kv * slotScale), kvUnified, kvCacheType, kvBytesF16, kvSavingsPct: kvBytesF16 > 0 ? Math.round((1 - kv / kvBytesF16) * 1000) / 10 : 0, overheadBytes: 1.2e9, totalBytes: need, kvPerTokenBytes: 512 },
        verdict: { level: ratio > 0.85 ? 'warning' : ratio > 0.7 ? 'caution' : 'ok', need, free, maxContextTokens: ceiling, maxContextCeiling: ceiling, maxContextLimitedBy: ceiling >= (m.ctxTrain || 40960) ? 'training context' : 'available memory', requestedContextTokens: ctx, requestedContextExceedsCeiling: ctx > ceiling, kvCacheType, kvUnified, kvAllocationMode: kvUnified ? 'unified' : 'per-slot', notes: m.isMoE ? ['MoE model: all expert weights stay resident.'] : [] }
      });
    },
    hfSearch: (opts = {}) => Promise.resolve([
      { repoId: 'bartowski/Qwen2.5-VL-7B-Instruct-GGUF', author: 'bartowski', downloads: 12345, likes: 321, lastModified: '2026-11-01T00:00:00Z', pipelineTag: 'image-text-to-text', tags: ['gguf', 'vision'], gated: false, quants: ['Q4_K_M', 'Q8_0'], parameterSizes: ['7B'], ggufCount: 2, mmprojCount: 1, files: [], url: 'https://huggingface.co/bartowski/Qwen2.5-VL-7B-Instruct-GGUF' },
      { repoId: 'bartowski/Llama-3.1-8B-Instruct-GGUF', author: 'bartowski', downloads: 54321, likes: 678, lastModified: '2026-10-01T00:00:00Z', pipelineTag: 'text-generation', tags: ['gguf'], gated: false, quants: ['Q4_K_M', 'Q5_K_M'], parameterSizes: ['8B'], ggufCount: 2, mmprojCount: 0, files: [], url: 'https://huggingface.co/bartowski/Llama-3.1-8B-Instruct-GGUF' }
    ].filter(r => (!opts.quant || r.quants.includes(opts.quant)) && (!opts.parameterSize || r.parameterSizes.includes(opts.parameterSize)))),
    hfRepoFiles: (repoId = '', opts = {}) => {
      const files = [
        { repoId, path: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf', fileName: 'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf', sizeBytes: 4.7e9, quant: 'Q4_K_M', parameterSize: '7B', isMmproj: false, sha256: 'a'.repeat(64), fit: { level: 'ok', label: 'Fits', availableBytes: 8e9, estimatedBytes: 5.9e9, percent: 74, source: 'VRAM' } },
        { repoId, path: 'mmproj-Qwen2.5-VL-f16.gguf', fileName: 'mmproj-Qwen2.5-VL-f16.gguf', sizeBytes: 0.8e9, quant: 'F16', parameterSize: null, isMmproj: true, sha256: 'b'.repeat(64) }
      ];
      return Promise.resolve(files.map(f => f.isMmproj ? f : { ...f, pairedMmprojPath: 'mmproj-Qwen2.5-VL-f16.gguf', pairedMmprojFileName: 'mmproj-Qwen2.5-VL-f16.gguf', pairedMmprojSizeBytes: 0.8e9 }));
    },
    hfEstimate: (file, opts = {}) => {
      const est = (file && file.sizeBytes ? file.sizeBytes * 1.2 : 1e9);
      const avail = Number(opts.availableBytes) || 8e9;
      const ratio = est / avail;
      return Promise.resolve({ estimatedParamsB: 7, estimate: { totalBytes: est, weightsBytes: file.sizeBytes || est, kvBytes: est * 0.1, overheadBytes: 1e9 }, fit: { level: ratio > 1 ? 'danger' : ratio > 0.9 ? 'warning' : ratio > 0.75 ? 'caution' : 'ok', label: ratio > 1 ? 'Too large' : ratio > 0.9 ? 'Very tight' : ratio > 0.75 ? 'Tight fit' : 'Fits', availableBytes: avail, estimatedBytes: Math.round(est), ratio, percent: Math.round(ratio * 100) } });
    },
    hfDownloadStart: (opts = {}) => {
      const id = 'mock-dl-' + (this._downloads.size + 1);
      const rec = { id, repoId: opts.repoId || null, path: opts.path || opts.fileName || 'model.gguf', fileName: opts.fileName || 'model.gguf', status: 'downloading', downloadedBytes: 0, totalBytes: opts.sizeBytes || 1e9, percent: 0, destPath: (opts.destinationDir || '/models') + '/' + (opts.fileName || 'model.gguf'), verified: false, active: true };
      this._downloads.set(id, rec);
      this._emit('library-download-progress', rec);
      setTimeout(() => { rec.status = 'completed'; rec.downloadedBytes = rec.totalBytes; rec.percent = 100; rec.active = false; rec.verified = !!(opts.expectedSha256 || opts.sha256); this._emit('library-download-progress', rec); }, 500);
      return Promise.resolve(rec);
    },
    hfDownloadPause: (id) => { const r = this._downloads.get(id); if (r) { r.status = 'paused'; r.active = false; this._emit('library-download-progress', r); } return Promise.resolve(r || null); },
    hfDownloadCancel: (id) => { const r = this._downloads.get(id); if (r) { r.status = 'canceled'; r.active = false; r.downloadedBytes = 0; r.percent = 0; this._emit('library-download-progress', r); } return Promise.resolve(r || null); },
    hfDownloadResume: (id) => { const r = this._downloads.get(id); if (r) { r.status = 'completed'; r.downloadedBytes = r.totalBytes; r.percent = 100; r.active = false; this._emit('library-download-progress', r); } return Promise.resolve(r || null); },
    hfDownloads: () => Promise.resolve([...this._downloads.values()])
  };

  engines = {
    status: () => Promise.resolve(structuredClone(this._engines)),
    hardware: () => Promise.resolve({
      cpuModel: '12th Gen Intel(R) Core(TM) i5-12500', cpuCores: 12,
      totalMemBytes: 44e9, platform: 'win32', arch: 'x64',
      vulkan: 'likely', sycl: 'runtime-present', nvidia: null
    }),
    install: () => Promise.resolve({}),
    uninstall: () => Promise.resolve(true),
    setActive: () => Promise.resolve(true),
    rollback: () => Promise.resolve({ ok: true, to: 'b12359' }),
    registerCustomBinary: (id, opts) => Promise.resolve({ id, customPath: opts && opts.path, customBinary: { path: opts && opts.path, label: (opts && opts.label) || 'custom binary', defaultFlags: (opts && opts.defaultFlags) || '' } }),
    clearCustomBinary: () => Promise.resolve(true),
    setCustomPath: () => Promise.resolve(true),
    updateSettings: () => Promise.resolve(true),
    paramSchema: () => Promise.resolve([
      { id: 'contextLength', label: 'Context length', type: 'int', min: 512, max: 131072, step: 512, default: 8192 },
      { id: 'threads', label: 'CPU threads', type: 'int', min: 1, max: 64, default: 6 },
      { id: 'gpuLayers', label: 'GPU layers (-ngl)', type: 'int', min: 0, max: 999, default: 0 },
      { id: 'batchSize', label: 'Batch size', type: 'int', min: 32, max: 8192, default: 512 },
      { id: 'parallelSlots', label: 'Parallel slots (--parallel)', type: 'int', min: 1, max: 16, default: 1 },
      { id: 'kvUnified', label: 'Unified KV cache (--kv-unified)', type: 'bool', default: false },
      { id: 'cacheReuse', label: 'Prefix cache reuse (--cache-reuse, 0=off)', type: 'int', min: 0, max: 8192, step: 16, default: 0 },
      { id: 'slotSaveEnabled', label: 'Enable KV slot save/restore (--slot-save-path)', type: 'bool', default: false },
      { id: 'slotSavePath', label: 'Slot cache directory (blank = managed data dir)', type: 'string', default: '' },
      { id: 'temperature', label: 'Temperature', type: 'float', min: 0, max: 2, step: 0.05, default: 0.8 },
      { id: 'topP', label: 'Top P', type: 'float', min: 0, max: 1, step: 0.01, default: 0.95 },
      { id: 'topK', label: 'Top K', type: 'int', min: 0, max: 200, default: 40 },
      { id: 'repeatPenalty', label: 'Repeat penalty', type: 'float', min: 1, max: 2, step: 0.01, default: 1.1 },
      { id: 'maxTokens', label: 'Max output tokens', type: 'int', min: 16, max: 131072, default: 2048 },
      { id: 'kvCacheType', label: 'KV cache type', type: 'enum', options: ['f16', 'f8_e4m3', 'q8_0', 'q4_0'], default: 'f16' },
      { id: 'useMmap', label: 'Memory-map model file', type: 'bool', default: true },
      { id: 'flashAttention', label: 'Flash attention', type: 'bool', default: false },
      { id: 'thinkingMode', label: 'Thinking mode', type: 'enum', options: ['auto', 'on', 'off'], default: 'auto' },
      { id: 'toolCalling', label: 'Tool calling (--jinja)', type: 'bool', default: true },
      { id: 'cpuMoeLayers', label: 'CPU expert offload (MoE layers, 0=off)', type: 'int', min: 0, max: 999, default: 0 },
      { id: 'cpuMoe', label: 'Keep all MoE experts on CPU (-cmoe)', type: 'bool', default: false },
      { id: 'moeCacheMib', label: 'MoE GPU expert cache (MiB, 0=off)', type: 'int', min: 0, max: 1048576, step: 64, default: 0 },
      { id: 'moeCacheCpuShare', label: 'MoE cache miss CPU share (0-1)', type: 'float', min: 0, max: 1, step: 0.05, default: 0 }
    ])
  };

  servers = {
    list: () => Promise.resolve([...(this._remotes || []), ...this._servers]),
    external: () => Promise.resolve([]),
    start: (opts) => {
      const s = { id: 'srv-' + (this._servers.length + 1), pid: 40000 + Math.floor(Math.random() * 9000), engineId: opts.engineId, model: opts.modelPath, displayName: opts.modelDisplayName || (opts.modelPath || '').split('\\').pop(), port: opts.port, bind: opts.bind || '127.0.0.1', status: 'running', mode: 'managed', startedAt: Date.now(), baseUrl: `http://127.0.0.1:${opts.port}`, logLines: 3 };
      this._servers.push(s);
      this._emit('server-state', this._servers);
      return Promise.resolve(s);
    },
    stop: (id) => {
      this._servers = this._servers.filter(s => s.id !== id);
      this._emit('server-state', this._servers);
      return Promise.resolve(true);
    },
    restart: (id) => Promise.resolve(this._servers[0] || null),
    retryLowerNgl: (id) => {
      const s = this._servers.find(x => x.id === id) || this._servers[0];
      if (s) s.params = { ...(s.params || {}), gpuLayers: Math.floor((s.params?.gpuLayers || 8) / 2) };
      return Promise.resolve(s || null);
    },
    engineModels: (engineId) => Promise.resolve(engineId === 'ollama' ? [{ id: 'qwen3:8b', displayName: 'qwen3:8b', quant: 'Q4_K_M', parameterSize: '8.2B' }] : [{ id: 'Llama-3.2-1B-Instruct-Hybrid', displayName: 'Llama 3.2 1B Instruct (Hybrid)' }]),
    addRemote: (opts) => { const r = { id: 'remote-' + Date.now(), label: opts.label || opts.baseUrl, baseUrl: opts.baseUrl, model: null, status: 'unknown', mode: 'remote' }; this._remotes.push(r); this._emit('server-state', this._remotes); return Promise.resolve(r); },
    removeRemote: (id) => { this._remotes = this._remotes.filter(r => r.id !== id); this._emit('server-state', this._remotes); return Promise.resolve(true); },
    testRemote: () => Promise.resolve({ ok: true, latencyMs: 12, models: ['llama3.2:1b'] }),
    listSlots: (id) => Promise.resolve([
      { id: 0, state: 1, n_ctx: 8192, n_past: 512, is_processing: false, prompt: 'preview system prompt' },
      { id: 1, state: 1, n_ctx: 8192, n_past: 0, is_processing: false, prompt: '' }
    ]),
    saveSlot: (id, slotId, filename) => Promise.resolve({ ok: true, action: 'save', slotId: Number(slotId), filename }),
    restoreSlot: (id, slotId, filename) => Promise.resolve({ ok: true, action: 'restore', slotId: Number(slotId), filename }),
    logs: () => Promise.resolve([
      '[out] build: 1234 (8f3c21d)',
      '[out] system info: n_threads = 6 | AVX = 1 | AVX2 = 1',
      '[out] llama_model_load: model size  18.6 GiB',
      '[out] server is listening on http://127.0.0.1:8081 - starting the main loop',
      '[out] prompt eval time     =   1210.84 ms /   512 tokens (  422.86 tokens per second)',
      '[out] eval time            =  19874.23 ms /   389 tokens (   19.57 tokens per second)'
    ])
  };

  cluster = {
    _summary: (nodes) => ({
      nodes: nodes.map(n => ({ ...n, endpoint: `${n.host.includes(':') ? `[${n.host}]` : n.host}:${n.port}` })),
      totalVramBytes: nodes.filter(n => n.enabled !== false).reduce((sum, n) => sum + (Number(n.reportedVramMb) || 0) * 1024 * 1024, 0),
      enabledEndpoints: nodes.filter(n => n.enabled !== false).map(n => `${n.host}:${n.port}`).join(',')
    }),
    listNodes: () => Promise.resolve(this.cluster._summary(this._rpcNodes)),
    addNode: (node) => {
      const rec = { id: 'rpc-' + (this._rpcNodes.length + 1), label: node.label || `${node.host}:${node.port}`, host: node.host, port: Number(node.port), reportedVramMb: Number(node.reportedVramMb) || 0, enabled: node.enabled !== false, addedAt: Date.now(), status: 'unknown', lastCheck: null };
      this._rpcNodes.push(rec);
      return Promise.resolve({ ...rec, endpoint: `${rec.host}:${rec.port}` });
    },
    updateNode: (id, patch) => {
      const rec = this._rpcNodes.find(n => n.id === id);
      if (!rec) return Promise.reject(new Error('RPC worker not found'));
      Object.assign(rec, patch || {});
      return Promise.resolve({ ...rec });
    },
    removeNode: (id) => {
      const before = this._rpcNodes.length;
      this._rpcNodes = this._rpcNodes.filter(n => n.id !== id);
      return Promise.resolve(this._rpcNodes.length !== before);
    },
    setEnabled: (id, enabled) => this.cluster.updateNode(id, { enabled: !!enabled }),
    testNode: (target) => {
      const rec = typeof target === 'string' ? this._rpcNodes.find(n => n.id === target) : null;
      const result = { ok: true, latencyMs: 4, checkedAt: Date.now(), host: rec ? rec.host : (target && target.host), port: rec ? rec.port : (target && target.port), error: null, node: rec || null };
      if (rec) {
        rec.status = 'reachable';
        rec.lastCheck = { ok: true, latencyMs: 4, error: null, checkedAt: result.checkedAt };
        result.node = { ...rec };
      }
      return Promise.resolve(result);
    }
  };

  gateway = {
    status: () => Promise.resolve({
      running: this._gatewayRunning, enabled: this._config.gateway.enabled !== false,
      bind: this._config.gateway.bind, port: this._config.gateway.port,
      baseUrl: `http://${this._config.gateway.bind === '0.0.0.0' ? '127.0.0.1' : this._config.gateway.bind}:${this._config.gateway.port}/v1`,
      authEnabled: !!this._config.gateway.apiKey, apiKeyConfigured: !!this._config.gateway.apiKey,
      autoLoad: this._config.gateway.autoLoad !== false, swapOnLoad: this._config.gateway.swapOnLoad !== false,
      idleTtlSeconds: this._config.gateway.idleTtlSeconds, requestTimeoutMs: this._config.gateway.requestTimeoutMs,
      activeRequests: 0, activeServers: this._servers.filter(s => s.status === 'running').map(s => ({ id: s.id, model: s.model, engineId: s.engineId, mode: s.mode, port: s.port })),
      error: null, startedAt: Date.now()
    }),
    start: () => { this._gatewayRunning = true; return this.gateway.status(); },
    stop: () => { this._gatewayRunning = false; return this.gateway.status(); },
    restart: () => { this._gatewayRunning = true; return this.gateway.status(); },
    applyConfig: () => this.gateway.status(),
    generateKey: () => { const k = 'bm-preview-' + Math.random().toString(36).slice(2, 10); this._config.gateway.apiKey = k; return Promise.resolve(k); },
    rotateKey: () => this.gateway.generateKey(),
    clearKey: () => { this._config.gateway.apiKey = null; return Promise.resolve(null); }
  };

  chat = {
    list: () => Promise.resolve(this._convs.map(c => ({ ...c, messageCount: (c.messages || []).length }))),
    get: (id) => Promise.resolve(this._convs.find(c => c.id === id) || null),
    create: (opts = {}) => {
      const c = { id: String(Date.now()), title: opts.title || 'New conversation', messages: [], createdAt: Date.now(), updatedAt: Date.now(), model: opts.model || null, systemPrompt: opts.systemPrompt || '', stats: { promptTokens: 0, completionTokens: 0 } };
      this._convs.unshift(c);
      this._persistConvs();
      return Promise.resolve(c);
    },
    append: (id, msg, opts = {}) => {
      const c = this._convs.find(x => x.id === id);
      if (!c) return Promise.reject(new Error('no conv'));
      const m = { id: 'm' + Math.random().toString(36).slice(2), role: msg.role, content: msg.content, reasoning: msg.reasoning || null, attachments: msg.attachments || null, toolCalls: msg.toolCalls || null, thinkingMs: msg.thinkingMs != null ? msg.thinkingMs : null, usage: msg.usage || null, tps: msg.tps || null, stopped: !!msg.stopped, ts: Date.now(), variantIndex: 1, variantCount: 1 };
      if (opts && opts.variantOf) {
        const idx = c.messages.findIndex(x => x.id === opts.variantOf);
        if (idx >= 0) {
          const target = c.messages[idx];
          const siblings = c.messages.filter(x => (x.parentId || null) === (target.parentId || null));
          m.parentId = target.parentId || null;
          m.variantIndex = siblings.length + 1;
          m.variantCount = siblings.length + 1;
          c.messages = c.messages.slice(0, idx).concat([m]);
        } else {
          c.messages.push(m);
        }
      } else {
        m.parentId = c.messages.length ? c.messages[c.messages.length - 1].id : null;
        c.messages.push(m);
      }
      c.updatedAt = Date.now();
      if (!c.titleSet && m.role === 'user') { c.title = m.content.slice(0, 60); c.titleSet = true; }
      this._persistConvs();
      return Promise.resolve(m);
    },
    updateMessage: (id, msgId, patch) => {
      const c = this._convs.find(x => x.id === id);
      if (!c) return Promise.reject(new Error('no conv'));
      const m = c.messages.find(x => x.id === msgId);
      if (!m) return Promise.reject(new Error('no message'));
      Object.assign(m, patch || {});
      this._persistConvs();
      return Promise.resolve(m);
    },
    editMessage: (id, msgId, patch, opts = {}) => {
      const c = this._convs.find(x => x.id === id);
      if (!c) return Promise.reject(new Error('no conv'));
      const idx = c.messages.findIndex(x => x.id === msgId);
      if (idx < 0) return Promise.reject(new Error('no message'));
      if (opts && opts.branch === false) return this.chat.updateMessage(id, msgId, patch);
      const orig = c.messages[idx];
      const m = { ...orig, ...patch, id: 'm' + Math.random().toString(36).slice(2), ts: Date.now(), variantIndex: 2, variantCount: 2 };
      c.messages = c.messages.slice(0, idx).concat([m]);
      c.updatedAt = Date.now();
      this._persistConvs();
      return Promise.resolve({ message: m, conversation: c });
    },
    selectVariant: (id) => {
      const c = this._convs.find(x => x.id === id);
      return c ? Promise.resolve(c) : Promise.reject(new Error('no conv'));
    },
    truncateFrom: () => Promise.resolve(true),
    setMeta: (id, patch) => {
      const c = this._convs.find(x => x.id === id);
      if (!c) return Promise.resolve(null);
      Object.assign(c, patch || {});
      return Promise.resolve(c);
    },
    remove: (id) => { this._convs = this._convs.filter(c => c.id !== id); this._persistConvs(); return Promise.resolve(true); },
    search: (q) => Promise.resolve(this._convs.filter(c => JSON.stringify(c).toLowerCase().includes(q.toLowerCase())).map(c => ({ conversationId: c.id, title: c.title, excerpt: '' })))
  };

  voice = {
    status: () => Promise.resolve({ ...(this._config.voice || {}) }),
    speak: () => Promise.reject(new Error('Local TTS is not available in preview mode')),
    transcribe: () => Promise.reject(new Error('Local STT is not available in preview mode')),
    voices: () => Promise.resolve({ voices: ['default'], defaultVoice: 'default', source: 'preview' }),
    testTts: () => Promise.reject(new Error('Local TTS is not available in preview mode')),
    testStt: () => Promise.reject(new Error('Local STT is not available in preview mode'))
  };

  bench = {
    results: () => Promise.resolve([]),
    run: () => Promise.reject(new Error('Benchmarks need a real engine — not available in preview')),
    runSweep: () => Promise.reject(new Error('Sweep benchmarks need a real engine — not available in preview')),
    csv: () => Promise.resolve(''),
    remove: () => Promise.resolve(true)
  };

  mcp = {
    list: () => Promise.resolve({ initialized: true, servers: [], tools: [], openAITools: [], approvals: { ...(this._config.mcp.approvals || {}) } }),
    refresh: () => this.mcp.list(),
    tools: () => Promise.resolve([]),
    callTool: () => Promise.reject(new Error('MCP tools are not available in preview mode')),
    setServers: (servers) => { this._config.mcp.servers = Array.isArray(servers) ? servers : []; return this.mcp.list(); },
    setApproval: (name, allowed) => {
      const a = this._config.mcp.approvals || {};
      if (allowed) a[name] = true; else delete a[name];
      this._config.mcp.approvals = a;
      return Promise.resolve(a);
    }
  };

  workspace = {
    status: () => Promise.resolve({ root: null, sandboxDir: null, isSandbox: false, writable: false, toolCount: 0, tools: [] }),
    tools: () => Promise.resolve([]),
    callTool: () => Promise.reject(new Error('Local workspace tools are not available in preview mode'))
  };

  // ---- v1.2.0 mock surface (compatlab-mock) ----
  lab = {
    assess: (opts) => Promise.resolve({
      status: 'likely-compatible',
      reasons: ['Vulkan runtime detected on this machine (likely) — GPU offload is plausible but only a lab test proves model+driver cooperation for THIS model size.', 'MoE models keep ALL experts resident; only 2 of 128 are active per token.'],
      checks: [{ id: 'model', ok: true, detail: 'qwen3 · Q6_K · MoE 128e (8 active) — from GGUF metadata (confirmed)' }, { id: 'capabilities', ok: true, detail: 'probed from the installed binary' }, { id: 'accel', ok: true, detail: 'vulkan likely' }, { id: 'memory', ok: true, detail: 'estimated 8.9 GB vs 24.1 GB free (estimate ±15%)' }],
      savedResult: null, goals: ['cpu-performance', 'cpu-memory-efficient', 'igpu-experimental', 'large-context', 'moe', 'low-memory', 'max-throughput']
    }),
    runTest: () => Promise.resolve({ outcome: 'pass', stages: [
      { stage: 'exe-startup', ok: true, status: 'pass', detail: 'C:\\engines\\llamacpp-vulkan\\b12359\\llama-server.exe' },
      { stage: 'device-detect', ok: true, status: 'pass', detail: '1 device(s): Intel(R) UHD Graphics 770' },
      { stage: 'load', ok: true, status: 'pass', detail: 'ready in 18432 ms (pid 41248)' },
      { stage: 'inference', ok: true, status: 'pass', detail: '"ready" in 210 ms' },
      { stage: 'streaming', ok: true, status: 'pass', detail: '14 SSE chunks, TTFT 312 ms' },
      { stage: 'thinking', ok: true, status: 'pass', detail: 'on → "reasoning-format", off → "enable_thinking:false" (explicit disable verified)' },
      { stage: 'terminate', ok: true, status: 'pass', detail: 'pid 41248 exit observed, port released' }
    ], measured: { loadMs: 18432, ttftMs: 312 }, at: Date.now(), appVersion: '1.2.2' }),
    results: () => Promise.resolve([{ modelPath: 'C:\\models\\qwen3-8b-q6_k.gguf', engineId: 'llamacpp-vulkan', engineTag: 'b12359', accel: 'gpu-vulkan', profileKey: 'manual', outcome: 'pass', stale: false, staleReason: null, at: Date.now() - 86400000, appVersion: '1.2.2' }]),
    invalidate: () => Promise.resolve(0)
  };
  profiles = {
    saveOptimalProfile: (opts) => Promise.resolve({ ...(opts || {}), optimal: true, savedAt: Date.now() }),
    list: () => Promise.resolve([
      { id: 'cpu-performance', label: 'CPU Performance', description: 'Threads set to 6 (detected 12 logical cores minus system reserve).', params: { contextLength: 8192, threads: 6, threadsBatch: 6, batchSize: 1024, parallelSlots: 1, kvCacheType: 'f16', useMmap: true, flashAttention: true }, notes: ['Threads set to 6 (detected 12 logical cores minus system reserve; tune ±2 and compare in the Benchmark Lab).'], assumptions: ['Assumes CPU-only execution; generation speed follows memory bandwidth.'], requiresExplicitApply: true },
      { id: 'moe', label: 'Mixture-of-Experts', description: 'Expert offload starts at 12 layers on CPU.', params: { contextLength: 8192, threads: 6, threadsBatch: 6, batchSize: 512, parallelSlots: 1, kvCacheType: 'f16', useMmap: true, cpuMoeLayers: 12, flashAttention: true }, notes: ['Expert offload starts at 12 layers on CPU (tune 0..N): ALL experts stay resident either way — offload changes compute placement, not total memory.'], assumptions: [], requiresExplicitApply: true },
      { id: 'large-context', label: 'Large Context', description: 'Context 32,768 with q8_0 KV cache.', params: { contextLength: 32768, threads: 6, threadsBatch: 6, batchSize: 512, parallelSlots: 1, kvCacheType: 'q8_0', useMmap: true, flashAttention: true }, notes: ['Context 32,768 (model trains up to 40,960); exact value passed to the engine — never silently reduced.', 'Long context multiplies KV memory — check the pre-load assessment before launching.'], assumptions: [], requiresExplicitApply: true }
    ]),
    goals: () => Promise.resolve(['cpu-performance', 'cpu-memory-efficient', 'igpu-experimental', 'large-context', 'moe', 'low-memory', 'max-throughput', 'custom'])
  };
  diagnostics = {
    snapshot: () => Promise.resolve({
      generatedAt: new Date().toISOString(),
      app: { version: '1.2.2', platform: 'win32', arch: 'x64', node: '24.22.3', electron: '(preview)', uptimeSec: 120 },
      os: { release: '10.0.26200', hostname: 'DESKTOP-EX', totalMem: 47.2e9, freeMem: 24.1e9 },
      hardware: { vulkan: 'likely', sycl: 'unknown', cpuModel: '12th Gen Intel(R) Core(TM) i5-12500' },
      memorySample: { memory: { committedFreeBytes: 30.1e9 } },
      engines: [
        { id: 'llamacpp-cpu', displayName: 'llama.cpp (CPU)', installed: true, version: 'b12359 (8f3c21d)', statusCategory: 'compatible', probedCapabilities: { probed: true }, error: null },
        { id: 'llamacpp-vulkan', displayName: 'llama.cpp (Vulkan)', installed: true, version: 'b12359 (8f3c21d)', statusCategory: 'compatible', probedCapabilities: { probed: true, devices: [{ description: 'Intel(R) UHD Graphics 770' }] }, error: null },
        { id: 'llamacpp-sycl', displayName: 'llama.cpp (SYCL)', installed: false, version: null, statusCategory: 'not-installed', probedCapabilities: { probed: false, note: 'not probeable' }, error: null }
      ],
      models: { total: 5, invalid: 0, incompleteSplits: 0, mmproj: 1 },
      managedProcesses: [], remotes: [], unverifiedRecovered: [],
      portConflicts: [{ engineId: 'llamacpp-cpu', port: 8081, occupied: false }],
      recentErrors: ['2026-11-24T08:12:03Z [warn] [controller] stop confirmed pid=41248 (port 8082 released, endpoint silent)'],
      compatResults: [{ key: 'llamacpp-vulkan @ qwen3-8b-q6_k.gguf', outcome: 'pass', stale: false }],
      hints: ['No anomalies detected in this snapshot.']
    }),
    exportReport: () => Promise.resolve('C:\\Users\\you\\AppData\\Roaming\\BlackMirror\\black-mirror-diagnostics-preview.json')
  };
  enginesExtra = { checkUpdate: () => Promise.resolve({ updateAvailable: false, latestTag: 'b12359', installedTag: 'b12359', via: 'stable-pointer' }) };
  daemon = {
    status: () => Promise.resolve({
      ok: true, supported: true, installed: false, active: false, enabled: false,
      available: true, state: 'inactive', enabledState: 'disabled', unitFile: '~/.config/systemd/user/black-mirror.service',
      mode: 'embedded', attached: false, daemon: null, error: null
    }),
    service: (action) => Promise.resolve({ ok: true, action, active: action === 'start', installed: true, supported: true })
  };

  monitorSample() {
    return Promise.resolve({
      ts: Date.now(),
      cpu: { percent: 21.3, cores: 12, model: '12th Gen Intel(R) Core(TM) i5-12500' },
      memory: { totalBytes: 47.2e9, freeBytes: 24.1e9, usedPct: 48.9, committedTotalBytes: 52.3e9, committedFreeBytes: 30.1e9, committedUsedBytes: 22.2e9, pagefileAllocatedBytes: 9.2e9, pagefileUsedBytes: 2.1e9 },
      gpu: { available: false, utilizationPercent: null, note: 'No GPU telemetry probe available (preview mode).', devices: [], warnings: [] },
      managedProcesses: [], topProcesses: [], uptimeSec: 98234, servers: []
    });
  }

  gpu = {
    inventory: () => Promise.resolve({
      ts: Date.now(), available: false, note: 'Preview GPU telemetry.', warnings: [],
      devices: [
        { index: 0, vendor: 'nvidia', name: 'Preview GPU 0', vramTotalBytes: 12 * 1024 ** 3, vramUsedBytes: 3 * 1024 ** 3, vramFreeBytes: 9 * 1024 ** 3, temperatureC: 51, utilizationPercent: 8 },
        { index: 1, vendor: 'nvidia', name: 'Preview GPU 1', vramTotalBytes: 12 * 1024 ** 3, vramUsedBytes: 4 * 1024 ** 3, vramFreeBytes: 8 * 1024 ** 3, temperatureC: 48, utilizationPercent: 4 }
      ]
    }),
    autoBalance: () => Promise.resolve({
      ratios: [1.13, 1], tensorSplit: '1.13,1', mainGpu: 0, deviceIndices: [0, 1],
      sizesBytes: [9 * 1024 ** 3, 8 * 1024 ** 3], basis: 'free-vram',
      note: 'Ratios are proportional to current free VRAM. Values are a snapshot, not a benchmark.', devices: [], warnings: []
    })
  };

  _listeners = {};
  on(channel, handler) {
    (this._listeners[channel] = this._listeners[channel] || []).push(handler);
    return () => { this._listeners[channel] = this._listeners[channel].filter(h => h !== handler); };
  }
  _emit(channel, payload) {
    for (const h of (this._listeners[channel] || [])) {
      try { h(payload); } catch (_) { /* ignore */ }
    }
  }
  platform = 'preview';
  versions = { app: '1.2.2', electron: '(preview)' };

  /** Fake streaming chat for the preview: emits a canned answer. */
  async fakeChatStream(onDelta, onReasoning, signal, thinkingMode = 'auto') {
    const reasoningText = thinkingMode === 'off' ? '' : 'The user is asking about the mirror. I should answer directly and warmly, showing what this local setup can do.';
    const words = 'Hello from the other side of the mirror — this response was streamed through the Black Mirror preview bridge so you can evaluate the chat experience: markdown, code blocks, token stats and thinking display. No cloud service is involved; in the real app the tokens come from a locally running llama.cpp, Ollama or Lemonade server on this machine.'.split(' ');
    for (const r of reasoningText.match(/.{1,28}/g) || []) {
      if (signal && signal.aborted) return;
      onReasoning(r); await new Promise(r2 => setTimeout(r2, 24));
    }
    for (const w of words) {
      if (signal && signal.aborted) return;
      onDelta((onDelta.called ? ' ' : '') + w); onDelta.called = true;
      await new Promise(r2 => setTimeout(r2, 46));
    }
    return { usage: { prompt_tokens: 42, completion_tokens: words.length, total_tokens: 42 + words.length }, tps: words.length / (words.length * 0.046) };
  }
}
