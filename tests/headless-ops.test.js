'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { spawnSync } = require('child_process');

const { startDaemon, parseArgs } = require('../main/daemon');
const { DaemonClient } = require('../main/daemon-client');
const { DaemonService, SERVICE_NAME } = require('../main/daemon-service');
const { Logger } = require('../main/core/log');
const { EngineRegistry } = require('../main/engines/registry');
const { EngineInstaller } = require('../main/engines/installer');
const { LlamaCppAdapter, splitArgs } = require('../main/engines/adapters');
const { fakeExecutable } = require('./helpers/fakebin');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-ops-${prefix}-`));
}

function quietLogger() {
  return new Logger(null, 'error');
}

function fakeSystemctl() {
  const state = { active: false, enabled: false, calls: [] };
  const run = (cmd, args) => {
    state.calls.push([cmd, ...args]);
    const action = args[args.length - 1];
    if (args.includes('--user')) {
      if (args.includes('is-active')) return { status: state.active ? 0 : 3, stdout: (state.active ? 'active' : 'inactive') + '\n', stderr: '' };
      if (args.includes('is-enabled')) return { status: state.enabled ? 0 : 1, stdout: (state.enabled ? 'enabled' : 'disabled') + '\n', stderr: '' };
      if (args.includes('enable')) state.enabled = true;
      if (args.includes('disable')) state.enabled = false;
      if (args.includes('start') || args.includes('restart')) state.active = true;
      if (args.includes('stop')) state.active = false;
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { state, run };
}

function createZip(dir, files) {
  const source = path.join(dir, 'zip-src');
  fs.mkdirSync(source, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(source, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  const zip = path.join(dir, 'fake-engine.zip');
  const r = spawnSync('zip', ['-q', '-r', zip, '.'], { cwd: source, encoding: 'utf8' });
  if (r.status === 0) return zip;
  const py = spawnSync('python3', ['-c', `
import os, sys, zipfile
root, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for base, _dirs, names in os.walk(root):
        for name in names:
            full = os.path.join(base, name)
            z.write(full, os.path.relpath(full, root))
`, source, zip], { encoding: 'utf8' });
  assert.equal(py.status, 0, `zip creation failed: ${r.stderr || py.stderr}`);
  return zip;
}

describe('Headless daemon', () => {
  test('starts without Electron, serves health/RPC, writes discovery, and shuts down cleanly', async () => {
    const dataDir = tmpDir('daemon');
    const sys = fakeSystemctl();
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      monitor: false,
      refreshLibrary: false,
      logger: quietLogger(),
      systemdRun: sys.run,
      appVersion: '1.2.2'
    });
    try {
      assert.ok(daemon.port > 0);
      const healthRes = await fetch(`${daemon.url}/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.service, 'black-mirror');
      assert.equal(health.pid, process.pid);
      assert.equal(health.dataDir, dataDir);

      const discovery = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon.json'), 'utf8'));
      assert.match(discovery.token, /^[A-Za-z0-9_-]{32,}$/);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(path.join(dataDir, 'daemon.json')).mode & 0o777, 0o600);
      }
      const rpcHeaders = { 'content-type': 'application/json', authorization: `Bearer ${discovery.token}` };

      const cfgRes = await fetch(daemon.rpcUrl, {
        method: 'POST',
        headers: rpcHeaders,
        body: JSON.stringify({ method: 'config:get', args: [] })
      });
      const cfg = await cfgRes.json();
      assert.equal(cfg.ok, true);
      assert.equal(cfg.data.daemon.port, 8788);

      const status = await (await fetch(daemon.rpcUrl, {
        method: 'POST',
        headers: rpcHeaders,
        body: JSON.stringify({ method: 'daemon:status', args: [] })
      })).json();
      assert.equal(status.ok, true);
      assert.equal(status.data.attached, true);
      assert.equal(status.data.mode, 'daemon');
      assert.equal(status.data.daemon.pid, process.pid);

      assert.equal(discovery.port, daemon.port);
      assert.equal(discovery.rpcPath, '/api/bm');
      assert.ok(discovery.token);
      assert.equal(status.data.daemon.token, undefined, 'token is not exposed in daemon status responses');

      const client = await DaemonClient.discover(dataDir);
      assert.ok(client, 'electron main can discover the daemon');
      assert.equal(client.baseUrl, daemon.url);
      const listed = await client.call('servers:list', []);
      assert.deepEqual(listed, []);
      client.close();

      const bad = await fetch(daemon.rpcUrl, { method: 'POST', headers: rpcHeaders, body: '{not-json' });
      assert.equal(bad.status, 400);
    } finally {
      await daemon.stop();
    }

    assert.equal(fs.existsSync(path.join(dataDir, 'daemon.json')), false, 'discovery removed on shutdown');
    assert.equal(await DaemonClient.discover(dataDir), null);
    await assert.rejects(fetch(`${daemon.url}/health`));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('daemon RPC rejects missing/wrong tokens before dispatch (regression)', async () => {
    const dataDir = tmpDir('daemon-auth');
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      monitor: false,
      refreshLibrary: false,
      logger: quietLogger(),
      systemdRun: fakeSystemctl().run,
      appVersion: '1.2.2'
    });
    try {
      const discovery = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon.json'), 'utf8'));
      const body = JSON.stringify({ method: 'config:set', args: ['daemon.port', 65001] });

      const missing = await fetch(daemon.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.equal(missing.status, 401);
      assert.equal((await missing.json()).code, 'unauthorized');

      const wrong = await fetch(daemon.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' }, body });
      assert.equal(wrong.status, 401);
      assert.equal((await wrong.json()).code, 'unauthorized');

      const authHeaders = { 'content-type': 'application/json', authorization: `Bearer ${discovery.token}` };
      const cfg = await (await fetch(daemon.rpcUrl, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ method: 'config:get', args: [] })
      })).json();
      assert.equal(cfg.ok, true);
      assert.equal(cfg.data.daemon.port, 8788, 'unauthorized RPC did not dispatch config:set');

      const client = await DaemonClient.discover(dataDir);
      assert.ok(client);
      assert.equal((await client.call('daemon:status', [])).mode, 'daemon');
      client.close();
    } finally {
      await daemon.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('parseArgs handles CLI flags', () => {
    const a = parseArgs(['--host', '0.0.0.0', '--port=9001', '--data-dir', '/tmp/x', '--no-monitor', '--service', 'status']);
    assert.equal(a.host, '0.0.0.0');
    assert.equal(a.port, 9001);
    assert.equal(a.dataDir, '/tmp/x');
    assert.equal(a.monitor, false);
    assert.equal(a.service, 'status');
    assert.throws(() => parseArgs(['--port', '99999']), /Invalid --port/);
  });
});

describe('systemd user service management', () => {
  test('renders the unit template and runs install/enable/start/stop through systemctl --user', () => {
    const dir = tmpDir('service');
    const unitDir = path.join(dir, 'systemd');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const appRoot = path.join(__dirname, '..');
    const fake = fakeSystemctl();
    const svc = new DaemonService({
      platform: 'linux',
      appRoot,
      dataDir,
      unitDir,
      nodePath: '/usr/bin/node',
      host: '127.0.0.1',
      port: 8788,
      run: fake.run
    });
    assert.equal(svc.unitFile, path.join(unitDir, SERVICE_NAME));
    assert.equal(svc.status().supported, true);
    assert.equal(svc.status().installed, false);

    const installed = svc.action('install');
    assert.equal(installed.ok, true);
    assert.equal(fs.existsSync(svc.unitFile), true);
    const unit = fs.readFileSync(svc.unitFile, 'utf8');
    assert.match(unit, /ExecStart="\/usr\/bin\/node" ".*main\/daemon\.js" --host "127\.0\.0\.1" --port 8788/);
    assert.match(unit, /WantedBy=default\.target/);
    assert.match(unit, /Environment="BLACK_MIRROR_DATA_DIR=/);
    assert.ok(!/@[A-Z_]+@/.test(unit), 'all template placeholders replaced');
    assert.ok(fake.state.calls.some(c => c.includes('daemon-reload')));
    assert.equal(svc.status().installed, true);

    fake.state.calls.length = 0;
    assert.equal(svc.action('enable').ok, true);
    assert.equal(fake.state.enabled, true);
    assert.ok(fake.state.calls.some(c => c.join(' ').includes('enable ' + SERVICE_NAME)));
    assert.equal(svc.action('start').ok, true);
    assert.equal(fake.state.active, true);
    assert.ok(fake.state.calls.some(c => c.join(' ').includes('start ' + SERVICE_NAME)));
    assert.equal(svc.action('stop').ok, true);
    assert.equal(fake.state.active, false);

    const status = svc.status();
    assert.equal(status.enabled, true);
    assert.equal(status.active, false);

    const template = fs.readFileSync(path.join(appRoot, 'packaging', 'black-mirror.service'), 'utf8');
    assert.match(template, /@APP_ROOT@/);
    assert.match(template, /@NODE@/);

    const nonLinux = new DaemonService({ platform: 'win32', run: fake.run });
    assert.equal(nonLinux.status().supported, false);
    assert.throws(() => nonLinux.action('start'), /Linux/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Versioned engine retention, rollback and custom binaries', () => {
  test('rollback activates the previous known-good version and keeps its directory', async () => {
    const dir = tmpDir('rollback');
    const reg = new EngineRegistry(dir, quietLogger(), { osFilter: false });
    const d1 = path.join(dir, 'engines', 'llamacpp-vulkan', 'b100');
    const d2 = path.join(dir, 'engines', 'llamacpp-vulkan', 'b200');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    fs.writeFileSync(path.join(d1, 'llama-server'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(d2, 'llama-server'), '#!/bin/sh\n');
    reg.registerVersion('llamacpp-vulkan', 'b100', d1, { activate: true });
    reg.registerVersion('llamacpp-vulkan', 'b200', d2, { activate: true });
    assert.equal(reg.state('llamacpp-vulkan').activeTag, 'b200');
    assert.equal(reg.state('llamacpp-vulkan').previousGoodTag, 'b100');

    const statusBefore = (await reg.status()).find(s => s.id === 'llamacpp-vulkan');
    assert.equal(statusBefore.previousGoodTag, 'b100');
    assert.equal(statusBefore.canRollback, true);
    assert.equal(statusBefore.versions.find(v => v.tag === 'b100').previousGood, true);

    const r = reg.rollback('llamacpp-vulkan');
    assert.equal(r.from, 'b200');
    assert.equal(r.to, 'b100');
    assert.equal(reg.state('llamacpp-vulkan').activeTag, 'b100');
    assert.equal(reg.activeVersionDir('llamacpp-vulkan'), d1);
    assert.equal(fs.existsSync(d1), true);
    assert.equal(fs.existsSync(d2), true, 'previous version directory stays on disk');

    assert.throws(() => reg.rollback('llamacpp-cpu'), /No previous installed version/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('installer keeps both versioned subdirectories across updates', async () => {
    const dir = tmpDir('installer');
    const zipDir = tmpDir('zip');
    const zip = createZip(zipDir, {
      'llama-server': fakeExecutable({ platform: 'linux' }),
      'llama-server.exe': fakeExecutable({ platform: 'win32' })
    });
    const descDir = path.join(dir, 'desc');
    fs.mkdirSync(descDir, { recursive: true });
    const descriptor = {
      id: 'llamacpp-vulkan',
      family: 'llama.cpp',
      displayName: 'Vulkan test',
      acceleration: 'gpu-vulkan',
      os: [process.platform],
      serverBinary: 'llama-server',
      api: 'openai',
      install: {
        type: 'github-release-zip',
        repo: 'ggml-org/llama.cpp',
        assetTemplate: 'llama-{tag}-bin-linux-x64.zip',
        checksumTemplate: 'http://local/SHA256SUMS-{tag}.txt'
      },
      versionProbe: { type: 'cli', args: ['--version'], regex: 'version:\\s*(\\d+)' },
      readyProbe: { type: 'http', path: '/health' },
      defaultPort: 8082,
      defaultBind: '127.0.0.1'
    };
    fs.writeFileSync(path.join(descDir, 'vulkan.json'), JSON.stringify(descriptor));
    const crypto = require('crypto');
    const zipDigest = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    const fetchImpl = async (url, init = {}) => {
      if (url.includes('SHA256SUMS-')) {
        const tag = (url.match(/SHA256SUMS-(.*)\.txt/) || [])[1] || 'b200';
        return { ok: true, status: 200, text: async () => `${zipDigest}  llama-${tag}-bin-linux-x64.zip\n` };
      }
      if (init && (init.method === 'HEAD' || init.method === 'head')) return { ok: true, status: 200 };
      const data = fs.readFileSync(zip);
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(data.length)]]),
        body: Readable.toWeb(Readable.from(data))
      };
    };
    const reg = new EngineRegistry(dir, quietLogger(), { builtinDir: descDir, osFilter: process.platform, fetchImpl });
    const installer = new EngineInstaller(reg, quietLogger(), { fetchImpl });

    const first = await installer.install('llamacpp-vulkan', { tag: 'b200' });
    const second = await installer.install('llamacpp-vulkan', { tag: 'b300' });
    assert.equal(first.tag, 'b200');
    assert.equal(second.tag, 'b300');
    assert.ok(fs.existsSync(first.dir));
    assert.ok(fs.existsSync(second.dir));
    assert.equal(reg.state('llamacpp-vulkan').versions.length, 2);
    assert.equal(reg.state('llamacpp-vulkan').activeTag, 'b300');
    assert.equal(reg.state('llamacpp-vulkan').previousGoodTag, 'b200');

    const r = reg.rollback('llamacpp-vulkan');
    assert.equal(r.to, 'b200');
    assert.equal(reg.activeVersionDir('llamacpp-vulkan'), first.dir);
    assert.ok(fs.existsSync(first.dir), 'rollback target directory is still present');
    assert.ok(fs.existsSync(second.dir), 'rolled-forward version remains available');

    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(zipDir, { recursive: true, force: true });
  });

  test('custom binary registration stores label/flags and feeds adapter launch args', async () => {
    const dir = tmpDir('custom');
    const reg = new EngineRegistry(dir, quietLogger(), { osFilter: false });
    const exe = path.join(dir, 'my-llama-server');
    fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(exe, 0o755);

    const st = reg.registerCustomBinary('llamacpp-cpu', {
      path: exe,
      label: 'My CUDA 11 build',
      defaultFlags: '--flash-attn --n-gpu-layers 20 --alias "my server"'
    });
    assert.equal(st.customPath, path.resolve(exe));
    assert.equal(st.customBinary.label, 'My CUDA 11 build');
    assert.equal(st.customBinary.defaultFlags, '--flash-attn --n-gpu-layers 20 --alias "my server"');

    const status = (await reg.status()).find(s => s.id === 'llamacpp-cpu');
    assert.equal(status.installed, true);
    assert.equal(status.customLabel, 'My CUDA 11 build');
    assert.equal(status.customBinary.path, path.resolve(exe));
    assert.equal(status.customDefaultFlags, '--flash-attn --n-gpu-layers 20 --alias "my server"');

    const adapter = reg.adapter('llamacpp-cpu');
    assert.equal(adapter.executablePath(), path.resolve(exe));
    const args = adapter.buildServerArgs('/models/test.gguf', { contextLength: 4096, gpuLayers: 8 }, { port: 8081, bind: '127.0.0.1' });
    assert.ok(args.includes('--flash-attn'));
    assert.equal(args[args.indexOf('--alias') + 1], 'my server');
    assert.equal(args.filter(a => a === '--n-gpu-layers').length, 2, 'default plus explicit profile flag');
    assert.equal(args.lastIndexOf('--n-gpu-layers') > args.indexOf('--flash-attn'), true);
    assert.equal(args[args.lastIndexOf('--n-gpu-layers') + 1], '8', 'explicit profile flag follows and overrides defaults');
    assert.deepEqual(splitArgs('--alias "my server" --flag'), ['--alias', 'my server', '--flag']);

    // Activating an installed version clears the custom binary override.
    const verDir = path.join(dir, 'engines', 'llamacpp-cpu', 'b1');
    fs.mkdirSync(verDir, { recursive: true });
    reg.registerVersion('llamacpp-cpu', 'b1', verDir, { activate: true });
    reg.setActiveVersion('llamacpp-cpu', 'b1');
    assert.equal(reg.state('llamacpp-cpu').customPath, null);
    assert.equal(reg.state('llamacpp-cpu').customBinary, null);

    assert.throws(() => reg.registerCustomBinary('llamacpp-cpu', { path: path.join(dir, 'missing') }), /not found/);
    const notExec = path.join(dir, 'not-exec');
    fs.writeFileSync(notExec, 'x');
    fs.chmodSync(notExec, 0o644);
    if (process.platform !== 'win32') {
      assert.throws(() => reg.registerCustomBinary('llamacpp-cpu', { path: notExec }), /not executable/);
    }

    const adapter2 = new LlamaCppAdapter({ id: 'llamacpp-cpu', serverBinary: 'llama-server' }, { customDefaultFlags: '--flash-attn' });
    const args2 = adapter2.buildServerArgs('/m/x.gguf', { contextLength: 2048 }, { port: 1, bind: '127.0.0.1' });
    assert.ok(args2.includes('--flash-attn'));

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
