'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { ServerController } = require('../main/server/controller');
const { checkPort, findFreePort } = require('../main/server/ports');
const ownership = require('../main/server/ownership');
const { EngineRegistry } = require('../main/engines/registry');
const { EngineInstaller } = require('../main/engines/installer');
const { buildZip, buildTarGz, buildTarZst } = require('./helpers/archive-builder');
const { fakeExecutable } = require('./helpers/fakebin');

const ROOT = path.join(__dirname, '..');
const MOCK_ENGINE = path.join(__dirname, 'helpers', 'mockengine.js');

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-p0-${name}-`));
}

function quietLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function stubRegistry() {
  return {
    descriptor() {
      return {
        id: 'llamacpp-cpu', family: 'llama.cpp', api: 'openai', serverBinary: 'llama-server',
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

function makeController(dir, opts = {}) {
  return new ServerController(stubRegistry(), quietLogger(), {
    dataDir: dir,
    readyTimeoutMs: 15000,
    ...opts
  });
}

async function nextFreePort() {
  const port = await findFreePort(23000 + Math.floor(Math.random() * 800), '127.0.0.1');
  assert.ok(port, 'found a free port');
  return port;
}

function makeInstaller(dir, fetchImpl) {
  const reg = new EngineRegistry(dir, quietLogger(), { osFilter: false });
  const installer = new EngineInstaller(reg, quietLogger(), { fetchImpl });
  return { reg, installer };
}

describe('Process launch races and orphan cleanup (regression)', () => {
  test('checkPort clears its timeout timer on both success and error paths', async () => {
    const port = await nextFreePort();
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    const liveTimers = new Set();
    let created = 0;
    let cleared = 0;
    global.setTimeout = (fn, ms, ...args) => {
      created++;
      const handle = origSetTimeout(fn, ms, ...args);
      liveTimers.add(handle);
      return handle;
    };
    global.clearTimeout = handle => {
      if (liveTimers.delete(handle)) cleared++;
      return origClearTimeout(handle);
    };
    try {
      const free = await checkPort(port, '127.0.0.1', 2000);
      assert.equal(free.free, true);
      assert.equal(created, 1);
      assert.equal(cleared, 1, 'success path clears the timeout');

      const blocker = net.createServer();
      await new Promise(resolve => blocker.listen(port, '127.0.0.1', resolve));
      try {
        const busy = await checkPort(port, '127.0.0.1', 2000);
        assert.equal(busy.free, false);
        assert.equal(busy.reason, 'in-use');
        assert.equal(cleared, 2, 'error path clears the timeout');
      } finally {
        await new Promise(resolve => blocker.close(resolve));
      }
    } finally {
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
      for (const handle of liveTimers) origClearTimeout(handle);
    }
  });

  test('two concurrent starts for the same model cannot both pass the duplicate check', async () => {
    const dir = tmpDir('dup-race');
    const ctl = makeController(dir);
    const port = await nextFreePort();
    try {
      const opts = { engineId: 'llamacpp-cpu', modelPath: '/m/same.gguf', port, bind: '127.0.0.1', params: {} };
      const results = await Promise.allSettled([ctl.start(opts), ctl.start(opts)]);
      const ok = results.filter(r => r.status === 'fulfilled');
      const failed = results.filter(r => r.status === 'rejected');
      assert.equal(ok.length, 1, 'exactly one launch succeeds');
      assert.equal(failed.length, 1, 'the concurrent duplicate is refused');
      assert.equal(failed[0].reason.code, 'duplicate');
      assert.equal(ctl.list().filter(p => p.status === 'running').length, 1);
    } finally {
      await ctl.stopAll('test-end').catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('two concurrent starts on the same port cannot both claim it', async () => {
    const dir = tmpDir('port-race');
    const ctl = makeController(dir);
    const port = await nextFreePort();
    try {
      const results = await Promise.allSettled([
        ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/m/a.gguf', port, bind: '127.0.0.1', params: {} }),
        ctl.start({ engineId: 'llamacpp-cpu', modelPath: '/m/b.gguf', port, bind: '127.0.0.1', params: {} })
      ]);
      const ok = results.filter(r => r.status === 'fulfilled');
      const failed = results.filter(r => r.status === 'rejected');
      assert.equal(ok.length, 1, 'exactly one server claims the port');
      assert.equal(failed.length, 1, 'the other launch is refused');
      assert.equal(failed[0].reason.code, 'port-busy');
      assert.equal(ctl.list().filter(p => p.status === 'running').length, 1);
    } finally {
      await ctl.stopAll('test-end').catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a managed engine is killed when its parent process exits abruptly', async () => {
    const dir = tmpDir('exit-orphan');
    const port = await nextFreePort();
    const script = `
      const { ServerController } = require(${JSON.stringify(path.join(ROOT, 'main', 'server', 'controller.js'))});
      const { Logger } = require(${JSON.stringify(path.join(ROOT, 'main', 'core', 'log.js'))});
      const MOCK_ENGINE = ${JSON.stringify(MOCK_ENGINE)};
      const registry = {
        descriptor: () => ({ id: 'x', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
        adapter: () => ({
          executablePath: () => process.execPath,
          buildServerArgs: (m, p, n) => [MOCK_ENGINE, '--port', String(n.port), '--bind', n.bind, '--speed', '80']
        })
      };
      const ctl = new ServerController(registry, new Logger(${JSON.stringify(path.join(dir, 'logs'))}), {
        dataDir: ${JSON.stringify(dir)}, readyTimeoutMs: 10000
      });
      ctl.start({ engineId: 'x', modelPath: '/m/orphan.gguf', port: ${port}, bind: '127.0.0.1', params: {} })
        .then(s => { console.log('CHILD_PID=' + s.pid); process.exit(0); })
        .catch(e => { console.error(e.stack); process.exit(1); });
    `;
    let enginePid = null;
    try {
      const result = await new Promise(resolve => {
        const child = spawn(process.execPath, ['-e', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) { /* gone */ }
          resolve({ code: null, stdout, stderr, timedOut: true });
        }, 15000);
        child.on('exit', code => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr, timedOut: false });
        });
      });
      assert.equal(result.timedOut, false, 'parent test script exited in time');
      assert.equal(result.code, 0, `parent script failed: ${result.stderr}`);
      const m = /CHILD_PID=(\d+)/.exec(result.stdout);
      assert.ok(m, `child pid was reported: ${result.stdout}`);
      enginePid = Number(m[1]);

      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try { process.kill(enginePid, 0); } catch (_) { alive = false; break; }
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(alive, false, 'engine process was terminated by the parent exit hook');
    } finally {
      if (enginePid) { try { process.kill(enginePid, 'SIGKILL'); } catch (_) { /* gone */ } }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a managed engine is killed when its parent receives SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const dir = tmpDir('sigterm-orphan');
    const port = await nextFreePort();
    const script = `
      const { ServerController } = require(${JSON.stringify(path.join(ROOT, 'main', 'server', 'controller.js'))});
      const { Logger } = require(${JSON.stringify(path.join(ROOT, 'main', 'core', 'log.js'))});
      const MOCK_ENGINE = ${JSON.stringify(MOCK_ENGINE)};
      const registry = {
        descriptor: () => ({ id: 'x', family: 'llama.cpp', api: 'openai', readyProbe: { type: 'http', path: '/health' } }),
        adapter: () => ({
          executablePath: () => process.execPath,
          buildServerArgs: (m, p, n) => [MOCK_ENGINE, '--port', String(n.port), '--bind', n.bind, '--speed', '80']
        })
      };
      const ctl = new ServerController(registry, new Logger(${JSON.stringify(path.join(dir, 'logs'))}), {
        dataDir: ${JSON.stringify(dir)}, readyTimeoutMs: 10000
      });
      ctl.start({ engineId: 'x', modelPath: '/m/sigterm.gguf', port: ${port}, bind: '127.0.0.1', params: {} })
        .then(s => { console.log('CHILD_PID=' + s.pid); setInterval(() => {}, 1000); })
        .catch(e => { console.error(e.stack); process.exit(1); });
    `;
    let enginePid = null;
    let child = null;
    try {
      const childExit = new Promise(resolve => {
        child = spawn(process.execPath, ['-e', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => {
          stdout += d;
          if (enginePid === null) {
            const m = /CHILD_PID=(\d+)/.exec(stdout);
            if (m) {
              enginePid = Number(m[1]);
              try { child.kill('SIGTERM'); } catch (_) { /* gone */ }
            }
          }
        });
        child.stderr.on('data', d => { stderr += d; });
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) { /* gone */ }
          resolve({ timedOut: true, stdout, stderr });
        }, 15000);
        child.on('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal, stdout, stderr, timedOut: false });
        });
      });
      const result = await childExit;
      assert.equal(result.timedOut, false, 'parent test script exited after SIGTERM');
      assert.ok(enginePid, `child pid was reported: ${result.stdout} ${result.stderr}`);
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try { process.kill(enginePid, 0); } catch (_) { alive = false; break; }
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(alive, false, 'engine process was terminated by the signal cleanup hook');
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch (_) { /* gone */ } }
      if (enginePid) { try { process.kill(enginePid, 'SIGKILL'); } catch (_) { /* gone */ } }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Ownership verification exactness (regression)', () => {
  test('snapshotProcess records the real /proc start time field, not vsize', () => {
    if (process.platform !== 'linux') return;
    const snap = ownership.snapshotProcess(process.pid);
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    assert.ok(snap && snap.startTime);
    assert.equal(String(snap.startTime), fields[19], 'field 22 (starttime) matches snapshot');
    assert.notEqual(String(snap.startTime), fields[20], 'vsize is not mistaken for start time');
  });

  const rec = {
    pid: 4242,
    exePath: '/opt/black-mirror/engines/llama-server',
    modelPath: '/models/model.gguf',
    startTime: '12345'
  };
  const snap = {
    pid: 4242,
    exe: '/opt/black-mirror/engines/llama-server',
    cmdline: ['llama-server', '-m', '/models/model.gguf'],
    startTime: '12345'
  };

  test('rejects executable basename matches from another directory', () => {
    const v = ownership.verifyOwnership(rec, { ...snap, exe: '/tmp/evil/llama-server' });
    assert.equal(v.owned, false);
    assert.match(v.reason, /executable mismatch/);
  });

  test('requires a matching start time on both record and snapshot', () => {
    assert.equal(ownership.verifyOwnership({ ...rec, startTime: null }, snap).owned, false);
    assert.equal(ownership.verifyOwnership(rec, { ...snap, startTime: null }).owned, false);
    assert.equal(ownership.verifyOwnership(rec, { ...snap, startTime: '99999' }).owned, false);
  });

  test('requires the model path as an exact argument, not a substring', () => {
    assert.equal(ownership.verifyOwnership(rec, { ...snap, cmdline: ['llama-server', '-m', '/models/model.gguf.extra'] }).owned, false);
    assert.equal(ownership.verifyOwnership(rec, { ...snap, cmdline: ['llama-server', '--model=/models/model.gguf'] }).owned, true);
    assert.equal(ownership.verifyOwnership(rec, { ...snap, cmdline: ['llama-server', '-m', '/models/model.gguf'] }).owned, true);
  });
});

describe('Installer checksum and archive verification (regression)', () => {
  test('verifies built-in GitHub assets using the release asset SHA256 digest', async () => {
    const dir = tmpDir('gh-digest');
    const archive = path.join(dir, 'llama-b12670-bin-ubuntu-x64.tar.gz');
    fs.writeFileSync(archive, Buffer.from('archive-bytes'));
    const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    const asset = {
      tag: 'b12670',
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12670/llama-b12670-bin-ubuntu-x64.tar.gz'
    };
    const desc = { id: 'llamacpp-cpu', install: { type: 'github-release-zip', repo: 'ggml-org/llama.cpp' } };
    const urls = [];
    const { installer } = makeInstaller(dir, async url => {
      urls.push(url);
      return {
        ok: true,
        json: async () => ({
          assets: [{ name: 'llama-b12670-bin-ubuntu-x64.tar.gz', digest: `sha256:${digest}` }]
        })
      };
    });
    const res = await installer._verifyChecksum(desc, asset, archive);
    assert.equal(res.verified, true);
    assert.equal(res.source, 'github-release-digest');
    assert.match(urls[0], /api\.github\.com\/repos\/ggml-org\/llama\.cpp\/releases\/tags\/b12670$/);

    const bad = makeInstaller(dir, async () => ({
      ok: true,
      json: async () => ({ assets: [{ name: 'llama-b12670-bin-ubuntu-x64.tar.gz', digest: `sha256:${'0'.repeat(64)}` }] })
    })).installer;
    await assert.rejects(() => bad._verifyChecksum(desc, asset, archive), /Checksum mismatch/);

    const noDigest = makeInstaller(dir, async () => ({
      ok: true,
      json: async () => ({ assets: [{ name: 'llama-b12670-bin-ubuntu-x64.tar.gz', digest: null }] })
    })).installer;
    await assert.rejects(() => noDigest._verifyChecksum(desc, asset, archive), /no SHA256 digest/);

    const noSource = makeInstaller(dir, async () => ({ ok: true })).installer;
    await assert.rejects(() => noSource._verifyChecksum({ id: 'x', install: {} }, asset, archive), /No checksum source/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('rejects zip traversal and symlink entries before extraction', async () => {
    const dir = tmpDir('zip-bad');
    const { installer } = makeInstaller(dir, async () => ({ ok: true }));
    const traversal = path.join(dir, 'traversal.zip');
    fs.writeFileSync(traversal, buildZip([{ name: '../escape.txt', data: 'evil' }]));
    const staging = path.join(dir, 'staging-traversal');
    await assert.rejects(() => installer.extractZip(traversal, staging), /Invalid engine archive|path traversal/);
    assert.equal(fs.existsSync(staging), false, 'no staging directory created for rejected archive');
    assert.equal(fs.existsSync(path.join(path.dirname(staging), 'escape.txt')), false);

    const symlink = path.join(dir, 'symlink.zip');
    fs.writeFileSync(symlink, buildZip([{ name: 'llama-server', data: '/etc/passwd', mode: 0o120777 }]));
    await assert.rejects(() => installer.extractZip(symlink, path.join(dir, 'staging-link')), /symbolic link/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('rejects tar.gz traversal and link entries and accepts a regular archive', async () => {
    const dir = tmpDir('tar-bad');
    const { installer } = makeInstaller(dir, async () => ({ ok: true }));
    const traversal = path.join(dir, 'traversal.tar.gz');
    fs.writeFileSync(traversal, buildTarGz([{ name: '../escape.txt', data: 'evil' }]));
    await assert.rejects(() => installer.extractZip(traversal, path.join(dir, 'staging-traversal')), /path traversal/);

    const link = path.join(dir, 'link.tar.gz');
    fs.writeFileSync(link, buildTarGz([{ name: 'evil-link', type: '2', linkname: '/etc/passwd' }]));
    await assert.rejects(() => installer.extractZip(link, path.join(dir, 'staging-link')), /link entry/);

    const good = path.join(dir, 'good.tar.gz');
    fs.writeFileSync(good, buildTarGz([
      { name: 'bin/llama-server', data: fakeExecutable({ platform: 'linux' }) },
      { name: 'bin/llama-server.exe', data: fakeExecutable({ platform: 'win32' }) }
    ]));
    const dest = path.join(dir, 'staging-good');
    await installer.extractZip(good, dest);
    const ok = installer._validateStaged({ id: 'llamacpp-cpu', serverBinary: 'llama-server' }, dest);
    assert.equal(ok.ok, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('accepts safe relative tar symlinks and rejects escaping or symlink-parent entries', async () => {
    const dir = tmpDir('tar-links');
    const { installer } = makeInstaller(dir, async () => ({ ok: true }));
    const entries = [
      { name: 'llama-b12359/libfoo.so.1.0.0', data: 'libdata' },
      { name: 'llama-b12359/libfoo.so.1', type: '2', linkname: 'libfoo.so.1.0.0' },
      { name: 'llama-b12359/llama-server', data: fakeExecutable({ platform: 'linux' }) },
      { name: 'llama-b12359/llama-server.exe', data: fakeExecutable({ platform: 'win32' }) }
    ];
    const good = path.join(dir, 'safe-links.tar.gz');
    fs.writeFileSync(good, buildTarGz(entries));
    const dest = path.join(dir, 'staging-links');
    await installer.extractZip(good, dest);
    const linkPath = path.join(dest, 'llama-b12359', 'libfoo.so.1');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(linkPath), 'libfoo.so.1.0.0');
    const ok = installer._validateStaged({ id: 'llamacpp-cpu', serverBinary: 'llama-server' }, dest);
    assert.equal(ok.ok, true);

    const escape = path.join(dir, 'escape-link.tar.gz');
    fs.writeFileSync(escape, buildTarGz([{ name: 'llama-b12359/lib.so', type: '2', linkname: '../../etc/passwd' }]));
    await assert.rejects(() => installer.extractZip(escape, path.join(dir, 'staging-escape')), /link entry|escapes/);

    const parent = path.join(dir, 'symlink-parent.tar.gz');
    fs.writeFileSync(parent, buildTarGz([
      { name: 'root/link', type: '2', linkname: 'other' },
      { name: 'root/link/file', data: 'x' }
    ]));
    await assert.rejects(() => installer.extractZip(parent, path.join(dir, 'staging-parent')), /inside symbolic link/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('validates and extracts zstd-compressed tar archives', async () => {
    const dir = tmpDir('tar-zst');
    const { installer } = makeInstaller(dir, async () => ({ ok: true }));
    const archive = path.join(dir, 'llama-b12359-bin-ubuntu-x64.tar.zst');
    fs.writeFileSync(archive, buildTarZst([
      { name: 'llama-b12359/llama-server', data: fakeExecutable({ platform: 'linux' }) },
      { name: 'llama-b12359/llama-server.exe', data: fakeExecutable({ platform: 'win32' }) }
    ]));
    const dest = path.join(dir, 'staging-zst');
    await installer.extractZip(archive, dest);
    const ok = installer._validateStaged({ id: 'llamacpp-cpu', serverBinary: 'llama-server' }, dest);
    assert.equal(ok.ok, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('staged validation rejects scripts, wrong architecture and symlinks', () => {
    const dir = tmpDir('staged-bad');
    const { installer } = makeInstaller(dir, async () => ({ ok: true }));
    const desc = { id: 'llamacpp-cpu', serverBinary: 'llama-server' };
    const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

    const scriptDir = path.join(dir, 'script');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, binName), '#!/bin/sh\n' + 'x'.repeat(100));
    assert.throws(() => installer._validateStaged(desc, scriptDir), /not a valid executable/);

    const wrongDir = path.join(dir, 'wrong-arch');
    fs.mkdirSync(wrongDir, { recursive: true });
    const wrong = fakeExecutable();
    if (process.platform === 'linux') {
      wrong.writeUInt16LE(process.arch === 'arm64' ? 0x3e : 0xb7, 18);
    } else if (process.platform === 'win32') {
      wrong.writeUInt16LE(process.arch === 'arm64' ? 0x8664 : 0xaa64, 0x44);
    }
    fs.writeFileSync(path.join(wrongDir, binName), wrong);
    if (process.platform === 'linux' || process.platform === 'win32') {
      assert.throws(() => installer._validateStaged(desc, wrongDir), /architecture/);
    }

    if (process.platform !== 'win32') {
      const linkDir = path.join(dir, 'link');
      fs.mkdirSync(linkDir, { recursive: true });
      const outside = path.join(dir, 'outside-bin');
      fs.writeFileSync(outside, fakeExecutable());
      fs.symlinkSync(outside, path.join(linkDir, binName));
      assert.throws(() => installer._validateStaged(desc, linkDir), /not a regular file/);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
