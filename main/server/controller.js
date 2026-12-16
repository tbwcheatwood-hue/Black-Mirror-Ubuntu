'use strict';
/**
 * Inference server controller: the only module allowed to start or stop
 * inference processes.
 *
 * Safety invariants:
 *  1. Black Mirror only ever terminates processes recorded in its own
 *     registry (PIDs it spawned). External / externally-managed servers are
 *     never killed.
 *  2. Duplicate launch prevention: a managed process keyed by
 *     engineId+modelPath must not be started twice; port conflicts fail fast
 *     with a clear error.
 *  3. Every spawn is logged, tracked and cleaned up on app shutdown.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { isWindows, sleep } = require('../core/util');
const { checkPort } = require('./ports');
const { JsonStore } = require('../core/store');
const { EngineError } = require('../engines/adapters');
const ownership = require('./ownership');
const proctree = require('./proctree');
const { detectOOM } = require('./logparse');

const MAX_LOG_LINES = 800; // in-memory ring per process
const MAX_LOG_LINE_CHARS = 4000; // bound a single runaway log line

function authHeaders(apiKey) {
  const key = String(apiKey == null ? '' : apiKey).trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

// PIDs spawned by this process. Exit/signal hooks kill any child still alive
// on an abrupt app exit so a crash cannot leave orphaned inference servers.
const liveChildren = new Map();
let exitCleanupInstalled = false;
const CLEANUP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function trimLogLine(line) {
  const text = String(line == null ? '' : line);
  if (text.length <= MAX_LOG_LINE_CHARS) return text;
  return `${text.slice(0, MAX_LOG_LINE_CHARS)} … [${text.length - MAX_LOG_LINE_CHARS} chars truncated]`;
}

/** Validate a slot cache filename: never a path, never a traversal segment. */
function sanitizeSlotFilename(name) {
  if (typeof name !== 'string') {
    throw new EngineError('Slot cache filename must be text', 'invalid-filename');
  }
  const s = name.trim();
  if (!s || s.length > 128) {
    throw new EngineError('Slot cache filename must be 1–128 characters', 'invalid-filename');
  }
  if (s === '.' || s === '..' || s.includes('/') || s.includes('\\') || /[\u0000-\u001f\u007f]/.test(s)) {
    throw new EngineError('Slot cache filename must not contain path separators or control characters', 'invalid-filename');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(s)) {
    throw new EngineError('Slot cache filename contains unsupported characters', 'invalid-filename');
  }
  return s;
}

function normalizeSlotId(slotId) {
  if (typeof slotId === 'number' && Number.isInteger(slotId) && slotId >= 0 && slotId <= 65535) return slotId;
  if (typeof slotId === 'string' && /^\d{1,5}$/.test(slotId.trim())) {
    const n = Number(slotId.trim());
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  throw new EngineError('Slot id must be a non-negative integer', 'invalid-slot');
}

/** Resolve the managed slot-save directory, creating the default only when requested. */
function resolveSlotSaveDir(dataDir, params) {
  const p = params || {};
  const raw = p.slotSavePath !== undefined && p.slotSavePath !== null ? String(p.slotSavePath).trim() : '';
  // Match the adapter: explicit slotSaveEnabled wins; a legacy profile with a
  // custom path and no enabled flag is treated as enabled.
  const enabled = p.slotSaveEnabled === true || (p.slotSaveEnabled === undefined && raw.length > 0);
  if (!enabled) return null;
  if (/[\u0000\r\n]/.test(raw) || raw.length > 4096) {
    throw new EngineError('Slot cache path contains invalid characters or is too long', 'bad-slot-path');
  }
  const dir = raw ? path.resolve(raw) : path.resolve(dataDir || '.', 'slot-cache');
  if (dir === path.parse(dir).root) {
    throw new EngineError('Refusing to use the filesystem root as the slot cache directory', 'bad-slot-path');
  }
  return dir;
}

function installProcessCleanup() {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once('exit', cleanupLiveChildrenSync);
  // Monitor fires before Node prints/terminates for an uncaught exception, so
  // a crash still tears down managed engines without swallowing the error.
  try { process.on('uncaughtExceptionMonitor', cleanupLiveChildrenSync); } catch (_) { /* older runtime */ }
  for (const signal of CLEANUP_SIGNALS) {
    const handler = () => {
      cleanupLiveChildrenSync();
      try { process.removeListener(signal, handler); } catch (_) { /* ignore */ }
      // Re-raise so the process still exits with the normal signal status.
      try { process.kill(process.pid, signal); } catch (_) { process.exit(1); }
    };
    try { process.once(signal, handler); } catch (_) { /* unsupported signal */ }
  }
}

function cleanupLiveChildrenSync() {
  for (const rec of [...liveChildren.values()]) {
    const pid = Number(rec.pid);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    if (isWindows()) {
      try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); } catch (_) { /* best effort */ }
      continue;
    }
    const targets = [pid];
    try { targets.push(...proctree.collectDescendants(pid)); } catch (_) { /* process gone */ }
    if (rec.processGroup) { try { process.kill(-pid, 'SIGKILL'); } catch (_) { /* not a group leader */ } }
    for (const target of targets) {
      try { process.kill(target, 'SIGKILL'); } catch (_) { /* already gone */ }
    }
  }
  liveChildren.clear();
}

function trackLiveChild(pid, processGroup) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return;
  liveChildren.set(n, { pid: n, processGroup: !!processGroup });
  installProcessCleanup();
}

function untrackLiveChild(pid) {
  if (pid !== undefined && pid !== null) liveChildren.delete(Number(pid));
}

class DuplicateProcessError extends Error {
  constructor(key, existing) {
    const what = existing && existing.pid ? `process ${existing.pid}` : 'a process that is still starting';
    super(`This model is already served by Black Mirror (${what}, port ${existing && existing.port}). Stop it first or use a different port.`);
    this.name = 'DuplicateProcessError';
    this.code = 'duplicate';
    this.key = key;
    this.existing = existing;
  }
}

class ServerController {
  constructor(registry, logger, opts = {}) {
    this.registry = registry;
    this.logger = logger;
    this.library = opts.library || null;
    this.dataDir = opts.dataDir;
    this.logDir = path.join(opts.dataDir || '.', 'server-logs');
    fs.mkdirSync(this.logDir, { recursive: true });
    /** key -> {pid, proc, engineId, model, port, bind, startedAt, logs, status, logFile} */
    this.processes = new Map();
    // Synchronous launch reservations prevent two concurrent starts from
    // passing the duplicate/port checks before either one inserts a process.
    this._pendingLaunches = new Map();
    this._pendingPorts = new Map();
    this._orphanCleanupFailed = [];
    this.onEvent = opts.onEvent || (() => {});
    this.readyTimeoutMs = opts.readyTimeoutMs || 180000;
    this.fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    this.oomGuardrails = { maxRetries: 3, stepDownFactor: 0.5, ...(opts.oomGuardrails || {}) };
    this.autoRetryOnOOM = opts.autoRetryOnOOM !== undefined
      ? !!opts.autoRetryOnOOM
      : !!this.oomGuardrails.autoRetryOOM;
    this._nextId = 1;
    // Ownership records: identity evidence for every process we spawn, so a
    // crashed/restarted app can re-verify ownership instead of trusting PIDs.
    this._ownershipStore = new JsonStore(path.join(opts.dataDir || '.', 'managed-processes.json'), { records: [] });
    this._ownershipStore.load();
    this.recoveredExternal = []; // alive processes that failed ownership verification
    this.remotes = new Map();
    this._nextRemoteId = 1;
    // Persisted endpoint registry (connect-only, never owned).
    try {
      this._remoteStore = new JsonStore(path.join(opts.dataDir || '.', 'remotes.json'), { nextId: 1, remotes: [] });
      this._remoteStore.load();
      this._nextRemoteId = this._remoteStore.data.nextId || 1;
      for (const r of this._remoteStore.data.remotes || []) this.remotes.set(r.id, r);
    } catch (_) { /* non-fatal */ }
    // Attach-lifecycle endpoints (LM Studio) survive an app restart.
    try {
      this._attachStore = new JsonStore(path.join(opts.dataDir || '.', 'attached.json'), { records: [] });
      this._attachStore.load();
    } catch (_) { this._attachStore = { data: { records: [] }, save() {} }; }
    this._healthTimer = null;
  }

  _saveAttached() {
    try {
      const records = [...this.processes.values()]
        .filter(p => p.mode === 'attached' && p.status !== 'stopped')
        .map(p => ({
          engineId: p.engineId, model: p.model, port: p.port, bind: p.bind,
          params: p.params || {}, idleTtlSeconds: p.idleTtlSeconds
        }));
      this._attachStore.data.records = records;
      this._attachStore.save();
    } catch (_) { /* non-fatal */ }
  }

  _saveOwnership() {
    try {
      const active = [...this.processes.values()]
        .filter(p => p.pid && p.status !== 'stopped')
        .map(p => ({
          id: p.id, pid: p.pid, engineId: p.engineId, model: p.model,
          modelPath: p.modelPath || null, port: p.port, bind: p.bind,
          startedAt: p.startedAt, exePath: p.exePath || null,
          startTime: p.startTime || null, processGroup: p.processGroup !== false
        }));
      this._ownershipStore.data.records = [...active, ...(this._orphanCleanupFailed || [])];
      this._ownershipStore.save();
    } catch (_) { /* non-fatal */ }
  }

  /**
   * Startup recovery: clean up stale managed processes.
   *  - process gone            → record cleared (clean outcome)
   *  - identity VERIFIED       → stopped as an orphan, then record cleared
   *  - identity CANNOT verify  → classified external, never stopped, reported
   * Never trusts a PID alone: exact executable, exact model argument and
   * matching start time are all required before terminating anything.
   */
  async recoverAtStartup() {
    const records = (this._ownershipStore.data.records || []).slice();
    const external = [];
    const cleared = [];
    const stopped = [];
    const cleanupFailed = [];
    this._orphanCleanupFailed = [];
    for (const rec of records) {
      const snap = ownership.snapshotProcess(rec.pid);
      if (!snap) { cleared.push(rec); continue; }
      const verdict = ownership.verifyOwnership(rec, snap);
      if (!verdict.owned) {
        external.push({ ...rec, snapshot: { exe: snap.exe, cmdline: snap.cmdline.slice(0, 8) }, reason: verdict.reason });
        continue;
      }
      const tree = await proctree.killOwnedTree(rec.pid, { processGroup: false });
      if (tree.confirmedDead) {
        stopped.push({ ...rec, descendants: tree.descendants.length });
      } else {
        cleanupFailed.push({ ...rec, aliveAfter: tree.aliveAfter, refused: tree.refused });
        this._orphanCleanupFailed.push(rec);
      }
    }
    this.recoveredExternal = external;
    this._saveOwnership();
    if (stopped.length || cleanupFailed.length || external.length) {
      this.logger.info('controller', `recovery: ${stopped.length} stale cleaned, ${cleanupFailed.length} cleanup-failed, ${external.length} external-unverified, ${cleared.length} gone`);
    }
    return { adopted: [], external, cleared, stopped, cleanupFailed };
  }

  /** TCP liveness of the API port (true when something accepts connections). */
  async _portResponding(port, host = '127.0.0.1', timeoutMs = 1500) {
    return new Promise(resolve => {
      const sock = net.connect({ port: Number(port), host, timeout: timeoutMs });
      const done = v => { try { sock.destroy(); } catch (_) { /* ignore */ } resolve(v); };
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    });
  }

  /** HTTP liveness: true when the endpoint still answers. */
  async _httpResponding(url, timeoutMs = 1500, apiKey = null) {
    try {
      const res = await this.fetchImpl(url, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(timeoutMs)
      });
      return true; // any HTTP answer means something still serves
    } catch (_) { return false; }
  }

  _saveRemotes() {
    try {
      this._remoteStore.data.nextId = this._nextRemoteId;
      this._remoteStore.data.remotes = [...this.remotes.values()];
      this._remoteStore.save();
    } catch (_) { /* non-fatal */ }
  }

  /** Remote / external OpenAI-compatible endpoints — CONNECT ONLY, never owned. */
  listRemotes() { return [...this.remotes.values()]; }

  addRemote({ label, baseUrl, model }) {
    const url = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url)) throw new EngineError('Endpoint URL must start with http:// or https://', 'bad-url');
    const id = 'remote-' + (this._nextRemoteId++);
    const rec = { id, label: label || url, baseUrl: url, model: model || null, addedAt: Date.now(), status: 'unknown', mode: 'remote' };
    this.remotes.set(id, rec);
    this._saveRemotes();
    this._emit('remote-added', rec);
    return rec;
  }

  removeRemote(id) {
    const had = this.remotes.delete(id);
    if (had) { this._saveRemotes(); this._emit('remote-removed', { id }); }
    return had;
  }

  /**
   * Connection test for a remote endpoint: GET /v1/models with timeout.
   * Read-only; nothing is owned, launched or stopped.
   */
  async testRemote(idOrUrl) {
    const rec = this.remotes.get(idOrUrl) || { baseUrl: idOrUrl, id: null, label: idOrUrl };
    const started = Date.now();
    try {
      const res = await this.fetchImpl(`${rec.baseUrl}/v1/models`, { signal: AbortSignal.timeout(8000) });
      const ms = Date.now() - started;
      if (!res.ok) {
        if (rec.id) { rec.status = 'unreachable'; rec.lastError = `HTTP ${res.status}`; }
        return { ok: false, latencyMs: ms, error: `HTTP ${res.status}`, models: [] };
      }
      const data = await res.json();
      const models = (data.data || data.models || []).map(m => m.id || m.name).filter(Boolean);
      if (rec.id) { rec.status = 'connected'; rec.lastError = null; rec.models = models; }
      return { ok: true, latencyMs: ms, models };
    } catch (e) {
      if (rec.id) { rec.status = 'unreachable'; rec.lastError = e.message; }
      return { ok: false, latencyMs: Date.now() - started, error: e.message, models: [] };
    }
  }

  list() {
    const managed = [...this.processes.values()].map(p => this._public(p));
    const remote = [...this.remotes.values()].map(r => ({
      id: r.id, engineId: 'remote', model: r.model, displayName: r.label,
      status: r.status === 'connected' ? 'running' : r.status === 'unreachable' ? 'crashed' : 'unknown',
      mode: 'remote', pid: null, port: null, bind: null, startedAt: r.addedAt,
      baseUrl: r.baseUrl, logLines: 0, models: r.models || null
    }));
    return [...remote, ...managed]; // remote first: they are connect-only
  }

  _public(p) {
    const modelPath = p.model || null;
    const displayName = p.displayName
      || (modelPath ? baseNameAny(modelPath).replace(/\.gguf$/i, '') : null)
      || null;
    const suggestedParams = p.oom ? nextOomRetryParams(p.params, { factor: this.oomGuardrails.stepDownFactor }) : null;
    const oom = p.oom ? {
      backend: p.oom.backend,
      message: p.oom.message,
      line: p.oom.line,
      at: p.oom.at,
      fromGpuLayers: p.oom.fromGpuLayers,
      suggestedGpuLayers: p.oom.suggestedGpuLayers
    } : null;
    return {
      id: p.id, pid: p.pid, engineId: p.engineId, model: modelPath,
      displayName,
      params: p.params || {},
      port: p.port, bind: p.bind, startedAt: p.startedAt,
      status: p.status, mode: p.mode || 'managed',
      family: p.family || null,
      idleTtlSeconds: p.idleTtlSeconds !== undefined ? p.idleTtlSeconds : null,
      pidRecovered: !!p.pidRecovered,
      exePath: p.exePath || null,
      baseUrl: `http://${p.bind === '0.0.0.0' ? '127.0.0.1' : p.bind}:${p.port}`,
      logLines: p.logs.length,
      oom,
      canRetryLowerNgl: !!suggestedParams,
      suggestedParams,
      oomRetryAttempt: p.oomRetryAttempt || 0
    };
  }

  /** Find a managed process by engineId+model. */
  findFor(engineId, model) {
    for (const p of this.processes.values()) {
      if (p.engineId === engineId && p.model === model) return p;
    }
    return null;
  }

  _emit(event, payload) { this.onEvent({ event, ...payload, ts: Date.now() }); }

  _releaseReservation(key, port, reservation) {
    if (!reservation) return;
    if (this._pendingLaunches.get(key) === reservation) this._pendingLaunches.delete(key);
    const p = Number(port);
    if (Number.isInteger(p) && this._pendingPorts.get(p) === reservation) this._pendingPorts.delete(p);
  }

  _recordOom(p, oom, line) {
    if (!p || p.oom) return;
    const params = p.params || {};
    const nextParams = nextOomRetryParams(params, { factor: this.oomGuardrails.stepDownFactor });
    p.oom = {
      backend: oom.backend,
      message: oom.message || String(line || '').trim(),
      line: String(line || '').trim(),
      at: Date.now(),
      fromGpuLayers: params.gpuLayers ?? null,
      suggestedGpuLayers: nextParams ? nextParams.gpuLayers : null,
      suggestedParams: nextParams
    };
    this._emit('server-oom', {
      id: p.id, engineId: p.engineId, model: p.model,
      backend: p.oom.backend,
      message: p.oom.message,
      fromGpuLayers: p.oom.fromGpuLayers,
      suggestedGpuLayers: p.oom.suggestedGpuLayers,
      suggestedParams: nextParams,
      canRetryLowerNgl: !!nextParams
    });
  }

  _handleServerLine(p, stream, line) {
    if (!line) return;
    this._appendLog(p, stream, line);
    if (!p.oom) {
      const oomLine = trimLogLine(line);
      const oom = detectOOM(oomLine);
      if (oom) this._recordOom(p, oom, oomLine);
    }
  }

  _appendLog(p, stream, line) {
    if (!line) return;
    const text = trimLogLine(line);
    const entry = `[${new Date().toISOString()}][${stream}] ${text}`;
    p.logs.push(entry);
    if (p.logs.length > MAX_LOG_LINES) p.logs.splice(0, p.logs.length - MAX_LOG_LINES);
    try { fs.appendFileSync(p.logFile, entry + '\n'); } catch (_) { /* ignore */ }
    this._emit('server-log', { id: p.id, line: entry });
  }

  /**
   * Start an inference server. When autoRetryOnOOM is enabled and a GPU OOM
   * is detected during startup, clean up the failed attempt and retry with a
   * stepped-down -ngl (GPU offload layers), up to the configured limit.
   */
  async start(opts) {
    const auto = opts && opts.autoRetryOnOOM !== undefined ? !!opts.autoRetryOnOOM : !!this.autoRetryOnOOM;
    const factor = this.oomGuardrails.stepDownFactor;
    const maxRetries = Number.isFinite(Number(this.oomGuardrails.maxRetries)) ? Number(this.oomGuardrails.maxRetries) : 3;
    let current = { ...(opts || {}), params: { ...((opts && opts.params) || {}) } };
    let attempts = 0;
    while (true) {
      try {
        return await this._startOnce(current);
      } catch (e) {
        if (!e || e.code !== 'oom' || !auto || attempts >= maxRetries) throw e;
        const nextParams = nextOomRetryParams(current.params, { factor });
        if (!nextParams) throw e;
        const keyModel = current.modelPath || current.modelName;
        const fromNgl = current.params.gpuLayers;
        attempts++;
        this.logger.warn('controller', `GPU OOM during startup — retry ${attempts}/${maxRetries} with -ngl ${nextParams.gpuLayers}`);
        this._emit('server-oom-retry', {
          engineId: current.engineId, model: keyModel,
          attempt: attempts, maxRetries,
          fromGpuLayers: fromNgl, toGpuLayers: nextParams.gpuLayers
        });
        const existing = this.findFor(current.engineId, keyModel);
        if (existing) {
          let stopResult = null;
          try { stopResult = await this.stop(existing.id); } catch (_) { /* inspect process below */ }
          if (existing.proc && existing.proc.exitCode === null && existing.proc.signalCode === null) throw e;
          if (this.processes.has(existing.id) && (!stopResult || stopResult.confirmed !== true)) {
            this.processes.delete(existing.id);
          }
        }
        current = { ...current, params: nextParams, autoRetryOnOOM: false, oomRetryAttempt: attempts };
      }
    }
  }

  /**
   * Start an inference server once (no OOM retry loop).
   * opts: { engineId, modelPath|modelName, port, bind, params, modelDisplayName }
   * Resolves when the engine reports readiness (or 'detached' for engines
   * without a readiness probe).
   */
  async _startOnce(opts) {
    const d = this.registry.descriptor(opts.engineId);
    const adapter = this.registry.adapter(opts.engineId);
    const model = opts.modelPath || opts.modelName;
    const key = `${opts.engineId}:${model}`;

    // ---- duplicate launch prevention ----
    const existing = this.findFor(opts.engineId, model);
    if (existing && ['starting', 'running', 'degraded'].includes(existing.status)) {
      throw new DuplicateProcessError(key, this._public(existing));
    }
    const pending = this._pendingLaunches.get(key);
    if (pending) throw new DuplicateProcessError(key, pending);
    // Engines that run their own server (LM Studio) are attached, not spawned:
    // no port to claim (the engine already listens there), no process to own.
    if (d.lifecycle === 'attach') {
      const reservation = { id: null, pid: null, port: opts.port, model, key };
      this._pendingLaunches.set(key, reservation);
      try { return await this._startAttached(d, adapter, { ...opts, model }); }
      finally { this._releaseReservation(key, null, reservation); }
    }

    // Another managed server may already use the same port with a different model.
    const portNumber = Number(opts.port);
    for (const p of this.processes.values()) {
      if (Number(p.port) === portNumber && ['starting', 'running', 'degraded'].includes(p.status)) {
        throw new EngineError(`Port ${opts.port} is already used by a Black Mirror server (${p.model}). Pick another port.`, 'port-busy');
      }
    }
    const pendingPort = Number.isInteger(portNumber) ? this._pendingPorts.get(portNumber) : null;
    if (pendingPort) {
      throw new EngineError(`Port ${opts.port} is already being claimed by a Black Mirror server (${pendingPort.model}). Pick another port.`, 'port-busy');
    }

    // Reserve the model key and port synchronously BEFORE any await so two
    // concurrent start() calls cannot both pass the checks above.
    const reservation = { id: null, pid: null, port: opts.port, model, key };
    this._pendingLaunches.set(key, reservation);
    if (Number.isInteger(portNumber)) this._pendingPorts.set(portNumber, reservation);
    let reservationHeld = true;
    let exe, params, args, id, logFile, p;
    try {
      // External port occupant?
      const portState = await checkPort(opts.port, opts.bind || '127.0.0.1');
      if (!portState.free) {
        throw new EngineError(`Port ${opts.port} is already in use by another application (${portState.reason}). Choose a different API port.`, 'port-busy');
      }

      // ---- executable + args ----
      try { exe = adapter.executablePath(); }
      catch (e) { throw e; }
      params = { ...(opts.params || {}) };
      // llama.cpp slot save/restore: create the managed cache directory when
      // enabled and pass the resolved path to --slot-save-path.
      if (d.family === 'llama.cpp') {
        const slotDir = resolveSlotSaveDir(this.dataDir || '.', params);
        if (slotDir) {
          try { fs.mkdirSync(slotDir, { recursive: true }); }
          catch (e) { throw new EngineError(`Could not create slot cache directory: ${e.message}`, 'slot-dir'); }
          params.slotSavePath = slotDir;
        } else {
          delete params.slotSavePath;
        }
      }
      // Auto-pair multimodal models with their linked mmproj projector. An
      // explicit params.mmprojPath always wins; library.linkedMmprojFor respects
      // manual overrides and only falls back to a confident automatic match.
      if (d.family === 'llama.cpp' && !params.mmprojPath && opts.modelPath && this.library && opts.autoMmproj !== false) {
        try {
          const profile = typeof this.library.getProfile === 'function' ? this.library.getProfile(model) : null;
          let linked = profile && profile.mmprojPath ? profile.mmprojPath : null;
          if (!linked && typeof this.library.linkedMmprojFor === 'function') linked = this.library.linkedMmprojFor(model);
          if (linked) params.mmprojPath = linked;
        } catch (_) { /* auto-pairing is best-effort and must never block launch */ }
      }
      args = adapter.buildServerArgs(model, params, { port: opts.port, bind: opts.bind || '127.0.0.1' });

      id = 'srv-' + (this._nextId++);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      logFile = path.join(this.logLogDirSafe(), `${id}-${d.id}-${stamp}.log`);

      p = {
        id, engineId: opts.engineId, model,
        family: d.family,
        displayName: opts.modelDisplayName || opts.modelName || path.basename(String(model)),
        port: opts.port, bind: opts.bind || '127.0.0.1',
        params, startedAt: null, pid: null,
        idleTtlSeconds: opts.idleTtlSeconds !== undefined ? opts.idleTtlSeconds : null,
        proc: null, logs: [], status: 'starting', logFile,
        readyUrl: null, adapter: d.api, oom: null,
        oomRetryAttempt: opts.oomRetryAttempt || 0
      };
      this.processes.set(id, p);
      this._releaseReservation(key, opts.port, reservation);
      reservationHeld = false;
    } catch (e) {
      if (reservationHeld) this._releaseReservation(key, opts.port, reservation);
      throw e;
    }
    this._emit('server-starting', { id, engineId: opts.engineId, model, port: opts.port });

    let proc;
    const spawnEnv = {
      ...process.env,
      ...(typeof adapter.buildServerEnv === 'function'
        ? adapter.buildServerEnv({ port: opts.port, bind: opts.bind || '127.0.0.1' }, this.dataDir, opts.params, d)
        : {}),
      ...(opts.env || {})
    };
    // POSIX: put the engine in its own process group so stop, signal cleanup
    // and the exit hook can terminate the whole tree with one group signal.
    // Windows uses taskkill /T for the tree, so no detached console is needed.
    p.processGroup = !isWindows();
    const spawnOpts = {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: spawnEnv,
      detached: p.processGroup
    };
    try {
      proc = spawn(exe, args, spawnOpts);
    } catch (e) {
      this.processes.delete(id);
      throw new EngineError(`Failed to spawn ${exe}: ${e.message}`, 'spawn');
    }
    p.proc = proc;
    p.pid = proc.pid;
    p.startedAt = Date.now();
    p.modelPath = model;
    p.exePath = exe;
    p.startTime = ownership.snapshotProcess(proc.pid)?.startTime || null; // PID-reuse guard
    trackLiveChild(proc.pid, p.processGroup);
    this._saveOwnership();
    this.logger.info('controller', `started pid=${proc.pid} engine=${d.id} model=${model} port=${opts.port}`, { args });

    proc.stdout.on('data', chunk => String(chunk).split(/\r?\n/).forEach(l => this._handleServerLine(p, 'out', l)));
    proc.stderr.on('data', chunk => String(chunk).split(/\r?\n/).forEach(l => this._handleServerLine(p, 'err', l)));
    // Piped stdio keeps the parent event loop alive. Drop those refs once the
    // child is gone so a finished test run (and app shutdown) is not pinned
    // by a closed pipe. The child itself stays referenced until exit so a
    // still-running server is visible to the process owner.
    const releaseStdio = () => {
      try { proc.stdout.destroy(); } catch (_) { /* already closed */ }
      try { proc.stderr.destroy(); } catch (_) { /* already closed */ }
    };
    proc.on('exit', (code, signal) => {
      untrackLiveChild(p.pid);
      const wasIntentional = p.status === 'stopping';
      p.status = wasIntentional ? 'stopped' : (code === 0 ? 'stopped' : 'crashed');
      p.exitCode = code;
      p.endedAt = Date.now();
      this._appendLog(p, 'sys', `process exited code=${code} signal=${signal}`);
      this._emit('server-exit', { id, pid: p.pid, code, signal, status: p.status });
      this._saveOwnership();
      releaseStdio();
      // Keep record for a short while for UI final state, then drop.
      // unref: never keep the app (or the test runner) alive for cleanup.
      const t = setTimeout(() => { if (['stopped', 'crashed'].includes(p.status)) this.processes.delete(id); }, 30000);
      if (t.unref) t.unref();
    });
    proc.on('error', err => {
      untrackLiveChild(p.pid);
      this._appendLog(p, 'sys', `spawn error: ${err.message}`);
      p.status = 'crashed';
      this._saveOwnership();
    });

    // ---- readiness ----
    if (d.readyProbe && d.readyProbe.type === 'http') {
      const base = `http://127.0.0.1:${opts.port}`;
      p.readyUrl = base + d.readyProbe.path;
      await this._waitReady(p);
    } else {
      p.status = 'running'; // externally managed services without probes
    }
    return this._public(p);
  }

  /**
   * Attach to a server the engine runs itself (lifecycle "attach", e.g. LM
   * Studio's daemon). Nothing is spawned, loaded or stopped: Black Mirror only
   * records the endpoint and the model key chat requests are addressed to.
   * Stopping such a server detaches; the engine's server keeps running.
   */
  async _startAttached(d, adapter, opts) {
    if (!opts.model) throw new EngineError(`Choose a model from ${d.displayName}'s library first.`, 'unknown-model');
    const base = `http://${opts.bind === '0.0.0.0' ? '127.0.0.1' : (opts.bind || '127.0.0.1')}:${opts.port}`;
    const params = opts.params || {};
    // Reachability and model check both come from the engine's own library.
    const entry = (await adapter.listModels(base, this.fetchImpl, { apiKey: params.apiKey })).find(m => m.id === opts.model);
    if (!entry) throw new EngineError(`Model "${opts.model}" is not in ${d.displayName}'s library.`, 'unknown-model');
    const p = this._createAttached(d, { ...opts, params }, base, false);
    if (entry.state && entry.state !== 'loaded') {
      this._appendLog(p, 'sys', `model "${opts.model}" is not loaded yet — it loads on the first message when the engine's JIT loading is enabled, otherwise load it in ${d.displayName} first`);
    }
    this.logger.info('controller', `attached engine=${d.id} model=${opts.model} port=${opts.port} (engine-run server, never stopped)`);
    this._emit('server-ready', { id: p.id, pid: null, port: p.port });
    return this._public(p);
  }

  _createAttached(d, opts, base, restored) {
    const id = 'srv-' + (this._nextId++);
    const p = {
      id, engineId: opts.engineId, model: opts.model, modelPath: opts.model,
      family: d.family,
      displayName: opts.model, // the model key is the API identity
      port: opts.port, bind: opts.bind || '127.0.0.1',
      params: opts.params || {}, startedAt: Date.now(), pid: null,
      idleTtlSeconds: opts.idleTtlSeconds !== undefined ? opts.idleTtlSeconds : null,
      proc: null, logs: [], status: 'running', mode: 'attached', logFile: null,
      readyUrl: base + '/v1/models', adapter: d.api
    };
    this.processes.set(id, p);
    this._appendLog(p, 'sys', `${restored ? 're-attached' : 'attached'} to ${d.displayName} at ${base} (model ${opts.model}) — the server is not owned by Black Mirror and is never stopped by it`);
    this._saveAttached();
    return p;
  }

  /** Re-attach saved endpoints after an app restart when the engine is reachable. */
  async restoreAttached() {
    const records = Array.isArray(this._attachStore.data.records) ? this._attachStore.data.records.slice() : [];
    const restored = [];
    for (const rec of records) {
      try {
        if (!rec || !rec.engineId || !rec.model || !rec.port) continue;
        const d = this.registry.descriptor(rec.engineId);
        if (!d || d.lifecycle !== 'attach') continue;
        const adapter = this.registry.adapter(rec.engineId);
        const base = `http://${rec.bind === '0.0.0.0' ? '127.0.0.1' : (rec.bind || '127.0.0.1')}:${rec.port}`;
        const params = rec.params || {};
        const entry = (await adapter.listModels(base, this.fetchImpl, { apiKey: params.apiKey })).find(m => m.id === rec.model);
        if (!entry) {
          this.logger.warn('controller', `cannot restore attached ${rec.engineId} model=${rec.model}: model not in library`);
          continue;
        }
        if ([...this.processes.values()].some(p => p.mode === 'attached' && p.engineId === rec.engineId && p.model === rec.model)) continue;
        const p = this._createAttached(d, { ...rec, params }, base, true);
        restored.push(this._public(p));
        this._emit('server-ready', { id: p.id, pid: null, port: p.port, restored: true });
      } catch (e) {
        this.logger.warn('controller', `cannot restore attached ${rec.engineId} port=${rec.port}: ${e.message}`);
      }
    }
    return restored;
  }

  startHealthChecks(intervalMs = 10000) {
    if (this._healthTimer) return;
    this._healthTimer = setInterval(() => { this.checkAttachedHealth().catch(() => {}); }, intervalMs);
    if (this._healthTimer.unref) this._healthTimer.unref();
  }

  stopHealthChecks() {
    if (this._healthTimer) { clearInterval(this._healthTimer); this._healthTimer = null; }
  }

  /** Probe attached engine servers and update their status when reachability changes. */
  async checkAttachedHealth() {
    const attached = [...this.processes.values()]
      .filter(p => p.mode === 'attached' && (p.status === 'running' || p.status === 'unreachable'));
    let changed = false;
    await Promise.all(attached.map(async p => {
      const base = `http://${p.bind === '0.0.0.0' ? '127.0.0.1' : (p.bind || '127.0.0.1')}:${p.port}`;
      let ok = false;
      try {
        const apiKey = p.params && p.params.apiKey;
        const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
        const res = await this.fetchImpl(`${base}/api/v0/models`, { headers, signal: AbortSignal.timeout(2500) });
        ok = !!(res && res.ok);
      } catch (_) { ok = false; }
      const next = ok ? 'running' : 'unreachable';
      if (p.status === next) return;
      p.status = next;
      changed = true;
      if (ok) {
        this._appendLog(p, 'sys', `reconnected to engine at ${base}`);
        this._emit('server-ready', { id: p.id, pid: null, port: p.port, reconnected: true });
      } else {
        this._appendLog(p, 'sys', `engine server at ${base} is unreachable`);
        this._emit('server-exit', { id: p.id, pid: null, code: null, signal: null, status: 'unreachable' });
      }
    }));
    return changed;
  }

  async _waitReady(p) {
    const deadline = Date.now() + this.readyTimeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (p.oom) {
        throw new EngineError(`GPU out of memory (${p.oom.backend}) during startup: ${p.oom.message}`, 'oom');
      }
      if (p.status === 'crashed' || !p.proc || p.proc.exitCode !== null) {
        if (!p.oom) {
          for (const line of p.logs.slice(-40)) {
            const oom = detectOOM(line);
            if (oom) { this._recordOom(p, oom, line); break; }
          }
        }
        if (p.oom) {
          throw new EngineError(`GPU out of memory (${p.oom.backend}) during startup: ${p.oom.message}`, 'oom');
        }
        throw new EngineError(
          `Server exited during startup. Last log lines:\n${p.logs.slice(-8).join('\n')}`,
          'startup-failed');
      }
      try {
        const res = await this.fetchImpl(p.readyUrl, {
          headers: authHeaders(p.params && p.params.apiKey),
          signal: AbortSignal.timeout(2000)
        });
        if (res.ok) {
          p.status = 'running';
          this._emit('server-ready', { id: p.id, pid: p.pid, port: p.port });
          this.logger.info('controller', `server ${p.id} ready on port ${p.port}`);
          return this._public(p);
        }
        lastErr = `HTTP ${res.status}`;
      } catch (e) {
        lastErr = e.message;
      }
      await sleep(500);
    }
    throw new EngineError(`Server did not become ready within ${Math.round(this.readyTimeoutMs / 1000)}s (${lastErr}). It is still running — check the live log; stop it if needed.`, 'ready-timeout');
  }

  /**
   * Stop a MANAGED process. Refuses to kill anything not in the registry —
   * this is the guard against touching externally managed inference servers.
   */
  /**
   * Stop a MANAGED process with VERIFIED termination. A truthy result means
   * the process exit was actually observed (not merely requested). The port
   * and HTTP liveness are checked afterwards; if any check cannot be
   * confirmed, the result says so — never a silent fake success.
   */
  async stop(idOrKey) {
    if (this.remotes && this.remotes.has(idOrKey)) {
      throw new EngineError('Remote endpoints are never stopped by Black Mirror', 'not-owned');
    }
    const p = this._resolve(idOrKey);
    if (!p) throw new EngineError(`No managed server "${idOrKey}"`, 'not-found');
    if (p.mode === 'remote') throw new EngineError('Remote endpoints are never stopped by Black Mirror', 'not-owned');
    if (p.mode === 'attached') {
      // Nothing was spawned, so detaching is the whole stop. The engine's own
      // server — and any model it has loaded — is left running.
      this.processes.delete(p.id);
      this._saveAttached();
      this._emit('server-exit', { id: p.id, pid: null, code: 0, signal: null, status: 'stopped' });
      this.logger.info('controller', `detached from ${p.engineId} model=${p.model} (engine-run server left running)`);
      return { id: p.id, pid: null, killed: false, detached: true, exitObserved: true, pidAliveAfter: false, portReleased: false, httpDown: false, confirmed: true };
    }
    // Concurrent stops of the same server share one verified termination. A
    // second caller must not signal the PID again (it may already be reused).
    if (p._stopPromise) return p._stopPromise;
    const stopPromise = this._stopManaged(p);
    p._stopPromise = stopPromise;
    const clear = () => { if (p._stopPromise === stopPromise) p._stopPromise = null; };
    stopPromise.then(clear, clear);
    return stopPromise;
  }

  async _stopManaged(p) {
    p.status = 'stopping';
    const pid = p.pid;
    const result = { id: p.id, pid, killed: false, exitObserved: false, pidAliveAfter: null, portReleased: null, httpDown: null, confirmed: false };

    const procExited = !!(p.proc && (p.proc.exitCode !== null || p.proc.signalCode !== null));
    if (procExited) {
      // already exited on its own (normal exit or signal)
      result.exitObserved = true;
      result.killed = true;
    } else {
      this.logger.info('controller', `stopping managed pid=${pid} (${p.id})`);
      if (isWindows()) {
        // Kill the whole child tree (llama-server may spawn workers).
        await new Promise(resolve => {
          const t = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
          t.on('exit', c => { result.taskkillExit = c; resolve(); });
          t.on('error', resolve);
          setTimeout(resolve, 10000).unref?.();
        });
        result.killed = result.taskkillExit === 0;
      } else {
        const tree = await proctree.killOwnedTree(pid, { processGroup: p.processGroup !== false });
        result.tree = { descendants: tree.descendants, aliveAfter: tree.aliveAfter, refused: tree.refused };
        result.killed = tree.signaled || tree.confirmedDead;
        if (tree.refused) this.logger.warn('controller', `stop refused: ${tree.refused}`);
      }
    }

    // ---- verification: observe the exit, then probe port + HTTP ----
    const deadline = Date.now() + (isWindows() ? 8000 : 5000);
    while (Date.now() < deadline) {
      const exited = p.proc ? (p.proc.exitCode !== null || p.proc.signalCode !== null) : !ownership.isAlive(pid);
      if (exited) { result.exitObserved = true; break; }
      await sleep(120);
    }
    result.pidAliveAfter = p.proc ? (p.proc.exitCode === null && p.proc.signalCode === null) : ownership.isAlive(pid);
    if (result.pidAliveAfter && isWindows() && result.taskkillExit !== 0) {
      this.logger.warn('controller', `taskkill exit ${result.taskkillExit} for pid=${pid}`);
    }

    await sleep(150); // allow OS socket teardown
    result.portReleased = !(await this._portResponding(p.port, p.bind === '0.0.0.0' ? '127.0.0.1' : (p.bind || '127.0.0.1')));
    if (p.readyUrl) result.httpDown = !(await this._httpResponding(p.readyUrl, 1500, p.params && p.params.apiKey));
    else result.httpDown = result.portReleased;

    result.confirmed = result.exitObserved && !result.pidAliveAfter && result.portReleased;
    if (result.confirmed) {
      p.status = 'stopped';
      p.endedAt = Date.now();
      this.processes.delete(p.id);
      this._saveOwnership();
      this.logger.info('controller', `stop confirmed pid=${pid} (port ${p.port} released, endpoint silent)`);
    } else {
      p.status = result.pidAliveAfter ? 'running' : 'stopped';
      this.logger.warn('controller', `stop UNRESOLVED for pid=${pid}: exit=${result.exitObserved} alive=${result.pidAliveAfter} portReleased=${result.portReleased} httpDown=${result.httpDown}`);
    }
    return result;
  }

  /**
   * Restart a managed server with the exact same configuration.
   * Requires a confirmed stop (exit observed + port released) before any
   * replacement process is spawned — otherwise a duplicate inference server
   * could be left running when termination remains unresolved.
   */
  async restart(idOrKey) {
    const p = this._resolve(idOrKey);
    if (!p) throw new EngineError(`No managed server "${idOrKey}"`, 'not-found');
    if (p.mode === 'remote') throw new EngineError('Remote endpoints are never restarted by Black Mirror', 'not-owned');
    const opts = {
      engineId: p.engineId,
      modelPath: p.model,
      port: p.port,
      bind: p.bind,
      params: p.params,
      modelDisplayName: p.displayName
    };
    const stopResult = await this.stop(idOrKey);
    if (!stopResult || stopResult.confirmed !== true) {
      const detail = stopResult
        ? `exitObserved=${stopResult.exitObserved} alive=${stopResult.pidAliveAfter} portReleased=${stopResult.portReleased} httpDown=${stopResult.httpDown}`
        : 'no stop result';
      this.logger.warn('controller', `restart aborted: stop unresolved for ${idOrKey} (${detail})`);
      const err = new EngineError(
        `Restart blocked: previous process termination was not confirmed (${detail}). A replacement was not started to avoid duplicate inference processes.`,
        'stop-unresolved'
      );
      err.stopResult = stopResult || null;
      throw err;
    }
    await sleep(300);
    return this.start(opts);
  }

  /**
   * Retry a managed server after GPU OOM with a stepped-down -ngl value.
   * Stops the previous attempt with the normal verified-termination guard
   * before spawning the replacement, so no duplicate process can remain.
   */
  async retryWithLowerNgl(idOrKey, opts = {}) {
    const p = this._resolve(idOrKey);
    if (!p) throw new EngineError(`No managed server "${idOrKey}"`, 'not-found');
    if (p.mode === 'remote') throw new EngineError('Remote endpoints are never restarted by Black Mirror', 'not-owned');
    if (p.mode === 'attached') throw new EngineError('The engine owns this attached server; GPU-layer retry is not available.', 'not-owned');
    const factor = opts && opts.factor !== undefined ? Number(opts.factor) : this.oomGuardrails.stepDownFactor;
    const nextParams = nextOomRetryParams(p.params, { factor });
    if (!nextParams) throw new EngineError('GPU offload layers are already 0; no lower -ngl step is available.', 'oom-no-step');
    const startOpts = {
      engineId: p.engineId, modelPath: p.model, port: p.port, bind: p.bind,
      params: nextParams, modelDisplayName: p.displayName, autoRetryOnOOM: false
    };
    const stopResult = await this.stop(p.id);
    if (!stopResult || stopResult.confirmed !== true) {
      const detail = stopResult
        ? `exitObserved=${stopResult.exitObserved} alive=${stopResult.pidAliveAfter} portReleased=${stopResult.portReleased} httpDown=${stopResult.httpDown}`
        : 'no stop result';
      throw new EngineError(`Retry aborted: previous process termination was not confirmed (${detail}).`, 'stop-unresolved');
    }
    await sleep(300);
    return this.start(startOpts);
  }

  /**
   * Graceful shutdown of everything WE started (app quit). Returns per-process
   * outcomes; unresolved terminations stay recorded and are reported.
   */
  async stopAll(reason = 'app-shutdown') {
    const ids = [...this.processes.keys()];
    const outcomes = {};
    // Attach-lifecycle endpoints are not owned: forget them for this session but
    // keep their saved record so the next start can restore them.
    const attachedIds = ids.filter(id => { const p = this.processes.get(id); return p && p.mode === 'attached'; });
    for (const id of attachedIds) {
      this.processes.delete(id);
      outcomes[id] = { id, pid: null, killed: false, detached: true, confirmed: true, keptForRestore: true };
    }
    const managedIds = ids.filter(id => !attachedIds.includes(id));
    this.logger.info('controller', `stopping ${managedIds.length} managed server(s): ${reason}`);
    await Promise.allSettled(managedIds.map(async id => {
      try { outcomes[id] = await this.stop(id); }
      catch (e) { outcomes[id] = { id, confirmed: false, error: e.message }; }
    }));
    // Only confirmed stops were removed by stop(); unresolved entries stay
    // persisted (ownership store) for next-start recovery.
    const unresolved = Object.values(outcomes).filter(o => o && o.confirmed === false);
    if (unresolved.length) this.logger.warn('controller', `${unresolved.length} server(s) NOT confirmed stopped: ${unresolved.map(u => u.id).join(', ')}`);
    return { reason, outcomes, unresolved: unresolved.map(u => u.id) };
  }

  _resolve(idOrKey) {
    if (this.processes.has(idOrKey)) return this.processes.get(idOrKey);
    for (const p of this.processes.values()) if (`${p.engineId}:${p.model}` === idOrKey) return p;
    return null;
  }

  logLogDirSafe() { return this.logDir; }

  /* ---------- KV-cache slot management (managed llama.cpp servers) ---------- */

  _slotServer(idOrKey) {
    if (this.remotes && this.remotes.has(idOrKey)) {
      throw new EngineError('Remote endpoints do not expose managed KV slots', 'not-owned');
    }
    const p = this._resolve(idOrKey);
    if (!p) throw new EngineError(`No managed server "${idOrKey}"`, 'not-found');
    if (p.mode === 'remote' || p.mode === 'attached') {
      throw new EngineError('KV slots are only available for managed llama.cpp servers', 'not-owned');
    }
    if (p.status !== 'running') {
      throw new EngineError(`Server "${p.id}" is not running (status: ${p.status || 'unknown'})`, 'not-running');
    }
    if (p.family && p.family !== 'llama.cpp') {
      throw new EngineError('KV slot management is only available for llama.cpp servers', 'unsupported');
    }
    return p;
  }

  _slotBaseUrl(p) {
    let host = p.bind === '0.0.0.0' ? '127.0.0.1' : (p.bind || '127.0.0.1');
    if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
    return `http://${host}:${p.port}`;
  }

  async _slotRequest(p, endpoint, opts = {}) {
    const url = this._slotBaseUrl(p) + endpoint;
    const action = opts.action || 'request';
    let res;
    try {
      const init = {
        method: opts.method || 'GET',
        headers: authHeaders(p.params && p.params.apiKey),
        signal: AbortSignal.timeout(opts.timeoutMs || 15000)
      };
      if (opts.body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
      }
      res = await this.fetchImpl(url, init);
    } catch (e) {
      throw new EngineError(`KV slot ${action} failed: ${e && e.message ? e.message : e}`, 'slot-request-failed');
    }
    const ok = res && (typeof res.ok === 'boolean' ? res.ok : (Number(res.status) >= 200 && Number(res.status) < 300));
    if (!ok) {
      const status = res && res.status ? res.status : 'unknown';
      let detail = '';
      try {
        const data = await readResponseData(res);
        const reason = data && (data.error && (data.error.message || data.error) || data.message || (typeof data === 'string' ? data : ''));
        if (reason) detail = ` — ${String(reason).slice(0, 240)}`;
      } catch (_) { /* keep status-only error */ }
      throw new EngineError(`KV slot ${action} failed: HTTP ${status}${detail}`, 'slot-http-error');
    }
    return readResponseData(res);
  }

  /** GET /slots — active slot state for a running managed llama.cpp server. */
  async listSlots(idOrKey) {
    const p = this._slotServer(idOrKey);
    const data = await this._slotRequest(p, '/slots', { action: 'list' });
    if (data === null || data === undefined) return [];
    return data;
  }

  /** POST /slots/:id?action=save with { filename }. */
  async saveSlot(idOrKey, slotId, filename) {
    if (slotId && typeof slotId === 'object' && !Array.isArray(slotId)) {
      filename = slotId.filename !== undefined ? slotId.filename : slotId.name;
      slotId = slotId.slotId !== undefined ? slotId.slotId : slotId.id;
    }
    const p = this._slotServer(idOrKey);
    const sid = normalizeSlotId(slotId);
    const file = sanitizeSlotFilename(filename);
    const data = await this._slotRequest(p, `/slots/${sid}?action=save`, {
      action: 'save', method: 'POST', body: { filename: file }, timeoutMs: 60000
    });
    return {
      ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
      ok: true, action: 'save', slotId: sid, filename: file
    };
  }

  /** POST /slots/:id?action=restore with { filename }. */
  async restoreSlot(idOrKey, slotId, filename) {
    if (slotId && typeof slotId === 'object' && !Array.isArray(slotId)) {
      filename = slotId.filename !== undefined ? slotId.filename : slotId.name;
      slotId = slotId.slotId !== undefined ? slotId.slotId : slotId.id;
    }
    const p = this._slotServer(idOrKey);
    const sid = normalizeSlotId(slotId);
    const file = sanitizeSlotFilename(filename);
    const data = await this._slotRequest(p, `/slots/${sid}?action=restore`, {
      action: 'restore', method: 'POST', body: { filename: file }, timeoutMs: 60000
    });
    return {
      ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
      ok: true, action: 'restore', slotId: sid, filename: file
    };
  }

  /** Externally running inference processes (read-only listing, never killed). */
  async listExternal() {
    const names = ['llama-server', 'ollama', 'lemond', 'lemonade-server'];
    const found = [];
    if (isWindows()) {
      const { spawnSync } = require('child_process');
      const filter = names.map(n => n + '.exe').join(',');
      const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
        `Get-Process -Name ${names.map(n => `'${n}'`).join(',')} -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,WorkingSet64 | ConvertTo-Json -Compress`],
        { timeout: 10000, encoding: 'utf8', windowsHide: true });
      try {
        let j = JSON.parse(r.stdout || '[]');
        if (!Array.isArray(j)) j = [j];
        for (const item of j) {
          found.push({
            pid: item.Id, name: item.ProcessName,
            memoryBytes: item.WorkingSet64 || 0,
            managed: [...this.processes.values()].some(p => p.pid === item.Id)
          });
        }
      } catch (_) { /* PowerShell unavailable */ }
    } else {
      const names = new Set(['llama-server', 'ollama', 'lemond', 'lemonade-server']);
      try {
        for (const ent of fs.readdirSync('/proc')) {
          if (!/^\d+$/.test(ent)) continue;
          const pid = parseInt(ent, 10);
          if (pid === process.pid) continue;
          let comm = '';
          try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch (_) { continue; }
          if (!names.has(comm)) continue;
          let rss = 0;
          try {
            const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
            const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
            if (m) rss = parseInt(m[1], 10) * 1024;
          } catch (_) { /* unreadable */ }
          found.push({
            pid, name: comm, memoryBytes: rss,
            managed: [...this.processes.values()].some(p => p.pid === pid)
          });
        }
      } catch (_) { /* /proc unavailable */ }
    }
    return found;
  }
}

async function readResponseData(res) {
  if (!res) return null;
  if (typeof res.json === 'function') {
    try { return await res.json(); } catch (_) { /* fall through */ }
  }
  if (typeof res.text === 'function') {
    try {
      const text = await res.text();
      if (!text) return null;
      try { return JSON.parse(text); } catch (_) { return text; }
    } catch (_) { return null; }
  }
  return null;
}

function baseNameAny(p) {
  const s = String(p);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

/** Step down GPU offload layers for an OOM retry (default: halve, floor 0). */
function stepDownGpuLayers(current, opts = {}) {
  const n = Number(current);
  if (!Number.isFinite(n) || n <= 0) return null;
  const f = Number(opts.factor);
  const factor = Number.isFinite(f) && f > 0 && f < 1 ? f : 0.5;
  let next = Math.floor(n * factor);
  if (next >= n) next = n - 1;
  return Math.max(0, next);
}

function nextOomRetryParams(params, opts = {}) {
  if (!params || typeof params !== 'object') return null;
  const next = stepDownGpuLayers(params.gpuLayers, opts);
  if (next === null) return null;
  return { ...params, gpuLayers: next };
}

module.exports = {
  ServerController, DuplicateProcessError, stepDownGpuLayers, nextOomRetryParams,
  sanitizeSlotFilename, normalizeSlotId, resolveSlotSaveDir
};
