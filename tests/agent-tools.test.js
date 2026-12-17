'use strict';
/**
 * End-to-end tests for agentic tool registration, prompt/schema alignment,
 * MCP write filtering and local workspace sandbox tools.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const BMAgentTools = require('../renderer/js/agenttools');
const BMAgentLoop = require('../renderer/js/agentloop');
const { AgentUI } = require('../renderer/js/views/chat');
const { buildAgentSystemPrompt: buildProfilePrompt } = require('../main/profiles');
const { McpBridgeClient } = require('../main/mcp/client');
const { McpManager } = require('../main/mcp');
const { Config } = require('../main/core/config');
const { WorkspaceTools, TOOL_NAMES } = require('../main/workspace/tools');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-agent-tools-' + name + '-'));
}

function parsePromptToolNames(prompt) {
  return [...String(prompt).matchAll(/^- ([A-Za-z0-9_-]+)/gm)].map(m => m[1]);
}

function readJson(text) {
  return JSON.parse(text);
}

const READ_ONLY_CAPABILITIES = {
  read_only_mode: true,
  write_allow: ['mcp-integration-test'],
  workspace_root: '/home/livingroom/JAWBS',
  read_only_tools: ['bridge_capabilities', 'ide_read_file', 'ide_search', 'tool_search'],
  write_tools: ['create_or_overwrite_file']
};

const BRIDGE_TOOLS = [
  { name: 'bridge_capabilities', description: 'Report bridge capabilities', inputSchema: { type: 'object', properties: {} } },
  { name: 'ide_read_file', description: 'Read a workspace file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'ide_search', description: 'Search workspace files', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'tool_search', description: 'Search available tools', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'create_or_overwrite_file', description: 'Create or overwrite a workspace file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'delete_path', description: 'Delete a path in the workspace', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'mutate_payload', description: 'Custom payload builder', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
  { name: 'read_peek', description: 'Read and peek at data', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: {} } }
];

function makePolicyBridge(opts = {}) {
  const tools = opts.tools || BRIDGE_TOOLS;
  const capabilities = opts.capabilities || READ_ONLY_CAPABILITIES;
  const calls = [];
  function ClientClass() {
    return {
      connected: false,
      async connect(transport) { this.transport = transport; this.connected = true; },
      async ping() { return {}; },
      async listTools() { return { tools }; },
      async callTool(params) {
        calls.push(params);
        if (params.name === 'bridge_capabilities') {
          return { content: [{ type: 'text', text: JSON.stringify(capabilities) }] };
        }
        return { content: [{ type: 'text', text: 'called:' + params.name }] };
      },
      getServerVersion() { return { name: 'tim-mcp-bridge', version: '1.0.0' }; },
      async close() { this.connected = false; }
    };
  }
  class FakeTransport {
    constructor(url, transportOpts) { this.url = url; this.opts = transportOpts; }
    async close() {}
  }
  const client = new McpBridgeClient({
    config: opts.config || { mcp: { bridgeUrl: 'http://127.0.0.1:8790/mcp' } },
    workspaceRoot: opts.workspaceRoot || null,
    ClientClass,
    StreamableTransportClass: FakeTransport,
    SSETransportClass: FakeTransport,
    timeoutMs: 500,
    connectTimeoutMs: 500
  });
  return { client, calls };
}

function startHttpMcpServer(tools) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        let msg;
        try { msg = JSON.parse(raw); } catch (_) { res.writeHead(400); res.end(); return; }
        if (!msg || msg.id == null) { res.writeHead(202); res.end(); return; }
        let result;
        if (msg.method === 'initialize') {
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-bridge', version: '1' } };
        } else if (msg.method === 'tools/list') {
          result = { tools };
        } else if (msg.method === 'tools/call') {
          const name = msg.params && msg.params.name;
          result = { content: [{ type: 'text', text: 'called:' + name }] };
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

describe('Prompt-to-schema alignment (zero phantom tools)', () => {
  test('every tool name in generated prompts comes from the live registered schema', () => {
    const dataDir = tmpdir('prompt');
    try {
      const workspace = new WorkspaceTools({ dataDir });
      const liveLocal = workspace.tools();
      const merge = BMAgentTools.mergeSessionTools({
        localTools: liveLocal,
        mcpTools: BRIDGE_TOOLS,
        policy: { read_only_mode: true, write_allow: ['mcp-integration-test'] },
        workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu',
        sessionKind: 'coding'
      });
      const liveNames = merge.tools.map(t => t.function.name);
      assert.ok(liveNames.includes('write_file'), 'local write tool is registered in coding sessions');
      assert.ok(liveNames.includes('ide_read_file'), 'MCP read tool stays in the schema');
      assert.equal(liveNames.includes('create_or_overwrite_file'), false, 'blocked MCP write tool is filtered out');
      assert.equal(liveNames.includes('ide_write_file'), false, 'no phantom ide_write_file exists');
      for (const name of merge.localNames) assert.ok(liveNames.includes(name));
      assert.deepEqual(liveNames.slice(0, liveLocal.length), merge.localNames, 'local tools come first');

      const prompts = [
        BMAgentTools.buildAgentSystemPrompt(merge.tools, 'Base prompt', { localToolNames: merge.localNames }),
        BMAgentLoop.buildAgentSystemPrompt(merge.tools, 'Base prompt', { localToolNames: merge.localNames }),
        AgentUI.buildAgentSystemPrompt(merge.tools, 'Base prompt', { localToolNames: merge.localNames }),
        buildProfilePrompt(merge.tools, 'Base prompt', { localToolNames: merge.localNames })
      ];
      for (const prompt of prompts) {
        assert.match(prompt, /Base prompt/);
        assert.equal(prompt.includes('ide_write_file'), false);
        assert.equal(prompt.includes('create_or_overwrite_file'), false);
        assert.equal(prompt.includes('tim-mcp-bridge'), false);
        assert.deepEqual(parsePromptToolNames(prompt), liveNames);
        const mentionedToolLike = [...prompt.matchAll(/\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b/g)].map(m => m[0]);
        for (const token of mentionedToolLike) {
          assert.ok(liveNames.includes(token), `prompt mentions "${token}" which is not in the live tool list`);
        }
      }

      const emptyPrompt = BMAgentTools.buildAgentSystemPrompt([], '');
      assert.match(emptyPrompt, /Available tools: none\./);
      assert.match(emptyPrompt, /no tools are registered/);
      assert.equal(emptyPrompt.includes('ide_write_file'), false);
      assert.equal(emptyPrompt.includes('create_or_overwrite_file'), false);
      assert.equal(parsePromptToolNames(emptyPrompt).length, 0);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('local workspace tools take priority over duplicate MCP tool names', () => {
    const dataDir = tmpdir('priority');
    try {
      const workspace = new WorkspaceTools({ dataDir });
      const merge = BMAgentTools.mergeSessionTools({
        localTools: workspace.tools(),
        mcpTools: [
          { name: 'write_file', description: 'MCP write file' },
          { name: 'read_file', description: 'MCP read file' },
          { name: 'ide_read_file', description: 'MCP IDE read' }
        ],
        policy: null,
        workspaceRoot: workspace.root()
      });
      const byName = new Map(merge.tools.map(t => [t.function.name, t]));
      assert.match(byName.get('write_file').function.description, /local workspace root/i);
      assert.match(byName.get('read_file').function.description, /local workspace root/i);
      assert.ok(byName.has('ide_read_file'));
      assert.deepEqual(merge.suppressedMcp.sort(), ['read_file', 'write_file']);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('MCP read-only bridge filtering (Track C)', () => {
  test('unannotated write tools are filtered by name pattern while read tools stay', () => {
    const raw = [
      { name: 'list_projects', description: 'List workspace projects' },
      { name: 'search_docs', description: 'Search documentation' },
      { name: 'create_or_overwrite_file', description: 'Create a file' },
      { name: 'write_archive', description: 'Write archive' },
      { name: 'edit_page', description: 'Edit page' },
      { name: 'delete_item', description: 'Delete item' },
      { name: 'patch_record', description: 'Patch record' },
      { name: 'move_node', description: 'Move node' }
    ];
    const filtered = BMAgentTools.filterMcpTools(raw, {
      policy: { read_only_mode: true, write_allow: ['some-other-workspace'] },
      workspaceRoot: '/home/example/work'
    });
    assert.equal(filtered.writesBlocked, true);
    assert.deepEqual(filtered.tools.map(t => t.name), ['list_projects', 'search_docs']);
    assert.deepEqual(filtered.blocked.map(t => t.name).sort(), [
      'create_or_overwrite_file', 'delete_item', 'edit_page', 'move_node', 'patch_record', 'write_archive'
    ]);
  });

  test('annotations win over names when filtering', () => {
    const filtered = BMAgentTools.filterMcpTools(BRIDGE_TOOLS, {
      policy: { read_only_mode: true, write_allow: ['mcp-integration-test'] },
      workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu'
    });
    const kept = filtered.tools.map(t => t.name);
    assert.ok(kept.includes('ide_read_file'));
    assert.ok(kept.includes('ide_search'));
    assert.ok(kept.includes('bridge_capabilities'));
    assert.ok(kept.includes('mutate_payload'), 'readOnlyHint:true keeps a tool');
    assert.equal(kept.includes('read_peek'), false, 'destructiveHint:true blocks a tool even with a read-like name');
    assert.equal(kept.includes('create_or_overwrite_file'), false);
    assert.equal(kept.includes('delete_path'), false);
  });

  test('McpBridgeClient discovers read-only bridge capabilities and strips blocked write tools', async () => {
    const { client } = makePolicyBridge({ workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu' });
    const status = await client.connect();
    assert.equal(status.connected, true);
    assert.equal(status.writesBlocked, true);
    assert.equal(status.policy.readOnly, true);
    assert.equal(client.hasTool('create_or_overwrite_file'), false);
    assert.equal(client.hasTool('delete_path'), false);
    assert.equal(client.hasTool('ide_read_file'), true);
    assert.equal(client.hasTool('ide_search'), true);
    assert.equal(client.hasTool('mutate_payload'), true);
    assert.equal(client.hasTool('read_peek'), false);
    const names = (await client.listTools()).map(t => t.name);
    assert.ok(names.includes('ide_read_file'));
    assert.ok(names.includes('ide_search'));
    assert.equal(names.includes('create_or_overwrite_file'), false);
    assert.ok(status.blockedTools.some(t => t.name === 'create_or_overwrite_file'));
    await assert.rejects(
      () => client.callTool('create_or_overwrite_file', { path: 'a.txt', content: 'x' }),
      /blocked by bridge policy: the MCP server is in read-only mode/i
    );
    const read = await client.callTool('ide_read_file', { path: 'a.txt' });
    assert.equal(read.text, 'called:ide_read_file');
  });

  test('writable policy allows writes only when active workspace matches write_allow', async () => {
    const capabilities = { read_only_mode: false, write_allow: ['mcp-integration-test'] };
    const denied = makePolicyBridge({
      capabilities,
      workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu'
    });
    const deniedStatus = await denied.client.connect();
    assert.equal(deniedStatus.writesBlocked, true);
    assert.match(deniedStatus.blockReason, /not allowed for the active workspace/i);
    assert.equal(denied.client.hasTool('create_or_overwrite_file'), false);
    assert.equal(denied.client.hasTool('ide_read_file'), true);

    const allowed = makePolicyBridge({
      capabilities,
      workspaceRoot: '/home/livingroom/JAWBS/mcp-integration-test'
    });
    const allowedStatus = await allowed.client.connect();
    assert.equal(allowedStatus.writesBlocked, false);
    assert.equal(allowed.client.hasTool('create_or_overwrite_file'), true);
    assert.equal(allowed.client.hasTool('ide_read_file'), true);
    const out = await allowed.client.callTool('create_or_overwrite_file', { path: 'a.txt', content: 'x' });
    assert.equal(out.text, 'called:create_or_overwrite_file');
  });

  test('legacy McpManager filters configured servers with read-only policy', async () => {
    const dir = tmpdir('manager');
    const { srv, port } = await startHttpMcpServer([
      { name: 'ide_read_file', description: 'Read workspace file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'create_or_overwrite_file', description: 'Create or overwrite file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }
    ]);
    const cfg = new Config(dir);
    cfg.set('mcp.servers', [{
      id: 'bridge',
      label: 'Bridge',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      readOnly: true,
      writeAllow: ['mcp-integration-test']
    }]);
    const mgr = new McpManager(cfg, { info() {}, warn() {}, error() {} }, {
      workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu'
    });
    try {
      const st = await mgr.refresh();
      assert.equal(st.servers[0].status, 'connected', st.servers[0].error || '');
      assert.deepEqual(st.servers[0].tools, ['ide_read_file']);
      assert.equal(st.servers[0].writesBlocked, true);
      assert.equal(st.tools.length, 1);
      assert.match(st.tools[0].name, /ide_read_file$/);
      await assert.rejects(
        () => mgr.callTool('bridge__create_or_overwrite_file', {}),
        /blocked by server "bridge" policy: the MCP server is in read-only mode/i
      );
      const out = await mgr.callTool('bridge__ide_read_file', { path: 'a.txt' });
      assert.equal(out.text, 'called:ide_read_file');
    } finally {
      await mgr.closeAll();
      srv.close();
      await new Promise(r => srv.on('close', r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Local workspace coding tools (Track A)', () => {
  test('write, read, edit, patch, mkdir, list and run_command work inside the sandbox root', async () => {
    const dataDir = tmpdir('workspace');
    const ws = new WorkspaceTools({ dataDir });
    try {
      const root = ws.root();
      assert.equal(root, fs.realpathSync(path.join(dataDir, 'sandbox')));
      const status = ws.status();
      assert.equal(status.isSandbox, true);
      assert.equal(status.writable, true);
      assert.deepEqual(ws.tools().map(t => t.function.name), [...TOOL_NAMES]);
      assert.equal(ws.owns('ide_write_file'), false);

      const write = await ws.execute('write_file', { path: 'src/hello.txt', content: 'hello\nworld\n' });
      assert.equal(write.isError, false, write.text);
      assert.equal(fs.readFileSync(path.join(root, 'src/hello.txt'), 'utf8'), 'hello\nworld\n');

      const read = await ws.execute('read_file', { path: 'src/hello.txt' });
      assert.equal(read.isError, false);
      assert.equal(read.text, 'hello\nworld\n');

      const edit = await ws.execute('edit_file', { path: 'src/hello.txt', find: 'world', replace: 'there' });
      assert.equal(edit.isError, false, edit.text);
      assert.equal(readJson(edit.text).replaced, 1);
      assert.equal((await ws.execute('read_file', { path: 'src/hello.txt' })).text, 'hello\nthere\n');

      const patch = await ws.execute('patch_file', { path: 'src/hello.txt', find: 'there', replace: 'patched' });
      assert.equal(patch.isError, false, patch.text);
      assert.equal((await ws.execute('read_file', { path: 'src/hello.txt' })).text, 'hello\npatched\n');

      const mkdir = await ws.execute('mkdir', { path: 'nested/deep' });
      assert.equal(mkdir.isError, false, mkdir.text);
      assert.ok(fs.statSync(path.join(root, 'nested', 'deep')).isDirectory());
      const nestedWrite = await ws.execute('write_file', { path: 'nested/deep/a.txt', content: 'ok' });
      assert.equal(nestedWrite.isError, false, nestedWrite.text);

      const listed = await ws.execute('list_files', { path: '.', depth: 3 });
      assert.equal(listed.isError, false, listed.text);
      const entries = readJson(listed.text).entries.map(e => e.path);
      assert.ok(entries.includes('src/hello.txt'));
      assert.ok(entries.includes('nested/deep/a.txt'));

      const cmd = await ws.execute('run_command', {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ran-ok")'],
        cwd: '.'
      });
      assert.equal(cmd.isError, false, cmd.text);
      assert.match(cmd.text, /exit_code: 0/);
      assert.match(cmd.text, /ran-ok/);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('path traversal, outside absolute paths and symlink escapes are rejected', async () => {
    const dataDir = tmpdir('escape');
    const outsideDir = tmpdir('outside');
    const ws = new WorkspaceTools({ dataDir });
    try {
      const root = ws.root();
      const outsideFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideFile, 'secret');
      const attempts = [
        ['write_file', { path: '../escape.txt', content: 'bad' }],
        ['write_file', { path: outsideFile, content: 'bad' }],
        ['read_file', { path: outsideFile }],
        ['read_file', { path: '../../etc/passwd' }],
        ['edit_file', { path: '../x.txt', find: 'a', replace: 'b' }],
        ['mkdir', { path: '../evil-dir' }],
        ['list_files', { path: '..' }],
        ['run_command', { command: process.execPath, args: ['-e', '1'], cwd: '..' }],
        ['run_command', { command: 'cat', args: [outsideFile] }],
        ['run_command', { command: 'cat ../secret.txt' }]
      ];
      for (const [tool, args] of attempts) {
        const out = await ws.execute(tool, args);
        assert.equal(out.isError, true, `${tool} must reject escaping path: ${JSON.stringify(args)}`);
        assert.equal(out.error.code, 'PATH_ESCAPE', `${tool} error code: ${out.text}`);
        assert.match(out.text, /escapes the workspace root|outside the workspace root|parent-directory traversal/i);
      }
      assert.equal(fs.existsSync(path.join(dataDir, 'escape.txt')), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'evil-dir')), false);
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'secret');

      fs.symlinkSync(outsideDir, path.join(root, 'link-out'));
      const viaLink = await ws.execute('write_file', { path: 'link-out/via-link.txt', content: 'bad' });
      assert.equal(viaLink.isError, true);
      assert.equal(viaLink.error.code, 'PATH_ESCAPE');
      assert.equal(fs.existsSync(path.join(outsideDir, 'via-link.txt')), false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('active workspace root config overrides the sandbox', async () => {
    const dataDir = tmpdir('active-data');
    const activeDir = tmpdir('active-project');
    try {
      const config = { get: (key, fallback) => (key === 'workspace.root' ? activeDir : fallback) };
      const ws = new WorkspaceTools({ dataDir, config });
      assert.equal(ws.root(), fs.realpathSync(activeDir));
      assert.equal(ws.status().isSandbox, false);
      const write = await ws.execute('write_file', { path: 'project.txt', content: 'active' });
      assert.equal(write.isError, false, write.text);
      assert.equal(fs.readFileSync(path.join(activeDir, 'project.txt'), 'utf8'), 'active');
      const cfg = new Config(dataDir);
      assert.deepEqual(cfg.get('workspace'), { root: null });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(activeDir, { recursive: true, force: true });
    }
  });
});

describe('Fail-fast write guard', () => {
  test('a coding session with only read tools throws an explicit structured error before any model call', async () => {
    let requests = 0;
    const readOnlyTools = [
      { type: 'function', function: { name: 'ide_read_file', description: 'Read a workspace file', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'ide_search', description: 'Search workspace files', parameters: { type: 'object', properties: {} } } }
    ];
    await assert.rejects(
      () => BMAgentLoop.runAgentLoop({
        messages: [{ role: 'user', content: 'create a file' }],
        tools: readOnlyTools,
        sessionKind: 'coding',
        requestFn: async () => {
          requests++;
          return { content: 'should never run', toolCalls: [] };
        },
        callTool: async () => 'never'
      }),
      err => {
        assert.equal(err.code, 'NO_WRITABLE_TOOLS');
        assert.equal(err.structured.code, 'NO_WRITABLE_TOOLS');
        assert.match(err.message, /No writable tools are available for this coding session/);
        assert.match(err.message, /Nothing was sent to the model/);
        assert.deepEqual(err.structured.availableTools, ['ide_read_file', 'ide_search']);
        return true;
      }
    );
    assert.equal(requests, 0, 'no request is sent when no writable tool is available');
    assert.throws(
      () => BMAgentTools.requireWritableTools([], { sessionKind: 'build' }),
      err => err.code === 'NO_WRITABLE_TOOLS' && err.structured.sessionKind === 'build'
    );
  });

  test('all-write-disabled bridge session fails fast while a local workspace keeps it writable', () => {
    const dataDir = tmpdir('guard');
    try {
      const workspace = new WorkspaceTools({ dataDir });
      assert.throws(() => BMAgentTools.mergeSessionTools({
        localTools: [],
        mcpTools: BRIDGE_TOOLS,
        policy: READ_ONLY_CAPABILITIES,
        workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu',
        sessionKind: 'coding'
      }), err => {
        assert.equal(err.code, 'NO_WRITABLE_TOOLS');
        assert.equal(err.structured.code, 'NO_WRITABLE_TOOLS');
        assert.equal(err.structured.sessionKind, 'coding');
        assert.ok(err.structured.blockedTools.some(t => t.name === 'create_or_overwrite_file'));
        assert.ok(err.structured.availableTools.includes('ide_read_file'));
        assert.ok(!err.structured.availableTools.includes('create_or_overwrite_file'));
        return true;
      });

      const withLocal = BMAgentTools.mergeSessionTools({
        localTools: workspace.tools(),
        mcpTools: BRIDGE_TOOLS,
        policy: READ_ONLY_CAPABILITIES,
        workspaceRoot: '/home/livingroom/JAWBS/Black-Mirror-Ubuntu',
        sessionKind: 'coding'
      });
      assert.ok(withLocal.writableCount > 0);
      assert.equal(withLocal.tools.some(t => t.function.name === 'create_or_overwrite_file'), false);
      assert.ok(withLocal.tools.some(t => t.function.name === 'write_file'));
      assert.ok(withLocal.tools.some(t => t.function.name === 'ide_read_file'));
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
