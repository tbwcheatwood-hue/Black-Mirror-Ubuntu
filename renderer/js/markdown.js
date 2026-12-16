'use strict';
/* Markdown rendering with syntax highlighting + copy buttons + thinking parsing. */

/**
 * Split raw assistant text into normal content and reasoning blocks.
 * Supports <think>…</think>, <thinking>…</thinking> and
 * <|thought|>…<|/thought|> (plus </|thought|> / </think> styles), including
 * unclosed blocks (treated as reasoning to the end of the message).
 * An explicit reasoning field (e.g. reasoning_content from the engine) is
 * merged into the reasoning text without touching normal content.
 *
 * Pure function (no DOM) so it is unit-testable from Node.
 */
function parseThinking(text, extraReasoning) {
  const input = String(text || '');
  const segments = [];
  let content = '';
  let reasoning = '';
  let pos = 0;
  let blocks = 0;

  function push(type, value) {
    if (!value) return;
    if (type === 'thinking' && reasoning && !reasoning.endsWith('\n')) reasoning += '\n';
    segments.push({ type, text: value });
    if (type === 'thinking') reasoning += value;
    else content += value;
  }

  while (pos < input.length) {
    const openRe = /<\s*(think|thinking)\s*>|<\|\s*(thought|thinking)\s*\|>/ig;
    openRe.lastIndex = pos;
    const m = openRe.exec(input);
    if (!m) {
      push('content', input.slice(pos));
      break;
    }
    if (m.index > pos) push('content', input.slice(pos, m.index));
    const openTag = m[0];
    const label = (m[1] || m[2] || 'think').toLowerCase();
    let closeRe;
    if (m[1]) {
      closeRe = new RegExp(`<\\/\\s*${label}\\s*>`, 'ig');
    } else {
      closeRe = new RegExp(`<\\|\\s*\\/?\\s*${label}\\s*\\|>|<\\/\\s*\\|?\\s*${label}\\s*\\|?\\s*>`, 'ig');
    }
    closeRe.lastIndex = openRe.lastIndex;
    const c = closeRe.exec(input);
    blocks++;
    if (!c) {
      push('thinking', input.slice(openRe.lastIndex));
      pos = input.length;
      break;
    }
    push('thinking', input.slice(openRe.lastIndex, c.index));
    pos = closeRe.lastIndex;
    // Guard against a zero-length match loop on malformed markup.
    if (pos <= m.index) pos = m.index + openTag.length;
  }

  if (extraReasoning != null && String(extraReasoning).trim()) {
    const extra = String(extraReasoning);
    if (reasoning.trim()) {
      if (!/\n\s*$/.test(reasoning)) reasoning += '\n';
      reasoning += extra;
    } else {
      reasoning = extra;
    }
  }

  return {
    content,
    reasoning: reasoning || null,
    segments,
    hasThinking: !!reasoning || blocks > 0,
    blocks
  };
}

const BMMarkdown = {
  parseThinking,

  render(text) {
    const raw = marked.parse(text || '', { breaks: true, gfm: true });
    const tpl = document.createElement('template');
    tpl.innerHTML = raw;
    // highlight code fences
    if (window.hljs) {
      tpl.content.querySelectorAll('pre code').forEach(block => {
        try { hljs.highlightElement(block); } catch (_) { /* ignore */ }
      });
    }
    // wrap pre in a container with a copy button
    tpl.content.querySelectorAll('pre').forEach(pre => {
      const code = pre.querySelector('code');
      const lang = (code && code.className.match(/language-([\w-]+)/) || [])[1] || '';
      const wrap = document.createElement('div');
      wrap.className = 'code-block';
      const btn = document.createElement('button');
      btn.className = 'code-copy';
      btn.textContent = 'copy';
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(code ? code.textContent : pre.textContent).then(() => {
          btn.textContent = 'copied';
          setTimeout(() => { btn.textContent = 'copy'; }, 1200);
        });
      });
      if (lang) {
        const tag = document.createElement('span');
        tag.className = 'code-lang small dim';
        tag.textContent = lang;
        tag.style.cssText = 'position:absolute;top:8px;left:12px;';
        wrap.appendChild(tag);
      }
      wrap.appendChild(pre);
      wrap.appendChild(btn);
      pre.replaceWith(wrap);
    });
    // sanitize: drop script/iframe/event handlers
    tpl.content.querySelectorAll('script,iframe,object,embed,link,style').forEach(n => n.remove());
    tpl.content.querySelectorAll('*').forEach(n => {
      for (const attr of [...n.attributes || []]) {
        if (/^on/i.test(attr.name)) n.removeAttribute(attr.name);
        if (attr.name === 'href' && /^\s*javascript:/i.test(attr.value)) n.removeAttribute(attr.name);
      }
    });
    return tpl.content;
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { BMMarkdown, parseThinking };
}
