'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { windowRange, tailLines } = require('../renderer/js/virtual');

describe('windowRange', () => {
  test('defaults to the newest page', () => {
    const r = windowRange(500, { size: 80 });
    assert.deepEqual({ start: r.start, end: r.end, hasEarlier: r.hasEarlier, hasLater: r.hasLater }, {
      start: 420, end: 500, hasEarlier: true, hasLater: false
    });
  });

  test('pages to older messages without losing the window size', () => {
    const r = windowRange(500, { size: 80, start: 340, end: 420 });
    assert.equal(r.start, 340);
    assert.equal(r.end, 420);
    assert.equal(r.hasEarlier, true);
    assert.equal(r.hasLater, true);
  });

  test('handles empty and short histories', () => {
    assert.deepEqual(windowRange(0), { start: 0, end: 0, size: 80, total: 0, count: 0, hasEarlier: false, hasLater: false });
    const r = windowRange(3, { size: 80 });
    assert.equal(r.start, 0);
    assert.equal(r.end, 3);
    assert.equal(r.hasEarlier, false);
  });
});

describe('tailLines', () => {
  test('keeps only the newest lines', () => {
    assert.deepEqual(tailLines(['a', 'b', 'c', 'd'], 2), ['c', 'd']);
    assert.deepEqual(tailLines(['a'], 10), ['a']);
    assert.deepEqual(tailLines(null, 10), []);
  });
});
