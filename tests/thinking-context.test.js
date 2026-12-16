'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { parseThinking } = require('../renderer/js/markdown');
const ContextBudget = require('../renderer/js/contextbudget');

describe('Thinking tag parsing', () => {
  test('separates <think> blocks from the answer', () => {
    const r = parseThinking('<think>private chain</think>Answer');
    assert.equal(r.content, 'Answer');
    assert.equal(r.reasoning, 'private chain');
    assert.equal(r.hasThinking, true);
  });

  test('handles multiple blocks, thinking tags and pipe-style thought tags', () => {
    const r = parseThinking('A<thinking>B</thinking>C<|thought|>D<|/thought|>E');
    assert.equal(r.content, 'ACE');
    assert.equal(r.reasoning, 'B\nD');
    assert.equal(r.blocks, 2);
  });

  test('unclosed thinking block becomes reasoning to the end', () => {
    const r = parseThinking('<think>only reasoning');
    assert.equal(r.content, '');
    assert.equal(r.reasoning, 'only reasoning');
    assert.equal(r.hasThinking, true);
  });

  test('merges a separate reasoning field without changing content', () => {
    const r = parseThinking('final answer', 'engine reasoning');
    assert.equal(r.content, 'final answer');
    assert.equal(r.reasoning, 'engine reasoning');
  });
});

describe('Context budget estimation', () => {
  test('estimates tokens and sums the breakdown', () => {
    assert.equal(ContextBudget.estimateTokens('abcd'), 1);
    assert.equal(ContextBudget.estimateTokens('abcde'), 2);
    const b = ContextBudget.computeContextBudget({
      systemPrompt: 'x'.repeat(40),
      messages: [{ role: 'user', content: 'y'.repeat(40) }],
      attachments: [{ kind: 'text', name: 'a.txt', content: 'z'.repeat(40) }],
      tools: [{ type: 'function', function: { name: 'echo' } }],
      contextLength: 100,
      maxOutputTokens: 20
    });
    assert.equal(b.used, b.system + b.history + b.attachments + b.tools);
    assert.equal(b.reserve, 20);
    assert.equal(b.totalWithReserve, b.used + 20);
    assert.equal(b.percent, Math.round((b.used / 100) * 100));
    assert.equal(b.fits, b.totalWithReserve <= 100);
    assert.ok(['ok', 'warn', 'over'].includes(b.level));
  });

  test('image attachments use a fixed token estimate and over-limit is reported', () => {
    assert.equal(ContextBudget.attachmentTokens({ kind: 'image' }), ContextBudget.IMAGE_TOKENS_DEFAULT);
    const b = ContextBudget.computeContextBudget({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:x' } }] }],
      contextLength: 100,
      maxOutputTokens: 50
    });
    assert.equal(b.level, 'over');
    assert.equal(b.fits, false);
    assert.ok(b.warnings.length >= 1);
  });
});
