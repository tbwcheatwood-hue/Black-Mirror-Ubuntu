'use strict';
/**
 * Model Arena + Structured Output tests. Runs in plain Node with mocked
 * streams/fetch handlers; no real inference server is contacted.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StreamClient,
  buildStructuredOutput,
  computeStreamMetrics,
  createArenaCoordinator,
  sanitizeSchemaName
} = require('../renderer/js/streamclient');
const { ArenaUI } = require('../renderer/js/views/arena');
const { StructuredOutput } = require('../renderer/js/views/chat');

function sseResponse(lines) {
  const enc = new TextEncoder();
  let idx = 0;
  return {
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= lines.length) return { done: true, value: undefined };
            return { done: false, value: enc.encode(lines[idx++]) };
          },
          async cancel() {}
        };
      }
    }
  };
}

function sseLine(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('StreamClient structured output payloads', () => {
  test('builds OpenAI json_schema response_format from a plain schema', () => {
    const out = buildStructuredOutput({
      jsonSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
      jsonSchemaName: 'my answer!',
      strict: true
    });
    assert.equal(out.response_format.type, 'json_schema');
    assert.equal(out.response_format.json_schema.name, 'my_answer');
    assert.equal(out.response_format.json_schema.strict, true);
    assert.equal(out.response_format.json_schema.schema.type, 'object');
    assert.equal(out.grammar, undefined);
  });

  test('accepts JSON schema text and respects strict=false', () => {
    const out = buildStructuredOutput({
      jsonSchema: '{"type":"object","properties":{"n":{"type":"integer"}}}',
      jsonSchemaName: 'nums',
      strict: false
    });
    assert.equal(out.response_format.json_schema.name, 'nums');
    assert.equal(out.response_format.json_schema.strict, false);
    assert.equal(out.response_format.json_schema.schema.properties.n.type, 'integer');
  });

  test('passes raw GBNF grammar as a top-level llama.cpp field', () => {
    const out = buildStructuredOutput({
      grammar: 'root ::= "yes" | "no"',
      responseFormat: { type: 'json_object' }
    });
    assert.equal(out.grammar, 'root ::= "yes" | "no"');
    assert.equal(out.response_format, undefined);
  });

  test('passes json_object mode and omits invalid JSON schema text', () => {
    assert.deepEqual(buildStructuredOutput({ responseFormat: 'json_object' }), {
      response_format: { type: 'json_object' }
    });
    assert.deepEqual(buildStructuredOutput({ jsonSchema: '{not valid json' }), {});
  });

  test('sanitizes schema names and falls back when empty', () => {
    assert.equal(sanitizeSchemaName(''), 'black_mirror_output');
    assert.equal(sanitizeSchemaName('a b/c.d'), 'a_b_c_d');
    assert.equal(sanitizeSchemaName('  '), 'black_mirror_output');
    assert.ok(sanitizeSchemaName('x'.repeat(100)).length <= 64);
  });

  test('StreamClient.chat sends response_format for JSON Schema requests', async () => {
    let sentBody = null;
    const result = await StreamClient.chat({
      baseUrl: 'http://mock.local',
      model: 'mock',
      messages: [{ role: 'user', content: 'hi' }],
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      jsonSchemaName: 'status',
      strict: true,
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return sseResponse([
          sseLine({ choices: [{ delta: { content: '{"ok":true}' } }] }),
          'data: [DONE]\n\n'
        ]);
      }
    });
    assert.equal(result.content, '{"ok":true}');
    assert.equal(sentBody.response_format.type, 'json_schema');
    assert.equal(sentBody.response_format.json_schema.name, 'status');
    assert.deepEqual(sentBody.response_format.json_schema.schema.required, ['ok']);
  });

  test('StreamClient.complete sends top-level grammar for GBNF requests', async () => {
    let sentBody = null;
    await StreamClient.complete({
      baseUrl: 'http://mock.local',
      model: 'mock',
      messages: [],
      grammar: 'root ::= "yes" | "no"',
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return { ok: true, async json() { return { choices: [] }; } };
      }
    });
    assert.equal(sentBody.grammar, 'root ::= "yes" | "no"');
    assert.equal(sentBody.response_format, undefined);
  });
});

describe('Arena stream metrics and coordination', () => {
  test('computeStreamMetrics uses measured TTFT, tok/s and token totals', () => {
    const m = computeStreamMetrics({
      firstTokenMs: 250,
      elapsedMs: 1250,
      tps: 8,
      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 }
    });
    assert.equal(m.ttftMs, 250);
    assert.equal(m.tps, 8);
    assert.equal(m.totalTokens, 18);
    assert.equal(m.completionTokens, 8);
    assert.equal(m.promptTokens, 10);
  });

  test('computeStreamMetrics derives tps and totals, but never invents tokens', () => {
    const derived = computeStreamMetrics({
      firstTokenMs: 200,
      elapsedMs: 1200,
      usage: { completion_tokens: 10 }
    });
    assert.equal(derived.tps, 10, '10 tokens over a 1s generation window');
    assert.equal(derived.totalTokens, 10);

    const unknown = computeStreamMetrics({ firstTokenMs: null, elapsedMs: 500 });
    assert.equal(unknown.ttftMs, null);
    assert.equal(unknown.tps, null);
    assert.equal(unknown.totalTokens, null);
    assert.equal(unknown.completionTokens, null);
  });

  test('two mocked streams start in parallel and keep independent metrics', async () => {
    const started = [];
    const updates = { a: [], b: [] };
    const chatFn = async (opts) => {
      started.push(opts.id);
      if (opts.id === 'a') {
        opts.onDelta('A');
        await sleep(35);
        return {
          content: 'Alpha reply',
          firstTokenMs: 12,
          elapsedMs: 60,
          tps: 20,
          usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }
        };
      }
      opts.onDelta('B');
      await sleep(15);
      return {
        content: 'Beta reply',
        firstTokenMs: 30,
        elapsedMs: 45,
        tps: 11.5,
        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
      };
    };
    const coordinator = createArenaCoordinator(
      [
        { id: 'a', label: 'Model A', baseUrl: 'http://a.local', model: 'a' },
        { id: 'b', label: 'Model B', baseUrl: 'http://b.local', model: 'b' }
      ],
      {
        chatFn,
        onUpdate: (id, metrics) => updates[id].push(metrics),
        onDone: () => {}
      }
    );
    const results = await coordinator.start();
    assert.deepEqual(started.sort(), ['a', 'b'], 'both streams started before either awaited');
    assert.equal(results.length, 2);
    const byId = Object.fromEntries(results.map(r => [r.id, r]));
    assert.equal(byId.a.ok, true);
    assert.equal(byId.a.result.content, 'Alpha reply');
    assert.equal(byId.a.metrics.ttftMs, 12);
    assert.equal(byId.a.metrics.tps, 20);
    assert.equal(byId.a.metrics.totalTokens, 10);
    assert.equal(byId.b.result.content, 'Beta reply');
    assert.equal(byId.b.metrics.ttftMs, 30);
    assert.equal(byId.b.metrics.tps, 11.5);
    assert.equal(byId.b.metrics.totalTokens, 7);
    assert.ok(updates.a.length >= 1 && updates.a[0].ttftMs != null, 'live TTFT update emitted');
    assert.ok(updates.b.length >= 1 && updates.b[0].ttftMs != null, 'live TTFT update emitted');
  });

  test('stopping one pane aborts only that stream', async () => {
    const chatFn = (opts) => new Promise((resolve, reject) => {
      if (opts.id === 'a') {
        opts.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
        return;
      }
      opts.onDelta('part');
      setTimeout(() => resolve({
        content: 'Beta done',
        firstTokenMs: 10,
        elapsedMs: 30,
        usage: { completion_tokens: 2, total_tokens: 2 }
      }), 30);
    });
    const coordinator = createArenaCoordinator(
      [{ id: 'a', baseUrl: 'http://a.local' }, { id: 'b', baseUrl: 'http://b.local' }],
      { chatFn }
    );
    setTimeout(() => coordinator.abort('a'), 5);
    const results = await coordinator.start();
    const byId = Object.fromEntries(results.map(r => [r.id, r]));
    assert.equal(coordinator.controllers.get('a').signal.aborted, true);
    assert.equal(coordinator.controllers.get('b').signal.aborted, false);
    assert.equal(byId.a.ok, false);
    assert.equal(byId.a.stopped, true);
    assert.equal(byId.b.ok, true);
    assert.equal(byId.b.result.content, 'Beta done');
  });

  test('one pane failure does not cancel the other pane', async () => {
    const errors = [];
    const done = [];
    const chatFn = async (opts) => {
      if (opts.id === 'a') throw new Error('pane A exploded');
      opts.onDelta('ok');
      return { content: 'pane B survived', firstTokenMs: 5, elapsedMs: 10, usage: { completion_tokens: 1 } };
    };
    const coordinator = createArenaCoordinator(
      [{ id: 'a' }, { id: 'b' }],
      {
        chatFn,
        onError: (id, err) => errors.push({ id, message: err.message }),
        onDone: (id, entry) => done.push({ id, ok: entry.ok, error: entry.error })
      }
    );
    const results = await coordinator.start();
    const byId = Object.fromEntries(results.map(r => [r.id, r]));
    assert.equal(byId.a.ok, false);
    assert.equal(byId.a.error, 'pane A exploded');
    assert.equal(byId.b.ok, true);
    assert.equal(byId.b.result.content, 'pane B survived');
    assert.deepEqual(errors, [{ id: 'a', message: 'pane A exploded' }]);
    assert.deepEqual(done.sort((x, y) => x.id.localeCompare(y.id)), [
      { id: 'a', ok: false, error: 'pane A exploded' },
      { id: 'b', ok: true, error: null }
    ], 'failed panes still emit onDone so the UI finalizes');
  });

  test('ArenaUI formats labels and metrics', () => {
    assert.equal(ArenaUI.quantFromName('qwen3-8b-Q4_K_M.gguf'), 'Q4_K_M');
    assert.equal(ArenaUI.modelLabel({ displayName: 'Qwen3 8B.gguf' }), 'Qwen3 8B');
    assert.match(ArenaUI.serverLabel({ displayName: 'Qwen3', model: 'qwen3-Q8_0.gguf', engineId: 'llamacpp-vulkan', port: 8082 }), /Qwen3.*Q8_0.*llamacpp-vulkan.*8082/);
    assert.match(ArenaUI.formatMetrics({ ttftMs: 123.4, tps: 19.25, totalTokens: 40 }), /TTFT 123 ms.*19\.3 tok\/s.*40 tok/);
    assert.match(ArenaUI.formatMetrics({ ttftMs: null, liveTps: 4.5, totalTokens: null }), /TTFT —.*~4\.5 tok\/s.*— tok/);
  });
});

describe('StreamClient API-key auth header', () => {
  test('chat and complete send Bearer Authorization only when apiKey is set', async () => {
    const seen = [];
    const chat = await StreamClient.chat({
      baseUrl: 'http://127.0.0.1:9', model: 'm', messages: [], apiKey: 'secret-key',
      fetchImpl: async (url, init) => {
        seen.push(init.headers);
        return sseResponse([sseLine({ choices: [{ delta: { content: 'ok' } }] }), 'data: [DONE]\n\n']);
      }
    });
    assert.equal(chat.content, 'ok');
    assert.equal(seen[0].Authorization, 'Bearer secret-key');
    await StreamClient.complete({
      baseUrl: 'http://127.0.0.1:9', model: 'm', messages: [], apiKey: 'secret-key',
      fetchImpl: async (url, init) => { seen.push(init.headers); return { ok: true, json: async () => ({}) }; }
    });
    assert.equal(seen[1].Authorization, 'Bearer secret-key');
    await StreamClient.complete({
      baseUrl: 'http://127.0.0.1:9', model: 'm', messages: [],
      fetchImpl: async (url, init) => { seen.push(init.headers); return { ok: true, json: async () => ({}) }; }
    });
    assert.equal('Authorization' in seen[2], false);
  });
});

describe('Arena unified diff helper', () => {
  test('returns empty string for identical text', () => {
    assert.equal(ArenaUI.computeUnifiedDiff('same\ntext', 'same\ntext'), '');
  });

  test('emits unified diff hunks and stats for changed lines', () => {
    const a = 'line one\nline two\nline three';
    const b = 'line one\nline TWO\nline three';
    const diff = ArenaUI.computeUnifiedDiff(a, b);
    assert.match(diff, /^--- a\n\+\+\+ b/m);
    assert.match(diff, /@@ -\d+,\d+ \+\d+,\d+ @@/);
    assert.match(diff, /^-line two$/m);
    assert.match(diff, /^\+line TWO$/m);
    assert.deepEqual(ArenaUI.diffStats(diff), { added: 1, removed: 1 });
  });

  test('shows added lines when one response is empty', () => {
    const diff = ArenaUI.computeUnifiedDiff('', 'alpha\nbeta');
    assert.match(diff, /^\+alpha$/m);
    assert.match(diff, /^\+beta$/m);
    assert.deepEqual(ArenaUI.diffStats(diff), { added: 2, removed: 0 });
  });
});

describe('StructuredOutput helpers and validation', () => {
  test('exposes the three quick presets', () => {
    const ids = StructuredOutput.listPresets().map(p => p.id);
    assert.deepEqual(ids, ['json-object', 'key-value', 'code-diff']);
    for (const id of ids) {
      const applied = StructuredOutput.applyPreset(id);
      assert.equal(applied.mode, 'json_schema');
      assert.doesNotThrow(() => JSON.parse(applied.schemaText));
      assert.ok(applied.name);
    }
  });

  test('parses fenced JSON output and reports invalid JSON', () => {
    assert.deepEqual(StructuredOutput.parseJsonOutput('```json\n{"a":1}\n```'), { ok: true, value: { a: 1 }, error: null });
    const bad = StructuredOutput.parseJsonOutput('{"a":');
    assert.equal(bad.ok, false);
    assert.ok(bad.error);
    assert.equal(StructuredOutput.parseJsonOutput('   ').ok, false);
  });

  test('validates required fields, types and additionalProperties', () => {
    const schema = StructuredOutput.preset('code-diff').schema;
    const good = StructuredOutput.validateJsonOutput('{"summary":"fix","diff":"-a\\n+b"}', schema);
    assert.equal(good.ok, true);
    assert.equal(good.value.summary, 'fix');

    const missing = StructuredOutput.validateJsonOutput('{"summary":"fix"}', schema);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /diff.*required/m);

    const extra = StructuredOutput.validateJsonOutput('{"summary":"fix","diff":"x","extra":1}', schema);
    assert.equal(extra.ok, false);
    assert.match(extra.error, /additional property/);

    const wrongType = StructuredOutput.validateJsonOutput('{"summary":5,"diff":"x"}', schema);
    assert.equal(wrongType.ok, false);
    assert.match(wrongType.error, /expected string/);

    const invalidJson = StructuredOutput.validateJsonOutput('{oops', schema);
    assert.equal(invalidJson.ok, false);
    assert.ok(invalidJson.error);
  });

  test('buildRequest maps drawer state to StreamClient payload options', () => {
    assert.equal(StructuredOutput.buildRequest({ enabled: false }).opts, null);
    const grammar = StructuredOutput.buildRequest({ enabled: true, mode: 'grammar', grammarText: 'root ::= "ok"' });
    assert.equal(grammar.error, null);
    assert.deepEqual(grammar.opts, { grammar: 'root ::= "ok"' });
    assert.match(StructuredOutput.buildRequest({ enabled: true, mode: 'grammar', grammarText: '' }).error, /GBNF grammar/);

    const schemaState = {
      enabled: true,
      mode: 'json_schema',
      schemaText: JSON.stringify(StructuredOutput.preset('key-value').schema),
      name: 'extract',
      strict: true
    };
    const req = StructuredOutput.buildRequest(schemaState);
    assert.equal(req.error, null);
    const payload = buildStructuredOutput(req.opts);
    assert.equal(payload.response_format.type, 'json_schema');
    assert.equal(payload.response_format.json_schema.name, 'extract');
    assert.equal(payload.response_format.json_schema.schema.required[0], 'pairs');

    const invalid = StructuredOutput.buildRequest({ enabled: true, mode: 'json_schema', schemaText: '{bad' });
    assert.match(invalid.error, /Invalid JSON Schema/);
  });

  test('normalizes persisted state safely', () => {
    const state = StructuredOutput.normalizeState({ enabled: true, mode: 'bogus', preset: 'nope', name: '  ', strict: false });
    assert.equal(state.enabled, true);
    assert.equal(state.mode, 'json_schema');
    assert.equal(state.preset, 'custom');
    assert.equal(state.name, 'black_mirror_output');
    assert.equal(state.strict, false);
  });
});
