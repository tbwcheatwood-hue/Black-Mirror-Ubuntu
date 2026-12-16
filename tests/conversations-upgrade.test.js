'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Conversations } = require('../main/core/conversations');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-conv-upgrade-' + name + '-'));
}

describe('Conversation tree, branching and migration', () => {
  test('appendMessage preserves structured-output metadata for validation', () => {
    const dir = tmpdir('structured-meta');
    try {
      const cs = new Conversations(dir, console);
      const conv = cs.create({ title: 'Structured output' });
      const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
      const saved = cs.appendMessage(conv.id, {
        role: 'assistant',
        content: '{"ok":true}',
        structured: { mode: 'json_schema', name: 'result', schema }
      });
      const loaded = cs.get(conv.id);
      const msg = loaded.messages.find(m => m.id === saved.id);
      assert.deepEqual(msg.structured, { mode: 'json_schema', name: 'result', schema });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('migrates a legacy flat conversation into a tree and indexes it', () => {
    const dir = tmpdir('legacy');
    const cdir = path.join(dir, 'conversations');
    fs.mkdirSync(cdir, { recursive: true });
    fs.writeFileSync(path.join(cdir, 'index.json'), JSON.stringify({ order: ['1'], nextId: 2 }));
    fs.writeFileSync(path.join(cdir, 'conv-1.json'), JSON.stringify({
      id: '1',
      title: 'Legacy notes',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { id: 'm1', role: 'user', content: 'legacy vulkan note', ts: 1 },
        { id: 'm2', role: 'assistant', content: 'legacy answer', ts: 2 }
      ],
      stats: { promptTokens: 0, completionTokens: 0 }
    }));

    const cs = new Conversations(dir, console);
    const conv = cs.get('1');
    assert.equal(conv.schemaVersion, 2);
    assert.equal(conv.messages.length, 2);
    assert.equal(conv.messages[0].id, 'm1');
    assert.equal(conv.messages[1].id, 'm2');
    assert.equal(conv.messageTree.activeLeafId, 'm2');
    assert.deepEqual(conv.messageTree.nodes.m1.children, ['m2']);

    const persisted = JSON.parse(fs.readFileSync(path.join(cdir, 'conv-1.json'), 'utf8'));
    assert.ok(persisted.messageTree, 'migration is persisted');
    assert.equal(persisted.schemaVersion, 2);
    assert.equal(cs.search('vulkan').length, 1);
    assert.ok(fs.existsSync(path.join(cdir, 'search-index.json')));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('editing creates sibling branches, regeneration creates assistant variants, and switching restores paths', () => {
    const dir = tmpdir('branch');
    const cs = new Conversations(dir, console);
    const c = cs.create({ title: 'Branching' });
    const u1 = cs.appendMessage(c.id, { role: 'user', content: 'first question' });
    const a1 = cs.appendMessage(c.id, { role: 'assistant', content: 'first answer' });

    const edited = cs.editMessage(c.id, u1.id, { content: 'second question' }, { branch: true });
    assert.equal(edited.message.content, 'second question');
    assert.equal(edited.conversation.messages.length, 1, 'new user branch is active');
    const a2 = cs.appendMessage(c.id, { role: 'assistant', content: 'second answer' });

    let conv = cs.get(c.id);
    assert.deepEqual(conv.messages.map(m => m.content), ['second question', 'second answer']);
    assert.equal(conv.messages[0].variantCount, 2);
    assert.equal(conv.messages[0].variantIndex, 2);
    assert.ok(conv.messageTree.nodes[a1.id], 'old answer is retained');

    conv = cs.selectVariant(c.id, edited.message.id, 'prev');
    assert.deepEqual(conv.messages.map(m => m.content), ['first question', 'first answer']);
    conv = cs.selectVariant(c.id, u1.id, 'next');
    assert.deepEqual(conv.messages.map(m => m.content), ['second question', 'second answer']);

    const regen = cs.appendMessage(c.id, { role: 'assistant', content: 'second answer v2' }, { variantOf: a2.id });
    conv = cs.get(c.id);
    assert.deepEqual(conv.messages.map(m => m.content), ['second question', 'second answer v2']);
    assert.equal(conv.messages[1].variantCount, 2);
    assert.equal(conv.messages[1].variantIndex, 2);
    conv = cs.selectVariant(c.id, regen.id, 'prev');
    assert.equal(conv.messages[1].content, 'second answer');

    conv = cs.selectVariant(c.id, edited.message.id, 'prev');
    assert.equal(conv.messages[0].content, 'first question');
    cs.updateMessage(c.id, u1.id, { content: 'edited in place' });
    assert.equal(cs.get(c.id).messages[0].content, 'edited in place');

    const oldHit = cs.search('first answer');
    assert.ok(oldHit.some(h => h.messageId === a1.id), 'inactive branch is searchable');
    const newHit = cs.search('second answer v2');
    assert.ok(newHit.some(h => h.messageId === regen.id), 'new variant is searchable');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('search index survives reload and supports prefix queries', () => {
    const dir = tmpdir('search');
    const cs = new Conversations(dir, console);
    const c = cs.create({ title: 'Vulkan offload' });
    cs.appendMessage(c.id, { role: 'user', content: 'Explain tensor split for multiple GPUs' });
    cs.setMeta(c.id, { title: 'Vulkan offload' });
    const cs2 = new Conversations(dir, console);
    assert.equal(cs2.search('vulkan').length, 1);
    assert.ok(cs2.search('tensor').length >= 1);
    assert.ok(cs2.search('tens').length >= 1, 'prefix query uses the index');
    assert.deepEqual(cs2.search(''), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
