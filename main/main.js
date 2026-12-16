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
const { createBackend } = require('./core/backend');
const { dispatch } = require('./core/rpc-dispatch');
const { DaemonClient } = require('./daemon-client');
const { CompatibilityLab } = require('./compatlab/lab');

// Prevent a second app instance (duplicate managed inference processes).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let win = null;
let backend = null;
let daemonClient = null;
let daemonEventsStop = null;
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
      sandbox: false,
      spellcheck: false
    }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.once('did-finish-load', () => flushPendingEvents());
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url); // links open in the default browser
    return { action: 'deny' };
  });
  win.on('closed', () => { win = null; });
}

/** RPC surface exposed to the renderer. */
function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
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
  handle('library:assess', (p, contextLength, slots) => rpc('library:assess', [p, contextLength, slots]));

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
  handle('servers:logs', id => rpc('servers:logs', [id]));
  handle('servers:addRemote', opts => rpc('servers:addRemote', [opts]));
  handle('servers:removeRemote', id => rpc('servers:removeRemote', [id]));
  handle('servers:testRemote', idOrUrl => rpc('servers:testRemote', [idOrUrl]));
  handle('servers:engineModels', (engineId, override) => rpc('servers:engineModels', [engineId, override]));

  // ---- conversations ----
  rpcHandle('chat:list', 'chat:list');
  handle('chat:get', id => rpc('chat:get', [id]));
  handle('chat:create', opts => rpc('chat:create', [opts || {}]));
  handle('chat:append', (id, msg) => rpc('chat:append', [id, msg]));
  handle('chat:updateMessage', (id, msgId, patch) => rpc('chat:updateMessage', [id, msgId, patch]));
  handle('chat:truncateFrom', (id, msgId, opts) => rpc('chat:truncateFrom', [id, msgId, opts]));
  handle('chat:setMeta', (id, patch) => rpc('chat:setMeta', [id, patch]));
  handle('chat:remove', id => rpc('chat:remove', [id]));
  handle('chat:search', q => rpc('chat:search', [q]));

  // ---- benchmark ----
  rpcHandle('bench:results', 'bench:results');
  handle('bench:run', cfg => rpc('bench:run', [cfg]));
  handle('bench:remove', id => rpc('bench:remove', [id]));
  ipcMain.on('bench:track-pid', (_e, pid) => {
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

  // ---- diagnostics ----
  rpcHandle('diag:snapshot', 'diag:snapshot');
  rpcHandle('diag:export', 'diag:export');

  // ---- headless daemon service controls ----
  rpcHandle('daemon:status', 'daemon:status');
  handle('daemon:service', (action, opts) => rpc('daemon:service', [action, opts || {}]));

  // ---- monitoring ----
  rpcHandle('monitor:sample', 'monitor:sample');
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
