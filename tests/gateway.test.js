'use strict';
/**
 * Unified OpenAI-compatible gateway tests.
 * Covers model routing (managed, attached, engine-managed, remotes),
 * streaming/non-streaming passthrough, concurrent auto-load queueing,
 * configured timeout, idle eviction (global and per-server), bearer auth
 * and key rotation, and auto-loaded model swapping.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { Config } = require('../main/core/config');
const { OpenAIGateway } = require('../main/server/openai-gateway');

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bm-gateway-${tag}-`));
}

function makeConfig(dir, overrides = {}) {
  const cfg = new Config(dir);
  const base = {
    enabled: true,
    bind: '127.0.0.1',
    port: 0,
    apiKey: null,
    autoLoad: true,
    requestTimeoutMs: 3000,
    idleTtlSeconds: 0,
    swapOnLoad: false,
    ...overrides
  };
  for (const [k, v] of Object.entries(base)) cfg.set('gateway.' + k, v);
  return cfg;
}

/** Small OpenAI-shaped fake backend used as a running inference server. */
async function startBackend(name, opts = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (_) { /* keep raw */ }
      requests.push({ method: req.method, url: req.url, body, raw, auth: req.headers.authorization || null });
      const sendJson = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url === '/v1/models' && req.method === 'GET') {
        return sendJson(200, { object: 'list', data: [{ id: `${name}-served`, object: 'model' }] });
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        if (body && body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(`data: ${JSON.stringify({
            id: `chatcmpl-${name}`, object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: `from ${name}` } }]
          })}\n\n`);
          const finish = () => {
            res.write(`data: ${JSON.stringify({
              id: `chatcmpl-${name}`, object: 'chat.completion.chunk', choices: [],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
            })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          };
          if (opts.delayMs) setTimeout(finish, opts.delayMs); else finish();
          return;
        }
        return sendJson(200, {
          id: `chatcmpl-${name}`, object: 'chat.completion', model: body && body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: `from ${name}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        });
      }
      if (req.url === '/v1/completions' && req.method === 'POST') {
        return sendJson(200, {
          id: `cmpl-${name}`, object: 'text_completion', model: body && body.model,
          choices: [{ index: 0, text: `completion from ${name}`, finish_reason: 'stop' }]
        });
      }
      if (req.url === '/v1/embeddings' && req.method === 'POST') {
        return sendJson(200, {
          object: 'list', model: body && body.model,
          data: [{ object: 'embedding', index: 0, embedding: [0.25, 0.5, 0.75] }],
          usage: { prompt_tokens: 2, total_tokens: 2 }
        });
      }
      sendJson(404, { error: { message: `backend ${name}: not found`, type: 'invalid_request_error' } });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    name, server, port, requests,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise(resolve => {
        server.close(resolve);
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    }
  };
}

function serverRecord(overrides) {
  return {
    mode: 'managed', status: 'running', engineId: 'llamacpp-cpu', family: 'llama.cpp',
    params: {}, bind: '127.0.0.1', startedAt: Date.now(), idleTtlSeconds: null, ...overrides
  };
}

const defaultRegistry = () => ({
  status: async () => ([{
    id: 'llamacpp-cpu', family: 'llama.cpp', status: 'available', installed: true,
    acceleration: 'cpu', defaultPort: 8081, settings: {}, probedHelpFlags: {}
  }]),
  descriptor: () => ({ id: 'llamacpp-cpu', family: 'llama.cpp' }),
  adapter: () => ({ listModels: async () => [] }),
  hardwareInfo: () => ({ vulkan: 'unknown', cuda: 'unknown', rocm: 'unknown' })
});

const emptyLibrary = () => ({
  list: () => [],
  get: () => null,
  getProfile: () => null,
  mmprojForModel: () => []
});

function emptyController() {
  return {
    list: () => [],
    listRemotes: () => [],
    start: async () => { throw new Error('no start expected'); },
    stop: async id => ({ id, confirmed: true })
  };
}

async function req(port, method, endpoint, { headers = {}, body, token } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* SSE or non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

describe('Gateway configuration', () => {
  test('gateway defaults exist, persist and migrate older config files', () => {
    const dir = tmpDir('cfg');
    try {
      const cfg = new Config(dir);
      const g = cfg.gateway();
      assert.equal(g.enabled, true);
      assert.equal(g.port, 11435);
      assert.equal(g.bind, '127.0.0.1');
      assert.equal(g.apiKey, null);
      assert.equal(g.autoLoad, true);
      assert.equal(g.idleTtlSeconds, 600);
      cfg.set('gateway.port', 11999);
      assert.equal(new Config(dir).gateway().port, 11999);

      // Simulate an older config file with no gateway section.
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
        version: 1, params: { thinkingMode: 'on' }, network: { bind: '127.0.0.1', defaultPort: 8081 }
      }));
      const migrated = new Config(dir);
      assert.equal(migrated.gateway().port, 11435);
      assert.equal(migrated.get('gateway.autoLoad'), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Unified OpenAI gateway routing', () => {
  test('/v1/models and all OpenAI endpoints route by model ID to active backends', async () => {
    const dir = tmpDir('route');
    const llama = await startBackend('llama');
    const lm = await startBackend('lmstudio');
    const serverA = serverRecord({
      id: 'srv-a', engineId: 'llamacpp-cpu', family: 'llama.cpp', model: '/models/alpha.gguf',
      displayName: 'Alpha Model', baseUrl: llama.baseUrl, port: llama.port, bind: '127.0.0.1'
    });
    const serverB = serverRecord({
      id: 'srv-b', engineId: 'lmstudio', family: 'lmstudio', mode: 'attached', model: 'granite-3.2-8b',
      displayName: 'granite-3.2-8b', baseUrl: lm.baseUrl, port: lm.port, bind: '127.0.0.1'
    });
    const library = {
      list: () => [
        { path: '/models/alpha.gguf', fileName: 'alpha.gguf', name: 'Alpha Model', sizeBytes: 4e9, quant: 'Q4_K_M', ctxTrain: 8192, indexedAt: Date.now() },
        { path: '/models/beta.gguf', fileName: 'beta.gguf', name: 'Beta Unloaded', sizeBytes: 5e9, quant: 'Q8_0', ctxTrain: 16384, indexedAt: Date.now() }
      ],
      get: p => (p === '/models/alpha.gguf' ? { path: p, fileName: 'alpha.gguf', name: 'Alpha Model' } : null),
      getProfile: () => null,
      mmprojForModel: () => []
    };
    const controller = {
      list: () => [serverA, serverB],
      listRemotes: () => [],
      start: async () => { throw new Error('no auto-load expected in this test'); },
      stop: async id => ({ id, confirmed: true })
    };
    const cfg = makeConfig(dir, { autoLoad: false });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library, config: cfg, logger: silentLogger });
    try {
      const st = await gw.start();
      const port = st.port;
      assert.equal(st.running, true);
      assert.equal(st.baseUrl, `http://127.0.0.1:${port}/v1`);

      const models = await req(port, 'GET', '/v1/models');
      assert.equal(models.status, 200);
      const ids = models.json.data.map(m => m.id);
      assert.ok(ids.includes('/models/alpha.gguf'), 'running llama model listed');
      assert.ok(ids.includes('granite-3.2-8b'), 'attached LM Studio model listed');
      assert.ok(ids.includes('/models/beta.gguf'), 'unloaded library model listed');
      const betaEntry = models.json.data.find(m => m.id === '/models/beta.gguf');
      assert.equal(betaEntry.black_mirror.state, 'unloaded');
      const alphaEntry = models.json.data.find(m => m.id === '/models/alpha.gguf');
      assert.equal(alphaEntry.black_mirror.state, 'loaded');

      // Alias by basename routes to llama.cpp and rewrites model to its path.
      const chat = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: 'alpha.gguf', messages: [{ role: 'user', content: 'hi' }], stream: false }
      });
      assert.equal(chat.status, 200);
      assert.equal(chat.json.choices[0].message.content, 'from llama');
      assert.equal(llama.requests.at(-1).body.model, '/models/alpha.gguf');
      assert.equal(chat.headers.get('x-black-mirror-model'), '/models/alpha.gguf');

      // LM Studio attached model routes to its own backend.
      const chat2 = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: 'granite-3.2-8b', messages: [{ role: 'user', content: 'hi' }] }
      });
      assert.equal(chat2.status, 200);
      assert.equal(chat2.json.choices[0].message.content, 'from lmstudio');
      assert.equal(lm.requests.at(-1).body.model, 'granite-3.2-8b');

      // Streaming SSE passthrough.
      const stream = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: '/models/alpha.gguf', messages: [{ role: 'user', content: 'hi' }], stream: true }
      });
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get('content-type'), /text\/event-stream/);
      assert.match(stream.text, /from llama/);
      assert.match(stream.text, /data: \[DONE\]/);
      assert.equal(llama.requests.at(-1).body.stream, true);

      // /v1/completions and /v1/embeddings.
      const completion = await req(port, 'POST', '/v1/completions', {
        body: { model: 'Alpha Model', prompt: 'hello' }
      });
      assert.equal(completion.status, 200);
      assert.equal(completion.json.choices[0].text, 'completion from llama');
      assert.equal(llama.requests.at(-1).body.model, '/models/alpha.gguf');

      const embedding = await req(port, 'POST', '/v1/embeddings', {
        body: { model: 'granite-3.2-8b', input: 'hello' }
      });
      assert.equal(embedding.status, 200);
      assert.deepEqual(embedding.json.data[0].embedding, [0.25, 0.5, 0.75]);
      assert.equal(lm.requests.at(-1).url, '/v1/embeddings');
      assert.equal(lm.requests.at(-1).body.model, 'granite-3.2-8b');

      const missing = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: 'not-a-model', messages: [{ role: 'user', content: 'hi' }] }
      });
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, 'model_not_found');
    } finally {
      await gw.stop();
      await llama.close();
      await lm.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('active engine-managed server (Ollama/Lemonade) receives model requests', async () => {
    const dir = tmpDir('engine');
    const backend = await startBackend('ollama');
    const server = serverRecord({
      id: 'srv-ollama', engineId: 'ollama', family: 'ollama', model: null,
      displayName: 'Ollama', baseUrl: backend.baseUrl, port: backend.port
    });
    const controller = { list: () => [server], listRemotes: () => [], start: async () => { throw new Error('unexpected'); }, stop: async id => ({ id, confirmed: true }) };
    const registry = {
      ...defaultRegistry(),
      descriptor: () => ({ id: 'ollama', family: 'ollama' }),
      adapter: () => ({ listModels: async () => [{ id: 'qwen3:8b' }, { id: 'llama3.2:1b' }] })
    };
    const cfg = makeConfig(dir);
    const gw = new OpenAIGateway({ controller, registry, library: emptyLibrary(), config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const models = await req(port, 'GET', '/v1/models');
      assert.deepEqual(models.json.data.map(m => m.id).sort(), ['llama3.2:1b', 'qwen3:8b']);
      const chat = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: 'qwen3:8b', messages: [{ role: 'user', content: 'hi' }] }
      });
      assert.equal(chat.status, 200);
      assert.equal(chat.json.choices[0].message.content, 'from ollama');
      assert.equal(backend.requests.at(-1).body.model, 'qwen3:8b');
    } finally {
      await gw.stop();
      await backend.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gateway upstream authentication', () => {
  test('forwards a managed server API key as Bearer on upstream requests', async () => {
    const dir = tmpDir('upstream-auth');
    const backend = await startBackend('secured');
    const server = serverRecord({
      id: 'srv-secure', engineId: 'llamacpp-cpu', family: 'llama.cpp', model: '/models/secure.gguf',
      displayName: 'Secure Model', baseUrl: backend.baseUrl, port: backend.port,
      params: { apiKey: 'launch-key' }
    });
    const controller = { list: () => [server], listRemotes: () => [], start: async () => { throw new Error('unexpected'); }, stop: async id => ({ id, confirmed: true }) };
    const cfg = makeConfig(dir, { autoLoad: false });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library: emptyLibrary(), config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const chat = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: '/models/secure.gguf', messages: [{ role: 'user', content: 'hi' }] }
      });
      assert.equal(chat.status, 200);
      assert.equal(backend.requests.at(-1).auth, 'Bearer launch-key');
    } finally {
      await gw.stop();
      await backend.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Auto-load queueing and swapping', () => {
  test('concurrent requests coalesce into one auto-load, use saved profile and queue until ready', async () => {
    const dir = tmpDir('autoload');
    const backend = await startBackend('autoloaded');
    const model = { path: '/models/beta.gguf', fileName: 'beta.gguf', name: 'Beta Model', sizeBytes: 5e9, quant: 'Q4_K_M', ctxTrain: 8192 };
    const library = {
      list: () => [model],
      get: p => (p === model.path ? model : null),
      getProfile: p => (p === model.path ? { contextLength: 4096, gpuLayers: 12, threads: 4, engineId: 'llamacpp-cpu', idleTtlSeconds: 0 } : null),
      mmprojForModel: () => []
    };
    const servers = [];
    const starts = [];
    const stops = [];
    const controller = {
      list: () => [...servers],
      listRemotes: () => [],
      start: async opts => {
        starts.push(opts);
        await sleep(90);
        const s = serverRecord({
          id: 'srv-auto', engineId: opts.engineId, model: opts.modelPath,
          displayName: opts.modelDisplayName, baseUrl: backend.baseUrl, port: opts.port,
          bind: opts.bind, params: opts.params, idleTtlSeconds: opts.idleTtlSeconds
        });
        servers.push(s);
        return s;
      },
      stop: async id => {
        stops.push(id);
        const i = servers.findIndex(s => s.id === id);
        if (i >= 0) servers.splice(i, 1);
        return { id, confirmed: true };
      }
    };
    const cfg = makeConfig(dir, { autoLoad: true, requestTimeoutMs: 2500, idleTtlSeconds: 0, swapOnLoad: false });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library, config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const [a, b] = await Promise.all([
        req(port, 'POST', '/v1/chat/completions', { body: { model: 'beta.gguf', messages: [{ role: 'user', content: 'one' }] } }),
        req(port, 'POST', '/v1/chat/completions', { body: { model: '/models/beta.gguf', messages: [{ role: 'user', content: 'two' }] } })
      ]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal(a.json.choices[0].message.content, 'from autoloaded');
      assert.equal(b.json.choices[0].message.content, 'from autoloaded');
      assert.equal(starts.length, 1, 'one start for two concurrent requests');
      assert.equal(starts[0].engineId, 'llamacpp-cpu');
      assert.equal(starts[0].modelPath, model.path);
      assert.equal(starts[0].params.contextLength, 4096);
      assert.equal(starts[0].params.gpuLayers, 12);
      assert.equal(starts[0].params.threads, 4);
      assert.notEqual(starts[0].port, port, 'auto-loaded backend does not take the gateway port');
      assert.deepEqual(stops, [], 'not idle-unloaded before requests finish');
      assert.equal(backend.requests.length, 2);
    } finally {
      await gw.stop();
      await backend.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('auto-load queue honours the configured timeout and reports 504', async () => {
    const dir = tmpDir('timeout');
    const backend = await startBackend('slow');
    const model = { path: '/models/slow.gguf', fileName: 'slow.gguf', name: 'Slow', sizeBytes: 1e9 };
    const library = { list: () => [model], get: () => model, getProfile: () => null, mmprojForModel: () => [] };
    const servers = [];
    const controller = {
      list: () => [...servers],
      listRemotes: () => [],
      start: async opts => {
        await sleep(220);
        const s = serverRecord({
          id: 'srv-slow', engineId: opts.engineId, model: opts.modelPath, displayName: opts.modelDisplayName,
          baseUrl: backend.baseUrl, port: opts.port, idleTtlSeconds: 0
        });
        servers.push(s);
        return s;
      },
      stop: async id => {
        const i = servers.findIndex(s => s.id === id);
        if (i >= 0) servers.splice(i, 1);
        return { id, confirmed: true };
      }
    };
    const cfg = makeConfig(dir, { requestTimeoutMs: 60, idleTtlSeconds: 0 });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library, config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const res = await req(port, 'POST', '/v1/chat/completions', {
        body: { model: 'slow.gguf', messages: [{ role: 'user', content: 'hi' }] }
      });
      assert.equal(res.status, 504);
      assert.equal(res.json.error.code, 'gateway_timeout');
      await sleep(260); // let the background start settle before cleanup
    } finally {
      await gw.stop();
      for (const s of [...servers]) { try { await controller.stop(s.id); } catch (_) { /* ignore */ } }
      await backend.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('auto-load disabled returns model_not_found without starting', async () => {
    const dir = tmpDir('noload');
    const model = { path: '/models/off.gguf', fileName: 'off.gguf', name: 'Off' };
    const library = { list: () => [model], get: () => model, getProfile: () => null, mmprojForModel: () => [] };
    let starts = 0;
    const controller = { list: () => [], listRemotes: () => [], start: async () => { starts++; throw new Error('no'); }, stop: async () => ({}) };
    const cfg = makeConfig(dir, { autoLoad: false });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library, config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const res = await req(port, 'POST', '/v1/embeddings', { body: { model: 'off.gguf', input: 'x' } });
      assert.equal(res.status, 404);
      assert.equal(res.json.error.code, 'model_not_found');
      assert.equal(starts, 0);
    } finally {
      await gw.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('swapOnLoad unloads idle auto-loaded models before starting another', async () => {
    const dir = tmpDir('swap');
    const backendA = await startBackend('A');
    const backendB = await startBackend('B');
    const models = [
      { path: '/models/a.gguf', fileName: 'a.gguf', name: 'Model A' },
      { path: '/models/b.gguf', fileName: 'b.gguf', name: 'Model B' }
    ];
    const library = {
      list: () => models,
      get: p => models.find(m => m.path === p) || null,
      getProfile: () => null,
      mmprojForModel: () => []
    };
    const servers = [];
    const stops = [];
    const controller = {
      list: () => [...servers],
      listRemotes: () => [],
      start: async opts => {
        const isA = opts.modelPath.endsWith('a.gguf');
        const backend = isA ? backendA : backendB;
        const s = serverRecord({
          id: isA ? 'srv-a' : 'srv-b', engineId: opts.engineId, model: opts.modelPath,
          displayName: opts.modelDisplayName, baseUrl: backend.baseUrl, port: opts.port, idleTtlSeconds: 0
        });
        servers.push(s);
        return s;
      },
      stop: async id => {
        stops.push(id);
        const i = servers.findIndex(s => s.id === id);
        if (i >= 0) servers.splice(i, 1);
        return { id, confirmed: true };
      }
    };
    const cfg = makeConfig(dir, { swapOnLoad: true, idleTtlSeconds: 0 });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library, config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const ra = await req(port, 'POST', '/v1/chat/completions', { body: { model: 'a.gguf', messages: [{ role: 'user', content: 'a' }] } });
      assert.equal(ra.status, 200);
      assert.equal(ra.json.choices[0].message.content, 'from A');
      const rb = await req(port, 'POST', '/v1/chat/completions', { body: { model: 'b.gguf', messages: [{ role: 'user', content: 'b' }] } });
      assert.equal(rb.status, 200);
      assert.equal(rb.json.choices[0].message.content, 'from B');
      assert.deepEqual(stops, ['srv-a'], 'idle auto-loaded model swapped out');
      assert.equal(servers.length, 1);
      assert.equal(servers[0].model, '/models/b.gguf');
    } finally {
      await gw.stop();
      await backendA.close();
      await backendB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Idle eviction', () => {
  test('global idle TTL stops an unused auto-loaded managed model', async () => {
    const dir = tmpDir('idle-global');
    const backend = await startBackend('idle');
    const model = { path: '/models/idle.gguf', fileName: 'idle.gguf', name: 'Idle Model' };
    const library = { list: () => [model], get: () => model, getProfile: () => null, mmprojForModel: () => [] };
    const servers = [];
    const stops = [];
    const controller = {
      list: () => [...servers],
      listRemotes: () => [],
      start: async opts => {
        const s = serverRecord({
          id: 'srv-idle', engineId: opts.engineId, model: opts.modelPath, displayName: opts.modelDisplayName,
          baseUrl: backend.baseUrl, port: opts.port, idleTtlSeconds: opts.idleTtlSeconds
        });
        servers.push(s);
        return s;
      },
      stop: async id => {
        stops.push(id);
        const i = servers.findIndex(s => s.id === id);
        if (i >= 0) servers.splice(i, 1);
        return { id, confirmed: true };
      }
    };
    const cfg = makeConfig(dir, { idleTtlSeconds: 0.12, swapOnLoad: false });
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library, config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const r = await req(port, 'POST', '/v1/chat/completions', { body: { model: 'idle.gguf', messages: [{ role: 'user', content: 'hi' }] } });
      assert.equal(r.status, 200);
      const deadline = Date.now() + 1800;
      while (!stops.includes('srv-idle') && Date.now() < deadline) await sleep(40);
      assert.deepEqual(stops, ['srv-idle'], 'idle timer stopped the managed server');
      assert.equal(servers.length, 0);
    } finally {
      await gw.stop();
      await backend.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('per-server idleTtlSeconds overrides the global idle TTL for a routed server', async () => {
    const dir = tmpDir('idle-server');
    const backend = await startBackend('manual');
    const server = serverRecord({
      id: 'srv-manual', model: '/models/manual.gguf', displayName: 'Manual', baseUrl: backend.baseUrl,
      port: backend.port, idleTtlSeconds: 0.12
    });
    const servers = [server];
    const stops = [];
    const controller = {
      list: () => [...servers],
      listRemotes: () => [],
      start: async () => { throw new Error('unexpected'); },
      stop: async id => {
        stops.push(id);
        const i = servers.findIndex(s => s.id === id);
        if (i >= 0) servers.splice(i, 1);
        return { id, confirmed: true };
      }
    };
    const cfg = makeConfig(dir, { idleTtlSeconds: 5 }); // global is long; server override is short
    const gw = new OpenAIGateway({ controller, registry: defaultRegistry(), library: emptyLibrary(), config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const r = await req(port, 'POST', '/v1/chat/completions', { body: { model: 'manual.gguf', messages: [{ role: 'user', content: 'hi' }] } });
      assert.equal(r.status, 200);
      const deadline = Date.now() + 1800;
      while (!stops.includes('srv-manual') && Date.now() < deadline) await sleep(40);
      assert.deepEqual(stops, ['srv-manual'], 'per-server TTL used instead of global TTL');
    } finally {
      await gw.stop();
      await backend.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Bearer API key authentication', () => {
  test('rejects missing/wrong keys and accepts the configured key', async () => {
    const dir = tmpDir('auth');
    const cfg = makeConfig(dir, { apiKey: 'secret-bm-token-123' });
    const gw = new OpenAIGateway({ controller: emptyController(), registry: defaultRegistry(), library: emptyLibrary(), config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();

      const none = await req(port, 'GET', '/v1/models');
      assert.equal(none.status, 401);
      assert.equal(none.json.error.type, 'authentication_error');
      assert.equal(none.headers.get('www-authenticate'), 'Bearer');

      const wrong = await req(port, 'GET', '/v1/models', { token: 'not-the-key' });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.json.error.code, 'invalid_api_key');

      const wrongPost = await req(port, 'POST', '/v1/chat/completions', {
        token: 'wrong', body: { model: 'x', messages: [] }
      });
      assert.equal(wrongPost.status, 401);

      const ok = await req(port, 'GET', '/v1/models', { token: 'secret-bm-token-123' });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.object, 'list');

      const health = await req(port, 'GET', '/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.status, 'ok');

      const st = gw.status();
      assert.equal(st.authEnabled, true);
      assert.equal(st.apiKeyConfigured, true);
    } finally {
      await gw.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('generate/rotate/clear updates persistent config and live auth immediately', async () => {
    const dir = tmpDir('keygen');
    const cfg = makeConfig(dir);
    const gw = new OpenAIGateway({ controller: emptyController(), registry: defaultRegistry(), library: emptyLibrary(), config: cfg, logger: silentLogger });
    try {
      const { port } = await gw.start();
      const key1 = gw.generateApiKey();
      assert.ok(key1 && key1.startsWith('bm-'));
      assert.equal(cfg.get('gateway.apiKey'), key1);
      assert.equal((await req(port, 'GET', '/v1/models')).status, 401);
      assert.equal((await req(port, 'GET', '/v1/models', { token: key1 })).status, 200);

      const key2 = gw.rotateApiKey();
      assert.ok(key2 && key2 !== key1);
      assert.equal(cfg.get('gateway.apiKey'), key2);
      assert.equal((await req(port, 'GET', '/v1/models', { token: key1 })).status, 401);
      assert.equal((await req(port, 'GET', '/v1/models', { token: key2 })).status, 200);

      const cleared = gw.clearApiKey();
      assert.equal(cleared, null);
      assert.equal(cfg.get('gateway.apiKey'), null);
      assert.equal((await req(port, 'GET', '/v1/models')).status, 200);
      assert.equal(gw.status().authEnabled, false);
    } finally {
      await gw.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
