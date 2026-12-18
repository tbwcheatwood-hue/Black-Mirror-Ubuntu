'use strict';
/**
 * Black Mirror — Electron main process.
 *
 * Uses the shared plain-Node backend or attaches to a running headless
 * daemon. Only this file and preload.cjs know about Electron APIs.
 */
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

const { defaultAppDataDir } = require('./core/util');
const { Logger } = require('./core/log');
const { Config } = require('./core/config');
const { createBackend } = require('./core/backend');
const { dispatch } = require('./core/rpc-dispatch');
const { DaemonClient } = require('./daemon-client');
const { CompatibilityLab } = require('./compatlab/lab');
const { attachNavigationGuards, isTrustedIpcEvent, validateIpcArgs, openExternalSafely, APP_CSP } = require('./core/security');
const { McpBridgeClient } = require('./mcp/client');
const { oauthConnect } = require('./mcp/oauth');
const { WorkspaceTools } = require('./workspace/tools');
const { SkillRegistry, WorkspaceAgentsLoader, McpSkillsClient } = require('./skills/registry');
const BMAgentTools = require('../renderer/js/agenttools');

const APP_ENTRY_FILE = path.join(__dirname, '..', 'renderer', 'index.html');

// Prevent a second app instance (duplicate managed inference processes).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let win = null;
let backend = null;
let daemonClient = null;
let daemonEventsStop = null;
let bridgeMcp = null;
let localTools = null;
let skillsRegistry = null;
let agentsMdLoader = null;
let oauthConnectPromise = null;
let logger = null;
let rendererReady = false;
const pendingEvents = [];

function dataDir() {
  // %APPDATA%/BlackMirror on Windows; env override honored for dev.
  return process.env.BLACK_MIRROR_DATA_DIR || defaultAppDataDir();
}

function send(channel, payload) {
  if (!win || win.isDestroyed()) return;
  if (!rendererReady) {
    pendingEvents.push({ channel, payload });
    if (pendingEvents.length > 400) pendingEvents.shift();
    return;
  }
  win.webContents.send(channel, payload);
}

function flushPendingEvents() {
  rendererReady = true;
  if (!win || win.isDestroyed()) return;
  for (const ev of pendingEvents.splice(0, pendingEvents.length)) {
    win.webContents.send(ev.channel, ev.payload);
  }
}

/** Forward events polled from a running daemon to the renderer. */
function forwardDaemonEvent(ev) {
  if (!ev) return;
  if (ev.channel === 'server-log') send('server-log', ev.payload);
  else send(ev.channel, ev.payload);
}

async function rpc(method, args = []) {
  if (daemonClient) return daemonClient.call(method, args);
  if (!backend) throw new Error('Black Mirror backend is not initialized');
  return dispatch(backend, method, args);
}

/** Electron-specific CompatibilityLab factory (uses Electron's app version). */
function labFactory({ controller, registry, logger: labLogger, dd, onEvent }) {
  return new CompatibilityLab(controller, registry, labLogger, {
    dataDir: dd,
    appVersion: app.getVersion ? app.getVersion() : '1.2.2',
    onEvent
  });
}

function installCspHeaders(session) {
  if (!session || !session.webRequest || typeof session.webRequest.onHeadersReceived !== 'function') return;
  session.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...(details.responseHeaders || {}) };
    let isAppFile = false;
    try { isAppFile = /^file:\/\//i.test(String(details.url || '')); } catch (_) { isAppFile = false; }
    if (isAppFile) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-security-policy') delete headers[key];
      }
      headers['Content-Security-Policy'] = [APP_CSP];
    }
    callback({ responseHeaders: headers });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#08070c',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      allowRunningInsecureContent: false,
      webSecurity: true,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false
    }
  });
  installCspHeaders(win.webContents.session);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.once('did-finish-load', () => flushPendingEvents());
  win.once('ready-to-show', () => win.show());
  attachNavigationGuards(win.webContents, shell, APP_ENTRY_FILE);
  win.on('closed', () => { win = null; });
}

/** RPC surface exposed to the renderer. */
function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedIpcEvent(event, APP_ENTRY_FILE)) {
      logger.warn('ipc', `${channel} rejected: untrusted sender`);
      return { ok: false, error: 'Untrusted IPC sender', code: 'untrusted-sender' };
    }
    const check = validateIpcArgs(channel, args);
    if (!check.ok) {
      logger.warn('ipc', `${channel} rejected: invalid arguments`);
      return { ok: false, error: check.error || 'Invalid IPC arguments', code: 'invalid-args' };
    }
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      logger.warn('ipc', `${channel} failed: ${e.message}`);
      return { ok: false, error: e.message, code: e.code || null };
    }
  });

  const rpcHandle = (channel, method) => handle(channel, (...args) => rpc(method, args));

  // ---- config ----
  handle('config:get', () => rpc('config:get', []));
  handle('config:set', (p, value) => rpc('config:set', [p, value]));
  handle('config:setParams', patch => rpc('config:setParams', [patch]));
  handle('dialog:directory', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a model directory', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return r.filePaths[0];
  });
  handle('dialog:file', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a GGUF file',
      properties: ['openFile'],
      filters: [{ name: 'GGUF models', extensions: ['gguf'] }, { name: 'All files', extensions: ['*'] }]
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return r.filePaths[0];
  });
  handle('dialog:executable', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose an engine executable',
      properties: ['openFile'],
      filters: [{ name: 'All files', extensions: ['*'] }]
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return r.filePaths[0];
  });
  handle('shell:dataDir', async () => {
    const dd = dataDir();
    try { await shell.openPath(dd); } catch (_) { /* still return the path */ }
    return dd;
  });

  // ---- library ----
  rpcHandle('library:refresh', 'library:refresh');
  handle('library:list', filter => rpc('library:list', [filter || {}]));
  handle('library:get', p => rpc('library:get', [p]));
  handle('library:addScanDir', dir => rpc('library:addScanDir', [dir]));
  handle('library:removeScanDir', dir => rpc('library:removeScanDir', [dir]));
  handle('library:listScanDirs', () => rpc('library:listScanDirs', []));
  handle('library:importFile', p => rpc('library:importFile', [p]));
  handle('library:toggleFavorite', p => rpc('library:toggleFavorite', [p]));
  handle('library:setCategories', (p, cats) => rpc('library:setCategories', [p, cats]));
  handle('library:categories', () => rpc('library:categories', []));
  handle('library:mmprojFor', p => rpc('library:mmprojFor', [p]));
  handle('library:getProfile', p => rpc('library:getProfile', [p]));
  handle('library:saveProfile', (p, prof) => rpc('library:saveProfile', [p, prof]));
  handle('library:deleteProfile', p => rpc('library:deleteProfile', [p]));
  handle('library:assess', (p, contextLength, slots, opts) => rpc('library:assess', [p, contextLength, slots, opts || {}]));
  handle('library:linkMmproj', (modelPath, mmprojPath) => rpc('library:linkMmproj', [modelPath, mmprojPath]));
  handle('library:hfSearch', opts => rpc('library:hfSearch', [opts || {}]));
  handle('library:hfRepoFiles', (repoId, opts) => rpc('library:hfRepoFiles', [repoId, opts || {}]));
  handle('library:hfEstimate', (file, opts) => rpc('library:hfEstimate', [file, opts || {}]));
  handle('library:hfDownloadStart', opts => rpc('library:hfDownloadStart', [opts || {}]));
  handle('library:hfDownloadPause', id => rpc('library:hfDownloadPause', [id]));
  handle('library:hfDownloadCancel', id => rpc('library:hfDownloadCancel', [id]));
  handle('library:hfDownloadResume', id => rpc('library:hfDownloadResume', [id]));
  handle('library:hfDownloads', () => rpc('library:hfDownloads', []));

  // ---- engines ----
  rpcHandle('engines:status', 'engines:status');
  rpcHandle('engines:hardware', 'engines:hardware');
  handle('engines:capabilities', engineId => rpc('engines:capabilities', [engineId]));
  handle('engines:install', (engineId, opts) => rpc('engines:install', [engineId, opts || {}]));
  handle('engines:uninstall', (engineId, tag) => rpc('engines:uninstall', [engineId, tag]));
  handle('engines:setActive', (engineId, tag) => rpc('engines:setActive', [engineId, tag]));
  handle('engines:rollback', (engineId, tag) => rpc('engines:rollback', [engineId, tag]));
  handle('engines:registerCustomBinary', (engineId, opts) => rpc('engines:registerCustomBinary', [engineId, opts || {}]));
  handle('engines:clearCustomBinary', engineId => rpc('engines:clearCustomBinary', [engineId]));
  handle('engines:setCustomPath', (engineId, p) => rpc('engines:setCustomPath', [engineId, p]));
  handle('engines:updateSettings', (engineId, s) => rpc('engines:updateSettings', [engineId, s]));
  rpcHandle('engines:paramSchema', 'engines:paramSchema');
  handle('engines:checkUpdate', engineId => rpc('engines:checkUpdate', [engineId]));

  // ---- servers ----
  rpcHandle('servers:list', 'servers:list');
  rpcHandle('servers:external', 'servers:external');
  handle('servers:start', opts => rpc('servers:start', [opts]));
  handle('servers:stop', id => rpc('servers:stop', [id]));
  handle('servers:restart', id => rpc('servers:restart', [id]));
  handle('servers:retryLowerNgl', (id, opts) => rpc('servers:retryLowerNgl', [id, opts || {}]));
  handle('servers:logs', id => rpc('servers:logs', [id]));
  handle('servers:addRemote', opts => rpc('servers:addRemote', [opts]));
  handle('servers:removeRemote', id => rpc('servers:removeRemote', [id]));
  handle('servers:testRemote', idOrUrl => rpc('servers:testRemote', [idOrUrl]));
  handle('servers:engineModels', (engineId, override) => rpc('servers:engineModels', [engineId, override]));
  handle('server:listSlots', id => rpc('server:listSlots', [id]));
  handle('server:saveSlot', (id, slotId, filename) => rpc('server:saveSlot', [id, slotId, filename]));
  handle('server:restoreSlot', (id, slotId, filename) => rpc('server:restoreSlot', [id, slotId, filename]));

  // ---- distributed RPC cluster ----
  rpcHandle('cluster:listNodes', 'cluster:listNodes');
  handle('cluster:addNode', node => rpc('cluster:addNode', [node || {}]));
  handle('cluster:updateNode', (id, patch) => rpc('cluster:updateNode', [id, patch || {}]));
  handle('cluster:removeNode', id => rpc('cluster:removeNode', [id]));
  handle('cluster:setEnabled', (id, enabled) => rpc('cluster:setEnabled', [id, enabled]));
  handle('cluster:testNode', (target, opts) => rpc('cluster:testNode', [target, opts || {}]));

  // ---- conversations ----
  rpcHandle('chat:list', 'chat:list');
  handle('chat:get', id => rpc('chat:get', [id]));
  handle('chat:create', opts => rpc('chat:create', [opts || {}]));
  handle('chat:append', (id, msg, opts) => rpc('chat:append', [id, msg, opts || {}]));
  handle('chat:updateMessage', (id, msgId, patch) => rpc('chat:updateMessage', [id, msgId, patch]));
  handle('chat:editMessage', (id, msgId, patch, opts) => rpc('chat:editMessage', [id, msgId, patch, opts || {}]));
  handle('chat:selectVariant', (id, msgId, action) => rpc('chat:selectVariant', [id, msgId, action]));
  handle('chat:truncateFrom', (id, msgId, opts) => rpc('chat:truncateFrom', [id, msgId, opts]));
  handle('chat:setMeta', (id, patch) => rpc('chat:setMeta', [id, patch]));
  handle('chat:remove', id => rpc('chat:remove', [id]));
  handle('chat:search', q => rpc('chat:search', [q]));

  // ---- local voice (TTS/STT) ----
  rpcHandle('voice:status', 'voice:status');
  handle('voice:speak', (text, opts) => rpc('voice:speak', [text, opts || {}]));
  handle('voice:transcribe', (audio, opts) => rpc('voice:transcribe', [audio, opts || {}]));
  handle('voice:voices', opts => rpc('voice:voices', [opts || {}]));
  handle('voice:testTts', opts => rpc('voice:testTts', [opts || {}]));
  handle('voice:testStt', opts => rpc('voice:testStt', [opts || {}]));

  // ---- MCP tools ----
  rpcHandle('mcp:list', 'mcp:list');
  rpcHandle('mcp:refresh', 'mcp:refresh');
  rpcHandle('mcp:tools', 'mcp:tools');
  handle('mcp:status', () => bridgeMcp.getStatus());
  handle('mcp:connect', (url, token) => bridgeMcp.connect(url, token));
  handle('mcp:oauthConnect', () => {
    if (oauthConnectPromise) return oauthConnectPromise;
    oauthConnectPromise = (async () => {
      const cfg = bridgeMcp.config;
      const bridgeUrl = cfg && typeof cfg.get === 'function'
        ? cfg.get('mcp.bridgeUrl', bridgeMcp.getStatus().url)
        : bridgeMcp.getStatus().url;
      const auth = await oauthConnect({
        bridgeUrl,
        openExternal: async target => {
          if (!openExternalSafely(shell, target)) throw new Error('Refusing to open an unsafe OAuth URL');
        },
        logger
      });
      if (cfg && typeof cfg.set === 'function') {
        cfg.set('mcp.bridgeToken', auth.accessToken);
        cfg.set('mcp.bridgeRefreshToken', auth.refreshToken || null);
        cfg.set('mcp.bridgeClientId', auth.clientId || null);
        cfg.set('mcp.bridgeClientSecret', auth.clientSecret || null);
      }
      await bridgeMcp.disconnect();
      return bridgeMcp.connect();
    })().finally(() => { oauthConnectPromise = null; });
    return oauthConnectPromise;
  });
  handle('mcp:disconnect', () => bridgeMcp.disconnect());
  handle('mcp:listTools', async () => {
    const local = localTools ? localTools.tools() : [];
    const workspaceRoot = localTools ? localTools.root() : null;
    let mcpTools = [];
    let mcpError = null;
    let status = null;
    try {
      mcpTools = await bridgeMcp.listTools();
      status = bridgeMcp.getStatus();
    } catch (e) {
      mcpError = e && e.message ? e.message : String(e);
      status = bridgeMcp.getStatus();
    }
    // Do not hide bridge tools behind the bridge read-only/workspace policy.
    const merge = BMAgentTools.mergeSessionTools({
      localTools: local,
      mcpTools,
      policy: null,
      workspaceRoot,
      requireWritable: false,
      cause: mcpError ? `MCP tool discovery failed: ${mcpError}` : null
    });
    const blocked = bridgeMcp.getBlockedTools ? bridgeMcp.getBlockedTools() : [];
    for (const item of merge.blockedTools) {
      if (!blocked.some(b => b.name === item.name)) blocked.push(item);
    }
    return {
      tools: mcpTools,
      openAITools: merge.tools,
      localTools: local,
      localNames: merge.localNames,
      mcpNames: merge.mcpNames,
      blockedTools: blocked,
      policy: merge.policy,
      toolKinds: merge.toolKinds,
      kinds: merge.kinds,
      writableCount: merge.writableCount,
      writesBlocked: !!merge.writesBlocked || !!(status && status.writesBlocked),
      workspaceRoot,
      status,
      mcpError
    };
  });
  handle('mcp:callTool', async (name, args, opts) => {
    // Local workspace tools win for local file operations. Bridge tools use
    // their own names; legacy configured servers keep `server__tool`.
    if (localTools && localTools.owns(name)) return localTools.execute(name, args);
    if (bridgeMcp.hasTool(name)) return bridgeMcp.callTool(name, args, opts || {});
    try {
      return await rpc('mcp:callTool', [name, args]);
    } catch (legacyError) {
      try {
        await bridgeMcp.connect();
        return await bridgeMcp.callTool(name, args, opts || {});
      } catch (bridgeError) {
        if (/unknown mcp tool/i.test(String(legacyError.message || ''))) throw bridgeError;
        throw legacyError;
      }
    }
  });
  handle('mcp:setServers', servers => rpc('mcp:setServers', [servers]));
  handle('mcp:setApproval', (name, allowed) => rpc('mcp:setApproval', [name, allowed]));

  // ---- local workspace coding tools ----
  handle('workspace:status', () => {
    if (!localTools) throw new Error('Local workspace tools are not initialized');
    return localTools.status();
  });
  handle('workspace:tools', () => {
    if (!localTools) throw new Error('Local workspace tools are not initialized');
    return localTools.tools();
  });
  handle('workspace:callTool', async (name, args) => {
    if (!localTools) throw new Error('Local workspace tools are not initialized');
    if (!localTools.owns(name)) throw new Error(`Unknown local workspace tool: ${name}`);
    return localTools.execute(name, args);
  });

  // ---- agent skills (SKILL.md progressive disclosure) ----
  handle('skills:list', opts => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    return skillsRegistry.list(opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {});
  });
  handle('skills:get', name => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    return skillsRegistry.getSkill(name);
  });
  handle('skills:readRef', (name, ref) => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    return skillsRegistry.readRef(name, ref);
  });
  handle('skills:toggle', (name, enabled) => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    return skillsRegistry.toggle(name, enabled);
  });
  handle('skills:saveUserSkill', skill => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    return skillsRegistry.saveUserSkill(skill);
  });
  handle('skills:deleteUserSkill', name => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    return skillsRegistry.deleteUserSkill(name);
  });
  handle('skills:importSkill', async opts => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    const o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    let sourcePath = typeof o.path === 'string' && o.path.trim() ? o.path.trim() : null;
    const kind = o.kind === 'zip' ? 'zip' : 'folder';
    if (!sourcePath) {
      if (!win || !dialog || typeof dialog.showOpenDialog !== 'function') {
        throw new Error('A file dialog is unavailable; pass an import path');
      }
      const picked = kind === 'zip'
        ? await dialog.showOpenDialog(win, {
          title: 'Import skill ZIP',
          properties: ['openFile'],
          filters: [{ name: 'Skill ZIP', extensions: ['zip'] }]
        })
        : await dialog.showOpenDialog(win, {
          title: 'Import skill folder',
          properties: ['openDirectory']
        });
      if (picked.canceled || !picked.filePaths || !picked.filePaths.length) return { canceled: true };
      sourcePath = picked.filePaths[0];
    }
    return skillsRegistry.importSkill({ path: sourcePath, overwrite: o.overwrite === true });
  });
  handle('skills:exportSkill', async (name, opts) => {
    if (!skillsRegistry) throw new Error('Skills registry is not initialized');
    const o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    const result = await skillsRegistry.exportSkill(name);
    let dest = typeof o.path === 'string' && o.path.trim() ? o.path.trim() : null;
    if (!dest) {
      if (!win || !dialog || typeof dialog.showSaveDialog !== 'function') {
        throw new Error('A save dialog is unavailable; pass an export path');
      }
      const picked = await dialog.showSaveDialog(win, {
        title: 'Export skill',
        defaultPath: result.filename,
        filters: [{ name: 'Skill ZIP', extensions: ['zip'] }]
      });
      if (picked.canceled || !picked.filePath) return { canceled: true };
      dest = picked.filePath;
    }
    fs.writeFileSync(dest, result.buffer);
    return { saved: true, path: dest, name: result.name, references: result.references };
  });
  handle('skills:loadWorkspaceAgentsMd', opts => {
    if (!agentsMdLoader) throw new Error('Workspace AGENTS.md loader is not initialized');
    return agentsMdLoader.load(opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {});
  });

  // ---- benchmark ----
  rpcHandle('bench:results', 'bench:results');
  handle('bench:run', cfg => rpc('bench:run', [cfg]));
  handle('bench:runSweep', cfg => rpc('bench:runSweep', [cfg]));
  handle('bench:csv', ids => rpc('bench:csv', [ids]));
  handle('bench:remove', id => rpc('bench:remove', [id]));
  ipcMain.on('bench:track-pid', (event, pid) => {
    if (!isTrustedIpcEvent(event, APP_ENTRY_FILE)) {
      logger.warn('ipc', 'bench:track-pid rejected: untrusted sender');
      return;
    }
    if (!(pid === null || (Number.isInteger(pid) && pid > 0 && pid <= 2147483647))) {
      logger.warn('ipc', 'bench:track-pid rejected: invalid pid');
      return;
    }
    if (daemonClient) daemonClient.call('bench:trackPid', [pid]).catch(() => {});
    else if (backend && backend.bus) backend.bus.emit('bench:pid', pid);
  });

  // ---- compatibility lab ----
  handle('lab:assess', opts => rpc('lab:assess', [opts]));
  handle('lab:runTest', cfg => rpc('lab:runTest', [cfg]));
  rpcHandle('lab:results', 'lab:results');
  handle('lab:invalidate', modelPath => rpc('lab:invalidate', [modelPath]));

  // ---- recommended profiles ----
  handle('profiles:list', opts => rpc('profiles:list', [opts]));
  rpcHandle('profiles:goals', 'profiles:goals');
  handle('profiles:saveOptimalProfile', opts => rpc('profiles:saveOptimalProfile', [opts || {}]));

  // ---- diagnostics ----
  rpcHandle('diag:snapshot', 'diag:snapshot');
  rpcHandle('diag:export', 'diag:export');

  // ---- headless daemon service controls ----
  rpcHandle('daemon:status', 'daemon:status');
  handle('daemon:service', (action, opts) => rpc('daemon:service', [action, opts || {}]));

  // ---- unified OpenAI gateway ----
  rpcHandle('gateway:status', 'gateway:status');
  rpcHandle('gateway:start', 'gateway:start');
  rpcHandle('gateway:stop', 'gateway:stop');
  rpcHandle('gateway:restart', 'gateway:restart');
  rpcHandle('gateway:applyConfig', 'gateway:applyConfig');
  rpcHandle('gateway:generateKey', 'gateway:generateKey');
  rpcHandle('gateway:rotateKey', 'gateway:rotateKey');
  rpcHandle('gateway:clearKey', 'gateway:clearKey');

  // ---- monitoring / GPU telemetry ----
  rpcHandle('monitor:sample', 'monitor:sample');
  rpcHandle('gpu:inventory', 'gpu:inventory');
  handle('gpu:autoBalance', opts => rpc('gpu:autoBalance', [opts || {}]));
}

function registerAppLifecycle() {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    const dd = dataDir();
    fs.mkdirSync(dd, { recursive: true });

    // Attach to an already-running headless daemon when possible. This
    // prevents a second backend/controller from spawning duplicate servers.
    try { daemonClient = await DaemonClient.discover(dd); } catch (_) { daemonClient = null; }

    if (daemonClient) {
      logger = new Logger(null, process.env.BLACK_MIRROR_LOG_LEVEL || 'info');
      logger.info('app', `attached to running Black Mirror daemon at ${daemonClient.baseUrl} (data dir ${dd})`);
    } else {
      backend = createBackend({
        dataDir: dd,
        send: (channel, payload) => send(channel, payload),
        appVersion: app.getVersion ? app.getVersion() : '1.2.2',
        labFactory
      });
      logger = backend.logger;
      logger.info('app', `Black Mirror starting; data dir ${dd}`);
    }

    // tim-mcp-bridge is a stdio MCP server by default. The client starts the
    // configured launcher as a session child; HTTP mode only connects to an
    // external endpoint. The bridge's own files and service stay untouched.
    const bridgeConfig = backend ? backend.config : new Config(dd);
    localTools = backend && backend.workspaceTools
      ? backend.workspaceTools
      : new WorkspaceTools({ dataDir: dd, config: bridgeConfig });
    bridgeMcp = new McpBridgeClient({
      config: bridgeConfig,
      logger,
      workspaceRoot: () => localTools.root(),
      onEvent: event => send('mcp-event', event)
    });
    skillsRegistry = new SkillRegistry({
      config: bridgeConfig,
      logger,
      builtinDir: path.join(__dirname, '..', 'skills'),
      mcpSkills: McpSkillsClient.fromBridge(bridgeMcp, { serverName: 'tim-mcp-bridge', logger })
    });
    agentsMdLoader = new WorkspaceAgentsLoader({
      bridge: bridgeMcp,
      config: bridgeConfig,
      logger
    });

    registerIpc();
    createWindow();

    if (backend) {
      // Recovery + library warm-up are done by the shared backend; events are
      // buffered by send() until the renderer finishes loading.
      backend.start().catch(e => logger.warn('app', `backend start failed: ${e.message}`));
    } else if (daemonClient) {
      const startPolling = () => {
        if (daemonEventsStop) return;
        daemonEventsStop = daemonClient.startEvents(forwardDaemonEvent);
      };
      if (win && win.webContents) win.webContents.once('did-finish-load', startPolling);
      else startPolling();
    }
  });

  // Clean shutdown: only stop servers when this process owns the backend.
  // When attached to a daemon, leave the daemon and its servers running.
  let shuttingDown = false;
  app.on('before-quit', async (event) => {
    if (shuttingDown) return;
    shuttingDown = true;
    event.preventDefault();
    try {
      if (daemonEventsStop) { try { daemonEventsStop(); } catch (_) { /* ignore */ } daemonEventsStop = null; }
      if (bridgeMcp) {
        try { await bridgeMcp.disconnect(); } catch (_) { /* bridge is external; ignore close errors */ }
      }
      if (daemonClient) {
        logger.info('app', 'shutdown: detaching from daemon (daemon left running)');
        daemonClient.close();
        logger.close();
      } else if (backend) {
        await backend.stop('app-shutdown');
      } else if (logger) {
        logger.close();
      }
    } catch (e) {
      try { logger.error('app', `shutdown error: ${e.message}`); } catch (_) { /* ignore */ }
    }
    app.exit(0);
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

registerAppLifecycle();
