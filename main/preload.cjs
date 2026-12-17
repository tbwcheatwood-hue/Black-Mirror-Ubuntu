'use strict';
/**
 * Preload: exposes a narrow, promise-based API to the renderer via
 * contextBridge. No Node primitives leak into the web context.
 */
const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res || res.ok !== true) {
    const err = new Error(res && res.error ? res.error : 'IPC call failed');
    err.code = res && res.code;
    throw err;
  }
  return res.data;
};

contextBridge.exposeInMainWorld('blackMirror', {
  // config
  getConfig: () => invoke('config:get'),
  setConfig: (path, value) => invoke('config:set', path, value),
  setParams: (patch) => invoke('config:setParams', patch),
  pickDirectory: () => invoke('dialog:directory'),
  pickFile: () => invoke('dialog:file'),
  pickExecutable: () => invoke('dialog:executable'),
  openDataDir: () => invoke('shell:dataDir'),

  // model library
  library: {
    refresh: () => invoke('library:refresh'),
    list: (filter) => invoke('library:list', filter),
    get: (p) => invoke('library:get', p),
    addScanDir: (dir) => invoke('library:addScanDir', dir),
    removeScanDir: (dir) => invoke('library:removeScanDir', dir),
    listScanDirs: () => invoke('library:listScanDirs'),
    importFile: (p) => invoke('library:importFile', p),
    toggleFavorite: (p) => invoke('library:toggleFavorite', p),
    setCategories: (p, cats) => invoke('library:setCategories', p, cats),
    categories: () => invoke('library:categories'),
    mmprojFor: (p) => invoke('library:mmprojFor', p),
    getProfile: (p) => invoke('library:getProfile', p),
    saveProfile: (p, prof) => invoke('library:saveProfile', p, prof),
    deleteProfile: (p) => invoke('library:deleteProfile', p),
    assess: (p, contextLength, slots, opts) => invoke('library:assess', p, contextLength, slots, opts),
    linkMmproj: (modelPath, mmprojPath) => invoke('library:linkMmproj', modelPath, mmprojPath),
    hfSearch: (opts) => invoke('library:hfSearch', opts),
    hfRepoFiles: (repoId, opts) => invoke('library:hfRepoFiles', repoId, opts),
    hfEstimate: (file, opts) => invoke('library:hfEstimate', file, opts),
    hfDownloadStart: (opts) => invoke('library:hfDownloadStart', opts),
    hfDownloadPause: (id) => invoke('library:hfDownloadPause', id),
    hfDownloadCancel: (id) => invoke('library:hfDownloadCancel', id),
    hfDownloadResume: (id) => invoke('library:hfDownloadResume', id),
    hfDownloads: () => invoke('library:hfDownloads')
  },

  // engines
  engines: {
    status: () => invoke('engines:status'),
    hardware: () => invoke('engines:hardware'),
    capabilities: (id) => invoke('engines:capabilities', id),
    install: (id) => invoke('engines:install', id),
    uninstall: (id, tag) => invoke('engines:uninstall', id, tag),
    setActive: (id, tag) => invoke('engines:setActive', id, tag),
    rollback: (id, tag) => invoke('engines:rollback', id, tag),
    registerCustomBinary: (id, opts) => invoke('engines:registerCustomBinary', id, opts),
    clearCustomBinary: (id) => invoke('engines:clearCustomBinary', id),
    setCustomPath: (id, p) => invoke('engines:setCustomPath', id, p),
    updateSettings: (id, s) => invoke('engines:updateSettings', id, s),
    paramSchema: () => invoke('engines:paramSchema')
  },

  // servers
  servers: {
    list: () => invoke('servers:list'),
    external: () => invoke('servers:external'),
    start: (opts) => invoke('servers:start', opts),
    stop: (id) => invoke('servers:stop', id),
    restart: (id) => invoke('servers:restart', id),
    retryLowerNgl: (id, opts) => invoke('servers:retryLowerNgl', id, opts),
    logs: (id) => invoke('servers:logs', id),
    engineModels: (engineId, override) => invoke('servers:engineModels', engineId, override),
    addRemote: (opts) => invoke('servers:addRemote', opts),
    removeRemote: (id) => invoke('servers:removeRemote', id),
    testRemote: (idOrUrl) => invoke('servers:testRemote', idOrUrl),
    listSlots: (id) => invoke('server:listSlots', id),
    saveSlot: (id, slotId, filename) => invoke('server:saveSlot', id, slotId, filename),
    restoreSlot: (id, slotId, filename) => invoke('server:restoreSlot', id, slotId, filename)
  },

  // distributed llama.cpp RPC workers
  cluster: {
    listNodes: () => invoke('cluster:listNodes'),
    addNode: (node) => invoke('cluster:addNode', node),
    updateNode: (id, patch) => invoke('cluster:updateNode', id, patch),
    removeNode: (id) => invoke('cluster:removeNode', id),
    setEnabled: (id, enabled) => invoke('cluster:setEnabled', id, enabled),
    testNode: (target, opts) => invoke('cluster:testNode', target, opts)
  },

  // unified OpenAI-compatible gateway
  gateway: {
    status: () => invoke('gateway:status'),
    start: () => invoke('gateway:start'),
    stop: () => invoke('gateway:stop'),
    restart: () => invoke('gateway:restart'),
    applyConfig: () => invoke('gateway:applyConfig'),
    generateKey: () => invoke('gateway:generateKey'),
    rotateKey: () => invoke('gateway:rotateKey'),
    clearKey: () => invoke('gateway:clearKey')
  },

  // monitoring
  monitorSample: () => invoke('monitor:sample'),

  // GPU inventory + multi-GPU auto-balance
  gpu: {
    inventory: () => invoke('gpu:inventory'),
    autoBalance: (opts) => invoke('gpu:autoBalance', opts)
  },

  // compatibility lab
  lab: {
    assess: (opts) => invoke('lab:assess', opts),
    runTest: (cfg) => invoke('lab:runTest', cfg),
    results: () => invoke('lab:results'),
    invalidate: (p) => invoke('lab:invalidate', p)
  },

  // recommended profiles
  profiles: {
    list: (opts) => invoke('profiles:list', opts),
    goals: () => invoke('profiles:goals'),
    saveOptimalProfile: (opts) => invoke('profiles:saveOptimalProfile', opts)
  },

  // diagnostics
  diagnostics: {
    snapshot: () => invoke('diag:snapshot'),
    exportReport: () => invoke('diag:export')
  },

  enginesExtra: {
    checkUpdate: (id) => invoke('engines:checkUpdate', id)
  },

  // headless daemon / systemd user service controls
  daemon: {
    status: () => invoke('daemon:status'),
    service: (action, opts) => invoke('daemon:service', action, opts)
  },

  // local voice (TTS/STT)
  voice: {
    status: () => invoke('voice:status'),
    speak: (text, opts) => invoke('voice:speak', text, opts),
    transcribe: (audio, opts) => invoke('voice:transcribe', audio, opts),
    voices: (opts) => invoke('voice:voices', opts),
    testTts: (opts) => invoke('voice:testTts', opts),
    testStt: (opts) => invoke('voice:testStt', opts)
  },

  // conversations
  chat: {
    list: () => invoke('chat:list'),
    get: (id) => invoke('chat:get', id),
    create: (opts) => invoke('chat:create', opts),
    append: (id, msg, opts) => invoke('chat:append', id, msg, opts),
    updateMessage: (id, msgId, patch) => invoke('chat:updateMessage', id, msgId, patch),
    editMessage: (id, msgId, patch, opts) => invoke('chat:editMessage', id, msgId, patch, opts),
    selectVariant: (id, msgId, action) => invoke('chat:selectVariant', id, msgId, action),
    truncateFrom: (id, msgId, opts) => invoke('chat:truncateFrom', id, msgId, opts),
    setMeta: (id, patch) => invoke('chat:setMeta', id, patch),
    remove: (id) => invoke('chat:remove', id),
    search: (q) => invoke('chat:search', q)
  },

  // MCP tools
  mcp: {
    list: () => invoke('mcp:list'),
    refresh: () => invoke('mcp:refresh'),
    tools: () => invoke('mcp:tools'),
    status: () => invoke('mcp:status'),
    connect: (url, token) => invoke('mcp:connect', url, token),
    oauthConnect: () => invoke('mcp:oauthConnect'),
    disconnect: () => invoke('mcp:disconnect'),
    listTools: () => invoke('mcp:listTools'),
    callTool: (name, args, opts) => invoke('mcp:callTool', name, args, opts),
    setServers: (servers) => invoke('mcp:setServers', servers),
    setApproval: (name, allowed) => invoke('mcp:setApproval', name, allowed)
  },

  // local workspace coding tools
  workspace: {
    status: () => invoke('workspace:status'),
    tools: () => invoke('workspace:tools'),
    callTool: (name, args) => invoke('workspace:callTool', name, args)
  },

  // agent skills (SKILL.md progressive disclosure)
  skills: {
    list: (opts) => invoke('skills:list', opts),
    get: (name) => invoke('skills:get', name),
    readRef: (name, ref) => invoke('skills:readRef', name, ref),
    toggle: (name, enabled) => invoke('skills:toggle', name, enabled),
    saveUserSkill: (skill) => invoke('skills:saveUserSkill', skill),
    deleteUserSkill: (name) => invoke('skills:deleteUserSkill', name),
    importSkill: (opts) => invoke('skills:importSkill', opts),
    exportSkill: (name, opts) => invoke('skills:exportSkill', name, opts),
    loadWorkspaceAgentsMd: (opts) => invoke('skills:loadWorkspaceAgentsMd', opts)
  },

  // benchmark
  bench: {
    results: () => invoke('bench:results'),
    run: (cfg) => invoke('bench:run', cfg),
    runSweep: (cfg) => invoke('bench:runSweep', cfg),
    csv: (ids) => invoke('bench:csv', ids),
    remove: (id) => invoke('bench:remove', id),
    trackPid: (pid) => {
      if (!(pid === null || (Number.isInteger(pid) && pid > 0 && pid <= 2147483647))) {
        throw new TypeError('Invalid PID');
      }
      ipcRenderer.send('bench:track-pid', pid);
    }
  },

  // push events from main
  on: (channel, handler) => {
    const allowed = ['server-event', 'server-state', 'server-log', 'monitor-sample', 'engine-install-progress', 'library-updated', 'library-download-progress', 'bench-progress', 'recovery-report', 'lab-progress', 'gateway-event', 'mcp-event'];
    if (!allowed.includes(channel)) throw new Error(`channel not allowed: ${channel}`);
    if (typeof handler !== 'function') throw new TypeError('Event handler must be a function');
    const wrapped = (_e, payload) => handler(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },

  platform: process.platform,
  versions: {
    app: '1.2.2',
    electron: process.versions.electron || null,
    node: process.versions.node || null
  }
});
