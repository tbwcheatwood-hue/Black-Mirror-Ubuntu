'use strict';
/**
 * StreamClient tests — runs the renderer's streaming client in Node against
 * a local HTTP server emitting real SSE format, covering: delta accumulation,
 * reasoning channel (both field names), <think> tag stripping, usage capture,
 * abort mid-stream, and non-2xx error handling.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { StreamClient, StreamBatcher } = require('../renderer/js/streamclient');
const BMAgentLoop = require('../renderer/js/agentloop');
const { Conversations } = require('../main/core/conversations');

function sseServer(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function chunk(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

describe('StreamClient (SSE parsing)', () => {
  test('accumulates content, reasoning, usage and computes tps', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(res, { choices: [{ delta: { reasoning_content: 'pondering… ' } }] });
      chunk(res, { choices: [{ delta: { content: 'Hello' } }] });
      chunk(res, { choices: [{ delta: { content: ' world' } }] });
      chunk(res, { choices: [{ delta: { reasoning: 'more thoughts' } }] });
      chunk(res, { choices: [{ delta: { content: '!' } }] });
      chunk(res, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const deltas = [];
    const result = await StreamClient.chat({
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: d => deltas.push(d)
    });
    assert.equal(result.content, 'Hello world!');
    assert.equal(result.reasoning, 'pondering… more thoughts');
    assert.equal(result.usage.completion_tokens, 4);
    assert.ok(result.tps > 0);
    assert.equal(result.serverDone, true);
    assert.deepEqual(deltas.join(''), result.content);
    srv.close();
    await new Promise(r => srv.on('close', r));
  });

  test('strips raw <think> tags into the reasoning channel', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(res, { choices: [{ delta: { content: '<think>private chain</think>Answer' } }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const result = await StreamClient.chat({ baseUrl: `http://127.0.0.1:${port}`, messages: [] });
    assert.equal(result.content, 'Answer');
    assert.equal(result.reasoning, 'private chain');
    srv.close();
    await new Promise(r => srv.on('close', r));
  });

  test('abort mid-stream returns stopped with partial content', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(res, { choices: [{ delta: { content: 'partial' } }] });
      // never ends — client must abort
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const result = await StreamClient.chat({
      baseUrl: `http://127.0.0.1:${port}`, messages: [], signal: ac.signal
    });
    assert.equal(result.stopped, true);
    assert.equal(result.content, 'partial');
    srv.close();
    await new Promise(r => srv.on('close', r));
  });

  test('a stalled stream times out instead of hanging', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // never writes or ends
    });
    await assert.rejects(
      () => StreamClient.chat({ baseUrl: `http://127.0.0.1:${port}`, messages: [], idleTimeoutMs: 120 }),
      /No response from the engine/s
    );
    srv.close();
    await new Promise(r => srv.on('close', r));
  });

  test('HTTP errors surface a readable message', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(503);
      res.end('{"error":{"message":"model is loading"}}');
    });
    await assert.rejects(
      () => StreamClient.chat({ baseUrl: `http://127.0.0.1:${port}`, messages: [] }),
      /503.*model is loading/s
    );
    srv.close();
    await new Promise(r => srv.on('close', r));
  });

  test('complete() returns the full non-streaming body', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }], usage: {} }));
    });
    const j = await StreamClient.complete({ baseUrl: `http://127.0.0.1:${port}`, messages: [] });
    assert.equal(j.choices[0].message.content, 'pong');
    srv.close();
    await new Promise(r => srv.on('close', r));
  });
});

describe('Agent tool-call streaming and loop', () => {
  test('assembles fragmented tool_calls by index', async () => {
    const { srv, port } = await sseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_', arguments: '{"pa' } }] } }] });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: 'th":"/tmp/x"}' } }] } }] });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'write_file', arguments: '{"path":"/tmp/y",' } }] } }] });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '"content":"hi"}' } }] } }] });
      chunk(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const result = await StreamClient.chat({ baseUrl: `http://127.0.0.1:${port}`, messages: [] });
    assert.equal(result.finishReason, 'tool_calls');
    assert.equal(result.toolCalls.length, 2);
    assert.equal(result.toolCalls[0].id, 'call_a');
    assert.equal(result.toolCalls[0].function.name, 'read_file');
    assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { path: '/tmp/x' });
    assert.equal(result.toolCalls[1].id, 'call_b');
    assert.equal(result.toolCalls[1].function.name, 'write_file');
    assert.deepEqual(JSON.parse(result.toolCalls[1].function.arguments), { path: '/tmp/y', content: 'hi' });
    srv.close();
    await new Promise(r => srv.on('close', r));
  });

  test('recovers common malformed tool arguments', () => {
    assert.deepEqual(BMAgentLoop.parseToolArguments('```json\n{"path":"/tmp/a",}\n```').args, { path: '/tmp/a' });
    assert.deepEqual(BMAgentLoop.parseToolArguments('prefix {"a":1} suffix').args, { a: 1 });
    assert.deepEqual(BMAgentLoop.parseToolArguments('').args, {});
    assert.equal(BMAgentLoop.parseToolArguments('{"a":').ok, false);
  });

  test('runs multiple turns, feeds tool results back and stops on a normal answer', async () => {
    let round = 0;
    let secondMessages = null;
    const calls = [];
    const requestFn = async (messages) => {
      round++;
      if (round === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/tmp/x"}' } }]
        };
      }
      secondMessages = messages;
      return { content: 'final answer', usage: { prompt_tokens: 10, completion_tokens: 2 }, tps: 5 };
    };
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      requestFn,
      callTool: async (name, args) => { calls.push({ name, args }); return { text: 'file body' }; },
      approve: async () => 'once'
    });
    assert.equal(result.content, 'final answer');
    assert.equal(result.toolLoopExceeded, false);
    assert.equal(result.rounds.length, 2);
    assert.deepEqual(calls, [{ name: 'read_file', args: { path: '/tmp/x' } }]);
    const assistantCall = secondMessages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(assistantCall, 'assistant tool_calls message is fed back');
    const toolMsg = secondMessages.find(m => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_1');
    assert.equal(toolMsg.name, 'read_file');
    assert.equal(toolMsg.content, 'file body');
  });

  test('stops at the max-step cap', async () => {
    let requests = 0;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      maxSteps: 2,
      requestFn: async () => {
        requests++;
        return { content: '', toolCalls: [{ id: 'call_' + requests, type: 'function', function: { name: 'read_file', arguments: '{}' } }] };
      },
      callTool: async () => 'ok',
      approve: async () => 'once'
    });
    assert.equal(requests, 2);
    assert.equal(result.toolLoopExceeded, true);
    assert.equal(result.toolCalls.length, 2);
    assert.equal(result.maxSteps, 2);
  });

  test('default max-step cap is 15 when maxSteps is omitted', async () => {
    let requests = 0;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      requestFn: async () => {
        requests++;
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_' + requests, type: 'function', function: { name: 'read_file', arguments: '{}' } }]
        };
      },
      callTool: async () => 'ok',
      approve: async () => 'once'
    });
    assert.equal(requests, 15);
    assert.equal(result.maxSteps, 15);
    assert.equal(result.toolLoopExceeded, true);
    assert.equal(result.toolCalls.length, 15);
  });

  test('denied calls are reported to the model and never executed', async () => {
    let round = 0;
    let executed = false;
    let sawDenial = false;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }],
      requestFn: async (messages) => {
        round++;
        if (round === 1) return { content: '', toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{}' } }] };
        sawDenial = messages.some(m => m.role === 'tool' && /denied/i.test(m.content));
        return { content: 'ok without tool' };
      },
      callTool: async () => { executed = true; return 'must not run'; },
      approve: async () => 'deny'
    });
    assert.equal(executed, false);
    assert.equal(sawDenial, true);
    assert.equal(result.toolCalls[0].approved, false);
    assert.equal(result.toolCalls[0].decision, 'deny');
  });

  test('unrecoverable arguments become a tool error and the loop continues', async () => {
    let round = 0;
    let executed = false;
    let sawError = false;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      requestFn: async (messages) => {
        round++;
        if (round === 1) return { content: '', toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"broken":' } }] };
        sawError = messages.some(m => m.role === 'tool' && /invalid JSON arguments/i.test(m.content));
        return { content: 'recovered' };
      },
      callTool: async () => { executed = true; return 'must not run'; },
      approve: async () => 'once'
    });
    assert.equal(executed, false);
    assert.equal(sawError, true);
    assert.equal(result.content, 'recovered');
    assert.equal(result.toolCalls[0].isError, true);
  });

  test('abort stops the loop without another completion turn', async () => {
    const ac = new AbortController();
    let requests = 0;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      signal: ac.signal,
      requestFn: async () => {
        requests++;
        return { content: '', toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] };
      },
      callTool: async () => { ac.abort(); return 'ok'; },
      approve: async () => 'once'
    });
    assert.equal(requests, 1);
    assert.equal(result.stopped, true);
    assert.equal(result.toolLoopExceeded, false);
  });

  test('conversation persistence keeps tool_calls and role:tool messages', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-agent-conv-'));
    try {
      const conversations = new Conversations(dir);
      const conv = conversations.create({ title: 'agent' });
      conversations.appendMessage(conv.id, { role: 'user', content: 'go' });
      conversations.appendMessage(conv.id, {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/tmp/x"}' } }]
      });
      conversations.appendMessage(conv.id, {
        role: 'tool',
        tool_call_id: 'call_1',
        name: 'read_file',
        content: 'file body'
      });
      const reloaded = new Conversations(dir);
      const got = reloaded.get(conv.id);
      const assistant = got.messages.find(m => m.role === 'assistant');
      assert.deepEqual(assistant.tool_calls, [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/tmp/x"}' } }]);
      const tool = got.messages.find(m => m.role === 'tool');
      assert.equal(tool.tool_call_id, 'call_1');
      assert.equal(tool.name, 'read_file');
      assert.equal(tool.content, 'file body');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bridge fallback exposes MCP status and tools in preview mode', async () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'bridge.js'), 'utf8');
    class MockBridge {
      constructor() {
        this.mcp = {
          list: async () => ({ servers: [], tools: [] }),
          callTool: async () => { throw new Error('MCP tools are not available in preview mode'); }
        };
      }
    }
    class HttpBridge {}
    const sandbox = {
      window: {},
      MockBridge,
      HttpBridge,
      wantLive: () => false,
      apiUrl: () => '',
      console
    };
    vm.runInNewContext(code, sandbox);
    const bridge = sandbox.window.Bridge;
    const status = await bridge.mcp.status();
    assert.equal(status.connected, false);
    assert.equal(status.toolCount, 0);
    const listed = await bridge.mcp.listTools();
    assert.deepEqual(listed.tools, []);
    assert.equal(typeof sandbox.window.api.mcpCallTool, 'function');
    await assert.rejects(() => sandbox.window.api.mcpCallTool('read_file', {}), /preview mode/);
  });
});

describe('StreamBatcher (RAF batching)', () => {
  function fakeScheduler() {
    let now = 0;
    let nextId = 1;
    let queue = [];
    return {
      now: () => now,
      advance: ms => { now += ms; },
      requestFrame: cb => { const id = nextId++; queue.push({ id, cb }); return id; },
      cancelFrame: id => { queue = queue.filter(x => x.id !== id); },
      tick: () => { const q = queue; queue = []; for (const x of q) x.cb(now); },
      pending: () => queue.length
    };
  }

  test('coalesces many deltas into one frame flush', () => {
    const sched = fakeScheduler();
    const flushes = [];
    const b = new StreamBatcher({
      onFlush: text => flushes.push(text),
      now: sched.now,
      requestFrame: sched.requestFrame,
      cancelFrame: sched.cancelFrame
    });
    b.push('Hel');
    b.push('lo');
    assert.deepEqual(flushes, []);
    sched.tick();
    assert.deepEqual(flushes, ['Hello']);
    assert.equal(b.pending, '');
    b.dispose();
  });

  test('caps flushes to the minimum frame interval', () => {
    const sched = fakeScheduler();
    const flushes = [];
    const b = new StreamBatcher({
      onFlush: text => flushes.push(text),
      minIntervalMs: 33,
      now: sched.now,
      requestFrame: sched.requestFrame,
      cancelFrame: sched.cancelFrame
    });
    b.push('a');
    sched.tick();
    assert.deepEqual(flushes, ['a']);
    sched.advance(10);
    b.push('b');
    sched.tick();
    assert.deepEqual(flushes, ['a'], 'too soon to render again');
    sched.advance(30);
    sched.tick();
    assert.deepEqual(flushes, ['a', 'b']);
    b.dispose();
  });

  test('max delay flushes even when the frame interval is long', () => {
    const sched = fakeScheduler();
    const flushes = [];
    const b = new StreamBatcher({
      onFlush: text => flushes.push(text),
      minIntervalMs: 1000,
      maxDelayMs: 100,
      now: sched.now,
      requestFrame: sched.requestFrame,
      cancelFrame: sched.cancelFrame
    });
    b.push('a');
    sched.tick();
    assert.deepEqual(flushes, ['a']);
    sched.advance(10);
    b.push('b');
    sched.tick();
    assert.deepEqual(flushes, ['a']);
    sched.advance(100);
    sched.tick();
    assert.deepEqual(flushes, ['a', 'b']);
    b.dispose();
  });

  test('flushNow renders pending text and cancels the frame', () => {
    const sched = fakeScheduler();
    const flushes = [];
    const b = new StreamBatcher({
      onFlush: text => flushes.push(text),
      now: sched.now,
      requestFrame: sched.requestFrame,
      cancelFrame: sched.cancelFrame
    });
    b.push('tail');
    assert.equal(sched.pending(), 1);
    b.flushNow();
    assert.deepEqual(flushes, ['tail']);
    assert.equal(sched.pending(), 0);
    sched.tick();
    assert.deepEqual(flushes, ['tail']);
    b.dispose();
  });
});
