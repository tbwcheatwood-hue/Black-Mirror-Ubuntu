'use strict';
/**
 * MCP bridge client.
 *
 * Connects Black Mirror to an already-running MCP server (by default the
 * local tim-mcp-bridge at http://127.0.0.1:8765/mcp). This module is a pure
 * client: it never spawns, stops or reconfigures the server.
 *
 * Transport order:
 *   1. Streamable HTTP (current MCP transport)
 *   2. legacy SSE (fallback for older servers)
 */
const {
  Client,
  StreamableHTTPClientTransport,
  SSEClientTransport
} = require('@modelcontextprotocol/client');
const { sanitizeToolName, translateTools } = require('./schema');

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765/mcp';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const CLIENT_INFO = { name: 'black-mirror', version: '1.2.2' };

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return DEFAULT_BRIDGE_URL;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_BRIDGE_URL;
    return url.href;
  } catch (_) {
    return DEFAULT_BRIDGE_URL;
  }
}

function withTimeout(promise, ms, label) {
  const timeoutMs = Number(ms) > 0 ? Number(ms) : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    Promise.resolve(promise).then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); }
    );
  });
}

function isMethodNotFound(error) {
  if (!error) return false;
  if (error.code === -32601) return true;
  return /method not found|not implemented/i.test(String(error.message || ''));
}

/** Convert an MCP tools/call result into plain text for the model. */
function resultToText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    const parts = result.content.map(item => {
      if (!item) return '';
      if (typeof item === 'string') return item;
      if (item.type === 'text') return item.text || '';
      if (item.type === 'image') return `[image${item.mimeType ? ': ' + item.mimeType : ''}]`;
      if (item.type === 'resource' && item.resource) {
        return item.resource.text || item.resource.uri || JSON.stringify(item.resource);
      }
      return JSON.stringify(item);
    }).filter(Boolean);
    return parts.join('\n');
  }
  if (typeof result.text === 'string') return result.text;
  try { return JSON.stringify(result); } catch (_) { return String(result); }
}

function normalizeArgs(args) {
  if (args == null || args === '') return {};
  if (isPlainObject(args)) return args;
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      if (isPlainObject(parsed)) return parsed;
    } catch (_) { /* fall through */ }
  }
  return {};
}

class McpBridgeClient {
  /**
   * @param {object} opts
   * @param {object} [opts.config] Config instance (get) or plain config object
   * @param {object} [opts.logger]
   * @param {Function} [opts.onEvent]
   * @param {Function} [opts.fetchImpl]
   * @param {number} [opts.timeoutMs]
   * @param {number} [opts.connectTimeoutMs]
   * @param {Function} [opts.ClientClass] injectable for tests
   * @param {Function} [opts.StreamableTransportClass] injectable for tests
   * @param {Function} [opts.SSETransportClass] injectable for tests
   */
  constructor(opts = {}) {
    this.config = opts.config || null;
    this.logger = opts.logger || { info() {}, warn() {}, error() {} };
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
    this.fetchImpl = opts.fetchImpl || null;
    this.timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = Number(opts.connectTimeoutMs) > 0 ? Number(opts.connectTimeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS;
    this.ClientClass = opts.ClientClass || Client;
    this.StreamableTransportClass = opts.StreamableTransportClass || StreamableHTTPClientTransport;
    this.SSETransportClass = opts.SSETransportClass || SSEClientTransport;

    this._client = null;
    this._transport = null;
    this._connected = false;
    this._connecting = false;
    this._connectPromise = null;
    this._url = this._configuredUrl();
    this._tools = [];
    this._toolNameMap = new Map();
    this._serverName = null;
    this._lastError = null;
  }

  _configGet(path, fallback) {
    if (this.config && typeof this.config.get === 'function') {
      try { return this.config.get(path, fallback); } catch (_) { return fallback; }
    }
    let cur = this.config;
    for (const part of String(path).split('.')) {
      if (cur == null) return fallback;
      cur = cur[part];
    }
    return cur === undefined ? fallback : cur;
  }

  _configuredUrl() {
    return normalizeUrl(this._configGet('mcp.bridgeUrl', DEFAULT_BRIDGE_URL));
  }

  _emit(event, payload) {
    try { this.onEvent({ event, ...payload, ts: Date.now() }); } catch (_) { /* UI event failure is non-fatal */ }
  }

  _transportOptions() {
    const opts = {};
    if (this.fetchImpl) opts.fetch = this.fetchImpl;
    return opts;
  }

  _rebuildToolNameMap() {
    this._toolNameMap.clear();
    for (const tool of this._tools) {
      if (!tool || !tool.name) continue;
      const original = String(tool.name);
      const safe = sanitizeToolName(original);
      if (!this._toolNameMap.has(safe)) this._toolNameMap.set(safe, original);
      if (!this._toolNameMap.has(original)) this._toolNameMap.set(original, original);
    }
  }

  _serverNameFrom(client) {
    try {
      const version = client && typeof client.getServerVersion === 'function' ? client.getServerVersion() : null;
      if (version && typeof version === 'object') return version.name || version.title || null;
    } catch (_) { /* ignore */ }
    return null;
  }

  async _closeQuietly() {
    const client = this._client;
    const transport = this._transport;
    this._client = null;
    this._transport = null;
    if (client && typeof client.close === 'function') {
      try { await client.close(); } catch (_) { /* ignore */ }
    }
    if (transport && typeof transport.close === 'function') {
      try { await transport.close(); } catch (_) { /* ignore */ }
    }
  }

  async _connectWith(TransportClass, url) {
    const client = new this.ClientClass(CLIENT_INFO);
    let transport = null;
    try {
      transport = new TransportClass(new URL(url), this._transportOptions());
      await withTimeout(
        client.connect(transport, { timeout: this.connectTimeoutMs }),
        this.connectTimeoutMs,
        'MCP connect'
      );
      // Health check. A server that does not implement ping is still usable.
      if (typeof client.ping === 'function') {
        try {
          await withTimeout(client.ping({ timeout: this.timeoutMs }), this.timeoutMs, 'MCP ping');
        } catch (error) {
          if (!isMethodNotFound(error)) throw error;
        }
      }
      const listed = await withTimeout(client.listTools(), this.timeoutMs, 'MCP tools/list');
      const tools = listed && Array.isArray(listed.tools) ? listed.tools.filter(t => t && t.name) : [];
      this._client = client;
      this._transport = transport;
      this._tools = tools;
      this._serverName = this._serverNameFrom(client);
      this._connected = true;
      this._lastError = null;
      this._rebuildToolNameMap();
      this._emit('bridge', {
        status: 'connected',
        url,
        serverName: this._serverName,
        toolCount: tools.length
      });
      return tools;
    } catch (error) {
      if (client && typeof client.close === 'function') {
        try { await client.close(); } catch (_) { /* ignore */ }
      }
      if (transport && typeof transport.close === 'function') {
        try { await transport.close(); } catch (_) { /* ignore */ }
      }
      throw error;
    }
  }

  async _doConnect(url) {
    const target = normalizeUrl(url || this._configuredUrl());
    this._url = target;
    this._connecting = true;
    this._lastError = null;
    this._emit('bridge', { status: 'connecting', url: target });
    let streamError = null;
    try {
      await this._connectWith(this.StreamableTransportClass, target);
      return this.getStatus();
    } catch (error) {
      streamError = error;
      await this._closeQuietly();
    }
    try {
      await this._connectWith(this.SSETransportClass, target);
      return this.getStatus();
    } catch (error) {
      await this._closeQuietly();
      this._connected = false;
      this._tools = [];
      this._toolNameMap.clear();
      this._serverName = null;
      const reason = error && error.message ? error.message : 'connection failed';
      const streamReason = streamError && streamError.message && streamError.message !== reason
        ? ` (Streamable HTTP: ${streamError.message})`
        : '';
      this._lastError = `tim-mcp-bridge is not reachable at ${target}: ${reason}${streamReason}`;
      this._emit('bridge', { status: 'error', url: target, error: this._lastError });
      throw new Error(this._lastError);
    } finally {
      this._connecting = false;
    }
  }

  /** Connect to the bridge. Idempotent and safe to call concurrently. */
  async connect(url) {
    const target = normalizeUrl(url || this._configuredUrl());
    if (this._connected && this._client && target === this._url) return this.getStatus();
    if (this._connected && target !== this._url) await this.disconnect();
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = this._doConnect(target).finally(() => {
      this._connectPromise = null;
    });
    return this._connectPromise;
  }

  /** Close the MCP session. Never touches the external server process. */
  async disconnect() {
    this._connected = false;
    this._connecting = false;
    this._tools = [];
    this._toolNameMap.clear();
    this._serverName = null;
    this._lastError = null;
    await this._closeQuietly();
    this._emit('bridge', { status: 'disconnected', url: this._url });
    return this.getStatus();
  }

  getStatus() {
    return {
      connected: !!this._connected,
      connecting: !!this._connecting,
      url: this._url,
      toolCount: this._tools.length,
      serverName: this._serverName,
      lastError: this._lastError
    };
  }

  hasTool(name) {
    return this._toolNameMap.has(String(name));
  }

  /** Raw MCP tools/list entries. Connects on demand. */
  async listTools() {
    if (!this._connected || !this._client) await this.connect();
    if (!this._connected || !this._client) {
      throw new Error(this._lastError || `tim-mcp-bridge is not reachable at ${this._url}`);
    }
    try {
      const listed = await withTimeout(this._client.listTools(), this.timeoutMs, 'MCP tools/list');
      this._tools = listed && Array.isArray(listed.tools) ? listed.tools.filter(t => t && t.name) : [];
      this._rebuildToolNameMap();
      return this._tools;
    } catch (error) {
      this._lastError = `MCP tools/list failed: ${error.message}`;
      this._emit('bridge', { status: 'error', url: this._url, error: this._lastError });
      throw error;
    }
  }

  /** OpenAI-compatible tools array for the active MCP tools. */
  async listOpenAITools() {
    return translateTools(await this.listTools());
  }

  /**
   * Execute a tool. The returned object is already normalized for the chat
   * loop: `{ name, originalName, text, isError, raw }`.
   */
  async callTool(name, args, opts = {}) {
    if (!this._connected || !this._client) await this.connect();
    if (!this._connected || !this._client) {
      throw new Error(this._lastError || `tim-mcp-bridge is not reachable at ${this._url}`);
    }
    const requested = String(name == null ? '' : name);
    const originalName = this._toolNameMap.get(requested) || requested;
    const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : this.timeoutMs;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => {
      try { controller.abort(); } catch (_) { /* ignore */ }
    }, timeoutMs) : null;
    if (timer && timer.unref) timer.unref();
    try {
      const raw = await withTimeout(
        this._client.callTool(
          { name: originalName, arguments: normalizeArgs(args) },
          { timeout: timeoutMs, signal: controller ? controller.signal : undefined }
        ),
        timeoutMs,
        `MCP tool ${requested}`
      );
      return {
        name: requested,
        originalName,
        text: resultToText(raw),
        isError: !!(raw && raw.isError),
        raw
      };
    } catch (error) {
      if (error && (error.name === 'AbortError' || /timed out/i.test(String(error.message || '')))) {
        throw new Error(`MCP tool ${requested} timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

module.exports = {
  McpBridgeClient,
  DEFAULT_BRIDGE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  CLIENT_INFO,
  resultToText,
  normalizeUrl,
  withTimeout
};
