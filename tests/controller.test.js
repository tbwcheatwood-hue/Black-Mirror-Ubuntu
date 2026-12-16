'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const http = require('http');
const { ServerController, DuplicateProcessError } = require('../main/server/controller');
const { validateIpcArgs } = require('../main/core/security');
const { checkPort, findFreePort } = require('../main/server/ports');
const { parseLine, aggregate } = require('../main/server/logparse');

const MOCK_ENGINE = path.join(__dirname, 'helpers', 'mockengine.js');

/** A stub registry giving the controller a node-based fake engine. */
function stubRegistry(logger = console) {
  return {
    descriptor(engineId) {
      return {
        id: engineId, family: 'llama.cpp', api: 'openai', serverBinary: 'llama-server',
        readyProbe: { type: 'http', path: '/health' }
      };
    },
    adapter() {
      return {
        executablePath: () => process.execPath,
        buildServerArgs: (model, params, netw) => [MOCK_ENGINE, '--port', String(netw.port), '--bind', netw.bind, '--speed', '400']
      };
    }
  };
}

function makeController(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ctl-'));
  const { Logger } = require('../main/core/log');
  const logger = new Logger(path.join(dir, 'logs'));
  const events = [];
  const ctl = new ServerController(stubRegistry(logger), logger, {
    dataDir: dir,
    readyTimeoutMs: opts.readyTimeoutMs || 30000,
    onEvent: e => events.push(e),
    ...opts
  });
  return { dir, ctl, logger, events };
}

async function freePort() {
  const p = await findFreePort(18100 + Math.floor(Math.random() * 700), '127.0.0.1'); // suite-disjoint range
  assert.ok(p, 'found a free port');
  return p;
}

describe('Port utilities', () => {
  test('checkPort detects in-use and free ports', async () => {
    const port = await freePort();
    const blocker = net.createServer();
    await new Promise(r => blocker.listen(port, '127.0.0.1', r));
    const busy = await checkPort(port, '127.0.0.1');
    assert.equal(busy.free, false);
    assert.equal(busy.reason, 'in-use');
    blocker.close();
    await new Promise(r => blocker.on('close', r));
    const freed = await checkPort(port, '127.0.0.1');
    assert.equal(freed.free, true);
  });

  test('checkPort rejects out-of-range ports instead of throwing', async () => {
    assert.deepEqual(await checkPort(0, '127.0.0.1'), { free: false, reason: 'invalid-port' });
    assert.deepEqual(await checkPort(70000, '127.0.0.1'), { free: false, reason: 'invalid-port' });
    assert.deepEqual(await checkPort('nope', '127.0.0.1'), { free: false, reason: 'invalid-port' });
  });
});

describe('Server controller', () => {
  test('start → ready → live logs → stop, with duplicate prevention', async () => {
    const { dir, ctl, events } = makeController('lifecycle');
    const port = await freePort();
    const modelPath = '/models/test-model.gguf';

    const started = await ctl.start({ engineId: 'llamacpp-cpu', modelPath, port, bind: '127.0.0.1', params: {} });
    assert.equal(started.status, 'running');
    assert.ok(started.pid > 0);
    assert.equal(started.mode, 'managed');

    // duplicate launch prevention
    await assert.rejects(
      () => ctl.start({ engineId: 'llamacpp-cpu', modelPath, port, bind: '127.0.0.1', params: {} }),
      e => e instanceof DuplicateProcessError && e.code === 'duplicate'
    );

    // same port, different model also refused
    await assert.rejects(
      () => ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/models/other.gguf', port, bind: '127.0.0.1', params: {} }),
      /Port \d+ is already used/
    );

    // live logs captured
    await new Promise(r => setTimeout(r, 600));
    const p = ctl.list()[0];
    assert.ok(p.logLines > 0, 'log lines captured');
    assert.ok(ctl.findFor('llamacpp-cpu', modelPath), 'findFor works');

    // API actually reachable (mock serves /health)
    const res = await fetch(started.baseUrl + '/health');
    assert.equal(res.status, 200);

    // stop only kills the pid we spawned
    const pid = started.pid;
    await ctl.stop(started.id);
    await new Promise(r => setTimeout(r, 400));
    let alive = true;
    try { process.kill(pid, 0); } catch (_) { alive = false; }
    assert.equal(alive, false, 'managed process was terminated');
    assert.ok(events.some(e => e.event === 'server-exit'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('port conflict with an external application fails fast with clear error', async () => {
    const { dir, ctl } = makeController('portconflict');
    const port = await freePort();
    const blocker = net.createServer();
    await new Promise(r => blocker.listen(port, '127.0.0.1', r));
    await assert.rejects(
      () => ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/m/x.gguf', port, bind: '127.0.0.1', params: {} }),
      e => e.code === 'port-busy' && /already in use by another application/.test(e.message)
    );
    blocker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('restart keeps the same configuration', async () => {
    const { dir, ctl } = makeController('restart');
    const port = await freePort();
    const first = await ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/m/r.gguf', port, bind: '127.0.0.1', params: { contextLength: 8192 } });
    const second = await ctl.restart(first.id);
    assert.equal(second.port, port);
    assert.equal(second.model, '/m/r.gguf');
    assert.equal(second.status, 'running');
    assert.ok(second.pid !== first.pid, 'new process spawned');
    await ctl.stop(second.id);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('restart refuses replacement when stop is unresolved (no duplicate)', async () => {
    const { dir, ctl } = makeController('restart-unresolved');
    const port = await freePort();
    const first = await ctl.start({
      engineId: 'llamacpp-cpu',
      modelPath: '/m/ru.gguf',
      port,
      bind: '127.0.0.1',
      params: {}
    });
    const runningBefore = ctl.list().filter(s => s.status === 'running').length;
    assert.equal(runningBefore, 1);

    // Simulate an unresolved stop without actually killing the child — restart
    // must abort before spawning a replacement.
    const realStop = ctl.stop.bind(ctl);
    ctl.stop = async () => ({
      id: first.id,
      pid: first.pid,
      killed: false,
      exitObserved: false,
      pidAliveAfter: true,
      portReleased: false,
      httpDown: false,
      confirmed: false
    });

    await assert.rejects(
      () => ctl.restart(first.id),
      e => e.code === 'stop-unresolved'
        && /not confirmed/.test(e.message)
        && /replacement was not started/.test(e.message)
    );

    const still = ctl.list().filter(s => s.status === 'running');
    assert.equal(still.length, 1, 'original managed server remains the only running entry');
    assert.equal(still[0].pid, first.pid, 'no replacement PID was spawned');

    ctl.stop = realStop;
    const confirmed = await ctl.stop(first.id);
    assert.equal(confirmed.confirmed, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('restart of remote-mode record is refused (ownership safeguard)', async () => {
    const { dir, ctl } = makeController('restart-remote');
    // Remotes live outside the managed map; if a remote-mode record is ever
    // resolved, restart must refuse rather than stop/start it.
    ctl.processes.set('remote-fake', {
      id: 'remote-fake',
      mode: 'remote',
      engineId: 'remote',
      model: null,
      port: 19999,
      bind: '127.0.0.1',
      params: {},
      status: 'running',
      displayName: 'ext'
    });
    await assert.rejects(
      () => ctl.restart('remote-fake'),
      e => e.code === 'not-owned' && /never restarted/i.test(e.message)
    );
    ctl.processes.delete('remote-fake');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stopAll shuts everything down (clean app shutdown)', async () => {
    const { dir, ctl } = makeController('stopall');
    const ports = [await freePort(), await freePort()];
    const a = await ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/m/a.gguf', port: ports[0], bind: '127.0.0.1', params: {} });
    const b = await ctl.start({ engineId: 'llamacpp-vulkan', modelPath: '/m/b.gguf', port: ports[1], bind: '127.0.0.1', params: {} });
    await ctl.stopAll('test');
    for (const proc of [a, b]) {
      let alive = true;
      try { process.kill(proc.pid, 0); } catch (_) { alive = false; }
      assert.equal(alive, false, `pid ${proc.pid} terminated`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('crashed engine → startup failure with log excerpt, app stays usable', async () => {
    const { dir, ctl } = makeController('crash');
    // Stub registry that spawns a failing process
    ctl.registry = {
      descriptor: () => ({ id: 'x', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
      adapter: () => ({
        executablePath: () => process.execPath,
        buildServerArgs: () => ['-e', 'process.exit(2);']
      })
    };
    const port = await freePort();
    await assert.rejects(
      () => ctl.start({ engineId: 'x', modelPath: '/m/z.gguf', port, bind: '127.0.0.1', params: {} }),
      e => e.code === 'startup-failed' && /Last log lines/.test(e.message)
    );
    // controller still usable afterwards: crashed record is briefly kept for
    // log inspection but does NOT block launching the same model again
    const rec = ctl.list()[0];
    assert.equal(rec.status, 'crashed');
    ctl.processes.delete(rec.id); // simulate the 30s UI-retention expiry
    assert.equal(ctl.list().length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('readiness timeout → informative error, process kept for inspection', async () => {
    const { dir, ctl } = makeController('readytimeout', { readyTimeoutMs: 1200 });
    ctl.registry = {
      descriptor: () => ({ id: 'x', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
      adapter: () => ({
        executablePath: () => process.execPath,
        buildServerArgs: (m, p, netw) => [MOCK_ENGINE, '--port', String(netw.port), '--fail', 'health']
      })
    };
    const port = await freePort();
    await assert.rejects(
      () => ctl.start({ engineId: 'x', modelPath: '/m/slow.gguf', port, bind: '127.0.0.1', params: {} }),
      /did not become ready/
    );
    // the process is still up; user can inspect logs and stop it
    const still = ctl.list();
    assert.ok(still.length >= 1, 'server still tracked for inspection');
    await ctl.stopAll('test-end');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stop refuses unknown ids (never touches external processes)', async () => {
    const { dir, ctl } = makeController('refuse');
    await assert.rejects(() => ctl.stop('srv-does-not-exist'), /No managed server/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('concurrent stops share one verified termination and POSIX servers own a process group', async () => {
    const { dir, ctl } = makeController('double-stop');
    const port = await freePort();
    const started = await ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/m/ds.gguf', port, bind: '127.0.0.1', params: {} });
    try {
      const rec = ctl.processes.get(started.id);
      if (process.platform !== 'win32') {
        assert.equal(rec.processGroup, true, 'POSIX child is its own process-group leader');
        assert.doesNotThrow(() => process.kill(-started.pid, 0), 'process group exists while running');
      }
      const [a, b] = await Promise.all([ctl.stop(started.id), ctl.stop(started.id)]);
      assert.equal(a.confirmed, true);
      assert.equal(b.confirmed, true);
      assert.equal(a.pid, started.pid);
      assert.equal(b.pid, started.pid);
      assert.equal(ctl.list().some(s => s.id === started.id), false);
    } finally {
      await ctl.stopAll('test-end').catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('log ring buffer stays bounded and truncates huge lines', () => {
    const { dir, ctl } = makeController('log-ring');
    try {
      const p = { id: 'srv-ring', logs: [], logFile: path.join(dir, 'ring.log') };
      for (let i = 1; i <= 1000; i++) ctl._handleServerLine(p, 'out', `line ${i}`);
      assert.equal(p.logs.length, 800, 'ring is capped at MAX_LOG_LINES');
      assert.match(p.logs[0], /line 201$/);
      assert.match(p.logs[p.logs.length - 1], /line 1000$/);
      ctl._handleServerLine(p, 'out', 'x'.repeat(20000));
      assert.ok(p.logs[p.logs.length - 1].length < 4200, 'single runaway line is truncated');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('KV slot list/save/restore call mocked /slots HTTP endpoints and validate input', async () => {
    const { dir, ctl } = makeController('slots');
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (_) { parsed = body; }
        requests.push({ method: req.method, url: req.url, body: parsed, auth: req.headers.authorization || null });
        if (req.method === 'GET' && req.url === '/slots') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([{ id: 0, state: 1, n_ctx: 4096, is_processing: false }]));
          return;
        }
        const m = req.url.match(/^\/slots\/(\d+)\?action=(save|restore)$/);
        if (req.method === 'POST' && m) {
          if (parsed && parsed.filename === 'fail.bin') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'disk full' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, slot_id: Number(m[1]), action: m[2], filename: parsed && parsed.filename }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    ctl.processes.set('srv-slots', {
      id: 'srv-slots', engineId: 'llamacpp-cpu', model: '/m/slots.gguf', family: 'llama.cpp',
      port, bind: '127.0.0.1', params: { slotSavePath: path.join(dir, 'slot-cache'), apiKey: 'slot-secret' },
      status: 'running', mode: 'managed', logs: [], logFile: path.join(dir, 'slots.log'), displayName: 'slots'
    });
    try {
      const slots = await ctl.listSlots('srv-slots');
      assert.equal(requests[0].auth, 'Bearer slot-secret', 'slot requests send the server API key');
      assert.deepEqual(slots, [{ id: 0, state: 1, n_ctx: 4096, is_processing: false }]);
      const saved = await ctl.saveSlot('srv-slots', 0, 'agent-prompt.bin');
      assert.equal(saved.action, 'save');
      assert.equal(saved.filename, 'agent-prompt.bin');
      const restored = await ctl.restoreSlot('srv-slots', '0', 'agent-prompt.bin');
      assert.equal(restored.action, 'restore');
      assert.equal(restored.filename, 'agent-prompt.bin');
      assert.deepEqual(requests.slice(1).map(({ auth: _auth, ...rest }) => rest), [
        { method: 'POST', url: '/slots/0?action=save', body: { filename: 'agent-prompt.bin' } },
        { method: 'POST', url: '/slots/0?action=restore', body: { filename: 'agent-prompt.bin' } }
      ]);
      await assert.rejects(() => ctl.saveSlot('srv-slots', 0, 'fail.bin'), e => e.code === 'slot-http-error' && /disk full/.test(e.message));
      await assert.rejects(() => ctl.saveSlot('srv-slots', 0, '../escape.bin'), e => e.code === 'invalid-filename');
      await assert.rejects(() => ctl.saveSlot('srv-slots', 0, '.hidden'), e => e.code === 'invalid-filename');
      await assert.rejects(() => ctl.saveSlot('srv-slots', -1, 'ok.bin'), e => e.code === 'invalid-slot');
      await assert.rejects(() => ctl.listSlots('missing'), e => e.code === 'not-found');
      ctl.processes.get('srv-slots').mode = 'attached';
      await assert.rejects(() => ctl.listSlots('srv-slots'), e => e.code === 'not-owned');
      ctl.processes.get('srv-slots').mode = 'managed';
      ctl.processes.get('srv-slots').status = 'starting';
      await assert.rejects(() => ctl.listSlots('srv-slots'), e => e.code === 'not-running');
    } finally {
      await new Promise(r => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('start creates the managed ${dataDir}/slot-cache when slot saving is enabled', async () => {
    const { dir, ctl } = makeController('slotdir');
    const port = await freePort();
    let started = null;
    try {
      started = await ctl.start({
        engineId: 'llamacpp-cpu', modelPath: '/m/slots.gguf', port, bind: '127.0.0.1',
        params: { slotSaveEnabled: true }
      });
      const slotDir = path.join(dir, 'slot-cache');
      assert.equal(started.params.slotSavePath, slotDir);
      assert.ok(fs.statSync(slotDir).isDirectory(), 'default slot-cache directory was created');
    } finally {
      if (started) await ctl.stop(started.id).catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('slot saving disabled ignores a custom slot path consistently', async () => {
    const { dir, ctl } = makeController('slot-disabled');
    const port = await freePort();
    const custom = path.join(dir, 'custom-slots');
    let started = null;
    try {
      started = await ctl.start({
        engineId: 'llamacpp-cpu', modelPath: '/m/slots-off.gguf', port, bind: '127.0.0.1',
        params: { slotSaveEnabled: false, slotSavePath: custom }
      });
      assert.equal(started.params.slotSavePath, undefined);
      assert.equal(fs.existsSync(custom), false, 'disabled slot saving must not create a cache directory');
    } finally {
      if (started) await ctl.stop(started.id).catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('KV slot IPC validation', () => {
  test('validates server ids, slot ids and cache filenames', () => {
    assert.equal(validateIpcArgs('server:listSlots', ['srv-1']).ok, true);
    assert.equal(validateIpcArgs('server:listSlots', []).ok, false);
    assert.equal(validateIpcArgs('server:saveSlot', ['srv-1', 0, 'cache.bin']).ok, true);
    assert.equal(validateIpcArgs('server:saveSlot', ['srv-1', '0', 'cache.bin']).ok, true);
    assert.equal(validateIpcArgs('server:restoreSlot', ['srv-1', 1, 'cache.bin']).ok, true);
    assert.equal(validateIpcArgs('server:saveSlot', ['srv-1', 0, '../cache.bin']).ok, false);
    assert.equal(validateIpcArgs('server:saveSlot', ['srv-1', 0, '..\\cache.bin']).ok, false);
    assert.equal(validateIpcArgs('server:saveSlot', ['srv-1', 0, '..']).ok, false);
    assert.equal(validateIpcArgs('server:saveSlot', ['srv-1', -1, 'cache.bin']).ok, false);
    assert.equal(validateIpcArgs('server:restoreSlot', ['srv-1', 1, '']).ok, false);
  });
});

describe('llama.cpp log parser', () => {
  test('extracts prompt/gen tps from real llama-server lines', () => {
    const lines = [
      'srv    load_model: loaded model',
      'prompt eval time     =   1210.84 ms /   512 tokens (  422.86 tokens per second)',
      'eval time            =  19874.23 ms /   389 tokens (   19.57 tokens per second)',
      'total time           =  21085.07 ms /   901 tokens'
    ];
    const stats = aggregate(lines);
    assert.equal(stats.promptTps, 422.86);
    assert.equal(stats.genTps, 19.57);
    assert.equal(stats.lastGenMs, 19874.23);
  });
  test('ready detection', () => {
    assert.equal(parseLine('server is listening on http://127.0.0.1:8081 - starting the main loop').kind, 'ready');
    assert.equal(parseLine('random log line'), null);
  });
  test('load time line', () => {
    const s = aggregate(['load time            =   3053.42 ms']);
    assert.equal(s.loadMs, 3053.42);
  });
  test('malformed parser input is ignored safely', () => {
    assert.equal(parseLine(null), null);
    assert.equal(parseLine(12345), null);
    assert.equal(aggregate(null).loadMs, null);
    assert.equal(aggregate([null, 42, 'random']).readySeen, false);
  });
});
