'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { Config } = require('../main/core/config');
const { McpManager } = require('../main/mcp');
const BMToolLoop = require('../renderer/js/toolloop');
const { StreamClient } = require('../renderer/js/streamclient');

const FAKE_SERVER = path.join(__dirname, 'helpers', 'fake-mcp-server.js');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-mcp-' + name + '-'));
}

function sseServer(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function chunk(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function httpMcpServer() {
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
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'http-fake', version: '1' } };
        } else if (msg.method === 'tools/list') {
          result = {
            tools: [{
              name: 'echo',
              description: 'Echo text',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
            }]
          };
        } else if (msg.method === 'tools/call') {
          result = { content: [{ type: 'text', text: 'http:' + ((msg.params && msg.params.arguments && msg.params.arguments.text) || '') }] };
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

describe('MCP client manager', () => {
  test('connects to a real stdio MCP server, discovers tools and calls one', async () => {
    const dir = tmpdir('stdio');
    const cfg = new Config(dir);
    cfg.set('mcp.servers', [{
      id: 'fake',
      label: 'Fake MCP',
      transport: 'stdio',
      command: process.execPath,
      args: [FAKE_SERVER]
    }]);
    const mgr = new McpManager(cfg, console);
    try {
      const st = await mgr.refresh();
      assert.equal(st.servers.length, 1);
      assert.equal(st.servers[0].status, 'connected', st.servers[0].error || '');
      assert.equal(st.tools.length, 2);
      const tools = await mgr.openAITools();
      const echo = tools.find(t => t.function.name === 'fake__echo');
      assert.ok(echo, 'tool is exposed in OpenAI format');
      assert.equal(echo.type, 'function');
      assert.equal(echo.function.parameters.type, 'object');

      const out = await mgr.callTool('fake__echo', { text: 'hi' });
      assert.equal(out.text, 'echo:hi');
      assert.equal(out.isError, false);
      const failed = await mgr.callTool('fake__fail', {});
      assert.equal(failed.isError, true);
      assert.equal(failed.text, 'boom');

      await mgr.setApproval('fake__echo', true);
      const listed = await mgr.list();
      assert.equal(listed.approvals['fake__echo'], true);
    } finally {
      await mgr.closeAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('connects to an HTTP MCP server and calls a tool', async () => {
    const dir = tmpdir('http');
    const cfg = new Config(dir);
    const { srv, port } = await httpMcpServer();
    cfg.set('mcp.servers', [{
      id: 'web',
      label: 'HTTP MCP',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`
    }]);
    const mgr = new McpManager(cfg, console);
    try {
      const st = await mgr.refresh();
      assert.equal(st.servers[0].status, 'connected', st.servers[0].error || '');
      assert.equal(st.tools.length, 1);
      const out = await mgr.callTool('web__echo', { text: 'yo' });
      assert.equal(out.text, 'http:yo');
    } finally {
      await mgr.closeAll();
      srv.close();
      await new Promise(r => srv.on('close', r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MCP tool-call loop', () => {
  const tools = [{ type: 'function', function: { name: 'fake__echo', description: 'echo', parameters: { type: 'object' } } }];

  test('executes an approved tool and feeds the result back to the model', async () => {
    let round = 0;
    let secondMessages = null;
    const calls = [];
    const requestFn = async (messages) => {
      round++;
      if (round === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'fake__echo', arguments: '{"text":"hi"}' } }]
        };
      }
      secondMessages = messages;
      return { content: 'final answer', usage: { prompt_tokens: 10, completion_tokens: 2 }, tps: 5 };
    };
    const result = await BMToolLoop.runToolLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools,
      requestFn,
      callTool: async (name, args) => { calls.push({ name, args }); return { text: 'echo:hi' }; },
      approve: async () => 'once'
    });
    assert.equal(result.content, 'final answer');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].approved, true);
    assert.equal(result.toolCalls[0].result, 'echo:hi');
    assert.deepEqual(calls, [{ name: 'fake__echo', args: { text: 'hi' } }]);
    const toolMsg = secondMessages.find(m => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_1');
    assert.equal(toolMsg.content, 'echo:hi');
    const assistantCall = secondMessages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(assistantCall, 'assistant tool_calls message is fed back');
  });

  test('denied tool calls are reported to the model and never executed', async () => {
    let round = 0;
    let sawDenied = false;
    const requestFn = async (messages) => {
      round++;
      if (round === 1) {
        return { content: '', toolCalls: [{ id: 'call_2', type: 'function', function: { name: 'fake__echo', arguments: '{}' } }] };
      }
      sawDenied = messages.some(m => m.role === 'tool' && /denied/i.test(m.content));
      return { content: 'ok without tool' };
    };
    const result = await BMToolLoop.runToolLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools,
      requestFn,
      callTool: async () => { throw new Error('must not execute'); },
      approve: async () => 'deny'
    });
    assert.equal(sawDenied, true);
    assert.equal(result.toolCalls[0].approved, false);
    assert.equal(result.toolCalls[0].decision, 'deny');
  });

  test('always-allow decisions are recorded and the loop stops at maxRounds', async () => {
    let calls = 0;
    const requestFn = async () => ({
      content: '',
      toolCalls: [{ id: 'call_' + (++calls), type: 'function', function: { name: 'fake__echo', arguments: '{}' } }]
    });
    const result = await BMToolLoop.runToolLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools,
      requestFn,
      callTool: async () => 'ok',
      approve: async () => 'always',
      maxRounds: 2
    });
    assert.equal(result.toolLoopExceeded, true);
    assert.equal(result.toolCalls.length, 2);
    assert.equal(result.toolCalls[0].decision, 'always');
  });
});

describe('StreamClient tool-call streaming', () => {
  test('sends tools and assembles fragmented tool_calls from SSE', async () => {
    let body = null;
    const { srv, port } = await sseServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        body = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        chunk(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'fake__echo', arguments: '{"text":' } }] } }] });
        chunk(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"hi"}' } }] } }] });
        chunk(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    const result = await StreamClient.chat({
      baseUrl: `http://127.0.0.1:${port}`,
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'fake__echo', parameters: { type: 'object' } } }]
    });
    assert.ok(Array.isArray(body.tools) && body.tools.length === 1, 'tools are sent to the engine');
    assert.equal(result.finishReason, 'tool_calls');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].id, 'call_1');
    assert.equal(result.toolCalls[0].function.name, 'fake__echo');
    assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { text: 'hi' });
    srv.close();
    await new Promise(r => srv.on('close', r));
  });
});
