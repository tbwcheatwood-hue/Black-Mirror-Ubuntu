'use strict';
/**
 * Context-window budget estimation (renderer + Node tests).
 *
 * No model tokenizer is bundled, so token counts are deliberately labelled
 * estimates: ~4 characters per token, plus small per-message framing overhead.
 * Image attachments use a fixed estimate because vision token counts are
 * model-specific.
 */
const ContextBudget = (() => {
  const CHARS_PER_TOKEN = 4;
  const IMAGE_TOKENS_DEFAULT = 1024;
  const MESSAGE_OVERHEAD = 4;

  function toText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.map(part => {
        if (!part) return '';
        if (typeof part === 'string') return part;
        if (part.type === 'text') return part.text || '';
        if (part.type === 'image_url' || part.type === 'image') return '[image]';
        return JSON.stringify(part);
      }).join('');
    }
    try { return JSON.stringify(value); } catch (_) { return String(value); }
  }

  function safeRatio(ratio) {
    const r = Number(ratio);
    return Number.isFinite(r) && r > 0 ? r : 1;
  }

  function estimateTokens(value, ratio = 1) {
    const text = toText(value);
    if (!text) return 0;
    return Math.ceil((text.length / CHARS_PER_TOKEN) * safeRatio(ratio));
  }

  function attachmentTokens(a, imageTokens = IMAGE_TOKENS_DEFAULT, ratio = 1) {
    if (!a) return 0;
    if (a.kind === 'image') return Number.isFinite(a.tokens) ? Number(a.tokens) : imageTokens;
    const header = 4 + estimateTokens(a.name || 'attachment', ratio);
    return header + estimateTokens(a.content || '', ratio);
  }

  function messageTokens(m, imageTokens = IMAGE_TOKENS_DEFAULT, ratio = 1) {
    if (!m) return 0;
    let total = MESSAGE_OVERHEAD + estimateTokens(m.role || '', ratio);
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part) continue;
        if (part.type === 'text') total += estimateTokens(part.text || '', ratio);
        else if (part.type === 'image_url' || part.type === 'image') total += imageTokens;
        else total += estimateTokens(part, ratio);
      }
    } else {
      total += estimateTokens(m.content || '', ratio);
    }
    if (Array.isArray(m.attachments)) {
      for (const a of m.attachments) total += attachmentTokens(a, imageTokens, ratio);
    }
    const toolCalls = Array.isArray(m.toolCalls) && m.toolCalls.length
      ? m.toolCalls
      : (Array.isArray(m.tool_calls) && m.tool_calls.length ? m.tool_calls : null);
    if (toolCalls) {
      total += estimateTokens(JSON.stringify(toolCalls), ratio);
    }
    return total;
  }

  /**
   * @param {object} opts
   * @param {string} opts.systemPrompt
   * @param {Array} opts.messages active conversation history
   * @param {Array} opts.attachments pending composer attachments
   * @param {Array} opts.tools OpenAI-format tool schemas
   * @param {number} opts.contextLength active -c limit
   * @param {number} [opts.maxOutputTokens] desired output reserve
   * @returns breakdown + levels ('ok' | 'warn' | 'over' | 'unknown')
   */
  function computeContextBudget(opts = {}) {
    const limit = Math.max(0, Number(opts.contextLength) || 0);
    const imageTokens = Number(opts.imageTokens) || IMAGE_TOKENS_DEFAULT;
    const ratio = safeRatio(opts.calibrationRatio);
    const systemBase = estimateTokens(opts.systemPrompt || '', ratio);
    const system = systemBase > 0 ? systemBase + MESSAGE_OVERHEAD : 0;

    let history = 0;
    const perMessage = [];
    for (const m of (Array.isArray(opts.messages) ? opts.messages : [])) {
      const n = messageTokens(m, imageTokens, ratio);
      history += n;
      perMessage.push(n);
    }

    let pending = 0;
    const pendingBreakdown = [];
    for (const a of (Array.isArray(opts.attachments) ? opts.attachments : [])) {
      const n = attachmentTokens(a, imageTokens, ratio);
      pending += n;
      pendingBreakdown.push(n);
    }

    const tools = Array.isArray(opts.tools) && opts.tools.length
      ? estimateTokens(JSON.stringify(opts.tools), ratio)
      : 0;
    const reserve = opts.reserveTokens != null
      ? Math.max(0, Number(opts.reserveTokens) || 0)
      : Math.max(0, Number(opts.maxOutputTokens) || 0);

    const used = system + history + pending + tools;
    const totalWithReserve = used + reserve;
    const percent = limit > 0 ? Math.round((used / limit) * 100) : 0;
    const projectedPercent = limit > 0 ? Math.round((totalWithReserve / limit) * 100) : 0;
    const remaining = limit > 0 ? limit - used : null;

    let level = 'unknown';
    if (limit > 0) {
      if (used > limit || totalWithReserve > limit) level = 'over';
      else if (percent >= 80 || projectedPercent >= 95) level = 'warn';
      else level = 'ok';
    }

    const warnings = [];
    if (level === 'over') warnings.push('Context budget exceeded — reduce history, attachments, or output length.');
    else if (level === 'warn') warnings.push('Context budget is nearly full.');
    if (level !== 'unknown' && reserve > 0 && percent <= 100 && projectedPercent > 100) {
      warnings.push('History fits, but the output reserve pushes past the context limit.');
    }

    return {
      estimateOnly: true,
      limit,
      used,
      system,
      history,
      attachments: pending,
      tools,
      reserve,
      totalWithReserve,
      remaining,
      percent,
      projectedPercent,
      level,
      fits: limit > 0 ? totalWithReserve <= limit : null,
      warnings,
      breakdown: {
        system,
        history,
        attachments: pending,
        tools,
        reserve
      },
      perMessage,
      pendingBreakdown
    };
  }

  return {
    CHARS_PER_TOKEN,
    IMAGE_TOKENS_DEFAULT,
    MESSAGE_OVERHEAD,
    estimateTokens,
    attachmentTokens,
    messageTokens,
    computeContextBudget
  };
})();

if (typeof window !== 'undefined') window.ContextBudget = ContextBudget;
if (typeof module !== 'undefined' && module.exports) module.exports = ContextBudget;
