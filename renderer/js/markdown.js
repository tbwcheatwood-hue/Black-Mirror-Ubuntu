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

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeMarkdownUrl(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch (_) {
    return null;
  }
}

function createSafeRenderer(markedLib) {
  const renderer = new markedLib.Renderer();
  renderer.html = function ({ text }) {
    return escapeHtml(text || '');
  };
  renderer.link = function (token) {
    const label = token.autolink
      ? escapeHtml(token.text || '')
      : (this.parser && token.tokens
        ? this.parser.parseInline(token.tokens)
        : escapeHtml(token.text || ''));
    const href = sanitizeMarkdownUrl(token.href);
    if (!href) return label;
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
    return `<a href="${escapeHtml(href)}"${title} target="_blank" rel="noopener noreferrer">${label}</a>`;
  };
  renderer.image = function (token) {
    const alt = escapeHtml(token.text || '');
    const src = sanitizeMarkdownUrl(token.href);
    if (!src) return alt;
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : '';
    return `<img src="${escapeHtml(src)}" alt="${alt}"${title}>`;
  };
  return renderer;
}

function resolveMarked(markedLib) {
  if (markedLib) return markedLib;
  if (typeof marked !== 'undefined') return marked;
  if (typeof require === 'function') {
    try { return require('marked').marked; } catch (_) { /* ignore */ }
  }
  return null;
}

/**
 * Render Markdown to HTML with raw HTML escaped and only http(s) links/images.
 * Returns trusted HTML; the DOM still applies an allowlist pass before display.
 */
function renderMarkdownHtml(text, markedLib) {
  const lib = resolveMarked(markedLib);
  const input = String(text || '');
  if (!lib) return escapeHtml(input);
  try {
    return lib.parse(input, { breaks: true, gfm: true, renderer: createSafeRenderer(lib) });
  } catch (_) {
    return escapeHtml(input);
  }
}

const SANITIZE_TAGS = new Set([
  'P', 'BR', 'HR', 'STRONG', 'EM', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE',
  'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'IMG', 'INPUT'
]);

function sanitizeRenderedTree(root) {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const tag = el.tagName.toUpperCase();
    if (!SANITIZE_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes || [])) {
      const name = attr.name.toLowerCase();
      let keep = false;
      if (tag === 'A') keep = ['href', 'title', 'target', 'rel'].includes(name);
      else if (tag === 'IMG') keep = ['src', 'alt', 'title'].includes(name);
      else if (tag === 'INPUT') keep = ['type', 'checked', 'disabled'].includes(name);
      else if (tag === 'CODE' || tag === 'PRE') keep = name === 'class' && /^language-[\w+-]+$/.test(attr.value);
      else if (tag === 'OL') keep = name === 'start' && /^\d+$/.test(attr.value);
      else if (tag === 'TH' || tag === 'TD') keep = name === 'align' && /^(left|center|right)$/.test(attr.value);
      if (!keep) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'src') {
        const safeUrl = sanitizeMarkdownUrl(attr.value);
        if (!safeUrl) el.removeAttribute(attr.name);
        else el.setAttribute(attr.name, safeUrl);
      }
    }
    if (tag === 'A') {
      if (el.hasAttribute('href')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      } else {
        el.removeAttribute('target');
        el.removeAttribute('rel');
      }
    } else if (tag === 'IMG') {
      if (!el.hasAttribute('src')) el.remove();
    } else if (tag === 'INPUT') {
      el.setAttribute('type', 'checkbox');
      el.setAttribute('disabled', '');
    }
  }
}

function wrapCodeBlock(pre, doc) {
  const d = doc || document;
  const code = pre.querySelector('code');
  const lang = (code && code.className.match(/language-([\w+-]+)/) || [])[1] || '';
  const wrap = d.createElement('div');
  wrap.className = 'code-block';
  const btn = d.createElement('button');
  btn.className = 'code-copy';
  btn.textContent = 'copy';
  btn.addEventListener('click', () => {
    const text = code ? code.textContent : pre.textContent;
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
    Promise.resolve(navigator.clipboard.writeText(text)).then(() => {
      btn.textContent = 'copied';
      setTimeout(() => { btn.textContent = 'copy'; }, 1200);
    }).catch(() => { btn.textContent = 'copy'; });
  });
  if (lang) {
    const tag = d.createElement('span');
    tag.className = 'code-lang small dim';
    tag.textContent = lang;
    tag.style.cssText = 'position:absolute;top:8px;left:12px;';
    wrap.appendChild(tag);
  }
  // Put the wrapper in the tree first, then move pre inside it.
  pre.replaceWith(wrap);
  wrap.appendChild(pre);
  wrap.appendChild(btn);
  return wrap;
}

const BMMarkdown = {
  parseThinking,

  render(text) {
    const raw = renderMarkdownHtml(text || '');
    const tpl = document.createElement('template');
    tpl.innerHTML = raw;
    // Sanitize before highlighting: highlight.js adds trusted spans/classes.
    sanitizeRenderedTree(tpl.content);
    // highlight code fences
    if (window.hljs) {
      tpl.content.querySelectorAll('pre code').forEach(block => {
        try { hljs.highlightElement(block); } catch (_) { /* ignore */ }
      });
    }
    // wrap pre in a container with a copy button
    tpl.content.querySelectorAll('pre').forEach(pre => wrapCodeBlock(pre, document));
    return tpl.content;
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    BMMarkdown,
    parseThinking,
    escapeHtml,
    sanitizeMarkdownUrl,
    renderMarkdownHtml,
    sanitizeRenderedTree,
    wrapCodeBlock
  };
}
