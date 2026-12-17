'use strict';
/**
 * MCP client manager: connects configured stdio/HTTP servers, discovers
 * their tools, exposes them in OpenAI function-calling format and executes
 * tool calls on behalf of the chat generation loop.
 *
 * Configuration lives in config.json under:
 *   mcp.servers:   [{ id?, label?, enabled?, transport: 'stdio'|'http',
 *                      command?, args?, env?, cwd?, url?, headers? }]
 *   mcp.approvals: { "<openai-tool-name>": true, ... }   // Always Allow
 */
const { createTransport } = require('./transports');
const BMAgentTools = require('../../renderer/js/agenttools');

const PROTOCOL_VERSION = '2024-11-05';

function safePart(value, max) {
  const s = String(value == null ? '' : value).replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');
  return (s || 'x').slice(0, max);
}

function resultToText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    const parts = result.content.map(item => {
      if (!item) return '';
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
  return JSON.stringify(result);
}

class McpManager {
  constructor(config, logger, opts = {}) {
    this.config = config || {};
    this.logger = logger || { info() {}, warn() {}, error() {} };
    this.onEvent = opts.onEvent || (() => {});
    this.fetchImpl = opts.fetchImpl || null;
    this.workspaceRoot = typeof opts.workspaceRoot === 'function' ? opts.workspaceRoot : (opts.workspaceRoot || null);
    this.clients = new Map();
    this.toolMap = new Map();
    this._initialized = false;
    this._readyPromise = null;
    this._lastError = null;
  }

  _emit(event, payload) {
    try { this.onEvent({ event, ...payload, ts: Date.now() }); } catch (_) { /* ignore */ }
    if (event === 'server' && payload && payload.status === 'error') {
      try { this.logger.warn('mcp', `${payload.id}: ${payload.error}`); } catch (_) { /* ignore */ }
    }
  }

  _configGet(path, fallback) {
    if (this.config && typeof this.config.get === 'function') return this.config.get(path, fallback);
    let cur = this.config && this.config.data ? this.config.data : this.config;
    for (const part of String(path).split('.')) {
      if (cur == null) return fallback;
      cur = cur[part];
    }
    return cur === undefined ? fallback : cur;
  }

  _configSet(path, value) {
    if (this.config && typeof this.config.set === 'function') return this.config.set(path, value);
    if (!this.config) throw new Error('No configuration store available');
    if (!this.config.data) this.config.data = {};
    const parts = String(path).split('.');
    let cur = this.config.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    return value;
  }

  _servers() {
    const list = this._configGet('mcp.servers', []);
    return Array.isArray(list) ? list : [];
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

  _policyForServer(server) {
    if (!server || typeof server !== 'object') return BMAgentTools.normalizePolicy(null);
    const raw = server.policy && typeof server.policy === 'object' ? { ...server.policy } : {};
    const copy = (keys, value) => {
      if (value === undefined) return;
      for (const key of keys) if (raw[key] === undefined) raw[key] = value;
    };
    copy(['read_only_mode', 'readOnly', 'readOnlyMode', 'read_only'], server.readOnly !== undefined ? server.readOnly : (server.read_only !== undefined ? server.read_only : server.read_only_mode));
    if (raw.read_only_mode === undefined && typeof server.mode === 'string') {
      const mode = server.mode.toLowerCase();
      if (mode.includes('read') && mode.includes('only')) raw.read_only_mode = true;
      else if (mode === 'readwrite' || mode === 'write' || mode === 'writable') raw.read_only_mode = false;
    }
    copy(['write_allow', 'writeAllow'], server.writeAllow !== undefined ? server.writeAllow : server.write_allow);
    copy(['workspace_root', 'workspaceRoot'], server.workspaceRoot !== undefined ? server.workspaceRoot : server.workspace_root);
    copy(['read_only_tools', 'readOnlyTools'], server.readOnlyTools !== undefined ? server.readOnlyTools : server.read_only_tools);
    copy(['write_tools', 'writeTools'], server.writeTools !== undefined ? server.writeTools : server.write_tools);
    copy(['kill_switch', 'killSwitch'], server.killSwitch !== undefined ? server.killSwitch : server.kill_switch);
    return BMAgentTools.normalizePolicy(raw);
  }

  _approvals() {
    const map = this._configGet('mcp.approvals', {});
    return map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
  }

  _toolNameBase(serverId, toolName) {
    return `${safePart(serverId, 20)}__${safePart(toolName, 40)}`.slice(0, 64);
  }

  _makeToolName(serverId, toolName) {
    const base = this._toolNameBase(serverId, toolName);
    let name = base;
    let n = 2;
    while (this.toolMap.has(name)) {
      const suffix = '_' + (n++);
      name = base.slice(0, 64 - suffix.length) + suffix;
    }
    return name;
  }

  _rebuildToolMap() {
    this.toolMap.clear();
    for (const client of this.clients.values()) {
      if (client.status !== 'connected') continue;
      const exposed = Array.isArray(client.exposedTools) ? client.exposedTools : client.tools;
      for (const tool of exposed) {
        if (!tool || !tool.name) continue;
        const openaiName = this._makeToolName(client.id, tool.name);
        const parameters = (tool.inputSchema && typeof tool.inputSchema === 'object')
          ? tool.inputSchema
          : ((tool.parameters && typeof tool.parameters === 'object') ? tool.parameters : { type: 'object', properties: {} });
        this.toolMap.set(openaiName, {
          name: openaiName,
          serverId: client.id,
          originalName: tool.name,
          description: tool.description || '',
          parameters,
          tool
        });
      }
    }
  }

  async _closeClients() {
    const clients = [...this.clients.values()];
    for (const client of clients) {
      if (client.transport) {
        try { await client.transport.close(); } catch (_) { /* ignore */ }
      }
    }
    this.clients.clear();
    this.toolMap.clear();
  }

  async closeAll() {
    this._initialized = false;
    this._readyPromise = null;
    await this._closeClients();
  }

  async refresh() {
    this._initialized = false;
    await this._closeClients();
    const servers = this._servers();
    const usedIds = new Set();
    for (let i = 0; i < servers.length; i++) {
      const server = servers[i];
      if (!server || typeof server !== 'object') continue;
      let id = String(server.id || server.label || `server-${i + 1}`).trim() || `server-${i + 1}`;
      if (usedIds.has(id)) {
        let n = 2;
        while (usedIds.has(`${id}-${n}`)) n++;
        id = `${id}-${n}`;
      }
      usedIds.add(id);
      const client = {
        id,
        label: server.label || server.name || id,
        config: { ...server, id },
        transport: null,
        status: server.enabled === false ? 'disabled' : 'connecting',
        tools: [],
        exposedTools: [],
        blockedTools: [],
        policy: null,
        writesBlocked: false,
        blockReason: null,
        error: null
      };
      this.clients.set(id, client);
      if (client.status === 'disabled') continue;
      await this._connectClient(client);
    }
    this._rebuildToolMap();
    this._initialized = true;
    this._lastError = null;
    this._readyPromise = Promise.resolve(this);
    const status = this.statusSync();
    this._emit('tools', { servers: status.servers.length, tools: status.tools.length });
    return status;
  }

  async _connectClient(client) {
    const server = client.config;
    try {
      const cfg = { ...server };
      if (!cfg.transport) cfg.transport = cfg.url ? 'http' : 'stdio';
      if (cfg.transport === 'stdio' && !cfg.command) throw new Error('stdio server is missing "command"');
      if ((cfg.transport === 'http' || cfg.transport === 'streamable-http' || cfg.transport === 'sse') && !cfg.url) {
        throw new Error('HTTP server is missing "url"');
      }
      if (this.fetchImpl && cfg.transport !== 'stdio') cfg.fetchImpl = this.fetchImpl;
      const transport = createTransport(cfg);
      client.transport = transport;
      if (typeof transport.on === 'function') {
        transport.on('stderr', line => this._emit('stderr', { serverId: client.id, line: String(line).slice(0, 2000) }));
        transport.on('protocol-error', err => this._emit('protocol-error', { serverId: client.id, error: err.message }));
      }
      await transport.start();
      const init = await transport.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'black-mirror', version: '1.2.2' }
      });
      if (transport && 'protocolVersion' in transport) {
        transport.protocolVersion = (init && init.protocolVersion) || PROTOCOL_VERSION;
      }
      await transport.notify('notifications/initialized');
      const tools = [];
      let cursor = null;
      let guard = 0;
      do {
        const listed = await transport.request('tools/list', cursor ? { cursor } : {});
        if (listed && Array.isArray(listed.tools)) tools.push(...listed.tools);
        cursor = listed && listed.nextCursor ? listed.nextCursor : null;
        guard++;
      } while (cursor && guard < 20);
      client.tools = tools.filter(t => t && t.name);
      client.policy = this._policyForServer(server);
      const filtered = BMAgentTools.filterMcpTools(client.tools, {
        policy: client.policy,
        workspaceRoot: this._currentWorkspaceRoot()
      });
      client.exposedTools = filtered.tools;
      client.blockedTools = filtered.blocked;
      client.writesBlocked = filtered.writesBlocked;
      client.blockReason = filtered.reason;
      client.status = 'connected';
      client.error = null;
      this._emit('server', {
        id: client.id,
        status: 'connected',
        toolCount: client.exposedTools.length,
        blockedToolCount: client.blockedTools.length,
        writesBlocked: client.writesBlocked
      });
    } catch (e) {
      client.status = 'error';
      client.error = e.message;
      client.tools = [];
      client.exposedTools = [];
      client.blockedTools = [];
      client.writesBlocked = false;
      client.blockReason = null;
      this._emit('server', { id: client.id, status: 'error', error: e.message });
      if (client.transport) {
        try { await client.transport.close(); } catch (_) { /* ignore */ }
        client.transport = null;
      }
    }
    return client;
  }

  async ensureReady() {
    if (this._initialized) return this;
    if (!this._readyPromise) {
      this._readyPromise = this.refresh().catch(err => {
        this._lastError = err;
        return this.statusSync();
      });
    }
    await this._readyPromise;
    return this;
  }

  openAIToolsSync() {
    return [...this.toolMap.values()].map(info => ({
      type: 'function',
      function: {
        name: info.name,
        description: info.description || '',
        parameters: info.parameters || { type: 'object', properties: {} }
      }
    }));
  }

  async openAITools() {
    await this.ensureReady();
    return this.openAIToolsSync();
  }

  statusSync() {
    const servers = [...this.clients.values()].map(c => {
      const exposed = Array.isArray(c.exposedTools) ? c.exposedTools : c.tools;
      return {
        id: c.id,
        label: c.label,
        transport: (c.config && (c.config.transport || (c.config.url ? 'http' : 'stdio'))) || 'stdio',
        status: c.status,
        error: c.error || null,
        toolCount: exposed.length,
        tools: exposed.map(t => t.name),
        blockedTools: (c.blockedTools || []).map(t => ({ ...t })),
        writesBlocked: !!c.writesBlocked,
        blockReason: c.blockReason || null,
        policy: c.policy || null
      };
    });
    const tools = [...this.toolMap.values()].map(i => ({
      name: i.name,
      serverId: i.serverId,
      originalName: i.originalName,
      description: i.description,
      parameters: i.parameters
    }));
    return {
      initialized: this._initialized,
      servers,
      tools,
      openAITools: this.openAIToolsSync(),
      approvals: this._approvals(),
      error: this._lastError ? String(this._lastError.message || this._lastError) : null
    };
  }

  async list() {
    await this.ensureReady();
    return this.statusSync();
  }

  async setServers(servers) {
    const clean = Array.isArray(servers)
      ? servers.filter(s => s && typeof s === 'object').map(s => ({ ...s }))
      : [];
    this._configSet('mcp.servers', clean);
    this._readyPromise = null;
    return this.refresh();
  }

  async setApproval(toolName, allowed) {
    if (this._initialized && !this.toolMap.has(toolName)) {
      throw new Error(`Unknown MCP tool: ${toolName}`);
    }
    const approvals = this._approvals();
    if (allowed) approvals[toolName] = true;
    else delete approvals[toolName];
    this._configSet('mcp.approvals', approvals);
    this._emit('tools', { approvals: true });
    return approvals;
  }

  async callTool(name, args) {
    await this.ensureReady();
    const info = this.toolMap.get(name);
    if (!info) {
      for (const client of this.clients.values()) {
        for (const blocked of (client.blockedTools || [])) {
          if (!blocked || !blocked.name) continue;
          const namespaced = this._toolNameBase(client.id, blocked.name);
          if (name === blocked.name || name === namespaced || name === `${safePart(client.id, 20)}__${safePart(blocked.sanitized || blocked.name, 40)}`.slice(0, 64)) {
            throw new Error(`MCP tool "${name}" is blocked by server "${client.id}" policy: ${blocked.reason || 'writes are blocked'}.`);
          }
        }
      }
      throw new Error(`Unknown MCP tool: ${name}`);
    }
    const client = this.clients.get(info.serverId);
    if (!client || client.status !== 'connected' || !client.transport) {
      throw new Error(`MCP server "${info.serverId}" is not connected`);
    }
    const raw = await client.transport.request('tools/call', {
      name: info.originalName,
      arguments: args && typeof args === 'object' ? args : {}
    });
    return {
      name,
      serverId: info.serverId,
      originalName: info.originalName,
      text: resultToText(raw),
      isError: !!(raw && raw.isError),
      raw
    };
  }
}

module.exports = { McpManager, resultToText, PROTOCOL_VERSION };
