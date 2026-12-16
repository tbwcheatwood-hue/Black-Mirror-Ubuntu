'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { Config } = require('../main/core/config');
const { Conversations } = require('../main/core/conversations');
const { DaemonClient } = require('../main/daemon-client');
const { isLocalAddress } = require('../main/daemon');
const { StdioTransport, HttpTransport } = require('../main/mcp/transports');
const { OpenAIGateway } = require('../main/server/openai-gateway');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-p2-${name}-`));
}

describe('P2 MCP transport limits (regression)', () => {
  test('stdio transport stops on an oversized message', async () => {
    const transport = new StdioTransport({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(200000))'],
      maxBufferBytes: 1024
    });
    const error = new Promise(resolve => transport.once('protocol-error', resolve));
    try {
      await transport.start();
      const err = await error;
      assert.match(err.message, /exceeds 1024 bytes/);
    } finally {
      await transport.close();
    }
  });

  test('HTTP transport rejects an oversized response', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: 'x'.repeat(200000) } }));
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const transport = new HttpTransport({
      url: `http://127.0.0.1:${port}/mcp`,
      maxResponseBytes: 1024
    });
    try {
      await assert.rejects(
        () => transport.request('initialize', {}),
        e => /exceeds 1024 bytes/.test(e.message)
      );
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });
});

describe('P2 daemon client timeout (regression)', () => {
  test('an RPC call can time out instead of hanging forever', async () => {
    const client = new DaemonClient({ port: 1, token: 'test' }, {
      rpcTimeoutMs: 25,
      fetchImpl: (url, init) => new Promise((resolve, reject) => {
        if (!init.signal) return;
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      })
    });
    await assert.rejects(
      () => client.call('slow:method', []),
      e => e.code === 'timeout' && /timed out after 25ms/.test(e.message)
    );
  });
});

describe('P2 daemon health disclosure (regression)', () => {
  test('only loopback callers are treated as local', () => {
    assert.equal(isLocalAddress('127.0.0.1'), true);
    assert.equal(isLocalAddress('::1'), true);
    assert.equal(isLocalAddress('::ffff:127.0.0.1'), true);
    assert.equal(isLocalAddress('192.168.1.20'), false);
    assert.equal(isLocalAddress('203.0.113.5'), false);
    assert.equal(isLocalAddress(''), false);
  });
});

describe('P2 conversation id safety (regression)', () => {
  test('invalid ids cannot alias or delete a real conversation', () => {
    const dir = tmpDir('conversation-id');
    const cs = new Conversations(dir, quietLogger);
    try {
      const conv = cs.create({ title: 'Keep me' });
      const file = path.join(dir, 'conversations', `conv-${conv.id}.json`);
      assert.equal(cs.get(`../${conv.id}`), null);
      assert.equal(cs.remove(`../${conv.id}`), false);
      assert.equal(fs.existsSync(file), true, 'the real conversation file is untouched');
      assert.equal(cs.remove(conv.id), true);
      assert.equal(fs.existsSync(file), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P2 gateway request content type (regression)', () => {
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

  test('POST routes reject non-JSON content types before reading the body', async () => {
    const dir = tmpDir('gateway-content-type');
    const cfg = new Config(dir);
    cfg.set('gateway.port', 0);
    cfg.set('gateway.apiKey', null);
    const gw = new OpenAIGateway({
      controller: emptyController(), registry: minimalRegistry(), library: emptyLibrary(),
      config: cfg, logger: quietLogger
    });
    try {
      const { port } = await gw.start();
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}'
      });
      assert.equal(res.status, 415);
      const body = await res.json();
      assert.equal(body.error.code, 'unsupported_media_type');
    } finally {
      await gw.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
