'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  McpBridgeClient,
  DEFAULT_BRIDGE_URL,
  resultToText
} = require('../main/mcp/client');
const {
  sanitizeSchema,
  sanitizeToolName,
  mcpToolToOpenAI,
  translateTools
} = require('../main/mcp/schema');
const { Config } = require('../main/core/config');

const ROOT = path.join(__dirname, '..');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-mcp-client-' + name + '-'));
}

class FakeClient {
  constructor(opts = {}) {
    this.opts = opts;
    this.connected = false;
    this.closed = false;
    this.transport = null;
    this.calls = [];
    this.serverVersion = { name: 'tim-mcp-bridge', version: '1.0.0' };
    this.tools = opts.tools || [
      { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      { name: 'write file', description: 'Write a file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } } } }
    ];
  }
  async connect(transport) {
    this.transport = transport;
    if (this.opts.failConnect) throw new Error(this.opts.failConnect);
    if (transport.kind === 'streamable' && this.opts.failStreamable) {
      throw new Error('legacy SSE handshake required');
    }
    this.connected = true;
  }
  async ping() {
    if (this.opts.pingError) throw this.opts.pingError;
    return {};
  }
  async listTools() {
    if (this.opts.listError) throw this.opts.listError;
    return { tools: this.tools };
  }
  async callTool(params, options) {
    this.calls.push({ params, options });
    if (this.opts.callError) throw this.opts.callError;
    if (this.opts.callDelayMs) await new Promise(resolve => setTimeout(resolve, this.opts.callDelayMs));
    return { content: [{ type: 'text', text: 'result:' + params.name }] };
  }
  getServerVersion() { return this.serverVersion; }
  async close() { this.closed = true; this.connected = false; }
}

function makeClientClass(opts = {}) {
  const instances = [];
  function ClientClass() {
    const client = new FakeClient(opts);
    instances.push(client);
    return client;
  }
  ClientClass.instances = instances;
  return ClientClass;
}

function makeTransportClass(kind, opts = {}) {
  const instances = [];
  function TransportClass(url, transportOpts) {
    this.url = url;
    this.opts = transportOpts;
    this.kind = kind;
    this.closed = false;
    instances.push(this);
    if (opts.throwOnConstruct) throw new Error(opts.throwOnConstruct);
  }
  TransportClass.prototype.close = async function close() { this.closed = true; };
  TransportClass.instances = instances;
  return TransportClass;
}

function makeBridge(opts = {}) {
  const ClientClass = makeClientClass(opts);
  const StreamableTransportClass = makeTransportClass('streamable');
  const SSETransportClass = makeTransportClass('sse');
  const client = new McpBridgeClient({
    config: { mcp: { bridgeUrl: opts.url || DEFAULT_BRIDGE_URL } },
    ClientClass,
    StreamableTransportClass,
    SSETransportClass,
    timeoutMs: opts.timeoutMs || 200,
    connectTimeoutMs: opts.connectTimeoutMs || 200
  });
  return { client, ClientClass, StreamableTransportClass, SSETransportClass };
}

describe('MCP schema translation', () => {
  test('converts tools/list entries to OpenAI function tools', () => {
    const tools = translateTools([
      {
        name: 'read_file',
        description: 'Read a file',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path' },
            limit: { type: 'integer', minimum: 1, default: 100 }
          },
          required: ['path'],
          additionalProperties: false
        }
      }
    ]);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].type, 'function');
    assert.equal(tools[0].function.name, 'read_file');
    assert.equal(tools[0].function.description, 'Read a file');
    assert.equal(tools[0].function.parameters.type, 'object');
    assert.equal(tools[0].function.parameters.properties.path.type, 'string');
    assert.equal(tools[0].function.parameters.properties.limit.minimum, 1);
    assert.equal(tools[0].function.parameters.properties.limit.default, undefined);
    assert.deepEqual(tools[0].function.parameters.required, ['path']);
  });

  test('strips unsupported JSON Schema keywords recursively', () => {
    const clean = sanitizeSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'tool',
      title: 'Tool',
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['a', 'b'], examples: ['a'], default: 'a' },
        nested: {
          type: 'object',
          properties: { value: { type: 'number', exclusiveMinimum: 0 } },
          patternProperties: { '^x': { type: 'string' } },
          unevaluatedProperties: false
        }
      },
      required: ['mode'],
      if: { properties: { mode: { const: 'a' } } },
      then: { required: ['nested'] }
    });
    assert.equal(clean.$schema, undefined);
    assert.equal(clean.$id, undefined);
    assert.equal(clean.title, undefined);
    assert.equal(clean.if, undefined);
    assert.equal(clean.then, undefined);
    assert.equal(clean.properties.mode.examples, undefined);
    assert.equal(clean.properties.mode.default, undefined);
    assert.deepEqual(clean.properties.mode.enum, ['a', 'b']);
    assert.equal(clean.properties.nested.patternProperties, undefined);
    assert.equal(clean.properties.nested.unevaluatedProperties, undefined);
    assert.equal(clean.properties.nested.properties.value.exclusiveMinimum, 0);
  });

  test('handles missing schemas and sanitizes function names', () => {
    const tool = mcpToolToOpenAI({ name: 'read file / path', description: 'x' });
    assert.equal(tool.function.name, 'read_file_path');
    assert.deepEqual(tool.function.parameters, { type: 'object', properties: {} });
    assert.equal(sanitizeToolName(''), 'tool');
    assert.equal(sanitizeToolName('123 bad name'), 'tool_123_bad_name');
    assert.ok(sanitizeToolName('x'.repeat(100)).length <= 64);
  });

  test('resultToText extracts text, resources and images', () => {
    assert.equal(resultToText({ content: [{ type: 'text', text: 'hello' }] }), 'hello');
    assert.equal(resultToText({ content: [{ type: 'image', mimeType: 'image/png' }] }), '[image: image/png]');
    assert.equal(resultToText({ content: [{ type: 'resource', resource: { text: 'body' } }] }), 'body');
    assert.equal(resultToText('plain'), 'plain');
  });
});

describe('MCP bridge client', () => {
  test('connects with Streamable HTTP, lists tools and calls a tool', async () => {
    const { client, StreamableTransportClass, SSETransportClass } = makeBridge();
    const status = await client.connect();
    assert.equal(status.connected, true);
    assert.equal(status.toolCount, 2);
    assert.equal(status.serverName, 'tim-mcp-bridge');
    assert.equal(status.lastError, null);
    assert.equal(StreamableTransportClass.instances.length, 1);
    assert.equal(SSETransportClass.instances.length, 0);

    const raw = await client.listTools();
    assert.equal(raw.length, 2);
    const openAI = await client.listOpenAITools();
    assert.equal(openAI[0].type, 'function');
    assert.equal(openAI[0].function.name, 'read_file');

    const out = await client.callTool('read_file', { path: '/tmp/x' });
    assert.equal(out.text, 'result:read_file');
    assert.equal(out.isError, false);
    assert.equal(out.originalName, 'read_file');
  });

  test('falls back to legacy SSE when Streamable HTTP fails', async () => {
    const { client, StreamableTransportClass, SSETransportClass } = makeBridge({ failStreamable: true });
    const status = await client.connect();
    assert.equal(status.connected, true);
    assert.equal(StreamableTransportClass.instances.length, 1);
    assert.equal(SSETransportClass.instances.length, 1);
    assert.equal(StreamableTransportClass.instances[0].closed, true);
    assert.equal(SSETransportClass.instances[0].closed, false);
  });

  test('maps sanitized OpenAI tool names back to the original MCP name', async () => {
    const { client, ClientClass } = makeBridge();
    await client.connect();
    assert.equal(client.hasTool('write_file'), true);
    const out = await client.callTool('write_file', { path: '/tmp/x', text: 'hi' });
    assert.equal(out.originalName, 'write file');
    assert.equal(ClientClass.instances[0].calls[0].params.name, 'write file');
  });

  test('reports a clear offline error and recovers after reconnect', async () => {
    const opts = { failConnect: 'ECONNREFUSED' };
    const { client } = makeBridge(opts);
    await assert.rejects(() => client.connect(), /tim-mcp-bridge is not reachable/);
    let status = client.getStatus();
    assert.equal(status.connected, false);
    assert.match(status.lastError, /ECONNREFUSED/);
    assert.equal(status.toolCount, 0);

    opts.failConnect = null;
    const ok = await client.connect();
    assert.equal(ok.connected, true);
    assert.equal(ok.lastError, null);
    assert.equal(ok.toolCount, 2);
  });

  test('reconnects when the configured bridge URL changes', async () => {
    const { client, StreamableTransportClass } = makeBridge();
    await client.connect();
    const status = await client.connect('http://127.0.0.1:9999/mcp');
    assert.equal(status.url, 'http://127.0.0.1:9999/mcp');
    assert.equal(StreamableTransportClass.instances.length, 2);
  });

  test('disconnect closes the session and clears cached tools', async () => {
    const { client, ClientClass, StreamableTransportClass } = makeBridge();
    await client.connect();
    const fake = ClientClass.instances[0];
    const transport = StreamableTransportClass.instances[0];
    const status = await client.disconnect();
    assert.equal(status.connected, false);
    assert.equal(status.toolCount, 0);
    assert.equal(fake.closed, true);
    assert.equal(transport.closed, true);
    assert.equal(client.hasTool('read_file'), false);
  });

  test('enforces a per-call timeout', async () => {
    const { client } = makeBridge({ callDelayMs: 100, timeoutMs: 20 });
    await client.connect();
    await assert.rejects(() => client.callTool('read_file', {}, { timeoutMs: 20 }), /timed out after 20ms/);
  });

  test('listTools surfaces a clear failure and keeps status usable', async () => {
    const { client } = makeBridge({ listError: new Error('tools unavailable') });
    await assert.rejects(() => client.connect(), /tools unavailable/);
    assert.equal(client.getStatus().connected, false);
    assert.match(client.getStatus().lastError, /tim-mcp-bridge is not reachable/);
  });
});

describe('MCP bridge config and wiring', () => {
  test('adds bridge defaults without overwriting existing MCP servers', () => {
    const dir = tmpdir('config');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mcp: {
        servers: [{ id: 'legacy', transport: 'stdio', command: 'node' }],
        approvals: { legacy__echo: true },
        maxAgentSteps: 0
      }
    }, null, 2));
    const cfg = new Config(dir);
    assert.equal(cfg.get('mcp.bridgeUrl'), DEFAULT_BRIDGE_URL);
    assert.equal(cfg.get('mcp.maxAgentSteps'), 12);
    assert.equal(cfg.get('mcp.servers')[0].id, 'legacy');
    assert.equal(cfg.get('mcp.approvals').legacy__echo, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('keeps a valid custom bridge URL and step cap', () => {
    const dir = tmpdir('config-custom');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mcp: { bridgeUrl: 'http://127.0.0.1:9999/mcp', maxAgentSteps: 5 }
    }, null, 2));
    const cfg = new Config(dir);
    assert.equal(cfg.get('mcp.bridgeUrl'), 'http://127.0.0.1:9999/mcp');
    assert.equal(cfg.get('mcp.maxAgentSteps'), 5);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('main and preload expose the bridge IPC surface', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main', 'main.js'), 'utf8');
    const preload = fs.readFileSync(path.join(ROOT, 'main', 'preload.cjs'), 'utf8');
    for (const channel of ['mcp:status', 'mcp:connect', 'mcp:disconnect', 'mcp:listTools', 'mcp:callTool']) {
      assert.match(main, new RegExp(channel.replace(':', '\\:')));
    }
    for (const method of ['status:', 'connect:', 'disconnect:', 'listTools:', 'callTool:']) {
      assert.match(preload, new RegExp(method));
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.match(pkg.dependencies['@modelcontextprotocol/client'], /^\^2\./);
  });
});
