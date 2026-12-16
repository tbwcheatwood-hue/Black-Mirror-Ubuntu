'use strict';
/* Chat view: streaming, branching conversations, thinking, attachments, MCP tools. */
const ChatView = (() => {
  const $ = id => document.getElementById(id);
  const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|log|py|js|mjs|cjs|ts|tsx|jsx|c|h|cc|cpp|hpp|cs|java|go|rs|rb|php|sh|bash|zsh|sql|html|htm|css|scss|xml|yaml|yml|toml|ini|cfg|conf|env|dockerfile|makefile)$/i;
  const state = {
    convs: [], current: null, streaming: false, abort: null,
    servers: [], attachments: [], convMessages: [], lastPromptTokens: 0,
    config: null, searchHits: null,
    mcp: { servers: [], tools: [], openAITools: [], approvals: {} },
    windowStart: null, windowEnd: null
  };
  const WINDOW_SIZE = 80;

  function resetWindow() {
    state.windowStart = null;
    state.windowEnd = null;
  }

  function syncWindowToLatest() {
    state.windowEnd = state.convMessages.length;
    state.windowStart = Math.max(0, state.windowEnd - WINDOW_SIZE);
  }

  async function init() {
    wireComposer();
    wireSide();
    wireDropZone();
    try { state.config = await window.Bridge.getConfig(); } catch (_) { state.config = null; }
    await refreshMcp();
    await reloadConvs();
    window.Bridge.on('server-state', onServerState);
    onServerState(await window.Bridge.servers.list());
    updateBudget();
  }

  /* ---------- conversations ---------- */
  async function reloadConvs(keepCurrent) {
    state.convs = await window.Bridge.chat.list();
    if (!keepCurrent || !state.current || !state.convs.find(c => c.id === state.current.id)) {
      if (state.convs.length) await openConv(state.convs[0].id);
      else await newConv({ silent: true });
    }
    renderConvList();
  }

  async function openConv(id) {
    const conv = await window.Bridge.chat.get(id);
    if (!conv) return;
    state.current = conv;
    state.convMessages = conv.messages || [];
    if (state.searchHits !== null) {
      const search = $('chat-search');
      if (search) search.value = '';
    }
    state.searchHits = null;
    resetWindow();
    renderMessages();
    renderConvList();
    updateBudget();
  }

  async function newConv({ silent } = {}) {
    const server = state.servers.find(s => s.status === 'running');
    const label = serverModelLabel(server);
    state.current = await window.Bridge.chat.create({
      model: label,
      engineId: server ? (server.engineId || null) : null
    });
    state.convMessages = [];
    state.searchHits = null;
    resetWindow();
    renderMessages();
    if (!silent) renderConvList();
    updateBudget();
  }

  /** Never surface JS "undefined" / empty as a model name. */
  function serverModelLabel(server) {
    if (!server) return null;
    const raw = server.displayName
      || (server.model ? String(server.model).split(/[/\\]/).pop() : null)
      || null;
    if (!raw || raw === 'undefined' || raw === 'null') return null;
    return String(raw).replace(/\.gguf$/i, '');
  }

  function convModelLabel(c) {
    const raw = (c && c.model) || null;
    if (!raw || raw === 'undefined' || raw === 'null') return null;
    return String(raw).replace(/\.gguf$/i, '');
  }

  function fmtTok(n) {
    return (n == null || Number.isNaN(Number(n))) ? 'n/a' : String(n);
  }

  function renderConvList() {
    const list = $('conversation-list');
    const q = ($('chat-search').value || '').trim();
    list.innerHTML = '';
    const items = [];
    if (state.searchHits !== null) {
      const seen = new Set();
      for (const hit of state.searchHits) {
        if (seen.has(hit.conversationId)) continue;
        seen.add(hit.conversationId);
        const c = state.convs.find(x => x.id === hit.conversationId)
          || { id: hit.conversationId, title: hit.title || 'Untitled', updatedAt: Date.now() };
        items.push({ conv: c, excerpt: hit.excerpt || '' });
      }
    } else {
      for (const c of state.convs) {
        if (q && !(c.title || '').toLowerCase().includes(q.toLowerCase())) continue;
        items.push({ conv: c, excerpt: '' });
      }
    }
    for (const item of items) list.appendChild(convItem(item.conv, item.excerpt));
    if (!list.children.length) {
      list.appendChild(BMUtil.el('div', { class: 'dim small', text: q ? 'No matches' : 'No conversations yet' }));
    }
  }

  function convItem(c, excerpt) {
    const modelText = convModelLabel(c) || 'no model';
    const item = BMUtil.el('div', {
      class: 'conv-item' + (state.current && state.current.id === c.id ? ' active' : ''),
      onclick: () => openConv(c.id)
    }, [
      BMUtil.el('div', { class: 'conv-title', text: c.title || 'Untitled' }),
      excerpt ? BMUtil.el('div', { class: 'conv-excerpt small dim', text: excerpt }) : null,
      BMUtil.el('div', { class: 'conv-sub' }, [
        BMUtil.el('span', { text: modelText }),
        BMUtil.el('span', {}, [
          BMUtil.el('button', {
            class: 'conv-del', text: '✕', title: 'Delete conversation',
            onclick: async (e) => {
              e.stopPropagation();
              if (!(await uiConfirm('Delete conversation', 'Delete this conversation? Its messages will be removed from disk. This cannot be undone.'))) return;
              await window.Bridge.chat.remove(c.id);
              await reloadConvs();
            }
          }),
          BMUtil.el('span', { text: new Date(c.updatedAt || Date.now()).toLocaleDateString() })
        ])
      ])
    ]);
    return item;
  }

  /* ---------- message rendering ---------- */
  function renderMessages(opts = {}) {
    const box = $('chat-messages');
    const total = state.convMessages.length;
    box.innerHTML = '';
    if (!total) {
      state.windowStart = 0;
      state.windowEnd = 0;
      box.appendChild(BMUtil.el('div', { class: 'dim', style: 'margin:auto;text-align:center;padding:40px' }, [
        BMUtil.el('div', { style: 'font-size:34px;margin-bottom:10px' }),
        BMUtil.el('div', { text: 'Start a conversation. All inference runs locally — nothing leaves this machine.' })
      ]));
      return;
    }
    if (state.windowStart == null || state.windowEnd == null) {
      const initial = windowRange(total, { size: WINDOW_SIZE });
      state.windowStart = initial.start;
      state.windowEnd = initial.end;
    }
    const range = windowRange(total, { size: WINDOW_SIZE, start: state.windowStart, end: state.windowEnd });
    state.windowStart = range.start;
    state.windowEnd = range.end;

    if (range.hasEarlier) {
      const earlier = BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm chat-window-nav',
        text: `↑ Show earlier ${range.start} message${range.start === 1 ? '' : 's'}`,
        onclick: () => {
          state.windowEnd = range.start;
          state.windowStart = Math.max(0, range.start - WINDOW_SIZE);
          renderMessages();
          box.scrollTop = 0;
        }
      });
      box.appendChild(earlier);
    }
    for (let i = range.start; i < range.end; i++) box.appendChild(renderMessage(state.convMessages[i]));
    if (range.hasLater) {
      const later = BMUtil.el('button', {
        class: 'btn btn-ghost btn-sm chat-window-nav',
        text: `↓ Show later ${total - range.end} message${total - range.end === 1 ? '' : 's'}`,
        onclick: () => {
          state.windowStart = range.end;
          state.windowEnd = Math.min(total, range.end + WINDOW_SIZE);
          renderMessages();
          box.scrollTop = box.scrollHeight;
        }
      });
      box.appendChild(later);
    }
    if (!opts.keepScroll) box.scrollTop = box.scrollHeight;
  }

  function renderMessage(m, live) {
    const wrap = BMUtil.el('div', { class: `msg msg-${m.role}`, 'data-message-id': m.id || '' });
    if (!live && m.variantCount > 1) wrap.appendChild(variantNav(m));
    if (m.attachments && m.attachments.length) {
      const atts = BMUtil.el('div', { class: 'msg-attachments' });
      for (const a of m.attachments) {
        if (a.kind === 'image') {
          const img = document.createElement('img');
          img.className = 'att-image';
          img.src = a.dataUrl;
          img.alt = a.name;
          atts.appendChild(img);
        } else {
          atts.appendChild(BMUtil.el('span', { class: 'att-chip' }, [
            BMUtil.el('span', { text: '📄 ' + a.name }),
            a.size ? BMUtil.el('small', { text: BMUtil.formatBytes(a.size) }) : null
          ]));
        }
      }
      wrap.appendChild(atts);
    }
    const bubble = BMUtil.el('div', { class: 'msg-bubble' });
    let parsed = { content: m.content || '', reasoning: null };
    if (m.role === 'assistant') {
      parsed = BMMarkdown.parseThinking(m.content || '', m.reasoning);
      bubble.appendChild(BMMarkdown.render(parsed.content));
    } else {
      bubble.textContent = m.content || '';
    }
    if (live) bubble.appendChild(BMUtil.el('span', { class: 'stream-cursor' }));
    wrap.appendChild(bubble);

    if (m.role === 'assistant' && thinkingEnabled() && parsed.reasoning) {
      wrap.appendChild(renderThinking(parsed.reasoning, m));
    }
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      wrap.appendChild(renderToolTrace(m.toolCalls));
    }

    const meta = BMUtil.el('div', { class: 'msg-meta' });
    const bits = [];
    const msgModel = convModelLabel(m);
    if (msgModel) bits.push(msgModel);
    if (m.usage) {
      const inTok = fmtTok(m.usage.prompt_tokens);
      const outTok = fmtTok(m.usage.completion_tokens);
      let usageBit = `${inTok} in · ${outTok} out`;
      if (m.usage.reasoning_tokens != null) usageBit += ` · ${fmtTok(m.usage.reasoning_tokens)} think`;
      bits.push(usageBit);
      const ctxMax = currentContextMax();
      if (ctxMax && m.usage.prompt_tokens != null) {
        bits.push(`ctx ${Math.min(100, Math.round(100 * m.usage.prompt_tokens / ctxMax))}%`);
      }
    }
    if (m.tps != null && Number.isFinite(m.tps)) bits.push(BMUtil.formatTps(m.tps));
    if (m.stopped) bits.push('stopped');
    if (!live && bits.length) meta.appendChild(BMUtil.el('span', { text: bits.join(' · ') }));
    meta.appendChild(BMUtil.el('span', { text: new Date(m.ts || Date.now()).toLocaleTimeString() }));

    if (!live) {
      const actions = BMUtil.el('span', { class: 'msg-actions' });
      actions.appendChild(BMUtil.el('button', { class: 'link small', text: 'copy', onclick: () => navigator.clipboard.writeText(m.content || '') }));
      if (m.role === 'user') {
        actions.appendChild(BMUtil.el('button', { class: 'link small', text: 'edit & resend', onclick: () => editMessage(m) }));
      } else {
        actions.appendChild(BMUtil.el('button', { class: 'link small', text: 'regenerate', onclick: () => regenerate(m) }));
      }
      meta.appendChild(actions);
    }
    wrap.appendChild(meta);
    return wrap;
  }

  function variantNav(m) {
    const nav = BMUtil.el('div', { class: 'variant-nav' }, [
      BMUtil.el('button', { text: '‹', title: 'Previous variant', onclick: (e) => { e.stopPropagation(); selectVariant(m, 'prev'); } }),
      BMUtil.el('span', { class: 'variant-pos', text: `${m.variantIndex || 1}/${m.variantCount || 1}` }),
      BMUtil.el('button', { text: '›', title: 'Next variant', onclick: (e) => { e.stopPropagation(); selectVariant(m, 'next'); } })
    ]);
    return nav;
  }

  function renderThinking(reasoning, m) {
    const stats = [];
    if (m.usage && m.usage.reasoning_tokens != null) stats.push(`${fmtTok(m.usage.reasoning_tokens)} think tok`);
    else stats.push(`≈${Math.ceil(String(reasoning).length / 4)} tok`);
    if (m.thinkingMs != null && Number.isFinite(m.thinkingMs)) stats.push(`${(m.thinkingMs / 1000).toFixed(1)}s`);
    const body = BMUtil.el('div', { class: 'thinking-body', text: reasoning });
    return BMUtil.el('details', { class: 'thinking-block' }, [
      BMUtil.el('summary', { text: '◈ thinking · ' + stats.join(' · ') }),
      body
    ]);
  }

  function renderToolTrace(trace) {
    const details = BMUtil.el('details', { class: 'tool-trace' }, [
      BMUtil.el('summary', { text: `🔧 ${trace.length} tool call${trace.length === 1 ? '' : 's'}` })
    ]);
    for (const tc of trace) {
      const status = tc.approved === false ? 'denied' : (tc.isError ? 'error' : 'ok');
      details.appendChild(BMUtil.el('div', { class: 'tool-call' }, [
        BMUtil.el('div', {}, [
          BMUtil.el('span', { class: 'tool-call-name', text: tc.name || 'tool' }),
          BMUtil.el('span', { class: 'dim small', text: ' · ' + status })
        ]),
        tc.args ? BMUtil.el('div', { class: 'tool-call-result', text: JSON.stringify(tc.args) }) : null,
        tc.result ? BMUtil.el('div', { class: 'tool-call-result', text: String(tc.result) }) : null
      ]));
    }
    return details;
  }

  function currentContextMax() {
    const server = activeServer();
    if (server && server.params && server.params.contextLength) return Number(server.params.contextLength);
    if (state.config && state.config.params && state.config.params.contextLength) return Number(state.config.params.contextLength);
    return null;
  }

  function activeServer() {
    return state.servers.find(s => s.status === 'running' || s.status === 'starting') || null;
  }

  function thinkingEnabled() {
    if (state.current && state.current.showThinking === false) return false;
    if (state.config && state.config.chat && state.config.chat.showThinking === false) return false;
    return true;
  }

  async function selectVariant(m, direction) {
    if (state.streaming || !state.current) return;
    try {
      const conv = await window.Bridge.chat.selectVariant(state.current.id, m.id, direction);
      if (conv) {
        state.current = conv;
        state.convMessages = conv.messages || [];
        renderMessages();
        renderConvList();
        updateBudget();
      }
    } catch (e) { toast(e.message, 'err'); }
  }

  function editMessage(m) {
    const box = $('chat-messages');
    const idx = state.convMessages.findIndex(x => x.id === m.id);
    if (idx < 0) return;
    const orig = state.convMessages[idx];
    const textarea = BMUtil.el('textarea', { text: orig.content });
    const target = Array.from(box.children).find(el => el.dataset && el.dataset.messageId === m.id);
    if (!target) return;
    const editor = BMUtil.el('div', { class: 'msg msg-user msg-edit' }, [
      textarea,
      BMUtil.el('div', { style: 'display:flex;gap:8px;margin-top:6px;flex-wrap:wrap' }, [
        BMUtil.el('button', {
          class: 'btn btn-ghost btn-sm', text: 'Save',
          onclick: async () => {
            try {
              await window.Bridge.chat.updateMessage(state.current.id, m.id, { content: textarea.value });
              const conv = await window.Bridge.chat.get(state.current.id);
              state.current = conv;
              state.convMessages = conv.messages || [];
              renderMessages();
              renderConvList();
              updateBudget();
            } catch (e) { toast(e.message, 'err'); }
          }
        }),
        BMUtil.el('button', {
          class: 'btn btn-primary btn-sm', text: 'Resend as new branch',
          onclick: async () => {
            try {
              const res = await window.Bridge.chat.editMessage(
                state.current.id, m.id,
                { content: textarea.value, attachments: orig.attachments },
                { branch: true }
              );
              const conv = res && res.conversation ? res.conversation : await window.Bridge.chat.get(state.current.id);
              state.current = conv;
              state.convMessages = conv.messages || [];
              renderMessages();
              renderConvList();
              updateBudget();
              await generate();
            } catch (e) { toast(e.message, 'err'); }
          }
        }),
        BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Cancel', onclick: () => renderMessages() })
      ])
    ]);
    box.replaceChild(editor, target);
    textarea.focus();
  }

  async function regenerate(m) {
    if (state.streaming) return;
    const idx = state.convMessages.findIndex(x => x.id === m.id);
    if (idx < 0) return;
    const base = state.convMessages.slice(0, idx);
    if (!base.some(x => x.role === 'user')) return;
    await generate({ variantOf: m.id, baseMessages: base });
  }

  /* ---------- composer ---------- */
  function wireComposer() {
    const input = $('composer-input');
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(180, input.scrollHeight) + 'px';
      updateBudget();
    });
    $('btn-send').addEventListener('click', () => send());
    $('btn-stop').addEventListener('click', () => { if (state.abort) state.abort.abort(); });
    $('btn-new-chat').addEventListener('click', () => newConv());
    $('btn-new-chat-2').addEventListener('click', () => newConv());
    $('btn-attach').addEventListener('click', () => $('attach-input').click());
    $('attach-input').addEventListener('change', async e => {
      await addFiles(e.target.files);
      e.target.value = '';
    });
  }

  function hasFiles(e) {
    const dt = e && e.dataTransfer;
    return !!(dt && Array.from(dt.types || []).includes('Files'));
  }

  function wireDropZone() {
    const zone = document.querySelector('.chat-col');
    if (!zone) return;
    let depth = 0;
    zone.addEventListener('dragenter', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      zone.classList.add('drag-over');
    });
    zone.addEventListener('dragover', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) zone.classList.remove('drag-over');
    });
    zone.addEventListener('drop', async e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      zone.classList.remove('drag-over');
      await addFiles(e.dataTransfer.files);
    });
  }

  async function addFiles(files) {
    for (const file of Array.from(files || [])) {
      if (!file) continue;
      try {
        if (file.type && file.type.startsWith('image/')) {
          const dataUrl = await fileToDataUrl(file);
          state.attachments.push({ kind: 'image', name: file.name, dataUrl, mime: file.type, size: file.size });
        } else if ((file.type && file.type.startsWith('text/')) || TEXT_EXT.test(file.name) || !file.type) {
          const text = await file.text();
          if (text.length > 500000) toast(`${file.name} is large — only the first 500,000 characters are attached.`, 'warn');
          state.attachments.push({
            kind: 'text',
            name: file.name,
            content: text.slice(0, 500000),
            mime: file.type || 'text/plain',
            size: file.size
          });
        } else {
          toast(`Unsupported attachment type: ${file.name}`, 'warn');
        }
      } catch (e) {
        toast(`Could not read ${file.name}: ${e.message}`, 'err');
      }
    }
    renderAttachments();
    updateBudget();
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  function renderAttachments() {
    const box = $('attachments-preview');
    box.innerHTML = '';
    state.attachments.forEach((a, i) => {
      const chip = BMUtil.el('span', { class: 'att-chip' }, [
        BMUtil.el('span', { text: (a.kind === 'image' ? '🖼 ' : '📄 ') + a.name + '  ' }),
        a.size ? BMUtil.el('small', { text: BMUtil.formatBytes(a.size) }) : null,
        BMUtil.el('button', {
          class: 'conv-del', text: '✕', title: 'Remove attachment',
          onclick: () => { state.attachments.splice(i, 1); renderAttachments(); updateBudget(); }
        })
      ]);
      box.appendChild(chip);
    });
  }

  function updateBudget() {
    const box = $('context-budget');
    const fill = $('context-budget-fill');
    const text = $('context-budget-text');
    if (!box || !fill || !text || typeof ContextBudget === 'undefined') return;
    const limit = currentContextMax() || 8192;
    const server = activeServer();
    const maxOut = (server && server.params && server.params.maxTokens)
      || (state.config && state.config.params && state.config.params.maxTokens)
      || 0;
    const budget = ContextBudget.computeContextBudget({
      systemPrompt: state.current ? state.current.systemPrompt : '',
      messages: state.convMessages,
      attachments: state.attachments,
      tools: state.mcp.openAITools,
      contextLength: limit,
      maxOutputTokens: maxOut
    });
    const suffix = budget.level === 'over' ? ' · over limit' : (budget.level === 'warn' ? ' · near limit' : '');
    text.textContent = `${budget.used.toLocaleString()} / ${limit.toLocaleString()} est. tok · ${budget.percent}%${suffix}`;
    fill.style.width = Math.min(100, Math.max(0, budget.percent)) + '%';
    fill.className = 'context-budget-fill level-' + budget.level;
    box.className = 'context-budget level-' + budget.level;
    box.title = [
      `system ${budget.system}`,
      `history ${budget.history}`,
      `attachments ${budget.attachments}`,
      `tools ${budget.tools}`,
      `output reserve ${budget.reserve}`,
      'Estimates use ~4 characters per token; image attachments use a fixed estimate.'
    ].join(' · ');
  }

  async function refreshMcp() {
    if (!window.Bridge.mcp || !window.Bridge.mcp.list) {
      state.mcp = { servers: [], tools: [], openAITools: [], approvals: {} };
      updateBudget();
      return;
    }
    try {
      const st = await window.Bridge.mcp.list();
      state.mcp = {
        servers: (st && st.servers) || [],
        tools: (st && st.tools) || [],
        openAITools: (st && st.openAITools) || [],
        approvals: (st && st.approvals) || {}
      };
    } catch (e) {
      state.mcp = { servers: [], tools: [], openAITools: [], approvals: {} };
    }
    updateBudget();
  }

  function onServerState(servers) {
    state.servers = servers || [];
    const running = state.servers.find(s => s.status === 'running');
    const badge = $('chat-server-badge');
    if (running) {
      badge.className = 'badge badge-on';
      const model = serverModelLabel(running) || 'model';
      const engine = running.engineId || running.family || 'engine';
      badge.textContent = `${model} · ${engine} · :${running.port}`;
      $('api-endpoint-chip').textContent = running.baseUrl + '/v1';
      $('composer-warn').classList.add('hidden');
      populateModelSelect(running);
    } else {
      badge.className = 'badge badge-off';
      badge.textContent = 'no server running';
      $('composer-warn').classList.remove('hidden');
      $('composer-warn').textContent = 'No local server is running. Launch one from Servers → Launch model server. Chat requires a local inference process.';
      $('chat-model-select').innerHTML = '<option>—</option>';
    }
    updateBudget();
  }

  function populateModelSelect(server) {
    const sel = $('chat-model-select');
    const label = serverModelLabel(server) || 'loaded model';
    sel.innerHTML = `<option>${BMUtil.esc(label)}</option>`;
    sel.disabled = true;
  }

  async function send() {
    const input = $('composer-input');
    const text = input.value.trim();
    if ((!text && !state.attachments.length) || state.streaming) return;
    const server = activeServer();
    if (!server) { toast('Start a server first (Servers view)', 'warn'); return; }
    input.value = '';
    input.style.height = 'auto';

    const attachments = state.attachments.splice(0, state.attachments.length);
    renderAttachments();
    const userMsg = await window.Bridge.chat.append(state.current.id, { role: 'user', content: text, attachments });
    state.convMessages.push(userMsg);
    resetWindow();
    renderMessages();
    updateBudget();
    await generate();
  }

  function buildApiMessages(messages = state.convMessages) {
    const out = [];
    if (state.current && state.current.systemPrompt) {
      out.push({ role: 'system', content: state.current.systemPrompt });
    }
    for (const m of messages) {
      if (m.role === 'user') {
        const content = m.content || '';
        if (m.attachments && m.attachments.some(a => a.kind === 'image')) {
          const parts = [{ type: 'text', text: content }];
          for (const a of m.attachments.filter(a => a.kind === 'image')) {
            parts.push({ type: 'image_url', image_url: { url: a.dataUrl } });
          }
          out.push({ role: 'user', content: parts });
        } else {
          let full = content;
          for (const a of (m.attachments || []).filter(a => a.kind === 'text')) {
            full += `\n\n--- attached: ${a.name} ---\n${a.content}\n--- end of ${a.name} ---`;
          }
          out.push({ role: 'user', content: full });
        }
      } else if (m.role === 'assistant' && m.content) {
        out.push({ role: 'assistant', content: m.content });
      }
    }
    return out;
  }

  async function generate(opts = {}) {
    const server = activeServer();
    if (!server || !state.current) return;
    const baseMessages = Array.isArray(opts.baseMessages) ? opts.baseMessages : state.convMessages;
    const modelLabel = serverModelLabel(server);
    const messages = buildApiMessages(baseMessages);
    const box = $('chat-messages');
    const live = renderMessage({ role: 'assistant', content: '', ts: Date.now(), model: modelLabel }, true);
    box.appendChild(live);
    box.scrollTop = box.scrollHeight;
    const bubble = live.querySelector('.msg-bubble');
    bubble.innerHTML = '<span class="typing-dots"><span></span><span></span><span></span></span>';
    const liveTools = BMUtil.el('div', { class: 'msg-tools' });
    live.appendChild(liveTools);

    if (modelLabel && state.current && !convModelLabel(state.current)) {
      try {
        state.current = await window.Bridge.chat.setMeta(state.current.id, {
          model: modelLabel,
          engineId: server.engineId || null
        });
        renderConvList();
      } catch (_) { /* non-fatal */ }
    }

    let tools = [];
    try {
      if (window.Bridge.mcp && window.Bridge.mcp.tools) tools = await window.Bridge.mcp.tools();
      state.mcp.openAITools = tools || [];
    } catch (_) { tools = []; }

    state.streaming = true;
    $('btn-send').classList.add('hidden');
    $('btn-stop').classList.remove('hidden');
    const showThinking = thinkingEnabled();
    state.abort = new AbortController();
    const t0 = Date.now();
    let streamed = '';
    let streamedReasoning = '';
    let firstReasoningAt = null;
    let firstContentAt = null;

    // Coalesce token deltas: Markdown parsing and DOM replacement happen at
    // most once per animation frame, not once per token.
    const contentBatcher = new StreamBatcher({
      minIntervalMs: 33,
      maxDelayMs: 100,
      onFlush: () => {
        bubble.innerHTML = '';
        bubble.appendChild(BMMarkdown.render(streamed));
        bubble.appendChild(BMUtil.el('span', { class: 'stream-cursor' }));
        box.scrollTop = box.scrollHeight;
      }
    });
    const reasoningBatcher = new StreamBatcher({
      minIntervalMs: 33,
      maxDelayMs: 100,
      onFlush: () => {
        if (!showThinking) return;
        const tp = $('chat-thinking');
        tp.classList.remove('hidden');
        $('thinking-content').textContent = streamedReasoning;
        tp.scrollTop = tp.scrollHeight;
        // Reasoning arriving before any content: show an explicit "thinking"
        // state so the response does not look missing or stalled.
        if (!streamed && state.streaming) {
          bubble.innerHTML = '<span class="thinking-status">◈ thinking…</span><span class="stream-cursor"></span>';
        }
      }
    });

    const onDelta = (d) => {
      if (firstContentAt === null) firstContentAt = Date.now();
      streamed += d;
      contentBatcher.push(d);
    };
    const onReasoning = (d) => {
      if (firstReasoningAt === null) firstReasoningAt = Date.now();
      streamedReasoning += d;
      reasoningBatcher.push(d);
    };

    const params = (server.params || {});
    const thinkingMode = params.thinkingMode || 'auto';
    const requestFn = async (roundMessages, roundTools) => {
      if (window.PreviewMode && typeof window.Bridge.fakeChatStream === 'function') {
        const fake = await window.Bridge.fakeChatStream(
          d => onDelta(d),
          d => onReasoning(d),
          state.abort.signal,
          thinkingMode
        );
        return { ...fake, stopped: false, toolCalls: [] };
      }
      return StreamClient.chat({
        baseUrl: server.baseUrl,
        model: modelLabel || 'default',
        messages: roundMessages,
        params,
        thinking: thinkingMode,
        engineFamily: server.family || null,
        tools: roundTools,
        signal: state.abort.signal,
        onDelta,
        onReasoning
      });
    };

    const approve = async ({ name, args, toolCall }) => {
      const approvals = state.mcp.approvals || {};
      if (approvals[name]) return 'once';
      const decision = await promptToolApproval(name, args, toolCall);
      if (decision === 'always') {
        try {
          await window.Bridge.mcp.setApproval(name, true);
          state.mcp.approvals[name] = true;
        } catch (e) { toast('Could not save approval: ' + e.message, 'warn'); }
        return 'once';
      }
      return decision;
    };

    const onToolResult = (item) => {
      liveTools.appendChild(renderToolCallCard(item));
      box.scrollTop = box.scrollHeight;
    };

    try {
      const result = await BMToolLoop.runToolLoop({
        messages,
        tools,
        requestFn,
        callTool: (name, args) => window.Bridge.mcp.callTool(name, args),
        approve,
        maxRounds: 6,
        signal: state.abort.signal,
        onToolResult
      });
      contentBatcher.flushNow();
      reasoningBatcher.flushNow();
      const usage = result.usage || null;
      const tps = (result.tps != null && Number.isFinite(result.tps))
        ? result.tps
        : (usage && usage.completion_tokens != null && result.elapsedMs > 0
          ? usage.completion_tokens / (result.elapsedMs / 1000)
          : null);
      if (usage && usage.prompt_tokens != null) state.lastPromptTokens = usage.prompt_tokens;
      if (thinkingMode === 'off' && streamedReasoning) {
        toast('Thinking mode is Off, but this model still emitted reasoning. The backend/template may not honor enable_thinking=false.', 'warn');
      }
      const finalContent = streamed || result.content || (result.toolLoopExceeded ? '(tool loop limit reached)' : '');
      const thinkingMs = firstReasoningAt ? Math.max(0, (firstContentAt || Date.now()) - firstReasoningAt) : null;
      const saved = await window.Bridge.chat.append(state.current.id, {
        role: 'assistant',
        content: finalContent || (result.stopped ? '(stopped)' : '(empty response)'),
        reasoning: streamedReasoning || result.reasoning || null,
        usage,
        tps,
        model: modelLabel,
        engineId: server.engineId || null,
        stopped: result.stopped,
        thinkingMs,
        toolCalls: result.toolCalls && result.toolCalls.length ? result.toolCalls : null
      }, opts.variantOf ? { variantOf: opts.variantOf } : {});
      if (opts.variantOf) {
        const oldIdx = state.convMessages.findIndex(x => x.id === opts.variantOf);
        const prefix = oldIdx >= 0 ? state.convMessages.slice(0, oldIdx) : baseMessages;
        state.convMessages = prefix.concat([saved]);
      } else {
        state.convMessages.push(saved);
      }
      state.current.messages = state.convMessages;
      syncWindowToLatest();
      renderMessages();
      updateStats(saved);
      await reloadConvs(true);
      updateBudget();
    } catch (e) {
      if (e.name === 'AbortError' || /aborted/i.test(e.message || '')) {
        contentBatcher.flushNow();
        bubble.textContent = streamed + '  (stopped)';
        if (streamed || streamedReasoning) {
          const saved = await window.Bridge.chat.append(state.current.id, {
            role: 'assistant',
            content: streamed || '(stopped)',
            reasoning: streamedReasoning || null,
            model: modelLabel,
            engineId: server.engineId || null,
            stopped: true,
            thinkingMs: firstReasoningAt ? Math.max(0, Date.now() - firstReasoningAt) : null,
            usage: state.lastPromptTokens != null
              ? { prompt_tokens: state.lastPromptTokens, completion_tokens: null }
              : null
          }, opts.variantOf ? { variantOf: opts.variantOf } : {});
          if (opts.variantOf) {
            const oldIdx = state.convMessages.findIndex(x => x.id === opts.variantOf);
            const prefix = oldIdx >= 0 ? state.convMessages.slice(0, oldIdx) : baseMessages;
            state.convMessages = prefix.concat([saved]);
          } else {
            state.convMessages.push(saved);
          }
          state.current.messages = state.convMessages;
          syncWindowToLatest();
          renderMessages();
          updateStats(saved);
          await reloadConvs(true);
          updateBudget();
        } else {
          live.remove();
        }
      } else {
        bubble.innerHTML = `<span style="color:var(--err)">✕ ${BMUtil.esc(e.message)}</span>`;
        toast(e.message, 'err');
      }
    } finally {
      contentBatcher.dispose();
      reasoningBatcher.dispose();
      state.streaming = false;
      state.abort = null;
      $('btn-send').classList.remove('hidden');
      $('btn-stop').classList.add('hidden');
      setTimeout(() => $('chat-thinking').classList.add('hidden'), 4000);
      updateBudget();
    }
  }

  function promptToolApproval(name, args, toolCall) {
    return new Promise(resolve => {
      const box = BMUtil.el('div', { class: 'tool-approval glass' }, [
        BMUtil.el('div', { class: 'tool-approval-title', text: 'MCP tool call needs approval' }),
        BMUtil.el('div', { class: 'tool-approval-name', text: name || 'tool' }),
        BMUtil.el('div', { class: 'tool-approval-args', text: JSON.stringify(args || {}, null, 2) })
      ]);
      const done = (decision) => { box.remove(); resolve(decision); };
      box.appendChild(BMUtil.el('div', { class: 'tool-approval-actions' }, [
        BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Allow once', onclick: () => done('once') }),
        BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Always allow', onclick: () => done('always') }),
        BMUtil.el('button', { class: 'btn btn-danger btn-sm', text: 'Deny', onclick: () => done('deny') })
      ]));
      $('chat-messages').appendChild(box);
      $('chat-messages').scrollTop = $('chat-messages').scrollHeight;
    });
  }

  function renderToolCallCard(item) {
    const status = item.approved === false ? 'denied' : (item.isError ? 'error' : 'ok');
    return BMUtil.el('div', { class: 'tool-call' }, [
      BMUtil.el('div', {}, [
        BMUtil.el('span', { class: 'tool-call-name', text: item.name || 'tool' }),
        BMUtil.el('span', { class: 'dim small', text: ' · ' + status })
      ]),
      item.result ? BMUtil.el('div', { class: 'tool-call-result', text: String(item.result) }) : null
    ]);
  }

  function updateStats(m) {
    const el = $('chat-stats');
    const measuredOut = state.convMessages.reduce((a, x) => {
      const n = x.usage && x.usage.completion_tokens;
      return a + (n != null && Number.isFinite(n) ? n : 0);
    }, 0);
    const hasAnyOut = state.convMessages.some(x => x.usage && x.usage.completion_tokens != null);
    const ctx = currentContextMax();
    const used = m.usage && m.usage.prompt_tokens != null
      ? m.usage.prompt_tokens + (m.usage.completion_tokens || 0)
      : null;
    el.innerHTML = [
      hasAnyOut ? `session ${measuredOut} tok` : null,
      m.usage
        ? `last: ${fmtTok(m.usage.prompt_tokens)}↑ ${fmtTok(m.usage.completion_tokens)}↓`
        : null,
      (m.tps != null && Number.isFinite(m.tps)) ? BMUtil.formatTps(m.tps) : null,
      ctx && used != null ? `context ${Math.min(100, Math.round(100 * used / ctx))}% of ${ctx.toLocaleString()}` : null
    ].filter(Boolean).join('  ·  ');
  }

  function wireSide() {
    $('chat-search').addEventListener('input', BMUtil.debounce(async () => {
      const q = ($('chat-search').value || '').trim();
      if (!q) {
        state.searchHits = null;
        renderConvList();
        return;
      }
      try { state.searchHits = await window.Bridge.chat.search(q); }
      catch (_) { state.searchHits = []; }
      renderConvList();
    }, 180));
    $('thinking-toggle').addEventListener('click', () => {
      const c = $('thinking-content');
      c.style.display = c.style.display === 'none' ? 'block' : 'none';
    });
  }

  return {
    init,
    newConversation: () => newConv(),
    focusComposer: () => { const el = $('composer-input'); if (el) el.focus(); }
  };
})();
