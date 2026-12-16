'use strict';
/**
 * Distributed llama.cpp RPC worker registry.
 *
 * Nodes are remote `rpc-server` endpoints (LAN/Tailscale or localhost) that
 * llama-server can use with `--rpc host1:port,host2:port`. The registry only
 * stores configuration and performs read-only TCP reachability checks; it
 * never starts, stops or reconfigures a remote worker.
 */
const path = require('path');
const net = require('net');
const { JsonStore } = require('../core/store');

const DEFAULT_RPC_PORT = 50052;
const MAX_RPC_VRAM_MB = 1024 * 1024; // 1 TiB per worker
const MAX_LABEL_LENGTH = 120;
const DEFAULTS = {
  schemaVersion: 1,
  nextId: 1,
  nodes: []
};

class RpcClusterError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RpcClusterError';
    this.code = code || 'rpc-cluster';
  }
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(String(value));
}

function normalizeHost(raw) {
  let host = String(raw == null ? '' : raw).trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1).trim();
  if (!host || host.length > 253) throw new RpcClusterError('RPC host is required (max 253 characters)', 'invalid-host');
  if (hasControlChars(host)) throw new RpcClusterError('RPC host contains control characters', 'invalid-host');
  if (host.includes('/') || host.includes('\\') || /[\s"'`;@?#,]/.test(host)) {
    throw new RpcClusterError('RPC host must be a hostname or IP address without scheme, path or spaces', 'invalid-host');
  }
  if (net.isIP(host)) return host;
  // Hostname / IPv4-shaped labels (IPv6 was accepted above via net.isIP).
  if (!/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(host)) {
    throw new RpcClusterError('RPC host must be a valid hostname or IP address', 'invalid-host');
  }
  return host;
}

function normalizePort(raw) {
  if (raw === undefined || raw === null || raw === '') {
    throw new RpcClusterError('RPC port is required', 'invalid-port');
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RpcClusterError('RPC port must be an integer from 1 to 65535', 'invalid-port');
  }
  return port;
}

function normalizeVramMb(raw, fallback = 0) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_RPC_VRAM_MB) {
    throw new RpcClusterError(`Reported VRAM must be between 0 and ${MAX_RPC_VRAM_MB} MB`, 'invalid-vram');
  }
  return Math.round(n);
}

function normalizeLabel(raw, host, port) {
  const label = raw === undefined || raw === null ? '' : String(raw).trim();
  if (label.length > MAX_LABEL_LENGTH) throw new RpcClusterError(`RPC label must be at most ${MAX_LABEL_LENGTH} characters`, 'invalid-label');
  if (hasControlChars(label)) throw new RpcClusterError('RPC label contains control characters', 'invalid-label');
  return label || `${host}:${port}`;
}

function normalizeEnabled(raw, fallback = true) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') throw new RpcClusterError('enabled must be a boolean', 'invalid-enabled');
  return raw;
}

function normalizeNodeInput(input, fallback = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RpcClusterError('RPC node definition must be an object', 'invalid-node');
  }
  const host = normalizeHost(input.host !== undefined ? input.host : fallback.host);
  const port = normalizePort(input.port !== undefined ? input.port : fallback.port);
  const reportedVramMb = normalizeVramMb(
    input.reportedVramMb !== undefined ? input.reportedVramMb : (input.vramMb !== undefined ? input.vramMb : fallback.reportedVramMb),
    fallback.reportedVramMb !== undefined ? fallback.reportedVramMb : 0
  );
  const enabled = normalizeEnabled(input.enabled, fallback.enabled !== undefined ? fallback.enabled : true);
  const label = normalizeLabel(
    input.label !== undefined ? input.label : fallback.label,
    host,
    port
  );
  return { label, host, port, reportedVramMb, enabled };
}

function formatEndpoint(node) {
  const host = String(node && node.host ? node.host : '');
  const port = Number(node && node.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const textHost = net.isIP(host) === 6 ? `[${host}]` : host;
  return `${textHost}:${port}`;
}

function parseEndpoint(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  let host = '';
  let portText = '';
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0 || text[end + 1] !== ':') return null;
    host = text.slice(1, end);
    portText = text.slice(end + 2);
  } else {
    const idx = text.lastIndexOf(':');
    if (idx <= 0 || idx === text.length - 1) return null;
    // Unbracketed IPv6 has multiple colons: reject rather than guessing.
    if (text.indexOf(':') !== idx) return null;
    host = text.slice(0, idx);
    portText = text.slice(idx + 1);
  }
  try {
    return { host: normalizeHost(host), port: normalizePort(portText) };
  } catch (_) {
    return null;
  }
}

function formatRpcEndpoints(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const out = [];
  const seen = new Set();
  for (const node of list) {
    if (!node || node.enabled === false) continue;
    const endpoint = typeof node === 'string' ? (parseEndpoint(node) ? formatEndpoint(parseEndpoint(node)) : null) : formatEndpoint(node);
    if (!endpoint || seen.has(endpoint)) continue;
    seen.add(endpoint);
    out.push(endpoint);
  }
  return out.join(',');
}

/**
 * Parse adapter/profile worker input into valid `host:port` strings. Accepts
 * strings (single endpoint or comma/space separated), arrays of endpoint
 * strings or `{ host, port, enabled }` objects, and booleans (no endpoint
 * values). Disabled and malformed entries are ignored.
 */
function parseRpcWorkerList(value) {
  if (value === undefined || value === null || value === false) return [];
  const out = [];
  const seen = new Set();
  const addEndpoint = (parsed) => {
    if (!parsed) return;
    const formatted = formatEndpoint(parsed);
    if (!formatted || seen.has(formatted)) return;
    seen.add(formatted);
    out.push(formatted);
  };
  const addItem = (item) => {
    if (item === undefined || item === null || item === false) return;
    if (typeof item === 'string') {
      for (const token of item.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
        addEndpoint(parseEndpoint(token));
      }
      return;
    }
    if (typeof item === 'object' && !Array.isArray(item)) {
      if (item.enabled === false) return;
      try {
        addEndpoint(normalizeNodeInput(item));
      } catch (_) { /* skip invalid entries */ }
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) addItem(item);
  } else if (typeof value === 'string') {
    addItem(value);
  }
  return out;
}

function totalVramBytes(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  return list.reduce((sum, node) => {
    if (!node || node.enabled === false) return sum;
    const mb = Number(node.reportedVramMb);
    return sum + (Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0);
  }, 0);
}

function defaultTcpConnect(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    let settled = false;
    const socket = net.connect({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

class RpcCluster {
  constructor(dataDir, logger, opts = {}) {
    this.logger = logger || console;
    this.dataDir = dataDir;
    if (!dataDir) throw new RpcClusterError('RpcCluster requires a data directory', 'invalid-data-dir');
    const timeout = Number(opts.pingTimeoutMs);
    this.pingTimeoutMs = Number.isFinite(timeout) && timeout >= 50 ? Math.min(timeout, 30000) : 1500;
    this._connect = typeof opts.connect === 'function' ? opts.connect : defaultTcpConnect;
    this.store = new JsonStore(path.join(dataDir, 'rpc-nodes.json'), DEFAULTS);
    this.store.load();
    this._sanitizeLoaded();
  }

  _sanitizeLoaded() {
    const data = this.store.data;
    if (!Array.isArray(data.nodes)) data.nodes = [];
    const nodes = [];
    const seen = new Set();
    for (const raw of data.nodes) {
      if (!raw || typeof raw !== 'object') continue;
      try {
        const normalized = normalizeNodeInput(raw);
        const key = `${normalized.host.toLowerCase()}:${normalized.port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
        if (!id) continue;
        nodes.push({
          id,
          ...normalized,
          addedAt: Number.isFinite(Number(raw.addedAt)) ? Number(raw.addedAt) : Date.now(),
          status: typeof raw.status === 'string' ? raw.status : 'unknown',
          lastCheck: raw.lastCheck && typeof raw.lastCheck === 'object' ? raw.lastCheck : null
        });
      } catch (_) { /* drop malformed entries from older/hand-edited files */ }
    }
    data.nodes = nodes;
    const maxId = nodes.reduce((max, n) => {
      const m = /^rpc-(\d+)$/.exec(n.id);
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);
    const next = Number(data.nextId);
    data.nextId = Number.isInteger(next) && next > maxId ? next : maxId + 1;
  }

  _save() {
    const data = this.store.data;
    data.schemaVersion = DEFAULTS.schemaVersion;
    data.nextId = data.nextId || 1;
    this.store.save();
  }

  _find(id) {
    const list = this.store.data.nodes || [];
    return list.find(n => n.id === id) || null;
  }

  _decorate(node) {
    if (!node) return null;
    return { ...node, endpoint: formatEndpoint(node) };
  }

  list() {
    return (this.store.data.nodes || []).map(n => this._decorate(n));
  }

  get(id) {
    return this._decorate(this._find(id));
  }

  _assertUnique(host, port, exceptId = null) {
    const needle = `${host.toLowerCase()}:${port}`;
    const duplicate = (this.store.data.nodes || []).find(n =>
      n.id !== exceptId && `${String(n.host).toLowerCase()}:${n.port}` === needle
    );
    if (duplicate) {
      throw new RpcClusterError(`RPC worker ${host}:${port} already exists (${duplicate.label})`, 'duplicate');
    }
  }

  addNode(input) {
    const node = normalizeNodeInput(input);
    this._assertUnique(node.host, node.port);
    const nextId = Number(this.store.data.nextId) || 1;
    const record = {
      id: `rpc-${nextId}`,
      ...node,
      addedAt: Date.now(),
      status: 'unknown',
      lastCheck: null
    };
    this.store.data.nodes.push(record);
    this.store.data.nextId = nextId + 1;
    this._save();
    return this._decorate(record);
  }

  updateNode(id, patch = {}) {
    const record = this._find(id);
    if (!record) throw new RpcClusterError(`RPC worker not found: ${id}`, 'not-found');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new RpcClusterError('RPC node update must be an object', 'invalid-node');
    }
    const merged = normalizeNodeInput(patch, record);
    this._assertUnique(merged.host, merged.port, record.id);
    Object.assign(record, merged);
    this._save();
    return this._decorate(record);
  }

  setEnabled(id, enabled) {
    if (typeof enabled !== 'boolean') throw new RpcClusterError('enabled must be a boolean', 'invalid-enabled');
    return this.updateNode(id, { enabled });
  }

  removeNode(id) {
    const nodes = this.store.data.nodes || [];
    const idx = nodes.findIndex(n => n.id === id);
    if (idx < 0) return false;
    nodes.splice(idx, 1);
    this._save();
    return true;
  }

  getEnabledNodes() {
    return this.list().filter(n => n.enabled !== false);
  }

  enabledEndpoints() {
    return formatRpcEndpoints(this.getEnabledNodes());
  }

  /**
   * Resolve a launch/UI selection into endpoint strings. Accepts node ids,
   * endpoint strings, `{id|host,port}` objects, comma-separated text, or a
   * boolean (true = all enabled nodes). Disabled nodes and invalid entries
   * are skipped; order is preserved with duplicates removed.
   */
  resolveEndpoints(selection) {
    const out = [];
    const seen = new Set();
    const addNode = (node) => {
      if (!node || node.enabled === false) return;
      const endpoint = formatEndpoint(node);
      if (!endpoint || seen.has(endpoint)) return;
      seen.add(endpoint);
      out.push(endpoint);
    };
    const addItem = (item) => {
      if (item === undefined || item === null || item === false) return;
      if (item === true) {
        for (const n of this.getEnabledNodes()) addNode(n);
        return;
      }
      if (typeof item === 'string') {
        for (const token of item.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
          const byId = this._find(token);
          if (byId) { addNode(byId); continue; }
          const parsed = parseEndpoint(token);
          if (!parsed) continue;
          const existing = (this.store.data.nodes || []).find(n =>
            String(n.host).toLowerCase() === parsed.host.toLowerCase() && n.port === parsed.port);
          if (existing) addNode(existing);
          else addNode({ host: parsed.host, port: parsed.port, enabled: true });
        }
        return;
      }
      if (Array.isArray(item)) {
        for (const entry of item) addItem(entry);
        return;
      }
      if (typeof item === 'object') {
        if (item.id) {
          const byId = this._find(String(item.id));
          if (byId) { addNode(byId); return; }
        }
        if (item.enabled === false) return;
        try {
          addNode(normalizeNodeInput(item));
        } catch (_) { /* skip invalid entries */ }
      }
    };
    addItem(selection);
    return out;
  }

  totalEnabledVramBytes() {
    return totalVramBytes(this.getEnabledNodes());
  }

  /**
   * TCP reachability check for a saved node id or an ad-hoc `{host,port}` /
   * `host:port` target. Read-only: never sends protocol data or changes the
   * remote service. Updates lastCheck for saved nodes.
   */
  async testNode(idOrTarget, opts = {}) {
    let record = null;
    let target = null;
    if (typeof idOrTarget === 'string') {
      const byId = this._find(idOrTarget);
      if (byId) {
        record = byId;
        target = { host: byId.host, port: byId.port };
      } else {
        const parsed = parseEndpoint(idOrTarget);
        if (!parsed) throw new RpcClusterError('Enter a valid node id or host:port endpoint', 'invalid-target');
        target = parsed;
      }
    } else if (idOrTarget && typeof idOrTarget === 'object') {
      if (idOrTarget.id) {
        const byId = this._find(String(idOrTarget.id));
        if (byId) record = byId;
      }
      if (record) {
        target = { host: record.host, port: record.port };
      } else {
        const normalized = normalizeNodeInput(idOrTarget);
        target = { host: normalized.host, port: normalized.port };
      }
    } else {
      throw new RpcClusterError('Enter a node id or host:port endpoint', 'invalid-target');
    }

    const rawTimeout = Number(opts && opts.timeoutMs !== undefined ? opts.timeoutMs : this.pingTimeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 50 ? Math.min(rawTimeout, 30000) : this.pingTimeoutMs;
    const started = Date.now();
    let ok = false;
    let error = null;
    try {
      if (typeof this._connect !== 'function') throw new Error('TCP connect function is unavailable');
      const result = await this._connect(target.host, target.port, timeoutMs);
      if (result && typeof result === 'object') {
        ok = !!result.ok;
        if (!ok && result.error) error = String(result.error);
      } else {
        ok = !!result;
      }
    } catch (e) {
      ok = false;
      error = e && e.message ? e.message : String(e);
    }
    const latencyMs = Math.max(0, Date.now() - started);
    const checkedAt = Date.now();
    if (record) {
      record.lastCheck = { ok, latencyMs, error: ok ? null : (error || 'TCP connection failed'), checkedAt };
      record.status = ok ? 'reachable' : 'unreachable';
      this._save();
    }
    return {
      ok,
      latencyMs,
      checkedAt,
      host: target.host,
      port: target.port,
      endpoint: formatEndpoint(target),
      error: ok ? null : (error || 'TCP connection failed'),
      node: record ? this._decorate(record) : null
    };
  }
}

module.exports = {
  RpcCluster,
  RpcClusterError,
  DEFAULT_RPC_PORT,
  MAX_RPC_VRAM_MB,
  normalizeHost,
  normalizePort,
  normalizeVramMb,
  normalizeNodeInput,
  formatEndpoint,
  parseEndpoint,
  formatRpcEndpoints,
  parseRpcWorkerList,
  totalVramBytes,
  defaultTcpConnect
};
