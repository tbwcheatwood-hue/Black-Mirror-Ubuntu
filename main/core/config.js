'use strict';
/**
 * Global application configuration (persistent, user-editable via Settings).
 */
const { JsonStore } = require('./store');
const { PARAM_SCHEMA } = require('../engines/adapters');
const { VOICE_DEFAULTS, normalizeVoiceConfig } = require('../voice/audio');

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
    theme: 'dark',
    tokenRatio: 1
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
    approvals: {},          // "Always Allow" tool approvals by OpenAI tool name
    bridgeTransport: 'stdio', // 'stdio' starts the local tim-mcp-bridge launcher; 'http' uses bridgeUrl
    bridgeCommand: null,    // stdio launcher command; null auto-detects ~/.local/bin/tim-mcp-bridge
    bridgeArgs: [],         // extra stdio launcher arguments
    bridgeUrl: 'http://127.0.0.1:8790/mcp', // HTTP bridge endpoint when bridgeTransport is 'http'
    bridgeToken: null,      // optional bearer token for an OAuth-protected HTTP bridge
    bridgeRefreshToken: null, // lets the client renew an expired access token
    bridgeClientId: null,   // OAuth client that owns the refresh token
    bridgeClientSecret: null,
    maxAgentSteps: 15       // safety cap for the agent tool loop
  },
  workspace: {
    root: null              // active project directory; null uses <dataDir>/sandbox
  },
  skills: {
    disabled: [],           // skill keys (source:name) the user turned off
    userDir: null           // custom user skills directory; null uses ~/.config/black-mirror/skills
  },
  daemon: {
    host: '127.0.0.1',      // loopback only by default
    port: 8788              // headless daemon RPC/API port
  },
  cluster: {
    enabled: true,          // allow enabling a llama.cpp --rpc worker pool
    defaultRpcPort: 50052,  // standard llama.cpp rpc-server port
    pingTimeoutMs: 1500     // TCP reachability check timeout
  },
  // Local voice mode: OpenAI-compatible local TTS/STT endpoints only.
  voice: { ...VOICE_DEFAULTS },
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
    let changed = false;
    const p = this.store.data.params;
    if (p && typeof p.thinkingMode === 'boolean') {
      p.thinkingMode = p.thinkingMode ? 'on' : 'auto';
      changed = true;
    }
    // Add gateway defaults to older config files without overwriting user values.
    if (!this.store.data.gateway || typeof this.store.data.gateway !== 'object') {
      this.store.data.gateway = structuredClone(DEFAULTS.gateway);
      changed = true;
    } else {
      for (const [k, v] of Object.entries(DEFAULTS.gateway)) {
        if (this.store.data.gateway[k] === undefined) {
          this.store.data.gateway[k] = structuredClone(v);
          changed = true;
        }
      }
    }
    // Ensure the MCP section exists for configs created before MCP support.
    if (!this.store.data.mcp || typeof this.store.data.mcp !== 'object') {
      this.store.data.mcp = structuredClone(DEFAULTS.mcp);
      changed = true;
    } else {
      if (!Array.isArray(this.store.data.mcp.servers)) { this.store.data.mcp.servers = []; changed = true; }
      if (!this.store.data.mcp.approvals || typeof this.store.data.mcp.approvals !== 'object' || Array.isArray(this.store.data.mcp.approvals)) {
        this.store.data.mcp.approvals = {};
        changed = true;
      }
      if (typeof this.store.data.mcp.bridgeUrl !== 'string' || !this.store.data.mcp.bridgeUrl.trim()) {
        this.store.data.mcp.bridgeUrl = DEFAULTS.mcp.bridgeUrl;
        changed = true;
      } else if (this.store.data.mcp.bridgeUrl === 'http://127.0.0.1:8765/mcp') {
        // The old default pointed at a port the HTTP bridge does not use.
        this.store.data.mcp.bridgeUrl = DEFAULTS.mcp.bridgeUrl;
        changed = true;
      }
      const mcpCfg = this.store.data.mcp;
      const rawTransport = mcpCfg.bridgeTransport;
      if (rawTransport === undefined || rawTransport === null || rawTransport === '') {
        // tim-mcp-bridge is stdio-only. Keep custom HTTP URLs as HTTP; the
        // default local endpoint moves to stdio.
        mcpCfg.bridgeTransport = mcpCfg.bridgeUrl === DEFAULTS.mcp.bridgeUrl ? DEFAULTS.mcp.bridgeTransport : 'http';
        changed = true;
      } else {
        const normalized = typeof rawTransport === 'string' ? rawTransport.trim().toLowerCase() : '';
        const next = normalized === 'stdio' ? 'stdio' : (['http', 'streamable-http', 'sse'].includes(normalized) ? 'http' : DEFAULTS.mcp.bridgeTransport);
        if (next !== rawTransport) { mcpCfg.bridgeTransport = next; changed = true; }
      }
      if (mcpCfg.bridgeCommand === undefined) {
        mcpCfg.bridgeCommand = null;
        changed = true;
      } else if (mcpCfg.bridgeCommand !== null && typeof mcpCfg.bridgeCommand !== 'string') {
        mcpCfg.bridgeCommand = null;
        changed = true;
      } else if (typeof mcpCfg.bridgeCommand === 'string' && mcpCfg.bridgeCommand.trim() !== mcpCfg.bridgeCommand) {
        mcpCfg.bridgeCommand = mcpCfg.bridgeCommand.trim() || null;
        changed = true;
      }
      if (!Array.isArray(mcpCfg.bridgeArgs) || mcpCfg.bridgeArgs.some(arg => typeof arg !== 'string')) {
        mcpCfg.bridgeArgs = [];
        changed = true;
      }
      for (const key of ['bridgeToken', 'bridgeRefreshToken', 'bridgeClientId', 'bridgeClientSecret']) {
        const value = this.store.data.mcp[key];
        if (value !== undefined && value !== null && typeof value !== 'string') {
          this.store.data.mcp[key] = null;
          changed = true;
        }
        if (value === undefined) {
          this.store.data.mcp[key] = null;
          changed = true;
        }
      }
      const steps = Number(this.store.data.mcp.maxAgentSteps);
      if (!Number.isInteger(steps) || steps < 1) {
        this.store.data.mcp.maxAgentSteps = DEFAULTS.mcp.maxAgentSteps;
        changed = true;
      }
    }
    // Ensure the local workspace section exists for older configs.
    if (!this.store.data.workspace || typeof this.store.data.workspace !== 'object' || Array.isArray(this.store.data.workspace)) {
      this.store.data.workspace = structuredClone(DEFAULTS.workspace);
      changed = true;
    } else if (this.store.data.workspace.root === undefined) {
      this.store.data.workspace.root = null;
      changed = true;
    }
    // Ensure the skills section exists for older configs.
    if (!this.store.data.skills || typeof this.store.data.skills !== 'object' || Array.isArray(this.store.data.skills)) {
      this.store.data.skills = structuredClone(DEFAULTS.skills);
      changed = true;
    } else {
      const skills = this.store.data.skills;
      if (!Array.isArray(skills.disabled)) {
        skills.disabled = [];
        changed = true;
      } else {
        const cleaned = [...new Set(skills.disabled.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))].sort();
        if (JSON.stringify(cleaned) !== JSON.stringify(skills.disabled)) {
          skills.disabled = cleaned;
          changed = true;
        }
      }
      if (skills.userDir === undefined) {
        skills.userDir = null;
        changed = true;
      } else if (skills.userDir !== null && typeof skills.userDir !== 'string') {
        skills.userDir = null;
        changed = true;
      } else if (typeof skills.userDir === 'string' && !skills.userDir.trim()) {
        skills.userDir = null;
        changed = true;
      }
    }
    // Ensure the daemon section exists for older configs.
    if (this.store.data.daemon === undefined || this.store.data.daemon === null) {
      this.store.data.daemon = { ...DEFAULTS.daemon };
      changed = true;
    } else if (typeof this.store.data.daemon === 'object') {
      const merged = { ...DEFAULTS.daemon, ...this.store.data.daemon };
      if (JSON.stringify(merged) !== JSON.stringify(this.store.data.daemon)) {
        this.store.data.daemon = merged;
        changed = true;
      }
    }
    // Ensure the RPC cluster section exists for older configs.
    if (!this.store.data.cluster || typeof this.store.data.cluster !== 'object' || Array.isArray(this.store.data.cluster)) {
      this.store.data.cluster = structuredClone(DEFAULTS.cluster);
      changed = true;
    } else {
      const merged = { ...DEFAULTS.cluster, ...this.store.data.cluster };
      if (JSON.stringify(merged) !== JSON.stringify(this.store.data.cluster)) {
        this.store.data.cluster = merged;
        changed = true;
      }
    }
    // Ensure the local voice section exists and clamp speed to 0.25–4.0.
    if (!this.store.data.voice || typeof this.store.data.voice !== 'object' || Array.isArray(this.store.data.voice)) {
      this.store.data.voice = normalizeVoiceConfig({});
      changed = true;
    } else {
      const normalizedVoice = normalizeVoiceConfig(this.store.data.voice);
      if (JSON.stringify(normalizedVoice) !== JSON.stringify(this.store.data.voice)) {
        this.store.data.voice = normalizedVoice;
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
    if (path === 'voice' || path.startsWith('voice.')) {
      this.store.data.voice = normalizeVoiceConfig(this.store.data.voice);
      value = path === 'voice' ? this.store.data.voice : this.get(path);
    }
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
  mcp() { return { ...DEFAULTS.mcp, ...(this.store.data.mcp || {}) }; }
  workspace() { return { ...DEFAULTS.workspace, ...(this.store.data.workspace || {}) }; }
  skills() { return { ...DEFAULTS.skills, ...(this.store.data.skills || {}) }; }
  daemon() { return { ...DEFAULTS.daemon, ...(this.store.data.daemon || {}) }; }
  cluster() { return { ...DEFAULTS.cluster, ...(this.store.data.cluster || {}) }; }
  voice() { return normalizeVoiceConfig(this.store.data.voice); }

  markFirstRunDone() {
    this.store.data.firstRunDone = true;
    this.store.save();
  }
}

module.exports = { Config, DEFAULTS, defaultParams };
