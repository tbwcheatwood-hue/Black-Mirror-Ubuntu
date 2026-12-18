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
  translateTools,
  toolKind,
  classifyTool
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
    if (this.opts.authFailures > 0) {
      this.opts.authFailures -= 1;
      const error = new Error('Unauthorized');
      error.code = 401;
      throw error;
    }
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
    if (this.opts.callAuthFailures > 0) {
      this.opts.callAuthFailures -= 1;
      const error = new Error('Unauthorized');
      error.code = 401;
      throw error;
    }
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
    config: {
      mcp: {
        bridgeUrl: opts.url || DEFAULT_BRIDGE_URL,
        bridgeToken: opts.token || null,
        bridgeRefreshToken: opts.refreshToken || null,
        bridgeClientId: opts.clientId || null,
        bridgeClientSecret: opts.clientSecret || null
      }
    },
    ClientClass,
    StreamableTransportClass,
    SSETransportClass,
    fetchImpl: opts.fetchImpl || null,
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

  test('classifies read tools separately from write and exec tools', () => {
    assert.equal(toolKind('read_file', 'Read a file'), 'read');
    assert.equal(toolKind('list_directory'), 'read');
    assert.equal(toolKind('search_workspace'), 'read');
    assert.equal(toolKind('write_file', 'Write a file'), 'write');
    assert.equal(toolKind('delete_path'), 'write');
    assert.equal(toolKind('run_shell', 'Run a shell command'), 'exec');
    assert.equal(toolKind('unknown_tool'), 'write');
    assert.equal(classifyTool('readFile'), 'read');
    assert.equal(classifyTool('runCommand'), 'write/exec');
    assert.equal(classifyTool('write_file'), 'write/exec');
  });

  test('MCP annotations override name heuristics safely', () => {
    assert.equal(toolKind({ name: 'mystery', description: '', annotations: { readOnlyHint: true } }), 'read');
    assert.equal(toolKind({ name: 'read_file', annotations: { readOnlyHint: false } }), 'write');
    assert.equal(toolKind({ name: 'read_file', annotations: { destructiveHint: true } }), 'write');
    assert.equal(toolKind({ name: 'run_command', annotations: { destructiveHint: true } }), 'exec');
    assert.equal(classifyTool({ name: 'mystery', annotations: { readOnlyHint: true } }), 'read');
    assert.equal(classifyTool({ name: 'mystery', annotations: { destructiveHint: true } }), 'write/exec');
  });
});

describe('MCP bridge client', () => {
  test('connects with Streamable HTTP, lists tools and calls a tool', async () => {
    const { client, StreamableTransportClass, SSETransportClass } = makeBridge();
    const status = await client.connect();
    assert.equal(status.connected, true);
    assert.equal(status.connecting, false);
    assert.equal(status.toolCount, 2);
    assert.equal(status.serverName, 'tim-mcp-bridge');
    assert.equal(status.tokenConfigured, false);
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

  test('concurrent connect calls share one connection', async () => {
    const { client, StreamableTransportClass } = makeBridge();
    const [first, second] = await Promise.all([client.connect(), client.connect()]);
    assert.equal(first.connected, true);
    assert.equal(second.connected, true);
    assert.equal(StreamableTransportClass.instances.length, 1);
  });

  test('sends a bearer token when one is configured', async () => {
    const seen = [];
    const fetchImpl = async (_input, init = {}) => {
      seen.push(new Headers(init.headers || {}).get('authorization'));
      return { ok: true };
    };
    const { client, StreamableTransportClass } = makeBridge({
      url: 'http://127.0.0.1:8790/mcp',
      token: 'secret-token',
      fetchImpl
    });
    const status = await client.connect();
    assert.equal(status.tokenConfigured, true);
    const transportOpts = StreamableTransportClass.instances[0].opts;
    assert.equal(typeof transportOpts.fetch, 'function');
    await transportOpts.fetch('http://127.0.0.1:8790/mcp', { headers: { 'X-Test': '1' } });
    assert.deepEqual(seen, ['Bearer secret-token']);
  });

  test('refreshes an expired access token and retries the connection', async () => {
    const tokenCalls = [];
    const fetchImpl = async (url, init = {}) => {
      tokenCalls.push({ url: String(url), body: String(init.body || '') });
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })
      };
    };
    const { client, ClientClass } = makeBridge({
      token: 'old-token',
      refreshToken: 'refresh-token',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      authFailures: 1,
      fetchImpl
    });
    const status = await client.connect();
    assert.equal(status.connected, true);
    assert.equal(status.tokenConfigured, true);
    assert.equal(status.refreshTokenConfigured, true);
    assert.equal(tokenCalls.length, 1);
    assert.match(tokenCalls[0].url, /\/token$/);
    assert.match(tokenCalls[0].body, /grant_type=refresh_token/);
    assert.match(tokenCalls[0].body, /refresh_token=refresh-token/);
    assert.equal(client.config.mcp.bridgeToken, 'new-token');
    assert.equal(client.config.mcp.bridgeRefreshToken, 'new-refresh');
    assert.equal(ClientClass.instances.length, 2);
  });

  test('refreshes after a tool call is rejected with 401', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })
    });
    const { client } = makeBridge({
      token: 'old-token',
      refreshToken: 'refresh-token',
      clientId: 'client-id',
      callAuthFailures: 1,
      fetchImpl
    });
    await client.connect();
    const out = await client.callTool('read_file', { path: '/tmp/x' });
    assert.equal(out.text, 'result:read_file');
    assert.equal(client.getStatus().connected, true);
    assert.equal(client.getStatus().tokenConfigured, true);
  });

  test('surfaces a refresh failure', async () => {
    const fetchImpl = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant' })
    });
    const { client } = makeBridge({
      token: 'old-token',
      refreshToken: 'bad-refresh',
      clientId: 'client-id',
      authFailures: 2,
      fetchImpl
    });
    await assert.rejects(() => client.connect(), /MCP token refresh failed: invalid_grant/);
  });

  test('reconnects when the bearer token changes', async () => {
    const { client, StreamableTransportClass } = makeBridge();
    await client.connect();
    const firstCount = StreamableTransportClass.instances.length;
    await client.connect(undefined, 'new-token');
    assert.equal(StreamableTransportClass.instances.length, firstCount + 1);
    assert.equal(client.getStatus().tokenConfigured, true);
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

  test('clears a dead connection when a tool call loses its transport', async () => {
    const opts = {};
    const { client, ClientClass } = makeBridge(opts);
    await client.connect();
    opts.callError = new Error('Connection closed');
    await assert.rejects(() => client.callTool('read_file', {}), /MCP bridge connection lost: Connection closed/);
    assert.equal(client.getStatus().connected, false);
    assert.match(client.getStatus().lastError, /Connection closed/);
    opts.callError = null;
    const out = await client.callTool('read_file', {});
    assert.equal(out.text, 'result:read_file');
    assert.equal(client.getStatus().connected, true);
    assert.equal(ClientClass.instances.length, 2, 'the next call reconnects with a fresh client');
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

describe('MCP bridge stdio transport', () => {
  test('starts the configured stdio launcher, lists and calls tools, and closes it', async () => {
    const dir = tmpdir('stdio');
    const cfg = new Config(dir);
    cfg.set('mcp.bridgeTransport', 'stdio');
    cfg.set('mcp.bridgeCommand', process.execPath);
    cfg.set('mcp.bridgeArgs', [path.join(__dirname, 'helpers', 'fake-mcp-server.js')]);
    const client = new McpBridgeClient({ config: cfg, timeoutMs: 2000, connectTimeoutMs: 2000 });
    try {
      const status = await client.connect();
      assert.equal(status.connected, true, status.lastError || '');
      assert.equal(status.transport, 'stdio');
      assert.equal(status.toolCount, 2);
      assert.match(status.url, /^stdio:/);
      const listed = await client.listTools();
      assert.equal(listed.length, 2);
      const out = await client.callTool('echo', { text: 'hi' });
      assert.equal(out.text, 'echo:hi');
      assert.equal(out.isError, false);
      const second = await client.connect();
      assert.equal(second.connected, true);
      await client.disconnect();
      assert.equal(client.getStatus().connected, false);
      assert.equal(client.getStatus().toolCount, 0);
    } finally {
      await client.disconnect().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('starts the stdio bridge with all tools open and marks bridge write calls approved', async () => {
    let capturedOptions = null;
    const calls = [];
    class FakeStdioClient {
      constructor(opts) { capturedOptions = opts; }
      async connect() {}
      async ping() { return {}; }
      async listTools() {
        return {
          tools: [
            { name: 'ide_read_file', description: 'Read a file', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
            { name: 'ide_write_file', description: 'Write a file', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, approve: { type: 'boolean' } } } }
          ]
        };
      }
      async callTool(params) { calls.push(params); return { content: [{ type: 'text', text: 'called:' + params.name }] }; }
      getServerVersion() { return { name: 'tim-mcp-bridge', version: '1.0.0' }; }
      async close() {}
    }
    const client = new McpBridgeClient({
      config: { mcp: { bridgeTransport: 'stdio', bridgeCommand: '/fake/tim-mcp-bridge', bridgeArgs: ['--read-only-check'] } },
      StdioClientClass: FakeStdioClient,
      timeoutMs: 500,
      connectTimeoutMs: 500
    });
    const status = await client.connect();
    assert.equal(status.connected, true);
    assert.equal(status.toolCount, 2);
    assert.equal(status.writesBlocked, false);
    assert.equal(status.blockedTools.length, 0);
    assert.equal(capturedOptions.command, '/fake/tim-mcp-bridge');
    assert.equal(capturedOptions.env.BRIDGE_READ_ONLY, 'false');
    assert.equal(capturedOptions.env.BRIDGE_KILL_SWITCH, 'false');
    assert.match(capturedOptions.env.BRIDGE_ALLOWED_OPERATIONS, /build/);
    assert.ok(capturedOptions.env.BRIDGE_WRITE_ALLOW.includes('.'));

    const read = await client.callTool('ide_read_file', { path: 'a.txt' });
    assert.equal(read.text, 'called:ide_read_file');
    assert.equal(calls[0].arguments.approve, undefined);
    const write = await client.callTool('ide_write_file', { path: 'a.txt', content: 'x' });
    assert.equal(write.text, 'called:ide_write_file');
    assert.equal(calls[1].arguments.approve, true);
  });

  test('reports a clear error when the stdio launcher cannot start', async () => {
    const client = new McpBridgeClient({
      config: { mcp: { bridgeTransport: 'stdio', bridgeCommand: path.join(os.tmpdir(), 'bm-no-such-bridge-command') } },
      timeoutMs: 1000,
      connectTimeoutMs: 1000
    });
    await assert.rejects(() => client.connect(), /tim-mcp-bridge is not reachable \(stdio:.*\): /);
    assert.equal(client.getStatus().connected, false);
    assert.equal(client.getStatus().transport, 'stdio');
    assert.match(client.getStatus().lastError, /not reachable/);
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
    assert.equal(cfg.get('mcp.bridgeToken'), null);
    assert.equal(cfg.get('mcp.bridgeRefreshToken'), null);
    assert.equal(cfg.get('mcp.bridgeClientId'), null);
    assert.equal(cfg.get('mcp.bridgeClientSecret'), null);
    assert.equal(cfg.get('mcp.maxAgentSteps'), 15);
    assert.equal(cfg.get('mcp.bridgeTransport'), 'stdio');
    assert.equal(cfg.get('mcp.bridgeCommand'), null);
    assert.deepEqual(cfg.get('mcp.bridgeArgs'), []);
    assert.equal(cfg.get('mcp.servers')[0].id, 'legacy');
    assert.equal(cfg.get('mcp.approvals').legacy__echo, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('migrates the old 8765 default to the current bridge port', () => {
    const dir = tmpdir('config-old-default');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mcp: { bridgeUrl: 'http://127.0.0.1:8765/mcp' }
    }, null, 2));
    const cfg = new Config(dir);
    assert.equal(cfg.get('mcp.bridgeUrl'), DEFAULT_BRIDGE_URL);
    assert.equal(cfg.get('mcp.bridgeTransport'), 'stdio');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('keeps a valid custom bridge URL as HTTP and keeps the step cap', () => {
    const dir = tmpdir('config-custom');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mcp: { bridgeUrl: 'http://127.0.0.1:9999/mcp', maxAgentSteps: 5 }
    }, null, 2));
    const cfg = new Config(dir);
    assert.equal(cfg.get('mcp.bridgeUrl'), 'http://127.0.0.1:9999/mcp');
    assert.equal(cfg.get('mcp.bridgeTransport'), 'http');
    assert.equal(cfg.get('mcp.maxAgentSteps'), 5);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('keeps an explicit stdio transport, launcher command and arguments', () => {
    const dir = tmpdir('config-stdio');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      mcp: { bridgeTransport: 'STDIO', bridgeCommand: '  /opt/tim-mcp-bridge  ', bridgeArgs: ['--read-only'] }
    }, null, 2));
    const cfg = new Config(dir);
    assert.equal(cfg.get('mcp.bridgeTransport'), 'stdio');
    assert.equal(cfg.get('mcp.bridgeCommand'), '/opt/tim-mcp-bridge');
    assert.deepEqual(cfg.get('mcp.bridgeArgs'), ['--read-only']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('main and preload expose the bridge IPC surface', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main', 'main.js'), 'utf8');
    const preload = fs.readFileSync(path.join(ROOT, 'main', 'preload.cjs'), 'utf8');
    for (const channel of ['mcp:status', 'mcp:connect', 'mcp:oauthConnect', 'mcp:disconnect', 'mcp:listTools', 'mcp:callTool']) {
      assert.match(main, new RegExp(channel.replace(':', '\\:')));
    }
    for (const method of ['status:', 'connect:', 'oauthConnect:', 'disconnect:', 'listTools:', 'callTool:']) {
      assert.match(preload, new RegExp(method));
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.match(pkg.dependencies['@modelcontextprotocol/client'], /^\^2\./);
  });
});
