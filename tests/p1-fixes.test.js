'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Readable } = require('stream');

const { GgufDownloader } = require('../main/models/downloader');
const { Config } = require('../main/core/config');
const { OpenAIGateway } = require('../main/server/openai-gateway');
const { EngineInstaller, safeSegment } = require('../main/engines/installer');
const { validateArchive } = require('../main/engines/archive');
const { buildZip } = require('./helpers/archive-builder');
const { DaemonService } = require('../main/daemon-service');

const ROOT = path.join(__dirname, '..');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-p1-${name}-`));
}

function makeInstaller(dir, fetchImpl, opts = {}, desc = {}) {
  const enginesDir = path.join(dir, 'engines');
  fs.mkdirSync(enginesDir, { recursive: true });
  const states = new Map();
  const reg = {
    enginesDir,
    descriptor: id => ({ id, family: 'llama.cpp', install: {}, ...desc }),
    state(id) {
      let s = states.get(id);
      if (!s) {
        s = { customPath: null, versions: [], activeTag: null, previousGoodTag: null, settings: {} };
        states.set(id, s);
      }
      return s;
    },
    registerVersion(id, tag, d, o = {}) {
      const s = reg.state(id);
      if (!s.versions.find(v => v.tag === tag)) s.versions.push({ tag, dir: d, label: o.label || tag });
      if (o.activate) s.activeTag = tag;
      return s;
    },
    removeVersion(id, tag) {
      const s = reg.state(id);
      s.versions = s.versions.filter(v => v.tag !== tag);
      return s;
    }
  };
  const logs = [];
  const logger = {
    info: (...a) => logs.push(a.join(' ')),
    warn: (...a) => logs.push(a.join(' ')),
    error: (...a) => logs.push(a.join(' ')),
    debug() {}
  };
  const ctorOpts = { ...opts, ...(fetchImpl ? { fetchImpl } : {}) };
  return { installer: new EngineInstaller(reg, logger, ctorOpts), reg, logs, enginesDir };
}

describe('P1 downloader data safety (regression)', () => {
  test('refuses to overwrite an existing model file and does not start a transfer', async () => {
    const dir = tmpDir('dest');
    const dest = path.join(dir, 'model.gguf');
    fs.writeFileSync(dest, 'EXISTING MODEL');
    let fetched = false;
    const dl = new GgufDownloader(dir, quietLogger, {
      progressIntervalMs: 0,
      fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); }
    });
    try {
      await assert.rejects(
        () => dl.download({ fileName: 'model.gguf', url: 'https://hf.test/model.gguf', destinationDir: dir, sizeBytes: 4 }),
        e => e.code === 'dest-exists' && /not overwritten/.test(e.message)
      );
      assert.equal(fetched, false, 'no network request was made');
      assert.equal(fs.readFileSync(dest, 'utf8'), 'EXISTING MODEL');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a file that appears during transfer is not overwritten', async () => {
    const dir = tmpDir('dest-race');
    const dest = path.join(dir, 'model.gguf');
    const content = Buffer.from('GGUF'.repeat(50));
    const fetchImpl = async () => {
      fs.writeFileSync(dest, 'APPEARED DURING TRANSFER');
      return { ok: true, status: 200, headers: { 'content-length': String(content.length) }, body: content };
    };
    const dl = new GgufDownloader(dir, quietLogger, { fetchImpl, progressIntervalMs: 0 });
    try {
      const rec = await dl.download({
        fileName: 'model.gguf', url: 'https://hf.test/model.gguf',
        destinationDir: dir, sizeBytes: content.length
      });
      assert.equal(rec.status, 'error');
      assert.equal(rec.errorCode, 'dest-exists');
      assert.equal(fs.readFileSync(dest, 'utf8'), 'APPEARED DURING TRANSFER');
      assert.equal(fs.existsSync(path.join(dir, 'model.gguf.part')), false, 'temporary part removed on conflict');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a truncated download is rejected instead of marked complete', async () => {
    const dir = tmpDir('truncated');
    const content = Buffer.from('abc');
    const dl = new GgufDownloader(dir, quietLogger, {
      progressIntervalMs: 0,
      fetchImpl: async () => ({
        ok: true, status: 200,
        headers: { 'content-length': '10' },
        body: content
      })
    });
    try {
      const rec = await dl.download({
        fileName: 'short.gguf', url: 'https://hf.test/short.gguf',
        destinationDir: dir, sizeBytes: 10
      });
      assert.equal(rec.status, 'error');
      assert.equal(rec.errorCode, 'truncated');
      assert.match(rec.error, /Download incomplete: expected 10 bytes, got 3/);
      assert.equal(fs.existsSync(path.join(dir, 'short.gguf')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P1 gateway bind and Host security (regression)', () => {
  const emptyController = () => ({
    list: () => [], listRemotes: () => [],
    start: async () => { throw new Error('no start expected'); },
    stop: async () => ({ confirmed: true })
  });
  const minimalRegistry = () => ({
    status: async () => [],
    descriptor: () => ({ id: 'x', family: 'llama.cpp' }),
    adapter: () => ({ listModels: async () => [] }),
    hardwareInfo: () => ({})
  });
  const emptyLibrary = () => ({
    list: () => [], get: () => null, getProfile: () => null, mmprojForModel: () => []
  });

  test('non-loopback bind requires an API key; clearing the key is refused', async () => {
    const dir = tmpDir('gateway-lan');
    const cfg = new Config(dir);
    cfg.set('gateway.bind', '0.0.0.0');
    cfg.set('gateway.port', 0);
    cfg.set('gateway.apiKey', null);
    const gw = new OpenAIGateway({
      controller: emptyController(), registry: minimalRegistry(), library: emptyLibrary(),
      config: cfg, logger: quietLogger
    });
    try {
      await assert.rejects(
        () => gw.start(),
        e => e.code === 'auth_required' && /requires a Bearer API key/.test(e.message)
      );
      assert.equal(gw.status().running, false);
      assert.match(gw.status().error, /requires a Bearer API key/);

      const key = gw.generateApiKey();
      assert.ok(key && key.startsWith('bm-'));
      assert.throws(() => gw.clearApiKey(), e => e.code === 'auth_required');
      assert.equal(cfg.get('gateway.apiKey'), key, 'key stays set while bind is non-loopback');

      const st = await gw.start();
      assert.equal(st.running, true);
      assert.equal(st.authEnabled, true);
      await gw.stop();
    } finally {
      await gw.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loopback gateway rejects non-loopback Host headers (DNS rebinding)', async () => {
    const dir = tmpDir('gateway-host');
    const cfg = new Config(dir);
    cfg.set('gateway.port', 0);
    cfg.set('gateway.apiKey', null);
    const gw = new OpenAIGateway({
      controller: emptyController(), registry: minimalRegistry(), library: emptyLibrary(),
      config: cfg, logger: quietLogger
    });
    try {
      const { port } = await gw.start();
      const rawRequest = host => new Promise((resolve, reject) => {
        const r = http.request({
          host: '127.0.0.1', port, path: '/health', method: 'GET',
          headers: { Host: `${host}:${port}` }
        }, res => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', d => { body += d; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        r.on('error', reject);
        r.end();
      });
      const normal = await rawRequest('127.0.0.1');
      assert.equal(normal.status, 200);
      const local = await rawRequest('localhost');
      assert.equal(local.status, 200);
      const rebind = await rawRequest('evil.example');
      assert.equal(rebind.status, 403);
      assert.match(rebind.body, /invalid_host/);
    } finally {
      await gw.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P1 installer path and timeout safety (regression)', () => {
  test('safeSegment accepts normal tags and rejects traversal paths', () => {
    assert.equal(safeSegment('b12670', 'version tag'), 'b12670');
    assert.equal(safeSegment('v1.2.3-rc1', 'version tag'), 'v1.2.3-rc1');
    for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'v1..2', ' tag']) {
      assert.throws(() => safeSegment(bad, 'version tag'), e => e.code === 'unsafe-path');
    }
  });

  test('install refuses unsafe engine ids and explicit tags before writing', async () => {
    const dir = tmpDir('safe-install');
    const { installer } = makeInstaller(dir, async () => ({ ok: true, text: async () => '', json: async () => ({}) }));
    try {
      await assert.rejects(() => installer.install('x', { tag: '../escape' }), e => e.code === 'unsafe-path');
      await assert.rejects(() => installer.install('../evil', { tag: 'v1' }), e => e.code === 'unsafe-path');
      assert.equal(fs.existsSync(path.join(dir, 'escape')), false);
      assert.equal(fs.existsSync(path.join(dir, 'evil')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('uninstall refuses a directory outside engines/ or sharing its name prefix', () => {
    const dir = tmpDir('uninstall');
    const enginesDir = path.join(dir, 'engines');
    const sibling = path.join(dir, 'engines-other', 'v1');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'KEEP');
    const { installer, reg } = makeInstaller(dir, async () => ({ ok: true }));
    try {
      reg.state('x').versions.push({ tag: 'v1', dir: sibling });
      assert.throws(() => installer.uninstall('x', 'v1'), e => e.code === 'safety');
      assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'KEEP');
      reg.state('y').versions.push({ tag: 'v1', dir: enginesDir });
      assert.throws(() => installer.uninstall('y', 'v1'), e => e.code === 'safety');
      assert.equal(fs.existsSync(enginesDir), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('download-run-installer warns with the engine id and finishes on Linux', async () => {
    if (process.platform === 'win32') return; // Windows launches the downloaded installer
    const dir = tmpDir('run-installer');
    const payload = Buffer.from('fake installer binary');
    const desc = {
      id: 'ollama', family: 'ollama', serverBinary: 'ollama',
      install: { type: 'download-run-installer', url: 'https://example.test/OllamaSetup.exe' }
    };
    const { installer, logs, enginesDir } = makeInstaller(dir, async () => ({
      ok: true, status: 200, headers: { 'content-length': String(payload.length) },
      body: Readable.toWeb(Readable.from(payload))
    }), {}, desc);
    try {
      const res = await installer.install('ollama', { tag: 'v1' });
      assert.equal(res.needsManualInstall, true);
      assert.ok(fs.existsSync(path.join(enginesDir, 'ollama', 'installer.exe')));
      assert.ok(logs.some(l => /no checksum source declared for ollama/.test(l)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('failed partial download removes its .part file and leaves no archive behind', async () => {
    const dir = tmpDir('partial-download');
    const content = Buffer.from('abc');
    const { installer } = makeInstaller(dir, async () => ({
      ok: true, status: 200,
      headers: new Map([['content-length', '10']]),
      body: Readable.toWeb(Readable.from(content))
    }));
    const dest = path.join(dir, 'archive.zip');
    try {
      await assert.rejects(
        () => installer.download('https://example.test/archive.zip', dest),
        e => e.code === 'network' && /Download incomplete/.test(e.message)
      );
      assert.equal(fs.existsSync(dest), false);
      assert.equal(fs.existsSync(dest + '.part'), false, 'partial .part file is removed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('download-run-installer removes the downloaded installer when checksum verification fails', async () => {
    const dir = tmpDir('installer-cleanup');
    const payload = Buffer.from('fake installer binary');
    const desc = {
      id: 'ollama', family: 'ollama', serverBinary: 'ollama',
      install: { type: 'download-run-installer', url: 'https://example.test/OllamaSetup.exe', repo: 'example/ollama' }
    };
    const { installer, enginesDir } = makeInstaller(dir, async url => {
      if (String(url).includes('api.github.com')) {
        return { ok: true, status: 200, json: async () => ({ assets: [] }) };
      }
      return {
        ok: true, status: 200,
        headers: { 'content-length': String(payload.length) },
        body: Readable.toWeb(Readable.from(payload))
      };
    }, {}, desc);
    try {
      await assert.rejects(() => installer.install('ollama', { tag: 'v1' }), /does not list/);
      assert.equal(fs.existsSync(path.join(enginesDir, 'ollama', 'installer.exe')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('zip validation rejects a local header name that differs from the central directory', async () => {
    const dir = tmpDir('zip-local-header');
    try {
      const buf = Buffer.from(buildZip([{ name: 'safe.txt', data: 'ok' }]));
      // Local header name is the 8 bytes at offset 30; central stays safe.txt.
      buf.write('../evil!', 30, 8, 'utf8');
      const file = path.join(dir, 'mismatch.zip');
      fs.writeFileSync(file, buf);
      await assert.rejects(() => validateArchive(file), /path traversal|local header name/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('download honours a timeout with native fetch instead of hanging', async () => {
    const dir = tmpDir('timeout');
    const srv = http.createServer(() => { /* never respond */ });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const { installer } = makeInstaller(dir, null, { downloadTimeoutMs: 120 });
    try {
      const started = Date.now();
      await assert.rejects(
        () => installer.download(`http://127.0.0.1:${port}/hang.zip`, path.join(dir, 'hang.zip')),
        e => e.code === 'network' && /aborted|timeout/i.test(e.message)
      );
      assert.ok(Date.now() - started < 3000, 'timed out promptly');
    } finally {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await new Promise(r => srv.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P1 systemd unit safety (regression)', () => {
  test('quotes paths with spaces and rejects control characters', () => {
    const dir = tmpDir('service-space');
    const dataDir = path.join(dir, 'My Data');
    const svc = new DaemonService({
      platform: 'linux', appRoot: ROOT, dataDir,
      unitDir: path.join(dir, 'systemd'), nodePath: '/usr/bin/node',
      host: '127.0.0.1', port: 8788, run: () => ({ status: 0, stdout: '', stderr: '' })
    });
    try {
      const unit = svc.unitText();
      assert.ok(unit.includes(`WorkingDirectory="${ROOT}"`));
      assert.ok(unit.includes(`Environment="BLACK_MIRROR_DATA_DIR=${dataDir}"`));
      assert.ok(unit.includes(`Environment="BLACK_MIRROR_APP_ROOT=${ROOT}"`));
      assert.ok(unit.includes(`ExecStart="/usr/bin/node" "${ROOT}/main/daemon.js" --host "127.0.0.1" --port 8788`));

      const bad = new DaemonService({
        platform: 'linux', appRoot: ROOT, dataDir: path.join(dir, 'bad\n[Service]'),
        unitDir: path.join(dir, 'systemd'), nodePath: '/usr/bin/node',
        host: '127.0.0.1', port: 8788, run: () => ({ status: 0, stdout: '', stderr: '' })
      });
      assert.throws(() => bad.unitText(), /control characters/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
