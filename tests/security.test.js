'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { marked } = require('marked');

const { renderMarkdownHtml, sanitizeMarkdownUrl, wrapCodeBlock } = require('../renderer/js/markdown');
const {
  APP_CSP,
  isAllowedExternalUrl,
  isAppEntryUrl,
  isTrustedIpcEvent,
  validateIpcArgs,
  attachNavigationGuards
} = require('../main/core/security');
const {
  createRpcResponder,
  validateRpcRequest,
  sanitizeRpcError,
  isAllowedRpcOrigin
} = require('../main/web/rpc');

const ROOT = path.join(__dirname, '..');
const APP_ENTRY = path.join(ROOT, 'renderer', 'index.html');
const APP_URL = pathToFileURL(APP_ENTRY).href;
const OTHER_FILE_URL = pathToFileURL(path.join(ROOT, 'renderer', 'other.html')).href;

describe('Markdown sanitization (regression)', () => {
  test('escapes raw HTML instead of inserting it into the DOM', () => {
    const html = renderMarkdownHtml('<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>', marked);
    assert.doesNotMatch(html, /<img\b/i);
    assert.doesNotMatch(html, /<script\b/i);
    assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
    assert.match(html, /&lt;img/);
    assert.match(html, /&lt;script&gt;/);
  });

  test('strips unsafe link and image protocols', () => {
    const html = renderMarkdownHtml(
      '[js](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=) [file](file:///etc/passwd) ![img](data:image/svg+xml;base64,PHN2Zz4=)',
      marked
    );
    assert.doesNotMatch(html, /(?:href|src)\s*=\s*"(?:javascript|data|file|vbscript):/i);
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /file:\/\/\//i);
    assert.doesNotMatch(html, /<img\b/i);
    assert.match(html, /<p>js data file img<\/p>/);
  });

  test('keeps safe http(s) links and images with hardened attributes', () => {
    const html = renderMarkdownHtml(
      '[docs](https://example.com/a?x=1&y=2 "T&D") ![pic](https://example.com/i.png "P")',
      marked
    );
    assert.match(html, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
    assert.match(html, /title="T&amp;D"/);
    assert.match(html, /target="_blank"/);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.match(html, /<img src="https:\/\/example\.com\/i\.png" alt="pic" title="P">/);
  });

  test('URL sanitizer allows only http(s)', () => {
    assert.equal(sanitizeMarkdownUrl('https://example.com/x'), 'https://example.com/x');
    assert.equal(sanitizeMarkdownUrl('http://example.com/'), 'http://example.com/');
    assert.equal(sanitizeMarkdownUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeMarkdownUrl('JaVaScRiPt:alert(1)'), null);
    assert.equal(sanitizeMarkdownUrl('data:text/html,hi'), null);
    assert.equal(sanitizeMarkdownUrl('file:///etc/passwd'), null);
    assert.equal(sanitizeMarkdownUrl('java\nscript:alert(1)'), null);
    assert.equal(sanitizeMarkdownUrl('//example.com/x'), null);
  });

  test('streamed Markdown cannot inject inline handlers or unsafe URLs', () => {
    const html = renderMarkdownHtml(
      '![x](https://example.com/a.png" onerror="alert(1)) [y](javascript:alert(1)) <img src=x onerror=alert(1)>',
      marked
    );
    assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /<img[^>]*onerror/i);
  });

  test('code blocks are wrapped without inserting a parent into itself', () => {
    class FakeElement {
      constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.className = '';
        this.textContent = '';
        this.style = {};
      }
      contains(node) {
        return this.children.some(child => child === node || child.contains(node));
      }
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) {
          this.children.splice(i, 1);
          child.parentNode = null;
        }
      }
      appendChild(child) {
        if (child === this || child.contains(this)) {
          throw new Error("Failed to execute 'appendChild' on 'Node': The new child element contains the parent.");
        }
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      replaceWith(node) {
        const parent = this.parentNode;
        if (!parent) return;
        if (node === parent || node.contains(parent)) {
          throw new Error("Failed to execute 'replaceWith' on 'Element': The new child element contains the parent.");
        }
        const i = parent.children.indexOf(this);
        if (node.parentNode) node.parentNode.removeChild(node);
        this.parentNode = null;
        node.parentNode = parent;
        parent.children[i] = node;
      }
      querySelector(selector) {
        const tag = selector.toUpperCase();
        for (const child of this.children) {
          if (child.tagName === tag) return child;
          const found = child.querySelector(selector);
          if (found) return found;
        }
        return null;
      }
      addEventListener() {}
    }
    const doc = { createElement: tag => new FakeElement(tag) };
    const container = new FakeElement('div');
    const pre = new FakeElement('pre');
    const code = new FakeElement('code');
    code.className = 'language-js';
    pre.appendChild(code);
    container.appendChild(pre);

    const wrap = wrapCodeBlock(pre, doc);
    assert.equal(container.children.length, 1);
    assert.equal(container.children[0], wrap);
    assert.equal(wrap.className, 'code-block');
    assert.deepEqual(wrap.children.map(c => c.tagName), ['SPAN', 'PRE', 'BUTTON']);
    assert.equal(wrap.children[0].textContent, 'js');
    assert.equal(pre.parentNode, wrap);
    assert.equal(wrap.children[2].className, 'code-copy');
    assert.equal(wrap.children[2].textContent, 'copy');
  });
});

describe('Electron navigation and IPC guards (regression)', () => {
  test('allows only http(s) external URLs and the exact app entry page', () => {
    assert.equal(isAllowedExternalUrl('https://example.com/x'), true);
    assert.equal(isAllowedExternalUrl('http://example.com/'), true);
    assert.equal(isAllowedExternalUrl('javascript:alert(1)'), false);
    assert.equal(isAllowedExternalUrl('file:///etc/passwd'), false);
    assert.equal(isAllowedExternalUrl('data:text/html,hi'), false);
    assert.equal(isAllowedExternalUrl('mailto:user@example.com'), false);
    assert.equal(isAllowedExternalUrl('not a url'), false);

    assert.equal(isAppEntryUrl(APP_URL, APP_ENTRY), true);
    assert.equal(isAppEntryUrl(OTHER_FILE_URL, APP_ENTRY), false);
    assert.equal(isAppEntryUrl('file:///etc/passwd', APP_ENTRY), false);
    assert.equal(isAppEntryUrl('https://example.com/', APP_ENTRY), false);
    assert.equal(isAppEntryUrl('about:blank', APP_ENTRY), false);
  });

  test('navigation guards block foreign/unsafe navigation and open only http(s) links externally', () => {
    const handlers = {};
    let openHandler = null;
    const opened = [];
    const shell = { openExternal: url => { opened.push(url); return Promise.resolve(); } };
    const webContents = {
      on: (name, fn) => { handlers[name] = fn; },
      setWindowOpenHandler: fn => { openHandler = fn; }
    };
    attachNavigationGuards(webContents, shell, APP_ENTRY);
    assert.ok(handlers['will-navigate']);
    assert.ok(handlers['will-redirect']);
    assert.ok(openHandler);

    let prevented = false;
    const event = { preventDefault: () => { prevented = true; } };

    handlers['will-navigate'](event, APP_URL);
    assert.equal(prevented, false, 'app entry navigation stays allowed');
    assert.deepEqual(opened, []);

    handlers['will-navigate'](event, 'https://example.com/docs');
    assert.equal(prevented, true, 'external navigation leaves the app');
    assert.deepEqual(opened, ['https://example.com/docs']);

    prevented = false;
    handlers['will-navigate'](event, 'file:///etc/passwd');
    assert.equal(prevented, true);
    assert.deepEqual(opened, ['https://example.com/docs'], 'unsafe protocols do not open externally');

    prevented = false;
    handlers['will-redirect'](event, 'javascript:alert(1)');
    assert.equal(prevented, true);
    assert.deepEqual(opened, ['https://example.com/docs']);

    assert.deepEqual(openHandler({ url: 'https://example.com/new' }), { action: 'deny' });
    assert.deepEqual(openHandler({ url: 'file:///etc/passwd' }), { action: 'deny' });
    assert.deepEqual(opened, ['https://example.com/docs', 'https://example.com/new']);
  });

  test('IPC sender validation accepts only the app entry frame', () => {
    assert.equal(isTrustedIpcEvent({ senderFrame: { url: APP_URL } }, APP_ENTRY), true);
    assert.equal(isTrustedIpcEvent({ senderFrame: { url: 'https://evil.example/' } }, APP_ENTRY), false);
    assert.equal(isTrustedIpcEvent({ senderFrame: { url: 'about:blank' } }, APP_ENTRY), false);
    assert.equal(isTrustedIpcEvent({ senderFrame: { url: OTHER_FILE_URL } }, APP_ENTRY), false);
    assert.equal(isTrustedIpcEvent({ sender: { getURL: () => APP_URL } }, APP_ENTRY), true);
    assert.equal(isTrustedIpcEvent(null, APP_ENTRY), false);
  });

  test('main.js wires navigation guards and IPC sender validation', () => {
    const src = fs.readFileSync(path.join(ROOT, 'main', 'main.js'), 'utf8');
    assert.match(src, /attachNavigationGuards\(win\.webContents,\s*shell,\s*APP_ENTRY_FILE\)/);
    assert.match(src, /if \(!isTrustedIpcEvent\(event,\s*APP_ENTRY_FILE\)\)/);
    assert.doesNotMatch(src, /shell\.openExternal\(url\)/);
  });

  test('BrowserWindow and CSP enforce isolation, sandbox and navigation guards', () => {
    const src = fs.readFileSync(path.join(ROOT, 'main', 'main.js'), 'utf8');
    assert.match(src, /contextIsolation:\s*true/);
    assert.match(src, /nodeIntegration:\s*false/);
    assert.match(src, /sandbox:\s*true/);
    assert.match(src, /webviewTag:\s*false/);
    assert.match(src, /allowRunningInsecureContent:\s*false/);
    assert.match(src, /validateIpcArgs\(channel,\s*args\)/);
    assert.match(src, /Content-Security-Policy/);
    assert.match(src, /APP_CSP/);
    assert.match(src, /openExternalSafely\(shell,\s*target\)/);
    assert.ok(APP_CSP.includes("object-src 'none'"));
    const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /object-src 'none'/);
    assert.match(html, /base-uri 'none'/);
    assert.match(html, /form-action 'none'/);
    const preload = fs.readFileSync(path.join(ROOT, 'main', 'preload.cjs'), 'utf8');
    assert.match(preload, /Invalid PID/);
    assert.match(preload, /Event handler must be a function/);
  });
});

describe('IPC and RPC input hardening (regression)', () => {
  test('rejects prototype-polluting paths, unsafe values and malformed channel args', () => {
    assert.equal(validateIpcArgs('config:get', []).ok, true);
    assert.equal(validateIpcArgs('config:get', ['extra']).ok, false);
    assert.equal(validateIpcArgs('config:set', ['mcp.bridgeUrl', 'http://127.0.0.1:8790/mcp']).ok, true);
    assert.equal(validateIpcArgs('config:set', ['__proto__.polluted', true]).ok, false);
    assert.equal(validateIpcArgs('config:set', ['constructor.prototype.x', true]).ok, false);
    assert.equal(validateIpcArgs('config:set', ['bad path', true]).ok, false);
    const cyclic = {};
    cyclic.self = cyclic;
    assert.equal(validateIpcArgs('config:set', ['chat.agentMode', cyclic]).ok, false);
    assert.equal(validateIpcArgs('config:set', ['chat.agentMode', () => {}]).ok, false);
    assert.equal(validateIpcArgs('mcp:connect', ['javascript:alert(1)', '']).ok, false);
    assert.equal(validateIpcArgs('mcp:connect', ['http://127.0.0.1:8790/mcp', 'tok']).ok, true);
    assert.equal(validateIpcArgs('mcp:callTool', ['read_file', { path: '/tmp/x' }]).ok, true);
    assert.equal(validateIpcArgs('mcp:callTool', ['', {}]).ok, false);
    assert.equal(validateIpcArgs('daemon:service', ['evil', {}]).ok, false);
    assert.equal(validateIpcArgs('daemon:service', ['start', { port: 70000 }]).ok, false);
    assert.equal(validateIpcArgs('servers:start', [{ engineId: '../evil', params: {} }]).ok, false);
    assert.equal(validateIpcArgs('servers:start', [{ engineId: 'llamacpp-cpu', modelPath: '/tmp/model.gguf', params: {} }]).ok, true);
  });

  test('validates RPC bodies and strips stack traces from error responses', async () => {
    assert.equal(validateRpcRequest({ method: 'config:get', args: [] }).ok, true);
    assert.equal(validateRpcRequest(null).code, 'bad-request');
    assert.equal(validateRpcRequest({ method: 'bad method', args: [] }).ok, false);
    assert.equal(validateRpcRequest({ method: 'config:get', args: {} }).ok, false);
    assert.equal(validateRpcRequest({ method: 'config:set', args: ['__proto__.x', true] }).code, 'invalid-args');
    const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
    assert.equal(validateRpcRequest({ method: 'config:get', args: [polluted] }).ok, false);
    assert.equal(sanitizeRpcError(new Error('boom\n    at secret /home/user/x')), 'boom');
    assert.ok(sanitizeRpcError(new Error('x'.repeat(2000))).length <= 500);
    const responder = createRpcResponder({ backend: {}, events: [] });
    assert.deepEqual(await responder(null), { ok: false, error: 'RPC body must be a JSON object', code: 'bad-request' });
    assert.equal((await responder({ method: 'does-not-exist', args: [] })).ok, false);
  });

  test('allows only loopback HTTP(S) origins for the local RPC server', () => {
    assert.equal(isAllowedRpcOrigin(undefined), true);
    assert.equal(isAllowedRpcOrigin(''), true);
    assert.equal(isAllowedRpcOrigin('http://127.0.0.1:8788'), true);
    assert.equal(isAllowedRpcOrigin('http://localhost:3000'), true);
    assert.equal(isAllowedRpcOrigin('https://evil.example'), false);
    assert.equal(isAllowedRpcOrigin('file:///tmp/x'), false);
    assert.equal(isAllowedRpcOrigin('null'), false);
  });
});
