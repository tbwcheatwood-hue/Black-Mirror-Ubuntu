'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  RpcCluster,
  RpcClusterError,
  parseEndpoint,
  formatEndpoint,
  formatRpcEndpoints,
  parseRpcWorkerList,
  totalVramBytes
} = require('../main/cluster/rpc');
const { LlamaCppAdapter } = require('../main/engines/adapters');
const { estimateMemory, maxContextForMemory, assess } = require('../main/models/estimate');
const { Config } = require('../main/core/config');
const { dispatch } = require('../main/core/rpc-dispatch');
const { validateIpcArgs } = require('../main/core/security');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-rpc-${name}-`));
}

function makeCluster(dir, opts = {}) {
  return new RpcCluster(dir, console, opts);
}

const MODEL = {
  sizeBytes: 20 * GiB,
  nLayers: 32,
  nEmbd: 4096,
  nHead: 32,
  nHeadKv: 8,
  keyLength: 128,
  valueLength: 128,
  ctxTrain: 8192,
  quant: 'Q4_K_M'
};

describe('RPC worker registry', () => {
  test('adds, persists and reloads nodes with normalization', () => {
    const dir = tmpdir('persist');
    const cluster = makeCluster(dir);
    const a = cluster.addNode({ label: 'Desktop', host: ' 192.168.1.42 ', port: '50052', reportedVramMb: '24564' });
    assert.equal(a.id, 'rpc-1');
    assert.equal(a.host, '192.168.1.42');
    assert.equal(a.port, 50052);
    assert.equal(a.reportedVramMb, 24564);
    assert.equal(a.enabled, true);
    assert.equal(a.endpoint, '192.168.1.42:50052');

    const b = cluster.addNode({ label: '', host: '100.64.0.7', port: 50053, reportedVramMb: 12288, enabled: false });
    assert.equal(b.id, 'rpc-2');
    assert.equal(b.label, '100.64.0.7:50053');
    assert.equal(b.enabled, false);

    const file = path.join(dir, 'rpc-nodes.json');
    assert.ok(fs.existsSync(file), 'registry persists to rpc-nodes.json');
    const reloaded = makeCluster(dir);
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.get('rpc-1').label, 'Desktop');
    assert.equal(reloaded.get('rpc-2').reportedVramMb, 12288);
    const c = reloaded.addNode({ host: 'laptop.local', port: 50054, reportedVramMb: 8192 });
    assert.equal(c.id, 'rpc-3', 'nextId is persisted across reloads');
    assert.equal(reloaded.totalEnabledVramBytes(), (24564 + 8192) * MiB);
    assert.equal(reloaded.enabledEndpoints(), '192.168.1.42:50052,laptop.local:50054');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('updates, toggles and removes nodes', () => {
    const dir = tmpdir('update');
    const cluster = makeCluster(dir);
    const a = cluster.addNode({ host: '192.168.1.42', port: 50052, reportedVramMb: 8192 });
    const b = cluster.addNode({ host: '192.168.1.43', port: 50052, reportedVramMb: 16384 });

    const updated = cluster.updateNode(a.id, { label: 'Main rig', reportedVramMb: 24576, port: 50060 });
    assert.equal(updated.label, 'Main rig');
    assert.equal(updated.reportedVramMb, 24576);
    assert.equal(updated.port, 50060);
    assert.equal(updated.endpoint, '192.168.1.42:50060');

    cluster.setEnabled(b.id, false);
    assert.equal(cluster.get(b.id).enabled, false);
    assert.equal(cluster.totalEnabledVramBytes(), 24576 * MiB);
    assert.equal(cluster.resolveEndpoints(true).join(','), '192.168.1.42:50060');
    assert.equal(cluster.resolveEndpoints([a.id, b.id]).join(','), '192.168.1.42:50060', 'disabled ids are skipped');
    assert.equal(cluster.resolveEndpoints([a.id, '192.168.1.9:50052']).join(','), '192.168.1.42:50060,192.168.1.9:50052');
    assert.equal(cluster.resolveEndpoints(false).length, 0);

    assert.equal(cluster.removeNode(a.id), true);
    assert.equal(cluster.removeNode(a.id), false);
    assert.equal(cluster.list().length, 1);
    assert.throws(() => cluster.updateNode('missing', { label: 'x' }), /not found/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('rejects malformed hosts, ports, VRAM values and duplicates', () => {
    const dir = tmpdir('validate');
    const cluster = makeCluster(dir);
    const badInputs = [
      { host: 'http://192.168.1.2', port: 50052 },
      { host: 'bad host', port: 50052 },
      { host: 'host/path', port: 50052 },
      { host: 'ok.local', port: 0 },
      { host: 'ok.local', port: 70000 },
      { host: 'ok.local', port: 50052.5 },
      { host: 'ok.local', port: 50052, reportedVramMb: -1 },
      { host: 'ok.local', port: 50052, reportedVramMb: 'not-a-number' },
      { host: 'ok.local', port: 50052, enabled: 'yes' },
      { host: 'ok.local', port: 50052, label: 'x'.repeat(121) }
    ];
    for (const bad of badInputs) {
      assert.throws(() => cluster.addNode(bad), e => e instanceof RpcClusterError, `rejects ${JSON.stringify(bad)}`);
    }
    cluster.addNode({ host: '192.168.1.42', port: 50052 });
    assert.throws(() => cluster.addNode({ host: '192.168.1.42', port: 50052 }), /already exists/i);
    const node = cluster.addNode({ host: '192.168.1.43', port: 50052 });
    assert.throws(() => cluster.updateNode(node.id, { host: '192.168.1.42', port: 50052 }), /already exists/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('formats endpoints including IPv6 and ignores disabled/invalid entries', () => {
    assert.deepEqual(parseEndpoint('192.168.1.42:50052'), { host: '192.168.1.42', port: 50052 });
    assert.deepEqual(parseEndpoint('[fd00::42]:50052'), { host: 'fd00::42', port: 50052 });
    assert.equal(parseEndpoint('http://192.168.1.42:50052'), null);
    assert.equal(parseEndpoint('fd00::42:50052'), null);
    assert.equal(formatEndpoint({ host: 'fd00::42', port: 50052 }), '[fd00::42]:50052');
    assert.equal(formatEndpoint({ host: '192.168.1.42', port: 50052 }), '192.168.1.42:50052');
    assert.equal(parseEndpoint('bad host:50052'), null);
    assert.equal(formatEndpoint({ host: '', port: 0 }), null);

    const list = parseRpcWorkerList([
      '192.168.1.42:50052',
      { host: '192.168.1.43', port: 50052, enabled: true },
      { host: '192.168.1.44', port: 50052, enabled: false },
      'http://bad:1',
      '192.168.1.42:50052'
    ]);
    assert.deepEqual(list, ['192.168.1.42:50052', '192.168.1.43:50052']);
    assert.deepEqual(parseRpcWorkerList('192.168.1.42:50052, [fd00::1]:50053'), ['192.168.1.42:50052', '[fd00::1]:50053']);
    assert.equal(formatRpcEndpoints([{ host: '10.0.0.2', port: 50052 }, { host: '10.0.0.3', port: 50052, enabled: false }]), '10.0.0.2:50052');
    assert.equal(totalVramBytes([{ reportedVramMb: 1024, enabled: true }, { reportedVramMb: 2048, enabled: false }]), 1024 * MiB);
  });

  test('mock TCP reachability updates status and reports latency/errors', async () => {
    const dir = tmpdir('ping');
    const calls = [];
    let nextOk = true;
    const cluster = makeCluster(dir, {
      connect: async (host, port, timeoutMs) => {
        calls.push({ host, port, timeoutMs });
        if (nextOk === 'throw') throw new Error('connect ECONNREFUSED');
        return nextOk;
      }
    });
    const node = cluster.addNode({ label: 'Worker', host: '100.64.0.7', port: 50053, reportedVramMb: 8192 });
    const ok = await cluster.testNode(node.id, { timeoutMs: 250 });
    assert.equal(ok.ok, true);
    assert.equal(ok.endpoint, '100.64.0.7:50053');
    assert.ok(ok.latencyMs >= 0);
    assert.deepEqual(calls[0], { host: '100.64.0.7', port: 50053, timeoutMs: 250 });
    assert.equal(cluster.get(node.id).status, 'reachable');
    assert.equal(cluster.get(node.id).lastCheck.ok, true);
    const reloaded = makeCluster(dir);
    assert.equal(reloaded.get(node.id).status, 'reachable', 'last check persists');

    nextOk = false;
    const down = await cluster.testNode(node.id);
    assert.equal(down.ok, false);
    assert.match(down.error, /TCP connection failed/);
    assert.equal(cluster.get(node.id).status, 'unreachable');

    nextOk = { ok: false, error: 'worker refused this controller' };
    const refused = await cluster.testNode(node.id);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /worker refused this controller/);

    nextOk = 'throw';
    const failed = await cluster.testNode(node.id);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /ECONNREFUSED/);
    assert.equal(cluster.get(node.id).status, 'unreachable');

    nextOk = true;
    const adHoc = await cluster.testNode('100.64.0.8:50054');
    assert.equal(adHoc.ok, true);
    assert.equal(adHoc.endpoint, '100.64.0.8:50054');
    assert.equal(adHoc.node, null);
    await assert.rejects(() => cluster.testNode('not-an-endpoint'), /valid node id/i);
    await assert.rejects(() => cluster.testNode(null), /node id|host:port/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('RPC launch flags and cluster dispatch', () => {
  const descriptor = { id: 'llamacpp-cpu', family: 'llama.cpp', serverBinary: 'llama-server' };

  test('llama-server gets --rpc with enabled endpoints and no flag when empty', () => {
    const adapter = new LlamaCppAdapter(descriptor, {});
    const args = adapter.buildServerArgs('/m/x.gguf', {
      contextLength: 4096,
      rpcWorkers: [
        { host: '192.168.1.42', port: 50052, enabled: true },
        { host: '192.168.1.43', port: 50052, enabled: false },
        '100.64.0.7:50053',
        'http://bad:1'
      ]
    }, { port: 8081, bind: '127.0.0.1' });
    const idx = args.indexOf('--rpc');
    assert.notEqual(idx, -1, '--rpc present');
    assert.equal(args[idx + 1], '192.168.1.42:50052,100.64.0.7:50053');

    const none = adapter.buildServerArgs('/m/x.gguf', { contextLength: 4096, rpcWorkers: [] }, { port: 8081, bind: '127.0.0.1' });
    assert.ok(!none.includes('--rpc'));
    const disabled = adapter.buildServerArgs('/m/x.gguf', { contextLength: 4096, rpcWorkers: [{ host: '10.0.0.2', port: 50052, enabled: false }] }, { port: 8081, bind: '127.0.0.1' });
    assert.ok(!disabled.includes('--rpc'));
  });

  test('dispatch resolves selected worker ids and enforces enabled state', async () => {
    const dir = tmpdir('dispatch');
    const cluster = makeCluster(dir, { connect: async () => true });
    const node = cluster.addNode({ label: 'Desktop', host: '192.168.1.42', port: 50052, reportedVramMb: 16384 });
    const disabled = cluster.addNode({ label: 'Off', host: '192.168.1.43', port: 50052, enabled: false });
    let captured = null;
    const core = {
      config: { get: (k, d) => d },
      rpcCluster: cluster,
      controller: { start: async opts => { captured = opts; return { id: 'srv-1', pid: 111, port: 8081 }; } },
      bus: null
    };
    await dispatch(core, 'servers:start', [{
      engineId: 'llamacpp-cpu',
      modelPath: '/m/x.gguf',
      port: 8081,
      bind: '127.0.0.1',
      params: { rpcWorkerIds: [node.id, disabled.id] }
    }]);
    assert.deepEqual(captured.params.rpcWorkers, ['192.168.1.42:50052']);
    assert.ok(!captured.params.rpcWorkers.includes('192.168.1.43:50052'));

    cluster.setEnabled(node.id, false);
    captured = null;
    await dispatch(core, 'servers:start', [{
      engineId: 'llamacpp-cpu', modelPath: '/m/x.gguf', port: 8081, bind: '127.0.0.1',
      params: { rpcWorkerIds: [node.id] }
    }]);
    assert.equal(captured.params.rpcWorkers, undefined, 'disabled workers are not passed');
    assert.equal(captured.params.rpcWorkerIds, undefined, 'raw ids are removed after resolution');

    captured = null;
    await dispatch(core, 'servers:start', [{
      engineId: 'llamacpp-cpu', modelPath: '/m/x.gguf', port: 8081, bind: '127.0.0.1',
      params: { rpcWorkerIds: [disabled.endpoint] }
    }]);
    assert.equal(captured.params.rpcWorkers, undefined, 'disabled endpoint strings never reach --rpc');
    assert.equal(captured.params.rpcWorkerIds, undefined);

    captured = null;
    await dispatch(core, 'servers:start', [{
      engineId: 'llamacpp-cpu', modelPath: '/m/x.gguf', port: 8081, bind: '127.0.0.1',
      params: { rpcEndpoints: [disabled.endpoint] }
    }]);
    assert.equal(captured.params.rpcWorkers, undefined, 'raw rpcEndpoints also honor enabled state');
    assert.equal(captured.params.rpcEndpoints, undefined);

    cluster.setEnabled(node.id, true);
    captured = null;
    const disabledCore = {
      ...core,
      config: { get: (k, d) => (k === 'cluster.enabled' ? false : d) }
    };
    await dispatch(disabledCore, 'servers:start', [{
      engineId: 'llamacpp-cpu', modelPath: '/m/x.gguf', port: 8081, bind: '127.0.0.1',
      params: { rpcWorkerIds: [node.id] }
    }]);
    assert.equal(captured.params.rpcWorkers, undefined, 'cluster.enabled=false disables the pool');

    captured = null;
    captured = null;
    await dispatch(core, 'servers:start', [{
      engineId: 'llamacpp-cpu', modelPath: '/m/x.gguf', port: 8081, bind: '127.0.0.1',
      params: { rpcWorkers: true }
    }]);
    assert.deepEqual(captured.params.rpcWorkers, ['192.168.1.42:50052']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('cluster IPC dispatch methods operate on the registry', async () => {
    const dir = tmpdir('cluster-ipc');
    const cluster = makeCluster(dir, { connect: async () => true });
    const core = { rpcCluster: cluster };
    const added = await dispatch(core, 'cluster:addNode', [{ label: 'LAN', host: '192.168.1.42', port: 50052, reportedVramMb: 8192 }]);
    assert.equal(added.id, 'rpc-1');
    const listed = await dispatch(core, 'cluster:listNodes', []);
    assert.equal(listed.nodes.length, 1);
    assert.equal(listed.totalVramBytes, 8192 * MiB);
    assert.equal(listed.enabledEndpoints, '192.168.1.42:50052');
    const updated = await dispatch(core, 'cluster:updateNode', ['rpc-1', { reportedVramMb: 12288 }]);
    assert.equal(updated.reportedVramMb, 12288);
    const toggled = await dispatch(core, 'cluster:setEnabled', ['rpc-1', false]);
    assert.equal(toggled.enabled, false);
    const pinged = await dispatch(core, 'cluster:testNode', ['rpc-1']);
    assert.equal(pinged.ok, true);
    assert.equal(await dispatch(core, 'cluster:removeNode', ['rpc-1']), true);
    assert.equal((await dispatch(core, 'cluster:listNodes', [])).nodes.length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Cluster VRAM estimate math', () => {
  test('estimateMemory reports RPC pool; maxContext and assess include combined pool', () => {
    const localFree = 10 * GiB;
    const localTotal = 32 * GiB;
    const rpcVramBytes = 24 * GiB;
    const ctx = 4096;

    const estLocal = estimateMemory(MODEL, { contextLength: ctx, kvCacheType: 'f16' });
    const estCluster = estimateMemory(MODEL, { contextLength: ctx, kvCacheType: 'f16', rpcVramBytes });
    assert.equal(estCluster.rpcVramBytes, rpcVramBytes);
    assert.equal(estCluster.clusterVramBytes, rpcVramBytes);
    assert.equal(estCluster.totalBytes, estLocal.totalBytes, 'cluster VRAM extends capacity, not model size');

    const verdictLocal = assess(MODEL, estLocal, { freeBytes: localFree, totalBytes: localTotal }, ctx);
    assert.equal(verdictLocal.rpcVramBytes, 0);
    assert.equal(verdictLocal.level, 'danger');

    const verdictCluster = assess(MODEL, estCluster, { freeBytes: localFree, totalBytes: localTotal }, ctx, 1, { rpcVramBytes });
    assert.equal(verdictCluster.rpcVramBytes, rpcVramBytes);
    assert.equal(verdictCluster.localFreeBytes, localFree);
    assert.equal(verdictCluster.combinedFreeBytes, localFree + rpcVramBytes);
    assert.equal(verdictCluster.free, localFree + rpcVramBytes);
    assert.equal(verdictCluster.combinedTotalBytes, localTotal + rpcVramBytes);
    assert.equal(verdictCluster.fitsProbably, true);
    assert.notEqual(verdictCluster.level, 'danger');
    assert.ok(verdictCluster.notes.some(n => /Cluster pool: 24\.0 GB/.test(n)));
    assert.ok(verdictCluster.maxContextTokens >= verdictLocal.maxContextTokens);

    const ceilingLocal = maxContextForMemory(MODEL, 2 * GiB, { kvCacheType: 'q8_0' });
    const ceilingCluster = maxContextForMemory(MODEL, 2 * GiB, { kvCacheType: 'q8_0', rpcVramBytes: 24 * GiB });
    assert.ok(ceilingCluster > ceilingLocal, 'RPC VRAM raises the max-context ceiling');
    assert.ok(ceilingCluster > 0);
    assert.ok(maxContextForMemory(MODEL, 0, { rpcVramBytes: 24 * GiB }) > 0, 'RPC-only budget can fit a context');
  });

  test('library:assess includes enabled cluster VRAM automatically', async () => {
    const dir = tmpdir('assess-dispatch');
    const cluster = makeCluster(dir);
    cluster.addNode({ host: '192.168.1.42', port: 50052, reportedVramMb: 16384 });
    cluster.addNode({ host: '192.168.1.43', port: 50052, reportedVramMb: 32768, enabled: false });
    let seenOpts = null;
    const core = {
      config: { get: (k, d) => k === 'params.kvCacheType' ? 'f16' : d },
      rpcCluster: cluster,
      lastMonitorSample: null,
      library: {
        get: file => file === '/m/model.gguf' ? { ...MODEL, invalid: false } : null,
        estimate: (file, opts) => { seenOpts = opts; return estimateMemory(MODEL, opts); }
      }
    };
    const res = await dispatch(core, 'library:assess', ['/m/model.gguf', 4096, 1, { kvCacheType: 'f16' }]);
    const expected = 16384 * MiB;
    assert.equal(res.rpcVramBytes, expected);
    assert.equal(seenOpts.rpcVramBytes, expected);
    assert.equal(res.verdict.rpcVramBytes, expected);
    assert.equal(res.verdict.combinedFreeBytes, res.verdict.localFreeBytes + expected);

    // Explicit override (e.g. only a subset of workers selected for launch).
    const custom = await dispatch(core, 'library:assess', ['/m/model.gguf', 4096, 1, { kvCacheType: 'f16', rpcVramBytes: 8 * GiB }]);
    assert.equal(custom.rpcVramBytes, 8 * GiB);
    assert.equal(custom.verdict.rpcVramBytes, 8 * GiB);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Config and IPC validation', () => {
  test('Config adds cluster defaults to legacy configs and persists overrides', () => {
    const dir = tmpdir('config');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 1, params: { contextLength: 4096 } }));
    const cfg = new Config(dir);
    assert.equal(cfg.cluster().defaultRpcPort, 50052);
    assert.equal(cfg.cluster().pingTimeoutMs, 1500);
    assert.equal(cfg.cluster().enabled, true);
    cfg.set('cluster.defaultRpcPort', 50060);
    const cfg2 = new Config(dir);
    assert.equal(cfg2.cluster().defaultRpcPort, 50060);
    assert.equal(cfg2.get('params.contextLength'), 4096, 'existing config remains intact');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('security validation accepts valid cluster IPC args and rejects malformed ones', () => {
    assert.equal(validateIpcArgs('cluster:listNodes', []).ok, true);
    assert.equal(validateIpcArgs('cluster:listNodes', ['extra']).ok, false);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: '100.64.0.2', port: 50052, reportedVramMb: 8192, label: 'Tailscale node' }]).ok, true);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: '[fd00::1]', port: 50052 }]).ok, true);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: 'http://evil.example', port: 50052 }]).ok, false);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: 'bad host', port: 50052 }]).ok, false);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: '10.0.0.2', port: 70000 }]).ok, false);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: '10.0.0.2', port: 50052, reportedVramMb: -1 }]).ok, false);
    assert.equal(validateIpcArgs('cluster:addNode', [{ host: '10.0.0.2', port: 50052, enabled: 'yes' }]).ok, false);
    assert.equal(validateIpcArgs('cluster:updateNode', ['rpc-1', { enabled: false, reportedVramMb: 4096 }]).ok, true);
    assert.equal(validateIpcArgs('cluster:updateNode', ['', { enabled: false }]).ok, false);
    assert.equal(validateIpcArgs('cluster:updateNode', ['rpc-1', { host: 'http://x' }]).ok, false);
    assert.equal(validateIpcArgs('cluster:setEnabled', ['rpc-1', true]).ok, true);
    assert.equal(validateIpcArgs('cluster:setEnabled', ['rpc-1', 'true']).ok, false);
    assert.equal(validateIpcArgs('cluster:removeNode', ['rpc-1']).ok, true);
    assert.equal(validateIpcArgs('cluster:removeNode', ['']).ok, false);
    assert.equal(validateIpcArgs('cluster:testNode', ['rpc-1']).ok, true);
    assert.equal(validateIpcArgs('cluster:testNode', ['rpc-1', { timeoutMs: 500 }]).ok, true);
    assert.equal(validateIpcArgs('cluster:testNode', ['100.64.0.2:50052']).ok, true);
    assert.equal(validateIpcArgs('cluster:testNode', [{ host: '100.64.0.2', port: 50052 }]).ok, true);
    assert.equal(validateIpcArgs('cluster:testNode', [{ host: 'bad host', port: 50052 }]).ok, false);
    assert.equal(validateIpcArgs('cluster:testNode', ['']).ok, false);
  });
});
