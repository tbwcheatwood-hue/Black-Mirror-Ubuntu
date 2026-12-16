'use strict';
/**
 * Unified OpenAI-compatible API gateway.
 *
 * One local port fronts every active backend (llama.cpp, Ollama, LM Studio,
 * Lemonade and connect-only remotes). Requests are routed by the requested
 * model ID:
 *   - a running managed/attached server is matched by model, path or alias;
 *   - a connect-only remote is matched by its configured model/label;
 *   - a valid library model is auto-loaded on demand with its saved profile
 *     (or the default optimal profile) while the request waits in a queue;
 *   - idle managed models are stopped after their idle TTL to release VRAM.
 *
 * The module is plain Node (no Electron) so it is unit-testable and reusable
 * by the web RPC runtime and headless daemon.
 */
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const net = require('net');

const { DEFAULTS } = require('../core/config');
const { PARAM_SCHEMA } = require('../engines/adapters');
const { recommendProfile } = require('../profiles');
const { findFreePortExcluding } = require('./ports');

const PARAM_IDS = new Set(PARAM_SCHEMA.map(f => f.id));
const ACTIVE_STATUSES = new Set(['running', 'degraded', 'starting']);
const POST_ROUTES = new Set(['/v1/chat/completions', '/v1/completions', '/v1/embeddings']);

class GatewayError extends Error {
  constructor(status, message, type = 'invalid_request_error', code = null) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

function baseNameAny(p) {
  const s = String(p == null ? '' : p);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

function splitBaseFor(value) {
  const s = String(value == null ? '' : value);
  const m = s.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
  return m ? m[1] : null;
}

function stripGguf(value) {
  return String(value == null ? '' : value).replace(/\.gguf$/i, '');
}

function normText(value) {
  return String(value == null ? '' : value).trim().replace(/\\/g, '/').toLowerCase();
}

function stripTrailingSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function joinUpstream(baseUrl, endpointPath) {
  const base = stripTrailingSlash(baseUrl);
  const p = String(endpointPath || '').startsWith('/') ? endpointPath : '/' + endpointPath;
  if (/\/v1$/i.test(base) && /^\/v1(\/|$)/i.test(p)) return base + p.slice(3);
  return base + p;
}

function authHeaders(apiKey) {
  const key = String(apiKey == null ? '' : apiKey).trim();
  return key ? { authorization: `Bearer ${key}` } : {};
}

function withTimeout(promise, ms, makeError) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function isLoopbackHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  const h = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (h === 'localhost' || h === '::1') return true;
  if (h.startsWith('::ffff:')) return isLoopbackHost(h.slice(7));
  return net.isIPv4(h) && h.split('.')[0] === '127';
}

class OpenAIGateway {
  constructor({ controller, registry, library, config, logger, onEvent, fetchImpl, ...opts } = {}) {
    this.controller = controller;
    this.registry = registry;
    this.library = library;
    this.config = config;
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    this.opts = opts || {};
    this.idleTtlMsOverride = Number.isFinite(Number(this.opts.idleTtlMs)) ? Number(this.opts.idleTtlMs) : null;

    this._server = null;
    this._starting = null;
    this._sockets = new Set();
    this._loading = new Map();       // model path -> Promise<server>
    this._tracking = new Map();      // server id -> { autoLoaded, modelPath, lastUsed, timer, evicting }
    this._active = new Map();        // server id -> active request count
    this._state = { running: false, host: null, port: null, configuredPort: null, error: null, startedAt: null };
  }

  /* ------------------------------------------------------------------ config */

  _gatewayCfg() {
    let raw = {};
    if (this.config && typeof this.config.gateway === 'function') raw = this.config.gateway() || {};
    else if (this.config && this.config.gateway && typeof this.config.gateway === 'object') raw = this.config.gateway;
    else if (this.config && this.config.data && this.config.data.gateway) raw = this.config.data.gateway;
    return { ...DEFAULTS.gateway, ...raw };
  }

  _globalParams() {
    if (this.config && typeof this.config.params === 'function') return { ...this.config.params() };
    if (this.config && this.config.params && typeof this.config.params === 'object') return { ...this.config.params };
    if (this.config && this.config.data && this.config.data.params) return { ...this.config.data.params };
    return {};
  }

  _configuredPort(cfg) {
    const raw = cfg && cfg.port;
    if (raw === 0 || raw === '0') return 0;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : DEFAULTS.gateway.port;
  }

  _timeoutMs(cfg) {
    const n = Number(cfg && cfg.requestTimeoutMs);
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.gateway.requestTimeoutMs;
  }

  /* -------------------------------------------------------------- lifecycle */

  async start() {
    if (this._server && this._server.listening) return this.status();
    if (this._starting) return this._starting;
    const cfg = this._gatewayCfg();
    const host = String(cfg.bind || '127.0.0.1').trim() || '127.0.0.1';
    const port = this._configuredPort(cfg);
    this._state.error = null;
    this._state.host = host;
    this._state.configuredPort = port;

    // Fail closed: an interface reachable beyond this machine must never
    // expose unauthenticated model access.
    if (!isLoopbackHost(host) && !(cfg.apiKey && String(cfg.apiKey).length)) {
      const message = `Gateway bind ${host} is reachable beyond this machine and requires a Bearer API key. Generate an API key or bind to 127.0.0.1.`;
      this._state.running = false;
      this._state.port = null;
      this._state.error = message;
      this._emit({ type: 'gateway-error', message });
      throw new GatewayError(400, message, 'invalid_request_error', 'auth_required');
    }

    this._starting = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch(e => {
          const status = Number.isInteger(e && e.status) ? e.status : 500;
          const message = (e && e.message) || 'Gateway request failed';
          const type = (e && e.type) || (status >= 500 ? 'api_error' : 'invalid_request_error');
          const code = (e && e.code) || 'gateway_error';
          if (status >= 500) this.logger.warn('gateway', `request error (${status}): ${message}`);
          if (!res.headersSent) this._sendError(res, status, message, type, code);
          else { try { res.end(); } catch (_) { /* ignore */ } }
        });
      });
      server.on('connection', sock => {
        this._sockets.add(sock);
        sock.on('close', () => this._sockets.delete(sock));
      });
      server.once('error', err => {
        this._starting = null;
        this._server = null;
        this._state.running = false;
        this._state.port = null;
        this._state.error = err.code === 'EADDRINUSE'
          ? `Port ${port} is already in use on ${host}`
          : `Gateway could not listen on ${host}:${port} (${err.message})`;
        this._emit({ type: 'gateway-error', message: this._state.error });
        reject(new GatewayError(503, this._state.error, 'api_error', err.code || 'listen_failed'));
      });
      server.listen({ host, port }, () => {
        try {
          const addr = server.address();
          this._server = server;
          this._state.running = true;
          this._state.port = addr && typeof addr === 'object' ? addr.port : port;
          this._state.startedAt = Date.now();
          this._starting = null;
          this.logger.info('gateway', `listening on http://${host}:${this._state.port}/v1`);
          this._emit({ type: 'gateway-started', bind: host, port: this._state.port, baseUrl: this.status().baseUrl });
          this._rescheduleAll();
          resolve(this.status());
        } catch (e) {
          this._starting = null;
          reject(e);
        }
      });
    });
    return this._starting;
  }

  async stop() {
    if (this._starting) {
      try { await this._starting; } catch (_) { /* already failed */ }
    }
    this._clearTimers();
    const server = this._server;
    this._server = null;
    this._active.clear();
    this._state.running = false;
    this._state.port = null;
    if (!server) return this.status();
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        for (const sock of this._sockets) { try { sock.destroy(); } catch (_) { /* ignore */ } }
        this._sockets.clear();
        server.close(finish);
      } catch (_) { finish(); }
      const t = setTimeout(finish, 2000);
      if (t.unref) t.unref();
    });
    this.logger.info('gateway', 'stopped');
    this._emit({ type: 'gateway-stopped' });
    return this.status();
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  async applyConfig() {
    const cfg = this._gatewayCfg();
    if (cfg.enabled === false) {
      await this.stop();
      return this.status();
    }
    const host = String(cfg.bind || '127.0.0.1').trim() || '127.0.0.1';
    const configuredPort = this._configuredPort(cfg);
    if (this._server && this._server.listening
      && this._state.host === host && this._state.configuredPort === configuredPort) {
      this._rescheduleAll();
      return this.status();
    }
    if (this._server || this._starting) await this.stop();
    return this.start();
  }

  status() {
    const cfg = this._gatewayCfg();
    const host = this._state.host || String(cfg.bind || '127.0.0.1');
    const configuredPort = this._state.configuredPort !== null ? this._state.configuredPort : this._configuredPort(cfg);
    const actualPort = this._state.port !== null ? this._state.port : configuredPort;
    const localHost = (host === '0.0.0.0' || host === '::') ? '127.0.0.1' : host;
    const running = !!(this._server && this._server.listening);
    const activeServers = this._activeServers()
      .filter(s => ['running', 'degraded'].includes(s.status))
      .map(s => ({ id: s.id, model: s.model || null, engineId: s.engineId || null, mode: s.mode || 'managed', port: s.port || null }));
    return {
      running,
      enabled: cfg.enabled !== false,
      bind: host,
      port: actualPort,
      configuredPort,
      baseUrl: `http://${localHost}:${actualPort || DEFAULTS.gateway.port}/v1`,
      authEnabled: !!(cfg.apiKey && String(cfg.apiKey).length),
      apiKeyConfigured: !!(cfg.apiKey && String(cfg.apiKey).length),
      autoLoad: cfg.autoLoad !== false,
      swapOnLoad: cfg.swapOnLoad !== false,
      idleTtlSeconds: Number(cfg.idleTtlSeconds) || 0,
      requestTimeoutMs: this._timeoutMs(cfg),
      activeRequests: [...this._active.values()].reduce((a, b) => a + b, 0),
      activeServers,
      error: this._state.error || null,
      startedAt: this._state.startedAt || null
    };
  }

  /* ------------------------------------------------------------------ keys */

  _setApiKey(key) {
    if (this.config && typeof this.config.set === 'function') {
      this.config.set('gateway.apiKey', key);
    } else if (this.config) {
      if (this.config.gateway && typeof this.config.gateway === 'object') this.config.gateway.apiKey = key;
      if (this.config.data) this.config.data.gateway = { ...(this.config.data.gateway || {}), apiKey: key };
    }
  }

  generateApiKey() {
    const key = 'bm-' + crypto.randomBytes(24).toString('base64url');
    this._setApiKey(key);
    this._emit({ type: 'gateway-key-rotated' });
    return key;
  }

  rotateApiKey() { return this.generateApiKey(); }

  clearApiKey() {
    const cfg = this._gatewayCfg();
    const boundHost = (this._server && this._state.host) ? this._state.host : String(cfg.bind || '127.0.0.1');
    if (!isLoopbackHost(boundHost)) {
      throw new GatewayError(409, `Cannot disable authentication while the gateway is bound to ${boundHost}. Bind to 127.0.0.1 first.`,
        'invalid_request_error', 'auth_required');
    }
    this._setApiKey(null);
    this._emit({ type: 'gateway-key-rotated' });
    return null;
  }

  /* ------------------------------------------------------------- controller */

  _listServers() {
    if (!this.controller || typeof this.controller.list !== 'function') return [];
    try { return this.controller.list() || []; } catch (_) { return []; }
  }

  _remoteRecords() {
    if (this.controller && typeof this.controller.listRemotes === 'function') {
      try { return this.controller.listRemotes() || []; } catch (_) { /* fall through */ }
    }
    return this._listServers().filter(s => s && s.mode === 'remote');
  }

  _activeServers() {
    return this._listServers().filter(s => s && s.mode !== 'remote' && ACTIVE_STATUSES.has(s.status));
  }

  _findServerById(id) {
    return this._listServers().find(s => s && s.id === id) || null;
  }

  _findServerForPath(modelPath) {
    return this._listServers().find(s => s && s.mode !== 'remote'
      && (s.model === modelPath || normText(s.model) === normText(modelPath))) || null;
  }

  _emit(payload) {
    try { this.onEvent({ ...payload, ts: Date.now() }); } catch (_) { /* listener errors never break requests */ }
  }

  /* --------------------------------------------------------------- matching */

  _modelAliases(server) {
    const out = new Set();
    const add = v => {
      if (v === undefined || v === null || String(v).trim() === '') return;
      const raw = String(v);
      const n = normText(raw);
      out.add(n);
      const base = baseNameAny(raw);
      out.add(normText(base));
      out.add(normText(stripGguf(base)));
      const sb = splitBaseFor(base);
      if (sb) { out.add(normText(sb)); out.add(normText(sb + '.gguf')); }
    };
    add(server.model);
    add(server.modelPath);
    add(server.displayName);
    add(server.id);
    let lib = null;
    try {
      if (this.library && typeof this.library.get === 'function' && server.model) lib = this.library.get(server.model);
    } catch (_) { /* not a library path */ }
    if (lib) {
      add(lib.path);
      add(lib.fileName);
      add(lib.name);
      if (lib.split && lib.split.base) add(lib.split.base);
    }
    const model = String(server.model || '');
    if (model.endsWith(':latest')) add(model.slice(0, -7));
    return out;
  }

  _scoreServer(requested, server) {
    const q = normText(requested);
    if (!q) return 0;
    let score = 0;
    for (const field of [server.model, server.modelPath, server.id, server.modelName]) {
      if (field != null && normText(field) === q) score = Math.max(score, 100);
    }
    if (server.displayName && normText(server.displayName) === q) score = Math.max(score, 90);
    if (server.model && normText(stripGguf(server.model)) === normText(stripGguf(q))) score = Math.max(score, 85);
    const aliases = this._modelAliases(server);
    if (aliases.has(q) || aliases.has(normText(stripGguf(q)))) score = Math.max(score, 70);
    return score;
  }

  _bestServerMatch(requested, servers) {
    let best = null;
    for (const s of servers) {
      const score = this._scoreServer(requested, s);
      if (!score) continue;
      const rank = s.status === 'running' ? 2 : s.status === 'degraded' ? 1.5 : 1;
      if (!best || score > best.score || (score === best.score && rank > best.rank)) best = { server: s, score, rank };
    }
    return best;
  }

  _matchRemote(requested) {
    const q = normText(requested);
    if (!q) return null;
    let best = null;
    for (const r of this._remoteRecords()) {
      let score = 0;
      let upstreamModel = requested;
      const check = v => v !== undefined && v !== null && String(v).trim() !== '' && normText(v) === q;
      if (check(r.model)) { score = 100; upstreamModel = r.model; }
      else if (Array.isArray(r.models) && r.models.some(check)) { score = 90; upstreamModel = requested; }
      else if (check(r.id)) { score = 60; upstreamModel = r.model || requested; }
      else if (check(r.label)) { score = 50; upstreamModel = r.model || requested; }
      if (score && (!best || score > best.score)) best = { score, remote: r, upstreamModel, id: r.id, baseUrl: r.baseUrl, model: r.model || null };
    }
    if (!best) return null;
    return { kind: 'remote', remote: best.remote, upstreamModel: best.upstreamModel };
  }

  _isPrimaryLibraryModel(m) {
    return !m || !m.split || m.split.index === 1;
  }

  _libraryList() {
    if (!this.library || typeof this.library.list !== 'function') return [];
    let list = [];
    try { list = this.library.list({ onlyValid: true }) || []; }
    catch (_) {
      try { list = this.library.list() || []; } catch (_) { list = []; }
    }
    return list.filter(m => m && !m.invalid && m.kind !== 'mmproj');
  }

  _findLibraryModel(requested) {
    const q = normText(requested);
    if (!q) return null;
    const all = this._libraryList();
    let best = null;
    for (const m of all) {
      let score = 0;
      const p = normText(m.path);
      const file = normText(m.fileName || baseNameAny(m.path));
      const name = normText(m.name);
      if (p === q) score = Math.max(score, 100);
      if (file === q) score = Math.max(score, 95);
      if (normText(stripGguf(file)) === normText(stripGguf(q))) score = Math.max(score, 90);
      if (name && name === q) score = Math.max(score, 80);
      if (m.split && m.split.base && normText(m.split.base) === q) score = Math.max(score, 75);
      if (score && (!best || score > best.score)) best = { model: m, score };
    }
    if (!best) return null;
    let model = best.model;
    if (model.split && model.split.total > 1 && model.split.index !== 1) {
      const first = all.find(m => m.split && m.split.base === model.split.base
        && m.split.total === model.split.total && m.split.index === 1
        && path.dirname(m.path) === path.dirname(model.path));
      if (first) model = first;
    }
    if (model.splitComplete === false) {
      throw new GatewayError(409, `Model "${model.fileName || model.path}" is an incomplete split GGUF and cannot be loaded.`,
        'invalid_request_error', 'model_incomplete');
    }
    return model;
  }

  /* ------------------------------------------------------------ auto-loading */

  async _resolveEngine(profile) {
    if (!this.registry || typeof this.registry.status !== 'function') {
      if (profile && profile.engineId) return { id: profile.engineId, family: 'llama.cpp' };
      throw new GatewayError(503, 'No installed inference engine is available to auto-load this model.',
        'api_error', 'no_engine');
    }
    let statuses = [];
    try { statuses = await this.registry.status(); } catch (_) { statuses = []; }
    const usable = (statuses || []).filter(e => e && (e.status === 'available' || e.installed === true)
      && e.family !== 'lmstudio' && e.lifecycle !== 'attach');
    if (!usable.length) {
      throw new GatewayError(503,
        'No installed inference engine is ready. Install an engine (for example llama.cpp CPU) before requesting an unloaded library model.',
        'api_error', 'no_engine');
    }
    const defaultId = this.config && typeof this.config.get === 'function'
      ? this.config.get('defaultEngineId', 'llamacpp-cpu') : 'llamacpp-cpu';
    const find = id => usable.find(e => e.id === id);
    return (profile && profile.engineId && find(profile.engineId))
      || find(defaultId)
      || usable.find(e => e.family === 'llama.cpp')
      || usable[0];
  }

  _defaultOptimalParams(model, engine) {
    try {
      const hardware = this.registry && typeof this.registry.hardwareInfo === 'function'
        ? this.registry.hardwareInfo() : {};
      const goal = engine && engine.acceleration && engine.acceleration !== 'cpu' ? 'discrete-gpu' : 'cpu-performance';
      const rec = recommendProfile(goal, {
        model,
        hardware,
        capabilities: engine && engine.probedHelpFlags ? { helpFlags: engine.probedHelpFlags } : null,
        engine,
        logicalCores: os.cpus().length
      });
      return rec.params || {};
    } catch (_) {
      return {};
    }
  }

  _paramsForLoad(model, engine, profile) {
    const direct = {};
    if (profile && typeof profile === 'object') {
      for (const k of PARAM_IDS) {
        if (profile[k] !== undefined && profile[k] !== null) direct[k] = profile[k];
      }
      if (profile.params && typeof profile.params === 'object') {
        for (const k of PARAM_IDS) {
          if (profile.params[k] !== undefined && profile.params[k] !== null) direct[k] = profile.params[k];
        }
      }
    }
    let params;
    if (Object.keys(direct).length) {
      params = this.config && typeof this.config.effectiveParams === 'function'
        ? this.config.effectiveParams(direct)
        : { ...this._globalParams(), ...direct };
    } else {
      params = { ...this._globalParams(), ...this._defaultOptimalParams(model, engine) };
    }
    if (!params.mmprojPath && this.library && typeof this.library.mmprojForModel === 'function') {
      try {
        const cands = this.library.mmprojForModel(model.path);
        if (Array.isArray(cands) && cands.length && cands[0] && cands[0].path) params.mmprojPath = cands[0].path;
      } catch (_) { /* no projector indexed */ }
    }
    return params;
  }

  async _swapOutIdle(exceptModelPath) {
    const active = this._activeServers();
    for (const [id, rec] of [...this._tracking.entries()]) {
      if (!rec || !rec.autoLoaded) continue;
      if (rec.modelPath && normText(rec.modelPath) === normText(exceptModelPath)) continue;
      if ((this._active.get(id) || 0) > 0) continue;
      const server = active.find(s => s.id === id);
      if (!server || server.mode !== 'managed') continue;
      if (server.model && normText(server.model) === normText(exceptModelPath)) continue;
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
      try {
        await this.controller.stop(id);
        this._tracking.delete(id);
        this.logger.info('gateway', `swapped out ${server.model || id} to load ${exceptModelPath}`);
        this._emit({ type: 'gateway-model-unloaded', serverId: id, model: server.model || null, reason: 'swap' });
      } catch (e) {
        this.logger.warn('gateway', `swap-out of ${id} failed: ${e.message}`);
      }
    }
  }

  async _startLibraryModel(model, cfg) {
    const profile = (this.library && typeof this.library.getProfile === 'function'
      ? this.library.getProfile(model.path) : null) || {};
    const engine = await this._resolveEngine(profile);
    const engineId = engine.id;
    const params = this._paramsForLoad(model, engine, profile);
    const bind = String(profile.bind || '127.0.0.1');

    if (cfg.swapOnLoad !== false) await this._swapOutIdle(model.path);

    const activeNow = this._activeServers();
    const reserved = activeNow.map(s => Number(s.port)).filter(n => Number.isFinite(n) && n > 0);
    if (this._server && this._server.listening && this._state.port) reserved.push(Number(this._state.port));
    const settings = engine.settings || {};
    const rawPreferred = Number(profile.port || settings.port || engine.defaultPort
      || (this.config && typeof this.config.get === 'function' ? this.config.get('network.defaultPort', 8081) : 8081));
    const preferred = Number.isFinite(rawPreferred) && rawPreferred > 0 ? rawPreferred : 8081;
    const checkHost = (bind === '0.0.0.0' || bind === '::') ? '127.0.0.1' : bind;
    const port = await findFreePortExcluding(preferred, checkHost, reserved, 60);
    if (!port) {
      throw new GatewayError(503, `No free port was found for auto-loading ${model.fileName || model.path}.`,
        'api_error', 'no_free_port');
    }

    const idleRaw = profile.idleTtlSeconds !== undefined && profile.idleTtlSeconds !== null
      ? Number(profile.idleTtlSeconds) : Number(cfg.idleTtlSeconds);
    const idleTtlSeconds = Number.isFinite(idleRaw) ? idleRaw : 0;
    const startOpts = {
      engineId,
      modelPath: model.path,
      port,
      bind,
      params,
      modelDisplayName: model.name || model.fileName || baseNameAny(model.path),
      idleTtlSeconds
    };

    let server;
    try {
      server = await this.controller.start(startOpts);
    } catch (e) {
      if (e && e.code === 'duplicate') {
        const existing = this._findServerForPath(model.path);
        if (existing) return existing;
      }
      throw e;
    }
    const rec = this._tracking.get(server.id) || {};
    this._tracking.set(server.id, {
      ...rec,
      autoLoaded: true,
      modelPath: model.path,
      lastUsed: Date.now()
    });
    if (profile.idleTtlSeconds !== undefined && server.idleTtlSeconds === undefined) {
      server.idleTtlSeconds = idleTtlSeconds;
    }
    this.logger.info('gateway', `auto-loaded ${model.path} on ${engineId} port ${port}`);
    this._emit({ type: 'gateway-model-loaded', serverId: server.id, model: model.path, engineId, port, params });
    this._scheduleIdle(server.id);
    return server;
  }

  async _waitForLoad(model) {
    const key = model.path;
    let promise = this._loading.get(key);
    if (!promise) {
      const started = this._startLibraryModel(model, this._gatewayCfg());
      promise = started.finally(() => {
        if (this._loading.get(key) === promise) this._loading.delete(key);
      });
      this._loading.set(key, promise);
    }
    const cfg = this._gatewayCfg();
    const timeoutMs = this._timeoutMs(cfg);
    try {
      return await withTimeout(promise, timeoutMs, () => new GatewayError(
        504,
        `Timed out after ${Math.round(timeoutMs / 100) / 10}s waiting for model "${model.name || model.fileName || model.path}" to load.`,
        'server_error', 'gateway_timeout'));
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError(503, `Failed to auto-load model "${model.name || model.fileName || model.path}": ${e.message}`,
        'api_error', e.code || 'auto_load_failed');
    }
  }

  /* ------------------------------------------------------------- resolution */

  async _waitForServer(serverId, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = this._findServerById(serverId);
      if (s && ['running', 'degraded'].includes(s.status)) return s;
      if (!s || s.status === 'crashed' || s.status === 'stopped') {
        throw new GatewayError(503, `Backend server "${serverId}" stopped while it was starting.`,
          'api_error', 'server_start_failed');
      }
      await sleep(100);
    }
    throw new GatewayError(504, `Timed out waiting for backend server "${serverId}" to become ready.`,
      'server_error', 'gateway_timeout');
  }

  async _fetchUpstreamModels(baseUrl, apiKey = null) {
    if (!baseUrl) return [];
    const headers = authHeaders(apiKey);
    try {
      const res = await this.fetchImpl(joinUpstream(baseUrl, '/v1/models'), { headers, signal: AbortSignal.timeout(4000) });
      if (res && res.ok) {
        const j = await res.json();
        const arr = (j && (j.data || j.models)) || (Array.isArray(j) ? j : []);
        return arr.map(m => m.id || m.name).filter(Boolean);
      }
    } catch (_) { /* try Ollama native endpoint */ }
    try {
      const res = await this.fetchImpl(joinUpstream(baseUrl, '/api/tags'), { headers, signal: AbortSignal.timeout(4000) });
      if (res && res.ok) {
        const j = await res.json();
        return ((j && j.models) || []).map(m => m.name || m.model || m.id).filter(Boolean);
      }
    } catch (_) { /* unavailable */ }
    return [];
  }

  async _listEngineModelsForServer(s) {
    try {
      if (this.registry && typeof this.registry.adapter === 'function') {
        const adapter = this.registry.adapter(s.engineId);
        if (adapter && typeof adapter.listModels === 'function') {
          const list = await adapter.listModels(s.baseUrl, this.fetchImpl);
          const ids = (list || []).map(m => m && (m.id || m.name)).filter(Boolean);
          if (ids.length) return ids;
        }
      }
    } catch (_) { /* fall back to HTTP */ }
    return this._fetchUpstreamModels(s.baseUrl, s.params && s.params.apiKey);
  }

  async _matchEngineManaged(requested) {
    const active = this._activeServers().filter(s => ['running', 'degraded'].includes(s.status));
    const fallback = [];
    for (const s of active) {
      if (!s.engineId) continue;
      let family = s.family || null;
      if (!family && this.registry && typeof this.registry.descriptor === 'function') {
        try { family = (this.registry.descriptor(s.engineId) || {}).family || null; } catch (_) { /* ignore */ }
      }
      if (!['ollama', 'lemonade', 'lmstudio'].includes(family)) continue;
      if (!s.model) fallback.push(s);
      let ids = [];
      try {
        if (this.registry && typeof this.registry.adapter === 'function') {
          const adapter = this.registry.adapter(s.engineId);
          if (adapter && typeof adapter.listModels === 'function') {
            const list = await adapter.listModels(s.baseUrl, this.fetchImpl);
            ids = (list || []).map(m => m && (m.id || m.name)).filter(Boolean);
          }
        }
      } catch (_) { /* probe via HTTP next */ }
      if (!ids.length) ids = await this._fetchUpstreamModels(s.baseUrl, s.params && s.params.apiKey);
      if (ids.some(id => normText(id) === normText(requested))) return s;
    }
    return fallback.length === 1 ? fallback[0] : null;
  }

  async _resolveTarget(requested, cfg) {
    const active = this._activeServers();
    const match = this._bestServerMatch(requested, active);
    if (match) {
      let server = match.server;
      if (server.status === 'starting') server = await this._waitForServer(server.id, this._timeoutMs(cfg));
      return { kind: 'server', server, upstreamModel: server.model || requested };
    }

    const remote = this._matchRemote(requested);
    if (remote) return remote;

    const libModel = this._findLibraryModel(requested);
    if (libModel) {
      if (cfg.autoLoad === false) {
        throw new GatewayError(404,
          `Model "${requested}" is in the library but is not running, and auto-load is disabled in Gateway settings.`,
          'invalid_request_error', 'model_not_found');
      }
      const server = await this._waitForLoad(libModel);
      return { kind: 'server', server, upstreamModel: server.model || libModel.path, autoLoaded: true };
    }

    const engineServer = await this._matchEngineManaged(requested);
    if (engineServer) return { kind: 'server', server: engineServer, upstreamModel: requested };

    if (!requested || requested === 'default') {
      const running = active.filter(s => ['running', 'degraded'].includes(s.status));
      if (running.length === 1) {
        return { kind: 'server', server: running[0], upstreamModel: running[0].model || requested };
      }
      const remotes = this._remoteRecords();
      if (!running.length && remotes.length === 1) {
        return { kind: 'remote', remote: remotes[0], upstreamModel: remotes[0].model || requested };
      }
    }

    throw new GatewayError(404,
      `The model "${requested}" does not exist or is not loaded. GET /v1/models lists the available model IDs.`,
      'invalid_request_error', 'model_not_found');
  }

  /* --------------------------------------------------------------- catalog */

  async _catalog() {
    const entries = [];
    const seen = new Set();
    const add = (id, ownedBy, extra = {}) => {
      if (!id) return;
      const key = normText(id);
      if (seen.has(key)) return;
      seen.add(key);
      const created = extra.created !== undefined ? extra.created : 0;
      const { created: _ignored, ...rest } = extra;
      entries.push({ id: String(id), object: 'model', created, owned_by: ownedBy || 'black-mirror', ...rest });
    };

    const active = this._activeServers().filter(s => ['running', 'degraded'].includes(s.status));
    for (const s of active) {
      const meta = {
        black_mirror: {
          state: 'loaded', engineId: s.engineId || null, mode: s.mode || 'managed',
          path: s.model || null, port: s.port || null, baseUrl: s.baseUrl || null
        }
      };
      if (s.model) {
        add(s.model, s.engineId || 'black-mirror', { created: Math.floor((s.startedAt || 0) / 1000), ...meta });
      } else {
        const ids = await this._listEngineModelsForServer(s);
        if (ids.length) for (const id of ids) add(id, s.engineId || 'black-mirror', { created: Math.floor((s.startedAt || 0) / 1000), ...meta });
        else add(s.id, s.engineId || 'black-mirror', { created: Math.floor((s.startedAt || 0) / 1000), ...meta });
      }
    }

    for (const r of this._remoteRecords()) {
      const ids = [];
      if (r.model) ids.push(r.model);
      if (Array.isArray(r.models)) ids.push(...r.models);
      if (!ids.length) ids.push(r.id);
      for (const id of ids) {
        add(id, `remote:${r.id || 'endpoint'}`, {
          black_mirror: { state: 'remote', endpointId: r.id || null, baseUrl: r.baseUrl || null }
        });
      }
    }

    for (const m of this._libraryList()) {
      if (!m.path || !this._isPrimaryLibraryModel(m) || m.splitComplete === false) continue;
      if (seen.has(normText(m.path))) continue;
      add(m.path, 'black-mirror-library', {
        created: Math.floor((m.indexedAt || m.mtimeMs || 0) / 1000),
        black_mirror: {
          state: 'unloaded', path: m.path, fileName: m.fileName || baseNameAny(m.path),
          sizeBytes: m.sizeBytes || null, quant: m.quant || null, contextLength: m.ctxTrain || null
        }
      });
    }
    return entries;
  }

  /* ------------------------------------------------------------ idle timers */

  _clearTimers() {
    for (const rec of this._tracking.values()) {
      if (rec && rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    }
  }

  _rescheduleAll() {
    for (const [id, rec] of [...this._tracking.entries()]) {
      if (rec && rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
      if ((this._active.get(id) || 0) > 0) continue;
      this._scheduleIdle(id);
    }
  }

  _beginRequest(server) {
    const id = server.id;
    let rec = this._tracking.get(id);
    if (!rec) {
      rec = { autoLoaded: false, modelPath: server.model || null, lastUsed: Date.now(), timer: null, evicting: false };
      this._tracking.set(id, rec);
    } else {
      rec.lastUsed = Date.now();
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    }
    this._active.set(id, (this._active.get(id) || 0) + 1);
  }

  _endRequest(server) {
    const id = server.id;
    const left = Math.max(0, (this._active.get(id) || 0) - 1);
    if (left > 0) this._active.set(id, left); else this._active.delete(id);
    const rec = this._tracking.get(id);
    if (rec) rec.lastUsed = Date.now();
    this._scheduleIdle(id);
  }

  _scheduleIdle(serverId) {
    const rec = this._tracking.get(serverId);
    if (rec && rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    if (!rec || rec.evicting) return;
    if (!this._server || !this._server.listening) return;
    const cfg = this._gatewayCfg();
    if (cfg.enabled === false) return;
    const server = this._activeServers().find(s => s.id === serverId);
    if (!server) {
      // The process is gone (stopped/crashed); drop tracking unless active.
      if (!this._server) return;
      if ((this._active.get(serverId) || 0) === 0) this._tracking.delete(serverId);
      return;
    }
    if (server.mode !== 'managed') return; // remotes are never owned; attached servers cannot be unloaded here
    const perServer = server.idleTtlSeconds;
    const ttlSeconds = perServer !== undefined && perServer !== null ? Number(perServer) : Number(cfg.idleTtlSeconds);
    const ttlMs = this.idleTtlMsOverride !== null ? this.idleTtlMsOverride : ttlSeconds * 1000;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    if ((this._active.get(serverId) || 0) > 0) return;
    const timer = setTimeout(() => {
      rec.timer = null;
      this._maybeEvict(serverId).catch(e => this.logger.warn('gateway', `idle unload failed: ${e.message}`));
    }, ttlMs);
    if (timer.unref) timer.unref();
    rec.timer = timer;
  }

  async _maybeEvict(serverId) {
    const rec = this._tracking.get(serverId);
    if (!rec || rec.evicting) return false;
    if ((this._active.get(serverId) || 0) > 0) { this._scheduleIdle(serverId); return false; }
    const server = this._activeServers().find(s => s.id === serverId);
    if (!server) { this._tracking.delete(serverId); return false; }
    if (server.mode !== 'managed') return false;
    rec.evicting = true;
    try {
      await this.controller.stop(serverId);
      this._tracking.delete(serverId);
      this._active.delete(serverId);
      this.logger.info('gateway', `idle unload: ${server.model || serverId}`);
      this._emit({ type: 'gateway-model-unloaded', serverId, model: server.model || null, reason: 'idle' });
      return true;
    } catch (e) {
      rec.evicting = false;
      this.logger.warn('gateway', `idle unload of ${serverId} failed: ${e.message}`);
      return false;
    }
  }

  /** Explicit unload used by tests and maintenance IPC. */
  async evictServer(serverId) { return this._maybeEvict(serverId); }

  /* ---------------------------------------------------------------- auth */

  _isAuthorized(req, cfg) {
    const expected = cfg && cfg.apiKey ? String(cfg.apiKey) : '';
    if (!expected) return true;
    const header = req.headers && (req.headers.authorization || req.headers.Authorization);
    if (!header) return false;
    const m = /^Bearer\s+(.+)$/i.exec(String(header).trim());
    if (!m) return false;
    const provided = m[1].trim();
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (_) { return false; }
  }

  /* ------------------------------------------------------------- HTTP glue */

  _json(res, status, obj, extraHeaders = {}) {
    if (res.headersSent) return;
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      ...extraHeaders
    });
    res.end(body);
  }

  _sendError(res, status, message, type, code, extraHeaders = {}) {
    this._json(res, status, {
      error: { message, type: type || 'invalid_request_error', param: null, code: code || null }
    }, extraHeaders);
  }

  async _readJsonBody(req) {
    const maxBytes = 64 * 1024 * 1024;
    const declared = Number(req.headers && req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new GatewayError(413, 'Request body is too large', 'invalid_request_error', 'request_too_large');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        throw new GatewayError(413, 'Request body is too large', 'invalid_request_error', 'request_too_large');
      }
      chunks.push(buf);
    }
    if (!chunks.length) return {};
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('body must be a JSON object');
      }
      return parsed;
    } catch (_) {
      throw new GatewayError(400, 'Request body must be valid JSON', 'invalid_request_error', 'invalid_json');
    }
  }

  async _proxy(target, req, res, pathname, body) {
    const isServer = target.kind === 'server';
    const server = target.server;
    if (isServer) this._beginRequest(server);
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on('close', onClose);
    try {
      const base = isServer ? server.baseUrl : (target.remote && target.remote.baseUrl);
      if (!base) throw new GatewayError(502, 'Backend has no base URL', 'api_error', 'upstream_error');
      const url = joinUpstream(base, pathname);
      const upstreamBody = { ...(body || {}), model: target.upstreamModel || (body && body.model) || 'default' };
      const headers = { 'content-type': 'application/json' };
      if (req.headers && req.headers.accept) headers.accept = req.headers.accept;
      if (isServer) Object.assign(headers, authHeaders(server.params && server.params.apiKey));
      let upstream;
      try {
        upstream = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(upstreamBody),
          signal: abort.signal
        });
      } catch (e) {
        if (abort.signal.aborted) return;
        throw new GatewayError(502, `Backend request to ${url} failed: ${e.message}`, 'api_error', 'upstream_error');
      }
      if (!res.headersSent) {
        const outHeaders = {};
        const ct = upstream.headers && typeof upstream.headers.get === 'function'
          ? upstream.headers.get('content-type') : null;
        const cc = upstream.headers && typeof upstream.headers.get === 'function'
          ? upstream.headers.get('cache-control') : null;
        outHeaders['content-type'] = ct || 'application/json';
        if (cc) outHeaders['cache-control'] = cc;
        if (target.upstreamModel) outHeaders['x-black-mirror-model'] = String(target.upstreamModel);
        res.writeHead(upstream.status || 502, outHeaders);
      }
      if (upstream.body && typeof upstream.body.getReader === 'function') {
        const reader = upstream.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (abort.signal.aborted) {
              try { await reader.cancel(); } catch (_) { /* ignore */ }
              break;
            }
            if (!res.write(Buffer.from(value))) {
              await new Promise(resolve => {
                const done = () => {
                  res.removeListener('drain', done);
                  res.removeListener('close', done);
                  resolve();
                };
                res.once('drain', done);
                res.once('close', done);
              });
              if (res.destroyed || res.writableEnded) break;
            }
          }
        } catch (e) {
          if (!abort.signal.aborted) this.logger.warn('gateway', `upstream stream interrupted: ${e.message}`);
        }
      } else if (upstream.body) {
        if (typeof upstream.arrayBuffer === 'function') {
          const ab = await upstream.arrayBuffer();
          if (!res.writableEnded) res.write(Buffer.from(ab));
        } else if (typeof upstream.text === 'function') {
          const txt = await upstream.text();
          if (!res.writableEnded) res.write(txt);
        }
      } else if (typeof upstream.json === 'function') {
        try {
          const j = await upstream.json();
          if (!res.writableEnded) res.write(JSON.stringify(j));
        } catch (_) { /* empty body */ }
      } else if (typeof upstream.text === 'function') {
        try {
          const txt = await upstream.text();
          if (!res.writableEnded) res.write(txt);
        } catch (_) { /* empty body */ }
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.removeListener('close', onClose);
      if (isServer) this._endRequest(server);
    }
  }

  _hostAllowed(req, bindHost) {
    // For loopback binds, reject foreign Host headers (DNS rebinding): a web
    // page resolving its own hostname to 127.0.0.1 must not reach the gateway.
    if (!isLoopbackHost(bindHost)) return true;
    const raw = String((req.headers && req.headers.host) || '').trim();
    if (!raw) return false;
    let hostname;
    try { hostname = new URL(`http://${raw}`).hostname.toLowerCase(); }
    catch (_) { return false; }
    return isLoopbackHost(hostname);
  }

  _isJsonRequest(req) {
    const raw = String((req.headers && req.headers['content-type']) || '').trim().toLowerCase();
    const mediaType = raw.split(';')[0].trim();
    return mediaType === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType);
  }

  async _handle(req, res) {
    const cfg = this._gatewayCfg();
    let url;
    try { url = new URL(req.url || '/', 'http://gateway.local'); }
    catch (_) { return this._sendError(res, 400, 'Bad request URL', 'invalid_request_error', 'bad_url'); }
    const bindHost = this._state.host || String(cfg.bind || '127.0.0.1').trim() || '127.0.0.1';
    if (!this._hostAllowed(req, bindHost)) {
      return this._sendError(res, 403, 'Host header is not allowed for this gateway bind address', 'invalid_request_error', 'invalid_host');
    }
    const pathname = (url.pathname.replace(/\/+$/, '') || '/');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
      const st = this.status();
      return this._json(res, 200, {
        status: 'ok', service: 'black-mirror-gateway', running: st.running,
        baseUrl: st.baseUrl, authEnabled: st.authEnabled, autoLoad: st.autoLoad
      });
    }

    if (pathname.startsWith('/v1/') && !this._isAuthorized(req, cfg)) {
      return this._sendError(res, 401, 'Missing or invalid Bearer API key', 'authentication_error', 'invalid_api_key', {
        'www-authenticate': 'Bearer'
      });
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      const data = await this._catalog();
      return this._json(res, 200, { object: 'list', data });
    }

    if (req.method === 'POST' && POST_ROUTES.has(pathname)) {
      if (!this._isJsonRequest(req)) {
        return this._sendError(res, 415, 'Content-Type must be application/json', 'invalid_request_error', 'unsupported_media_type');
      }
      const body = await this._readJsonBody(req);
      const requested = body && body.model !== undefined && body.model !== null ? String(body.model) : '';
      const target = await this._resolveTarget(requested, cfg);
      return this._proxy(target, req, res, pathname, body);
    }

    return this._sendError(res, 404, `Unknown endpoint: ${req.method} ${pathname}`, 'invalid_request_error', 'unknown_endpoint');
  }
}

module.exports = { OpenAIGateway, GatewayError, joinUpstream };
