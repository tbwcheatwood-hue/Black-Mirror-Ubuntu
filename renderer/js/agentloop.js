'use strict';
/**
 * Agent Mode loop (renderer + Node tests).
 *
 * Runs an OpenAI-compatible tool-calling conversation: the model may return
 * tool_calls, each call is approved, executed through callTool(), appended as
 * a `role: "tool"` message, and the model is asked again until it stops or the
 * step cap is reached. No MCP transport lives here; the caller supplies the
 * tool executor (normally window.Bridge.mcp.callTool).
 */
const BMAgentToolsRef = (typeof BMAgentTools !== 'undefined')
  ? BMAgentTools
  : (typeof require === 'function' ? require('./agenttools') : null);
const BMSkillRuntimeRef = (typeof BMSkillRuntime !== 'undefined')
  ? BMSkillRuntime
  : (typeof require === 'function' ? (() => { try { return require('./skillruntime'); } catch (_) { return null; } })() : null);

const BMAgentLoop = (() => {
  const AGENT_ACCESS_SENTENCE = 'Use only the tools registered for this session. Never call a tool that is not in the registered list.';

  function abortError() {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return err;
  }

  function normalizeToolResult(out) {
    if (out == null) return '';
    if (typeof out === 'string') return out;
    if (typeof out === 'object') {
      if (typeof out.text === 'string') return out.text;
      if (Array.isArray(out.content)) {
        return out.content.map(item => {
          if (!item) return '';
          if (typeof item === 'string') return item;
          if (item.type === 'text') return item.text || '';
          if (item.type === 'image') return `[image${item.mimeType ? ': ' + item.mimeType : ''}]`;
          if (item.type === 'resource' && item.resource) {
            return item.resource.text || item.resource.uri || JSON.stringify(item.resource);
          }
          return JSON.stringify(item);
        }).filter(Boolean).join('\n');
      }
      try { return JSON.stringify(out); } catch (_) { return String(out); }
    }
    return String(out);
  }

  function tryParseObject(text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) { /* caller tries the next recovery */ }
    return null;
  }

  /**
   * Parse tool arguments without throwing. Recover common model mistakes:
   * code fences, prose around the object, trailing commas and empty input.
   */
  function parseToolArguments(raw) {
    if (raw == null || raw === '') return { ok: true, args: {} };
    if (typeof raw === 'object') {
      if (Array.isArray(raw)) return { ok: false, args: {}, error: 'arguments must be a JSON object' };
      return { ok: true, args: raw };
    }
    let text = String(raw).trim();
    if (!text) return { ok: true, args: {} };
    // Strip a Markdown code fence around the JSON.
    const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fence) text = fence[1].trim();
    let parsed = tryParseObject(text);
    if (parsed) return { ok: true, args: parsed };
    // Extract the first balanced object from surrounding prose.
    const start = text.indexOf('{');
    if (start >= 0) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            parsed = tryParseObject(text.slice(start, i + 1));
            if (parsed) return { ok: true, args: parsed };
            break;
          }
        }
      }
    }
    // Last resort: remove trailing commas before a closing brace/bracket.
    const repaired = text.replace(/,\s*([}\]])/g, '$1');
    parsed = tryParseObject(repaired);
    if (parsed) return { ok: true, args: parsed };
    return { ok: false, args: {}, error: 'arguments are not valid JSON' };
  }

  function isPlainToolObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeDecision(decision, autoApprove) {
    if (decision === false) return 'deny';
    const value = String(decision == null ? '' : decision).toLowerCase();
    if (value === 'deny' || value === 'denied' || value === 'no') return 'deny';
    if (value === 'always' || value === 'auto' || value === 'auto-approve' || value === 'auto_approve') return 'always';
    if (decision === true || value === 'once' || value === 'allow' || value === 'allowed') {
      return autoApprove ? 'always' : 'once';
    }
    return autoApprove ? 'always' : 'once';
  }

  function toolLabel(tool) {
    const fn = (tool && tool.function) || tool || {};
    return {
      name: fn.name || '',
      description: fn.description || ''
    };
  }

  /**
   * Build the Agent Mode system prompt from the exact live tool list. Accepts
   * OpenAI tools or raw MCP tools. Delegates to the shared builder.
   */
  function buildAgentSystemPrompt(tools = [], basePrompt = '', opts = {}) {
    if (BMAgentToolsRef) return BMAgentToolsRef.buildAgentSystemPrompt(tools, basePrompt, opts);
    const list = (Array.isArray(tools) ? tools : []).map(toolLabel).filter(t => t.name);
    const toolText = list.length
      ? list.map(t => `- ${t.name}${t.description ? ': ' + t.description : ''}`).join('\n')
      : 'Available tools: none.';
    const parts = [];
    if (basePrompt && String(basePrompt).trim()) parts.push(String(basePrompt).trim());
    parts.push(AGENT_ACCESS_SENTENCE);
    parts.push('Available tools:\n' + toolText);
    return parts.join('\n\n');
  }

  /**
   * @param {object} opts
   * @param {Array} opts.messages conversation messages
   * @param {Array} opts.tools OpenAI-format tools
   * @param {Function} opts.requestFn async (messages, tools) => {content, reasoning, toolCalls, usage, tps, stopped}
   * @param {Function} opts.callTool async (name, args) => result
   * @param {Function} [opts.approve] async ({id,name,args,toolCall}) => 'once'|'always'|'deny'|boolean
   * @param {number} [opts.maxSteps=15]
   * @param {AbortSignal} [opts.signal]
   * @param {boolean} [opts.autoApprove=false]
   * @param {Function} [opts.onRound]
   * @param {Function} [opts.onToolStart]
   * @param {Function} [opts.onToolResult]
   */
  async function runAgentLoop(opts = {}) {
    const {
      messages = [],
      tools = [],
      requestFn,
      callTool,
      approve,
      maxSteps = 15,
      signal,
      autoApprove = false,
      onRound,
      onToolStart,
      onToolResult,
      requireWritable = false,
      sessionKind = null,
      blockedTools = [],
      toolKinds = null,
      activeSkill = null,
      allowedTools = null,
      readOnly = false,
      loadSkill = null
    } = opts;
    if (typeof requestFn !== 'function') throw new Error('runAgentLoop requires requestFn');
    // Resolve the active skill's tool policy. `allowedTools` and `readOnly`
    // options narrow the policy further when supplied directly.
    let skillPolicy = null;
    if (activeSkill && typeof activeSkill === 'object') skillPolicy = { ...activeSkill };
    const baseTools = Array.isArray(tools) ? tools : [];
    const toolNameOf = (tool) => {
      if (!tool || typeof tool !== 'object') return '';
      if (isPlainToolObject(tool.function)) return tool.function.name || '';
      return tool.name || '';
    };
    const toolByName = (name) => {
      const wanted = String(name || '').toLowerCase();
      return baseTools.find(t => toolNameOf(t).toLowerCase() === wanted) || null;
    };
    const loadSkillToolName = BMSkillRuntimeRef && BMSkillRuntimeRef.LOAD_SKILL_TOOL_NAME
      ? BMSkillRuntimeRef.LOAD_SKILL_TOOL_NAME : 'load_skill';
    let canLoadSkill = typeof loadSkill === 'function'
      && !skillPolicy
      && baseTools.some(t => toolNameOf(t).toLowerCase() === loadSkillToolName);
    let effectiveTools = (BMSkillRuntimeRef && skillPolicy)
      ? BMSkillRuntimeRef.filterToolsForSkill(baseTools, skillPolicy)
      : baseTools;
    if (skillPolicy && BMSkillRuntimeRef) {
      effectiveTools = effectiveTools.filter(t => toolNameOf(t).toLowerCase() !== loadSkillToolName);
    }
    const extraAllowed = Array.isArray(allowedTools) ? allowedTools.filter(v => typeof v === 'string' && v.trim()) : null;
    if (extraAllowed || readOnly === true) {
      if (skillPolicy) {
        if (extraAllowed) {
          const base = Array.isArray(skillPolicy.allowedTools) ? skillPolicy.allowedTools : extraAllowed;
          if (Array.isArray(skillPolicy.allowedTools)) {
            const narrowed = skillPolicy.allowedTools.filter(p => extraAllowed.some(a => String(p).toLowerCase() === String(a).toLowerCase()));
            skillPolicy.allowedTools = narrowed;
          } else {
            skillPolicy.allowedTools = base;
          }
        }
        if (readOnly === true) skillPolicy.readOnly = true;
      } else {
        skillPolicy = { name: 'session', allowedTools: extraAllowed || null, readOnly: readOnly === true };
      }
    }
    if (BMAgentToolsRef && !(skillPolicy && skillPolicy.readOnly) && (requireWritable === true || BMAgentToolsRef.isWritableSession(sessionKind))) {
      BMAgentToolsRef.requireWritableTools(effectiveTools, {
        sessionKind,
        blockedTools,
        cause: opts.cause || null,
        toolKinds
      });
    }
    const cap = Math.max(1, Number.isFinite(Number(maxSteps)) ? Math.trunc(Number(maxSteps)) : 15);
    const working = messages.map(m => ({ ...(m || {}) }));
    const contentParts = [];
    const reasoningParts = [];
    const trace = [];
    const rounds = [];
    let usage = null;
    let tps = null;
    let stopped = false;
    let lastResult = null;

    const finish = (exceeded) => ({
      content: contentParts.join(''),
      reasoning: reasoningParts.join('') || null,
      usage,
      tps,
      stopped,
      toolCalls: trace,
      rounds,
      messages: working,
      toolLoopExceeded: !!exceeded,
      maxSteps: cap,
      result: lastResult,
      elapsedMs: lastResult && lastResult.elapsedMs,
      firstTokenMs: lastResult && lastResult.firstTokenMs,
      serverDone: lastResult && lastResult.serverDone
    });

    for (let step = 1; step <= cap; step++) {
      if (signal && signal.aborted) throw abortError();
      const res = await requestFn(working, effectiveTools);
      lastResult = res || {};
      if (lastResult.usage) usage = lastResult.usage;
      if (lastResult.tps != null) tps = lastResult.tps;
      if (lastResult.stopped) stopped = true;
      if (lastResult.content) contentParts.push(String(lastResult.content));
      if (lastResult.reasoning) reasoningParts.push(String(lastResult.reasoning));

      const calls = Array.isArray(lastResult.toolCalls) ? lastResult.toolCalls : [];
      rounds.push({ step, round: step, content: lastResult.content || '', toolCalls: calls });
      if (typeof onRound === 'function') {
        try { await onRound({ step, round: step, result: lastResult, toolCalls: calls }); } catch (_) { /* UI error */ }
      }
      if (stopped || (signal && signal.aborted)) {
        stopped = true;
        break;
      }
      if (!calls.length) return finish(false);

      working.push({
        role: 'assistant',
        content: lastResult.content || null,
        tool_calls: calls
      });

      for (const tc of calls) {
        if (signal && signal.aborted) { stopped = true; break; }
        const fn = (tc && tc.function) || {};
        const name = fn.name || (tc && tc.name) || '';
        const id = (tc && tc.id) || ('call-' + step + '-' + (trace.length + 1));
        const parsed = parseToolArguments(fn.arguments !== undefined ? fn.arguments : tc && tc.arguments);
        if (!parsed.ok) {
          const text = `Error: invalid JSON arguments for ${name}: ${parsed.error}`;
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args: null, approved: false, decision: 'invalid', error: parsed.error, result: text, isError: true };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* UI error */ }
          }
          continue;
        }
        const args = parsed.args;
        // Model-driven skill activation: `load_skill` is a read-only meta tool.
        // It is rejected once a skill is already active (user-pinned skills
        // always win), and the newly loaded skill narrows tools for later rounds.
        if (String(name || '').toLowerCase() === loadSkillToolName) {
          const reject = async (message) => {
            const text = `Tool error: ${message}`;
            working.push({ role: 'tool', tool_call_id: id, name, content: text });
            const item = { id, name, args, approved: true, decision: 'blocked', blocked: true, error: message, result: text, isError: true };
            trace.push(item);
            if (typeof onToolResult === 'function') {
              try { await onToolResult(item); } catch (_) { /* UI error */ }
            }
          };
          if (!canLoadSkill) {
            await reject(skillPolicy ? `a skill is already active (${skillPolicy.name || 'skill'}); use its instructions or ask the user to change skills` : 'skill loading is not enabled for this session');
            continue;
          }
          const rawWanted = args && args.name !== undefined ? args.name
            : (args && args.command !== undefined ? args.command
              : (args && args.skill !== undefined ? args.skill : ''));
          const wanted = String(rawWanted == null ? '' : rawWanted).trim();
          if (!wanted) {
            await reject('load_skill requires a skill name or /command');
            continue;
          }
          let loaded = null;
          try {
            loaded = await loadSkill(wanted);
          } catch (e) {
            await reject(e && e.message ? e.message : String(e));
            continue;
          }
          if (!loaded || typeof loaded !== 'object') {
            await reject(`skill "${wanted}" was not found or is disabled`);
            continue;
          }
          const activated = BMSkillRuntimeRef ? BMSkillRuntimeRef.normalizeSkillMeta(loaded) : { ...loaded };
          const hasBody = typeof activated.body === 'string' && activated.body.trim().length > 0;
          if (activated.enabled === false || !hasBody) {
            await reject(`skill "${wanted}" is disabled or has no instructions`);
            continue;
          }
          skillPolicy = activated;
          canLoadSkill = false;
          effectiveTools = BMSkillRuntimeRef
            ? BMSkillRuntimeRef.filterToolsForSkill(baseTools, skillPolicy).filter(t => toolNameOf(t).toLowerCase() !== loadSkillToolName)
            : baseTools.filter(t => toolNameOf(t).toLowerCase() !== loadSkillToolName);
          const section = BMSkillRuntimeRef ? BMSkillRuntimeRef.buildSkillBodySection(activated) : String(activated.body || '');
          const text = `Skill loaded. Follow these instructions for the rest of this task. Tools are now limited to this skill.\n\n${section}`;
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args, approved: true, decision: 'once', result: text };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* UI error */ }
          }
          continue;
        }
        // Hard skill allowlist enforcement BEFORE approval or execution: a
        // read-only skill can never run a write/exec tool, even if the model
        // hallucinates the call. Pass the registered tool object so its
        // description and annotations are part of the classification.
        if (BMSkillRuntimeRef && skillPolicy) {
          try {
            const registeredTool = toolByName(name);
            BMSkillRuntimeRef.assertToolAllowedForSkill(name, skillPolicy, registeredTool || '');
          } catch (e) {
            const text = `Tool error: ${e.message}`;
            working.push({ role: 'tool', tool_call_id: id, name, content: text });
            const item = {
              id, name, args, approved: false, decision: 'blocked', blocked: true,
              error: e.message, result: text, isError: true
            };
            trace.push(item);
            if (typeof onToolResult === 'function') {
              try { await onToolResult(item); } catch (_) { /* UI error */ }
            }
            continue;
          }
        }
        let decision = normalizeDecision('once', autoApprove);
        if (typeof approve === 'function') {
          decision = normalizeDecision(await approve({ id, name, args, toolCall: tc }), autoApprove);
        }
        if (decision === 'deny') {
          const text = 'Tool call denied by the user.';
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args, approved: false, decision: 'deny', result: text };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* UI error */ }
          }
          continue;
        }
        if (typeof onToolStart === 'function') {
          try { await onToolStart({ id, name, args, toolCall: tc, decision }); } catch (_) { /* UI error */ }
        }
        try {
          if (typeof callTool !== 'function') throw new Error('No tool executor configured');
          const out = await callTool(name, args, skillPolicy);
          const text = normalizeToolResult(out);
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = {
            id,
            name,
            args,
            approved: true,
            decision: decision === 'always' ? 'always' : 'once',
            result: text,
            isError: !!(out && out.isError)
          };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* UI error */ }
          }
        } catch (e) {
          const text = `Tool error: ${e.message}`;
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args, approved: true, decision, error: e.message, result: text, isError: true };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* UI error */ }
          }
        }
        if (signal && signal.aborted) { stopped = true; break; }
      }
      if (stopped) break;
    }

    return finish(!stopped);
  }

  return {
    AGENT_ACCESS_SENTENCE,
    runAgentLoop,
    buildAgentSystemPrompt,
    parseToolArguments,
    normalizeToolResult,
    normalizeDecision
  };
})();

if (typeof window !== 'undefined') window.BMAgentLoop = BMAgentLoop;
if (typeof module !== 'undefined' && module.exports) module.exports = BMAgentLoop;
