'use strict';
/**
 * OpenAI-style tool-calling loop (renderer + Node tests).
 *
 * The model may return `toolCalls`; each is approved, executed through
 * callTool(), appended as a `role: "tool"` message, and the model is asked
 * again until it returns a normal answer or the round limit is reached.
 */
const BMToolLoop = (() => {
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
          return JSON.stringify(item);
        }).filter(Boolean).join('\n');
      }
      try { return JSON.stringify(out); } catch (_) { return String(out); }
    }
    return String(out);
  }

  function parseToolArguments(raw) {
    if (raw == null || raw === '') return { ok: true, args: {} };
    if (typeof raw === 'object') return { ok: true, args: raw };
    try {
      const parsed = JSON.parse(String(raw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, args: parsed };
      return { ok: false, args: {}, error: 'arguments must be a JSON object' };
    } catch (e) {
      return { ok: false, args: {}, error: e.message };
    }
  }

  /**
   * @param {object} opts
   * @param {Array} opts.messages conversation messages sent to the model
   * @param {Array} opts.tools OpenAI-format tools (may be empty)
   * @param {Function} opts.requestFn async (messages, tools) => {content, reasoning, toolCalls, usage, tps, ...}
   * @param {Function} opts.callTool async (name, args) => result
   * @param {Function} [opts.approve] async ({id,name,args,toolCall}) => 'once'|'always'|'deny'
   * @param {number} [opts.maxRounds=6]
   * @param {AbortSignal} [opts.signal]
   * @param {Function} [opts.onRound]
   * @param {Function} [opts.onToolResult]
   */
  async function runToolLoop(opts = {}) {
    const {
      messages = [],
      tools = [],
      requestFn,
      callTool,
      approve,
      maxRounds = 6,
      signal,
      onRound,
      onToolResult
    } = opts;
    if (typeof requestFn !== 'function') throw new Error('runToolLoop requires requestFn');
    if (!Array.isArray(tools) || tools.length === 0) {
      const res = await requestFn(messages, []);
      return {
        ...res,
        content: res && res.content != null ? res.content : '',
        reasoning: res && res.reasoning != null ? res.reasoning : null,
        toolCalls: [],
        rounds: [{ round: 1, content: (res && res.content) || '', toolCalls: [] }],
        messages,
        toolLoopExceeded: false,
        result: res
      };
    }

    const working = messages.map(m => ({ ...(m || {}) }));
    const contentParts = [];
    const reasoningParts = [];
    const trace = [];
    const rounds = [];
    let usage = null;
    let lastResult = null;
    let stopped = false;
    let tps = null;

    for (let round = 1; round <= Math.max(1, maxRounds); round++) {
      if (signal && signal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      const res = await requestFn(working, tools);
      lastResult = res || {};
      if (lastResult.usage) usage = lastResult.usage;
      if (lastResult.tps != null) tps = lastResult.tps;
      if (lastResult.stopped) stopped = true;
      if (lastResult.content) contentParts.push(String(lastResult.content));
      if (lastResult.reasoning) reasoningParts.push(String(lastResult.reasoning));

      const calls = Array.isArray(lastResult.toolCalls) ? lastResult.toolCalls : [];
      rounds.push({ round, content: lastResult.content || '', toolCalls: calls });
      if (typeof onRound === 'function') {
        try { await onRound({ round, result: lastResult, toolCalls: calls }); } catch (_) { /* ignore UI error */ }
      }

      if (!calls.length) {
        return {
          content: contentParts.join(''),
          reasoning: reasoningParts.join('') || null,
          usage,
          tps,
          stopped,
          toolCalls: trace,
          rounds,
          messages: working,
          toolLoopExceeded: false,
          result: lastResult,
          elapsedMs: lastResult.elapsedMs,
          firstTokenMs: lastResult.firstTokenMs,
          serverDone: lastResult.serverDone
        };
      }

      working.push({
        role: 'assistant',
        content: lastResult.content || null,
        tool_calls: calls
      });

      for (const tc of calls) {
        const fn = (tc && tc.function) || {};
        const name = fn.name || (tc && tc.name) || '';
        const id = (tc && tc.id) || ('call-' + round + '-' + (trace.length + 1));
        const parsed = parseToolArguments(fn.arguments !== undefined ? fn.arguments : tc.arguments);
        if (!parsed.ok) {
          const text = `Error: invalid JSON arguments for ${name}: ${parsed.error}`;
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args: null, approved: false, error: parsed.error, result: text };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* ignore */ }
          }
          continue;
        }
        const args = parsed.args;
        let decision = 'once';
        if (typeof approve === 'function') {
          decision = await approve({ id, name, args, toolCall: tc });
        }
        decision = decision || 'once';
        if (decision === 'deny') {
          const text = 'Tool call denied by the user.';
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args, approved: false, decision: 'deny', result: text };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* ignore */ }
          }
          continue;
        }
        try {
          if (typeof callTool !== 'function') throw new Error('No tool executor configured');
          const out = await callTool(name, args);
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
            try { await onToolResult(item); } catch (_) { /* ignore */ }
          }
        } catch (e) {
          const text = `Tool error: ${e.message}`;
          working.push({ role: 'tool', tool_call_id: id, name, content: text });
          const item = { id, name, args, approved: true, decision, error: e.message, result: text, isError: true };
          trace.push(item);
          if (typeof onToolResult === 'function') {
            try { await onToolResult(item); } catch (_) { /* ignore */ }
          }
        }
      }
    }

    return {
      content: contentParts.join(''),
      reasoning: reasoningParts.join('') || null,
      usage,
      tps,
      stopped,
      toolCalls: trace,
      rounds,
      messages: working,
      toolLoopExceeded: true,
      result: lastResult,
      elapsedMs: lastResult && lastResult.elapsedMs,
      firstTokenMs: lastResult && lastResult.firstTokenMs
    };
  }

  return { runToolLoop, normalizeToolResult, parseToolArguments };
})();

if (typeof window !== 'undefined') window.BMToolLoop = BMToolLoop;
if (typeof module !== 'undefined' && module.exports) module.exports = BMToolLoop;
