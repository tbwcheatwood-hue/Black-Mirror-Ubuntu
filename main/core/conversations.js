'use strict';
/**
 * Conversation persistence: one JSON file per conversation under
 * <dataDir>/conversations/.
 *
 * Storage upgrade (v2):
 *  - Messages are nodes in a tree (parentId + children) so editing/regenerating
 *    creates sibling variants without losing the previous answer.
 *  - `messages` remains the active root→leaf path for backwards compatibility
 *    with existing callers and the renderer.
 *  - A persisted inverted token index (search-index.json) makes full-text
 *    search fast; legacy conversations are migrated on first load.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { JsonStore } = require('../core/store');

const INDEX_DEFAULTS = { order: [], nextId: 1 };
const SEARCH_VERSION = 1;
const SEARCH_DEFAULTS = { version: SEARCH_VERSION, tokens: {}, docs: {} };
const CONV_SCHEMA_VERSION = 2;

function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const matches = s.match(/[\p{L}\p{N}_]+/gu);
  return matches ? [...new Set(matches)] : [];
}

class Conversations {
  constructor(dataDir, logger) {
    this.dir = path.join(dataDir, 'conversations');
    this.logger = logger || { info() {}, warn() {}, error() {} };
    fs.mkdirSync(this.dir, { recursive: true });
    this.index = new JsonStore(path.join(this.dir, 'index.json'), INDEX_DEFAULTS);
    this.index.load();
    if (!Array.isArray(this.index.data.order)) this.index.data.order = [];
    this.index.data.order = this.index.data.order.map(String);
    if (!Number.isFinite(Number(this.index.data.nextId)) || Number(this.index.data.nextId) < 1) {
      this.index.data.nextId = 1;
    }
    this.searchIndex = new JsonStore(path.join(this.dir, 'search-index.json'), SEARCH_DEFAULTS);
    this.searchIndex.load();
    this._msgSeq = 0;
    this._migrateExisting();
  }

  _file(id) {
    // ids are numeric strings we generate — reject anything else instead of
    // sanitizing it into a different conversation's filename.
    if (id === undefined || id === null) throw new Error('Invalid conversation id');
    const raw = String(id);
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error(`Invalid conversation id: ${raw}`);
    return path.join(this.dir, `conv-${raw}.json`);
  }

  _readRaw(id) {
    try {
      return JSON.parse(fs.readFileSync(this._file(id), 'utf8'));
    } catch (_) {
      return null;
    }
  }

  _writeConvFile(conv) {
    const file = this._file(conv.id);
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(conv, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore cleanup failure */ }
      throw e;
    }
  }

  _newMessageId() {
    this._msgSeq++;
    return 'msg-' + Date.now() + '-' + Math.floor(Math.random() * 100000) + '-' + this._msgSeq;
  }

  _nodeFromMessage(m) {
    const node = {
      id: m && m.id ? String(m.id) : this._newMessageId(),
      role: (m && m.role) || 'user',
      content: m && m.content != null ? m.content : '',
      reasoning: m && m.reasoning != null ? m.reasoning : null,
      attachments: m && m.attachments != null ? m.attachments : null,
      model: m && m.model != null ? m.model : null,
      engineId: m && m.engineId != null ? m.engineId : null,
      usage: m && m.usage != null ? m.usage : null,
      tps: m && m.tps != null ? m.tps : null,
      stopped: !!(m && m.stopped),
      ts: (m && m.ts) || Date.now(),
      parentId: m && m.parentId != null ? String(m.parentId) : null,
      children: m && Array.isArray(m.children) ? m.children.slice() : []
    };
    for (const k of [
      'thinkingMs', 'toolCalls', 'toolTrace', 'editedAt', 'error',
      // OpenAI-style tool-calling messages (assistant tool_calls + role:"tool" results).
      'tool_calls', 'tool_call_id', 'name', 'function_call', 'structured',
      // Agent skill metadata attached to a turn (activated skill / command).
      'skill', 'activeSkill'
    ]) {
      if (m && m[k] !== undefined) node[k] = m[k];
    }
    return node;
  }

  _legacyTree(rawMessages) {
    const tree = { nodes: {}, roots: [], activeLeafId: null };
    let prev = null;
    for (const rm of rawMessages) {
      if (!rm || typeof rm !== 'object') continue;
      const node = this._nodeFromMessage(rm);
      node.children = [];
      node.parentId = prev;
      if (prev && tree.nodes[prev]) tree.nodes[prev].children.push(node.id);
      else {
        node.parentId = null;
        tree.roots.push(node.id);
      }
      tree.nodes[node.id] = node;
      prev = node.id;
    }
    tree.activeLeafId = prev;
    return tree;
  }

  _descendLeaf(tree, nodeId) {
    let cur = nodeId;
    const seen = new Set();
    while (cur && tree.nodes[cur] && !seen.has(cur)) {
      seen.add(cur);
      const node = tree.nodes[cur];
      const kids = Array.isArray(node.children) ? node.children.filter(id => tree.nodes[id]) : [];
      if (!kids.length) break;
      cur = kids[kids.length - 1];
    }
    return cur || null;
  }

  _activePublicMessages(tree) {
    const out = [];
    const seen = new Set();
    let cur = tree.activeLeafId;
    while (cur && tree.nodes[cur] && !seen.has(cur)) {
      seen.add(cur);
      const node = tree.nodes[cur];
      const siblings = node.parentId && tree.nodes[node.parentId]
        ? tree.nodes[node.parentId].children
        : tree.roots;
      const idx = siblings.indexOf(node.id);
      const copy = {
        ...node,
        variantIndex: idx >= 0 ? idx + 1 : 1,
        variantCount: Math.max(1, siblings.length)
      };
      delete copy.children;
      out.push(copy);
      cur = node.parentId;
    }
    return out.reverse();
  }

  _publicMessage(node, tree) {
    const siblings = node.parentId && tree.nodes[node.parentId]
      ? tree.nodes[node.parentId].children
      : tree.roots;
    const idx = siblings.indexOf(node.id);
    const copy = {
      ...node,
      variantIndex: idx >= 0 ? idx + 1 : 1,
      variantCount: Math.max(1, siblings.length)
    };
    delete copy.children;
    return copy;
  }

  _normalize(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let conv;
    try { conv = structuredClone(raw); } catch (_) { conv = JSON.parse(JSON.stringify(raw)); }
    let changed = false;

    conv.id = conv.id != null ? String(conv.id) : null;
    if (!conv.createdAt) { conv.createdAt = conv.updatedAt || Date.now(); changed = true; }
    if (!conv.updatedAt) { conv.updatedAt = conv.createdAt; changed = true; }
    if (!conv.stats || typeof conv.stats !== 'object') {
      conv.stats = { promptTokens: 0, completionTokens: 0 };
      changed = true;
    } else {
      if (typeof conv.stats.promptTokens !== 'number') { conv.stats.promptTokens = 0; changed = true; }
      if (typeof conv.stats.completionTokens !== 'number') { conv.stats.completionTokens = 0; changed = true; }
    }
    if (conv.title == null) { conv.title = 'New conversation'; changed = true; }
    if (!Array.isArray(conv.messages)) { conv.messages = []; changed = true; }

    let tree = conv.messageTree;
    const validTree = tree && typeof tree === 'object' && tree.nodes && typeof tree.nodes === 'object'
      && Array.isArray(tree.roots);
    if (!validTree) {
      // Legacy v1 conversations: a flat messages array becomes one linear tree.
      tree = this._legacyTree(conv.messages);
      conv.messageTree = tree;
      conv.schemaVersion = CONV_SCHEMA_VERSION;
      changed = true;
    } else {
      for (const [key, node] of Object.entries(tree.nodes)) {
        if (!node || typeof node !== 'object') { delete tree.nodes[key]; changed = true; continue; }
        if (!node.id) { node.id = key; changed = true; }
        if (!Array.isArray(node.children)) { node.children = []; changed = true; }
        if (node.parentId === undefined) node.parentId = null;
        const validChildren = node.children.filter(id => id && tree.nodes[id]);
        if (validChildren.length !== node.children.length) changed = true;
        node.children = validChildren;
      }
      const validRoots = tree.roots.filter(id => tree.nodes[id]);
      if (validRoots.length !== tree.roots.length) changed = true;
      tree.roots = validRoots;

      // Reconcile external/legacy writes to messages: any message id not yet in
      // the tree is imported as a node (chain them in order).
      const rawMessages = Array.isArray(conv.messages) ? conv.messages : [];
      let prev = null;
      let imported = false;
      for (const rm of rawMessages) {
        if (!rm || typeof rm !== 'object') continue;
        const id = rm.id != null ? String(rm.id) : null;
        if (id && tree.nodes[id]) { prev = id; continue; }
        const node = this._nodeFromMessage(rm);
        node.children = [];
        const parentId = prev && tree.nodes[prev] ? prev : null;
        node.parentId = parentId;
        if (parentId) {
          if (!tree.nodes[parentId].children.includes(node.id)) tree.nodes[parentId].children.push(node.id);
        } else if (!tree.roots.includes(node.id)) {
          tree.roots.push(node.id);
        }
        tree.nodes[node.id] = node;
        prev = node.id;
        imported = true;
        changed = true;
      }
      if (imported) tree.activeLeafId = prev;

      if (!tree.activeLeafId || !tree.nodes[tree.activeLeafId]) {
        const lastRoot = tree.roots[tree.roots.length - 1];
        tree.activeLeafId = lastRoot ? this._descendLeaf(tree, lastRoot) : null;
        changed = true;
      }
      conv.messageTree = tree;
      if (conv.schemaVersion !== CONV_SCHEMA_VERSION) {
        conv.schemaVersion = CONV_SCHEMA_VERSION;
        changed = true;
      }
    }

    // Drop dangling parent links defensively so a truncated/corrupt file still opens.
    for (const node of Object.values(tree.nodes)) {
      if (node.parentId && !tree.nodes[node.parentId]) {
        node.parentId = null;
        if (!tree.roots.includes(node.id)) tree.roots.push(node.id);
        changed = true;
      }
    }

    conv.messages = this._activePublicMessages(tree);
    return { conv, changed };
  }

  _load(id) {
    const raw = this._readRaw(id);
    if (!raw) return null;
    const norm = this._normalize(raw);
    return norm ? norm.conv : null;
  }

  _sync(conv) {
    conv.messages = this._activePublicMessages(conv.messageTree);
    return conv;
  }

  _migrateExisting() {
    const order = this.index.data.order || [];
    const loaded = [];
    let migrated = false;
    for (const id of order) {
      const raw = this._readRaw(id);
      if (!raw) continue;
      const norm = this._normalize(raw);
      if (!norm) continue;
      if (norm.changed) {
        this._writeConvFile(norm.conv);
        migrated = true;
      }
      loaded.push(norm.conv);
    }
    const idx = this.searchIndex.data || {};
    const docs = idx.docs && typeof idx.docs === 'object' ? idx.docs : null;
    const tokens = idx.tokens && typeof idx.tokens === 'object' ? idx.tokens : null;
    const valid = idx.version === SEARCH_VERSION && docs && tokens
      && loaded.every(c => !!docs[c.id])
      && Object.keys(docs).every(id => order.includes(id));
    if (!valid || migrated) {
      this._rebuildSearchIndex(loaded);
    }
  }

  /* ---------------- search index ---------------- */

  _messageSearchText(node) {
    if (!node) return '';
    const parts = [node.content || '', node.reasoning || ''];
    if (Array.isArray(node.attachments)) {
      for (const a of node.attachments) {
        if (!a) continue;
        if (a.name) parts.push(a.name);
        if (a.content) parts.push(a.content);
      }
    }
    if (Array.isArray(node.toolCalls)) {
      for (const tc of node.toolCalls) {
        if (!tc) continue;
        if (tc.name) parts.push(tc.name);
        if (tc.result) parts.push(typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result));
      }
    }
    if (Array.isArray(node.tool_calls)) {
      for (const tc of node.tool_calls) {
        if (!tc) continue;
        const fn = tc.function || {};
        if (fn.name) parts.push(fn.name);
        if (fn.arguments) parts.push(typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments));
      }
    }
    if (node.name) parts.push(String(node.name));
    if (node.tool_call_id) parts.push(String(node.tool_call_id));
    if (Array.isArray(node.toolTrace)) {
      for (const tc of node.toolTrace) {
        if (!tc) continue;
        if (tc.name) parts.push(tc.name);
        if (tc.result) parts.push(String(tc.result));
      }
    }
    return parts.filter(Boolean).join('\n');
  }

  _removeConversationTokens(convId) {
    const idx = this.searchIndex.data;
    if (!idx || !idx.docs) return;
    const old = idx.docs[convId];
    if (old && Array.isArray(old.tokens)) {
      for (const token of old.tokens) {
        const arr = idx.tokens[token];
        if (!Array.isArray(arr)) continue;
        const next = arr.filter(id => id !== convId);
        if (next.length) idx.tokens[token] = next;
        else delete idx.tokens[token];
      }
    }
    delete idx.docs[convId];
  }

  _indexConversation(conv) {
    const idx = this.searchIndex.data;
    if (!idx.tokens || typeof idx.tokens !== 'object') idx.tokens = {};
    if (!idx.docs || typeof idx.docs !== 'object') idx.docs = {};
    this._removeConversationTokens(conv.id);
    const tokens = new Set();
    for (const t of tokenize(conv.title || '')) tokens.add(t);
    const nodes = conv.messageTree && conv.messageTree.nodes ? Object.values(conv.messageTree.nodes) : (conv.messages || []);
    for (const node of nodes) {
      for (const t of tokenize(this._messageSearchText(node))) tokens.add(t);
    }
    const list = [...tokens];
    for (const t of list) {
      if (!Array.isArray(idx.tokens[t])) idx.tokens[t] = [];
      if (!idx.tokens[t].includes(conv.id)) idx.tokens[t].push(conv.id);
    }
    idx.docs[conv.id] = {
      title: conv.title || '',
      updatedAt: conv.updatedAt || 0,
      tokens: list
    };
  }

  _persistSearchIndex() {
    this.searchIndex.data.version = SEARCH_VERSION;
    this.searchIndex.save();
  }

  _rebuildSearchIndex(convs) {
    this.searchIndex.replace({ version: SEARCH_VERSION, tokens: {}, docs: {} });
    for (const conv of convs) this._indexConversation(conv);
    this._persistSearchIndex();
  }

  _candidateIds(tokens) {
    const idx = this.searchIndex.data || {};
    const map = idx.tokens || {};
    const allKeys = Object.keys(map);
    let candidates = null;
    for (const term of tokens) {
      const found = new Set();
      const exact = map[term];
      if (Array.isArray(exact)) for (const id of exact) found.add(id);
      if (!found.size) {
        for (const key of allKeys) {
          if (key.startsWith(term) && Array.isArray(map[key])) {
            for (const id of map[key]) found.add(id);
          }
        }
      }
      if (!found.size) return [];
      candidates = candidates === null ? found : new Set([...candidates].filter(id => found.has(id)));
      if (!candidates.size) return [];
    }
    return candidates ? [...candidates] : [];
  }

  /* ---------------- public conversation API ---------------- */

  list() {
    const order = this.index.data.order || [];
    return order
      .map(id => this._load(id))
      .filter(Boolean)
      .map(c => ({
        id: c.id,
        title: c.title,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        model: this._resolveModel(c),
        engineId: c.engineId || null,
        messageCount: (c.messages || []).length,
        lastMessage: c.messages && c.messages.length
          ? String(c.messages[c.messages.length - 1].content || '').slice(0, 120)
          : ''
      }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /**
   * Prefer conversation-level model; otherwise use the most recent message
   * that recorded one. Never invent identities when none were stored.
   */
  _resolveModel(c) {
    const clean = (v) => {
      if (v == null) return null;
      const s = String(v).trim();
      if (!s || s === 'undefined' || s === 'null') return null;
      return s;
    };
    const top = clean(c.model);
    if (top) return top;
    const msgs = c.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = clean(msgs[i] && msgs[i].model);
      if (m) return m;
    }
    // Also consider inactive branches (older sibling variants) so the model
    // identity is not lost just because the user switched branches.
    const nodes = c.messageTree && c.messageTree.nodes ? Object.values(c.messageTree.nodes) : [];
    for (let i = nodes.length - 1; i >= 0; i--) {
      const m = clean(nodes[i] && nodes[i].model);
      if (m) return m;
    }
    return null;
  }

  get(id) { return this._load(id); }

  create({ title = 'New conversation', model = null, engineId = null, systemPrompt = '' } = {}) {
    const id = String(this.index.data.nextId++);
    const now = Date.now();
    const conv = {
      id,
      schemaVersion: CONV_SCHEMA_VERSION,
      title,
      model,
      engineId,
      systemPrompt,
      createdAt: now,
      updatedAt: now,
      messageTree: { nodes: {}, roots: [], activeLeafId: null },
      messages: [],
      stats: { promptTokens: 0, completionTokens: 0 }
    };
    this._save(conv);
    this.index.data.order = [id, ...(this.index.data.order || [])];
    this.index.save();
    return conv;
  }

  _save(conv) {
    conv.updatedAt = Date.now();
    conv.schemaVersion = CONV_SCHEMA_VERSION;
    this._sync(conv);
    this._writeConvFile(conv);
    this._indexConversation(conv);
    this._persistSearchIndex();
    return conv;
  }

  appendMessage(id, msg, opts = {}) {
    const conv = this._load(id);
    if (!conv) throw new Error(`Conversation ${id} not found`);
    const tree = conv.messageTree;
    let parentId = tree.activeLeafId || null;
    if (opts && opts.variantOf !== undefined && opts.variantOf !== null) {
      const target = tree.nodes[opts.variantOf];
      if (!target) throw new Error(`Message ${opts.variantOf} not found`);
      parentId = target.parentId || null;
    } else if (opts && opts.parentId !== undefined) {
      parentId = opts.parentId;
      if (parentId !== null && !tree.nodes[parentId]) throw new Error(`Parent message ${parentId} not found`);
    }

    const m = this._nodeFromMessage(msg || {});
    m.id = (msg && msg.id) ? String(msg.id) : this._newMessageId();
    m.children = [];
    m.parentId = parentId;
    m.content = msg && msg.content != null ? msg.content : '';
    m.model = (msg && msg.model) || conv.model || null;
    m.engineId = (msg && msg.engineId) || conv.engineId || null;
    m.usage = msg && msg.usage ? msg.usage : null;
    m.tps = msg && msg.tps != null ? msg.tps : null;
    m.stopped = !!(msg && msg.stopped);
    m.ts = (msg && msg.ts) || Date.now();
    if (msg && msg.reasoning) m.reasoning = msg.reasoning;
    if (msg && msg.attachments) m.attachments = msg.attachments;
    if (msg && msg.thinkingMs != null) m.thinkingMs = msg.thinkingMs;
    if (msg && msg.toolCalls) m.toolCalls = msg.toolCalls;
    if (msg && msg.toolTrace) m.toolTrace = msg.toolTrace;
    if (msg && msg.tool_calls) m.tool_calls = msg.tool_calls;
    if (msg && msg.tool_call_id != null) m.tool_call_id = msg.tool_call_id;
    if (msg && msg.name != null) m.name = msg.name;
    if (msg && msg.function_call) m.function_call = msg.function_call;
    if (msg && msg.structured) m.structured = msg.structured;
    if (msg && msg.skill !== undefined) m.skill = msg.skill;
    if (msg && msg.activeSkill !== undefined) m.activeSkill = msg.activeSkill;
    if (msg && msg.editedAt != null) m.editedAt = msg.editedAt;

    if (parentId) {
      tree.nodes[parentId].children.push(m.id);
    } else {
      tree.roots.push(m.id);
    }
    tree.nodes[m.id] = m;
    tree.activeLeafId = m.id;

    // Backfill conversation model/engine from the first message that knows them.
    if (!this._resolveModel({ model: conv.model, messages: [] }) && m.model) {
      conv.model = m.model;
    }
    if (!conv.engineId && m.engineId) conv.engineId = m.engineId;
    if (m.usage) {
      if (m.usage.prompt_tokens != null) conv.stats.promptTokens += m.usage.prompt_tokens || 0;
      if (m.usage.completion_tokens != null) conv.stats.completionTokens += m.usage.completion_tokens || 0;
    }
    // auto-title from first user message
    if (!conv.titleSet && m.role === 'user' && m.content) {
      conv.title = String(m.content).slice(0, 60).replace(/\s+/g, ' ').trim() || conv.title;
      conv.titleSet = true;
    }
    this._save(conv);
    return this._publicMessage(m, tree);
  }

  /** Update a message in place (edit without creating a branch). */
  updateMessage(id, msgId, patch) {
    const conv = this._load(id);
    if (!conv) throw new Error(`Conversation ${id} not found`);
    const tree = conv.messageTree;
    const node = tree.nodes[msgId];
    if (!node) throw new Error(`Message ${msgId} not found`);
    for (const [k, v] of Object.entries(patch || {})) {
      if (k === 'id' || k === 'parentId' || k === 'children' || k === 'variantIndex' || k === 'variantCount') continue;
      node[k] = v;
    }
    if (patch && patch.content !== undefined && patch.editedAt === undefined) {
      node.editedAt = Date.now();
    }
    this._save(conv);
    return this._publicMessage(node, tree);
  }

  /**
   * Edit a message. By default a sibling variant is created under the same
   * parent (keeping history intact); pass { branch: false } to edit in place.
   * Returns { message, conversation } for branching, or the updated message
   * for an in-place edit.
   */
  editMessage(id, msgId, patch, opts = {}) {
    if (opts && opts.branch === false) {
      return this.updateMessage(id, msgId, patch);
    }
    const conv = this._load(id);
    if (!conv) throw new Error(`Conversation ${id} not found`);
    const tree = conv.messageTree;
    const target = tree.nodes[msgId];
    if (!target) throw new Error(`Message ${msgId} not found`);
    const merged = {
      ...target,
      ...(patch || {}),
      id: this._newMessageId(),
      parentId: target.parentId || null,
      children: [],
      ts: Date.now(),
      editedAt: Date.now()
    };
    const node = this._nodeFromMessage(merged);
    node.children = [];
    node.parentId = target.parentId || null;
    if (node.parentId && tree.nodes[node.parentId]) tree.nodes[node.parentId].children.push(node.id);
    else {
      node.parentId = null;
      tree.roots.push(node.id);
    }
    tree.nodes[node.id] = node;
    tree.activeLeafId = node.id;
    this._save(conv);
    return { message: this._publicMessage(node, tree), conversation: conv };
  }

  /**
   * Switch the active branch to a sibling variant of msgId.
   * action: 'prev' | 'next' | 0-based numeric index | { index } | { delta }.
   * Returns the updated conversation (active path in .messages).
   */
  selectVariant(id, msgId, action = 'next') {
    const conv = this._load(id);
    if (!conv) throw new Error(`Conversation ${id} not found`);
    const tree = conv.messageTree;
    const node = tree.nodes[msgId];
    if (!node) throw new Error(`Message ${msgId} not found`);
    const siblings = node.parentId && tree.nodes[node.parentId]
      ? tree.nodes[node.parentId].children
      : tree.roots;
    const idx = siblings.indexOf(node.id);
    const len = siblings.length;
    if (len < 2 || idx < 0) return conv;
    let targetIdx = idx;
    const direction = typeof action === 'string' ? action : null;
    if (typeof action === 'number' && Number.isFinite(action)) {
      targetIdx = Math.trunc(action);
    } else if (direction === 'prev' || direction === 'previous') {
      targetIdx = (idx - 1 + len) % len;
    } else if (direction === 'next') {
      targetIdx = (idx + 1) % len;
    } else if (action && typeof action === 'object') {
      if (action.index != null && Number.isFinite(Number(action.index))) targetIdx = Math.trunc(Number(action.index));
      else if (action.delta != null && Number.isFinite(Number(action.delta))) {
        const delta = Math.trunc(Number(action.delta));
        targetIdx = ((idx + delta) % len + len) % len;
      } else if (action.direction === 'prev' || action.direction === 'previous') {
        targetIdx = (idx - 1 + len) % len;
      } else if (action.direction === 'next') {
        targetIdx = (idx + 1) % len;
      }
    }
    if (targetIdx < 0) targetIdx = ((targetIdx % len) + len) % len;
    if (targetIdx >= len) targetIdx = targetIdx % len;
    const targetId = siblings[targetIdx];
    if (!targetId || !tree.nodes[targetId]) return conv;
    tree.activeLeafId = this._descendLeaf(tree, targetId);
    this._save(conv);
    return conv;
  }

  _removeSubtree(tree, nodeId) {
    const node = tree.nodes[nodeId];
    if (!node) return;
    for (const childId of [...(node.children || [])]) this._removeSubtree(tree, childId);
    delete tree.nodes[nodeId];
    tree.roots = tree.roots.filter(x => x !== nodeId);
    for (const n of Object.values(tree.nodes)) {
      if (Array.isArray(n.children)) n.children = n.children.filter(x => x !== nodeId);
    }
  }

  /** Truncate history after (and including) a message — legacy edit/regenerate helper. */
  truncateFrom(id, msgId, { inclusive = true } = {}) {
    const conv = this._load(id);
    if (!conv) throw new Error(`Conversation ${id} not found`);
    const tree = conv.messageTree;
    const node = tree.nodes[msgId];
    if (!node) throw new Error(`Message ${msgId} not found`);
    if (inclusive) {
      const parentId = node.parentId || null;
      this._removeSubtree(tree, msgId);
      if (parentId && tree.nodes[parentId]) {
        tree.activeLeafId = parentId;
      } else {
        const lastRoot = tree.roots[tree.roots.length - 1];
        tree.activeLeafId = lastRoot ? this._descendLeaf(tree, lastRoot) : null;
      }
    } else {
      for (const childId of [...(node.children || [])]) this._removeSubtree(tree, childId);
      node.children = [];
      tree.activeLeafId = node.id;
    }
    this._save(conv);
    return conv;
  }

  setMeta(id, patch) {
    const conv = this._load(id);
    if (!conv) throw new Error(`Conversation ${id} not found`);
    for (const k of ['title', 'model', 'engineId', 'systemPrompt', 'showThinking']) {
      if (patch && patch[k] !== undefined) conv[k] = patch[k];
      if (k === 'title' && patch && patch.title !== undefined) conv.titleSet = true;
    }
    this._save(conv);
    return conv;
  }

  remove(id) {
    const conv = this._load(id);
    if (!conv) return false;
    fs.rmSync(this._file(id), { force: true });
    this.index.data.order = this.index.data.order.filter(x => x !== String(id));
    this.index.save();
    this._removeConversationTokens(String(id));
    this._persistSearchIndex();
    return true;
  }

  /** Fast full-text search over indexed titles + all message branches. */
  search(query) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) return [];
    const tokens = tokenize(q);
    if (!tokens.length) return [];
    const candidates = this._candidateIds(tokens);
    if (!candidates.length) return [];
    const hits = [];
    const convs = candidates
      .map(id => this._load(id))
      .filter(Boolean)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const conv of convs) {
      const title = conv.title || '';
      if (title.toLowerCase().includes(q)) {
        hits.push({ conversationId: conv.id, title, messageId: null, excerpt: title });
        if (hits.length >= 50) return hits;
        continue;
      }
      const nodes = conv.messageTree && conv.messageTree.nodes
        ? Object.values(conv.messageTree.nodes).sort((a, b) => (a.ts || 0) - (b.ts || 0))
        : (conv.messages || []);
      for (const m of nodes) {
        const text = this._messageSearchText(m);
        const lower = text.toLowerCase();
        const containsPhrase = lower.includes(q);
        if (!containsPhrase && !tokens.every(t => lower.includes(t))) continue;
        let at = lower.indexOf(q);
        if (at < 0) {
          for (const t of tokens) {
            at = lower.indexOf(t);
            if (at >= 0) break;
          }
        }
        const start = Math.max(0, at - 60);
        const excerpt = text.slice(start, Math.max(0, at) + q.length + 60).replace(/\s+/g, ' ');
        hits.push({ conversationId: conv.id, title, messageId: m.id, excerpt });
        if (hits.length >= 50) return hits;
      }
    }
    return hits;
  }

  totalMessages() {
    return this.list().reduce((a, c) => a + c.messageCount, 0);
  }
}

module.exports = { Conversations, tokenize, CONV_SCHEMA_VERSION };
