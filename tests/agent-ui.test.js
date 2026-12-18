'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const {
  AgentUI, buildChatApiMessages, buildChatTargets, chooseChatTargetId,
  chatContextLimit, fitChatMessages, formatChatError, parseChatContextError
} = require('../renderer/js/views/chat');
const ContextBudget = require('../renderer/js/contextbudget');
const { applyAgenticCodingPreset } = require('../renderer/js/views/servers');
const {
  normalizeBridgeSettings,
  saveBridgeSettings,
  DEFAULT_BRIDGE_URL,
  DEFAULT_BRIDGE_TRANSPORT,
  DEFAULT_BRIDGE_COMMAND,
  DEFAULT_MAX_AGENT_STEPS
} = require('../renderer/js/views/settings');

describe('Agent Mode UI state', () => {
  test('classifies read tools separately from write and exec tools', () => {
    assert.equal(AgentUI.classifyTool('read_file', 'Read a file from disk'), 'read');
    assert.equal(AgentUI.classifyTool('list_directory'), 'read');
    assert.equal(AgentUI.classifyTool('search_workspace'), 'read');
    assert.equal(AgentUI.classifyTool('write_file', 'Write a file'), 'write/exec');
    assert.equal(AgentUI.classifyTool('delete_path'), 'write/exec');
    assert.equal(AgentUI.classifyTool('run_shell', 'Run a shell command'), 'write/exec');
    assert.equal(AgentUI.classifyTool('unknown_tool'), 'write/exec');
    assert.equal(AgentUI.toolKind('readFile'), 'read');
    assert.equal(AgentUI.toolKind('runCommand'), 'exec');
  });

  test('Allow Once moves a pending card to running, then complete', () => {
    const state = AgentUI.createApprovalState({ id: 'call-1', name: 'read_file', args: { path: 'a.txt' } });
    assert.equal(state.status, 'pending');
    assert.equal(state.kind, 'read');
    AgentUI.decideApproval(state, 'once');
    assert.equal(state.status, 'running');
    assert.equal(state.decision, 'once');
    assert.equal(state.autoApproved, false);
    AgentUI.completeApproval(state, 'file contents');
    assert.equal(state.status, 'complete');
    assert.equal(state.result, 'file contents');
    assert.equal(state.error, null);
  });

  test('Auto-Approve Session marks the decision and later calls can be auto-approved', () => {
    const state = AgentUI.createApprovalState({ id: 'call-2', name: 'write_file', args: {} });
    AgentUI.decideApproval(state, 'always');
    assert.equal(state.status, 'running');
    assert.equal(state.decision, 'always');
    assert.equal(state.autoApproved, true);
    AgentUI.completeApproval(state, 'written');
    assert.equal(state.status, 'complete');
  });

  test('Deny marks the card denied and completion does not overwrite it', () => {
    const state = AgentUI.createApprovalState({ id: 'call-3', name: 'run_shell', args: { cmd: 'rm -rf /' } });
    assert.equal(state.kind, 'exec');
    AgentUI.decideApproval(state, 'deny');
    assert.equal(state.status, 'denied');
    assert.equal(state.decision, 'deny');
    AgentUI.completeApproval(state, 'should not replace denial');
    assert.equal(state.status, 'denied');
    assert.equal(state.result, null);
  });

  test('tool errors are shown as error cards', () => {
    const state = AgentUI.createApprovalState({ id: 'call-4', name: 'read_file', args: {} });
    AgentUI.decideApproval(state, 'once');
    AgentUI.completeApproval(state, 'permission denied', true);
    assert.equal(state.status, 'error');
    assert.equal(state.error, 'permission denied');
  });

  test('agent prompt lists only the live tool schema and does not invent phantom tools', () => {
    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read a file' } },
      { type: 'function', function: { name: 'run_shell', description: 'Run a command' } }
    ];
    const prompt = AgentUI.buildAgentSystemPrompt(tools, 'Base prompt');
    assert.match(prompt, /Base prompt/);
    assert.match(prompt, /Use only the tools listed for this session/);
    assert.match(prompt, /Available tools \(2\)/);
    assert.match(prompt, /- read_file: Read a file/);
    assert.match(prompt, /- run_shell: Run a command/);
    assert.equal(prompt.includes('ide_write_file'), false);
    const listed = [...prompt.matchAll(/^- ([A-Za-z0-9_-]+)/gm)].map(m => m[1]);
    assert.deepEqual(listed, ['read_file', 'run_shell']);
    const readOnly = AgentUI.buildAgentSystemPrompt([
      { type: 'function', function: { name: 'ide_read_file', description: 'Read a file' } }
    ], '');
    assert.match(readOnly, /read-only tools/);
    assert.equal(readOnly.includes('ide_write_file'), false);
    const empty = AgentUI.buildAgentSystemPrompt([], '');
    assert.match(empty, /Available tools: none\./);
    assert.match(empty, /no tools are registered/);
  });

  test('warns when the active Agent Mode server lacks --jinja or 16k context', () => {
    assert.match(AgentUI.agentServerWarning({
      status: 'running', family: 'llama.cpp', params: { contextLength: 8192, toolCalling: true }
    }, {}), /16384 context tokens/);
    assert.match(AgentUI.agentServerWarning({
      status: 'running', family: 'llama.cpp', params: { contextLength: 32768, toolCalling: false }
    }, {}), /--jinja/);
    assert.match(AgentUI.agentServerWarning({
      status: 'running', family: 'llama.cpp', params: { contextLength: 32768 },
      capabilities: { probed: true, toolCalling: false }
    }, {}), /--jinja/);
    assert.equal(AgentUI.agentServerWarning({
      status: 'running', family: 'llama.cpp', params: { contextLength: 32768, toolCalling: true }
    }, {}), null);
    assert.equal(AgentUI.agentServerWarning(null, {}), null);
  });

  test('Agent Mode uses temperature 0.15 unless the user set a non-default override', () => {
    assert.equal(AgentUI.agentSamplingParams({}).temperature, 0.15);
    assert.equal(AgentUI.agentSamplingParams({ temperature: 0.8 }).temperature, 0.15);
    assert.equal(AgentUI.agentSamplingParams({ temperature: 0.4 }).temperature, 0.4);
    assert.equal(AgentUI.agentSamplingParams({ temperature: 0.2, topP: 0.9 }).topP, 0.9);
  });

  test('Agentic Coding preset sets --jinja, 16k+ context and temperature 0.15', () => {
    assert.deepEqual(applyAgenticCodingPreset({ contextLength: 8192 }), {
      toolCalling: true, contextLength: 16384, temperature: 0.15
    });
    assert.deepEqual(applyAgenticCodingPreset({ contextLength: 32768 }), {
      toolCalling: true, contextLength: 32768, temperature: 0.15
    });
    assert.deepEqual(applyAgenticCodingPreset(), {
      toolCalling: true, contextLength: 16384, temperature: 0.15
    });
  });

  test('raw MCP tools are wrapped in OpenAI function format', () => {
    const tools = AgentUI.toOpenAITools([
      { name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
      { type: 'function', function: { name: 'already_openai', parameters: { type: 'object' } } }
    ]);
    assert.equal(tools.length, 2);
    assert.deepEqual(tools[0], {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read',
        parameters: { type: 'object', properties: { path: { type: 'string' } } }
      }
    });
    assert.equal(tools[1].function.name, 'already_openai');
  });
});

describe('MCP bridge settings persistence', () => {
  test('normalizes defaults and clamps the agent step cap', () => {
    assert.equal(DEFAULT_BRIDGE_TRANSPORT, 'stdio');
    assert.equal(DEFAULT_BRIDGE_COMMAND, 'tim-mcp-bridge');
    assert.deepEqual(normalizeBridgeSettings({}), {
      bridgeTransport: 'stdio',
      bridgeCommand: null,
      bridgeUrl: DEFAULT_BRIDGE_URL,
      bridgeToken: null,
      bridgeRefreshToken: null,
      bridgeClientId: null,
      bridgeClientSecret: null,
      maxAgentSteps: DEFAULT_MAX_AGENT_STEPS
    });
    assert.deepEqual(normalizeBridgeSettings({
      bridgeTransport: 'http',
      bridgeUrl: ' http://127.0.0.1:9999/mcp ',
      bridgeToken: ' tok ',
      bridgeRefreshToken: ' refresh ',
      bridgeClientId: ' client ',
      bridgeClientSecret: ' secret ',
      maxAgentSteps: '7'
    }), {
      bridgeTransport: 'http',
      bridgeCommand: null,
      bridgeUrl: 'http://127.0.0.1:9999/mcp',
      bridgeToken: 'tok',
      bridgeRefreshToken: 'refresh',
      bridgeClientId: 'client',
      bridgeClientSecret: 'secret',
      maxAgentSteps: 7
    });
    assert.equal(normalizeBridgeSettings({ maxAgentSteps: 0 }).maxAgentSteps, 1);
    assert.equal(normalizeBridgeSettings({ maxAgentSteps: 999 }).maxAgentSteps, 50);
    assert.equal(normalizeBridgeSettings({ maxAgentSteps: 'nope' }).maxAgentSteps, 15);
  });

  test('normalizes stdio transport and the launcher command', () => {
    const stdio = normalizeBridgeSettings({ bridgeTransport: ' STDIO ', bridgeCommand: ' /opt/tim-mcp-bridge ' });
    assert.equal(stdio.bridgeTransport, 'stdio');
    assert.equal(stdio.bridgeCommand, '/opt/tim-mcp-bridge');
    assert.equal(normalizeBridgeSettings({ bridgeCommand: '   ' }).bridgeCommand, null);
    assert.throws(() => normalizeBridgeSettings({ bridgeTransport: 'ftp' }), /stdio or http/);
  });

  test('rejects a bridge URL without http(s)', () => {
    assert.throws(() => normalizeBridgeSettings({ bridgeUrl: 'ftp://127.0.0.1/mcp' }), /http:\/\/ or https:\/\//);
  });

  test('saves transport, command, bridgeUrl, tokens and maxAgentSteps through the settings bridge', async () => {
    const calls = [];
    const bridge = {
      setConfig: async (key, value) => { calls.push([key, value]); return value; }
    };
    const saved = await saveBridgeSettings(bridge, {
      bridgeTransport: 'http',
      bridgeCommand: ' /opt/tim-mcp-bridge ',
      bridgeUrl: 'http://127.0.0.1:8790/mcp',
      bridgeToken: ' tok ',
      bridgeRefreshToken: ' refresh ',
      bridgeClientId: ' client ',
      bridgeClientSecret: ' secret ',
      maxAgentSteps: 9
    });
    assert.deepEqual(saved, {
      bridgeTransport: 'http',
      bridgeCommand: '/opt/tim-mcp-bridge',
      bridgeUrl: 'http://127.0.0.1:8790/mcp',
      bridgeToken: 'tok',
      bridgeRefreshToken: 'refresh',
      bridgeClientId: 'client',
      bridgeClientSecret: 'secret',
      maxAgentSteps: 9
    });
    assert.deepEqual(calls, [
      ['mcp.bridgeTransport', 'http'],
      ['mcp.bridgeCommand', '/opt/tim-mcp-bridge'],
      ['mcp.bridgeUrl', 'http://127.0.0.1:8790/mcp'],
      ['mcp.bridgeToken', 'tok'],
      ['mcp.bridgeRefreshToken', 'refresh'],
      ['mcp.bridgeClientId', 'client'],
      ['mcp.bridgeClientSecret', 'secret'],
      ['mcp.maxAgentSteps', 9]
    ]);
  });

  test('clears an empty bridge token instead of storing a blank string', async () => {
    const calls = [];
    const bridge = { setConfig: async (key, value) => { calls.push([key, value]); return value; } };
    const saved = await saveBridgeSettings(bridge, { bridgeToken: '   ' });
    assert.equal(saved.bridgeToken, null);
    assert.deepEqual(calls.find(([key]) => key === 'mcp.bridgeToken'), ['mcp.bridgeToken', null]);
  });

  test('fails clearly when the settings bridge is unavailable', async () => {
    await assert.rejects(() => saveBridgeSettings(null, {}), /Settings bridge is unavailable/);
  });
});

describe('Renderer audit regressions', () => {
  test('context budget counts persisted tool_calls messages', () => {
    const base = ContextBudget.messageTokens({ role: 'assistant', content: null });
    const withTools = ContextBudget.messageTokens({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/tmp/x"}' } }]
    });
    assert.ok(withTools > base, 'persisted tool_calls add to the context estimate');
  });

  test('HttpBridge prevents overlapping polls and stops polling on dispose', async () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'bridge-http.js'), 'utf8');
    let fetchCount = 0;
    let release = null;
    let intervalCleared = false;
    const sandbox = {
      location: { search: '', pathname: '/mirror/' },
      fetch: () => { fetchCount++; return new Promise(resolve => { release = resolve; }); },
      setInterval: () => 42,
      clearInterval: id => { if (id === 42) intervalCleared = true; },
      URLSearchParams, Promise, JSON, Error, String, Number
    };
    const HttpBridge = vm.runInNewContext(code + '\n;HttpBridge;', sandbox);
    const bridge = new HttpBridge('/api/bm');
    assert.equal(fetchCount, 1);
    await bridge._poll();
    assert.equal(fetchCount, 1, 'a second poll while one is in flight does not start another request');
    let events = 0;
    bridge.on('test', () => { events++; });
    bridge.dispose();
    assert.equal(intervalCleared, true);
    release({ status: 200, json: async () => ({ ok: true, data: { events: [{ channel: 'test', payload: 1 }] } }) });
    await new Promise(r => setTimeout(r, 5));
    assert.equal(events, 0, 'events from an in-flight poll are ignored after dispose');
  });

  test('MockBridge.setConfig updates nested preview config', async () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'bridge-mock.js'), 'utf8');
    const sandbox = {
      localStorage: { getItem: () => null, setItem: () => {} },
      structuredClone, Promise, JSON, Date, Math, Map, Set, Array, Number, String, Boolean, Object, Error
    };
    const MockBridge = vm.runInNewContext(code + '\n;MockBridge;', sandbox);
    const bridge = new MockBridge();
    await bridge.setConfig('mcp.maxAgentSteps', 15);
    const config = await bridge.getConfig();
    assert.equal(config.mcp.maxAgentSteps, 15);
  });

  test('chat payload ignores display-only toolCalls traces from saved assistant messages', () => {
    const out = buildChatApiMessages([
      { role: 'user', content: 'check status' },
      {
        role: 'assistant',
        content: 'The bridge is live.',
        toolCalls: [{
          id: 'call_trace_1', name: 'bridge_health', args: {},
          approved: true, decision: 'once', result: '{"ok":true}', isError: false
        }]
      },
      { role: 'user', content: 'next' }
    ]);
    const assistant = out.find(m => m.role === 'assistant');
    assert.ok(assistant);
    assert.equal('tool_calls' in assistant, false, 'trace entries are not sent as OpenAI tool_calls');
    assert.equal(assistant.content, 'The bridge is live.');
  });

  test('chat payload normalizes valid OpenAI tool_calls and drops invalid tool messages', () => {
    const out = buildChatApiMessages([
      { role: 'user', content: 'go' },
      {
        role: 'assistant', content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: { path: '/tmp/x' } } },
          { id: 'bad', type: 'function', function: { name: '' } },
          { id: 'trace', name: 'not_openai', args: {}, result: 'x' }
        ]
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: 'contents' },
      { role: 'tool', tool_call_id: null, name: null, content: 'orphan' }
    ]);
    const assistant = out.find(m => m.role === 'assistant');
    assert.equal(assistant.tool_calls.length, 1);
    assert.deepEqual(assistant.tool_calls[0], {
      id: 'call_1', type: 'function',
      function: { name: 'read_file', arguments: '{"path":"/tmp/x"}' }
    });
    const toolMsgs = out.filter(m => m.role === 'tool');
    assert.equal(toolMsgs.length, 1);
    assert.deepEqual(toolMsgs[0], { role: 'tool', tool_call_id: 'call_1', content: 'contents' });
  });

  test('chat payload drops orphan tool messages and unmatched assistant tool calls', () => {
    const out = buildChatApiMessages([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'Trace only.', tool_calls: [{ id: 'bad', name: 'trace', args: {} }] },
      { role: 'tool', tool_call_id: 'bad', content: 'orphan' },
      {
        role: 'assistant', content: 'I checked.',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'call_2', type: 'function', function: { name: 'write_file', arguments: '{}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'result' }
    ]);
    assert.deepEqual(out.map(m => m.role), ['user', 'assistant', 'assistant', 'tool']);
    assert.equal(out[1].content, 'Trace only.');
    assert.equal('tool_calls' in out[1], false);
    assert.equal(out[2].content, 'I checked.');
    assert.equal(out[2].tool_calls.length, 1);
    assert.equal(out[2].tool_calls[0].id, 'call_1');
    assert.equal(out[3].tool_call_id, 'call_1');
  });

  test('chat targets follow the model LM Studio actually has loaded', () => {
    const server = {
      id: 'srv-lm', status: 'running', engineId: 'lmstudio', family: 'lmstudio', mode: 'attached',
      model: 'qwen/qwen3-30b-a3b', displayName: 'qwen/qwen3-30b-a3b', port: 1234,
      startedAt: 100, params: { contextLength: 32768 }
    };
    const targets = buildChatTargets([server], {
      'srv-lm': [
        { id: 'qwen/qwen4-35b-a3b', displayName: 'qwen/qwen4-35b-a3b', state: 'loaded', loadedContextLength: 12288, maxContextLength: 1048576, contextLength: 12288 },
        { id: 'qwen/qwen3-30b-a3b', displayName: 'qwen/qwen3-30b-a3b', state: 'not-loaded', maxContextLength: 32768, contextLength: 32768 }
      ]
    });
    assert.equal(targets.length, 2, 'all library models are offered with load state');
    const loadedTarget = targets.find(t => t.loaded);
    const notLoadedTarget = targets.find(t => !t.loaded);
    assert.equal(loadedTarget.modelKey, 'qwen/qwen4-35b-a3b');
    assert.equal(loadedTarget.contextLength, 12288);
    assert.equal(notLoadedTarget.modelKey, 'qwen/qwen3-30b-a3b');
    assert.equal(chooseChatTargetId(targets), loadedTarget.id, 'the loaded model is the default target');
    assert.equal(chatContextLimit(loadedTarget, { params: { contextLength: 32768 } }), 12288);
  });

  test('chat target selection prefers the newest running server, not the first stale one', () => {
    const servers = [
      { id: 'srv-old', status: 'running', engineId: 'lmstudio', family: 'lmstudio', mode: 'attached', model: 'qwen/qwen3-30b-a3b', displayName: 'qwen/qwen3-30b-a3b', port: 1234, startedAt: 100, params: {} },
      { id: 'srv-new', status: 'running', engineId: 'llamacpp-vulkan', family: 'llama.cpp', model: '/models/new.gguf', displayName: 'new', port: 8082, startedAt: 200, params: { contextLength: 32768 } }
    ];
    const targets = buildChatTargets(servers, {});
    assert.equal(targets.length, 2);
    const chosen = chooseChatTargetId(targets);
    const target = targets.find(t => t.id === chosen);
    assert.equal(target.serverId, 'srv-new');
    assert.equal(chooseChatTargetId(targets, 'srv-old::qwen/qwen3-30b-a3b'), 'srv-old::qwen/qwen3-30b-a3b', 'explicit selection is kept');
  });

  test('unloaded LM Studio model uses a conservative context cap until loaded', () => {
    const server = {
      id: 'srv-lm', status: 'running', engineId: 'lmstudio', family: 'lmstudio', mode: 'attached',
      model: 'qwen/qwen4-35b-a3b', displayName: 'qwen/qwen4-35b-a3b', port: 1234, startedAt: 100, params: { contextLength: 32768 }
    };
    const targets = buildChatTargets([server], {
      'srv-lm': [{ id: 'qwen/qwen4-35b-a3b', state: 'not-loaded', maxContextLength: 1048576, contextLength: 1048576 }]
    });
    assert.equal(targets.length, 1);
    assert.equal(targets[0].loaded, false);
    assert.equal(chatContextLimit(targets[0], { params: { contextLength: 32768 } }), 8192);
  });

  test('loaded LM Studio model without loaded context does not use max_context_length', () => {
    const server = {
      id: 'srv-lm', status: 'running', engineId: 'lmstudio', family: 'lmstudio', mode: 'attached',
      model: 'qwen/loaded-no-ctx', displayName: 'qwen/loaded-no-ctx', port: 1234, startedAt: 100, params: { contextLength: 32768 }
    };
    const targets = buildChatTargets([server], {
      'srv-lm': [
        { id: 'qwen/loaded-no-ctx', state: 'loaded', loadedContextLength: null, maxContextLength: 262144, contextLength: null }
      ]
    });
    assert.equal(targets.length, 1);
    assert.equal(targets[0].loaded, true);
    assert.equal(targets[0].maxContextLength, 262144);
    assert.equal(targets[0].contextLength, null, 'the model max is not the loaded context');
    assert.equal(chatContextLimit(targets[0], { params: { contextLength: 32768 } }), 8192, 'falls back to the safe LM Studio default, not 262144');
  });

  test('fitChatMessages trims oldest history, keeps system and latest user, and pairs tool calls', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'a'.repeat(400) },
      {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'x'.repeat(400) },
      { role: 'assistant', content: 'b'.repeat(400) },
      { role: 'user', content: 'latest' }
    ];
    const fit = fitChatMessages(messages, { contextLength: 90, tools: [], reserveTokens: 0 });
    assert.equal(fit.over, false);
    assert.ok(fit.omitted >= 2);
    assert.equal(fit.messages[0].role, 'system');
    assert.equal(fit.messages[fit.messages.length - 1].content, 'latest');
    assert.equal(fit.messages.some(m => m.role === 'tool'), false, 'dropped tool call group has no orphan tool message');
  });

  test('fitChatMessages reports over-limit when even the latest user message cannot fit', () => {
    const fit = fitChatMessages([
      { role: 'system', content: 's'.repeat(400) },
      { role: 'user', content: 'u'.repeat(400) }
    ], { contextLength: 50, tools: [], reserveTokens: 0 });
    assert.equal(fit.over, true);
    assert.equal(fit.messages.length, 2);
  });

  test('formatChatError explains LM Studio terminated errors with the context limit', () => {
    const msg = formatChatError('terminated', { contextLength: 8192 });
    assert.match(msg, /terminated/);
    assert.match(msg, /8,192 tokens/);
    assert.match(msg, /context window/i);
    assert.match(formatChatError('Engine protocol predict request failed: fetch failed'), /GPU memory/i);
    assert.match(formatChatError('CUDA error: out of memory'), /GPU memory/i);
    assert.equal(formatChatError('some other failure'), 'some other failure');
  });

  test('parseChatContextError reads the real token counts from LM Studio errors', () => {
    assert.deepEqual(
      parseChatContextError('Inference request failed: request (8699 tokens) exceeds the available context size (8192 tokens)'),
      { requestTokens: 8699, contextTokens: 8192 }
    );
    assert.deepEqual(parseChatContextError('maximum context length is 4096 tokens'), { requestTokens: null, contextTokens: 4096 });
    assert.equal(parseChatContextError('terminated'), null);
  });

  test('fitChatMessages applies a calibrated token ratio', () => {
    const messages = [{ role: 'user', content: 'a'.repeat(400) }];
    const base = fitChatMessages(messages, { contextLength: 150, tools: [], reserveTokens: 0 });
    assert.equal(base.over, false);
    const scaled = fitChatMessages(messages, { contextLength: 150, tools: [], reserveTokens: 0, calibrationRatio: 2 });
    assert.equal(scaled.over, true, 'larger calibrated token counts push the request over the limit');
  });

  test('formatTps keeps a measured zero value', () => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'util.js'), 'utf8');
    const BMUtil = vm.runInNewContext(code + '\n;BMUtil;', {});
    assert.equal(BMUtil.formatTps(0), '0.0 tok/s');
    assert.equal(BMUtil.formatTps(null), '—');
  });
});
