'use strict';
/**
 * OpenAI-compatible streaming client (runs in the renderer, talks directly
 * to the local inference server — the app never proxies model traffic).
 *
 * Features: SSE parsing, abort (stop generation), thinking/reasoning channel
 * separation (llama.cpp `reasoning_content`, Ollama `reasoning`, <think> tags),
 * token usage from the final chunk, first-token latency, wall-clock tok/s.
 *
 * Environment-agnostic: also loadable from Node for unit tests.
 */
class StreamClient {
  /**
   * @param {object} opts { baseUrl, model, messages, params (sampling),
   *   signal (AbortSignal), onDelta(text), onReasoning(text), onUsage(usage),
   *   fetchImpl }
   * @returns {Promise<{content, reasoning, usage, firstTokenMs, elapsedMs, tps, stopped}>}
   */
  static async chat(opts) {
    const fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!fetchImpl) throw new Error('No fetch implementation available');
    const started = Date.now();
    let firstTokenAt = null;
    let content = '';
    let reasoning = '';
    let usage = null;
    let stopped = false;
    let serverDone = false;
    let finishReason = null;
    const toolCallMap = new Map();
    const mergeToolCall = (tc) => {
      if (!tc || typeof tc !== 'object') return;
      const idx = Number.isInteger(tc.index)
        ? tc.index
        : (tc.index != null && !Number.isNaN(Number(tc.index)) ? Number(tc.index) : toolCallMap.size);
      let cur = toolCallMap.get(idx);
      if (!cur) {
        cur = { id: null, type: 'function', function: { name: '', arguments: '' } };
        toolCallMap.set(idx, cur);
      }
      if (tc.id && !cur.id) cur.id = String(tc.id);
      if (tc.type) cur.type = tc.type;
      const fn = tc.function || {};
      if (fn.name) cur.function.name += String(fn.name);
      if (fn.arguments !== undefined && fn.arguments !== null) {
        cur.function.arguments += typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
      }
      if (!fn.name && tc.name) cur.function.name += String(tc.name);
      if (fn.arguments === undefined && tc.arguments !== undefined && tc.arguments !== null) {
        cur.function.arguments += typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments);
      }
    };

    const thinking = opts.thinking
      || (opts.params && opts.params.thinkingMode)
      || 'auto';
    const family = opts.engineFamily || null;
    const body = {
      model: opts.model || 'default',
      messages: opts.messages || [],
      stream: true,
      ...buildSampling(opts.params)
    };
    Object.assign(body, buildStructuredOutput(opts));
    // Thinking tri-state: 'on' requests reasoning; 'off' EXPLICITLY disables
    // it. Only send fields the selected engine family understands: strict
    // OpenAI-compatible servers (LM Studio, Lemonade) reject unknown fields
    // such as chat_template_kwargs or reasoning_budget with HTTP 400.
    // llama.cpp streams include usage only when explicitly requested.
    if (family === 'llama.cpp' || family === 'lmstudio') body.stream_options = { include_usage: true };
    if (Array.isArray(opts.tools) && opts.tools.length) {
      body.tools = opts.tools;
      if (opts.toolChoice !== undefined) body.tool_choice = opts.toolChoice;
    } else if (opts.toolChoice !== undefined) {
      body.tool_choice = opts.toolChoice;
    }
    if (thinking === 'on') {
      if (family === 'llama.cpp') {
        body.think = true;
        body.chat_template_kwargs = { enable_thinking: true };
      } else if (family === 'ollama') {
        body.think = true;
      } else if (family === 'lmstudio') {
        // LM Studio 0.4.8+ maps reasoning_effort on /v1/chat/completions.
        // Use 'high' because some models (Qwen4) reject 'medium'.
        body.reasoning_effort = 'high';
      }
    } else if (thinking === 'off') {
      if (family === 'llama.cpp') {
        body.think = false;
        body.chat_template_kwargs = { enable_thinking: false };
        // llama.cpp: zero reasoning budget forces end-thinking for templates
        // that still open a think block when kwargs are ignored.
        body.reasoning_budget = 0;
      } else if (family === 'ollama') {
        body.think = false;
      } else if (family === 'lmstudio') {
        body.reasoning_effort = 'none';
      }
    }

    const idleTimeoutMs = Number(opts.idleTimeoutMs) > 0 ? Number(opts.idleTimeoutMs) : 180000;
    const requestController = new AbortController();
    const externalSignal = opts.signal || null;
    let timedOut = false;
    let idleTimer = null;
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        try { requestController.abort(); } catch (_) { /* ignore */ }
      }, idleTimeoutMs);
      if (idleTimer.unref) idleTimer.unref();
    };
    const onExternalAbort = () => {
      try { requestController.abort(); } catch (_) { /* ignore */ }
    };
    if (externalSignal) {
      if (externalSignal.aborted) requestController.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let reader = null;
    try {
      armIdleTimer();
      const res = await fetchImpl(`${opts.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(opts.apiKey) },
        body: JSON.stringify(body),
        signal: requestController.signal
      });

      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try { detail += ' — ' + (await res.text()).slice(0, 300); } catch (_) { /* ignore */ }
        throw new Error(`Inference request failed: ${detail}`);
      }
      if (!res.body) throw new Error('Streaming not supported by this response');

    // <think> tag state (some models emit raw DeepSeek-style tags)
      let inThink = false;
      let sawThinkClose = false;
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdleTimer();
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { serverDone = true; continue; }
          let j;
          try { j = JSON.parse(payload); } catch (_) { continue; }
          if (j.usage) usage = normalizeUsage(j.usage);
          if (j.error) throw new Error(j.error.message || 'engine error');
          const choice = (j.choices && j.choices[0]) || {};
          const delta = choice.delta || {};
          if (choice.finish_reason) finishReason = choice.finish_reason;
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
            if (firstTokenAt === null) firstTokenAt = Date.now();
            for (const tc of delta.tool_calls) mergeToolCall(tc);
          }
          if (Array.isArray(choice.message && choice.message.tool_calls)) {
            for (const tc of choice.message.tool_calls) mergeToolCall(tc);
          }
          // Legacy single function_call shape (older OpenAI-compatible servers).
          if (delta.function_call) {
            if (firstTokenAt === null) firstTokenAt = Date.now();
            mergeToolCall({ index: 0, type: 'function', function: delta.function_call });
          }
          if (choice.message && choice.message.function_call) {
            mergeToolCall({ index: 0, type: 'function', function: choice.message.function_call });
          }
          // reasoning channel: llama.cpp deepseek format / ollama
          const rChunk = delta.reasoning_content !== undefined ? delta.reasoning_content
            : (delta.reasoning !== undefined ? delta.reasoning : null);
          if (rChunk) {
            if (firstTokenAt === null) firstTokenAt = Date.now();
            reasoning += rChunk;
            if (opts.onReasoning) opts.onReasoning(rChunk);
          }
          if (typeof delta.content === 'string' && delta.content.length) {
            let text = delta.content;
            // strip <think>…</think> when the engine didn't separate it
            while (text.length) {
              if (inThink) {
                const close = text.indexOf('</think>');
                if (close >= 0) {
                  inThink = false; sawThinkClose = true;
                  const seg = text.slice(0, close);
                  if (seg) {
                    if (firstTokenAt === null) firstTokenAt = Date.now();
                    reasoning += seg; if (opts.onReasoning) opts.onReasoning(seg);
                  }
                  text = text.slice(close + 8);
                }
                else {
                  if (firstTokenAt === null) firstTokenAt = Date.now();
                  reasoning += text; if (opts.onReasoning) opts.onReasoning(text); text = '';
                }
              } else {
                const open = text.indexOf('<think>');
                if (open >= 0) {
                  if (open > 0) {
                    if (firstTokenAt === null) firstTokenAt = Date.now();
                    content += text.slice(0, open); if (opts.onDelta) opts.onDelta(text.slice(0, open));
                  }
                  inThink = true;
                  text = text.slice(open + 7);
                } else {
                  content += text;
                  if (firstTokenAt === null) firstTokenAt = Date.now();
                  if (opts.onDelta) opts.onDelta(text);
                  text = '';
                }
              }
            }
          }
        }
      }
    } catch (e) {
      if (timedOut) {
        throw new Error(`No response from the engine for ${Math.round(idleTimeoutMs / 1000)}s. The model engine may have stopped or run out of memory. Reload the model in the engine and try again.`);
      }
      if (externalSignal && externalSignal.aborted) stopped = true;
      else if (e && (e.name === 'AbortError')) stopped = true;
      else throw e;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      try { if (reader) await reader.cancel(); } catch (_) { /* stream already closed */ }
    }
    const elapsedMs = Date.now() - started;
    usage = normalizeUsage(usage);
    // Prefer measured completion_tokens. Do not invent counts from character length.
    // When reasoning_tokens is reported separately and completion excludes it,
    // use the larger of completion vs (completion + reasoning) only if both present
    // and completion already includes reasoning (typical llama.cpp): use completion once.
    const genTokens = usage && Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens
      : null;
    // Prefer generation window (first token → end); fall back to full elapsed.
    // Clamp to at least 1ms so instantaneous mock streams still yield a finite tps.
    const rawGenMs = firstTokenAt ? (Date.now() - firstTokenAt) : elapsedMs;
    const genElapsedMs = Math.max(rawGenMs > 0 ? rawGenMs : elapsedMs, 1);
    const toolCalls = [...toolCallMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({
        id: tc.id || null,
        type: tc.type || 'function',
        function: {
          name: tc.function && tc.function.name ? String(tc.function.name) : '',
          arguments: tc.function && tc.function.arguments != null
            ? String(tc.function.arguments)
            : ''
        }
      }))
      .filter(tc => tc.function.name);
    return {
      content,
      reasoning: reasoning || null,
      usage,
      firstTokenMs: firstTokenAt ? firstTokenAt - started : null,
      elapsedMs,
      tps: genTokens != null ? genTokens / (genElapsedMs / 1000) : null,
      stopped,
      serverDone,
      finishReason,
      toolCalls,
      thinkingMode: thinking
    };
  }

  /** Non-streaming helper (benchmarks, connection tests). */
  static async complete(opts) {
    const fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    const body = { model: opts.model || 'default', messages: opts.messages || [], stream: false, ...buildSampling(opts.params) };
    Object.assign(body, buildStructuredOutput(opts));
    if (Array.isArray(opts.tools) && opts.tools.length) {
      body.tools = opts.tools;
      if (opts.toolChoice !== undefined) body.tool_choice = opts.toolChoice;
    }
    const res = await fetchImpl(`${opts.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(opts.apiKey) },
      body: JSON.stringify(body),
      signal: opts.signal
    });
    if (!res.ok) throw new Error(`Request failed: HTTP ${res.status}`);
    return res.json();
  }
}

function authHeaders(apiKey) {
  const key = String(apiKey == null ? '' : apiKey).trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

function buildSampling(p) {
  const out = {};
  if (!p) return out;
  if (p.temperature !== undefined) out.temperature = p.temperature;
  if (p.topP !== undefined) out.top_p = p.topP;
  if (p.topK !== undefined) out.top_k = p.topK;
  if (p.repeatPenalty !== undefined) out.repeat_penalty = p.repeatPenalty;
  if (p.maxTokens !== undefined) out.max_tokens = p.maxTokens;
  return out;
}

/** Keep JSON-schema response names within the OpenAI-compatible character set. */
function sanitizeSchemaName(name) {
  const cleaned = String(name == null ? '' : name).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return cleaned || 'black_mirror_output';
}

/**
 * Build the structured-output fields for an OpenAI-compatible request body.
 *
 * - Raw GBNF grammar (llama.cpp) is sent as a top-level `grammar` field.
 * - JSON Schema is sent as OpenAI `response_format: { type: "json_schema",
 *   json_schema: { name, strict, schema } }`.
 * - `responseFormat: 'json_object'` is passed through for JSON mode servers.
 * Invalid JSON schema text is omitted so the request still reaches the server.
 */
function buildStructuredOutput(opts = {}) {
  const out = {};
  const rawGrammar = opts.grammar != null ? String(opts.grammar).trim() : '';
  if (rawGrammar) {
    out.grammar = rawGrammar;
    return out;
  }
  const rawSchema = opts.jsonSchema;
  if (rawSchema != null && rawSchema !== '') {
    let parsed = rawSchema;
    if (typeof rawSchema === 'string') {
      try { parsed = JSON.parse(rawSchema); } catch (_) { return out; }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.type === 'json_schema' && parsed.json_schema && typeof parsed.json_schema === 'object') {
        out.response_format = parsed;
        return out;
      }
      let name = opts.jsonSchemaName || opts.responseFormatName || opts.structuredName || null;
      let strict = opts.strict !== undefined ? !!opts.strict : true;
      let schema = parsed;
      if (parsed.schema && typeof parsed.schema === 'object' && !Array.isArray(parsed.schema)) {
        if (opts.strict === undefined && parsed.strict !== undefined) strict = !!parsed.strict;
        if (!name && parsed.name) name = parsed.name;
        schema = parsed.schema;
      }
      out.response_format = {
        type: 'json_schema',
        json_schema: {
          name: sanitizeSchemaName(name || 'black_mirror_output'),
          strict,
          schema
        }
      };
      return out;
    }
  }
  const rf = opts.responseFormat;
  if (!rf) return out;
  if (typeof rf === 'string') {
    const type = rf.trim();
    if (!type) return out;
    if (type === 'json_object') { out.response_format = { type: 'json_object' }; return out; }
    if (type.startsWith('{')) {
      try {
        const parsed = JSON.parse(type);
        return Object.assign(out, buildStructuredOutput({ ...opts, responseFormat: parsed, jsonSchema: null }));
      } catch (_) { return out; }
    }
    out.response_format = { type };
    return out;
  }
  if (typeof rf === 'object') {
    if (rf.type === 'json_schema') {
      if (rf.json_schema && typeof rf.json_schema === 'object') {
        out.response_format = rf;
        return out;
      }
      if (rf.schema && typeof rf.schema === 'object') {
        out.response_format = {
          type: 'json_schema',
          json_schema: {
            name: sanitizeSchemaName(rf.name || opts.jsonSchemaName || 'black_mirror_output'),
            strict: rf.strict !== undefined ? !!rf.strict : (opts.strict !== undefined ? !!opts.strict : true),
            schema: rf.schema
          }
        };
        return out;
      }
    }
    out.response_format = rf;
  }
  return out;
}

/**
 * Normalize measured metrics for one stream. Never invents token counts: when
 * the server did not report completion usage, token fields are null.
 */
function computeStreamMetrics(result = {}, context = {}) {
  const usage = normalizeUsage(result && result.usage);
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const firstTokenMs = num(result.firstTokenMs != null ? result.firstTokenMs : context.firstTokenMs);
  const elapsedMs = num(result.elapsedMs != null ? result.elapsedMs : context.elapsedMs);
  const promptTokens = usage ? usage.prompt_tokens : null;
  const completionTokens = usage ? usage.completion_tokens : null;
  let totalTokens = usage ? usage.total_tokens : null;
  if (totalTokens == null && (promptTokens != null || completionTokens != null)) {
    totalTokens = (promptTokens || 0) + (completionTokens || 0);
  }
  let tps = num(result.tps);
  if (tps == null && completionTokens != null) {
    let genMs = null;
    if (firstTokenMs != null && elapsedMs != null) genMs = Math.max(1, elapsedMs - firstTokenMs);
    else if (elapsedMs != null) genMs = Math.max(1, elapsedMs);
    if (genMs != null) tps = completionTokens / (genMs / 1000);
  }
  return {
    ttftMs: firstTokenMs,
    firstTokenMs,
    tps,
    totalTokens,
    promptTokens,
    completionTokens,
    elapsedMs,
    stopped: !!(result && result.stopped)
  };
}

/**
 * Coordinates two (or more) independent streams without letting one failure
 * or stop control cancel the other. Used by the Side-by-Side Model Arena and
 * unit-testable in Node via `chatFn` injection.
 */
function createArenaCoordinator(targets = [], opts = {}) {
  const chatFn = opts.chatFn || (o => StreamClient.chat(o));
  const now = opts.now || (() => Date.now());
  const entries = new Map();
  const controllers = new Map();
  const promises = [];
  const link = opts.signal || null;

  function abort(id) {
    const controller = controllers.get(String(id));
    if (controller) controller.abort();
  }
  function abortAll() {
    for (const controller of controllers.values()) controller.abort();
  }
  if (link && typeof link.addEventListener === 'function') {
    link.addEventListener('abort', abortAll, { once: true });
  }

  function start() {
    for (const target of (Array.isArray(targets) ? targets : [])) {
      const id = String(target && target.id != null ? target.id : entries.size);
      const controller = new AbortController();
      controllers.set(id, controller);
      const startedAt = now();
      let firstTokenAt = null;
      let liveChars = 0;
      const baseMetrics = () => {
        const elapsedMs = Math.max(0, now() - startedAt);
        const genMs = firstTokenAt != null ? Math.max(1, now() - firstTokenAt) : null;
        // Live rate is an estimate from streamed text (~4 chars per token);
        // final metrics use measured usage from the server.
        const approxTokens = liveChars > 0 ? Math.max(1, Math.round(liveChars / 4)) : 0;
        return {
          ttftMs: firstTokenAt != null ? firstTokenAt - startedAt : null,
          tps: null,
          liveTps: genMs != null && approxTokens > 0 ? approxTokens / (genMs / 1000) : null,
          totalTokens: null,
          promptTokens: null,
          completionTokens: null,
          elapsedMs,
          live: true,
          stopped: controller.signal.aborted
        };
      };
      const noteChunk = (text) => {
        liveChars += String(text == null ? '' : text).length;
        if (firstTokenAt == null) firstTokenAt = now();
      };
      const emitUpdate = () => {
        if (opts.onUpdate) opts.onUpdate(id, baseMetrics());
      };
      const userOnDelta = typeof target.onDelta === 'function' ? target.onDelta : null;
      const userOnReasoning = typeof target.onReasoning === 'function' ? target.onReasoning : null;
      const { id: _id, label: _label, onDelta: _d, onReasoning: _r, ...request } = target || {};
      const label = (target && (target.label || target.model)) || id;

      const promise = (async () => {
        try {
          const result = await chatFn({
            ...request,
            id,
            signal: controller.signal,
            onDelta: d => {
              noteChunk(d);
              emitUpdate();
              if (userOnDelta) userOnDelta(d);
            },
            onReasoning: d => {
              noteChunk(d);
              emitUpdate();
              if (userOnReasoning) userOnReasoning(d);
            }
          });
          if (!result) throw new Error('Empty stream result');
          const metrics = computeStreamMetrics(result, { startedAt, firstTokenAt });
          const entry = {
            id, label, ok: true, result, metrics, error: null,
            stopped: !!(result.stopped || controller.signal.aborted)
          };
          entries.set(id, entry);
          if (opts.onDone) opts.onDone(id, entry);
          return entry;
        } catch (e) {
          const aborted = !!(controller.signal.aborted || (e && e.name === 'AbortError'));
          const metrics = {
            ttftMs: firstTokenAt != null ? firstTokenAt - startedAt : null,
            tps: null,
            totalTokens: null,
            promptTokens: null,
            completionTokens: null,
            elapsedMs: Math.max(0, now() - startedAt),
            stopped: aborted
          };
          const entry = {
            id, label, ok: false, result: null, metrics,
            error: aborted ? 'Stopped' : (e && e.message ? e.message : String(e)),
            stopped: aborted
          };
          entries.set(id, entry);
          if (opts.onError && !aborted) opts.onError(id, e, entry);
          // Always signal completion so UIs finalize failed/stopped panes.
          if (opts.onDone) opts.onDone(id, entry);
          return entry;
        }
      })();
      promises.push(promise);
    }
    return Promise.all(promises);
  }

  return { start, abort, abortAll, entries, controllers };
}


/** Coerce usage fields; never invent zeros for missing measurements. */
function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const prompt = num(u.prompt_tokens);
  const completion = num(u.completion_tokens);
  const reasoning = num(u.reasoning_tokens != null ? u.reasoning_tokens : u.reasoning_completion_tokens);
  const total = num(u.total_tokens);
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    reasoning_tokens: reasoning,
    total_tokens: total
  };
  // Drop the object entirely if every field is unavailable.
  if (prompt == null && completion == null && reasoning == null && total == null) return null;
  return out;
}

/**
 * Frame scheduler used by streaming and log-tail renderers. Browser builds
 * use requestAnimationFrame; Node tests can inject a deterministic scheduler.
 */
function createFrameScheduler(opts = {}) {
  const request = opts.requestFrame || (typeof requestAnimationFrame === 'function'
    ? cb => requestAnimationFrame(cb)
    : cb => setTimeout(() => cb(Date.now()), 16));
  const cancel = opts.cancelFrame || (typeof cancelAnimationFrame === 'function'
    ? id => cancelAnimationFrame(id)
    : id => clearTimeout(id));
  return { request, cancel };
}

/**
 * Coalesces high-frequency token deltas into at most one render per frame.
 * The minimum interval keeps a 100+ tok/s stream near 30 fps instead of
 * forcing a Markdown parse for every token. A max delay guarantees visible
 * progress even when frames are scarce.
 */
class StreamBatcher {
  constructor(opts = {}) {
    this.onFlush = opts.onFlush || (() => {});
    this.minIntervalMs = opts.minIntervalMs == null ? 33 : opts.minIntervalMs;
    this.maxDelayMs = opts.maxDelayMs == null ? 100 : opts.maxDelayMs;
    this._now = opts.now || (() => Date.now());
    const scheduler = createFrameScheduler(opts);
    this._requestFrame = scheduler.request;
    this._cancelFrame = scheduler.cancel;
    this._buffer = '';
    this._frame = null;
    this._lastFlush = -Infinity;
    this._firstPendingAt = null;
    this._disposed = false;
  }

  push(text) {
    if (text == null || text === '' || this._disposed) return;
    this._buffer += String(text);
    if (this._firstPendingAt === null) this._firstPendingAt = this._now();
    this._schedule();
  }

  _schedule() {
    if (this._frame !== null || this._disposed) return;
    this._frame = this._requestFrame(() => {
      this._frame = null;
      this._tick();
    });
  }

  _tick() {
    if (this._disposed) return;
    if (!this._buffer) return;
    const now = this._now();
    const sinceFlush = now - this._lastFlush;
    const pendingFor = this._firstPendingAt === null ? 0 : now - this._firstPendingAt;
    if (sinceFlush >= this.minIntervalMs || pendingFor >= this.maxDelayMs) {
      this.flush();
      return;
    }
    this._schedule();
  }

  flush() {
    if (!this._buffer) return '';
    const text = this._buffer;
    this._buffer = '';
    this._firstPendingAt = null;
    this._lastFlush = this._now();
    this.onFlush(text);
    return text;
  }

  flushNow() {
    if (this._frame !== null) {
      this._cancelFrame(this._frame);
      this._frame = null;
    }
    return this.flush();
  }

  get pending() { return this._buffer; }

  dispose() {
    this._disposed = true;
    if (this._frame !== null) {
      this._cancelFrame(this._frame);
      this._frame = null;
    }
    this._buffer = '';
    this._firstPendingAt = null;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    StreamClient,
    normalizeUsage,
    buildSampling,
    buildStructuredOutput,
    computeStreamMetrics,
    createArenaCoordinator,
    sanitizeSchemaName,
    StreamBatcher,
    createFrameScheduler
  };
}
