'use strict';
/**
 * HTTP RPC for the Ubuntu live preview. Same operations as Electron IPC.
 * This module never imports Electron. It is not used by the unit tests.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { defaultAppDataDir } = require('../core/util');
const { Logger } = require('../core/log');
const { Config } = require('../core/config');
const { Conversations } = require('../core/conversations');
const { ModelLibrary } = require('../models/library');
const { EngineRegistry } = require('../engines/registry');
const { EngineInstaller } = require('../engines/installer');
const { ServerController } = require('../server/controller');
const { OpenAIGateway } = require('../server/openai-gateway');
const { Monitor } = require('../monitor/monitor');
const { BenchRunner } = require('../benchmark/bench');
const { CompatibilityLab } = require('../compatlab/lab');
const { assessCompatibility } = require('../compatlab/assessor');
const { recommendAll, GOALS, saveOptimalProfile } = require('../profiles');
const { Diagnostics } = require('../diagnostics');
const { JsonStore } = require('../core/store');
const { PARAM_SCHEMA } = require('../engines/adapters');
const { McpManager } = require('../mcp');

let core = null;
const events = [];

function push(channel, payload) {
  events.push({ channel, payload });
  if (events.length > 300) events.shift();
}

function dataDir() {
  return process.env.BLACK_MIRROR_DATA_DIR || defaultAppDataDir();
}

function getCore() {
  if (core) return core;
  const dd = dataDir();
  fs.mkdirSync(dd, { recursive: true });
  const logger = new Logger(path.join(dd, 'logs'), process.env.BLACK_MIRROR_LOG_LEVEL || 'info');
  logger.info('web', `Black Mirror web runtime; data dir ${dd}`);
  const config = new Config(dd);
  const conversations = new Conversations(dd, logger);
  const mcp = new McpManager(config, logger, { onEvent: e => push('mcp-event', e) });
  const library = new ModelLibrary(dd, logger, {
    onDownload: p => push('library-download-progress', p)
  });
  const registry = new EngineRegistry(dd, logger);
  const installer = new EngineInstaller(registry, logger, {
    onProgress: p => push('engine-install-progress', p)
  });
  const controller = new ServerController(registry, logger, {
    dataDir: dd,
    oomGuardrails: config.get('guardrails', {}),
    library,
    onEvent: e => {
      push('server-event', e);
      if (e.event === 'server-log') push('server-log', e);
      if (e.event === 'server-ready' || e.event === 'server-exit' || e.event === 'server-oom' || e.event === 'server-oom-retry') push('server-state', controller.list());
    }
  });
  let lastMonitorSample = null;
  const monitor = new Monitor(logger, {
    intervalMs: config.get('monitor.intervalMs', 2000),
    getManagedPids: () => controller.list().filter(p => p.pid).map(p => p.pid),
    serverStartTimes: () => Object.fromEntries(controller.list().filter(p => p.startedAt).map(p => [p.id, p.startedAt])),
    getGuardrails: () => config.get('guardrails', {}),
    onSample: s => { lastMonitorSample = s; push('monitor-sample', s); }
  });
  const benchStore = new JsonStore(path.join(dd, 'benchmarks.json'), { results: [] });
  benchStore.load();
  const lab = new CompatibilityLab(controller, registry, logger, {
    dataDir: dd,
    appVersion: '1.2.2',
    onEvent: e => push('lab-progress', e)
  });
  const diagnostics = new Diagnostics({ appVersion: '1.2.2', logger, registry, installer, library, controller, lab, monitor });
  const bench = new BenchRunner(controller, registry, logger, {
    store: benchStore,
    onProgress: p => push('bench-progress', p),
    memorySampler: async () => {
      const gpu = lastMonitorSample && lastMonitorSample.gpu;
      return {
        memoryBytes: null,
        vramBytes: gpu && gpu.available ? gpu.memoryUsedBytes : null,
        gpuTempC: gpu ? (gpu.temperatureC ?? gpu.tempC ?? gpu.gpuTempC ?? null) : null
      };
    }
  });
  let recovery = { adopted: [], external: [], cleared: [] };
  try { recovery = controller.recoverAtStartup(); } catch (e) { logger.warn('web', e.message); }
  push('recovery-report', recovery);
  monitor.start();
  mcp.ensureReady().catch(e => logger.warn('mcp', e.message));
  library.refresh().then(r => push('library-updated', r)).catch(e => logger.warn('web', e.message));
  const gateway = new OpenAIGateway({
    controller, registry, library, config, logger,
    onEvent: e => push('gateway-event', e)
  });
  core = { dd, logger, config, conversations, mcp, library, registry, installer, controller, monitor, lab, diagnostics, bench, benchStore, gateway, get lastMonitorSample() { return lastMonitorSample; }, setSample(s) { lastMonitorSample = s; } };
  gateway.applyConfig().catch(e => logger.warn('web', `gateway start failed: ${e.message}`));
  return core;
}

async function dispatch(c, method, args) {
  switch (method) {
    case 'events:poll': {
      const drained = events.splice(0, events.length);
      return {
        events: drained,
        platform: process.platform,
        versions: { app: '1.2.2', electron: null, node: process.versions.node }
      };
    }
    case 'config:get': return c.config.data;
    case 'config:set': return c.config.set(args[0], args[1]);
    case 'config:setParams': return c.config.setParams(args[0]);
    case 'library:refresh': return c.library.refresh();
    case 'library:list': return c.library.list(args[0] || {});
    case 'library:get': return c.library.get(args[0]);
    case 'library:addScanDir': return c.library.addScanDir(args[0]);
    case 'library:removeScanDir': return c.library.removeScanDir(args[0]);
    case 'library:listScanDirs': return c.library.listScanDirs();
    case 'library:importFile': return c.library.importFile(args[0]);
    case 'library:toggleFavorite': return c.library.toggleFavorite(args[0]);
    case 'library:setCategories': return c.library.setCategories(args[0], args[1]);
    case 'library:categories': return c.library.listCategories();
    case 'library:mmprojFor': return c.library.mmprojForModel(args[0]);
    case 'library:getProfile': return c.library.getProfile(args[0]);
    case 'library:saveProfile': return c.library.saveProfile(args[0], args[1]);
    case 'library:deleteProfile': return c.library.deleteProfile(args[0]);
    case 'library:assess': {
      const model = c.library.get(args[0]);
      if (!model || model.invalid) throw new Error('Model not indexed or invalid');
      const opts = args[3] || {};
      const kvCacheType = opts.kvCacheType || c.config.get('params.kvCacheType', 'f16');
      const est = c.library.estimate(args[0], { contextLength: args[1], kvCacheType });
      const { assess } = require('../models/estimate');
      const sample = c.lastMonitorSample;
      const verdict = assess(model, est, {
        freeBytes: os.freemem(),
        totalBytes: os.totalmem(),
        commitFreeBytes: sample ? sample.memory.committedFreeBytes : null
      }, args[1], args[2], { kvCacheType });
      return { estimate: est, verdict };
    }
    case 'library:hfSearch': return c.library.searchHuggingFace(args[0] || {});
    case 'library:hfRepoFiles': return c.library.listHuggingFaceFiles(args[0], args[1] || {});
    case 'library:hfEstimate': return c.library.estimateHFFile(args[0], args[1] || {});
    case 'library:hfDownloadStart': return c.library.startHuggingFaceDownload(args[0] || {});
    case 'library:hfDownloadPause': return c.library.pauseDownload(args[0]);
    case 'library:hfDownloadCancel': return c.library.cancelDownload(args[0]);
    case 'library:hfDownloadResume': return c.library.resumeDownload(args[0]);
    case 'library:hfDownloads': return c.library.listDownloads();
    case 'library:linkMmproj': return c.library.linkMmproj(args[0], args[1]);
    case 'engines:status': return c.registry.status();
    case 'engines:hardware': return c.registry.hardwareInfo();
    case 'engines:capabilities': {
      const st = (await c.registry.status()).find(s => s.id === args[0]);
      return st ? (st.probedCapabilities || { probed: false, note: st.error || 'not probeable' }) : null;
    }
    case 'engines:install': return c.installer.install(args[0]);
    case 'engines:uninstall': return c.installer.uninstall(args[0], args[1]);
    case 'engines:setActive': return c.registry.setActiveVersion(args[0], args[1]);
    case 'engines:setCustomPath': return c.registry.setCustomPath(args[0], args[1]);
    case 'engines:updateSettings': return c.registry.updateSettings(args[0], args[1]);
    case 'engines:paramSchema': return PARAM_SCHEMA;
    case 'engines:checkUpdate': {
      const d = c.registry.descriptor(args[0]);
      const st = (await c.registry.status()).find(x => x.id === args[0]);
      if (!st || !st.installed) return { updateAvailable: false, reason: 'not installed' };
      try {
        const resolved = await c.installer.resolveTag(c.installer._platformDescriptor(d), null);
        return { updateAvailable: resolved.tag !== st.activeTag, latestTag: resolved.tag, installedTag: st.activeTag, via: resolved.via };
      } catch (e) {
        return { updateAvailable: false, reason: `release discovery failed: ${e.message}` };
      }
    }
    case 'servers:list': return c.controller.list();
    case 'servers:external': return c.controller.listExternal();
    case 'servers:start': return c.controller.start({ autoRetryOnOOM: c.config.get('guardrails.autoRetryOOM', true), ...(args[0] || {}) });
    case 'servers:stop': return c.controller.stop(args[0]);
    case 'servers:restart': return c.controller.restart(args[0]);
    case 'servers:retryLowerNgl': return c.controller.retryWithLowerNgl(args[0], args[1] || {});
    case 'servers:logs': {
      const p = c.controller._resolve(args[0]);
      return p ? p.logs.slice(-400) : [];
    }
    case 'servers:addRemote': return c.controller.addRemote(args[0]);
    case 'servers:removeRemote': return c.controller.removeRemote(args[0]);
    case 'servers:testRemote': return c.controller.testRemote(args[0]);
    case 'servers:engineModels': {
      const engineId = args[0];
      const d = c.registry.descriptor(engineId);
      const st = (await c.registry.status()).find(s => s.id === engineId);
      if (!st || st.status !== 'available') throw new Error(`Engine ${engineId} is not available: ${st ? st.error : 'unknown'}`);
      const a = c.registry.adapter(engineId);
      const port = (st.settings && st.settings.port) || d.defaultPort;
      const bind = (st.settings && st.settings.bind) || d.defaultBind || '127.0.0.1';
      return a.listModels(`http://${bind === '0.0.0.0' ? '127.0.0.1' : bind}:${port}`, fetch);
    }
    case 'gateway:status': return c.gateway.status();
    case 'gateway:start': return c.gateway.start();
    case 'gateway:stop': return c.gateway.stop();
    case 'gateway:restart': return c.gateway.restart();
    case 'gateway:applyConfig': return c.gateway.applyConfig();
    case 'gateway:generateKey': return c.gateway.generateApiKey();
    case 'gateway:rotateKey': return c.gateway.rotateApiKey();
    case 'gateway:clearKey': return c.gateway.clearApiKey();
    case 'monitor:sample': return c.lastMonitorSample || c.monitor.sample();
    case 'gpu:inventory': return c.monitor.gpuInventory();
    case 'gpu:autoBalance': return c.monitor.autoBalanceGpus(args[0] || {});
    case 'lab:assess': {
      const opts = args[0] || {};
      const model = c.library.get(opts.modelPath);
      const st = (await c.registry.status()).find(x => x.id === opts.engineId) || null;
      const hardware = c.registry.hardwareInfo();
      const memory = {
        totalBytes: os.totalmem(),
        freeBytes: os.freemem(),
        commitFreeBytes: c.lastMonitorSample ? c.lastMonitorSample.memory.committedFreeBytes : null
      };
      const cfg = { modelPath: opts.modelPath, engineId: opts.engineId, accel: opts.accel || (st && st.acceleration), profileKey: opts.profileKey, params: opts.params, modelMtimeMs: model ? model.mtimeMs : null, engineTag: st ? st.activeTag : null };
      const saved = c.lab.latestResultFor(cfg);
      const verdict = assessCompatibility({ model, engine: st, hardware, memory, savedResult: saved, requested: { accel: cfg.accel, params: opts.params } });
      return { ...verdict, savedResult: saved, key: cfg, goals: GOALS };
    }
    case 'lab:runTest': return c.lab.runTest(args[0]);
    case 'lab:results': return c.lab.results();
    case 'lab:invalidate': return c.lab.invalidate(args[0]);
    case 'profiles:list': {
      const opts = args[0] || {};
      const model = c.library.get(opts.modelPath);
      const st = (await c.registry.status()).find(x => x.id === opts.engineId);
      const hardware = c.registry.hardwareInfo();
      return recommendAll({ model, hardware, capabilities: st ? { helpFlags: st.probedHelpFlags || null } : null, engine: st, logicalCores: os.cpus().length });
    }
    case 'profiles:goals': return GOALS;
    case 'profiles:saveOptimalProfile': {
      const o = args[0] || {};
      if (!o.modelPath) throw new Error('modelPath is required');
      const model = c.library.get(o.modelPath);
      if (!model) throw new Error('Model not found in library');
      if (o.runId) {
        const run = c.bench.results().find(r => r.id === o.runId);
        if (!run) throw new Error('Benchmark run not found');
        return saveOptimalProfile(c.library, o.modelPath, { model, run });
      }
      const st = o.engineId ? ((await c.registry.status()).find(x => x.id === o.engineId) || null) : null;
      let assessment = o.assessment || null;
      let latest = null;
      if (!assessment && c.lab && typeof c.lab.latestResultForModel === 'function') {
        latest = c.lab.latestResultForModel(o.modelPath);
        if (latest) {
          const stale = latest.modelMtimeMs != null && model && Number(latest.modelMtimeMs) !== Number(model.mtimeMs);
          assessment = {
            status: latest.outcome === 'pass'
              ? (stale ? 'likely-compatible' : 'verified-compatible')
              : 'previously-failed',
            key: { engineId: latest.engineId, engineTag: latest.engineTag, accel: latest.accel, profileKey: latest.profileKey },
            savedResult: latest,
            reasons: []
          };
        }
      }
      const requested = {
        engineId: o.engineId || (st && st.id) || (assessment && assessment.key && assessment.key.engineId) || null,
        engineTag: o.engineTag || (st && st.activeTag) || (assessment && assessment.key && assessment.key.engineTag) || null,
        accel: o.accel || (st && st.acceleration) || (assessment && assessment.key && assessment.key.accel) || null,
        params: o.params || (latest && latest.profileParams) || {}
      };
      return saveOptimalProfile(c.library, o.modelPath, {
        model,
        assessment,
        requested,
        engine: st || { id: requested.engineId, activeTag: requested.engineTag, acceleration: requested.accel }
      });
    }
    case 'diag:snapshot': return c.diagnostics.collect();
    case 'diag:export': return c.diagnostics.exportReport(c.dd);
    case 'shell:dataDir': return c.dd;
    case 'chat:list': return c.conversations.list();
    case 'chat:get': return c.conversations.get(args[0]);
    case 'chat:create': return c.conversations.create(args[0] || {});
    case 'chat:append': return c.conversations.appendMessage(args[0], args[1], args[2] || {});
    case 'chat:updateMessage': return c.conversations.updateMessage(args[0], args[1], args[2]);
    case 'chat:editMessage': return c.conversations.editMessage(args[0], args[1], args[2], args[3] || {});
    case 'chat:selectVariant': return c.conversations.selectVariant(args[0], args[1], args[2]);
    case 'chat:truncateFrom': return c.conversations.truncateFrom(args[0], args[1], args[2]);
    case 'chat:setMeta': return c.conversations.setMeta(args[0], args[1]);
    case 'chat:remove': return c.conversations.remove(args[0]);
    case 'chat:search': return c.conversations.search(args[0]);
    case 'mcp:list': return c.mcp.list();
    case 'mcp:refresh': return c.mcp.refresh();
    case 'mcp:tools': return c.mcp.openAITools();
    case 'mcp:callTool': return c.mcp.callTool(args[0], args[1]);
    case 'mcp:setServers': return c.mcp.setServers(args[0]);
    case 'mcp:setApproval': return c.mcp.setApproval(args[0], args[1]);
    case 'bench:results': return c.bench.results();
    case 'bench:run': return c.bench.run(args[0], (n) => `the quick brown fox jumps over the lazy dog `.repeat(Math.ceil(n / 9)).slice(0, n * 5));
    case 'bench:runSweep': return c.bench.runSweep(args[0], (n) => `the quick brown fox jumps over the lazy dog `.repeat(Math.ceil(n / 9)).slice(0, n * 5));
    case 'bench:csv': return c.bench.csv(args[0]);
    case 'bench:remove': return c.bench.remove(args[0]);
    case 'bench:trackPid': return true;
    default: throw new Error(`Unknown method ${method}`);
  }
}

async function handleRpc(body) {
  const method = body && body.method;
  const args = (body && body.args) || [];
  try {
    const c = getCore();
    const data = await dispatch(c, method, args);
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message, code: e.code || null };
  }
}

module.exports = { handleRpc, getCore };
