'use strict';
/* Chat view: streaming, branching conversations, thinking, attachments, MCP tools. */

/** Keep only valid OpenAI tool_calls; display traces ({name,args,result}) are not API data. */
function normalizeOpenAIToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const tc of raw) {
    if (!tc || typeof tc !== 'object') continue;
    const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
    if (!fn) continue;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    const id = typeof tc.id === 'string' && tc.id.trim() ? tc.id : '';
    if (!name || !id) continue;
    let args = fn.arguments;
    if (typeof args !== 'string') args = args != null ? JSON.stringify(args) : '{}';
    out.push({ id, type: 'function', function: { name, arguments: args } });
  }
  return out;
}

/** Build an OpenAI-compatible message list from saved conversation messages. */
function buildChatApiMessages(messages = [], systemPrompt = '') {
  const out = [];
  if (systemPrompt) out.push({ role: 'system', content: String(systemPrompt) });
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      const content = typeof m.content === 'string' ? m.content : String(m.content == null ? '' : m.content);
      const attachments = Array.isArray(m.attachments) ? m.attachments : [];
      const images = attachments.filter(a => a && a.kind === 'image' && a.dataUrl);
      if (images.length) {
        const parts = [{ type: 'text', text: content }];
        for (const a of images) parts.push({ type: 'image_url', image_url: { url: a.dataUrl } });
        out.push({ role: 'user', content: parts });
      } else {
        let full = content;
        for (const a of attachments.filter(a => a && a.kind === 'text')) {
          const name = a.name || 'file';
          full += `\n\n--- attached: ${name} ---\n${a.content != null ? a.content : ''}\n--- end of ${name} ---`;
        }
        out.push({ role: 'user', content: full });
      }
    } else if (m.role === 'assistant') {
      const content = typeof m.content === 'string' ? m.content : (m.content == null ? null : String(m.content));
      const toolCalls = normalizeOpenAIToolCalls(m.tool_calls);
      if (!toolCalls.length) {
        if (content) out.push({ role: 'assistant', content });
        continue;
      }
      // Tool results only make sense directly after their matching assistant call.
      const results = new Map();
      let j = i + 1;
      while (j < list.length && list[j] && list[j].role === 'tool') {
        const tm = list[j];
        const id = tm.tool_call_id || tm.toolCallId;
        if (typeof id === 'string' && id.trim() && !results.has(id)) {
          results.set(id, {
            role: 'tool',
            tool_call_id: id,
            content: typeof tm.content === 'string' ? tm.content : String(tm.content == null ? '' : tm.content)
          });
        }
        j++;
      }
      const matchedCalls = toolCalls.filter(tc => results.has(tc.id));
      if (matchedCalls.length) {
        out.push({ role: 'assistant', content: content || null, tool_calls: matchedCalls });
        for (const tc of matchedCalls) out.push(results.get(tc.id));
      } else if (content) {
        out.push({ role: 'assistant', content });
      }
      i = j - 1;
    }
  }
  return out;
}

const ChatContextBudget = (typeof ContextBudget !== 'undefined')
  ? ContextBudget
  : (typeof require === 'function' ? require('../contextbudget') : null);
const ChatAgentTools = (typeof BMAgentTools !== 'undefined')
  ? BMAgentTools
  : (typeof require === 'function' ? require('../agenttools') : null);
const ChatSkillRuntime = (typeof BMSkillRuntime !== 'undefined')
  ? BMSkillRuntime
  : (typeof require === 'function' ? require('../skillruntime') : null);

/** Build the model label shown for a server (never "undefined" or empty). */
function serverLabelForTarget(server) {
  if (!server) return null;
  const raw = server.displayName
    || (server.model ? String(server.model).split(/[/\\]/).pop() : null)
    || null;
  if (!raw || raw === 'undefined' || raw === 'null') return null;
  return String(raw).replace(/\.gguf$/i, '');
}

function chatTargetId(serverId, modelKey) {
  return `${serverId}::${modelKey || ''}`;
}

/**
 * Build selectable chat targets from running servers.
 * LM Studio is attach-only: follow the model LM Studio currently has loaded
 * instead of the stale model key saved when the server was attached.
 */
function buildChatTargets(servers = [], lmModelsByServer = {}) {
  const list = Array.isArray(servers) ? servers : [];
  const modelsByServer = lmModelsByServer && typeof lmModelsByServer === 'object' ? lmModelsByServer : {};
  const out = [];
  for (const s of list) {
    if (!s || !(s.status === 'running' || s.status === 'starting')) continue;
    const family = String(s.family || s.engineId || '').toLowerCase();
    const isLmStudio = family === 'lmstudio';
    if (isLmStudio) {
      const models = (Array.isArray(modelsByServer[s.id]) ? modelsByServer[s.id] : [])
        .filter(m => m && m.id);
      const chosen = models.length
        ? models
        : (s.model ? [{ id: s.model, state: s.state || 'not-loaded' }] : []);
      for (const m of chosen) {
        const key = String(m.id);
        const isLoaded = m.state === 'loaded' || m.loaded === true;
        const loadedContextLength = Number(m.loadedContextLength) || null;
        const maxContextLength = Number(m.maxContextLength) || null;
        out.push({
          id: chatTargetId(s.id, key),
          serverId: s.id,
          server: s,
          modelKey: key,
          label: m.displayName || key,
          engineId: s.engineId || 'lmstudio',
          family: s.family || 'lmstudio',
          port: s.port,
          mode: s.mode || null,
          loaded: isLoaded,
          preferred: String(key) === String(s.model || ''),
          // Loaded models only use their loaded context. A max is never the real limit.
          contextLength: isLoaded
            ? (loadedContextLength || null)
            : (Number(m.contextLength) || maxContextLength || null),
          maxContextLength,
          startedAt: Number(s.startedAt) || 0
        });
      }
      continue;
    }
    const label = serverLabelForTarget(s) || 'loaded model';
    const ctx = Number(s.params && s.params.contextLength) || null;
    out.push({
      id: chatTargetId(s.id, label),
      serverId: s.id,
      server: s,
      modelKey: label,
      label,
      engineId: s.engineId || null,
      family: s.family || null,
      port: s.port,
      mode: s.mode || null,
      loaded: s.status === 'running',
      contextLength: ctx,
      maxContextLength: ctx,
      startedAt: Number(s.startedAt) || 0
    });
  }
  return out;
}

/** Keep the current target if it still exists; otherwise prefer the newest server/model. */
function chooseChatTargetId(targets = [], currentId = null) {
  const list = Array.isArray(targets) ? targets : [];
  if (!list.length) return null;
  if (currentId && list.some(t => t.id === currentId)) return currentId;
  const sorted = list.slice().sort((a, b) =>
    (Number(b.startedAt) - Number(a.startedAt))
    || (Number(b.loaded) - Number(a.loaded))
    || (Number(!!b.preferred) - Number(!!a.preferred))
    || String(a.label || '').localeCompare(String(b.label || ''))
  );
  return sorted[0].id;
}

/** Effective context limit for a chat target (loaded LM Studio context, not launch params). */
function chatContextLimit(target, config) {
  if (!target) return null;
  const family = String(target.family || target.engineId || '').toLowerCase();
  const ctx = Number(target.contextLength);
  if (family === 'lmstudio') {
    if (target.loaded && Number.isFinite(ctx) && ctx > 0) return ctx;
    // An unloaded LM Studio model is loaded on the first request with LM Studio's
    // own default (often 8192). Use a conservative cap until the real loaded value exists.
    if (Number.isFinite(ctx) && ctx > 0) return Math.min(ctx, 8192);
    return 8192;
  }
  if (Number.isFinite(ctx) && ctx > 0) return ctx;
  if (target.server && target.server.params && target.server.params.contextLength) {
    return Number(target.server.params.contextLength) || null;
  }
  if (config && config.params && config.params.contextLength) return Number(config.params.contextLength) || null;
  return null;
}

/**
 * Drop the oldest chat messages until the request fits the context limit.
 * Keeps leading system messages and the newest user message. Tool-call groups
 * are dropped together so OpenAI message pairing stays valid.
 */
function fitChatMessages(messages = [], opts = {}) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const limit = Number(opts.contextLength) || 0;
  if (!list.length || !limit || !ChatContextBudget) {
    return { messages: list, omitted: 0, over: false, used: null, limit };
  }
  const tools = Array.isArray(opts.tools) ? opts.tools : [];
  const ratioRaw = Number(opts.calibrationRatio);
  const ratio = Number.isFinite(ratioRaw) && ratioRaw > 0 ? ratioRaw : 1;
  const toolsTokens = tools.length ? ChatContextBudget.estimateTokens(JSON.stringify(tools), ratio) : 0;
  const reserve = Math.max(0, Number(opts.reserveTokens) || 0);
  const messageTokens = m => ChatContextBudget.messageTokens(m, undefined, ratio);
  const count = arr => arr.reduce((sum, m) => sum + messageTokens(m), 0);
  let used = count(list) + toolsTokens + reserve;
  if (used <= limit) return { messages: list, omitted: 0, over: false, used, limit, toolsTokens };

  let systemEnd = 0;
  while (systemEnd < list.length && list[systemEnd] && list[systemEnd].role === 'system') systemEnd++;
  const out = list.slice();
  let omitted = 0;
  while (used > limit) {
    let lastUser = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i] && out[i].role === 'user') { lastUser = i; break; }
    }
    if (lastUser < 0) lastUser = out.length - 1;
    let dropAt = -1;
    for (let i = systemEnd; i < lastUser; i++) {
      if (!out[i] || out[i].role === 'system') continue;
      dropAt = i;
      break;
    }
    if (dropAt < 0) break;
    const first = out[dropAt];
    used -= messageTokens(first);
    out.splice(dropAt, 1);
    omitted++;
    if (first && first.role === 'assistant' && Array.isArray(first.tool_calls) && first.tool_calls.length) {
      while (out[dropAt] && out[dropAt].role === 'tool') {
        used -= messageTokens(out[dropAt]);
        out.splice(dropAt, 1);
        omitted++;
      }
    }
  }
  return { messages: out, omitted, over: used > limit, used, limit, toolsTokens };
}

/** Read the real token counts from LM Studio context-size errors when present. */
function parseChatContextError(message) {
  const raw = String(message == null ? '' : message);
  if (!raw) return null;
  const num = s => Number(String(s).replace(/[,_\s]/g, ''));
  let requestTokens = null;
  let contextTokens = null;
  let m = raw.match(/request\s*\(([\d,_\s]+)\s*tokens?\)\s*exceeds the available context size\s*\(([\d,_\s]+)\s*tokens?\)/i);
  if (m) {
    requestTokens = num(m[1]);
    contextTokens = num(m[2]);
  } else if ((m = raw.match(/exceeds the available context size\s*\(([\d,_\s]+)\s*tokens?\)/i))
    || (m = raw.match(/maximum context length is\s*([\d,_\s]+)\s*tokens?/i))
    || (m = raw.match(/context length of only\s*([\d,_\s]+)\s*tokens?/i))
    || (m = raw.match(/context (?:window|size|length)[^\d]{0,40}([\d,_\s]+)\s*tokens?/i))) {
    contextTokens = num(m[1]);
  }
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return null;
  return {
    requestTokens: Number.isFinite(requestTokens) && requestTokens > 0 ? Math.floor(requestTokens) : null,
    contextTokens: Math.floor(contextTokens)
  };
}

/** Turn raw engine errors such as LM Studio's "terminated" into actionable text. */
function formatChatError(message, opts = {}) {
  const raw = String(message == null ? '' : message).trim();
  const lower = raw.toLowerCase();
  const limit = Number(opts.contextLength);
  const ctx = Number.isFinite(limit) && limit > 0 ? ` (context limit ${limit.toLocaleString()} tokens)` : '';
  const engineCrash = lower.includes('engine protocol predict request failed')
    || lower.includes('cuda error')
    || lower.includes('resource allocation failed');
  if (engineCrash) {
    return `LM Studio lost its model engine during the request ("${raw}")${ctx}. The engine probably ran out of GPU memory. Reload the model in LM Studio or lower its context length or GPU layers, then try again.`;
  }
  const contextFailure = lower === 'terminated'
    || lower.includes('terminated')
    || lower.includes('exceeds the available context')
    || lower.includes('context size')
    || lower.includes('out of memory');
  if (contextFailure) {
    return `The engine stopped this request ("${raw || 'terminated'}")${ctx}. The prompt may be larger than the model's context window, or LM Studio may have run out of GPU memory. Load the model with a larger context or lower GPU layers, start a new conversation, or turn off Agent Mode.`;
  }
  return raw || 'Inference request failed';
}

/** Pure Agent Mode helpers (also exported for Node tests). */
const AgentUI = (() => {
  function toolKind(name, description = '', annotations = {}) {
    return ChatAgentTools.toolKind(name, description, annotations);
  }

  function classifyTool(name, description = '', annotations = {}) {
    return ChatAgentTools.classifyTool(name, description, annotations);
  }

  function createApprovalState({ id, name, args, description } = {}) {
    return {
      id: id || '',
      name: name || 'tool',
      args: args && typeof args === 'object' ? args : {},
      kind: toolKind(name, description),
      status: 'pending',
      decision: null,
      result: null,
      error: null,
      autoApproved: false
    };
  }

  function decideApproval(state, decision) {
    if (!state || state.status !== 'pending') return state;
    if (decision === 'deny') {
      state.status = 'denied';
      state.decision = 'deny';
      return state;
    }
    state.status = 'running';
    state.decision = decision === 'always' ? 'always' : 'once';
    state.autoApproved = decision === 'always';
    return state;
  }

  function completeApproval(state, result, isError = false) {
    if (!state || state.status === 'denied') return state;
    state.status = isError ? 'error' : 'complete';
    state.result = result == null ? '' : String(result);
    state.error = isError ? String(result || 'Tool failed') : null;
    return state;
  }

  function toOpenAITools(tools) {
    return ChatAgentTools.toOpenAITools(tools);
  }

  function buildAgentSystemPrompt(tools = [], basePrompt = '', opts = {}) {
    return ChatAgentTools.buildAgentSystemPrompt(tools, basePrompt, opts);
  }

  function agentServerWarning(server, config) {
    if (!server || (server.status && server.status !== 'running')) return null;
    const params = (server.params && typeof server.params === 'object') ? server.params : {};
    const family = String(server.family || server.engineId || server.engine || '').toLowerCase();
    const isLlama = family.includes('llama');
    const caps = server.capabilities || server.probedCapabilities || null;
    const noJinja = params.toolCalling === false
      || server.toolCalling === false
      || (caps && (caps.toolCalling === false || caps.jinja === false || caps.chatTemplate === 'builtin'
        || (caps.helpFlags && Object.prototype.hasOwnProperty.call(caps.helpFlags, 'jinja') && caps.helpFlags.jinja === false)));
    const warnings = [];
    if (isLlama && noJinja) {
      warnings.push('Agent Mode needs --jinja (tool calling) enabled on the active llama.cpp server.');
    }
    const ctxRaw = params.contextLength != null ? params.contextLength
      : (config && config.params && config.params.contextLength != null ? config.params.contextLength : null);
    const ctx = Number(ctxRaw);
    if (Number.isFinite(ctx) && ctx > 0 && ctx < 16384) {
      warnings.push(`Agent Mode needs at least 16384 context tokens; active server uses ${ctx}.`);
    }
    return warnings.length ? warnings.join(' ') : null;
  }

  function agentSamplingParams(params = {}) {
    const p = (params && typeof params === 'object') ? params : {};
    const raw = p.temperature;
    const num = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
    const useDefault = raw === undefined || raw === null || raw === '' || !Number.isFinite(num) || num === 0.8;
    return { ...p, temperature: useDefault ? 0.15 : num };
  }

  return { toolKind, classifyTool, createApprovalState, decideApproval, completeApproval, toOpenAITools, buildAgentSystemPrompt, agentServerWarning, agentSamplingParams, filterMcpTools: (...args) => ChatAgentTools.filterMcpTools(...args), mergeSessionTools: (...args) => ChatAgentTools.mergeSessionTools(...args) };
})();

if (typeof window !== 'undefined') window.AgentUI = AgentUI;

/**
 * Pure Agent Skill picker / pill helpers (also exported for Node tests).
 * Skills are progressive-disclosure metadata only; the full SKILL.md body is
 * fetched by the runtime branch when a skill is activated.
 */
const SkillUI = (() => {
  const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

  function normalizeSkill(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name == null ? '' : raw.name).trim();
    if (!name) return null;
    const sourceRaw = String(raw.source == null ? '' : raw.source).trim();
    let origin = String(raw.origin == null ? '' : raw.origin).trim().toLowerCase();
    if (!origin) {
      origin = sourceRaw.startsWith('mcp:') ? 'mcp' : (sourceRaw === 'user' ? 'user' : 'builtin');
    }
    if (origin.startsWith('mcp')) origin = 'mcp';
    const rawCommand = String(raw.command == null ? '' : raw.command).trim().replace(/^\/+/, '').toLowerCase();
    const command = NAME_RE.test(rawCommand) ? rawCommand : '';
    let allowedTools = null;
    if (Array.isArray(raw.allowedTools)) {
      allowedTools = raw.allowedTools.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
    } else if (typeof raw.allowedTools === 'string') {
      allowedTools = raw.allowedTools.split(/[\s,]+/).map(v => v.trim()).filter(Boolean);
    }
    return {
      ...raw,
      name,
      command,
      description: String(raw.description == null ? '' : raw.description).trim(),
      allowedTools,
      readOnly: raw.readOnly === true,
      source: sourceRaw || origin,
      origin,
      enabled: raw.enabled === undefined ? true : raw.enabled !== false,
      references: Array.isArray(raw.references) ? raw.references.slice() : []
    };
  }

  function normalizeSkillsPayload(payload) {
    const errors = [];
    let list = [];
    let mcpSupported = false;
    const errorText = (e) => {
      if (e && typeof e === 'object') {
        if (typeof e.message === 'string' && e.message.trim()) return e.message.trim();
        if (Array.isArray(e.errors)) return e.errors.join('; ');
        try { return JSON.stringify(e); } catch (_) { return String(e); }
      }
      return String(e);
    };
    if (Array.isArray(payload)) {
      list = payload;
    } else if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.skills)) list = payload.skills;
      if (Array.isArray(payload.errors)) errors.push(...payload.errors.map(errorText).filter(Boolean));
      mcpSupported = !!payload.mcpSupported;
    }
    const skills = list.map(normalizeSkill).filter(Boolean);
    return { skills, errors, mcpSupported };
  }

  function skillOriginLabel(skill) {
    const origin = skill && skill.origin ? String(skill.origin).toLowerCase() : '';
    if (origin === 'user') return 'User';
    if (origin.startsWith('mcp')) return 'MCP';
    if (origin === 'builtin') return 'Built-in';
    return 'Unknown';
  }

  function skillOriginClass(skill) {
    const origin = skill && skill.origin ? String(skill.origin).toLowerCase() : '';
    if (origin === 'user') return 'skill-badge skill-badge-user';
    if (origin.startsWith('mcp')) return 'skill-badge skill-badge-mcp';
    return 'skill-badge skill-badge-builtin';
  }

  function skillAccessLabel(skill) {
    return skill && skill.readOnly === true ? 'Read-Only' : 'Read/Write';
  }

  function skillBadgeClass(skill) {
    return skill && skill.readOnly === true
      ? 'skill-badge skill-badge-readonly'
      : 'skill-badge skill-badge-readwrite';
  }

  function skillCommandLabel(skill) {
    if (!skill) return '';
    return '/' + (skill.command || skill.name || '');
  }

  /** Return the typed slash query when the composer starts with "/<partial>" (no spaces yet). */
  function composerSkillQuery(text) {
    const s = String(text == null ? '' : text);
    const m = /^\/([a-zA-Z0-9_-]*)$/.exec(s);
    return m ? m[1].toLowerCase() : null;
  }

  function filterSkills(skills, query) {
    const q = String(query == null ? '' : query).trim().toLowerCase().replace(/^\/+/, '');
    const list = (Array.isArray(skills) ? skills : [])
      .map(normalizeSkill)
      .filter(s => s && s.enabled !== false);
    if (!q) {
      return list.slice().sort((a, b) => (a.command || a.name).localeCompare(b.command || b.name));
    }
    const scored = [];
    for (const s of list) {
      const command = (s.command || '').toLowerCase();
      const name = s.name.toLowerCase();
      let score = -1;
      if (command === q || name === q) score = 0;
      else if (command.startsWith(q) || name.startsWith(q)) score = 1;
      else if (command.includes(q) || name.includes(q)) score = 2;
      if (score >= 0) scored.push({ s, score });
    }
    scored.sort((a, b) => a.score - b.score || (a.s.command || a.s.name).localeCompare(b.s.command || b.s.name));
    return scored.map(x => x.s);
  }

  function skillPickerState(skills, text, activeIndex = 0) {
    const query = composerSkillQuery(text);
    if (query === null) return { open: false, query: '', items: [], activeIndex: 0 };
    const items = filterSkills(skills, query);
    const idx = items.length ? Math.max(0, Math.min(items.length - 1, Number(activeIndex) || 0)) : 0;
    return { open: true, query, items, activeIndex: idx };
  }

  function movePickerHighlight(state, delta) {
    if (!state || !state.open || !Array.isArray(state.items) || !state.items.length) return state;
    const len = state.items.length;
    const next = ((Number(state.activeIndex) || 0) + (Number(delta) || 0) + len) % len;
    return { ...state, activeIndex: next };
  }

  /** One active skill at a time: attaching replaces any previous pill. */
  function attachSkillPill(pills, skill) {
    const meta = normalizeSkill(skill);
    if (!meta) return Array.isArray(pills) ? pills.slice() : [];
    return [meta];
  }

  function removeSkillPill(pills, name) {
    const key = String(name == null ? '' : name);
    return (Array.isArray(pills) ? pills : []).filter(p => p && p.name !== key);
  }

  /** Match a leading "/command task" against enabled skills or the active skill. */
  function resolveSlashCommand(text, skills, activeSkill = null) {
    const raw = String(text == null ? '' : text);
    const m = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(raw.trim());
    if (!m) return { text, skill: null, matched: false };
    const token = m[1].toLowerCase();
    const candidates = (Array.isArray(skills) ? skills : []).map(normalizeSkill).filter(s => s && s.enabled !== false);
    const skill = candidates.find(s => (s.command || '').toLowerCase() === token)
      || candidates.find(s => s.name.toLowerCase() === token)
      || ((activeSkill && (String(activeSkill.command || '').toLowerCase() === token || String(activeSkill.name || '').toLowerCase() === token))
        ? normalizeSkill(activeSkill) : null);
    if (!skill) return { text, skill: null, matched: false };
    const rest = m[2] !== undefined ? String(m[2]).trim() : '';
    return { text: rest, skill, matched: true };
  }

  return {
    NAME_RE, normalizeSkill, normalizeSkillsPayload, skillOriginLabel, skillOriginClass,
    skillAccessLabel, skillBadgeClass, skillCommandLabel, composerSkillQuery, filterSkills,
    skillPickerState, movePickerHighlight, attachSkillPill, removeSkillPill, resolveSlashCommand
  };
})();

if (typeof window !== 'undefined') window.SkillUI = SkillUI;

/** Pure local voice UI helpers (also exported for Node tests). */
const VoiceUI = (() => {
  const DEFAULTS = Object.freeze({
    enabled: true,
    ttsUrl: 'http://127.0.0.1:8084',
    ttsModel: 'tts',
    ttsVoice: '',
    ttsSpeed: 1.0,
    sttUrl: 'http://127.0.0.1:8085',
    sttModel: 'whisper',
    sttLanguage: '',
    autoSpeak: false,
    pttHotkey: 'Ctrl+Shift+Space'
  });

  function normalizeSettings(input = {}) {
    const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const str = (value, fallback, max = 512) => {
      if (value === undefined || value === null) return fallback;
      const s = String(value).trim().slice(0, max);
      return s || fallback;
    };
    const rawSpeed = Number(src.ttsSpeed !== undefined ? src.ttsSpeed : src.speed);
    const ttsSpeed = Number.isFinite(rawSpeed)
      ? Math.min(4, Math.max(0.25, Math.round(rawSpeed * 100) / 100))
      : DEFAULTS.ttsSpeed;
    return {
      enabled: src.enabled === undefined ? DEFAULTS.enabled : !!src.enabled,
      ttsUrl: str(src.ttsUrl, DEFAULTS.ttsUrl, 2048),
      ttsModel: str(src.ttsModel, DEFAULTS.ttsModel, 128),
      ttsVoice: str(src.ttsVoice, '', 128),
      ttsSpeed,
      sttUrl: str(src.sttUrl, DEFAULTS.sttUrl, 2048),
      sttModel: str(src.sttModel, DEFAULTS.sttModel, 128),
      sttLanguage: str(src.sttLanguage, '', 32),
      autoSpeak: src.autoSpeak === undefined ? DEFAULTS.autoSpeak : !!src.autoSpeak,
      pttHotkey: str(src.pttHotkey, DEFAULTS.pttHotkey, 64)
    };
  }

  /** Same predictable sentence/paragraph chunking as main/voice/audio.js. */
  function chunkText(text, opts = {}) {
    const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
    if (!raw) return [];
    const maxChars = Math.max(40, Math.min(2000, Math.floor(Number(opts.maxChars) || 320)));
    const paragraphs = raw.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    const chunks = [];
    const splitLong = (sentence) => {
      const out = [];
      let rest = sentence.trim();
      while (rest.length > maxChars) {
        let cut = rest.lastIndexOf(' ', maxChars);
        if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) out.push(rest);
      return out;
    };
    for (const paragraph of paragraphs) {
      const normalized = paragraph.replace(/\s+/g, ' ').trim();
      const sentences = normalized.match(/[^.!?。！？…]+[.!?。！？…]+["')\]]*\s*|[^.!?。！？…]+$/g) || [normalized];
      let current = '';
      for (const rawSentence of sentences) {
        const sentence = rawSentence.trim();
        if (!sentence) continue;
        if (sentence.length > maxChars) {
          if (current) { chunks.push(current); current = ''; }
          for (const piece of splitLong(sentence)) chunks.push(piece);
          continue;
        }
        const candidate = current ? `${current} ${sentence}` : sentence;
        if (candidate.length > maxChars) {
          if (current) chunks.push(current);
          current = sentence;
        } else {
          current = candidate;
        }
      }
      if (current) chunks.push(current);
    }
    return chunks;
  }

  function parseHotkey(spec) {
    const raw = String(spec == null ? '' : spec).trim();
    if (!raw) return null;
    const parts = raw.split('+').map(s => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    let key = parts.pop().toLowerCase();
    if (key === 'esc') key = 'escape';
    if (key === 'del') key = 'delete';
    if (key === ' ' || key === 'spacebar') key = 'space';
    const mods = { ctrl: false, shift: false, alt: false, meta: false };
    for (const part of parts) {
      const p = part.toLowerCase();
      if (p === 'ctrl' || p === 'control') mods.ctrl = true;
      else if (p === 'shift') mods.shift = true;
      else if (p === 'alt' || p === 'option') mods.alt = true;
      else if (p === 'meta' || p === 'cmd' || p === 'command' || p === 'super' || p === 'win') mods.meta = true;
    }
    return { key, ...mods, raw };
  }

  function matchesHotkey(event, spec) {
    const h = typeof spec === 'string' ? parseHotkey(spec) : spec;
    if (!h || !event) return false;
    const key = String(event.key || '').toLowerCase();
    const code = String(event.code || '').toLowerCase();
    const keyMatch = key === h.key
      || (h.key === 'space' && (key === ' ' || code === 'space'))
      || (h.key === 'escape' && key === 'esc');
    return keyMatch
      && !!event.ctrlKey === h.ctrl
      && !!event.shiftKey === h.shift
      && !!event.altKey === h.alt
      && !!event.metaKey === h.meta;
  }

  function base64ToArrayBuffer(b64) {
    const text = String(b64 || '');
    if (typeof atob === 'function') {
      const bin = atob(text);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(text, 'base64');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    throw new Error('Base64 decoding is not available');
  }

  function pcm16ToAudioBuffer(bytes, ctx, sampleRate = 24000) {
    const samples = Math.max(1, Math.floor(bytes.byteLength / 2));
    const buffer = ctx.createBuffer(1, samples, Math.max(8000, Number(sampleRate) || 24000));
    const channel = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < samples; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }
    return buffer;
  }

  return { DEFAULTS, normalizeSettings, chunkText, parseHotkey, matchesHotkey, base64ToArrayBuffer, pcm16ToAudioBuffer };
})();

if (typeof window !== 'undefined') window.VoiceUI = VoiceUI;

/** Pure structured-output helpers (JSON Schema presets, validation, request shape). */
const StructuredOutput = (() => {
  const PRESETS = {
    'json-object': {
      label: 'JSON Object',
      name: 'json_object',
      strict: true,
      schema: { type: 'object', additionalProperties: true }
    },
    'key-value': {
      label: 'Key-Value Extraction',
      name: 'key_value_extraction',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          pairs: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                value: { type: 'string' }
              },
              required: ['key', 'value'],
              additionalProperties: false
            }
          }
        },
        required: ['pairs'],
        additionalProperties: false
      }
    },
    'code-diff': {
      label: 'Code Diff',
      name: 'code_diff',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          diff: { type: 'string' }
        },
        required: ['summary', 'diff'],
        additionalProperties: false
      }
    }
  };

  function listPresets() {
    return Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label, name: p.name, strict: p.strict, schema: p.schema }));
  }

  function preset(id) {
    return PRESETS[id] || null;
  }

  function defaultState() {
    return {
      enabled: false,
      mode: 'json_schema',
      preset: 'custom',
      schemaText: '',
      grammarText: '',
      name: 'black_mirror_output',
      strict: true
    };
  }

  function normalizeState(input) {
    const base = defaultState();
    const src = input && typeof input === 'object' ? input : {};
    return {
      enabled: !!src.enabled,
      mode: src.mode === 'grammar' ? 'grammar' : 'json_schema',
      preset: PRESETS[src.preset] ? src.preset : 'custom',
      schemaText: typeof src.schemaText === 'string' ? src.schemaText : base.schemaText,
      grammarText: typeof src.grammarText === 'string' ? src.grammarText : base.grammarText,
      name: typeof src.name === 'string' && src.name.trim() ? src.name : base.name,
      strict: src.strict !== false
    };
  }

  function stripCodeFence(text) {
    const raw = String(text == null ? '' : text).trim();
    const m = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return m ? m[1].trim() : raw;
  }

  function parseJsonOutput(text) {
    const raw = stripCodeFence(text);
    if (!raw) return { ok: false, value: null, error: 'No JSON output yet' };
    try {
      return { ok: true, value: JSON.parse(raw), error: null };
    } catch (e) {
      return { ok: false, value: null, error: e.message || 'Invalid JSON' };
    }
  }

  function sameJson(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (_) { return false; }
  }

  /** Minimal dependency-free JSON Schema validation for live output feedback. */
  function validateSchema(value, schema, path = '$') {
    const errors = [];
    if (schema === true || schema == null) return errors;
    if (schema === false) { errors.push(`${path}: no value is allowed`); return errors; }
    if (typeof schema !== 'object' || Array.isArray(schema)) return errors;
    const typeOf = v => {
      if (v === null) return 'null';
      if (Array.isArray(v)) return 'array';
      if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
      return typeof v;
    };
    if (schema.type) {
      const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
      const actual = typeOf(value);
      const match = allowed.some(t => t === actual || (t === 'number' && actual === 'integer'));
      if (!match) {
        errors.push(`${path}: expected ${allowed.join(' | ')}, got ${actual}`);
        return errors;
      }
    }
    if (Array.isArray(schema.enum) && !schema.enum.some(v => sameJson(v, value))) {
      errors.push(`${path}: value is not one of the allowed enum values`);
    }
    if (typeof value === 'string') {
      if (schema.minLength != null && value.length < Number(schema.minLength)) errors.push(`${path}: shorter than minLength ${schema.minLength}`);
      if (schema.maxLength != null && value.length > Number(schema.maxLength)) errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    }
    if (typeof value === 'number') {
      if (schema.minimum != null && value < Number(schema.minimum)) errors.push(`${path}: below minimum ${schema.minimum}`);
      if (schema.maximum != null && value > Number(schema.maximum)) errors.push(`${path}: above maximum ${schema.maximum}`);
    }
    if (Array.isArray(value)) {
      if (schema.minItems != null && value.length < Number(schema.minItems)) errors.push(`${path}: fewer than minItems ${schema.minItems}`);
      if (schema.maxItems != null && value.length > Number(schema.maxItems)) errors.push(`${path}: more than maxItems ${schema.maxItems}`);
      if (schema.items && typeof schema.items === 'object') {
        value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${path}[${i}]`)));
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const key of required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(`${path}.${key}: required property is missing`);
      }
      const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
      for (const [key, val] of Object.entries(value)) {
        if (props[key]) {
          errors.push(...validateSchema(val, props[key], `${path}.${key}`));
        } else if (schema.additionalProperties === false) {
          errors.push(`${path}.${key}: additional property is not allowed`);
        } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          errors.push(...validateSchema(val, schema.additionalProperties, `${path}.${key}`));
        }
      }
    }
    return errors;
  }

  function validateJsonOutput(text, schema) {
    const parsed = parseJsonOutput(text);
    if (!parsed.ok) return { ok: false, value: null, error: parsed.error, errors: [parsed.error] };
    let schemaObj = schema;
    if (typeof schema === 'string' && schema.trim()) {
      try { schemaObj = JSON.parse(schema); } catch (e) {
        return { ok: false, value: parsed.value, error: `Invalid schema: ${e.message}`, errors: [`Invalid schema: ${e.message}`] };
      }
    }
    const errors = schemaObj && typeof schemaObj === 'object' ? validateSchema(parsed.value, schemaObj) : [];
    return {
      ok: errors.length === 0,
      value: parsed.value,
      error: errors.length ? errors[0] : null,
      errors
    };
  }

  function buildRequest(rawState) {
    const s = normalizeState(rawState);
    if (!s.enabled) return { opts: null, summary: 'Off', error: null };
    if (s.mode === 'grammar') {
      const grammar = s.grammarText.trim();
      if (!grammar) return { opts: null, summary: 'GBNF Grammar', error: 'Enter a GBNF grammar before sending' };
      return { opts: { grammar }, summary: 'GBNF Grammar', error: null };
    }
    const schemaText = s.schemaText.trim();
    if (!schemaText) return { opts: null, summary: 'JSON Schema', error: 'Enter a JSON Schema before sending' };
    let schema;
    try { schema = JSON.parse(schemaText); } catch (e) {
      return { opts: null, summary: 'JSON Schema', error: `Invalid JSON Schema: ${e.message}` };
    }
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return { opts: null, summary: 'JSON Schema', error: 'JSON Schema must be a JSON object' };
    }
    return {
      opts: { jsonSchema: schema, jsonSchemaName: s.name, strict: s.strict, responseFormat: 'json_schema' },
      summary: 'JSON Schema',
      error: null
    };
  }

  function applyPreset(id) {
    const p = PRESETS[id];
    if (!p) return null;
    return {
      mode: 'json_schema',
      preset: id,
      schemaText: JSON.stringify(p.schema, null, 2),
      name: p.name,
      strict: p.strict
    };
  }

  return {
    PRESETS,
    listPresets,
    preset,
    defaultState,
    normalizeState,
    parseJsonOutput,
    validateSchema,
    validateJsonOutput,
    buildRequest,
    applyPreset
  };
})();

if (typeof window !== 'undefined') window.StructuredOutput = StructuredOutput;

const ChatView = (() => {
  const $ = id => document.getElementById(id);
  const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|log|py|js|mjs|cjs|ts|tsx|jsx|c|h|cc|cpp|hpp|cs|java|go|rs|rb|php|sh|bash|zsh|sql|html|htm|css|scss|xml|yaml|yml|toml|ini|cfg|conf|env|dockerfile|makefile)$/i;
  const state = {
    convs: [], current: null, streaming: false, abort: null,
    servers: [], attachments: [], convMessages: [], lastPromptTokens: 0,
    config: null, searchHits: null,
    mcp: { servers: [], tools: [], openAITools: [], approvals: {} },
    agentMode: false,
    agentTools: [],
    agentAutoApprove: false,
    agentApprovalCards: new Map(),
    agentToolHost: null,
    mcpBridge: { connected: false, connecting: false, toolCount: 0, serverName: null, lastError: null, url: 'http://127.0.0.1:8790/mcp' },
    agentSession: null,
    skills: [],
    skillsLoaded: false,
    skillsMeta: { errors: [], mcpSupported: false },
    skillsErrorNotice: '',
    skillPills: [],
    skillPicker: { open: false, query: '', items: [], activeIndex: 0 },
    activeSkill: null,
    turnSkill: null,
    skillCache: new Map(),
    agentsMd: '',
    agentsMdLoaded: false,
    workspaceStatus: null,
    workspaceError: null,
    voice: {
      settings: { ...VoiceUI.DEFAULTS },
      recording: false, transcribing: false, holdActive: false, pendingStop: false, cancelRequested: false,
      recorder: null, stream: null, chunks: [],
      audioCtx: null, audioSource: null, audioToken: 0, speaking: false, speakingId: null
    },
    structured: StructuredOutput.defaultState(),
    windowStart: null, windowEnd: null,
    targets: [], selectedTargetId: null, targetPicked: false, lmModels: {}, targetSeq: 0,
    learnedContexts: {}, tokenRatio: 1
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
    wireStructuredDrawer();
    wireSide();
    wireDropZone();
    try { state.config = await window.Bridge.getConfig(); } catch (_) { state.config = null; }
    state.agentMode = !!(state.config && state.config.chat && state.config.chat.agentMode);
    const savedRatio = Number(state.config && state.config.chat && state.config.chat.tokenRatio);
    state.tokenRatio = Number.isFinite(savedRatio) && savedRatio >= 0.5 && savedRatio <= 2.5 ? savedRatio : 1;
    state.voice.settings = VoiceUI.normalizeSettings(state.config && state.config.voice);
    wireVoice();
    wireAgentMode();
    ensureAgentsMd().catch(() => {});
    await refreshMcp();
    await refreshMcpBridge();
    await refreshSkills();
    await reloadConvs();
    window.Bridge.on('server-state', onServerState);
    try {
      window.Bridge.on('mcp-event', () => {
        refreshMcpBridge().catch(() => {});
        refreshSkills({ refreshMcp: true }).catch(() => {});
      });
    } catch (_) { /* bridge without events */ }
    onServerState(await window.Bridge.servers.list());
    try {
      window.addEventListener('focus', () => { refreshChatTargets().catch(() => {}); });
    } catch (_) { /* non-fatal */ }
    try {
      const detect = $('btn-detect-lmstudio');
      if (detect) detect.addEventListener('click', () => { detectLmStudio().catch(() => {}); });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refreshChatTargets().catch(() => {});
      });
      setInterval(() => {
        try {
          if (document.visibilityState === 'hidden') return;
          const view = $('view-chat');
          if (view && !view.classList.contains('active')) return;
          if (state.streaming) return;
          refreshChatTargets().catch(() => {});
        } catch (_) { /* non-fatal */ }
      }, 10000);
    } catch (_) { /* non-fatal */ }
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
    if (selectTargetForConversation(conv)) {
      updateChatTargetsUi();
      updateAgentWarning();
      syncConversationModel().catch(() => {});
    }
    updateBudget();
  }

  /** Select the conversation's saved model target when it is available. */
  function selectTargetForConversation(conv) {
    if (!conv || !conv.model || !state.targets.length) return false;
    const model = String(conv.model);
    const engineId = conv.engineId || null;
    const matches = state.targets.filter(t => (t.modelKey === model || t.label === model)
      && (!engineId || !t.engineId || t.engineId === engineId));
    if (!matches.length) return false;
    let target = matches.find(t => t.loaded) || matches[0];
    if (!target.loaded) {
      // Do not keep a stale unloaded model when the same server has one loaded.
      const loadedOnServer = state.targets.find(t => t.loaded && t.serverId === target.serverId);
      if (loadedOnServer) target = loadedOnServer;
    }
    if (state.selectedTargetId === target.id && state.targetPicked) return true;
    state.selectedTargetId = target.id;
    state.targetPicked = true;
    return true;
  }

  async function newConv({ silent } = {}) {
    const target = activeTarget();
    const label = target ? (target.modelKey || target.label) : null;
    state.current = await window.Bridge.chat.create({
      model: label,
      engineId: target ? (target.engineId || null) : null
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
    if (m && m.role === 'tool') return renderToolMessage(m);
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
    if (m.role === 'assistant' && !live) {
      const schema = structuredSchemaForMessage(m);
      if (schema) {
        const badge = structuredValidationElement(parsed.content, schema);
        if (badge) wrap.appendChild(badge);
      }
    }
    const trace = m.toolCalls || m.tool_calls;
    if (m.role === 'assistant' && Array.isArray(trace) && trace.length) {
      wrap.appendChild(renderToolTrace(trace));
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
      if (m.role === 'assistant' && String(m.content || '').trim()) {
        actions.appendChild(BMUtil.el('button', { class: 'link small', text: 'speak', title: 'Speak this reply with local TTS', onclick: () => speakText(m.content || '', m.id) }));
      }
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
      const kind = AgentUI.toolKind(tc.name, tc.description);
      const status = tc.approved === false || tc.decision === 'deny' ? 'denied' : (tc.isError ? 'error' : 'ok');
      const args = tc.args ? JSON.stringify(tc.args, null, 2) : '';
      details.appendChild(BMUtil.el('div', { class: 'tool-call' }, [
        BMUtil.el('div', { class: 'agent-tool-head' }, [
          BMUtil.el('span', { class: 'tool-call-name', text: tc.name || 'tool' }),
          BMUtil.el('span', { class: `tool-kind tool-kind-${kind}`, text: kind === 'read' ? 'read' : (kind === 'exec' ? 'write/exec · exec' : 'write/exec') }),
          BMUtil.el('span', { class: 'dim small', text: ' · ' + status })
        ]),
        args ? BMUtil.el('details', { class: 'tool-call-args' }, [
          BMUtil.el('summary', { text: 'arguments' }),
          BMUtil.el('pre', { text: args })
        ]) : null,
        tc.result ? BMUtil.el('details', { class: 'tool-call-result-block' }, [
          BMUtil.el('summary', { text: 'result' }),
          BMUtil.el('pre', { text: String(tc.result) })
        ]) : null
      ]));
    }
    return details;
  }

  function renderToolMessage(m) {
    const kind = AgentUI.toolKind(m.name || 'tool', m.description || '');
    const card = BMUtil.el('div', { class: 'agent-tool-card complete' }, [
      BMUtil.el('div', { class: 'agent-tool-head' }, [
        BMUtil.el('span', { class: 'agent-tool-name', text: m.name || 'tool result' }),
        BMUtil.el('span', { class: `tool-kind tool-kind-${kind}`, text: kind === 'read' ? 'read' : (kind === 'exec' ? 'write/exec · exec' : 'write/exec') }),
        BMUtil.el('span', { class: 'agent-tool-status', text: 'result' })
      ]),
      BMUtil.el('details', { class: 'agent-tool-args' }, [
        BMUtil.el('summary', { text: 'stdout / result' }),
        BMUtil.el('pre', { text: String(m.content || '') })
      ])
    ]);
    return BMUtil.el('div', { class: 'msg msg-tool', 'data-message-id': m.id || '' }, [card]);
  }

  function currentContextMax() {
    const target = activeTarget();
    if (target) {
      const learned = state.learnedContexts && state.learnedContexts[target.id];
      if (learned && typeof learned === 'object' && learned.basedOn === (target.contextLength || null)) {
        const tokens = Number(learned.tokens) || 0;
        if (tokens > 0) return tokens;
      }
      const limit = chatContextLimit(target, state.config);
      if (limit) return limit;
    }
    if (state.config && state.config.params && state.config.params.contextLength) return Number(state.config.params.contextLength);
    return null;
  }

  function activeTarget() {
    if (!state.targets.length) return null;
    let target = state.targets.find(t => t.id === state.selectedTargetId) || null;
    if (!target) {
      state.selectedTargetId = chooseChatTargetId(state.targets);
      target = state.targets.find(t => t.id === state.selectedTargetId) || null;
    }
    return target;
  }

  function activeServer() {
    const target = activeTarget();
    return target ? target.server : null;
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

  /* ---------- structured output drawer ---------- */
  /** Validate only messages generated with a JSON Schema, not the whole history. */
  function structuredSchemaForMessage(m) {
    const meta = m && m.structured;
    if (!meta || meta.mode !== 'json_schema' || !meta.schema) return null;
    const schema = meta.schema;
    return typeof schema === 'object' && !Array.isArray(schema) ? schema : null;
  }

  function structuredValidationElement(text, schema) {
    if (!schema) return null;
    const res = StructuredOutput.validateJsonOutput(text, schema);
    const el = BMUtil.el('div', { class: 'structured-validation small ' + (res.ok ? 'valid' : 'invalid') });
    el.textContent = res.ok ? '✓ Valid JSON' : '✕ Invalid JSON: ' + (res.error || 'parse error');
    return el;
  }

  function updateStructuredValidationBadge(el, text, schema) {
    if (!el || !schema) return;
    const res = StructuredOutput.validateJsonOutput(text, schema);
    el.className = 'structured-validation small ' + (res.ok ? 'valid' : 'invalid');
    el.textContent = res.ok ? '✓ Valid JSON' : '✕ Invalid JSON: ' + (res.error || 'parse error');
  }

  function persistStructured() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('bm-structured-output', JSON.stringify(state.structured));
      }
    } catch (_) { /* storage is optional */ }
  }

  function syncStructuredUi() {
    const enable = $('structured-enable');
    const modeSel = $('structured-mode');
    const presetSel = $('structured-preset');
    const nameInput = $('structured-name');
    const strictCheck = $('structured-strict');
    const schemaArea = $('structured-schema');
    const grammarArea = $('structured-grammar');
    const schemaSection = $('structured-schema-section');
    const grammarSection = $('structured-grammar-section');
    const badge = $('structured-summary-badge');
    const configStatus = $('structured-config-status');
    const s = state.structured;
    if (enable) enable.checked = !!s.enabled;
    if (modeSel) modeSel.value = s.mode;
    if (presetSel) { presetSel.value = s.preset; presetSel.disabled = s.mode !== 'json_schema'; }
    if (nameInput) { nameInput.value = s.name; nameInput.disabled = s.mode !== 'json_schema'; }
    if (strictCheck) { strictCheck.checked = s.strict; strictCheck.disabled = s.mode !== 'json_schema'; }
    if (schemaArea) schemaArea.value = s.schemaText;
    if (grammarArea) grammarArea.value = s.grammarText;
    if (schemaSection) schemaSection.classList.toggle('hidden', s.mode !== 'json_schema');
    if (grammarSection) grammarSection.classList.toggle('hidden', s.mode !== 'grammar');
    if (badge) {
      badge.textContent = !s.enabled ? 'Off' : (s.mode === 'grammar' ? 'GBNF Grammar' : 'JSON Schema');
      badge.className = 'badge ' + (!s.enabled ? 'badge-off' : 'badge-on');
    }
    if (configStatus) {
      if (!s.enabled) {
        configStatus.textContent = 'Structured output is off. JSON Schema uses OpenAI response_format; GBNF is sent as llama.cpp grammar.';
        configStatus.className = 'small dim';
      } else {
        const req = StructuredOutput.buildRequest({ ...s, enabled: true });
        configStatus.textContent = req.error || `Ready: ${req.summary} will be attached to the next request.`;
        configStatus.className = 'small ' + (req.error ? 'model-err' : 'structured-ready');
      }
    }
  }

  function wireStructuredDrawer() {
    const composer = document.querySelector('.composer');
    if (!composer || $('structured-drawer')) { syncStructuredUi(); return; }
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = JSON.parse(localStorage.getItem('bm-structured-output') || 'null');
        if (saved) state.structured = StructuredOutput.normalizeState(saved);
      }
    } catch (_) { /* ignore invalid persisted state */ }

    const drawer = BMUtil.el('details', { id: 'structured-drawer', class: 'structured-drawer' });
    const badge = BMUtil.el('span', { id: 'structured-summary-badge', class: 'badge badge-off', text: 'Off' });
    drawer.appendChild(BMUtil.el('summary', {}, [
      BMUtil.el('span', { text: 'Structured Output' }),
      badge
    ]));
    const body = BMUtil.el('div', { class: 'structured-body' });
    const enable = BMUtil.el('input', { type: 'checkbox', id: 'structured-enable' });
    body.appendChild(BMUtil.el('label', { class: 'check' }, [enable, BMUtil.el('span', { text: 'Attach structured output to chat requests' })]));

    const modeSel = BMUtil.el('select', { id: 'structured-mode' }, [
      BMUtil.el('option', { value: 'json_schema', text: 'JSON Schema (OpenAI response_format)' }),
      BMUtil.el('option', { value: 'grammar', text: 'GBNF Grammar (llama.cpp grammar)' })
    ]);
    const presetSel = BMUtil.el('select', { id: 'structured-preset' }, [
      BMUtil.el('option', { value: 'custom', text: 'Custom' }),
      ...StructuredOutput.listPresets().map(p => BMUtil.el('option', { value: p.id, text: p.label }))
    ]);
    const nameInput = BMUtil.el('input', { type: 'text', id: 'structured-name', placeholder: 'schema name', spellcheck: 'false' });
    const strictCheck = BMUtil.el('input', { type: 'checkbox', id: 'structured-strict' });

    const controls = BMUtil.el('div', { class: 'structured-controls' }, [
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Mode' }), modeSel]),
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Preset' }), presetSel]),
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'Schema name' }), nameInput]),
      BMUtil.el('label', { class: 'check structured-strict' }, [strictCheck, BMUtil.el('span', { text: 'Strict schema' })])
    ]);
    body.appendChild(controls);

    const schemaArea = BMUtil.el('textarea', { id: 'structured-schema', rows: '6', spellcheck: 'false', placeholder: '{\n  "type": "object",\n  "properties": {}\n}' });
    const grammarArea = BMUtil.el('textarea', { id: 'structured-grammar', rows: '5', spellcheck: 'false', placeholder: 'root ::= "yes" | "no"' });
    const schemaSection = BMUtil.el('div', { id: 'structured-schema-section', class: 'structured-section' }, [
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'JSON Schema' }), schemaArea])
    ]);
    const grammarSection = BMUtil.el('div', { id: 'structured-grammar-section', class: 'structured-section hidden' }, [
      BMUtil.el('label', {}, [BMUtil.el('span', { text: 'GBNF grammar' }), grammarArea])
    ]);
    body.appendChild(schemaSection);
    body.appendChild(grammarSection);
    const configStatus = BMUtil.el('div', { id: 'structured-config-status', class: 'small dim' });
    const resetBtn = BMUtil.el('button', {
      class: 'btn btn-ghost btn-sm', type: 'button', text: 'Reset structured output',
      onclick: () => {
        state.structured = StructuredOutput.defaultState();
        persistStructured();
        syncStructuredUi();
      }
    });
    body.appendChild(BMUtil.el('div', { class: 'structured-footer' }, [configStatus, resetBtn]));
    drawer.appendChild(body);

    enable.addEventListener('change', () => {
      state.structured.enabled = !!enable.checked;
      persistStructured();
      syncStructuredUi();
    });
    modeSel.addEventListener('change', () => {
      state.structured.mode = modeSel.value === 'grammar' ? 'grammar' : 'json_schema';
      persistStructured();
      syncStructuredUi();
    });
    presetSel.addEventListener('change', () => {
      const id = presetSel.value;
      state.structured.preset = id;
      if (id !== 'custom') {
        const applied = StructuredOutput.applyPreset(id);
        if (applied) Object.assign(state.structured, applied);
      }
      persistStructured();
      syncStructuredUi();
    });
    schemaArea.addEventListener('input', () => {
      state.structured.schemaText = schemaArea.value;
      if (state.structured.preset !== 'custom') state.structured.preset = 'custom';
      persistStructured();
      syncStructuredUi();
    });
    grammarArea.addEventListener('input', () => {
      state.structured.grammarText = grammarArea.value;
      persistStructured();
      syncStructuredUi();
    });
    nameInput.addEventListener('input', () => {
      state.structured.name = nameInput.value;
      persistStructured();
      syncStructuredUi();
    });
    strictCheck.addEventListener('change', () => {
      state.structured.strict = !!strictCheck.checked;
      persistStructured();
      syncStructuredUi();
    });

    const anchor = composer.querySelector('.context-budget');
    composer.insertBefore(drawer, anchor || null);
    syncStructuredUi();
  }

  /* ---------- agent skills (picker + active skill pills) ---------- */
  function skillsBridge() {
    return window.Bridge && window.Bridge.skills ? window.Bridge.skills : null;
  }

  async function refreshSkills(opts = {}) {
    const sb = skillsBridge();
    if (!sb || typeof sb.list !== 'function') {
      state.skills = [];
      state.skillsMeta = { errors: [], mcpSupported: false };
      state.skillsLoaded = true;
      renderSkillPills();
      updateSkillPicker();
      return { skills: [], errors: [], mcpSupported: false };
    }
    try {
      const payload = SkillUI.normalizeSkillsPayload(await sb.list(opts));
      state.skills = payload.skills;
      state.skillsMeta = { errors: payload.errors, mcpSupported: payload.mcpSupported };
      const notice = payload.errors.length ? payload.errors.join('; ') : '';
      if (notice && notice !== state.skillsErrorNotice) {
        state.skillsErrorNotice = notice;
        toast('Some skills could not be loaded: ' + notice, 'warn', 7000);
      } else if (!notice) {
        state.skillsErrorNotice = '';
      }
    } catch (e) {
      state.skills = [];
      state.skillsMeta = { errors: [e && e.message ? e.message : String(e)], mcpSupported: false };
    }
    state.skillsLoaded = true;
    if (state.activeSkill) {
      const fresh = state.skills.find(s => s.name === state.activeSkill.name);
      if (fresh) state.activeSkill = fresh;
    }
    state.skillPills = state.skillPills.map(p => state.skills.find(s => s.name === p.name) || p);
    renderSkillPills();
    updateSkillPicker();
    return { skills: state.skills, ...state.skillsMeta };
  }

  function updateSkillPicker() {
    const input = $('composer-input');
    const menu = $('skill-picker');
    if (!input || !menu) return;
    const prev = state.skillPicker || { activeIndex: 0 };
    const next = SkillUI.skillPickerState(state.skills, input.value, prev.activeIndex);
    state.skillPicker = next;
    renderSkillPicker();
  }

  function renderSkillPicker() {
    const menu = $('skill-picker');
    if (!menu) return;
    const picker = state.skillPicker || { open: false, items: [], activeIndex: 0 };
    const input = $('composer-input');
    if (!picker.open || !picker.items.length) {
      menu.classList.add('hidden');
      menu.innerHTML = '';
      menu.setAttribute('aria-hidden', 'true');
      if (input) input.setAttribute('aria-expanded', 'false');
      return;
    }
    menu.classList.remove('hidden');
    menu.setAttribute('aria-hidden', 'false');
    if (input) input.setAttribute('aria-expanded', 'true');
    menu.innerHTML = '';
    picker.items.forEach((skill, idx) => {
      const active = idx === picker.activeIndex;
      menu.appendChild(BMUtil.el('div', {
        class: 'skill-picker-item' + (active ? ' active' : ''),
        role: 'option',
        'aria-selected': active ? 'true' : 'false',
        'data-skill': skill.name,
        'data-index': String(idx),
        onmousedown: e => { e.preventDefault(); selectSkill(skill); }
      }, [
        BMUtil.el('span', { class: 'skill-picker-cmd mono', text: SkillUI.skillCommandLabel(skill) }),
        BMUtil.el('span', { class: 'skill-picker-desc', text: skill.description || 'No description' }),
        BMUtil.el('span', { class: SkillUI.skillOriginClass(skill), text: SkillUI.skillOriginLabel(skill) }),
        BMUtil.el('span', { class: SkillUI.skillBadgeClass(skill), text: SkillUI.skillAccessLabel(skill) })
      ]));
    });
    const activeRow = menu.querySelector('.skill-picker-item.active');
    if (activeRow && typeof activeRow.scrollIntoView === 'function') {
      try { activeRow.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
    }
  }

  function closeSkillPicker() {
    state.skillPicker = { open: false, query: '', items: [], activeIndex: 0 };
    renderSkillPicker();
  }

  function renderSkillPills() {
    const box = $('skill-pills');
    if (!box) return;
    box.innerHTML = '';
    const pills = Array.isArray(state.skillPills) ? state.skillPills : [];
    state.activeSkill = pills[0] || null;
    if (!pills.length) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    for (const skill of pills) {
      box.appendChild(BMUtil.el('span', { class: 'skill-pill', 'data-skill': skill.name }, [
        BMUtil.el('span', { class: 'skill-pill-cmd mono', text: SkillUI.skillCommandLabel(skill) }),
        BMUtil.el('span', { class: 'skill-pill-name', text: skill.name, title: skill.description || '' }),
        BMUtil.el('span', { class: SkillUI.skillOriginClass(skill), text: SkillUI.skillOriginLabel(skill) }),
        BMUtil.el('span', { class: SkillUI.skillBadgeClass(skill), text: SkillUI.skillAccessLabel(skill) }),
        BMUtil.el('button', {
          class: 'skill-pill-remove',
          type: 'button',
          'aria-label': `Remove skill ${skill.name}`,
          title: 'Remove skill',
          text: '×',
          onclick: () => removePill(skill.name)
        })
      ]));
    }
  }

  function selectSkill(skill) {
    const meta = SkillUI.normalizeSkill(skill);
    if (!meta) return;
    state.skillPills = SkillUI.attachSkillPill(state.skillPills, meta);
    state.activeSkill = state.skillPills[0] || meta;
    const input = $('composer-input');
    if (input) {
      const q = SkillUI.composerSkillQuery(input.value);
      if (q !== null) {
        input.value = '';
        input.style.height = 'auto';
      }
      input.focus();
    }
    closeSkillPicker();
    renderSkillPills();
    updateBudget();
  }

  function removePill(name) {
    state.skillPills = SkillUI.removeSkillPill(state.skillPills, name);
    state.activeSkill = state.skillPills[0] || null;
    renderSkillPills();
    updateBudget();
  }

  /* ---------- composer ---------- */
  function wireComposer() {
    const input = $('composer-input');
    input.addEventListener('keydown', e => {
      const picker = state.skillPicker || { open: false, items: [], activeIndex: 0 };
      if (picker.open && Array.isArray(picker.items) && picker.items.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          state.skillPicker = SkillUI.movePickerHighlight(picker, 1);
          renderSkillPicker();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          state.skillPicker = SkillUI.movePickerHighlight(picker, -1);
          renderSkillPicker();
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const idx = Math.max(0, Math.min(picker.items.length - 1, Number(picker.activeIndex) || 0));
          selectSkill(picker.items[idx]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeSkillPicker();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(180, input.scrollHeight) + 'px';
      updateSkillPicker();
      updateBudget();
    });
    input.addEventListener('blur', () => {
      setTimeout(() => {
        if (state.skillPicker && state.skillPicker.open) closeSkillPicker();
      }, 150);
    });
    if (input && $('skill-picker')) {
      input.setAttribute('aria-controls', 'skill-picker');
      input.setAttribute('aria-expanded', 'false');
    }
    renderSkillPills();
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

  /* ---------- local voice (TTS playback + push-to-talk STT) ---------- */
  function applyVoiceSettings(settings) {
    state.voice.settings = VoiceUI.normalizeSettings(settings || {});
    updateVoiceUi();
  }

  function updateVoiceUi() {
    const v = state.voice;
    const autoBtn = $('btn-auto-speak');
    if (autoBtn) {
      const on = !!v.settings.autoSpeak;
      autoBtn.classList.toggle('active', on);
      autoBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      autoBtn.textContent = on ? '🔊 Auto-Speak' : '🔇 Auto-Speak';
      autoBtn.title = on ? 'Auto-speak assistant replies is on' : 'Auto-speak assistant replies is off';
      autoBtn.disabled = v.settings.enabled === false;
    }
    const mic = $('btn-mic');
    if (mic) {
      mic.classList.toggle('recording', !!v.recording);
      mic.classList.toggle('transcribing', !!v.transcribing && !v.recording);
      mic.textContent = v.recording ? '●' : (v.transcribing ? '…' : '🎤');
      mic.title = v.recording
        ? 'Recording — click to stop (Esc cancels)'
        : (v.transcribing ? 'Transcribing local audio…' : `Push-to-talk local speech-to-text (${v.settings.pttHotkey || 'no hotkey'})`);
      mic.setAttribute('aria-label', mic.title);
    }
    const stopBtn = $('btn-stop-audio');
    if (stopBtn) stopBtn.classList.toggle('hidden', !v.speaking);
  }

  function wireVoice() {
    applyVoiceSettings(state.voice.settings);
    const autoBtn = $('btn-auto-speak');
    if (autoBtn) {
      autoBtn.addEventListener('click', async () => {
        state.voice.settings = { ...state.voice.settings, autoSpeak: !state.voice.settings.autoSpeak };
        updateVoiceUi();
        try {
          if (window.Bridge && typeof window.Bridge.setConfig === 'function') {
            await window.Bridge.setConfig('voice.autoSpeak', state.voice.settings.autoSpeak);
          }
          try { window.dispatchEvent(new CustomEvent('bm:voice-settings', { detail: state.voice.settings })); } catch (_) { /* optional sync */ }
        } catch (e) { toast('Could not save Auto-Speak setting: ' + e.message, 'warn'); }
        toast(state.voice.settings.autoSpeak ? 'Auto-Speak on' : 'Auto-Speak off', 'ok');
      });
    }
    const mic = $('btn-mic');
    if (mic) {
      mic.addEventListener('click', () => {
        if (state.voice.recording) stopRecording();
        else startRecording({ hold: false });
      });
    }
    const stopBtn = $('btn-stop-audio');
    if (stopBtn) stopBtn.addEventListener('click', stopAudio);
    window.addEventListener('bm:voice-settings', e => {
      if (e && e.detail) applyVoiceSettings(e.detail);
    });
    window.addEventListener('keydown', onVoiceKeyDown);
    window.addEventListener('keyup', onVoiceKeyUp);
    window.addEventListener('blur', () => {
      if (state.voice.holdActive && state.voice.recording) cancelRecording();
    });
    window.addEventListener('beforeunload', () => {
      cancelRecording();
      stopAudio();
    });
    updateVoiceUi();
  }

  function onVoiceKeyDown(e) {
    const v = state.voice;
    const view = $('view-chat');
    if (!view || !view.classList.contains('active')) return;
    if (e.key === 'Escape' && v.recording) {
      e.preventDefault();
      cancelRecording();
      return;
    }
    if (e.repeat || v.recording || !v.settings.pttHotkey) return;
    if (!VoiceUI.matchesHotkey(e, v.settings.pttHotkey)) return;
    const target = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
    const editable = target === 'input' || target === 'textarea' || target === 'select' || !!(e.target && e.target.isContentEditable);
    const parsed = VoiceUI.parseHotkey(v.settings.pttHotkey);
    const hasMod = !!(parsed && (parsed.ctrl || parsed.alt || parsed.meta || parsed.shift));
    if (editable && !hasMod) return;
    e.preventDefault();
    v.holdActive = true;
    startRecording({ hold: true });
  }

  function onVoiceKeyUp(e) {
    const v = state.voice;
    if (!v.holdActive) return;
    const parsed = VoiceUI.parseHotkey(v.settings.pttHotkey);
    if (!parsed) return;
    const key = String(e.key || '').toLowerCase();
    const keyMatch = key === parsed.key
      || (parsed.key === 'space' && (key === ' ' || String(e.code || '').toLowerCase() === 'space'))
      || (parsed.key === 'escape' && key === 'esc');
    const modReleased = (parsed.ctrl && !e.ctrlKey) || (parsed.shift && !e.shiftKey)
      || (parsed.alt && !e.altKey) || (parsed.meta && !e.metaKey);
    // Releasing the hotkey key or any held modifier ends push-to-talk.
    if (!keyMatch && !modReleased) return;
    e.preventDefault();
    v.holdActive = false;
    stopRecording();
  }

  function stopAudio() {
    const v = state.voice;
    v.audioToken++;
    if (v.audioSource) {
      try { v.audioSource.onended = null; v.audioSource.stop(); } catch (_) { /* already stopped */ }
      try { v.audioSource.disconnect(); } catch (_) { /* ignore */ }
      v.audioSource = null;
    }
    v.speaking = false;
    v.speakingId = null;
    updateVoiceUi();
  }

  async function playAudioResponse(res, token) {
    const v = state.voice;
    if (!res || !res.audioBase64) throw new Error('TTS endpoint returned no audio');
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) throw new Error('Web Audio API is not available');
    if (!v.audioCtx) v.audioCtx = new AudioCtor();
    const ctx = v.audioCtx;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      try { await ctx.resume(); } catch (_) { /* autoplay policy may still block */ }
    }
    if (token !== v.audioToken) return;
    const raw = VoiceUI.base64ToArrayBuffer(res.audioBase64);
    let decoded = null;
    try {
      decoded = await ctx.decodeAudioData(raw.slice(0));
    } catch (e) {
      if (token !== v.audioToken) return;
      if (/pcm/i.test(res.mime || '') || /pcm/i.test(res.format || '')) {
        decoded = VoiceUI.pcm16ToAudioBuffer(new Uint8Array(raw), ctx, res.sampleRate || 24000);
      } else {
        throw new Error(`Could not decode TTS audio: ${e.message}`);
      }
    }
    if (token !== v.audioToken) return;
    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.connect(ctx.destination);
    v.audioSource = source;
    await new Promise((resolve, reject) => {
      source.onended = () => resolve();
      try { source.start(0); } catch (e) { reject(e); }
    });
    if (v.audioSource === source) v.audioSource = null;
  }

  async function speakText(text, messageId) {
    const content = String(text == null ? '' : text).trim();
    if (!content) return;
    const v = state.voice;
    if (v.settings.enabled === false) {
      toast('Voice mode is disabled — enable it in Settings → Voice.', 'warn');
      return;
    }
    const voiceBridge = window.Bridge && window.Bridge.voice;
    if (!voiceBridge || typeof voiceBridge.speak !== 'function') {
      toast('Local TTS is unavailable in this bridge.', 'warn');
      return;
    }
    stopAudio();
    const token = ++v.audioToken;
    v.speaking = true;
    v.speakingId = messageId || null;
    updateVoiceUi();
    try {
      const chunks = VoiceUI.chunkText(content, { maxChars: 320 });
      const s = v.settings;
      for (const chunk of chunks) {
        if (token !== v.audioToken) return;
        const res = await voiceBridge.speak(chunk, {
          ttsUrl: s.ttsUrl,
          model: s.ttsModel,
          voice: s.ttsVoice,
          speed: s.ttsSpeed,
          responseFormat: 'wav'
        });
        if (token !== v.audioToken) return;
        await playAudioResponse(res, token);
      }
    } catch (e) {
      if (token === v.audioToken) toast(`Voice playback failed: ${e.message}`, 'err', 5000);
    } finally {
      if (token === v.audioToken) {
        v.speaking = false;
        v.speakingId = null;
        v.audioSource = null;
        updateVoiceUi();
      }
    }
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
    for (const type of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) {
      try { if (MediaRecorder.isTypeSupported(type)) return type; } catch (_) { /* try next */ }
    }
    return '';
  }

  function releaseRecorderMedia() {
    const v = state.voice;
    try { if (v.stream && typeof v.stream.getTracks === 'function') v.stream.getTracks().forEach(t => t.stop()); } catch (_) { /* ignore */ }
    v.recorder = null;
    v.stream = null;
  }

  async function startRecording({ hold = false } = {}) {
    const v = state.voice;
    if (v.recording) return;
    if (v.settings.enabled === false) {
      toast('Voice mode is disabled — enable it in Settings → Voice.', 'warn');
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      toast('Microphone recording is unavailable in this environment.', 'warn');
      return;
    }
    v.recording = true;
    v.holdActive = !!hold;
    v.pendingStop = false;
    v.cancelRequested = false;
    v.chunks = [];
    v.recorder = null;
    v.stream = null;
    updateVoiceUi();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      v.recording = false; v.holdActive = false; updateVoiceUi();
      toast(`Microphone access failed: ${e.message}`, 'err', 5000);
      return;
    }
    if (!v.recording || v.pendingStop || v.cancelRequested || (hold && !v.holdActive)) {
      try { stream.getTracks().forEach(t => t.stop()); } catch (_) { /* ignore */ }
      if (v.recording) {
        v.recording = false; v.holdActive = false; v.pendingStop = false; v.cancelRequested = false; updateVoiceUi();
      }
      return;
    }
    try {
      const mimeType = pickRecorderMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      v.recorder = recorder;
      v.stream = stream;
      recorder.ondataavailable = (e) => { if (e.data && e.data.size) v.chunks.push(e.data); };
      recorder.onerror = (e) => {
        toast('Audio recording error: ' + ((e && e.error && e.error.message) || 'unknown'), 'err');
      };
      recorder.onstop = () => { finalizeRecording().catch(e => toast(e.message, 'err')); };
      recorder.start();
      updateVoiceUi();
    } catch (e) {
      try { stream.getTracks().forEach(t => t.stop()); } catch (_) { /* ignore */ }
      v.recording = false; v.holdActive = false; v.recorder = null; v.stream = null; updateVoiceUi();
      toast(`Could not start microphone recording: ${e.message}`, 'err', 5000);
    }
  }

  function stopRecording({ cancel = false } = {}) {
    const v = state.voice;
    if (!v.recording) return;
    if (cancel) {
      v.cancelRequested = true;
      v.holdActive = false;
    }
    if (!v.recorder) {
      v.pendingStop = true;
      return;
    }
    if (v.recorder.state === 'inactive') {
      v.recording = false;
      v.holdActive = false;
      v.pendingStop = false;
      v.cancelRequested = false;
      releaseRecorderMedia();
      updateVoiceUi();
      return;
    }
    try {
      if (v.recorder.state !== 'inactive') v.recorder.stop();
    } catch (e) {
      v.recording = false; v.holdActive = false; v.pendingStop = false; v.cancelRequested = false;
      releaseRecorderMedia();
      updateVoiceUi();
      toast(`Could not stop recording: ${e.message}`, 'err');
    }
  }

  function cancelRecording() {
    const v = state.voice;
    if (!v.recording) return;
    v.cancelRequested = true;
    v.holdActive = false;
    stopRecording({ cancel: true });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('Could not read audio recording'));
      reader.readAsDataURL(blob);
    });
  }

  async function finalizeRecording() {
    const v = state.voice;
    const recorder = v.recorder;
    const chunks = v.chunks.slice();
    const mime = (recorder && recorder.mimeType) || (chunks[0] && chunks[0].type) || 'audio/webm';
    const cancelled = !!v.cancelRequested;
    v.chunks = [];
    v.recording = false;
    v.holdActive = false;
    v.pendingStop = false;
    v.cancelRequested = false;
    releaseRecorderMedia();
    if (cancelled || !chunks.length) { updateVoiceUi(); return; }
    v.transcribing = true;
    updateVoiceUi();
    try {
      const blob = new Blob(chunks, { type: mime });
      const dataUrl = await blobToBase64(blob);
      const comma = dataUrl.indexOf(',');
      const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      const filename = mime.includes('wav') ? 'speech.wav' : mime.includes('ogg') ? 'speech.ogg' : mime.includes('mp4') ? 'speech.mp4' : 'speech.webm';
      const res = await window.Bridge.voice.transcribe(base64, { mime: blob.type || mime, filename });
      const text = res && typeof res.text === 'string' ? res.text.trim() : '';
      if (!text) { toast('No speech detected in the recording', 'warn'); return; }
      const input = $('composer-input');
      if (input) {
        const current = input.value || '';
        input.value = current && !/\s$/.test(current) ? `${current} ${text}` : `${current}${text}`;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
      toast('Transcript inserted into composer', 'ok');
    } catch (e) {
      toast(`Transcription failed: ${e.message}`, 'err', 5000);
    } finally {
      v.transcribing = false;
      updateVoiceUi();
    }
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
      tools: state.agentMode ? state.mcp.openAITools : [],
      contextLength: limit,
      maxOutputTokens: maxOut,
      calibrationRatio: state.tokenRatio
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
      `token estimate ×${Number(state.tokenRatio || 1).toFixed(2)} (calibrated from engine usage when available)`,
      'Estimates start at ~4 characters per token; image attachments use a fixed estimate.'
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
    updateAgentUi();
  }

  function bridgeMcp() {
    return window.Bridge && window.Bridge.mcp ? window.Bridge.mcp : null;
  }

  async function loadWorkspaceTools() {
    const ws = window.Bridge && window.Bridge.workspace ? window.Bridge.workspace : null;
    if (!ws || typeof ws.tools !== 'function') return { tools: [], root: null, status: null, error: null };
    try {
      const status = typeof ws.status === 'function' ? await ws.status() : null;
      const tools = await ws.tools();
      state.workspaceStatus = status || null;
      state.workspaceError = null;
      return {
        tools: Array.isArray(tools) ? tools : [],
        root: status && status.root ? status.root : null,
        status: status || null,
        error: null
      };
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      state.workspaceError = message;
      return { tools: [], root: null, status: null, error: message };
    }
  }

  async function loadAgentTools(opts = {}) {
    const mcp = bridgeMcp();
    const includeMcp = opts.includeMcp !== false;
    const local = await loadWorkspaceTools();
    let rawMcp = [];
    let openAIMcp = [];
    let policy = null;
    let listedBlocked = [];
    let workspaceRoot = local.root || null;
    let mcpError = null;
    let listed = null;
    let listedObj = null;
    if (mcp && includeMcp) {
      try {
        if (typeof mcp.listTools === 'function') listed = await mcp.listTools();
        else if (typeof mcp.tools === 'function') openAIMcp = await mcp.tools();
      } catch (e) {
        mcpError = e && e.message ? e.message : String(e);
      }
    }
    if (listed && Array.isArray(listed)) {
      rawMcp = listed;
      openAIMcp = AgentUI.toOpenAITools(listed);
    } else if (listed && typeof listed === 'object') {
      listedObj = listed;
      rawMcp = Array.isArray(listed.tools) ? listed.tools : [];
      openAIMcp = Array.isArray(listed.openAITools) ? listed.openAITools : AgentUI.toOpenAITools(rawMcp);
      policy = listed.policy || null;
      listedBlocked = Array.isArray(listed.blockedTools) ? listed.blockedTools : [];
      workspaceRoot = listed.workspaceRoot || workspaceRoot;
      if (listed.mcpError && !mcpError) mcpError = listed.mcpError;
    }
    if (!Array.isArray(openAIMcp)) openAIMcp = [];
    if (!Array.isArray(rawMcp)) rawMcp = [];
    const cause = mcpError ? `MCP tool discovery failed: ${mcpError}`
      : (local.error ? `Local workspace tools failed: ${local.error}` : null);
    const preMerged = !!(listedObj && Array.isArray(listedObj.openAITools));
    let merged;
    if (preMerged) {
      const localNamesSet = new Set(ChatAgentTools.toOpenAITools(local.tools).map(t => t.function.name));
      const mcpOnly = openAIMcp.filter(t => !localNamesSet.has(ChatAgentTools.toolNameOf(t)));
      merged = ChatAgentTools.mergeSessionTools({
        localTools: local.tools,
        mcpTools: mcpOnly,
        policy: null,
        workspaceRoot,
        requireWritable: false,
        cause,
        toolKinds: listedObj && listedObj.toolKinds ? listedObj.toolKinds : null
      });
      if (listedBlocked.length) merged.blockedTools = listedBlocked;
      if (listedObj) merged.writesBlocked = !!listedObj.writesBlocked;
      if (policy) merged.policy = ChatAgentTools.normalizePolicy(policy);
    } else {
      const mcpToolsForMerge = openAIMcp.length ? openAIMcp : rawMcp;
      merged = ChatAgentTools.mergeSessionTools({
        localTools: local.tools,
        mcpTools: mcpToolsForMerge,
        policy,
        workspaceRoot,
        requireWritable: false,
        cause
      });
      if (listedBlocked.length) merged.blockedTools = listedBlocked;
    }
    return {
      raw: rawMcp,
      openAI: merged.tools,
      blockedTools: merged.blockedTools,
      policy: merged.policy,
      writesBlocked: merged.writesBlocked,
      localNames: merged.localNames,
      mcpNames: merged.mcpNames,
      workspaceRoot: merged.workspaceRoot,
      toolKinds: merged.toolKinds,
      kinds: merged.kinds,
      writableCount: merged.writableCount,
      localError: local.error,
      mcpError
    };
  }

  function updateAgentUi() {
    const toggle = $('btn-agent-toggle');
    if (toggle) {
      toggle.classList.toggle('active', state.agentMode);
      toggle.setAttribute('aria-pressed', state.agentMode ? 'true' : 'false');
      const label = toggle.querySelector('.agent-toggle-label');
      if (label) label.textContent = state.agentMode ? 'Agent Mode on' : 'Agent Mode';
    }
    const status = $('mcp-bridge-status');
    if (status) {
      const connected = !!state.mcpBridge.connected;
      status.classList.toggle('connected', connected);
      status.classList.toggle('disconnected', !connected);
      const dot = status.querySelector('.mcp-status-dot');
      if (dot) dot.className = 'mcp-status-dot ' + (connected ? 'on' : 'off');
      const label = status.querySelector('.mcp-status-label');
      if (label) {
        label.textContent = connected
          ? `tim-mcp-bridge: Connected · ${state.mcpBridge.toolCount || 0} tools`
          : 'tim-mcp-bridge: Disconnected';
      }
      status.title = state.mcpBridge.lastError || state.mcpBridge.url || '';
    }
    updateAgentWarning();
  }

  function updateAgentWarning() {
    const el = $('agent-mode-warning');
    if (!el) return;
    const target = activeTarget();
    let serverForWarning = target ? target.server : activeServer();
    if (target && serverForWarning) {
      const limit = chatContextLimit(target, state.config);
      if (limit) {
        serverForWarning = {
          ...serverForWarning,
          params: { ...(serverForWarning.params || {}), contextLength: limit }
        };
      }
    }
    const warning = state.agentMode ? AgentUI.agentServerWarning(serverForWarning, state.config) : null;
    if (warning) {
      el.textContent = warning;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  async function refreshMcpBridge({ connect = false } = {}) {
    const mcp = bridgeMcp();
    if (!mcp || typeof mcp.status !== 'function') {
      state.mcpBridge = { ...state.mcpBridge, connected: false, connecting: false, lastError: 'MCP bridge controls are unavailable in this bridge' };
      updateAgentUi();
      return state.mcpBridge;
    }
    try {
      if (connect && typeof mcp.connect === 'function') {
        state.mcpBridge.connecting = true;
        updateAgentUi();
        await mcp.connect();
      }
      const st = await mcp.status();
      state.mcpBridge = { ...state.mcpBridge, ...(st || {}), connecting: false };
      const loaded = await loadAgentTools({ includeMcp: !!state.mcpBridge.connected });
      state.agentSession = loaded;
      state.agentTools = loaded.openAI;
      state.mcp.openAITools = loaded.openAI;
      state.mcpBridge.toolCount = loaded.openAI.length;
      if (loaded.mcpError) state.mcpBridge.lastError = loaded.mcpError;
      else if (loaded.writesBlocked) {
        state.mcpBridge.writesBlocked = true;
        state.mcpBridge.blockedTools = loaded.blockedTools;
      }
    } catch (e) {
      state.mcpBridge = { ...state.mcpBridge, connected: false, connecting: false, lastError: e.message };
      state.agentSession = null;
      state.agentTools = [];
      state.mcp.openAITools = [];
    }
    updateAgentUi();
    updateBudget();
    return state.mcpBridge;
  }

  async function connectMcpBridge() {
    const mcp = bridgeMcp();
    if (!mcp || typeof mcp.connect !== 'function') {
      toast('MCP bridge controls are unavailable in this bridge', 'warn');
      return false;
    }
    try {
      await mcp.connect();
      const st = await refreshMcpBridge();
      if (st.connected) {
        toast(`tim-mcp-bridge connected · ${st.toolCount || 0} tools`, 'ok');
        refreshSkills({ refreshMcp: true }).catch(() => {});
      }
      else toast(st.lastError || 'tim-mcp-bridge is not reachable', 'err', 6000);
      return !!st.connected;
    } catch (e) {
      state.mcpBridge = { ...state.mcpBridge, connected: false, connecting: false, lastError: e.message };
      updateAgentUi();
      toast(e.message, 'err', 6000);
      return false;
    }
  }

  function persistAgentMode() {
    try {
      if (window.Bridge && typeof window.Bridge.setConfig === 'function') {
        Promise.resolve(window.Bridge.setConfig('chat.agentMode', state.agentMode)).catch(() => {});
      }
    } catch (_) { /* non-fatal */ }
  }

  function wireAgentMode() {
    const toggle = $('btn-agent-toggle');
    if (toggle) {
      toggle.addEventListener('click', async () => {
        if (!state.agentMode) {
          if (!state.mcpBridge.connected) {
            const mcp = bridgeMcp();
            if (mcp && typeof mcp.connect === 'function') {
              try {
                await mcp.connect();
                await refreshMcpBridge();
              } catch (e) {
                state.mcpBridge = { ...state.mcpBridge, connected: false, connecting: false, lastError: e && e.message ? e.message : String(e) };
              }
            }
          }
          loadSkills().catch(() => {});
          ensureAgentsMd().catch(() => {});
          const loaded = await loadAgentTools({ includeMcp: !!state.mcpBridge.connected });
          state.agentSession = loaded;
          state.agentTools = loaded.openAI;
          state.mcp.openAITools = loaded.openAI;
          try {
            ChatAgentTools.requireWritableTools(loaded.openAI, {
              sessionKind: 'coding',
              blockedTools: loaded.blockedTools,
              workspaceRoot: loaded.workspaceRoot,
              toolKinds: loaded.toolKinds,
              cause: loaded.mcpError ? `MCP tool discovery failed: ${loaded.mcpError}` : (loaded.localError ? `Local workspace tools failed: ${loaded.localError}` : null)
            });
          } catch (e) {
            showStructuredAgentError(e);
            updateAgentUi();
            return;
          }
          state.agentMode = true;
        } else {
          state.agentMode = false;
        }
        persistAgentMode();
        updateAgentUi();
      });
    }
    const status = $('mcp-bridge-status');
    if (status) {
      status.addEventListener('click', async () => {
        if (!state.mcpBridge.connected) await connectMcpBridge();
        else await refreshMcpBridge();
      });
    }
    updateAgentUi();
  }

  function rebuildTargets() {
    const pickedId = state.targetPicked ? state.selectedTargetId : null;
    state.targets = buildChatTargets(state.servers, state.lmModels);
    const keepPicked = pickedId && state.targets.some(t => t.id === pickedId);
    if (keepPicked) {
      state.selectedTargetId = pickedId;
    } else {
      // Follow the newest running server/model unless the user picked a target that still exists.
      state.selectedTargetId = chooseChatTargetId(state.targets, null);
      state.targetPicked = false;
    }
    updateChatTargetsUi();
  }

  async function refreshChatTargets({ timeoutMs = 0 } = {}) {
    const seq = ++state.targetSeq;
    const running = (state.servers || []).filter(s => s && (s.status === 'running' || s.status === 'starting'));
    const liveIds = new Set(running.map(s => s.id));
    for (const id of Object.keys(state.lmModels)) {
      if (!liveIds.has(id)) delete state.lmModels[id];
    }
    for (const s of running) {
      const family = String(s.family || s.engineId || '').toLowerCase();
      if (family !== 'lmstudio') continue;
      try {
        if (window.Bridge.servers && typeof window.Bridge.servers.engineModels === 'function') {
          const override = { port: Number(s.port) };
          if (s.params && s.params.apiKey) override.apiKey = s.params.apiKey;
          const pending = Promise.resolve(window.Bridge.servers.engineModels(s.engineId || 'lmstudio', override));
          let list;
          if (timeoutMs > 0) {
            list = await new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
              pending.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
            });
          } else {
            list = await pending;
          }
          if (seq !== state.targetSeq) return;
          state.lmModels[s.id] = Array.isArray(list) ? list : [];
        }
      } catch (_) {
        if (seq !== state.targetSeq) return;
        state.lmModels[s.id] = state.lmModels[s.id] || [];
      }
    }
    if (seq !== state.targetSeq) return;
    rebuildTargets();
    if (state.current && !state.targetPicked && selectTargetForConversation(state.current)) {
      updateChatTargetsUi();
    }
    updateBudget();
    updateAgentWarning();
    syncConversationModel().catch(() => {});
  }

  function onServerState(servers) {
    state.servers = servers || [];
    rebuildTargets();
    updateBudget();
    updateAgentWarning();
    refreshChatTargets().catch(() => {});
  }

  function updateChatTargetsUi() {
    const target = activeTarget();
    const badge = $('chat-server-badge');
    const sel = $('chat-model-select');
    const warn = $('composer-warn');
    if (!target) {
      const unreachable = (state.servers || []).filter(s => s && s.mode === 'attached' && s.status === 'unreachable');
      if (unreachable.length) {
        const u = unreachable[0];
        if (badge) { badge.className = 'badge badge-err'; badge.textContent = 'server unreachable'; }
        if (sel) { sel.innerHTML = '<option>—</option>'; sel.disabled = true; }
        if (warn) {
          warn.classList.remove('hidden');
          warn.textContent = `Attached ${u.engineId || 'engine'} server at ${u.baseUrl || (':' + u.port)} is unreachable. Start its server, then click Detect LM Studio.`;
        }
        return;
      }
      if (badge) { badge.className = 'badge badge-off'; badge.textContent = 'no server running'; }
      if (sel) { sel.innerHTML = '<option>—</option>'; sel.disabled = true; }
      if (warn) {
        warn.classList.remove('hidden');
        warn.textContent = 'No local server is running. Launch one from Servers → Launch model server, or click Detect LM Studio.';
      }
      return;
    }
    const server = target.server;
    if (badge) {
      const limit = currentContextMax();
      badge.className = 'badge badge-on';
      badge.textContent = `${target.label} · ${target.engineId || target.family || 'engine'} · :${target.port || server.port}${limit ? ` · ${Number(limit).toLocaleString()} tok` : ''}`;
    }
    const chip = $('api-endpoint-chip');
    if (chip && server.baseUrl) chip.textContent = server.baseUrl + '/v1';
    if (warn) warn.classList.add('hidden');
    if (String(target.family || target.engineId || '').toLowerCase() === 'lmstudio' && !target.loaded) {
      if (warn) {
        warn.classList.remove('hidden');
        warn.textContent = `${target.label} is not loaded in LM Studio. Load a model in LM Studio before sending; otherwise the first message will try to load it.`;
      }
    }
    populateModelSelect(target);
  }

  function populateModelSelect(target) {
    const sel = $('chat-model-select');
    if (!sel) return;
    sel.innerHTML = '';
    for (const t of state.targets) {
      const option = document.createElement('option');
      const isLm = String(t.family || t.engineId || '').toLowerCase() === 'lmstudio';
      const stateTag = isLm ? (t.loaded ? ' · loaded' : ' · not loaded') : '';
      const ctxValue = isLm ? (t.loaded ? t.contextLength : null) : t.contextLength;
      const ctxTag = ctxValue ? ` · ${Number(ctxValue).toLocaleString()} tok` : '';
      option.value = t.id;
      option.textContent = `${t.label}${stateTag}${ctxTag}${t.port ? ' · :' + t.port : ''}`;
      sel.appendChild(option);
    }
    sel.value = target.id;
    sel.disabled = state.targets.length <= 1;
    sel.onchange = () => {
      state.selectedTargetId = sel.value;
      state.targetPicked = true;
      updateChatTargetsUi();
      updateBudget();
      updateAgentWarning();
      syncConversationModel().catch(() => {});
    };
  }

  async function syncConversationModel(target = activeTarget()) {
    if (!target || !state.current) return;
    const model = target.modelKey || target.label;
    const engineId = target.engineId || null;
    if (state.current.model === model && (state.current.engineId || null) === engineId) return;
    try {
      state.current = await window.Bridge.chat.setMeta(state.current.id, { model, engineId });
      const item = state.convs.find(c => c.id === state.current.id);
      if (item) { item.model = model; item.engineId = engineId; }
      renderConvList();
    } catch (_) { /* non-fatal */ }
  }

  /** Find and attach to the local LM Studio server using its standard port. */
  async function detectLmStudio() {
    const btn = $('btn-detect-lmstudio');
    if (btn) btn.disabled = true;
    let port = 1234;
    try {
      const attached = (state.servers || []).find(s => String(s.family || s.engineId || '').toLowerCase() === 'lmstudio'
        && (s.status === 'running' || s.status === 'starting'));
      if (attached) {
        await refreshChatTargets();
        toast('LM Studio is already attached.', 'ok');
        return;
      }
      try {
        const engines = await window.Bridge.engines.status();
        const eng = (Array.isArray(engines) ? engines : []).find(e => e && e.id === 'lmstudio');
        port = Number(eng && eng.settings && eng.settings.port) || Number(eng && eng.defaultPort) || 1234;
      } catch (_) { /* use default port */ }
      const models = await window.Bridge.servers.engineModels('lmstudio', { port });
      const list = Array.isArray(models) ? models : [];
      const loaded = list.find(m => m && m.id && (m.state === 'loaded' || m.loaded === true));
      const chosen = loaded || list.find(m => m && m.id);
      if (!chosen) {
        toast('LM Studio is reachable but has no chat models.', 'warn');
        return;
      }
      await window.Bridge.servers.start({
        engineId: 'lmstudio', modelPath: chosen.id, port, bind: '127.0.0.1', params: {},
        modelDisplayName: chosen.displayName || chosen.id
      });
      onServerState(await window.Bridge.servers.list());
      await refreshChatTargets();
      toast(`Attached to LM Studio (${chosen.displayName || chosen.id}).`, 'ok');
    } catch (e) {
      toast(`Could not reach LM Studio on port ${port}: ${e.message}`, 'err', 7000);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function loadSkills(opts) {
    await refreshSkills(opts);
    state.skillsLoaded = true;
    return state.skills;
  }

  async function ensureAgentsMd(opts) {
    if (state.agentsMdLoaded === true && !(opts && opts.refresh)) return state.agentsMd;
    const sk = window.Bridge && window.Bridge.skills;
    if (!sk || typeof sk.loadWorkspaceAgentsMd !== 'function') {
      state.agentsMd = '';
      state.agentsMdLoaded = true;
      return state.agentsMd;
    }
    try {
      const res = await sk.loadWorkspaceAgentsMd(opts);
      state.agentsMd = res && typeof res.content === 'string' ? res.content : '';
    } catch (_) {
      state.agentsMd = '';
    }
    state.agentsMdLoaded = true;
    return state.agentsMd;
  }

  /** Fetch the full SKILL.md body only when a skill is activated. */
  async function activateSkill(meta) {
    if (!meta || typeof meta !== 'object') return null;
    if (meta.body || meta.content || meta.raw) return meta;
    if (state.skillCache && state.skillCache.has(meta.name)) {
      return { ...meta, ...state.skillCache.get(meta.name) };
    }
    const sk = window.Bridge && window.Bridge.skills;
    if (!sk || typeof sk.get !== 'function') return meta;
    try {
      const full = await sk.get(meta.name);
      if (full && (full.body || full.content || full.raw)) {
        if (state.skillCache) state.skillCache.set(meta.name, full);
        return { ...meta, ...full };
      }
    } catch (e) {
      toast(`Could not load skill ${meta.name}: ${e && e.message ? e.message : e}`, 'warn');
    }
    return meta;
  }

  /** Resolve references/<file> requests inside the active skill folder only. */
  function resolveSkillReferenceCall(name, args, activeSkill) {
    if (!ChatSkillRuntime || !activeSkill) return null;
    const kind = ChatAgentTools ? ChatAgentTools.toolKind(name) : 'read';
    if (kind !== 'read') return null;
    const obj = args && typeof args === 'object' ? args : {};
    const rawPath = obj.ref !== undefined ? obj.ref
      : (obj.reference !== undefined ? obj.reference
        : (obj.path !== undefined ? obj.path
          : (obj.file !== undefined ? obj.file : obj.file_path)));
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const trimmed = rawPath.trim();
    const slashNormalized = trimmed.replace(/\\/g, '/');
    const refList = Array.isArray(activeSkill.references) ? activeSkill.references : [];
    const looksLikeRef = /^references(?:\/|$)/.test(slashNormalized)
      || refList.some(r => r === trimmed || r === slashNormalized || r === slashNormalized.split('/').pop());
    if (!looksLikeRef) return null;
    return ChatSkillRuntime.resolveReferenceRequest(activeSkill, trimmed);
  }

  async function send() {
    const input = $('composer-input');
    const rawText = input.value.trim();
    if ((!rawText && !state.attachments.length) || state.streaming) return;
    let text = rawText;
    const slash = SkillUI.resolveSlashCommand(text, state.skills, state.activeSkill);
    if (slash.matched) {
      state.skillPills = [slash.skill, ...SkillUI.removeSkillPill(state.skillPills, slash.skill.name)];
      state.activeSkill = slash.skill;
      if (!slash.text && !state.attachments.length) {
        // "/build" alone attaches the skill pill; wait for the task text.
        input.value = '';
        input.style.height = 'auto';
        closeSkillPicker();
        renderSkillPills();
        updateBudget();
        input.focus();
        return;
      }
      text = slash.text;
      closeSkillPicker();
      renderSkillPills();
    }
    await refreshChatTargets({ timeoutMs: 900 }).catch(() => {});
    const target = activeTarget();
    if (!target) { toast('Start a server first (Servers view)', 'warn'); return; }
    input.value = '';
    input.style.height = 'auto';
    await syncConversationModel(target);

    state.turnSkill = null;
    if (state.agentMode && ChatSkillRuntime && text.startsWith('/')) {
      if (!state.skillsLoaded) await loadSkills().catch(() => {});
      const parsed = ChatSkillRuntime.parseSkillCommand(text, state.skills);
      if (parsed.matched) {
        text = parsed.task;
        state.turnSkill = await activateSkill(parsed.skill);
      }
    }
    const attachments = state.attachments.splice(0, state.attachments.length);
    renderAttachments();
    const userMsg = await window.Bridge.chat.append(state.current.id, {
      role: 'user', content: text, attachments,
      model: target.modelKey || target.label,
      engineId: target.engineId || null
    });
    state.convMessages.push(userMsg);
    resetWindow();
    renderMessages();
    updateBudget();
    await generate();
  }

  function buildApiMessages(messages = state.convMessages) {
    return buildChatApiMessages(messages, state.current && state.current.systemPrompt);
  }

  async function generate(opts = {}) {
    const target = activeTarget();
    const server = target ? target.server : null;
    if (!server || !state.current) return;
    let structuredOpts = null;
    if (state.structured && state.structured.enabled) {
      const req = StructuredOutput.buildRequest(state.structured);
      if (req.error) { toast(req.error, 'warn'); return; }
      structuredOpts = req.opts;
    }
    const structuredSchema = structuredOpts && structuredOpts.jsonSchema ? structuredOpts.jsonSchema : null;
    const structuredMeta = structuredSchema
      ? { mode: 'json_schema', name: structuredOpts.jsonSchemaName || null, schema: structuredSchema }
      : (structuredOpts && structuredOpts.grammar ? { mode: 'grammar' } : null);
    const baseMessages = Array.isArray(opts.baseMessages) ? opts.baseMessages : state.convMessages;
    const modelLabel = target ? (target.label || target.modelKey) : serverModelLabel(server);
    const requestModel = target && String(target.family || target.engineId || '').toLowerCase() === 'lmstudio'
      ? (target.modelKey || modelLabel || 'default')
      : (modelLabel || serverModelLabel(server) || 'default');
    let messages = buildApiMessages(baseMessages);

    await syncConversationModel(target);

    // Activate the turn's skill (slash command or pinned skill pill). The full
    // SKILL.md body is fetched via skills:get only at activation time.
    const activeSkill = state.turnSkill || (state.activeSkill ? await activateSkill(state.activeSkill) : null);
    if (state.agentMode) {
      if (!state.skillsLoaded) await loadSkills().catch(() => {});
      if (state.agentsMdLoaded !== true) await ensureAgentsMd().catch(() => {});
    }

    let tools = [];
    let toolSession = null;
    let toolLoadError = null;
    let skillReadOnly = !!(activeSkill && ChatSkillRuntime && ChatSkillRuntime.skillIsReadOnly(activeSkill));
    let autoSkillLoading = false;
    if (state.agentMode) {
      try {
        toolSession = await loadAgentTools({ includeMcp: !!state.mcpBridge.connected });
        tools = toolSession.openAI;
        if (activeSkill && ChatSkillRuntime) {
          tools = ChatSkillRuntime.filterToolsForSkill(tools, activeSkill);
        } else if (!activeSkill && ChatSkillRuntime && typeof ChatSkillRuntime.buildLoadSkillTool === 'function') {
          tools = tools.concat([ChatSkillRuntime.buildLoadSkillTool()]);
          autoSkillLoading = true;
        }
        state.agentSession = toolSession;
        state.agentTools = tools;
        state.mcp.openAITools = tools;
      } catch (e) {
        toolLoadError = e;
        tools = [];
        state.agentSession = null;
        state.agentTools = [];
        state.mcp.openAITools = [];
      }
      try {
        if (!skillReadOnly) {
          ChatAgentTools.requireWritableTools(tools, {
            sessionKind: 'coding',
            blockedTools: toolSession ? toolSession.blockedTools : [],
            workspaceRoot: toolSession ? toolSession.workspaceRoot : null,
            toolKinds: toolSession ? toolSession.toolKinds : null,
            cause: toolLoadError
              ? (toolLoadError.message || String(toolLoadError))
              : (toolSession && toolSession.mcpError
                ? `MCP tool discovery failed: ${toolSession.mcpError}`
                : (toolSession && toolSession.localError ? `Local workspace tools failed: ${toolSession.localError}` : null))
          });
        }
      } catch (e) {
        showStructuredAgentError(e);
        return;
      }
    } else {
      // Normal chat has no tools: tool schemas are large and can fill the context.
      state.agentSession = null;
      state.agentTools = [];
      state.mcp.openAITools = [];
    }

    const localToolNames = toolSession ? toolSession.localNames : [];
    const toolKinds = toolSession ? toolSession.toolKinds : null;
    const agentsMd = state.agentMode && typeof state.agentsMd === 'string' ? state.agentsMd : '';
    const skillsIndex = ChatSkillRuntime ? ChatSkillRuntime.buildSkillsIndex(state.skills) : '';
    const promptOpts = {
      localToolNames,
      toolKinds,
      skills: state.skills,
      skillsIndex,
      agentsMd,
      activeSkill
    };
    const buildAgentPrompt = (toolList) => (typeof BMAgentLoop !== 'undefined' && typeof BMAgentLoop.buildAgentSystemPrompt === 'function')
      ? BMAgentLoop.buildAgentSystemPrompt(toolList, state.current.systemPrompt || '', promptOpts)
      : AgentUI.buildAgentSystemPrompt(toolList, state.current.systemPrompt || '', promptOpts);
    const withAgentPrompt = (baseMessages, toolList) => {
      if (!state.agentMode && !activeSkill) return baseMessages.slice();
      const out = baseMessages.slice();
      const sysIdx = out.findIndex(m => m.role === 'system');
      const prompt = buildAgentPrompt(toolList);
      if (sysIdx >= 0) out[sysIdx] = { role: 'system', content: prompt };
      else out.unshift({ role: 'system', content: prompt });
      return out;
    };
    if (state.agentMode || activeSkill) {
      messages = withAgentPrompt(messages, tools);
    }

    let contextLimit = currentContextMax();
    const maxOutTokens = Number((server.params && server.params.maxTokens)
      || (state.config && state.config.params && state.config.params.maxTokens)
      || 0) || 0;
    const computeReserveTokens = (limit) => {
      const cap = Math.max(256, Math.floor((limit || 8192) * 0.125));
      return maxOutTokens > 0 ? Math.min(maxOutTokens, cap) : cap;
    };
    let reserveTokens = computeReserveTokens(contextLimit);
    const requestMessagesForFit = messages.slice();
    let fitted = fitChatMessages(requestMessagesForFit, {
      contextLength: contextLimit, tools, reserveTokens, calibrationRatio: state.tokenRatio
    });
    if (fitted.over && tools.length) {
      const withoutTools = fitChatMessages(withAgentPrompt(requestMessagesForFit, []), {
        contextLength: contextLimit, tools: [], reserveTokens, calibrationRatio: state.tokenRatio
      });
      if (withoutTools.used != null && fitted.used != null && withoutTools.used < fitted.used) {
        tools = [];
        state.agentTools = [];
        state.mcp.openAITools = [];
        fitted = withoutTools;
        if (state.agentMode && !skillReadOnly) {
          showStructuredAgentError(ChatAgentTools.makeWriteUnavailableError({
            cause: 'The registered tools do not fit in the current context window.',
            blockedTools: toolSession ? toolSession.blockedTools : [],
            workspaceRoot: toolSession ? toolSession.workspaceRoot : null,
            sessionKind: 'coding'
          }));
          return;
        }
        toast('Tools were left out because they do not fit in the current context window.', 'warn', 6000);
      }
    }
    const box = $('chat-messages');
    // Always send the trimmed history. The token estimate is conservative; if the
    // real engine still rejects the prompt, retry once with its reported limit.
    messages = fitted.messages;
    if (fitted.omitted > 0) {
      toast(`Trimmed ${fitted.omitted} earlier message${fitted.omitted === 1 ? '' : 's'} to fit the ${Number(contextLimit).toLocaleString()} token context.`, 'warn', 5000);
    }

    const live = renderMessage({ role: 'assistant', content: '', ts: Date.now(), model: modelLabel }, true);
    box.appendChild(live);
    box.scrollTop = box.scrollHeight;
    const bubble = live.querySelector('.msg-bubble');
    bubble.innerHTML = '<span class="typing-dots"><span></span><span></span><span></span></span>';
    const liveTools = BMUtil.el('div', { class: 'msg-tools' });
    live.appendChild(liveTools);
    const liveValidation = structuredSchema
      ? BMUtil.el('div', { class: 'structured-validation small', text: '… validating JSON' })
      : null;
    if (liveValidation) live.appendChild(liveValidation);

    const maxSteps = Math.max(1, Math.min(50, Number(state.config && state.config.mcp && state.config.mcp.maxAgentSteps) || 15));
    state.agentToolHost = liveTools;
    state.agentApprovalCards.clear();

    if (state.voice.speaking) stopAudio();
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
        if (liveValidation) updateStructuredValidationBadge(liveValidation, streamed, structuredSchema);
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

    const params = state.agentMode ? AgentUI.agentSamplingParams(server.params || {}) : (server.params || {});
    const isLmStudioTarget = !!target && String(target.family || target.engineId || '').toLowerCase() === 'lmstudio';
    // Attached LM Studio has no launch form params, so use the global thinking setting.
    const thinkingMode = params.thinkingMode
      || (isLmStudioTarget && state.config && state.config.params && state.config.params.thinkingMode)
      || 'auto';
    let lastRequestEstimate = null;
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
      const roundFit = fitChatMessages(roundMessages, {
        contextLength: contextLimit,
        tools: roundTools,
        reserveTokens,
        calibrationRatio: state.tokenRatio
      });
      lastRequestEstimate = roundFit.used != null ? Math.max(0, roundFit.used - reserveTokens) : null;
      return StreamClient.chat({
        baseUrl: server.baseUrl,
        model: requestModel || 'default',
        apiKey: server.params && server.params.apiKey ? server.params.apiKey : undefined,
        messages: roundFit.messages,
        params,
        thinking: thinkingMode,
        engineFamily: server.family || null,
        tools: roundTools,
        ...(structuredOpts || {}),
        signal: state.abort.signal,
        onDelta,
        onReasoning
      });
    };

    const approve = async ({ id, name, args, toolCall }) => {
      if (state.agentMode && state.agentAutoApprove) return 'always';
      const approvals = state.mcp.approvals || {};
      if (approvals[name]) return 'once';
      const decision = state.agentMode
        ? await promptInlineToolApproval(name, args, toolCall, id)
        : await promptToolApproval(name, args, toolCall);
      if (decision === 'always') {
        if (state.agentMode) {
          state.agentAutoApprove = true;
          return 'always';
        }
        try {
          await window.Bridge.mcp.setApproval(name, true);
          state.mcp.approvals[name] = true;
        } catch (e) { toast('Could not save approval: ' + e.message, 'warn'); }
        return 'once';
      }
      return decision;
    };

    const onToolResult = (item) => {
      updateToolCard(item);
      box.scrollTop = box.scrollHeight;
    };

    try {
      const loopRunner = (typeof BMAgentLoop !== 'undefined' && typeof BMAgentLoop.runAgentLoop === 'function')
        ? BMAgentLoop.runAgentLoop
        : BMToolLoop.runToolLoop;
      let result = null;
      let contextRetried = false;
      for (;;) {
        try {
          result = await loopRunner({
            messages,
            tools,
            requestFn,
            callTool: async (name, args, runtimeSkill) => {
              const skillForCall = (runtimeSkill && typeof runtimeSkill === 'object') ? runtimeSkill : activeSkill;
              if (skillForCall && ChatSkillRuntime) {
                const registered = tools.find(t => {
                  const fn = t && t.function ? t.function : t;
                  return fn && String(fn.name || '').toLowerCase() === String(name || '').toLowerCase();
                });
                ChatSkillRuntime.assertToolAllowedForSkill(name, skillForCall, registered || '');
                const refCall = resolveSkillReferenceCall(name, args, skillForCall);
                if (refCall) {
                  const sk = window.Bridge && window.Bridge.skills;
                  if (!sk || typeof sk.readRef !== 'function') throw new Error('Skill reference loading is not available in this bridge');
                  const out = await sk.readRef(skillForCall.name, refCall.ref);
                  return out && typeof out === 'object' && out.content != null ? String(out.content) : String(out == null ? '' : out);
                }
              }
              return (window.api && typeof window.api.mcpCallTool === 'function')
                ? window.api.mcpCallTool(name, args)
                : window.Bridge.mcp.callTool(name, args);
            },
            loadSkill: (state.agentMode && autoSkillLoading) ? async (requested) => {
              if (!state.skillsLoaded) await loadSkills().catch(() => {});
              const wanted = String(requested == null ? '' : requested).trim().replace(/^\/+/, '').toLowerCase();
              if (!wanted) throw new Error('A skill name or /command is required');
              const meta = state.skills.find(s => s && s.enabled !== false
                && (String(s.command || '').toLowerCase() === wanted || String(s.name || '').toLowerCase() === wanted));
              if (!meta) throw new Error(`Unknown or disabled skill: ${requested}`);
              const full = await activateSkill(meta);
              const body = full && (typeof full.body === 'string' ? full.body
                : (typeof full.content === 'string' ? full.content : (typeof full.raw === 'string' ? full.raw : '')));
              if (!body || !body.trim()) throw new Error(`Skill "${meta.name}" has no instructions`);
              return {
                ...full,
                name: meta.name,
                command: meta.command || (full && full.command) || null,
                readOnly: full.readOnly === true || meta.readOnly === true,
                allowedTools: Array.isArray(full.allowedTools) ? full.allowedTools : meta.allowedTools,
                references: Array.isArray(full.references) ? full.references : meta.references,
                enabled: true
              };
            } : null,
            approve,
            maxSteps: state.agentMode ? maxSteps : 6,
            maxRounds: state.agentMode ? maxSteps : 6,
            signal: state.abort.signal,
            activeSkill,
            onToolResult
          });
          break;
        } catch (e) {
          if (e.name === 'AbortError' || /aborted/i.test(e.message || '')) throw e;
          const rawMsg = e && e.message ? String(e.message) : String(e);
          const parsed = contextRetried ? null : parseChatContextError(rawMsg);
          const looksTerminated = !contextRetried && /^terminated$/i.test(rawMsg.trim());
          if (!parsed && !looksTerminated) throw e;
          contextRetried = true;
          contextLimit = parsed && parsed.contextTokens
            ? parsed.contextTokens
            : Math.max(1024, Math.floor((contextLimit || 8192) * 0.75));
          if (target) state.learnedContexts[target.id] = { tokens: contextLimit, basedOn: target.contextLength || null };
          reserveTokens = computeReserveTokens(contextLimit);
          const fitWithTools = (toolList) => fitChatMessages(withAgentPrompt(requestMessagesForFit, toolList), {
            contextLength: contextLimit, tools: toolList, reserveTokens, calibrationRatio: state.tokenRatio
          });
          // LM Studio gives no token counts on a crash, and its engine may be short
          // on memory. Drop MCP tools on the retry to make the request smaller.
          let retryTools = isLmStudioTarget ? [] : tools;
          let refit = fitWithTools(retryTools);
          if (retryTools.length && (refit.over || (refit.used != null && refit.used > contextLimit * 0.75))) {
            const noTools = fitWithTools([]);
            if (noTools.used != null && (refit.used == null || noTools.used < refit.used)) {
              retryTools = [];
              refit = noTools;
            }
          }
          messages = refit.messages;
          tools = retryTools;
          state.agentTools = tools;
          state.mcp.openAITools = tools;
          lastRequestEstimate = null;
          toast(`The engine stopped the request. Retrying with a ${Number(contextLimit).toLocaleString()} token context${tools.length ? '' : ' and without tool schemas'}.`, 'warn', 7000);
          updateBudget();
        }
      }
      contentBatcher.flushNow();
      reasoningBatcher.flushNow();
      const usage = result.usage || null;
      const tps = (result.tps != null && Number.isFinite(result.tps))
        ? result.tps
        : (usage && usage.completion_tokens != null && result.elapsedMs > 0
          ? usage.completion_tokens / (result.elapsedMs / 1000)
          : null);
      if (usage && usage.prompt_tokens != null) state.lastPromptTokens = usage.prompt_tokens;
      if (usage && Number(usage.prompt_tokens) > 0 && lastRequestEstimate > 0) {
        const observed = Number(usage.prompt_tokens) / lastRequestEstimate;
        if (Number.isFinite(observed) && observed > 0) {
          const clamped = Math.min(2.5, Math.max(0.5, observed));
          state.tokenRatio = Math.round((state.tokenRatio * 0.5 + clamped * 0.5) * 100) / 100;
          try {
            if (window.Bridge && typeof window.Bridge.setConfig === 'function') {
              Promise.resolve(window.Bridge.setConfig('chat.tokenRatio', state.tokenRatio)).catch(() => {});
            }
          } catch (_) { /* non-fatal */ }
        }
      }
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
        structured: structuredMeta,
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
      if (state.voice.settings.autoSpeak && state.voice.settings.enabled !== false && finalContent && !result.stopped) {
        speakText(finalContent, saved.id);
      }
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
            structured: structuredMeta,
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
        const friendly = formatChatError(e && e.message ? e.message : String(e), { contextLength });
        bubble.innerHTML = `<span style="color:var(--err)">✕ ${BMUtil.esc(friendly)}</span>`;
        toast(friendly, 'err', 8000);
      }
    } finally {
      contentBatcher.dispose();
      reasoningBatcher.dispose();
      state.turnSkill = null;
      state.streaming = false;
      state.abort = null;
      $('btn-send').classList.remove('hidden');
      $('btn-stop').classList.add('hidden');
      setTimeout(() => $('chat-thinking').classList.add('hidden'), 4000);
      updateBudget();
    }
  }

  function renderApprovalCard(approval) {
    const card = BMUtil.el('div', { class: `agent-tool-card ${approval.status}`, 'data-tool-id': approval.id });
    approval.el = card;
    const kindLabel = approval.kind === 'read' ? 'read' : (approval.kind === 'exec' ? 'write/exec · exec' : 'write/exec');
    card.appendChild(BMUtil.el('div', { class: 'agent-tool-head' }, [
      BMUtil.el('span', { class: 'agent-tool-name', text: approval.name }),
      BMUtil.el('span', { class: `tool-kind tool-kind-${approval.kind}`, text: kindLabel }),
      BMUtil.el('span', { class: 'agent-tool-status', text: 'needs approval' })
    ]));
    card.appendChild(BMUtil.el('details', { class: 'agent-tool-args' }, [
      BMUtil.el('summary', { text: 'arguments' }),
      BMUtil.el('pre', { text: JSON.stringify(approval.args || {}, null, 2) })
    ]));
    card.appendChild(BMUtil.el('div', { class: 'agent-tool-actions' }, [
      BMUtil.el('button', { class: 'btn btn-primary btn-sm', 'data-decision': 'once', text: 'Allow Once' }),
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', 'data-decision': 'always', text: 'Auto-Approve Session' }),
      BMUtil.el('button', { class: 'btn btn-danger btn-sm', 'data-decision': 'deny', text: 'Deny' })
    ]));
    card.appendChild(BMUtil.el('span', { class: 'agent-tool-spinner hidden', text: '◌ running…' }));
    card.appendChild(BMUtil.el('pre', { class: 'agent-tool-result hidden' }));
    return card;
  }

  function updateApprovalCard(approval) {
    const card = approval && approval.el;
    if (!card) return;
    card.className = `agent-tool-card ${approval.status}`;
    const status = card.querySelector('.agent-tool-status');
    if (status) {
      status.textContent = approval.status === 'running'
        ? 'running…'
        : (approval.status === 'pending' ? 'needs approval' : approval.status);
    }
    const actions = card.querySelector('.agent-tool-actions');
    if (actions) actions.classList.toggle('hidden', approval.status !== 'pending');
    const spinner = card.querySelector('.agent-tool-spinner');
    if (spinner) spinner.classList.toggle('hidden', approval.status !== 'running');
    const result = card.querySelector('.agent-tool-result');
    if (result) {
      const text = approval.result != null ? String(approval.result) : '';
      result.textContent = text;
      result.classList.toggle('hidden', !text);
    }
  }

  function promptInlineToolApproval(name, args, toolCall, id) {
    const toolId = id || (toolCall && toolCall.id) || ('tool-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7));
    const description = (toolCall && (toolCall.description || (toolCall.function && toolCall.function.description))) || '';
    const approval = AgentUI.createApprovalState({ id: toolId, name, args, description });
    state.agentApprovalCards.set(toolId, approval);
    const card = renderApprovalCard(approval);
    const host = $('chat-messages');
    if (host) {
      host.appendChild(card);
      host.scrollTop = host.scrollHeight;
    }
    return new Promise(resolve => {
      const finish = (decision) => {
        AgentUI.decideApproval(approval, decision);
        updateApprovalCard(approval);
        resolve(decision);
      };
      card.querySelectorAll('[data-decision]').forEach(btn => {
        btn.addEventListener('click', () => finish(btn.dataset.decision));
      });
    });
  }

  function showStructuredAgentError(err) {
    const code = err && err.code ? err.code : 'NO_WRITABLE_TOOLS';
    const message = err && err.message ? err.message : 'No writable tools are available for this coding session.';
    const text = `${code}: ${message}`;
    state.lastAgentError = err && err.structured ? err.structured : { code, message };
    toast(text, 'err', 9000);
    try {
      const box = $('chat-messages');
      if (!box) return;
      const wrap = BMUtil.el('div', { class: 'msg assistant', 'data-structured-error': code });
      const bubble = BMUtil.el('div', { class: 'msg-bubble' });
      bubble.innerHTML = `<span style="color:var(--err)">✕ ${BMUtil.esc(text)}</span>`;
      wrap.appendChild(bubble);
      box.appendChild(wrap);
      box.scrollTop = box.scrollHeight;
    } catch (_) { /* the toast above already surfaced the structured error */ }
  }

  function updateToolCard(item) {
    if (!item) return;
    const id = item.id || '';
    let approval = id ? state.agentApprovalCards.get(id) : null;
    if (!approval) {
      approval = AgentUI.createApprovalState({ id, name: item.name, args: item.args, description: item.description });
      approval.status = 'running';
      approval.el = renderApprovalCard(approval);
      const host = state.agentToolHost || $('chat-messages');
      if (host) host.appendChild(approval.el);
      if (id) state.agentApprovalCards.set(id, approval);
    }
    if (item.decision === 'deny' || item.approved === false && !item.error) {
      approval.status = 'denied';
      approval.decision = 'deny';
      approval.result = item.result || 'Tool call denied by the user.';
    } else {
      AgentUI.completeApproval(approval, item.result != null ? item.result : (item.error || ''), !!(item.isError || item.error));
    }
    updateApprovalCard(approval);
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
    el.textContent = [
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

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ChatView, AgentUI, SkillUI, VoiceUI, StructuredOutput, buildChatApiMessages,
    buildChatTargets, chooseChatTargetId, chatContextLimit, fitChatMessages, formatChatError,
    parseChatContextError
  };
}
