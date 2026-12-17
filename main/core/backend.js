'use strict';
/**
 * Shared backend boot used by the Electron main process, the headless daemon
 * and the HTTP preview RPC. Plain Node only: no Electron imports.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const { defaultAppDataDir, isWindows } = require('./util');
const { Logger } = require('./log');
const { Emitter } = require('./events');
const { Config } = require('./config');
const { Conversations } = require('./conversations');
const { JsonStore } = require('./store');
const { ModelLibrary } = require('../models/library');
const { EngineRegistry } = require('../engines/registry');
const { EngineInstaller } = require('../engines/installer');
const { ServerController } = require('../server/controller');
const { OpenAIGateway } = require('../server/openai-gateway');
const { Monitor } = require('../monitor/monitor');
const { BenchRunner } = require('../benchmark/bench');
const { CompatibilityLab } = require('../compatlab/lab');
const { Diagnostics } = require('../diagnostics');
const { DaemonService } = require('../daemon-service');
const { McpManager } = require('../mcp');
const { WorkspaceTools } = require('../workspace/tools');
const { RpcCluster } = require('../cluster/rpc');

let PKG_VERSION = '1.2.2';
try { PKG_VERSION = require('../../package.json').version || PKG_VERSION; } catch (_) { /* ignore */ }

function dataDirFromEnv() {
  return process.env.BLACK_MIRROR_DATA_DIR || defaultAppDataDir();
}

function createBackend(opts = {}) {
  const dd = opts.dataDir || dataDirFromEnv();
  fs.mkdirSync(dd, { recursive: true });
  const send = typeof opts.send === 'function' ? opts.send : (() => {});
  const logLevel = opts.logLevel || process.env.BLACK_MIRROR_LOG_LEVEL || 'info';
  const logger = opts.logger || new Logger(path.join(dd, 'logs'), logLevel);
  const appVersion = opts.appVersion || PKG_VERSION;
  if (!opts.logger) logger.info('backend', `Black Mirror backend starting; data dir ${dd}`);

  const bus = new Emitter();
  const config = new Config(dd);
  const rpcCluster = new RpcCluster(dd, logger, {
    pingTimeoutMs: config.get('cluster.pingTimeoutMs', 1500)
  });
  const conversations = new Conversations(dd, logger);
  const workspaceTools = new WorkspaceTools({ dataDir: dd, config });
  const mcp = new McpManager(config, logger, {
    onEvent: e => send('mcp-event', e),
    workspaceRoot: () => workspaceTools.root()
  });
  const library = new ModelLibrary(dd, logger, {
    onDownload: p => send('library-download-progress', p)
  });
  const registry = new EngineRegistry(dd, logger, { fetchImpl: opts.fetchImpl });
  const installer = new EngineInstaller(registry, logger, {
    fetchImpl: opts.fetchImpl,
    onProgress: p => send('engine-install-progress', p)
  });

  let lastMonitorSample = null;
  const controller = new ServerController(registry, logger, {
    dataDir: dd,
    fetchImpl: opts.fetchImpl,
    readyTimeoutMs: opts.readyTimeoutMs,
    oomGuardrails: config.get('guardrails', {}),
    library,
    onEvent: e => {
      send('server-event', e);
      // Live log stream uses its own channel (Servers view subscribes to it).
      if (e.event === 'server-log') send('server-log', e);
      if (e.event === 'server-ready' || e.event === 'server-oom' || e.event === 'server-oom-retry') {
        send('server-state', controller.list());
      }
      if (e.event === 'server-exit') {
        const t = setTimeout(() => send('server-state', controller.list()), 100);
        if (t.unref) t.unref();
      }
    }
  });

  const monitor = new Monitor(logger, {
    intervalMs: config.get('monitor.intervalMs', 2000),
    getManagedPids: () => controller.list().filter(p => p.pid).map(p => p.pid),
    serverStartTimes: () => Object.fromEntries(controller.list().filter(p => p.startedAt).map(p => [p.id, p.startedAt])),
    getGuardrails: () => config.get('guardrails', {}),
    onSample: s => { lastMonitorSample = s; send('monitor-sample', s); }
  });

  const benchStore = new JsonStore(path.join(dd, 'benchmarks.json'), { results: [] });
  benchStore.load();

  let lastBenchPidValue = null;
  const lastBenchPid = () => lastBenchPidValue;
  bus.on('bench:pid', p => { lastBenchPidValue = p; });

  const lab = typeof opts.labFactory === 'function'
    ? opts.labFactory({
      controller,
      registry,
      logger,
      dd,
      appVersion,
      onEvent: e => send('lab-progress', e)
    })
    : new CompatibilityLab(controller, registry, logger, {
      dataDir: dd,
      appVersion,
      onEvent: e => send('lab-progress', e)
    });

  const diagnostics = new Diagnostics({ appVersion, logger, registry, installer, library, controller, lab, monitor });
  const bench = new BenchRunner(controller, registry, logger, {
    store: benchStore,
    onProgress: p => send('bench-progress', p),
    memorySampler: async () => {
      const gpu = lastMonitorSample && lastMonitorSample.gpu;
      const out = {
        memoryBytes: null,
        vramBytes: gpu && gpu.available ? gpu.memoryUsedBytes : null,
        gpuTempC: gpu ? (gpu.temperatureC ?? gpu.tempC ?? gpu.gpuTempC ?? null) : null
      };
      const pid = lastBenchPid();
      if (!pid) return out;
      if (isWindows()) {
        const w = monitor.win && await monitor.win.sample();
        if (w) out.memoryBytes = w.pidWorkingSet(pid);
        return out;
      }
      try {
        const txt = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        const m = txt.match(/VmRSS:\s+(\d+)\s+kB/);
        if (m) out.memoryBytes = parseInt(m[1], 10) * 1024;
      } catch (_) { /* keep GPU-only sample */ }
      return out;
    }
  });

  const gateway = new OpenAIGateway({
    controller,
    registry,
    library,
    config,
    logger,
    fetchImpl: opts.fetchImpl,
    onEvent: e => send('gateway-event', e)
  });

  const service = opts.service || new DaemonService({
    appRoot: opts.appRoot,
    dataDir: dd,
    host: config.get('daemon.host', '127.0.0.1'),
    port: config.get('daemon.port', 8788),
    run: opts.systemdRun
  });

  let started = false;
  let startPromise = null;
  let stopped = false;
  let recovery = { adopted: [], external: [], cleared: [] };

  async function start(startOpts = {}) {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      if (started) return recovery;
      started = true;
      try { recovery = await controller.recoverAtStartup(); } catch (e) { logger.warn('backend', `recovery failed: ${e.message}`); }
      // Restore saved attach endpoints (LM Studio) and watch them for reachability.
      try {
        const restored = await controller.restoreAttached();
        if (restored.length) send('server-state', controller.list());
      } catch (e) { logger.warn('backend', `attach restore failed: ${e.message}`); }
      controller.startHealthChecks();
      send('recovery-report', recovery);
      if (startOpts.monitor !== false) monitor.start();
      if (startOpts.refreshLibrary !== false) {
        library.refresh().then(r => {
          logger.info('backend', `library refreshed: ${r.total} models (${r.invalid} invalid)`);
          send('library-updated', r);
        }).catch(e => logger.warn('backend', `library refresh failed: ${e.message}`));
      }
      gateway.applyConfig().catch(e => logger.warn('backend', `gateway start failed: ${e.message}`));
      mcp.ensureReady().catch(e => logger.warn('backend', `mcp startup connection failed: ${e.message}`));
      return recovery;
    })();
    return startPromise;
  }

  async function stop(reason = 'shutdown') {
    if (stopped) return;
    stopped = true;
    try {
      logger.info('backend', `shutdown (${reason}): stopping managed servers`);
      if (gateway) await gateway.stop();
      monitor.stop();
      controller.stopHealthChecks();
      await controller.stopAll(reason);
      try { await mcp.closeAll(); } catch (_) { /* non-fatal */ }
    } finally {
      try { logger.close(); } catch (_) { /* ignore */ }
    }
  }

  const core = {
    dd,
    dataDir: dd,
    logger,
    bus,
    config,
    conversations,
    workspaceTools,
    workspace: workspaceTools,
    mcp,
    library,
    registry,
    installer,
    controller,
    rpcCluster,
    monitor,
    benchStore,
    bench,
    lab,
    diagnostics,
    gateway,
    service,
    appVersion,
    daemonInfo: null,
    start,
    stop,
    get lastMonitorSample() { return lastMonitorSample; },
    setSample(s) { lastMonitorSample = s; }
  };
  return core;
}

module.exports = { createBackend, dataDirFromEnv, PKG_VERSION };
