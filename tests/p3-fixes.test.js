'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { JsonStore } = require('../main/core/store');
const { GgufDownloader } = require('../main/models/downloader');
const { parseArgs } = require('../main/daemon');
const { DaemonClient } = require('../main/daemon-client');
const { McpManager } = require('../main/mcp/manager');
const { OpenAIGateway } = require('../main/server/openai-gateway');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-p3-${name}-`));
}

describe('P3 store temp file cleanup (regression)', () => {
  test('a failed save removes its temp file and keeps the old data', () => {
    const dir = tmpDir('store');
    const file = path.join(dir, 'data.json');
    const store = new JsonStore(file, { value: 1 });
    try {
      store.save();
      const before = fs.readFileSync(file, 'utf8');
      const realRename = fs.renameSync;
      fs.renameSync = () => { throw new Error('rename failed'); };
      try {
        assert.throws(() => store.set('value', 2), /rename failed/);
      } finally {
        fs.renameSync = realRename;
      }
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P3 downloader validation order (regression)', () => {
  test('a bad URL or filename does not create the destination folder', () => {
    const dir = tmpDir('download');
    const destination = path.join(dir, 'new-folder');
    const dl = new GgufDownloader(dir, quietLogger, {
      fetchImpl: async () => { throw new Error('must not fetch'); }
    });
    try {
      assert.throws(
        () => dl.start({ destinationDir: destination, fileName: 'model.gguf', url: 'ftp://bad/model.gguf' }),
        e => e.code === 'bad-url'
      );
      assert.equal(fs.existsSync(destination), false);
      assert.throws(
        () => dl.start({ destinationDir: destination, fileName: 'model.txt', url: 'https://hf.test/model.gguf' }),
        e => e.code === 'bad-file'
      );
      assert.equal(fs.existsSync(destination), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P3 daemon CLI parsing (regression)', () => {
  test('--service requires a real action', () => {
    assert.throws(() => parseArgs(['--service']), /--service needs an action/);
    assert.throws(() => parseArgs(['--service', '--port', '1']), /--service needs an action/);
    assert.throws(() => parseArgs(['--service=']), /--service needs an action/);
  });
});

describe('P3 daemon event listener errors (regression)', () => {
  test('an async listener rejection does not stop polling', async () => {
    let polls = 0;
    const client = new DaemonClient({ port: 1 }, {
      pollMs: 5,
      fetchImpl: async () => {
        polls++;
        return {
          ok: true,
          json: async () => ({
            ok: true,
            data: { events: polls === 1 ? [{ channel: 'test' }] : [] }
          })
        };
      }
    });
    const seen = [];
    const stop = client.startEvents(async ev => {
      seen.push(ev);
      throw new Error('listener failure');
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 40));
    } finally {
      stop();
    }
    assert.ok(seen.length >= 1, 'the event was delivered');
    assert.ok(polls >= 2, 'polling continued after the listener rejected');
  });
});

describe('P3 MCP approval validation (regression)', () => {
  test('an unknown tool cannot be approved after discovery', async () => {
    const mgr = new McpManager({}, quietLogger);
    mgr._initialized = true;
    await assert.rejects(
      () => mgr.setApproval('missing__tool', true),
      /Unknown MCP tool/
    );
    mgr.toolMap.set('known__tool', {});
    const approvals = await mgr.setApproval('known__tool', true);
    assert.equal(approvals['known__tool'], true);
  });
});

describe('P3 gateway declared body size (regression)', () => {
  test('an oversized Content-Length is rejected before reading', async () => {
    const gw = new OpenAIGateway({});
    const req = {
      headers: { 'content-length': String(64 * 1024 * 1024 + 1) },
      async *[Symbol.asyncIterator]() { /* no body needed */ }
    };
    await assert.rejects(
      () => gw._readJsonBody(req),
      e => e.status === 413 && e.code === 'request_too_large'
    );
  });
});
