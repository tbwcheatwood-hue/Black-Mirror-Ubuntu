'use strict';
/**
 * MCP bridge client.
 *
 * Connects Black Mirror to an already-running MCP server (by default the
 * local tim-mcp-bridge at http://127.0.0.1:8790/mcp). This module is a pure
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
const BMAgentTools = require('../../renderer/js/agenttools');

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8790/mcp';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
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

function isAuthError(error) {
  if (!error) return false;
  const code = String(error.code == null ? '' : error.code);
  if (code === '401' || code === '-32001') return true;
  return /unauthorized|invalid_token|bearer token|401/i.test(String(error.message || ''));
}

/** Errors that mean the transport/session is gone, not a tool-level failure. */
function isDroppedConnectionError(error) {
  if (!error) return false;
  const code = String(error.code == null ? '' : error.code);
  const msg = String(error.message || error);
  if (/timed out|timeout/i.test(msg)) return false;
  if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTCONN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return true;
  return /connection|not connected|transport (?:is )?closed|server exited|fetch failed|socket|broken pipe|session.*closed|http request failed|not reachable/i.test(msg);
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
    this._token = '';
    this._refreshToken = '';
    this._clientId = '';
    this._clientSecret = '';
    this._tokenExpiresAt = 0;
    this._refreshPromise = null;
    this.workspaceRoot = opts.workspaceRoot || null;
    this._tools = [];
    this._exposedTools = [];
    this._blockedTools = [];
    this._blockedNameSet = new Set();
    this._blockedInfo = new Map();
    this._policy = null;
    this._writesBlocked = false;
    this._blockReason = null;
    this._toolNameMap = new Map();
    this._serverName = null;
    this._lastError = null;
  }

  _currentWorkspaceRoot() {
    if (typeof this.workspaceRoot === 'function') {
      try {
        const value = this.workspaceRoot();
        return typeof value === 'string' && value.trim() ? value.trim() : null;
      } catch (_) { return null; }
    }
    if (typeof this.workspaceRoot === 'string' && this.workspaceRoot.trim()) return this.workspaceRoot.trim();
    const configured = this._configGet('workspace.root', null);
    return typeof configured === 'string' && configured.trim() ? configured.trim() : null;
  }

  _configuredPolicyRaw() {
    const raw = this._configGet('mcp.bridgePolicy', null);
    if (isPlainObject(raw)) return raw;
    const readOnly = this._configGet('mcp.bridgeReadOnly', undefined);
    const writeAllow = this._configGet('mcp.bridgeWriteAllow', undefined);
    if (readOnly !== undefined || writeAllow !== undefined) {
      return { read_only_mode: readOnly, write_allow: writeAllow };
    }
    return null;
  }

  async _discoverPolicy(tools) {
    let discovered = null;
    const hasCapabilities = Array.isArray(tools) && tools.some(t => t && t.name === 'bridge_capabilities');
    if (hasCapabilities && this._client && typeof this._client.callTool === 'function') {
      try {
        const raw = await withTimeout(
          this._client.callTool({ name: 'bridge_capabilities', arguments: {} }, { timeout: this.timeoutMs }),
          this.timeoutMs,
          'MCP bridge_capabilities'
        );
        const text = resultToText(raw);
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
        if (isPlainObject(parsed)) {
          discovered = isPlainObject(parsed.capabilities) ? { ...parsed, ...parsed.capabilities } : parsed;
        }
      } catch (error) {
        this._emit('bridge', {
          status: 'policy-error',
          url: this._url,
          error: error && error.message ? error.message : String(error)
        });
      }
    }
    const configured = this._configuredPolicyRaw();
    let merged = null;
    if (configured && discovered) {
      const pick = (snake, camel) => {
        if (discovered[snake] !== undefined) return discovered[snake];
        if (discovered[camel] !== undefined) return discovered[camel];
        if (configured[snake] !== undefined) return configured[snake];
        return configured[camel];
      };
      merged = {
        ...configured,
        ...discovered,
        read_only_mode: pick('read_only_mode', 'readOnlyMode'),
        write_allow: pick('write_allow', 'writeAllow'),
        workspace_root: discovered.workspace_root !== undefined ? discovered.workspace_root
          : (discovered.workspaceRoot !== undefined ? discovered.workspaceRoot : configured.workspace_root),
        read_only_tools: pick('read_only_tools', 'readOnlyTools'),
        write_tools: pick('write_tools', 'writeTools'),
        kill_switch: discovered.kill_switch !== undefined ? discovered.kill_switch
          : (discovered.killSwitch !== undefined ? discovered.killSwitch : configured.kill_switch)
      };
    } else {
      merged = discovered || configured;
    }
    if (!merged) return BMAgentTools.normalizePolicy(null);
    const normalized = BMAgentTools.normalizePolicy(merged);
    if (!normalized.workspaceRoot && merged.workspace_root) normalized.workspaceRoot = merged.workspace_root;
    return normalized;
  }

  _applyPolicy() {
    const filtered = BMAgentTools.filterMcpTools(this._tools, {
      policy: this._policy,
      workspaceRoot: this._currentWorkspaceRoot()
    });
    this._exposedTools = filtered.tools;
    this._blockedTools = filtered.blocked;
    this._writesBlocked = filtered.writesBlocked;
    this._blockReason = filtered.reason;
    this._rebuildToolNameMap();
  }

  getPolicy() {
    return this._policy ? { ...this._policy, readOnlyTools: [...this._policy.readOnlyTools], writeTools: [...this._policy.writeTools], writeAllow: this._policy.writeAllow ? [...this._policy.writeAllow] : null } : null;
  }

  getBlockedTools() {
    return this._blockedTools.map(t => ({ ...t }));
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

  _configuredToken() {
    const value = this._configGet('mcp.bridgeToken', '');
    return typeof value === 'string' ? value.trim() : '';
  }

  _configuredAuth() {
    const refreshToken = this._configGet('mcp.bridgeRefreshToken', '');
    const clientId = this._configGet('mcp.bridgeClientId', '');
    const clientSecret = this._configGet('mcp.bridgeClientSecret', '');
    return {
      token: this._configuredToken(),
      refreshToken: typeof refreshToken === 'string' ? refreshToken.trim() : '',
      clientId: typeof clientId === 'string' ? clientId.trim() : '',
      clientSecret: typeof clientSecret === 'string' ? clientSecret : ''
    };
  }

  _applyConfiguredAuth() {
    const auth = this._configuredAuth();
    this._refreshToken = auth.refreshToken;
    this._clientId = auth.clientId;
    this._clientSecret = auth.clientSecret;
    return auth;
  }

  _tokenEndpoint(url) {
    try { return new URL('/token', url).href; } catch (_) { return ''; }
  }

  _persistAuth() {
    const values = {
      bridgeToken: this._token || null,
      bridgeRefreshToken: this._refreshToken || null
    };
    if (this.config && typeof this.config.set === 'function') {
      for (const [key, value] of Object.entries(values)) {
        try { this.config.set(`mcp.${key}`, value); } catch (_) { /* config persistence is best-effort */ }
      }
    } else if (this.config && this.config.mcp) {
      Object.assign(this.config.mcp, values);
    }
  }

  _needsRefresh() {
    return !!this._refreshToken && !!this._token && this._tokenExpiresAt > 0
      && this._tokenExpiresAt <= Date.now() + TOKEN_REFRESH_SKEW_MS;
  }

  async _refreshAccessToken() {
    if (this._refreshPromise) return this._refreshPromise;
    if (!this._refreshToken) throw new Error('Bridge access token expired and no refresh token is configured');
    const endpoint = this._tokenEndpoint(this._url);
    if (!endpoint) throw new Error('Cannot derive the bridge token endpoint');
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this._refreshToken });
    if (this._clientId) body.set('client_id', this._clientId);
    if (this._clientSecret) body.set('client_secret', this._clientSecret);
    const fetchFn = this.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('No fetch implementation is available for token refresh');
    this._refreshPromise = (async () => {
      const response = await withTimeout(
        fetchFn(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body
        }),
        this.timeoutMs,
        'MCP token refresh'
      );
      let payload = null;
      try { payload = await response.json(); } catch (_) { payload = null; }
      if (response && response.ok === false) {
        const reason = payload && (payload.error_description || payload.error)
          ? (payload.error_description || payload.error)
          : `HTTP ${response.status}`;
        throw new Error(`MCP token refresh failed: ${reason}`);
      }
      if (!payload || !payload.access_token) throw new Error('MCP token refresh failed: no access token returned');
      this._token = payload.access_token;
      if (payload.refresh_token) this._refreshToken = payload.refresh_token;
      const expiresIn = Number(payload.expires_in);
      this._tokenExpiresAt = Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600 * 1000);
      this._persistAuth();
      this._emit('bridge', { status: 'token-refreshed', url: this._url });
      return this._token;
    })().finally(() => { this._refreshPromise = null; });
    return this._refreshPromise;
  }

  _emit(event, payload) {
    try { this.onEvent({ event, ...payload, ts: Date.now() }); } catch (_) { /* UI event failure is non-fatal */ }
  }

  _transportOptions(token) {
    const opts = {};
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (Object.keys(headers).length) {
      const baseFetch = this.fetchImpl || (typeof fetch === 'function' ? fetch : null);
      if (baseFetch) {
        opts.fetch = (input, init = {}) => {
          const merged = new Headers(init.headers || {});
          for (const [key, value] of Object.entries(headers)) merged.set(key, value);
          return baseFetch(input, { ...init, headers: merged });
        };
      }
    } else if (this.fetchImpl) {
      opts.fetch = this.fetchImpl;
    }
    return opts;
  }

  _rebuildToolNameMap() {
    this._toolNameMap.clear();
    this._blockedNameSet.clear();
    this._blockedInfo.clear();
    for (const item of this._blockedTools) {
      if (!item || !item.name) continue;
      const raw = String(item.name);
      const safe = item.sanitized || sanitizeToolName(raw);
      const info = { name: raw, sanitized: safe, reason: item.reason || 'writes are blocked by the MCP bridge policy' };
      this._blockedNameSet.add(raw);
      this._blockedNameSet.add(safe);
      this._blockedInfo.set(raw, info);
      this._blockedInfo.set(safe, info);
    }
    for (const tool of this._exposedTools) {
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

  async _connectWith(TransportClass, url, token) {
    const client = new this.ClientClass(CLIENT_INFO);
    let transport = null;
    try {
      transport = new TransportClass(new URL(url), this._transportOptions(token));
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
      this._token = token || '';
      this._lastError = null;
      this._policy = await this._discoverPolicy(tools);
      this._applyPolicy();
      this._emit('bridge', {
        status: 'connected',
        url,
        serverName: this._serverName,
        toolCount: this._exposedTools.length,
        blockedToolCount: this._blockedTools.length,
        writesBlocked: this._writesBlocked
      });
      return this._exposedTools;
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

  async _connectTransport(TransportClass, url, token) {
    try {
      return await this._connectWith(TransportClass, url, token);
    } catch (error) {
      if (isAuthError(error) && this._refreshToken) {
        const refreshed = await this._refreshAccessToken();
        return await this._connectWith(TransportClass, url, refreshed);
      }
      throw error;
    }
  }

  async _doConnect(url, token) {
    const target = normalizeUrl(url || this._configuredUrl());
    this._url = target;
    this._connecting = true;
    this._lastError = null;
    this._emit('bridge', { status: 'connecting', url: target });
    let streamError = null;
    try {
      await this._connectTransport(this.StreamableTransportClass, target, token);
      return this.getStatus();
    } catch (error) {
      streamError = error;
      await this._closeQuietly();
    }
    try {
      await this._connectTransport(this.SSETransportClass, target, this._token || token);
      return this.getStatus();
    } catch (error) {
      await this._closeQuietly();
      this._connected = false;
      this._token = '';
      this._tools = [];
      this._exposedTools = [];
      this._blockedTools = [];
      this._policy = null;
      this._writesBlocked = false;
      this._blockReason = null;
      this._toolNameMap.clear();
      this._blockedNameSet.clear();
      this._blockedInfo.clear();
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
  async connect(url, token) {
    const previousUrl = this._url;
    const target = normalizeUrl(url || this._configuredUrl());
    const configured = this._applyConfiguredAuth();
    let nextToken = token === undefined
      ? configured.token
      : String(token == null ? '' : token).trim();
    const needsRefresh = this._needsRefresh();
    if (this._connected && this._client && target === previousUrl && nextToken === this._token && !needsRefresh) {
      return this.getStatus();
    }
    if (this._connected && (target !== previousUrl || nextToken !== this._token || needsRefresh)) await this.disconnect();
    this._url = target;
    if (token === undefined && this._refreshToken && (!nextToken || needsRefresh)) {
      try { nextToken = await this._refreshAccessToken(); } catch (error) { if (!nextToken) throw error; }
    }
    if (this._connectPromise) {
      try { await this._connectPromise; } catch (_) { /* retry below */ }
      if (this._connected && target === this._url && nextToken === this._token && !this._needsRefresh()) return this.getStatus();
      if (this._connected) await this.disconnect();
    }
    this._connectPromise = this._doConnect(target, nextToken).finally(() => {
      this._connectPromise = null;
    });
    return this._connectPromise;
  }

  /** Close the MCP session. Never touches the external server process. */
  async disconnect() {
    const pending = this._connectPromise;
    this._connected = false;
    this._connecting = false;
    this._token = '';
    this._tokenExpiresAt = 0;
    this._tools = [];
    this._exposedTools = [];
    this._blockedTools = [];
    this._policy = null;
    this._writesBlocked = false;
    this._blockReason = null;
    this._toolNameMap.clear();
    this._blockedNameSet.clear();
    this._blockedInfo.clear();
    this._serverName = null;
    this._lastError = null;
    await this._closeQuietly();
    if (pending) {
      try { await pending; } catch (_) { /* a cancelled connect is expected */ }
      this._connected = false;
      this._connecting = false;
      this._token = '';
      this._tokenExpiresAt = 0;
      this._tools = [];
      this._exposedTools = [];
      this._blockedTools = [];
      this._policy = null;
      this._writesBlocked = false;
      this._blockReason = null;
      this._toolNameMap.clear();
      this._blockedNameSet.clear();
      this._blockedInfo.clear();
      this._serverName = null;
      await this._closeQuietly();
    }
    const pendingRefresh = this._refreshPromise;
    if (pendingRefresh) {
      try { await pendingRefresh; } catch (_) { /* disconnect still clears the active token */ }
      this._token = '';
      this._tokenExpiresAt = 0;
    }
    this._emit('bridge', { status: 'disconnected', url: this._url });
    return this.getStatus();
  }

  getStatus() {
    return {
      connected: !!this._connected,
      connecting: !!this._connecting && !this._connected,
      url: this._url,
      toolCount: this._exposedTools.length,
      serverName: this._serverName,
      tokenConfigured: !!this._token,
      refreshTokenConfigured: !!this._refreshToken,
      workspaceRoot: this._currentWorkspaceRoot(),
      writesBlocked: !!this._writesBlocked,
      blockReason: this._blockReason,
      blockedTools: this._blockedTools.map(t => ({ ...t })),
      policy: this.getPolicy(),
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
      return await this._listToolsOnce();
    } catch (error) {
      if (isAuthError(error) && this._refreshToken) {
        try {
          await this._refreshAccessToken();
          await this.disconnect();
          await this.connect();
          return await this._listToolsOnce();
        } catch (refreshError) {
          this._lastError = `MCP tools/list failed: ${refreshError.message}`;
          this._emit('bridge', { status: 'error', url: this._url, error: this._lastError });
          throw refreshError;
        }
      }
      this._lastError = `MCP tools/list failed: ${error.message}`;
      this._emit('bridge', { status: 'error', url: this._url, error: this._lastError });
      throw error;
    }
  }

  async _listToolsOnce() {
    const listed = await withTimeout(this._client.listTools(), this.timeoutMs, 'MCP tools/list');
    this._tools = listed && Array.isArray(listed.tools) ? listed.tools.filter(t => t && t.name) : [];
    this._policy = await this._discoverPolicy(this._tools);
    this._applyPolicy();
    return this._exposedTools.slice();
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
    try {
      return await this._callToolOnce(name, args, opts);
    } catch (error) {
      if (isAuthError(error) && this._refreshToken) {
        await this._refreshAccessToken();
        await this.disconnect();
        await this.connect();
        return this._callToolOnce(name, args, opts);
      }
      if (isDroppedConnectionError(error)) {
        // Do not leave the client claiming to be connected to a dead session.
        // The next call reconnects; this call reports the loss clearly.
        const reason = error && error.message ? error.message : 'connection closed';
        await this.disconnect();
        this._lastError = `MCP bridge connection lost: ${reason}. Reconnect and retry.`;
        this._emit('bridge', { status: 'error', url: this._url, error: this._lastError });
        throw new Error(this._lastError);
      }
      throw error;
    }
  }

  async _callToolOnce(name, args, opts = {}) {
    if (!this._connected || !this._client) await this.connect();
    if (!this._connected || !this._client) {
      throw new Error(this._lastError || `tim-mcp-bridge is not reachable at ${this._url}`);
    }
    const requested = String(name == null ? '' : name);
    if (this._blockedNameSet.has(requested) || this._blockedNameSet.has(sanitizeToolName(requested))) {
      const info = this._blockedInfo.get(requested) || this._blockedInfo.get(sanitizeToolName(requested));
      const reason = info && info.reason ? info.reason : 'writes are blocked by the MCP bridge policy';
      throw new Error(`MCP tool "${requested}" is blocked by bridge policy: ${reason}.`);
    }
    if (!this._toolNameMap.has(requested) && !this._toolNameMap.has(sanitizeToolName(requested))) {
      throw new Error(`Unknown MCP tool: ${requested}`);
    }
    const originalName = this._toolNameMap.get(requested) || this._toolNameMap.get(sanitizeToolName(requested)) || requested;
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
