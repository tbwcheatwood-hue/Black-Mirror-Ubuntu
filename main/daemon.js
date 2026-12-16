'use strict';
/**
 * Black Mirror headless daemon.
 *
 * Runs the plain-Node backend (config, registry, installer, server controller,
 * monitor, compatibility lab, benchmark runner and RPC surface) without
 * Electron. Serves the same RPC methods the Electron preload calls and writes
 * <dataDir>/daemon.json so the GUI can attach instead of spawning duplicates.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { createBackend, dataDirFromEnv } = require('./core/backend');
const { createRpcResponder, isAllowedRpcOrigin, MAX_RPC_BODY_BYTES } = require('./web/rpc');
const { Config } = require('./core/config');
const { DaemonService } = require('./daemon-service');
const { PKG_VERSION } = require('./core/backend');

const MAX_BODY_BYTES = MAX_RPC_BODY_BYTES;
const RPC_PATH = '/api/bm';

function parseArgs(argv) {
  const args = { host: undefined, port: undefined, dataDir: undefined, service: undefined, monitor: true, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--version' || a === '-v') args.version = true;
    else if (a === '--no-monitor') args.monitor = false;
    else if (a === '--service') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('-')) throw new Error('--service needs an action');
      args.service = value;
    }
    else if (a.startsWith('--service=')) args.service = a.slice('--service='.length);
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) args.port = Number(a.slice('--port='.length));
    else if (a === '--host') args.host = argv[++i];
    else if (a.startsWith('--host=')) args.host = a.slice('--host='.length);
    else if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a.startsWith('--data-dir=')) args.dataDir = a.slice('--data-dir='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (args.port !== undefined && (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535)) {
    throw new Error(`Invalid --port: ${args.port}`);
  }
  if (args.service !== undefined && !args.service) throw new Error('--service needs an action');
  return args;
}

function usage() {
  return [
    'Usage: node main/daemon.js [options]',
    '',
    'Options:',
    '  --host <ip>          Bind address (default 127.0.0.1, or config daemon.host)',
    '  --port <port>        RPC/API port (default 8788, or config daemon.port; 0 = ephemeral)',
    '  --data-dir <path>    Override BLACK_MIRROR_DATA_DIR',
    '  --no-monitor         Do not start the background telemetry sampler',
    '  --service <action>   Manage the systemd user service: install, uninstall,',
    '                       enable, disable, start, stop, restart, status',
    '  --help, --version'
  ].join('\n');
}

function discoveryPath(dataDir) {
  return path.join(dataDir, 'daemon.json');
}

function writeDiscovery(dataDir, info) {
  const file = discoveryPath(dataDir);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch (_) { /* best effort on platforms without POSIX modes */ }
  fs.renameSync(tmp, file);
  return file;
}

function createToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function isLocalAddress(addr) {
  const s = String(addr || '').toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function bearerToken(req) {
  const header = req && req.headers && req.headers.authorization;
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

function tokensMatch(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function removeDiscovery(dataDir, info) {
  const file = discoveryPath(dataDir);
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (current && current.pid === info.pid && current.startedAt === info.startedAt) fs.rmSync(file, { force: true });
  } catch (_) { /* already gone or replaced */ }
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer'
  });
  res.end(body);
}

async function startDaemon(opts = {}) {
  const dataDir = opts.dataDir || dataDirFromEnv();
  const events = [];
  const push = (channel, payload) => {
    events.push({ channel, payload });
    if (events.length > 300) events.shift();
  };

  const backend = opts.backend || createBackend({
    dataDir,
    send: push,
    appVersion: opts.appVersion,
    appRoot: opts.appRoot,
    fetchImpl: opts.fetchImpl,
    logger: opts.logger,
    systemdRun: opts.systemdRun
  });
  const cfgDaemon = backend.config.daemon ? backend.config.daemon() : { host: '127.0.0.1', port: 8788 };
  const host = opts.host || cfgDaemon.host || '127.0.0.1';
  const port = opts.port !== undefined ? Number(opts.port) : Number(cfgDaemon.port || 8788);
  const startedAt = Date.now();
  const startedMs = startedAt;
  const rpcToken = (typeof opts.token === 'string' && opts.token) ? opts.token : createToken();

  let daemonInfo = null;
  const responder = createRpcResponder({
    backend,
    events,
    getDaemonInfo: () => backend.daemonInfo || daemonInfo
  });

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch (_) { sendJson(res, 400, { ok: false, error: 'Bad URL', code: 'bad-url' }); return; }

    const origin = req.headers && req.headers.origin;
    if (origin && !isAllowedRpcOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'Origin not allowed', code: 'forbidden-origin' });
      req.resume();
      return;
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
    }
    if (req.method === 'OPTIONS' && url.pathname === RPC_PATH) {
      res.writeHead(204, {
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '600',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/daemon/health')) {
      const actualPort = server.address() ? server.address().port : port;
      const health = {
        ok: true,
        service: 'black-mirror',
        pid: process.pid,
        version: backend.appVersion || PKG_VERSION,
        host,
        port: actualPort,
        rpcPath: RPC_PATH,
        startedAt,
        uptimeSec: Math.floor((Date.now() - startedMs) / 1000)
      };
      // The data directory is a local path. Do not disclose it to a remote
      // health check when the daemon is bound beyond loopback.
      if (isLocalAddress(req.socket && req.socket.remoteAddress)) health.dataDir = backend.dd;
      sendJson(res, 200, health);
      return;
    }

    if (req.method === 'POST' && url.pathname === RPC_PATH) {
      if (!tokensMatch(bearerToken(req), rpcToken)) {
        res.setHeader('www-authenticate', 'Bearer');
        sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid daemon token', code: 'unauthorized' });
        req.resume();
        return;
      }
      const declared = Number(req.headers && req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        sendJson(res, 413, { ok: false, error: `Request body exceeds ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} MB`, code: 'too-large' });
        req.resume();
        return;
      }
      let raw = '';
      let size = 0;
      let tooLarge = false;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { tooLarge = true; return; }
        raw += chunk;
      });
      req.on('end', async () => {
        if (tooLarge) {
          sendJson(res, 413, { ok: false, error: `Request body exceeds ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} MB`, code: 'too-large' });
          return;
        }
        let body;
        try { body = JSON.parse(raw || '{}'); }
        catch (_) {
          sendJson(res, 400, { ok: false, error: 'Invalid JSON body', code: 'bad-json' });
          return;
        }
        const result = await responder(body);
        sendJson(res, 200, result);
      });
      req.on('error', () => {
        try { sendJson(res, 400, { ok: false, error: 'Request stream error', code: 'bad-request' }); } catch (_) { /* ignore */ }
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found', code: 'not-found' });
  });

  await new Promise((resolve, reject) => {
    const onError = err => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const actualPort = server.address().port;
  const displayHost = (host === '0.0.0.0' || host === '::') ? '127.0.0.1' : host;
  const bracketed = String(displayHost).includes(':') ? `[${displayHost}]` : displayHost;
  daemonInfo = {
    app: 'black-mirror',
    pid: process.pid,
    host,
    port: actualPort,
    rpcPath: RPC_PATH,
    healthPath: '/health',
    url: `http://${bracketed}:${actualPort}`,
    startedAt,
    version: backend.appVersion || PKG_VERSION,
    dataDir: backend.dd
  };
  backend.daemonInfo = daemonInfo;
  const discoveryFile = discoveryPath(backend.dd);
  if (opts.writeDiscovery !== false) {
    try { writeDiscovery(backend.dd, { ...daemonInfo, token: rpcToken }); }
    catch (e) { backend.logger.warn('daemon', `could not write discovery file: ${e.message}`); }
  }

  try {
    await backend.start({
      monitor: opts.monitor !== false,
      refreshLibrary: opts.refreshLibrary !== false
    });
  } catch (e) {
    try { await new Promise(resolve => server.close(resolve)); } catch (_) { /* ignore */ }
    try { removeDiscovery(backend.dd, daemonInfo); } catch (_) { /* ignore */ }
    try { await backend.stop('startup-failure'); } catch (_) { /* ignore */ }
    throw e;
  }
  backend.logger.info('daemon', `listening on ${daemonInfo.url} (pid ${process.pid})`);

  let stopped = false;
  async function stop(reason = 'daemon-shutdown') {
    if (stopped) return;
    stopped = true;
    try { removeDiscovery(backend.dd, daemonInfo); } catch (_) { /* ignore */ }
    try {
      if (server.closeAllConnections) server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
    } catch (_) { /* already closed */ }
    await backend.stop(reason);
  }

  return {
    server,
    backend,
    host,
    port: actualPort,
    url: daemonInfo.url,
    rpcUrl: daemonInfo.url + RPC_PATH,
    discoveryFile,
    daemonInfo,
    startedAt,
    stop
  };
}

function createServiceManager(args = {}) {
  const dataDir = args.dataDir || dataDirFromEnv();
  const cfg = new Config(dataDir);
  const appRoot = process.env.BLACK_MIRROR_APP_ROOT || path.resolve(__dirname, '..');
  const host = args.host || cfg.get('daemon.host', '127.0.0.1');
  const port = args.port !== undefined ? args.port : cfg.get('daemon.port', 8788);
  return new DaemonService({ appRoot, dataDir, host, port });
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); }
  catch (e) {
    console.error(e.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (args.help) { console.log(usage()); return; }
  if (args.version) { console.log(PKG_VERSION); return; }
  if (args.service) {
    try {
      const svc = createServiceManager(args);
      const result = svc.action(args.service, { host: svc.host, port: svc.port });
      console.log(JSON.stringify(result, null, 2));
      if (result && result.ok === false) process.exitCode = 1;
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }

  const running = await startDaemon({
    dataDir: args.dataDir,
    host: args.host,
    port: args.port,
    monitor: args.monitor
  });
  console.log(`Black Mirror daemon listening on ${running.url} (pid ${process.pid}, data ${running.backend.dd})`);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      running.backend.logger.info('daemon', `received ${signal}; shutting down`);
      await running.stop('daemon-shutdown');
      process.exit(0);
    } catch (e) {
      console.error(`daemon shutdown failed: ${e.message}`);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
}

if (require.main === module) {
  main().catch(e => {
    console.error(`Black Mirror daemon failed: ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { startDaemon, parseArgs, usage, main, createServiceManager, discoveryPath, bearerToken, tokensMatch, isLocalAddress };
