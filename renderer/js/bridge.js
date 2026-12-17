'use strict';
/**
 * Bridge selector. The two implementations live in bridge-mock.js and
 * bridge-http.js so the IPC surface stays small and reviewable.
 *
 * Electron: window.blackMirror comes from preload.cjs.
 * Browser preview: MockBridge provides simulated data.
 * Ubuntu live preview: HttpBridge talks to the local backend.
 */
window.Bridge = window.blackMirror || (wantLive() ? new HttpBridge(apiUrl()) : new MockBridge());
window.PreviewMode = !window.blackMirror && !(window.Bridge instanceof HttpBridge);
window.LiveWeb = window.Bridge instanceof HttpBridge;

/**
 * Keep the MCP surface uniform across Electron, the HTTP live preview and the
 * browser mock. New bridge methods (status/connect/disconnect/listTools) are
 * optional in older bridges; the fallbacks keep the UI usable offline.
 */
function ensureMcpBridge(bridge) {
  if (!bridge) return bridge;
  if (!bridge.mcp || typeof bridge.mcp !== 'object') bridge.mcp = {};
  const mcp = bridge.mcp;
  const isHttp = typeof HttpBridge !== 'undefined' && bridge instanceof HttpBridge;
  const isMock = typeof MockBridge !== 'undefined' && bridge instanceof MockBridge;
  const offlineStatus = () => ({
    connected: false,
    toolCount: 0,
    serverName: null,
    lastError: null,
    url: 'http://127.0.0.1:8790/mcp'
  });

  if (typeof mcp.status !== 'function') {
    mcp.status = async () => {
      if (isHttp) return bridge._rpc('mcp:status');
      return offlineStatus();
    };
  }
  if (typeof mcp.connect !== 'function') {
    mcp.connect = async (url, token) => {
      if (isHttp) return bridge._rpc('mcp:connect', [url, token]);
      return mcp.status();
    };
  }
  if (typeof mcp.oauthConnect !== 'function') {
    mcp.oauthConnect = async () => {
      throw new Error('OAuth bridge login is only available in the desktop app');
    };
  }
  if (typeof mcp.disconnect !== 'function') {
    mcp.disconnect = async () => {
      if (isHttp) return bridge._rpc('mcp:disconnect');
      return mcp.status();
    };
  }
  if (typeof mcp.listTools !== 'function') {
    mcp.listTools = async () => {
      if (isHttp) return bridge._rpc('mcp:listTools');
      return { tools: [], openAITools: [], status: await mcp.status() };
    };
  }

  if (isHttp || isMock || typeof mcp.callTool !== 'function') {
    const originalCallTool = typeof mcp.callTool === 'function' ? mcp.callTool.bind(mcp) : null;
    try {
      mcp.callTool = async (name, args, opts) => {
        if (isHttp) return bridge._rpc('mcp:callTool', [name, args, opts]);
        if (originalCallTool) return originalCallTool(name, args, opts);
        if (isMock) throw new Error('MCP tools are not available in preview mode');
        throw new Error('MCP tool execution is not available');
      };
    } catch (_) { /* frozen Electron bridge already provides callTool */ }
  }
  return bridge;
}

function ensureVoiceBridge(bridge) {
  if (!bridge) return bridge;
  if (!bridge.voice || typeof bridge.voice !== 'object') {
    try { bridge.voice = {}; } catch (_) { return bridge; }
  }
  const voice = bridge.voice;
  const isHttp = typeof HttpBridge !== 'undefined' && bridge instanceof HttpBridge;
  const isMock = typeof MockBridge !== 'undefined' && bridge instanceof MockBridge;
  const defaults = {
    enabled: true, ttsUrl: 'http://127.0.0.1:8084', ttsModel: 'tts', ttsVoice: '', ttsSpeed: 1.0,
    sttUrl: 'http://127.0.0.1:8085', sttModel: 'whisper', sttLanguage: '', autoSpeak: false,
    pttHotkey: 'Ctrl+Shift+Space'
  };
  const rpc = (method, args) => bridge._rpc(method, args);
  if (typeof voice.status !== 'function') {
    voice.status = async () => {
      if (isHttp) return rpc('voice:status');
      const cfg = bridge._config && bridge._config.voice;
      return { ...defaults, ...(cfg && typeof cfg === 'object' ? cfg : {}) };
    };
  }
  if (typeof voice.speak !== 'function') {
    voice.speak = async (text, opts) => {
      if (isHttp) return rpc('voice:speak', [text, opts]);
      throw new Error(isMock ? 'Local TTS is not available in preview mode' : 'Local TTS is unavailable in this bridge');
    };
  }
  if (typeof voice.transcribe !== 'function') {
    voice.transcribe = async (audio, opts) => {
      if (isHttp) return rpc('voice:transcribe', [audio, opts]);
      throw new Error(isMock ? 'Local STT is not available in preview mode' : 'Local STT is unavailable in this bridge');
    };
  }
  if (typeof voice.voices !== 'function') {
    voice.voices = async opts => {
      if (isHttp) return rpc('voice:voices', [opts]);
      return { voices: isMock ? ['default'] : [], defaultVoice: isMock ? 'default' : null, source: isMock ? 'preview' : 'none' };
    };
  }
  if (typeof voice.testTts !== 'function') {
    voice.testTts = async opts => {
      if (isHttp) return rpc('voice:testTts', [opts]);
      throw new Error(isMock ? 'Local TTS is not available in preview mode' : 'Local TTS is unavailable in this bridge');
    };
  }
  if (typeof voice.testStt !== 'function') {
    voice.testStt = async opts => {
      if (isHttp) return rpc('voice:testStt', [opts]);
      throw new Error(isMock ? 'Local STT is not available in preview mode' : 'Local STT is unavailable in this bridge');
    };
  }
  return bridge;
}

function ensureWorkspaceBridge(bridge) {
  if (!bridge) return bridge;
  if (!bridge.workspace || typeof bridge.workspace !== 'object') {
    try { bridge.workspace = {}; } catch (_) { return bridge; }
  }
  const ws = bridge.workspace;
  const isHttp = typeof HttpBridge !== 'undefined' && bridge instanceof HttpBridge;
  const isMock = typeof MockBridge !== 'undefined' && bridge instanceof MockBridge;
  if (typeof ws.status !== 'function') {
    ws.status = async () => {
      if (isHttp) return bridge._rpc('workspace:status');
      return { root: null, sandboxDir: null, isSandbox: false, writable: false, toolCount: 0, tools: [] };
    };
  }
  if (typeof ws.tools !== 'function') {
    ws.tools = async () => {
      if (isHttp) return bridge._rpc('workspace:tools');
      return [];
    };
  }
  if (isHttp || typeof ws.callTool !== 'function') {
    const originalCallTool = typeof ws.callTool === 'function' ? ws.callTool.bind(ws) : null;
    try {
      ws.callTool = async (name, args) => {
        if (isHttp) return bridge._rpc('workspace:callTool', [name, args]);
        if (originalCallTool) return originalCallTool(name, args);
        if (isMock) throw new Error('Local workspace tools are not available in preview mode');
        throw new Error('Local workspace tools are not available in this bridge');
      };
    } catch (_) { /* frozen Electron bridge already provides callTool */ }
  }
  return bridge;
}

/**
 * Uniform skills surface across Electron, HTTP live preview and the mock.
 * Electron provides window.blackMirror.skills from preload.cjs; the HTTP
 * bridge forwards the same IPC channels; offline preview returns an empty list.
 */
function ensureSkillsBridge(bridge) {
  if (!bridge) return bridge;
  if (!bridge.skills || typeof bridge.skills !== 'object') {
    try { bridge.skills = {}; } catch (_) { return bridge; }
  }
  const skills = bridge.skills;
  const isHttp = typeof HttpBridge !== 'undefined' && bridge instanceof HttpBridge;
  const isMock = typeof MockBridge !== 'undefined' && bridge instanceof MockBridge;
  const emptyList = () => ({ skills: [], errors: [], mcpSupported: false });
  const add = (name, fn) => {
    if (typeof skills[name] === 'function') return;
    try { skills[name] = fn; } catch (_) { /* frozen bridge already has the method */ }
  };
  add('list', async (opts) => {
    if (isHttp) return bridge._rpc('skills:list', [opts]);
    return emptyList();
  });
  add('get', async (name) => {
    if (isHttp) return bridge._rpc('skills:get', [name]);
    throw new Error(isMock ? 'Skills are not available in preview mode' : 'Skills are not available in this bridge');
  });
  add('readRef', async (name, ref) => {
    if (isHttp) return bridge._rpc('skills:readRef', [name, ref]);
    throw new Error(isMock ? 'Skill references are not available in preview mode' : 'Skill references are not available in this bridge');
  });
  add('toggle', async (name, enabled) => {
    if (isHttp) return bridge._rpc('skills:toggle', [name, enabled]);
    throw new Error(isMock ? 'Skills are not available in preview mode' : 'Skills are not available in this bridge');
  });
  add('saveUserSkill', async (skill) => {
    if (isHttp) return bridge._rpc('skills:saveUserSkill', [skill]);
    throw new Error(isMock ? 'Skills are not available in preview mode' : 'Skills are not available in this bridge');
  });
  add('deleteUserSkill', async (name) => {
    if (isHttp) return bridge._rpc('skills:deleteUserSkill', [name]);
    throw new Error(isMock ? 'Skills are not available in preview mode' : 'Skills are not available in this bridge');
  });
  add('importSkill', async (opts) => {
    if (isHttp) return bridge._rpc('skills:importSkill', [opts]);
    throw new Error(isMock ? 'Skills are not available in preview mode' : 'Skills are not available in this bridge');
  });
  add('exportSkill', async (name, opts) => {
    if (isHttp) return bridge._rpc('skills:exportSkill', [name, opts]);
    throw new Error(isMock ? 'Skills are not available in preview mode' : 'Skills are not available in this bridge');
  });
  add('loadWorkspaceAgentsMd', async (opts) => {
    if (isHttp) return bridge._rpc('skills:loadWorkspaceAgentsMd', [opts]);
    return { found: false, content: null, cached: false, workspaceRoot: null, source: 'unavailable' };
  });
  return bridge;
}

ensureMcpBridge(window.Bridge);
ensureWorkspaceBridge(window.Bridge);
ensureVoiceBridge(window.Bridge);
ensureSkillsBridge(window.Bridge);

/**
 * Uniform RPC cluster surface across Electron, live HTTP and mock bridges.
 * Older bridges without cluster methods fall back to an empty registry.
 */
function ensureClusterBridge(bridge) {
  if (!bridge) return bridge;
  if (!bridge.cluster || typeof bridge.cluster !== 'object') {
    try {
      bridge.cluster = {
        listNodes: async () => ({ nodes: [], totalVramBytes: 0, enabledEndpoints: '' }),
        addNode: async () => { throw new Error('RPC cluster is not available'); },
        updateNode: async () => { throw new Error('RPC cluster is not available'); },
        removeNode: async () => false,
        setEnabled: async () => { throw new Error('RPC cluster is not available'); },
        testNode: async () => ({ ok: false, error: 'RPC cluster is not available' })
      };
    } catch (_) { /* frozen bridge without cluster support */ }
    return bridge;
  }
  const cluster = bridge.cluster;
  if (typeof cluster.listNodes !== 'function') cluster.listNodes = async () => ({ nodes: [], totalVramBytes: 0, enabledEndpoints: '' });
  if (typeof cluster.addNode !== 'function') cluster.addNode = async () => { throw new Error('RPC cluster is not available'); };
  if (typeof cluster.updateNode !== 'function') cluster.updateNode = async () => { throw new Error('RPC cluster is not available'); };
  if (typeof cluster.removeNode !== 'function') cluster.removeNode = async () => false;
  if (typeof cluster.setEnabled !== 'function') cluster.setEnabled = async () => { throw new Error('RPC cluster is not available'); };
  if (typeof cluster.testNode !== 'function') cluster.testNode = async () => ({ ok: false, error: 'RPC cluster is not available' });
  return bridge;
}

ensureClusterBridge(window.Bridge);

/** Ensure KV-slot methods exist on older or live-web bridge surfaces. */
function ensureSlotBridge(bridge) {
  if (!bridge || !bridge.servers || typeof bridge.servers !== 'object') return bridge;
  const servers = bridge.servers;
  const isHttp = typeof HttpBridge !== 'undefined' && bridge instanceof HttpBridge;
  const add = (name, fn) => {
    if (typeof servers[name] === 'function') return;
    try { servers[name] = fn; } catch (_) { /* frozen bridge already has the method or cannot be extended */ }
  };
  add('listSlots', async id => {
    if (isHttp) return bridge._rpc('server:listSlots', [id]);
    return [];
  });
  add('saveSlot', async (id, slotId, filename) => {
    if (isHttp) return bridge._rpc('server:saveSlot', [id, slotId, filename]);
    throw new Error('KV slot save/restore is not available in preview mode');
  });
  add('restoreSlot', async (id, slotId, filename) => {
    if (isHttp) return bridge._rpc('server:restoreSlot', [id, slotId, filename]);
    throw new Error('KV slot save/restore is not available in preview mode');
  });
  return bridge;
}

ensureSlotBridge(window.Bridge);

if (window.LiveWeb && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', () => {
    if (window.Bridge && typeof window.Bridge.dispose === 'function') window.Bridge.dispose();
  });
}

// Compatibility alias used by the agent loop and external callers.
window.api = window.api || {};
window.api.mcpCallTool = (name, args, opts) => window.Bridge.mcp.callTool(name, args, opts);
window.api.mcpListTools = () => window.Bridge.mcp.listTools();
window.api.mcpStatus = () => window.Bridge.mcp.status();
window.api.workspaceCallTool = (name, args) => window.Bridge.workspace.callTool(name, args);
window.api.workspaceTools = () => window.Bridge.workspace.tools();
window.api.workspaceStatus = () => window.Bridge.workspace.status();
window.api.skillsList = opts => window.Bridge.skills.list(opts);
window.api.skillsGet = name => window.Bridge.skills.get(name);
window.api.skillsReadRef = (name, ref) => window.Bridge.skills.readRef(name, ref);
window.api.skillsLoadWorkspaceAgentsMd = opts => window.Bridge.skills.loadWorkspaceAgentsMd(opts);
