'use strict';
/**
 * MCP (Model Context Protocol) transports.
 *
 * Both transports implement the same minimal JSON-RPC 2.0 surface:
 *   start(), request(method, params), notify(method, params), close()
 * plus a Node EventEmitter for 'stderr', 'exit', 'notification' and
 * 'protocol-error'. No third-party dependencies.
 */
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

class StdioTransport extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.command = opts.command;
    this.args = Array.isArray(opts.args) ? opts.args.map(String) : [];
    this.cwd = opts.cwd || undefined;
    this.env = opts.env || {};
    this.timeoutMs = opts.timeoutMs || 30000;
    this.maxBufferBytes = Number(opts.maxBufferBytes) > 0 ? Number(opts.maxBufferBytes) : 16 * 1024 * 1024;
    this.proc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.closed = false;
  }

  async start() {
    if (this.proc) return;
    if (!this.command) throw new Error('MCP stdio server needs a command');
    const proc = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false
    });
    this.proc = proc;
    this.closed = false;
    if (proc.stdout) {
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', chunk => this._onData(chunk));
    }
    if (proc.stderr) {
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => this.emit('stderr', String(chunk)));
    }
    proc.on('error', err => this._failPending(new Error(`MCP process error: ${err.message}`)));
    proc.on('exit', (code, signal) => {
      this.closed = true;
      this.emit('exit', { code, signal });
      this._failPending(new Error(`MCP server exited (code ${code}${signal ? ', signal ' + signal : ''})`));
    });
  }

  _failPending(err) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  _write(message) {
    if (this.closed || !this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('MCP stdio transport is closed');
    }
    this.proc.stdin.write(JSON.stringify(message) + '\n');
  }

  _abortProtocol(err) {
    this.buffer = '';
    this.closed = true;
    this.emit('protocol-error', err);
    this._failPending(err);
    try { if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGKILL'); } catch (_) { /* already gone */ }
  }

  _onData(chunk) {
    if (this.closed) return;
    const text = String(chunk);
    if (this.buffer.length + text.length > this.maxBufferBytes) {
      this._abortProtocol(new Error(`MCP stdio message exceeds ${this.maxBufferBytes} bytes`));
      return;
    }
    this.buffer += text;
    for (;;) {
      this.buffer = this.buffer.replace(/^\s+/, '');
      if (!this.buffer) return;

      // Support Content-Length framed JSON as well as newline-delimited JSON.
      if (/^Content-Length:/i.test(this.buffer)) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const header = this.buffer.slice(0, headerEnd);
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          this.buffer = this.buffer.slice(headerEnd + 4);
          continue;
        }
        const length = parseInt(m[1], 10);
        if (!Number.isSafeInteger(length) || length < 0 || length > this.maxBufferBytes) {
          this._abortProtocol(new Error(`MCP stdio message exceeds ${this.maxBufferBytes} bytes`));
          return;
        }
        const bodyStart = headerEnd + 4;
        if (this.buffer.length < bodyStart + length) return;
        const body = this.buffer.slice(bodyStart, bodyStart + length);
        this.buffer = this.buffer.slice(bodyStart + length);
        try { this._handleMessage(JSON.parse(body)); }
        catch (e) { this.emit('protocol-error', e); }
        continue;
      }

      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      try { this._handleMessage(JSON.parse(line)); }
      catch (e) { this.emit('protocol-error', e); }
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if ((msg.result !== undefined || msg.error !== undefined) && msg.id != null) {
      const key = String(msg.id);
      const entry = this.pending.get(key);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(key);
      if (msg.error) {
        const err = new Error(msg.error.message || `MCP error ${msg.error.code || ''}`.trim());
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result !== undefined ? msg.result : msg);
      }
      return;
    }
    if (msg.method) {
      // We do not expose server-initiated requests yet; answer requests so the
      // server is never left waiting. Notifications are emitted for listeners.
      if (msg.id != null) {
        try {
          this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
        } catch (_) { /* transport closing */ }
      } else {
        this.emit('notification', msg);
      }
    }
  }

  request(method, params) {
    if (this.closed || !this.proc) return Promise.reject(new Error('MCP stdio transport is not running'));
    const id = this.nextId++;
    const key = String(id);
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(key)) {
          this.pending.delete(key);
          reject(new Error(`MCP request timed out: ${method}`));
        }
      }, this.timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(key, { resolve, reject, timer, method });
      try {
        this._write(message);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(e);
      }
    });
  }

  async notify(method, params) {
    if (this.closed || !this.proc) throw new Error('MCP stdio transport is not running');
    const message = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    this._write(message);
  }

  async close() {
    if (this.closed && !this.proc) return;
    this.closed = true;
    this._failPending(new Error('MCP transport closed'));
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    if (proc.exitCode === null && !proc.killed) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        proc.once('exit', finish);
        try { proc.kill('SIGTERM'); } catch (_) { finish(); return; }
        setTimeout(() => {
          try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch (_) { /* ignore */ }
          finish();
        }, 500).unref?.();
      });
    }
  }
}

class HttpTransport extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.url = opts.url;
    this.headers = opts.headers || {};
    this.timeoutMs = opts.timeoutMs || 30000;
    this.maxResponseBytes = Number(opts.maxResponseBytes) > 0 ? Number(opts.maxResponseBytes) : 16 * 1024 * 1024;
    this.fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    this.sessionId = opts.sessionId || null;
    this.protocolVersion = opts.protocolVersion || null;
    this.nextId = 1;
  }

  async start() {
    if (!this.url) throw new Error('MCP HTTP server needs a URL');
    if (!/^https?:\/\//i.test(this.url)) throw new Error('MCP HTTP URL must start with http:// or https://');
  }

  _headers() {
    const h = {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      ...this.headers
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) h['MCP-Protocol-Version'] = this.protocolVersion;
    return h;
  }

  _rememberSession(res) {
    try {
      const headers = res && res.headers;
      const sid = headers && typeof headers.get === 'function'
        ? headers.get('mcp-session-id')
        : (headers && (headers['mcp-session-id'] || headers['MCP-Session-Id']));
      if (sid) this.sessionId = sid;
    } catch (_) { /* ignore */ }
  }

  _parseSse(text, wantedId) {
    const events = String(text || '').split(/\r?\n\r?\n/);
    for (const event of events) {
      const dataLines = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
      if (!dataLines.length) continue;
      const data = dataLines.join('\n');
      if (!data || data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const msg of list) {
          if (wantedId == null || String(msg.id) === String(wantedId)) return msg;
        }
      } catch (_) { /* skip non-JSON event */ }
    }
    return null;
  }

  async _readText(res) {
    const headers = res && res.headers;
    const declared = headers && typeof headers.get === 'function' ? Number(headers.get('content-length')) : NaN;
    if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
      throw new Error(`MCP HTTP response exceeds ${this.maxResponseBytes} bytes`);
    }
    if (res && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          total += buf.length;
          if (total > this.maxResponseBytes) {
            try { await reader.cancel(); } catch (_) { /* ignore */ }
            throw new Error(`MCP HTTP response exceeds ${this.maxResponseBytes} bytes`);
          }
          chunks.push(buf);
        }
      } finally {
        try { reader.releaseLock(); } catch (_) { /* ignore */ }
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    if (res && typeof res.text === 'function') {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > this.maxResponseBytes) {
        throw new Error(`MCP HTTP response exceeds ${this.maxResponseBytes} bytes`);
      }
      return text;
    }
    if (res && typeof res.json === 'function') {
      const text = JSON.stringify(await res.json());
      if (Buffer.byteLength(text, 'utf8') > this.maxResponseBytes) {
        throw new Error(`MCP HTTP response exceeds ${this.maxResponseBytes} bytes`);
      }
      return text;
    }
    return '';
  }

  async request(method, params) {
    const id = this.nextId++;
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    const init = { method: 'POST', headers: this._headers(), body: JSON.stringify(message) };
    if (AbortSignal && typeof AbortSignal.timeout === 'function') init.signal = AbortSignal.timeout(this.timeoutMs);
    const res = await this.fetchImpl(this.url, init);
    this._rememberSession(res);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try { detail += ' — ' + (await this._readText(res)).slice(0, 300); } catch (_) { /* ignore */ }
      throw new Error(`MCP HTTP request failed: ${detail}`);
    }
    let contentType = '';
    try {
      contentType = res.headers && typeof res.headers.get === 'function'
        ? (res.headers.get('content-type') || '')
        : ((res.headers && res.headers['content-type']) || '');
    } catch (_) { /* ignore */ }
    let msg;
    if (/text\/event-stream/i.test(contentType)) {
      msg = this._parseSse(await this._readText(res), id);
    } else {
      const text = await this._readText(res);
      const parsed = text ? JSON.parse(text) : null;
      if (Array.isArray(parsed)) msg = parsed.find(m => m && String(m.id) === String(id)) || parsed[0];
      else msg = parsed;
    }
    if (!msg) throw new Error(`MCP HTTP server returned no response for ${method}`);
    if (msg.error) {
      const err = new Error(msg.error.message || `MCP error ${msg.error.code || ''}`.trim());
      err.code = msg.error.code;
      err.data = msg.error.data;
      throw err;
    }
    return msg.result !== undefined ? msg.result : msg;
  }

  async notify(method, params) {
    const message = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    const init = { method: 'POST', headers: this._headers(), body: JSON.stringify(message) };
    if (AbortSignal && typeof AbortSignal.timeout === 'function') init.signal = AbortSignal.timeout(this.timeoutMs);
    const res = await this.fetchImpl(this.url, init);
    this._rememberSession(res);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try { detail += ' — ' + (await this._readText(res)).slice(0, 200); } catch (_) { /* ignore */ }
      throw new Error(`MCP HTTP notification failed: ${detail}`);
    }
  }

  async close() { /* stateless HTTP: nothing to close */ }
}

function createTransport(config = {}) {
  const transport = config.transport || (config.url ? 'http' : 'stdio');
  if (transport === 'http' || transport === 'streamable-http' || transport === 'sse') {
    return new HttpTransport({
      url: config.url,
      headers: config.headers,
      timeoutMs: config.timeoutMs,
      maxResponseBytes: config.maxResponseBytes,
      fetchImpl: config.fetchImpl,
      sessionId: config.sessionId
    });
  }
  if (transport !== 'stdio') throw new Error(`Unsupported MCP transport: ${transport}`);
  return new StdioTransport({
    command: config.command,
    args: config.args,
    env: config.env,
    cwd: config.cwd,
    timeoutMs: config.timeoutMs,
    maxBufferBytes: config.maxBufferBytes
  });
}

module.exports = { StdioTransport, HttpTransport, createTransport };
