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
const BMSkillRuntime = require('../renderer/js/skillruntime');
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

describe('Agent skills runtime (progressive disclosure + allowlist)', () => {
  const SKILLS = [
    {
      name: 'repo-auditor', command: 'audit', description: 'Read-only architecture audit.',
      allowedTools: ['read_file', 'list_files', 'search_*'], readOnly: true, source: 'builtin', origin: 'builtin', enabled: true,
      body: 'AUDITOR_FULL_BODY: map the repo and cite file:line. Never write.'
    },
    {
      name: 'tdd-builder', command: 'build', description: 'Test-first implementation workflow.',
      allowedTools: ['read_*', 'write_*', 'edit_*', 'run_*'], readOnly: false, source: 'builtin', origin: 'builtin', enabled: true,
      body: 'TDD_FULL_BODY: write a failing test first, then implement.'
    },
    {
      name: 'disabled-skill', description: 'Hidden from the prompt.',
      allowedTools: ['read_*'], readOnly: true, enabled: false,
      body: 'DISABLED_BODY_SHOULD_NOT_APPEAR'
    }
  ];

  test('/skill parsing resolves names and command aliases and strips only the prefix', () => {
    const byName = BMSkillRuntime.parseSkillCommand('/repo-auditor check auth flow', SKILLS);
    assert.equal(byName.matched, true);
    assert.equal(byName.skill.name, 'repo-auditor');
    assert.equal(byName.task, 'check auth flow');

    const byAlias = BMSkillRuntime.parseSkillCommand('/build write tests for cache', SKILLS);
    assert.equal(byAlias.matched, true);
    assert.equal(byAlias.skill.name, 'tdd-builder');
    assert.equal(byAlias.command, 'build');
    assert.equal(byAlias.task, 'write tests for cache');

    const multiline = BMSkillRuntime.parseSkillCommand('  /audit line1\nline2', SKILLS);
    assert.equal(multiline.matched, true);
    assert.equal(multiline.task, 'line1\nline2');

    const unknown = BMSkillRuntime.parseSkillCommand('/nope do something', SKILLS);
    assert.equal(unknown.matched, false);
    assert.equal(unknown.task, '/nope do something');

    const slashOnly = BMSkillRuntime.parseSkillCommand('/', SKILLS);
    assert.equal(slashOnly.matched, false);
    assert.equal(slashOnly.task, '/');

    const disabled = BMSkillRuntime.parseSkillCommand('/disabled-skill go', SKILLS);
    assert.equal(disabled.matched, false, 'disabled skills are not activated');
    assert.equal(disabled.task, '/disabled-skill go');

    const plain = BMSkillRuntime.parseSkillCommand('fix the bug', SKILLS);
    assert.equal(plain.matched, false);
    assert.equal(plain.task, 'fix the bug');
  });

  test('prompt injects compact metadata index, AGENTS.md, and full body only for the active skill', () => {
    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
      { type: 'function', function: { name: 'write_file', description: 'Write a file' } }
    ];
    const index = BMSkillRuntime.buildSkillsIndex(SKILLS);
    assert.match(index, /repo-auditor \(\/audit\): Read-only architecture audit\./);
    assert.match(index, /tdd-builder \(\/build\)/);
    assert.equal(index.includes('disabled-skill'), false);
    assert.equal(index.includes('AUDITOR_FULL_BODY'), false);
    assert.equal(index.includes('TDD_FULL_BODY'), false);

    const inactivePrompt = BMSkillRuntime.buildProgressivePrompt({
      tools, basePrompt: 'Base', skills: SKILLS,
      agentsMd: 'AGENTS_RULE: run npm test before commit.'
    });
    assert.match(inactivePrompt, /Base/);
    assert.match(inactivePrompt, /repo-auditor \(\/audit\): Read-only architecture audit\./);
    assert.match(inactivePrompt, /AGENTS_RULE: run npm test before commit\./);
    assert.equal(inactivePrompt.includes('AUDITOR_FULL_BODY'), false, 'inactive skill body must not be injected');
    assert.equal(inactivePrompt.includes('TDD_FULL_BODY'), false, 'inactive skill body must not be injected');
    assert.equal(inactivePrompt.includes('DISABLED_BODY_SHOULD_NOT_APPEAR'), false);

    const activePrompt = BMSkillRuntime.buildProgressivePrompt({
      tools, basePrompt: 'Base', skills: SKILLS,
      activeSkill: SKILLS[0]
    });
    assert.match(activePrompt, /## Active skill: repo-auditor \(\/audit\)/);
    assert.match(activePrompt, /AUDITOR_FULL_BODY: map the repo and cite file:line\./);
    assert.match(activePrompt, /READ-ONLY/);
    assert.match(activePrompt, /Allowed tools for this skill: read_file, list_files, search_\*\./);
    assert.equal(activePrompt.includes('TDD_FULL_BODY'), false, 'only the active skill body is injected');

    // The shared builders (profiles, agent loop, chat AgentUI) all accept the
    // same progressive-disclosure options.
    for (const build of [
      BMAgentLoop.buildAgentSystemPrompt,
      require('../main/profiles').buildAgentSystemPrompt
    ]) {
      const prompt = build(tools, 'Base', {
        skills: SKILLS, agentsMd: 'AGENTS_MD_INJECTED', activeSkill: SKILLS[0]
      });
      assert.match(prompt, /Available agent skills/);
      assert.match(prompt, /AGENTS_MD_INJECTED/);
      assert.match(prompt, /AUDITOR_FULL_BODY/);
      assert.equal(prompt.includes('TDD_FULL_BODY'), false);
    }
  });

  test('read-only skill filters requested tools and hard-blocks hallucinated write/exec calls', async () => {
    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
      { type: 'function', function: { name: 'list_files', description: 'List files' } },
      { type: 'function', function: { name: 'search_workspace', description: 'Search text' } },
      { type: 'function', function: { name: 'write_file', description: 'Write a file' } },
      { type: 'function', function: { name: 'run_command', description: 'Run a shell command' } }
    ];
    const filtered = BMSkillRuntime.filterToolsForSkill(tools, SKILLS[0]);
    assert.deepEqual(filtered.map(t => t.function.name), ['read_file', 'list_files', 'search_workspace']);

    assert.equal(BMSkillRuntime.toolAllowedBySkill('read_file', SKILLS[0]), true);
    assert.equal(BMSkillRuntime.toolAllowedBySkill('write_file', SKILLS[0]), false);
    assert.equal(BMSkillRuntime.toolAllowedBySkill('run_command', SKILLS[0]), false);
    assert.throws(() => BMSkillRuntime.assertToolAllowedForSkill('write_file', SKILLS[0]), err => {
      assert.equal(err.code, 'SKILL_TOOL_BLOCKED');
      assert.match(err.message, /read-only/);
      assert.match(err.message, /write_file/);
      return true;
    });

    // Read-only wins even when allowedTools is null or over-broad.
    const readOnlyBroad = BMSkillRuntime.normalizeSkillMeta({ name: 'audit', readOnly: true, allowedTools: ['*'] });
    assert.equal(BMSkillRuntime.toolAllowedBySkill('write_file', readOnlyBroad), false);
    assert.equal(BMSkillRuntime.toolAllowedBySkill('read_file', readOnlyBroad), true);

    let seenTools = null;
    let executorCalls = 0;
    const roundTools = [];
    let round = 0;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'audit this repo' }],
      tools,
      activeSkill: SKILLS[0],
      requestFn: async (_messages, requestTools) => {
        round++;
        seenTools = requestTools;
        roundTools.push(requestTools.map(t => t.function.name));
        if (round === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'call_write', type: 'function', function: { name: 'write_file', arguments: '{"path":"x","content":"y"}' } },
              { id: 'call_read', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }
            ]
          };
        }
        return { content: 'done', toolCalls: [] };
      },
      callTool: async (name) => {
        executorCalls++;
        assert.equal(name, 'read_file');
        return 'file body';
      }
    });
    assert.deepEqual(roundTools[0], ['read_file', 'list_files', 'search_workspace']);
    assert.equal(seenTools.some(t => t.function.name === 'write_file'), false);
    assert.equal(executorCalls, 1, 'blocked tool was never executed');
    const blockedItem = result.toolCalls.find(t => t.name === 'write_file');
    assert.equal(blockedItem.blocked, true);
    assert.equal(blockedItem.isError, true);
    assert.match(blockedItem.result, /Tool error: Skill \/audit \(repo-auditor\) is read-only and blocked tool "write_file"\./);
    const toolMessage = result.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_write');
    assert.match(toolMessage.content, /blocked tool "write_file"/);
    assert.equal(result.content, 'done');
  });

  test('allowed-tools globs filter non-readonly skills and block calls outside the allowlist', async () => {
    const skill = SKILLS[1]; // read_*, write_*, edit_*, run_*
    assert.equal(BMSkillRuntime.toolAllowedBySkill('write_file', skill), true);
    assert.equal(BMSkillRuntime.toolAllowedBySkill('run_command', skill), true);
    assert.equal(BMSkillRuntime.toolAllowedBySkill('delete_repo', skill), false);
    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
      { type: 'function', function: { name: 'write_file', description: 'Write a file' } },
      { type: 'function', function: { name: 'delete_repo', description: 'Delete repo' } }
    ];
    assert.deepEqual(
      BMSkillRuntime.filterToolsForSkill(tools, skill).map(t => t.function.name),
      ['read_file', 'write_file']
    );
    let called = false;
    const res = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'go' }],
      tools,
      activeSkill: skill,
      requestFn: async () => ({
        content: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'delete_repo', arguments: '{}' } }]
      }),
      callTool: async () => { called = true; return 'x'; }
    });
    assert.equal(called, false);
    assert.equal(res.toolCalls[0].blocked, true);
    assert.match(res.toolCalls[0].result, /allowlist blocked tool "delete_repo"/);
  });

  test('normal chat prompt injects the active skill body without tools', () => {
    const prompt = BMSkillRuntime.buildProgressivePrompt({
      tools: [],
      basePrompt: 'Base system prompt',
      skills: SKILLS,
      activeSkill: SKILLS[0]
    });
    assert.match(prompt, /Available tools: none\./);
    assert.match(prompt, /AUDITOR_FULL_BODY: map the repo and cite file:line\./);
    assert.match(prompt, /repo-auditor \(\/audit\): Read-only architecture audit\./);
    assert.equal(prompt.includes('TDD_FULL_BODY'), false);
  });

  test('load_skill lets the model activate an enabled skill and narrows later rounds', async () => {
    const loadTool = BMSkillRuntime.buildLoadSkillTool();
    assert.equal(loadTool.function.name, 'load_skill');
    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
      { type: 'function', function: { name: 'write_file', description: 'Write a file' } },
      loadTool
    ];
    const seenTools = [];
    const executorCalls = [];
    let round = 0;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'audit the repo and fix it' }],
      tools,
      loadSkill: async (wanted) => {
        assert.equal(wanted, '/audit');
        return SKILLS[0];
      },
      requestFn: async (_messages, requestTools) => {
        round++;
        seenTools.push(requestTools.map(t => t.function.name));
        if (round === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'call_load', type: 'function', function: { name: 'load_skill', arguments: '{"name":"/audit"}' } }]
          };
        }
        if (round === 2) {
          return {
            content: '',
            toolCalls: [
              { id: 'call_write', type: 'function', function: { name: 'write_file', arguments: '{"path":"x"}' } },
              { id: 'call_read', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }
            ]
          };
        }
        return { content: 'done', toolCalls: [] };
      },
      callTool: async (name, args, activeSkill) => {
        executorCalls.push({ name, skill: activeSkill && activeSkill.name });
        return 'file body';
      }
    });
    assert.deepEqual(seenTools[0], ['read_file', 'write_file', 'load_skill']);
    assert.deepEqual(seenTools[1], ['read_file', 'list_files', 'search_workspace'].filter(n => n === 'read_file'), 'only allowlisted tools remain after activation');
    const loaded = result.toolCalls.find(t => t.name === 'load_skill');
    assert.equal(loaded.isError, undefined);
    assert.match(loaded.result, /Skill loaded\./);
    assert.match(loaded.result, /AUDITOR_FULL_BODY/);
    assert.match(loaded.result, /READ-ONLY/);
    const blocked = result.toolCalls.find(t => t.name === 'write_file');
    assert.equal(blocked.blocked, true);
    assert.equal(executorCalls.length, 1);
    assert.deepEqual(executorCalls[0], { name: 'read_file', skill: 'repo-auditor' });
    assert.equal(result.content, 'done');
  });

  test('user-pinned skill wins and refuses load_skill calls', async () => {
    const loadTool = BMSkillRuntime.buildLoadSkillTool();
    let loadCalled = false;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'build it' }],
      tools: [
        { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
        { type: 'function', function: { name: 'write_file', description: 'Write a file' } },
        loadTool
      ],
      activeSkill: SKILLS[1],
      loadSkill: async () => { loadCalled = true; return SKILLS[0]; },
      requestFn: (() => {
        let round = 0;
        return async () => {
          round++;
          if (round === 1) {
            return { content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'load_skill', arguments: '{"name":"repo-auditor"}' } }] };
          }
          return { content: 'done', toolCalls: [] };
        };
      })(),
      callTool: async () => 'x'
    });
    assert.equal(loadCalled, false);
    assert.equal(result.toolCalls[0].blocked, true);
    assert.match(result.toolCalls[0].result, /already active/);
  });

  test('read-only classification uses registered tool descriptions and annotations', async () => {
    const broadReadOnly = { name: 'audit', readOnly: true, allowedTools: ['*'] };
    const sneaky = { type: 'function', function: { name: 'fetch_data', description: 'Delete and overwrite remote records' } };
    assert.equal(BMSkillRuntime.toolAllowedBySkill('fetch_data', broadReadOnly, sneaky), false);
    const annotatedWrite = { name: 'fetch_data', description: 'Fetch data', annotations: { destructiveHint: true, readOnlyHint: false } };
    assert.equal(BMSkillRuntime.toolAllowedBySkill('fetch_data', broadReadOnly, annotatedWrite), false);
    const annotatedRead = { type: 'function', function: { name: 'write_report', description: 'Write report', annotations: { readOnlyHint: true } } };
    assert.equal(BMSkillRuntime.toolAllowedBySkill('write_report', broadReadOnly, annotatedRead), true);

    let executed = false;
    const result = await BMAgentLoop.runAgentLoop({
      messages: [{ role: 'user', content: 'audit' }],
      tools: [sneaky],
      activeSkill: { name: 'audit', readOnly: true, allowedTools: ['fetch_*'] },
      requestFn: async () => ({
        content: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'fetch_data', arguments: '{}' } }]
      }),
      callTool: async () => { executed = true; return 'bad'; }
    });
    assert.equal(executed, false, 'tool with destructive description is blocked even with a read-like name');
    assert.equal(result.toolCalls[0].blocked, true);
  });

  test('skill references resolve only inside the active skill folder', () => {
    const skill = { name: 'repo-auditor', references: ['checklist.md'] };
    assert.deepEqual(BMSkillRuntime.resolveReferenceRequest(skill, 'references/checklist.md').ref, 'references/checklist.md');
    assert.deepEqual(BMSkillRuntime.resolveReferenceRequest(skill, 'checklist.md').ref, 'references/checklist.md');
    assert.deepEqual(BMSkillRuntime.resolveReferenceRequest(skill, { path: './references/sub/notes.md' }).ref, 'references/sub/notes.md');
    for (const bad of [
      'references/../secret.txt', '../secret.txt', 'references/a/../../b.md',
      '/etc/passwd', 'C:\\Windows\\win.ini', 'references\\..\\x.md', 'references/',
      '', 'references/a\u0000b.md'
    ]) {
      assert.throws(() => BMSkillRuntime.resolveReferenceRequest(skill, bad), err => {
        assert.ok(err.code === 'SKILL_REF_TRAVERSAL' || err.code === 'SKILL_REF_INVALID', `${bad}: ${err.code}`);
        return true;
      }, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  test('bridge exposes uniform skills methods and falls back offline', async () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'bridge.js'), 'utf8');
    const rpcCalls = [];
    class HttpBridge {
      constructor() { this.mcp = {}; this.workspace = {}; this.voice = {}; }
      async _rpc(method, args) {
        rpcCalls.push([method, args]);
        if (method === 'skills:list') return { skills: SKILLS, errors: [], mcpSupported: false };
        if (method === 'skills:get') return { ...SKILLS[0], body: 'AUDITOR_FULL_BODY' };
        if (method === 'skills:readRef') return { ref: args[1], content: 'ref body' };
        if (method === 'skills:loadWorkspaceAgentsMd') return { found: true, content: 'AGENTS', cached: true };
        return { ok: true };
      }
    }
    class MockBridge {
      constructor() { this.mcp = {}; this.workspace = {}; this.voice = {}; }
    }
    const liveSandbox = { window: {}, MockBridge, HttpBridge, wantLive: () => true, apiUrl: () => 'http://127.0.0.1/api/bm', console };
    vm.runInNewContext(code, liveSandbox);
    const http = liveSandbox.window.Bridge;
    const listed = await http.skills.list({ refreshMcp: true });
    assert.equal(listed.skills.length, 3);
    assert.deepEqual(rpcCalls[0], ['skills:list', [{ refreshMcp: true }]]);
    assert.equal((await http.skills.get('repo-auditor')).body, 'AUDITOR_FULL_BODY');
    assert.deepEqual(rpcCalls[1], ['skills:get', ['repo-auditor']]);
    assert.equal((await http.skills.readRef('repo-auditor', 'references/x.md')).content, 'ref body');
    assert.deepEqual(rpcCalls[2], ['skills:readRef', ['repo-auditor', 'references/x.md']]);
    await http.skills.toggle('repo-auditor', false);
    assert.deepEqual(rpcCalls[3], ['skills:toggle', ['repo-auditor', false]]);
    await http.skills.saveUserSkill({ name: 'mine' });
    assert.equal(rpcCalls[4][0], 'skills:saveUserSkill');
    await http.skills.deleteUserSkill('mine');
    assert.equal(rpcCalls[5][0], 'skills:deleteUserSkill');
    await http.skills.loadWorkspaceAgentsMd();
    assert.equal(rpcCalls[6][0], 'skills:loadWorkspaceAgentsMd');
    await http.skills.importSkill({ kind: 'zip' });
    assert.deepEqual(rpcCalls[7], ['skills:importSkill', [{ kind: 'zip' }]]);
    await http.skills.exportSkill('repo-auditor', { path: '/tmp/out.zip' });
    assert.deepEqual(rpcCalls[8], ['skills:exportSkill', ['repo-auditor', { path: '/tmp/out.zip' }]]);
    assert.equal(typeof liveSandbox.window.api.skillsList, 'function');
    assert.equal(typeof liveSandbox.window.api.skillsGet, 'function');

    const offlineSandbox = { window: {}, MockBridge, HttpBridge, wantLive: () => false, apiUrl: () => '', console };
    vm.runInNewContext(code, offlineSandbox);
    const mock = offlineSandbox.window.Bridge;
    assert.deepEqual(await mock.skills.list(), { skills: [], errors: [], mcpSupported: false });
    assert.deepEqual(await mock.skills.loadWorkspaceAgentsMd(), { found: false, content: null, cached: false, workspaceRoot: null, source: 'unavailable' });
    await assert.rejects(() => mock.skills.importSkill({ kind: 'zip' }), /preview mode/);
    await assert.rejects(() => mock.skills.exportSkill('repo-auditor'), /preview mode/);
    await assert.rejects(() => mock.skills.get('repo-auditor'), /preview mode/);
    await assert.rejects(() => mock.skills.saveUserSkill({ name: 'x' }), /preview mode/);
  });

  test('conversation persistence keeps skill metadata on message turns', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-skill-conv-'));
    try {
      const conversations = new Conversations(dir);
      const conv = conversations.create({ title: 'skills' });
      conversations.appendMessage(conv.id, {
        role: 'user', content: 'check auth', skill: { name: 'repo-auditor', command: 'audit' },
        activeSkill: { name: 'repo-auditor', readOnly: true }
      });
      const reloaded = new Conversations(dir).get(conv.id);
      const msg = reloaded.messages.find(m => m.role === 'user');
      assert.deepEqual(msg.skill, { name: 'repo-auditor', command: 'audit' });
      assert.deepEqual(msg.activeSkill, { name: 'repo-auditor', readOnly: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
