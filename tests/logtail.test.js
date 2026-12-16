'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { LogTail } = require('../renderer/js/logtail');

function fakeScheduler() {
  let queue = [];
  return {
    request: cb => { queue.push(cb); return queue.length; },
    cancel: () => { queue = []; },
    tick: () => { const q = queue; queue = []; for (const cb of q) cb(); },
    pending: () => queue.length
  };
}

describe('LogTail', () => {
  test('batches lines into one render and caps the buffer', () => {
    const sched = fakeScheduler();
    const renders = [];
    const tail = new LogTail({ limit: 3, render: lines => renders.push(lines), scheduler: sched });
    tail.push('a');
    tail.push('b');
    tail.push('c');
    tail.push('d');
    assert.deepEqual(renders, []);
    sched.tick();
    assert.deepEqual(renders, [['b', 'c', 'd']]);
    assert.equal(sched.pending(), 0);
    tail.dispose();
  });

  test('setLines replaces the buffer and renders on the next frame', () => {
    const sched = fakeScheduler();
    const renders = [];
    const tail = new LogTail({ limit: 10, render: lines => renders.push(lines), scheduler: sched });
    tail.setLines(['one', 'two']);
    sched.tick();
    assert.deepEqual(renders, [['one', 'two']]);
    tail.dispose();
  });
});
