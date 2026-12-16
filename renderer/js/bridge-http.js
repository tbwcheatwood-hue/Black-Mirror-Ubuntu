'use strict';
/** HTTP bridge for the Ubuntu live-preview backend (same methods as preload). */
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
    this._timer = setInterval(() => this._poll().catch(() => {}), 1500);
    this.platform = 'linux';
    this.versions = { app: '1.2.2', electron: null, node: null };
    this._poll().catch(() => {});
  }
  async _rpc(method, args) {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, args: args || [] })
    });
    const j = await res.json();
    if (!j || j.ok !== true) {
      const err = new Error(j && j.error ? j.error : 'request failed');
      err.code = j && j.code;
      throw err;
    }
    return j.data;
  }
  async _poll() {
    const batch = await this._rpc('events:poll', []);
    if (batch && batch.platform) this.platform = batch.platform;
    if (batch && batch.versions) this.versions = batch.versions;
    for (const ev of (batch && batch.events) || []) {
      for (const h of (this._listeners[ev.channel] || [])) {
        try { h(ev.payload); } catch (_) { /* ignore */ }
      }
    }
  }
  on(channel, handler) {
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
    assess: (p, contextLength, slots) => this._rpc('library:assess', [p, contextLength, slots])
  };
  engines = {
    status: () => this._rpc('engines:status'),
    hardware: () => this._rpc('engines:hardware'),
    capabilities: (id) => this._rpc('engines:capabilities', [id]),
    install: (id) => this._rpc('engines:install', [id]),
    uninstall: (id, tag) => this._rpc('engines:uninstall', [id, tag]),
    setActive: (id, tag) => this._rpc('engines:setActive', [id, tag]),
    setCustomPath: (id, p) => this._rpc('engines:setCustomPath', [id, p]),
    updateSettings: (id, s) => this._rpc('engines:updateSettings', [id, s]),
    paramSchema: () => this._rpc('engines:paramSchema')
  };
  enginesExtra = { checkUpdate: (id) => this._rpc('engines:checkUpdate', [id]) };
  servers = {
    list: () => this._rpc('servers:list'),
    external: () => this._rpc('servers:external'),
    start: (opts) => this._rpc('servers:start', [opts]),
    stop: (id) => this._rpc('servers:stop', [id]),
    restart: (id) => this._rpc('servers:restart', [id]),
    logs: (id) => this._rpc('servers:logs', [id]),
    engineModels: (engineId, override) => this._rpc('servers:engineModels', [engineId, override]),
    addRemote: (opts) => this._rpc('servers:addRemote', [opts]),
    removeRemote: (id) => this._rpc('servers:removeRemote', [id]),
    testRemote: (idOrUrl) => this._rpc('servers:testRemote', [idOrUrl])
  };
  monitorSample() { return this._rpc('monitor:sample'); }
  lab = {
    assess: (opts) => this._rpc('lab:assess', [opts]),
    runTest: (cfg) => this._rpc('lab:runTest', [cfg]),
    results: () => this._rpc('lab:results'),
    invalidate: (p) => this._rpc('lab:invalidate', [p])
  };
  profiles = {
    list: (opts) => this._rpc('profiles:list', [opts]),
    goals: () => this._rpc('profiles:goals')
  };
  diagnostics = {
    snapshot: () => this._rpc('diag:snapshot'),
    exportReport: () => this._rpc('diag:export')
  };
  openDataDir() { return this._rpc('shell:dataDir'); }
  chat = {
    list: () => this._rpc('chat:list'),
    get: (id) => this._rpc('chat:get', [id]),
    create: (opts) => this._rpc('chat:create', [opts]),
    append: (id, msg) => this._rpc('chat:append', [id, msg]),
    updateMessage: (id, msgId, patch) => this._rpc('chat:updateMessage', [id, msgId, patch]),
    truncateFrom: (id, msgId, opts) => this._rpc('chat:truncateFrom', [id, msgId, opts]),
    setMeta: (id, patch) => this._rpc('chat:setMeta', [id, patch]),
    remove: (id) => this._rpc('chat:remove', [id]),
    search: (q) => this._rpc('chat:search', [q])
  };
  bench = {
    results: () => this._rpc('bench:results'),
    run: (cfg) => this._rpc('bench:run', [cfg]),
    remove: (id) => this._rpc('bench:remove', [id]),
    trackPid: (pid) => this._rpc('bench:trackPid', [pid])
  };
}

