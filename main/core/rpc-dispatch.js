'use strict';
/**
 * One dispatcher for every backend operation. Shared by Electron IPC,
 * the headless daemon HTTP RPC and the browser live preview.
 */
const os = require('os');
const { assessCompatibility } = require('../compatlab/assessor');
const { recommendAll, GOALS, saveOptimalProfile } = require('../profiles');
const { PARAM_SCHEMA } = require('../engines/adapters');
const { parseRpcWorkerList } = require('../cluster/rpc');
const voiceAudio = require('../voice/audio');
const BMAgentTools = require('../../renderer/js/agenttools');

const PROMPT_GENERATOR = (n) => `the quick brown fox jumps over the lazy dog `.repeat(Math.ceil(n / 9)).slice(0, n * 5);

function voiceConfig(c) {
  if (c.config && typeof c.config.voice === 'function') return c.config.voice();
  return voiceAudio.normalizeVoiceConfig((c.config && typeof c.config.get === 'function' && c.config.get('voice', {})) || {});
}

function voiceCallOptions(c, opts = {}) {
  const cfg = voiceConfig(c);
  const o = opts && typeof opts === 'object' ? opts : {};
  const pick = (...values) => values.find(v => v !== undefined && v !== null);
  const ttsVoice = pick(o.voice, o.ttsVoice, cfg.ttsVoice);
  const ttsSpeed = pick(o.speed, o.ttsSpeed, cfg.ttsSpeed);
  const sttLanguage = pick(o.language, o.sttLanguage, cfg.sttLanguage);
  return {
    ...cfg,
    ...o,
    ttsUrl: pick(o.ttsUrl, cfg.ttsUrl),
    ttsModel: pick(o.ttsModel, cfg.ttsModel),
    sttModel: pick(o.sttModel, cfg.sttModel),
    model: pick(o.model),
    ttsVoice,
    voice: ttsVoice,
    ttsSpeed,
    speed: ttsSpeed,
    sttUrl: pick(o.sttUrl, cfg.sttUrl),
    sttLanguage,
    language: sttLanguage,
    fetchImpl: c.voiceFetchImpl || undefined
  };
}

async function dispatch(c, method, args = []) {
  switch (method) {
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
      const kvCacheType = opts.kvCacheType || (c.config && c.config.get('params.kvCacheType', 'f16')) || 'f16';
      const clusterEnabled = !c.config || typeof c.config.get !== 'function' || c.config.get('cluster.enabled', true) !== false;
      const rpcVramBytes = opts.rpcVramBytes !== undefined
        ? Math.max(0, Number(opts.rpcVramBytes) || 0)
        : (clusterEnabled && c.rpcCluster ? c.rpcCluster.totalEnabledVramBytes() : 0);
      const kvUnified = !!opts.kvUnified;
      const est = c.library.estimate(args[0], { contextLength: args[1], kvCacheType, parallelSlots: args[2], kvUnified, rpcVramBytes });
      const { assess } = require('../models/estimate');
      const sample = c.lastMonitorSample;
      const verdict = assess(model, est, {
        freeBytes: os.freemem(),
        totalBytes: os.totalmem(),
        commitFreeBytes: sample ? sample.memory.committedFreeBytes : null
      }, args[1], args[2], { kvCacheType, rpcVramBytes, kvUnified });
      return { estimate: est, verdict, rpcVramBytes };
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
    case 'engines:install': return c.installer.install(args[0], args[1] || {});
    case 'engines:uninstall': return c.installer.uninstall(args[0], args[1]);
    case 'engines:setActive': return c.registry.setActiveVersion(args[0], args[1]);
    case 'engines:rollback': return c.registry.rollback(args[0], args[1]);
    case 'engines:registerCustomBinary': return c.registry.registerCustomBinary(args[0], args[1] || {});
    case 'engines:clearCustomBinary': return c.registry.clearCustomBinary(args[0]);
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
    case 'servers:start': {
      if (c.bus) c.bus.emit('bench:pid', null);
      const startOpts = {
        autoRetryOnOOM: c.config ? c.config.get('guardrails.autoRetryOOM', true) : true,
        ...(args[0] || {})
      };
      if (startOpts.params && typeof startOpts.params === 'object') {
        const params = { ...startOpts.params };
        const clusterEnabled = !c.config || typeof c.config.get !== 'function' || c.config.get('cluster.enabled', true) !== false;
        const hasSelection = params.rpcWorkers !== undefined || params.rpcEndpoints !== undefined || params.rpcWorkerIds !== undefined;
        if (hasSelection) {
          const selection = params.rpcWorkers !== undefined
            ? params.rpcWorkers
            : (params.rpcEndpoints !== undefined ? params.rpcEndpoints : params.rpcWorkerIds);
          const endpoints = clusterEnabled
            ? (c.rpcCluster ? c.rpcCluster.resolveEndpoints(selection) : parseRpcWorkerList(selection))
            : [];
          if (endpoints.length) params.rpcWorkers = endpoints;
          else delete params.rpcWorkers;
        }
        // Only the resolved endpoint list may reach llama-server; raw ids or
        // strings could otherwise re-select a disabled worker in the adapter.
        delete params.rpcWorkerIds;
        delete params.rpcEndpoints;
        startOpts.params = params;
      }
      const p = await c.controller.start(startOpts);
      if (c.bus) c.bus.emit('bench:pid', p.pid);
      return p;
    }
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
      const override = args[1] || {};
      const d = c.registry.descriptor(engineId);
      const st = (await c.registry.status()).find(s => s.id === engineId);
      if (!st || st.status !== 'available') throw new Error(`Engine ${engineId} is not available: ${st ? st.error : 'unknown'}`);
      const a = c.registry.adapter(engineId);
      if (!a.listModels) throw new Error(`Engine ${engineId} does not expose a model registry`);
      const port = override.port || (st.settings && st.settings.port) || d.defaultPort;
      const bind = override.bind || (st.settings && st.settings.bind) || d.defaultBind || '127.0.0.1';
      const attached = c.controller.list().find(p => p.mode === 'attached' && p.engineId === engineId && Number(p.port) === Number(port));
      const apiKey = override.apiKey || (attached && attached.params && attached.params.apiKey) || undefined;
      return a.listModels(`http://${bind === '0.0.0.0' ? '127.0.0.1' : bind}:${port}`, fetch, { apiKey });
    }
    case 'server:listSlots': return c.controller.listSlots(args[0]);
    case 'server:saveSlot': return c.controller.saveSlot(args[0], args[1], args[2]);
    case 'server:restoreSlot': return c.controller.restoreSlot(args[0], args[1], args[2]);

    case 'cluster:listNodes': {
      if (!c.rpcCluster) return { nodes: [], totalVramBytes: 0, enabledEndpoints: '' };
      return {
        nodes: c.rpcCluster.list(),
        totalVramBytes: c.rpcCluster.totalEnabledVramBytes(),
        enabledEndpoints: c.rpcCluster.enabledEndpoints()
      };
    }
    case 'cluster:addNode': {
      if (!c.rpcCluster) throw new Error('RPC cluster registry is not initialized');
      return c.rpcCluster.addNode(args[0] || {});
    }
    case 'cluster:updateNode': {
      if (!c.rpcCluster) throw new Error('RPC cluster registry is not initialized');
      return c.rpcCluster.updateNode(args[0], args[1] || {});
    }
    case 'cluster:removeNode': {
      if (!c.rpcCluster) return false;
      return c.rpcCluster.removeNode(args[0]);
    }
    case 'cluster:setEnabled': {
      if (!c.rpcCluster) throw new Error('RPC cluster registry is not initialized');
      return c.rpcCluster.setEnabled(args[0], args[1]);
    }
    case 'cluster:testNode': {
      if (!c.rpcCluster) throw new Error('RPC cluster registry is not initialized');
      return c.rpcCluster.testNode(args[0], args[1] || {});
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

    case 'daemon:status': {
      let serviceStatus;
      try { serviceStatus = c.service ? c.service.status() : { supported: false }; }
      catch (e) { serviceStatus = { supported: false, error: e.message }; }
      return {
        ok: true,
        ...serviceStatus,
        mode: c.daemonInfo ? 'daemon' : 'embedded',
        attached: !!c.daemonInfo,
        daemon: c.daemonInfo || null,
        dataDir: c.dd
      };
    }
    case 'daemon:service': {
      if (!c.service) throw new Error('Background service control is not available');
      const action = args[0];
      const opts = { ...(args[1] || {}) };
      if (opts.host === undefined) opts.host = c.config.get('daemon.host', '127.0.0.1');
      if (opts.port === undefined) opts.port = c.config.get('daemon.port', 8788);
      return c.service.action(action, opts);
    }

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

    // ---- local voice (TTS/STT; endpoints are local OpenAI-compatible servers) ----
    case 'voice:status': return voiceConfig(c);
    case 'voice:speak': {
      const opts = voiceCallOptions(c, args[1] || {});
      const result = await voiceAudio.synthesizeSpeech(args[0], opts);
      return {
        audioBase64: result.audio.toString('base64'),
        mime: result.mime,
        format: result.format,
        bytes: result.bytes
      };
    }
    case 'voice:transcribe': {
      const opts = voiceCallOptions(c, args[1] || {});
      return voiceAudio.transcribeAudio(args[0], opts);
    }
    case 'voice:voices': {
      const opts = voiceCallOptions(c, args[0] || {});
      return voiceAudio.discoverVoices(opts.ttsUrl, opts);
    }
    case 'voice:testTts': {
      const opts = voiceCallOptions(c, args[0] || {});
      return voiceAudio.testTts(opts);
    }
    case 'voice:testStt': {
      const opts = voiceCallOptions(c, args[0] || {});
      return voiceAudio.testStt(opts);
    }

    case 'mcp:list': return c.mcp.list();
    case 'mcp:refresh': return c.mcp.refresh();
    case 'mcp:tools': return c.mcp.openAITools();
    case 'mcp:callTool': {
      const wt = c.workspaceTools || null;
      if (wt && wt.owns(args[0])) return wt.execute(args[0], args[1]);
      return c.mcp.callTool(args[0], args[1]);
    }
    case 'mcp:status': {
      const st = c.mcp && typeof c.mcp.statusSync === 'function' ? c.mcp.statusSync() : { servers: [], tools: [], openAITools: [], error: null };
      const servers = Array.isArray(st.servers) ? st.servers : [];
      const connected = servers.some(s => s.status === 'connected');
      const blockedTools = servers.flatMap(s => Array.isArray(s.blockedTools) ? s.blockedTools : []);
      const writesBlocked = servers.some(s => s.writesBlocked);
      const url = c.config && typeof c.config.get === 'function' ? c.config.get('mcp.bridgeUrl', 'http://127.0.0.1:8790/mcp') : 'http://127.0.0.1:8790/mcp';
      return {
        connected,
        connecting: false,
        url,
        toolCount: Array.isArray(st.tools) ? st.tools.length : 0,
        serverName: servers.length ? servers.map(s => s.id || s.label).join(', ') : null,
        tokenConfigured: false,
        refreshTokenConfigured: false,
        lastError: st.error || (servers.find(s => s.error) || {}).error || null,
        writesBlocked,
        blockedTools,
        policy: null
      };
    }
    case 'mcp:listTools': {
      const st = await c.mcp.list();
      const wt = c.workspaceTools || null;
      const local = wt ? wt.tools() : [];
      const workspaceRoot = wt ? wt.root() : null;
      const mcpTools = (st && Array.isArray(st.openAITools)) ? st.openAITools : [];
      const servers = (st && Array.isArray(st.servers)) ? st.servers : [];
      const blocked = servers.flatMap(s => Array.isArray(s.blockedTools) ? s.blockedTools : []);
      const merge = BMAgentTools.mergeSessionTools({
        localTools: local,
        mcpTools,
        policy: null,
        workspaceRoot,
        requireWritable: false,
        cause: st && st.error ? `MCP tool discovery failed: ${st.error}` : null
      });
      const status = await dispatch(c, 'mcp:status', []);
      return {
        tools: (st && Array.isArray(st.tools)) ? st.tools : [],
        openAITools: merge.tools,
        localTools: local,
        localNames: merge.localNames,
        mcpNames: merge.mcpNames,
        blockedTools: blocked,
        policy: null,
        toolKinds: merge.toolKinds,
        kinds: merge.kinds,
        writableCount: merge.writableCount,
        writesBlocked: servers.some(s => s.writesBlocked) || blocked.length > 0,
        workspaceRoot,
        status,
        mcpError: st && st.error ? String(st.error) : null
      };
    }
    case 'workspace:status': {
      if (!c.workspaceTools) throw new Error('Local workspace tools are not initialized');
      return c.workspaceTools.status();
    }
    case 'workspace:tools': {
      if (!c.workspaceTools) throw new Error('Local workspace tools are not initialized');
      return c.workspaceTools.tools();
    }
    case 'workspace:callTool': {
      if (!c.workspaceTools) throw new Error('Local workspace tools are not initialized');
      if (!c.workspaceTools.owns(args[0])) throw new Error(`Unknown local workspace tool: ${args[0]}`);
      return c.workspaceTools.execute(args[0], args[1]);
    }
    case 'mcp:setServers': return c.mcp.setServers(args[0]);
    case 'mcp:setApproval': return c.mcp.setApproval(args[0], args[1]);

    case 'bench:results': return c.bench.results();
    case 'bench:run': {
      if (c.bus) c.bus.emit('bench:pid', null);
      return c.bench.run(args[0], PROMPT_GENERATOR);
    }
    case 'bench:runSweep': {
      if (c.bus) c.bus.emit('bench:pid', null);
      return c.bench.runSweep(args[0], PROMPT_GENERATOR);
    }
    case 'bench:csv': return c.bench.csv(args[0]);
    case 'bench:remove': return c.bench.remove(args[0]);
    case 'bench:trackPid': {
      if (c.bus) c.bus.emit('bench:pid', args[0]);
      return true;
    }

    default: throw new Error(`Unknown method ${method}`);
  }
}

module.exports = { dispatch, PROMPT_GENERATOR };
