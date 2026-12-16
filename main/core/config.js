'use strict';
/**
 * Global application configuration (persistent, user-editable via Settings).
 */
const { JsonStore } = require('./store');
const { PARAM_SCHEMA } = require('../engines/adapters');

function defaultParams() {
  const p = {};
  for (const f of PARAM_SCHEMA) p[f.id] = f.default;
  return p;
}

const DEFAULTS = {
  version: 1,
  firstRunDone: false,
  defaultEngineId: 'llamacpp-cpu',
  defaultModelPath: null,
  network: {
    bind: '127.0.0.1',       // localhost only by default; 0.0.0.0 enables LAN
    defaultPort: 8081
  },
  // Single-port OpenAI-compatible gateway. It routes requests by model ID to
  // a running backend, can auto-load library models on demand and unload idle
  // managed models. An empty apiKey means authentication is off.
  gateway: {
    enabled: true,
    bind: '127.0.0.1',
    port: 11435,
    apiKey: null,
    autoLoad: true,
    requestTimeoutMs: 180000,
    idleTtlSeconds: 600,
    swapOnLoad: true
  },
  params: defaultParams(),
  chat: {
    stream: true,
    showThinking: true,
    theme: 'dark'
  },
  benchmark: { promptTokens: 512, genTokens: 128, reps: 2 },
  monitor: { intervalMs: 2000 },
  guardrails: {
    autoRetryOOM: true,
    maxRetries: 3,
    stepDownFactor: 0.5,
    vramWarnPct: 90,
    tempWarnC: 80
  },
  mcp: {
    servers: [],            // stdio/HTTP MCP servers (see main/mcp/manager.js)
    approvals: {}           // "Always Allow" tool approvals by OpenAI tool name
  },
  logging: { level: 'info' }
};

class Config {
  constructor(dataDir) {
    this.store = new JsonStore(`${dataDir}/config.json`, DEFAULTS);
    this.store.load();
    this._migrate();
  }

  /** v1.0.0 → v1.1.0: thinkingMode bool → 'auto'|'on'|'off' enum. */
  _migrate() {
    const p = this.store.data.params;
    if (p && typeof p.thinkingMode === 'boolean') {
      p.thinkingMode = p.thinkingMode ? 'on' : 'auto';
      this.store.save();
    }
    // Add gateway defaults to older config files without overwriting user values.
    if (!this.store.data.gateway || typeof this.store.data.gateway !== 'object') {
      this.store.data.gateway = structuredClone(DEFAULTS.gateway);
      this.store.save();
    } else {
      let gatewayChanged = false;
      for (const [k, v] of Object.entries(DEFAULTS.gateway)) {
        if (this.store.data.gateway[k] === undefined) {
          this.store.data.gateway[k] = structuredClone(v);
          gatewayChanged = true;
        }
      }
      if (gatewayChanged) this.store.save();
    }
    // Ensure the MCP section exists for configs created before MCP support.
    let changed = false;
    if (!this.store.data.mcp || typeof this.store.data.mcp !== 'object') {
      this.store.data.mcp = { servers: [], approvals: {} };
      changed = true;
    } else {
      if (!Array.isArray(this.store.data.mcp.servers)) { this.store.data.mcp.servers = []; changed = true; }
      if (!this.store.data.mcp.approvals || typeof this.store.data.mcp.approvals !== 'object' || Array.isArray(this.store.data.mcp.approvals)) {
        this.store.data.mcp.approvals = {};
        changed = true;
      }
    }
    if (changed) this.store.save();
  }

  get data() { return this.store.data; }

  get(path, fallback) {
    const parts = path.split('.');
    let cur = this.store.data;
    for (const p of parts) {
      if (cur === undefined || cur === null) return fallback;
      cur = cur[p];
    }
    return cur === undefined ? fallback : cur;
  }

  set(path, value) {
    const parts = path.split('.');
    let cur = this.store.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
    this.store.save();
    return value;
  }

  params() { return { ...defaultParams(), ...(this.store.data.params || {}) }; }

  setParams(patch) {
    this.store.data.params = { ...defaultParams(), ...(this.store.data.params || {}), ...patch };
    this.store.save();
    return this.store.data.params;
  }

  /** Merge a per-model profile over global defaults. */
  effectiveParams(modelProfile) {
    return { ...this.params(), ...(modelProfile || {}) };
  }

  network() { return { ...DEFAULTS.network, ...(this.store.data.network || {}) }; }

  gateway() { return { ...DEFAULTS.gateway, ...(this.store.data.gateway || {}) }; }

  markFirstRunDone() {
    this.store.data.firstRunDone = true;
    this.store.save();
  }
}

module.exports = { Config, DEFAULTS, defaultParams };
