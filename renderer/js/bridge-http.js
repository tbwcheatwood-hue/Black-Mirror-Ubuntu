'use strict';
function wantLive() {
  try { return new URLSearchParams(location.search).has('live'); } catch (_) { return false; }
}
function apiUrl() {
  const path = String(location.pathname || '').replace(/\/mirror\/.*$/, '').replace(/\/$/, '');
  return (path || '') + '/api/bm';
}

/**
 * Browser session against the real Node backend (same methods as preload).
 * Used by the Ubuntu live preview. Push channels are polled; nothing here
 * kills a process the backend does not own.
 */
class HttpBridge {
  constructor(url) {
    this.url = url;
    this.preview = false;
    this._listeners = {};
    this._disposed = false;
    this._polling = false;
    this._timer = setInterval(() => this._poll().catch(() => {}), 1500);
    this.platform = 'linux';
    this.versions = { app: '1.2.2', electron: null, node: null };
    this._poll().catch(() => {});
  }
  async _rpc(method, args) {
    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args: args || [] })
      });
    } catch (e) {
      throw new Error(`Backend request failed: ${e && e.message ? e.message : e}`);
    }
    let j = null;
    try { j = await res.json(); } catch (_) { j = null; }
    if (!j || j.ok !== true) {
      const detail = j && j.error ? j.error : `request failed${res && res.status ? ` (HTTP ${res.status})` : ''}`;
      const err = new Error(detail);
      err.code = j && j.code;
      throw err;
    }
    return j.data;
  }
  async _poll() {
    if (this._disposed || this._polling) return;
    this._polling = true;
    try {
      const batch = await this._rpc('events:poll', []);
      if (this._disposed) return;
      if (batch && batch.platform) this.platform = batch.platform;
      if (batch && batch.versions) this.versions = batch.versions;
      for (const ev of (batch && batch.events) || []) {
        for (const h of (this._listeners[ev.channel] || [])) {
          try { h(ev.payload); } catch (_) { /* ignore */ }
        }
      }
    } finally {
      this._polling = false;
    }
  }
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this._timer != null) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._listeners = {};
  }
  on(channel, handler) {
    if (this._disposed) return () => {};
    (this._listeners[channel] = this._listeners[channel] || []).push(handler);
    return () => { this._listeners[channel] = (this._listeners[channel] || []).filter(h => h !== handler); };
  }
  getConfig() { return this._rpc('config:get'); }
  setConfig(path, value) { return this._rpc('config:set', [path, value]); }
  setParams(patch) { return this._rpc('config:setParams', [patch]); }
  library = {
    refresh: () => this._rpc('library:refresh'),
    list: (filter) => this._rpc('library:list', [filter]),
    get: (p) => this._rpc('library:get', [p]),
    addScanDir: (dir) => this._rpc('library:addScanDir', [dir]),
    removeScanDir: (dir) => this._rpc('library:removeScanDir', [dir]),
    listScanDirs: () => this._rpc('library:listScanDirs'),
    importFile: (p) => this._rpc('library:importFile', [p]),
    toggleFavorite: (p) => this._rpc('library:toggleFavorite', [p]),
    setCategories: (p, cats) => this._rpc('library:setCategories', [p, cats]),
    categories: () => this._rpc('library:categories'),
    mmprojFor: (p) => this._rpc('library:mmprojFor', [p]),
    getProfile: (p) => this._rpc('library:getProfile', [p]),
    saveProfile: (p, prof) => this._rpc('library:saveProfile', [p, prof]),
    deleteProfile: (p) => this._rpc('library:deleteProfile', [p]),
    assess: (p, contextLength, slots, opts) => this._rpc('library:assess', [p, contextLength, slots, opts]),
    linkMmproj: (modelPath, mmprojPath) => this._rpc('library:linkMmproj', [modelPath, mmprojPath]),
    hfSearch: (opts) => this._rpc('library:hfSearch', [opts]),
    hfRepoFiles: (repoId, opts) => this._rpc('library:hfRepoFiles', [repoId, opts]),
    hfEstimate: (file, opts) => this._rpc('library:hfEstimate', [file, opts]),
    hfDownloadStart: (opts) => this._rpc('library:hfDownloadStart', [opts]),
    hfDownloadPause: (id) => this._rpc('library:hfDownloadPause', [id]),
    hfDownloadCancel: (id) => this._rpc('library:hfDownloadCancel', [id]),
    hfDownloadResume: (id) => this._rpc('library:hfDownloadResume', [id]),
    hfDownloads: () => this._rpc('library:hfDownloads')
  };
  engines = {
    status: () => this._rpc('engines:status'),
    hardware: () => this._rpc('engines:hardware'),
    capabilities: (id) => this._rpc('engines:capabilities', [id]),
    install: (id) => this._rpc('engines:install', [id]),
    uninstall: (id, tag) => this._rpc('engines:uninstall', [id, tag]),
    setActive: (id, tag) => this._rpc('engines:setActive', [id, tag]),
    rollback: (id, tag) => this._rpc('engines:rollback', [id, tag]),
    registerCustomBinary: (id, opts) => this._rpc('engines:registerCustomBinary', [id, opts]),
    clearCustomBinary: (id) => this._rpc('engines:clearCustomBinary', [id]),
    setCustomPath: (id, p) => this._rpc('engines:setCustomPath', [id, p]),
    updateSettings: (id, s) => this._rpc('engines:updateSettings', [id, s]),
    paramSchema: () => this._rpc('engines:paramSchema')
  };
  enginesExtra = { checkUpdate: (id) => this._rpc('engines:checkUpdate', [id]) };
  daemon = {
    status: () => this._rpc('daemon:status'),
    service: (action, opts) => this._rpc('daemon:service', [action, opts])
  };
  servers = {
    list: () => this._rpc('servers:list'),
    external: () => this._rpc('servers:external'),
    start: (opts) => this._rpc('servers:start', [opts]),
    stop: (id) => this._rpc('servers:stop', [id]),
    restart: (id) => this._rpc('servers:restart', [id]),
    retryLowerNgl: (id, opts) => this._rpc('servers:retryLowerNgl', [id, opts]),
    logs: (id) => this._rpc('servers:logs', [id]),
    engineModels: (engineId, override) => this._rpc('servers:engineModels', [engineId, override]),
    addRemote: (opts) => this._rpc('servers:addRemote', [opts]),
    removeRemote: (id) => this._rpc('servers:removeRemote', [id]),
    testRemote: (idOrUrl) => this._rpc('servers:testRemote', [idOrUrl]),
    listSlots: (id) => this._rpc('server:listSlots', [id]),
    saveSlot: (id, slotId, filename) => this._rpc('server:saveSlot', [id, slotId, filename]),
    restoreSlot: (id, slotId, filename) => this._rpc('server:restoreSlot', [id, slotId, filename])
  };
  cluster = {
    listNodes: () => this._rpc('cluster:listNodes'),
    addNode: (node) => this._rpc('cluster:addNode', [node]),
    updateNode: (id, patch) => this._rpc('cluster:updateNode', [id, patch]),
    removeNode: (id) => this._rpc('cluster:removeNode', [id]),
    setEnabled: (id, enabled) => this._rpc('cluster:setEnabled', [id, enabled]),
    testNode: (target, opts) => this._rpc('cluster:testNode', [target, opts])
  };
  gateway = {
    status: () => this._rpc('gateway:status'),
    start: () => this._rpc('gateway:start'),
    stop: () => this._rpc('gateway:stop'),
    restart: () => this._rpc('gateway:restart'),
    applyConfig: () => this._rpc('gateway:applyConfig'),
    generateKey: () => this._rpc('gateway:generateKey'),
    rotateKey: () => this._rpc('gateway:rotateKey'),
    clearKey: () => this._rpc('gateway:clearKey')
  };
  monitorSample() { return this._rpc('monitor:sample'); }
  gpu = {
    inventory: () => this._rpc('gpu:inventory'),
    autoBalance: (opts) => this._rpc('gpu:autoBalance', [opts])
  };
  lab = {
    assess: (opts) => this._rpc('lab:assess', [opts]),
    runTest: (cfg) => this._rpc('lab:runTest', [cfg]),
    results: () => this._rpc('lab:results'),
    invalidate: (p) => this._rpc('lab:invalidate', [p])
  };
  profiles = {
    list: (opts) => this._rpc('profiles:list', [opts]),
    goals: () => this._rpc('profiles:goals'),
    saveOptimalProfile: (opts) => this._rpc('profiles:saveOptimalProfile', [opts])
  };
  diagnostics = {
    snapshot: () => this._rpc('diag:snapshot'),
    exportReport: () => this._rpc('diag:export')
  };
  openDataDir() { return this._rpc('shell:dataDir'); }
  voice = {
    status: () => this._rpc('voice:status'),
    speak: (text, opts) => this._rpc('voice:speak', [text, opts]),
    transcribe: (audio, opts) => this._rpc('voice:transcribe', [audio, opts]),
    voices: (opts) => this._rpc('voice:voices', [opts]),
    testTts: (opts) => this._rpc('voice:testTts', [opts]),
    testStt: (opts) => this._rpc('voice:testStt', [opts])
  };
  chat = {
    list: () => this._rpc('chat:list'),
    get: (id) => this._rpc('chat:get', [id]),
    create: (opts) => this._rpc('chat:create', [opts]),
    append: (id, msg, opts) => this._rpc('chat:append', [id, msg, opts]),
    updateMessage: (id, msgId, patch) => this._rpc('chat:updateMessage', [id, msgId, patch]),
    editMessage: (id, msgId, patch, opts) => this._rpc('chat:editMessage', [id, msgId, patch, opts]),
    selectVariant: (id, msgId, action) => this._rpc('chat:selectVariant', [id, msgId, action]),
    truncateFrom: (id, msgId, opts) => this._rpc('chat:truncateFrom', [id, msgId, opts]),
    setMeta: (id, patch) => this._rpc('chat:setMeta', [id, patch]),
    remove: (id) => this._rpc('chat:remove', [id]),
    search: (q) => this._rpc('chat:search', [q])
  };
  mcp = {
    list: () => this._rpc('mcp:list'),
    refresh: () => this._rpc('mcp:refresh'),
    tools: () => this._rpc('mcp:tools'),
    status: () => this._rpc('mcp:status'),
    connect: (url, token) => this._rpc('mcp:connect', [url, token]),
    disconnect: () => this._rpc('mcp:disconnect'),
    listTools: () => this._rpc('mcp:listTools'),
    callTool: (name, args) => this._rpc('mcp:callTool', [name, args]),
    setServers: (servers) => this._rpc('mcp:setServers', [servers]),
    setApproval: (name, allowed) => this._rpc('mcp:setApproval', [name, allowed])
  };
  workspace = {
    status: () => this._rpc('workspace:status'),
    tools: () => this._rpc('workspace:tools'),
    callTool: (name, args) => this._rpc('workspace:callTool', [name, args])
  };
  bench = {
    results: () => this._rpc('bench:results'),
    run: (cfg) => this._rpc('bench:run', [cfg]),
    runSweep: (cfg) => this._rpc('bench:runSweep', [cfg]),
    csv: (ids) => this._rpc('bench:csv', [ids]),
    remove: (id) => this._rpc('bench:remove', [id]),
    trackPid: (pid) => this._rpc('bench:trackPid', [pid])
  };
}
