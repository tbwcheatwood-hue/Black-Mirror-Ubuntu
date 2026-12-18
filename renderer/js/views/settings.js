'use strict';
/* Settings view + shared UI helpers (toast, modal). */

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8790/mcp';
const DEFAULT_BRIDGE_TRANSPORT = 'stdio';
const DEFAULT_BRIDGE_COMMAND = 'tim-mcp-bridge';
const DEFAULT_MAX_AGENT_STEPS = 15;
const DEFAULT_VOICE_SETTINGS = Object.freeze({
  enabled: true,
  ttsUrl: 'http://127.0.0.1:8084',
  ttsModel: 'tts',
  ttsVoice: '',
  ttsSpeed: 1.0,
  sttUrl: 'http://127.0.0.1:8085',
  sttModel: 'whisper',
  sttLanguage: '',
  autoSpeak: false,
  pttHotkey: 'Ctrl+Shift+Space'
});

function normalizeBridgeSettings(input = {}) {
  const rawTransport = String(input.bridgeTransport == null ? DEFAULT_BRIDGE_TRANSPORT : input.bridgeTransport).trim().toLowerCase();
  const bridgeTransport = rawTransport === 'stdio' ? 'stdio' : (rawTransport === 'http' ? 'http' : null);
  if (!bridgeTransport) throw new Error('Bridge transport must be stdio or http');
  const rawCommand = String(input.bridgeCommand == null ? '' : input.bridgeCommand).trim();
  const bridgeCommand = rawCommand || null;
  const rawUrl = String(input.bridgeUrl == null ? '' : input.bridgeUrl).trim() || DEFAULT_BRIDGE_URL;
  let parsed = null;
  try { parsed = new URL(rawUrl); } catch (_) { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new Error('Bridge URL must start with http:// or https://');
  }
  const rawToken = String(input.bridgeToken == null ? '' : input.bridgeToken).trim();
  const rawRefreshToken = String(input.bridgeRefreshToken == null ? '' : input.bridgeRefreshToken).trim();
  const rawClientId = String(input.bridgeClientId == null ? '' : input.bridgeClientId).trim();
  const rawClientSecret = String(input.bridgeClientSecret == null ? '' : input.bridgeClientSecret).trim();
  const rawSteps = Number(input.maxAgentSteps);
  const maxAgentSteps = Number.isFinite(rawSteps)
    ? Math.max(1, Math.min(50, Math.round(rawSteps)))
    : DEFAULT_MAX_AGENT_STEPS;
  return {
    bridgeTransport,
    bridgeCommand,
    bridgeUrl: rawUrl,
    bridgeToken: rawToken || null,
    bridgeRefreshToken: rawRefreshToken || null,
    bridgeClientId: rawClientId || null,
    bridgeClientSecret: rawClientSecret || null,
    maxAgentSteps
  };
}

async function saveBridgeSettings(bridge, input = {}) {
  const settings = normalizeBridgeSettings(input);
  if (!bridge || typeof bridge.setConfig !== 'function') throw new Error('Settings bridge is unavailable');
  await bridge.setConfig('mcp.bridgeTransport', settings.bridgeTransport);
  await bridge.setConfig('mcp.bridgeCommand', settings.bridgeCommand);
  await bridge.setConfig('mcp.bridgeUrl', settings.bridgeUrl);
  await bridge.setConfig('mcp.bridgeToken', settings.bridgeToken);
  await bridge.setConfig('mcp.bridgeRefreshToken', settings.bridgeRefreshToken);
  await bridge.setConfig('mcp.bridgeClientId', settings.bridgeClientId);
  await bridge.setConfig('mcp.bridgeClientSecret', settings.bridgeClientSecret);
  await bridge.setConfig('mcp.maxAgentSteps', settings.maxAgentSteps);
  return settings;
}

function normalizeVoiceSettings(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const endpoint = (raw, fallback, label) => {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return fallback;
    let parsed;
    try { parsed = new URL(text); } catch (_) { throw new Error(`${label} must start with http:// or https://`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`${label} must start with http:// or https://`);
    }
    if (parsed.username || parsed.password) throw new Error(`${label} must not contain credentials`);
    return text.replace(/\/+$/, '');
  };
  const text = (value, fallback, max = 512) => {
    if (value === undefined || value === null) return fallback;
    const s = String(value).trim().slice(0, max);
    return s || fallback;
  };
  const rawSpeed = Number(src.ttsSpeed !== undefined ? src.ttsSpeed : src.speed);
  const ttsSpeed = Number.isFinite(rawSpeed)
    ? Math.min(4, Math.max(0.25, Math.round(rawSpeed * 100) / 100))
    : DEFAULT_VOICE_SETTINGS.ttsSpeed;
  return {
    enabled: src.enabled === undefined ? DEFAULT_VOICE_SETTINGS.enabled : !!src.enabled,
    ttsUrl: endpoint(src.ttsUrl, DEFAULT_VOICE_SETTINGS.ttsUrl, 'TTS endpoint URL'),
    ttsModel: text(src.ttsModel, DEFAULT_VOICE_SETTINGS.ttsModel, 128),
    ttsVoice: text(src.ttsVoice, '', 128),
    ttsSpeed,
    sttUrl: endpoint(src.sttUrl, DEFAULT_VOICE_SETTINGS.sttUrl, 'STT endpoint URL'),
    sttModel: text(src.sttModel, DEFAULT_VOICE_SETTINGS.sttModel, 128),
    sttLanguage: text(src.sttLanguage, '', 32),
    autoSpeak: src.autoSpeak === undefined ? DEFAULT_VOICE_SETTINGS.autoSpeak : !!src.autoSpeak,
    pttHotkey: text(src.pttHotkey, DEFAULT_VOICE_SETTINGS.pttHotkey, 64)
  };
}

async function saveVoiceSettings(bridge, input = {}) {
  const settings = normalizeVoiceSettings(input);
  if (!bridge || typeof bridge.setConfig !== 'function') throw new Error('Settings bridge is unavailable');
  await bridge.setConfig('voice', settings);
  return settings;
}

/* ---------- Agent Skill manager helpers (pure, also exported for Node tests) ---------- */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_TOOL_ITEM_RE = /^[A-Za-z0-9_.*?\-/:]+$/;

function parseAllowedTools(input) {
  const raw = Array.isArray(input) ? input.join(',') : String(input == null ? '' : input);
  return raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
}

function normalizeSkillForm(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const name = String(src.name == null ? '' : src.name).trim().toLowerCase();
  const command = String(src.command == null ? '' : src.command).trim().replace(/^\/+/, '').toLowerCase();
  const description = String(src.description == null ? '' : src.description).trim();
  const allowedTools = parseAllowedTools(src.allowedTools);
  const readOnly = src.readOnly === true || src.readOnly === 'true' || src.readOnly === 'on';
  return {
    name,
    command,
    description,
    allowedTools,
    allowedToolsText: allowedTools.join(', '),
    readOnly,
    body: String(src.body == null ? '' : src.body).replace(/\r\n/g, '\n').trim()
  };
}

function validateSkillForm(input = {}) {
  const form = normalizeSkillForm(input);
  const errors = {};
  if (!form.name) errors.name = 'Name is required';
  else if (!SKILL_NAME_RE.test(form.name)) errors.name = 'Use lowercase letters, digits and hyphens (max 64 chars)';
  if (form.command && !SKILL_NAME_RE.test(form.command)) errors.command = 'Command must be lowercase letters, digits and hyphens';
  if (!form.description) errors.description = 'Description is required';
  else if (form.description.length > 1024) errors.description = 'Description must be 1024 characters or fewer';
  const badTools = form.allowedTools.filter(t => !SKILL_TOOL_ITEM_RE.test(t));
  if (badTools.length) errors.allowedTools = `Invalid tool pattern: ${badTools.join(', ')}`;
  const ok = Object.keys(errors).length === 0;
  return { ok, errors, error: ok ? null : Object.values(errors).join('; '), form };
}

function yamlScalar(value) {
  const s = String(value == null ? '' : value);
  if (!s) return "''";
  if (/^[A-Za-z0-9 _./()*?-]+$/.test(s) && !/^[\s*&!|>%@`#-]/.test(s) && !/:\s|\s#/.test(s)) return s;
  return JSON.stringify(s);
}

function buildSkillMarkdown(input = {}) {
  const v = validateSkillForm(input);
  if (!v.ok) throw new Error(v.error);
  const form = v.form;
  const lines = ['---', `name: ${yamlScalar(form.name)}`, `description: ${yamlScalar(form.description)}`];
  if (form.command) lines.push(`command: ${yamlScalar('/' + form.command)}`);
  if (form.readOnly) lines.push('readOnly: true');
  if (form.allowedTools.length) {
    lines.push('allowed-tools:');
    for (const tool of form.allowedTools) lines.push(`  - ${yamlScalar(tool)}`);
  }
  lines.push('---', '', form.body || '');
  return lines.join('\n').replace(/\s+$/, '') + '\n';
}

function normalizeSkillsList(payload) {
  const errors = [];
  let rawList = [];
  let mcpSupported = false;
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.skills)) rawList = payload.skills;
    if (Array.isArray(payload.errors)) errors.push(...payload.errors.map(e => String(e)));
    mcpSupported = !!payload.mcpSupported;
  }
  const skills = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name == null ? '' : item.name).trim();
    if (!name) continue;
    const source = String(item.source == null ? '' : item.source).trim();
    let origin = String(item.origin == null ? '' : item.origin).trim().toLowerCase();
    if (!origin) origin = source.startsWith('mcp:') ? 'mcp' : (source === 'user' ? 'user' : 'builtin');
    if (origin.startsWith('mcp')) origin = 'mcp';
    skills.push({
      ...item,
      name,
      command: String(item.command == null ? '' : item.command).trim().replace(/^\/+/, ''),
      description: String(item.description == null ? '' : item.description).trim(),
      allowedTools: Array.isArray(item.allowedTools) ? item.allowedTools.map(v => String(v)) : parseAllowedTools(item.allowedTools),
      readOnly: item.readOnly === true,
      source: source || origin,
      origin,
      enabled: item.enabled === undefined ? true : item.enabled !== false
    });
  }
  return { skills, errors, mcpSupported };
}

const SettingsView = (() => {
  const $ = id => document.getElementById(id);
  const state = { config: null, schema: [], mcpServers: [], skills: [], skillsStatus: { errors: [], mcpSupported: false } };

  async function init() {
    state.config = await window.Bridge.getConfig();
    state.schema = await window.Bridge.engines.paramSchema();
    renderNetwork();
    await renderGateway();
    renderParams();
    renderChat();
    renderVoice();
    renderMcp();
    await renderSkills();
    renderDiag();
    await renderDaemon();
  }

  function renderNetwork() {
    const box = $('settings-network');
    const bindSel = BMUtil.el('select', {}, [
      BMUtil.el('option', { value: '127.0.0.1', text: '127.0.0.1 — localhost only (recommended)' }),
      BMUtil.el('option', { value: '0.0.0.0', text: '0.0.0.0 — reachable from your LAN' })
    ]);
    bindSel.value = state.config.network.bind || '127.0.0.1';
    const portInput = BMUtil.el('input', { type: 'number', value: state.config.network.defaultPort });
    const save = BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save network settings', onclick: async () => {
      try {
        await window.Bridge.setConfig('network.bind', bindSel.value);
        await window.Bridge.setConfig('network.defaultPort', Number(portInput.value));
        toast('Network settings saved — new servers will use them', 'ok');
        if (bindSel.value === '0.0.0.0') toast('Reminder: 0.0.0.0 exposes your API to the local network without authentication.', 'warn');
      } catch (e) { toast(e.message, 'err'); }
    } });
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Default network binding' }), bindSel,
      BMUtil.el('span', { class: 'hint', text: '127.0.0.1 keeps the OpenAI-compatible API private. 0.0.0.0 lets other devices on your network use your models — there is no authentication, so use this only on trusted networks. Existing running servers keep their current binding until restarted.' })
    ]));
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Default API port' }), portInput,
      BMUtil.el('span', { class: 'hint', text: 'llama.cpp builds default to 8081/8082/8083 per engine; Ollama uses 11434 and Lemonade 8000. Ports in use are detected before launch.' })
    ]));
    box.appendChild(save);
  }

  async function renderGateway() {
    const layout = document.querySelector('.settings-layout');
    if (!layout) return;
    let panel = $('settings-gateway-panel');
    if (!panel) {
      panel = BMUtil.el('div', { class: 'panel glass', id: 'settings-gateway-panel' });
      layout.insertBefore(panel, layout.children[1] || null);
    }
    panel.innerHTML = '';
    panel.appendChild(BMUtil.el('h3', { text: 'Unified OpenAI gateway' }));

    const cfg = {
      enabled: true, bind: '127.0.0.1', port: 11435, apiKey: null, autoLoad: true,
      requestTimeoutMs: 180000, idleTtlSeconds: 600, swapOnLoad: true, ...(state.config.gateway || {})
    };

    let status = null;
    if (window.Bridge.gateway && typeof window.Bridge.gateway.status === 'function') {
      try { status = await window.Bridge.gateway.status(); } catch (_) { /* preview/error */ }
    }
    const statusBox = BMUtil.el('div', {});
    const paintStatus = (st) => {
      status = st || status;
      statusBox.innerHTML = '';
      const running = !!(status && status.running);
      statusBox.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
        BMUtil.el('span', { class: `badge ${running ? 'badge-on' : (status && status.error ? 'badge-err' : '')}`, text: running ? 'running' : 'stopped' }),
        BMUtil.el('span', { class: 'mono small', text: (status && status.baseUrl) || `http://${cfg.bind === '0.0.0.0' ? '127.0.0.1' : cfg.bind}:${cfg.port}/v1` }),
        BMUtil.el('span', { class: 'badge', text: status && status.authEnabled ? 'Bearer auth on' : 'no auth' })
      ]));
      if (status && status.error) statusBox.appendChild(BMUtil.el('div', { class: 'model-err small', text: status.error }));
      if (running) {
        statusBox.appendChild(BMUtil.el('div', { class: 'hint', text: `Active requests: ${status.activeRequests || 0} · loaded servers: ${(status.activeServers || []).length}` }));
      }
    };
    paintStatus(status);
    panel.appendChild(statusBox);

    panel.appendChild(BMUtil.el('p', { class: 'hint', text: 'One port for every client. Routes /v1/models, /v1/chat/completions (streaming or not), /v1/completions and /v1/embeddings by the requested model ID. Unloaded library models can be loaded automatically; idle managed models are stopped to free VRAM.' }));

    const enabled = BMUtil.el('input', { type: 'checkbox' }); enabled.checked = cfg.enabled !== false;
    const portInput = BMUtil.el('input', { type: 'number', min: 1, max: 65535, value: cfg.port || 11435 });
    const bindSel = BMUtil.el('select');
    for (const [value, label] of [
      ['127.0.0.1', '127.0.0.1 — this machine only (recommended)'],
      ['0.0.0.0', '0.0.0.0 — LAN / Tailscale reachable'],
      ['__custom', 'Specific interface IP…']
    ]) bindSel.appendChild(BMUtil.el('option', { value, text: label }));
    const listedBind = ['127.0.0.1', '0.0.0.0'].includes(cfg.bind || '');
    bindSel.value = listedBind ? (cfg.bind || '127.0.0.1') : '__custom';
    const customBind = BMUtil.el('input', { type: 'text', placeholder: 'e.g. 100.64.0.10 or 192.168.1.20', value: listedBind ? '' : (cfg.bind || '') });
    customBind.style.display = listedBind ? 'none' : '';
    bindSel.addEventListener('change', () => {
      customBind.style.display = bindSel.value === '__custom' ? '' : 'none';
      if (bindSel.value !== '__custom') customBind.value = bindSel.value;
    });

    const autoLoad = BMUtil.el('input', { type: 'checkbox' }); autoLoad.checked = cfg.autoLoad !== false;
    const swapOnLoad = BMUtil.el('input', { type: 'checkbox' }); swapOnLoad.checked = cfg.swapOnLoad !== false;
    const idleInput = BMUtil.el('input', { type: 'number', min: 0, step: 1, value: cfg.idleTtlSeconds !== undefined ? cfg.idleTtlSeconds : 600 });
    const timeoutInput = BMUtil.el('input', { type: 'number', min: 1, step: 5, value: Math.max(1, Math.round((cfg.requestTimeoutMs || 180000) / 1000)) });

    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('label', { class: 'check' }, [enabled, BMUtil.el('span', { text: 'Start the unified gateway with the app' })]),
      BMUtil.el('span', { class: 'hint', text: 'Disable to keep the port closed; running model servers remain unchanged.' })
    ]));
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Gateway port' }), portInput,
      BMUtil.el('span', { class: 'hint', text: 'Default 11435. Clients use http://HOST:PORT/v1 as their OpenAI base URL.' })
    ]));
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Bind address' }), bindSel,
      BMUtil.el('span', { class: 'hint', text: 'Use 127.0.0.1 for local-only access, 0.0.0.0 for LAN, or a specific interface/Tailscale IP.' })
    ]));
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [customBind, BMUtil.el('span', { class: 'hint', text: 'Required only when “Specific interface IP” is selected.' })]));
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('label', { class: 'check' }, [autoLoad, BMUtil.el('span', { text: 'Auto-load unloaded library models on request' })]),
      BMUtil.el('span', { class: 'hint', text: `Requests wait up to the load timeout for the model to become ready.` })
    ]));
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('label', { class: 'check' }, [swapOnLoad, BMUtil.el('span', { text: 'Unload idle auto-loaded models before loading another' })]),
      BMUtil.el('span', { class: 'hint', text: 'Frees VRAM for the newly requested model; servers with active requests are never stopped.' })
    ]));
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Load timeout (s)' }), timeoutInput,
      BMUtil.el('span', { text: 'Idle unload (s, 0 = never)' }), idleInput
    ]));

    let apiKey = cfg.apiKey || '';
    const keyInput = BMUtil.el('input', { type: 'text', class: 'mono', placeholder: 'Not set — authentication is off' });
    keyInput.value = apiKey;
    keyInput.readOnly = true;
    const keyBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: apiKey ? '⟳ Rotate key' : 'Generate API key' });
    const copyBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Copy key' });
    const clearBtn = BMUtil.el('button', { class: 'btn btn-danger btn-sm', text: 'Disable auth' });
    clearBtn.disabled = !apiKey;
    const syncKeyUi = () => {
      keyInput.value = apiKey;
      keyBtn.textContent = apiKey ? '⟳ Rotate key' : 'Generate API key';
      clearBtn.disabled = !apiKey;
      state.config.gateway = { ...(state.config.gateway || {}), apiKey: apiKey || null };
    };
    const refreshStatus = async () => {
      if (!window.Bridge.gateway || !window.Bridge.gateway.status) return;
      try { paintStatus(await window.Bridge.gateway.status()); } catch (_) { /* keep old */ }
    };
    keyBtn.addEventListener('click', async () => {
      try {
        const k = await window.Bridge.gateway[apiKey ? 'rotateKey' : 'generateKey']();
        apiKey = k || '';
        syncKeyUi();
        await refreshStatus();
        toast(apiKey ? 'API key generated — copy it before rotating again' : 'No key returned', apiKey ? 'ok' : 'err', 5000);
      } catch (e) { toast(e.message, 'err'); }
    });
    copyBtn.addEventListener('click', async () => {
      if (!apiKey) { toast('No API key set', 'warn'); return; }
      try { await navigator.clipboard.writeText(apiKey); toast('API key copied', 'ok'); }
      catch (_) { toast('Clipboard unavailable — select and copy the key field', 'warn'); }
    });
    clearBtn.addEventListener('click', async () => {
      try {
        await window.Bridge.gateway.clearKey();
        apiKey = '';
        syncKeyUi();
        await refreshStatus();
        toast('Authentication disabled — gateway accepts unauthenticated requests from the bound interface', 'warn', 5000);
      } catch (e) { toast(e.message, 'err'); }
    });
    panel.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Bearer API key' }), keyInput,
      BMUtil.el('span', { class: 'hint', text: 'Sent as Authorization: Bearer <key>. Leave unset to disable authentication on loopback. LAN/tailnet binds require a key.' })
    ]));
    panel.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px' }, [keyBtn, copyBtn, clearBtn]));

    const saveBtn = BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save & apply gateway settings' });
    const startBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '▶ Start' });
    const stopBtn = BMUtil.el('button', { class: 'btn btn-danger btn-sm', text: '■ Stop' });
    saveBtn.addEventListener('click', async () => {
      const rawBind = bindSel.value === '__custom' ? customBind.value.trim() : bindSel.value;
      const port = Number(portInput.value);
      if (!rawBind) { toast('Enter a bind address first', 'warn'); return; }
      if (!Number.isInteger(port) || port < 1 || port > 65535) { toast('Gateway port must be between 1 and 65535', 'warn'); return; }
      const idleTtlSeconds = Math.max(0, Number(idleInput.value) || 0);
      const requestTimeoutMs = Math.max(1, Math.round(Number(timeoutInput.value) || 180)) * 1000;
      try {
        await window.Bridge.setConfig('gateway.enabled', enabled.checked);
        await window.Bridge.setConfig('gateway.bind', rawBind);
        await window.Bridge.setConfig('gateway.port', port);
        await window.Bridge.setConfig('gateway.autoLoad', autoLoad.checked);
        await window.Bridge.setConfig('gateway.swapOnLoad', swapOnLoad.checked);
        await window.Bridge.setConfig('gateway.requestTimeoutMs', requestTimeoutMs);
        await window.Bridge.setConfig('gateway.idleTtlSeconds', idleTtlSeconds);
        state.config.gateway = { ...(state.config.gateway || {}), enabled: enabled.checked, bind: rawBind, port, autoLoad: autoLoad.checked, swapOnLoad: swapOnLoad.checked, requestTimeoutMs, idleTtlSeconds };
        let st = null;
        if (window.Bridge.gateway && typeof window.Bridge.gateway.applyConfig === 'function') st = await window.Bridge.gateway.applyConfig();
        else if (window.Bridge.gateway && window.Bridge.gateway.status) st = await window.Bridge.gateway.status();
        paintStatus(st);
        toast(enabled.checked ? 'Gateway settings saved and applied' : 'Gateway settings saved — gateway disabled', 'ok');
        if (rawBind !== '127.0.0.1' && !apiKey) {
          toast('The gateway requires an API key to bind beyond loopback. Generate a key, then save again.', 'warn', 6000);
        }
      } catch (e) { toast(e.message, 'err', 6000); await refreshStatus(); }
    });
    startBtn.addEventListener('click', async () => {
      try { const st = await window.Bridge.gateway.start(); paintStatus(st); toast('Gateway started', 'ok'); }
      catch (e) { toast(e.message, 'err', 6000); await refreshStatus(); }
    });
    stopBtn.addEventListener('click', async () => {
      try { const st = await window.Bridge.gateway.stop(); paintStatus(st); toast('Gateway stopped', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    });
    panel.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px' }, [saveBtn, startBtn, stopBtn]));
    panel.appendChild(BMUtil.el('p', { class: 'hint', style: 'margin-top:8px', text: 'Authentication, auto-load, idle TTL and swap behaviour apply immediately. Changing the port or bind restarts the gateway.' }));
  }

  function renderParams() {
    const box = $('settings-params');
    box.innerHTML = '';
    const grid = BMUtil.el('div', { class: 'launch-grid' });
    const inputs = {};
    for (const f of state.schema) {
      const val = state.config.params[f.id] ?? f.default;
      let input;
      if (f.type === 'enum') input = BMUtil.el('select', {}, f.options.map(o => BMUtil.el('option', { value: o, text: o, selected: o === val ? '' : null })));
      else if (f.type === 'bool') { input = BMUtil.el('input', { type: 'checkbox' }); input.checked = !!val; }
      else input = BMUtil.el('input', { type: 'number', min: f.min, max: f.max, step: f.step || 1, value: val });
      inputs[f.id] = input;
      grid.appendChild(BMUtil.el('label', {}, [BMUtil.el('span', { text: f.label }), input]));
    }
    box.appendChild(grid);
    box.appendChild(BMUtil.el('button', { class: 'btn btn-primary btn-sm', style: 'margin-top:10px', text: 'Save defaults', onclick: async () => {
      try {
        const patch = {};
        for (const f of state.schema) patch[f.id] = f.type === 'bool' ? inputs[f.id].checked : (f.type === 'int' || f.type === 'float' ? Number(inputs[f.id].value) : inputs[f.id].value);
        state.config.params = await window.Bridge.setParams(patch);
        toast('Default inference parameters saved', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    } }));
    box.appendChild(BMUtil.el('p', { class: 'hint', style: 'margin-top:8px', text: 'Defaults apply to new servers and new chats. Per-model profiles (Model Library → card → details) override these for a specific model.' }));
  }

  function renderChat() {
    const box = $('settings-chat');
    const showThinking = BMUtil.el('input', { type: 'checkbox' });
    showThinking.checked = state.config.chat.showThinking !== false;
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('label', { class: 'check' }, [showThinking, BMUtil.el('span', { text: 'Display thinking / reasoning output when the model provides it' })]),
      BMUtil.el('span', { class: 'hint', text: 'Works with models that emit reasoning (llama.cpp --reasoning-format deepseek, Ollama thinking models, <think> tags).' })
    ]));
    box.appendChild(BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save', onclick: async () => {
      try {
        await window.Bridge.setConfig('chat.showThinking', showThinking.checked);
        toast('Saved', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    } }));
  }

  function renderVoice() {
    const box = $('settings-voice');
    if (!box) return;
    box.innerHTML = '';
    let cfg;
    try { cfg = normalizeVoiceSettings((state.config && state.config.voice) || {}); }
    catch (_) { cfg = normalizeVoiceSettings({}); }
    const row = (label, input, hint) => BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: label }), input,
      hint ? BMUtil.el('span', { class: 'hint', text: hint }) : null
    ]);
    const enabled = BMUtil.el('input', { type: 'checkbox' }); enabled.checked = cfg.enabled;
    const autoSpeak = BMUtil.el('input', { type: 'checkbox' }); autoSpeak.checked = cfg.autoSpeak;
    const ttsUrl = BMUtil.el('input', { type: 'text', class: 'mono', value: cfg.ttsUrl, placeholder: DEFAULT_VOICE_SETTINGS.ttsUrl });
    const ttsModel = BMUtil.el('input', { type: 'text', value: cfg.ttsModel, placeholder: 'tts' });
    const voicesList = BMUtil.el('datalist', { id: 'voice-list' });
    const ttsVoice = BMUtil.el('input', { type: 'text', value: cfg.ttsVoice, placeholder: 'Voice name / speaker (optional)', list: 'voice-list' });
    const ttsSpeed = BMUtil.el('input', { type: 'number', min: 0.25, max: 4, step: 0.05, value: cfg.ttsSpeed });
    const sttUrl = BMUtil.el('input', { type: 'text', class: 'mono', value: cfg.sttUrl, placeholder: DEFAULT_VOICE_SETTINGS.sttUrl });
    const sttModel = BMUtil.el('input', { type: 'text', value: cfg.sttModel, placeholder: 'whisper' });
    const sttLanguage = BMUtil.el('input', { type: 'text', value: cfg.sttLanguage, placeholder: 'auto / en / de' });
    const pttHotkey = BMUtil.el('input', { type: 'text', class: 'mono', value: cfg.pttHotkey, placeholder: 'Ctrl+Shift+Space' });
    const result = BMUtil.el('div', { class: 'small dim voice-result' });
    const setResult = (text, ok) => {
      result.textContent = text || '';
      result.className = 'small voice-result ' + (ok === true ? 'voice-ok' : ok === false ? 'model-err' : 'dim');
    };
    const collect = () => ({
      enabled: enabled.checked,
      ttsUrl: ttsUrl.value,
      ttsModel: ttsModel.value,
      ttsVoice: ttsVoice.value,
      ttsSpeed: ttsSpeed.value,
      sttUrl: sttUrl.value,
      sttModel: sttModel.value,
      sttLanguage: sttLanguage.value,
      autoSpeak: autoSpeak.checked,
      pttHotkey: pttHotkey.value
    });
    const syncInputs = (saved) => {
      enabled.checked = saved.enabled;
      autoSpeak.checked = saved.autoSpeak;
      ttsUrl.value = saved.ttsUrl;
      ttsModel.value = saved.ttsModel;
      ttsVoice.value = saved.ttsVoice;
      ttsSpeed.value = saved.ttsSpeed;
      sttUrl.value = saved.sttUrl;
      sttModel.value = saved.sttModel;
      sttLanguage.value = saved.sttLanguage;
      pttHotkey.value = saved.pttHotkey;
    };
    // Keep the settings form in sync when chat toggles Auto-Speak.
    if (box._voiceSettingsListener) window.removeEventListener('bm:voice-settings', box._voiceSettingsListener);
    box._voiceSettingsListener = (e) => {
      if (!e || !e.detail) return;
      try {
        const next = normalizeVoiceSettings(e.detail);
        state.config = state.config || {};
        state.config.voice = next;
        syncInputs(next);
      } catch (_) { /* ignore invalid event detail */ }
    };
    window.addEventListener('bm:voice-settings', box._voiceSettingsListener);

    const saveBtn = BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save voice settings', onclick: async () => {
      try {
        const saved = await saveVoiceSettings(window.Bridge, collect());
        state.config.voice = saved;
        syncInputs(saved);
        try { window.dispatchEvent(new CustomEvent('bm:voice-settings', { detail: saved })); } catch (_) { /* non-fatal */ }
        setResult('Saved local voice settings.', true);
        toast('Voice settings saved', 'ok');
      } catch (e) { setResult(e.message, false); toast(e.message, 'err'); }
    } });

    const discoverBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⌕ Discover voices', onclick: async () => {
      const voiceBridge = window.Bridge && window.Bridge.voice;
      if (!voiceBridge || typeof voiceBridge.voices !== 'function') { setResult('Voice bridge unavailable', false); return; }
      discoverBtn.disabled = true;
      try {
        const current = normalizeVoiceSettings(collect());
        const res = await voiceBridge.voices({ ttsUrl: current.ttsUrl });
        voicesList.innerHTML = '';
        for (const v of (res && res.voices) || []) {
          voicesList.appendChild(BMUtil.el('option', { value: typeof v === 'string' ? v : (v.id || v.name || '') }));
        }
        if (res && res.error) {
          setResult(`Voice discovery failed: ${res.error}`, false);
        } else {
          const names = (res && res.voices) || [];
          if (!ttsVoice.value && res && res.defaultVoice) ttsVoice.value = res.defaultVoice;
          setResult(names.length ? `Found ${names.length} voice(s): ${names.slice(0, 8).join(', ')}` : 'Endpoint answered but listed no voices — enter a voice name manually.', names.length ? true : null);
        }
      } catch (e) { setResult(`Voice discovery failed: ${e.message}`, false); }
      finally { discoverBtn.disabled = false; }
    } });

    const testTtsBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '▶ Test TTS', onclick: async () => {
      const voiceBridge = window.Bridge && window.Bridge.voice;
      if (!voiceBridge || typeof voiceBridge.testTts !== 'function') { setResult('Voice bridge unavailable', false); return; }
      testTtsBtn.disabled = true;
      setResult('Synthesizing local test phrase…');
      try {
        const current = normalizeVoiceSettings(collect());
        const res = await voiceBridge.testTts({ ttsUrl: current.ttsUrl, model: current.ttsModel, voice: current.ttsVoice, speed: current.ttsSpeed });
        setResult(`TTS OK — received ${res.bytes || 0} bytes (${res.mime || 'audio'})`, true);
      } catch (e) { setResult(`Test TTS failed: ${e.message}`, false); toast(`Test TTS failed: ${e.message}`, 'err', 5000); }
      finally { testTtsBtn.disabled = false; }
    } });

    const testSttBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '▶ Test STT', onclick: async () => {
      const voiceBridge = window.Bridge && window.Bridge.voice;
      if (!voiceBridge || typeof voiceBridge.testStt !== 'function') { setResult('Voice bridge unavailable', false); return; }
      testSttBtn.disabled = true;
      setResult('Sending a short silent test clip to local STT…');
      try {
        const current = normalizeVoiceSettings(collect());
        const res = await voiceBridge.testStt({ sttUrl: current.sttUrl, model: current.sttModel, language: current.sttLanguage });
        setResult(`STT OK — ${res.text ? `transcript: "${res.text}"` : 'endpoint accepted the clip (silent test audio)'}`, true);
      } catch (e) { setResult(`Test STT failed: ${e.message}`, false); toast(`Test STT failed: ${e.message}`, 'err', 5000); }
      finally { testSttBtn.disabled = false; }
    } });

    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('label', { class: 'check' }, [enabled, BMUtil.el('span', { text: 'Enable local voice mode (TTS playback + push-to-talk STT)' })]),
      BMUtil.el('span', { class: 'hint', text: 'Endpoints are local OpenAI-compatible servers (for example llama-server with a TTS model and whisper.cpp server). No cloud service is used.' })
    ]));
    box.appendChild(row('TTS endpoint URL', ttsUrl, 'Base URL of the local /v1/audio/speech server; /v1 is added when omitted.'));
    box.appendChild(row('TTS model', ttsModel, 'Model name sent to /v1/audio/speech.'));
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'TTS voice' }),
      BMUtil.el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [ttsVoice, discoverBtn]),
      voicesList,
      BMUtil.el('span', { class: 'hint', text: 'Optional voice/speaker name. Discover queries GET /props on the local TTS server.' })
    ]));
    box.appendChild(row('Speaking speed (0.25–4.0)', ttsSpeed, 'Clamped between 0.25× and 4.0× before sending to the endpoint.'));
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('label', { class: 'check' }, [autoSpeak, BMUtil.el('span', { text: 'Auto-speak assistant replies in chat' })]),
      BMUtil.el('span', { class: 'hint', text: 'Replies are chunked by sentence/paragraph and played through the Web Audio API. A Stop-Audio button is always available.' })
    ]));
    box.appendChild(row('STT endpoint URL', sttUrl, 'Base URL of the local /v1/audio/transcriptions server (e.g. whisper.cpp). /v1 is added when omitted.'));
    box.appendChild(row('STT model', sttModel, 'Model name sent to /v1/audio/transcriptions.'));
    box.appendChild(row('STT language', sttLanguage, 'Optional language hint (for example en). Leave empty for auto-detect.'));
    box.appendChild(row('Push-to-talk hotkey', pttHotkey, 'Hold this key in Chat to record; release to transcribe into the composer. The microphone button also works as a toggle.'));
    box.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px' }, [saveBtn, testTtsBtn, testSttBtn]));
    box.appendChild(result);
    box.appendChild(BMUtil.el('p', { class: 'hint', style: 'margin-top:8px', text: 'Voice stays on this machine. Microphone recording only starts after you press the mic button or hold the push-to-talk hotkey.' }));
  }

  function splitArgs(text) {
    const out = [];
    let cur = '';
    let quote = null;
    for (const ch of String(text || '')) {
      if (quote) {
        if (ch === quote) quote = null;
        else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (cur) { out.push(cur); cur = ''; }
      } else {
        cur += ch;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  function renderMcp() {
    const box = $('settings-mcp');
    if (!box) return;
    box.innerHTML = '';
    const cfgMcp = (state.config && state.config.mcp) || {};
    const servers = Array.isArray(cfgMcp.servers) ? cfgMcp.servers.map(s => ({ ...s })) : [];
    const rows = BMUtil.el('div');

    const configuredUrl = cfgMcp.bridgeUrl || DEFAULT_BRIDGE_URL;
    const inferredTransport = cfgMcp.bridgeTransport
      ? (String(cfgMcp.bridgeTransport).toLowerCase() === 'http' ? 'http' : 'stdio')
      : (configuredUrl === DEFAULT_BRIDGE_URL ? DEFAULT_BRIDGE_TRANSPORT : 'http');
    const bridgeCfg = {
      bridgeTransport: inferredTransport,
      bridgeCommand: cfgMcp.bridgeCommand || '',
      bridgeUrl: configuredUrl,
      bridgeToken: cfgMcp.bridgeToken || '',
      bridgeRefreshToken: cfgMcp.bridgeRefreshToken || '',
      bridgeClientId: cfgMcp.bridgeClientId || '',
      bridgeClientSecret: cfgMcp.bridgeClientSecret || '',
      maxAgentSteps: cfgMcp.maxAgentSteps || DEFAULT_MAX_AGENT_STEPS
    };
    const bridgeTransportSelect = BMUtil.el('select', {}, [
      BMUtil.el('option', { value: 'stdio', text: 'stdio (local tim-mcp-bridge launcher)' }),
      BMUtil.el('option', { value: 'http', text: 'HTTP (Streamable HTTP / SSE endpoint)' })
    ]);
    bridgeTransportSelect.value = bridgeCfg.bridgeTransport;
    const bridgeCommandInput = BMUtil.el('input', { type: 'text', class: 'mono', value: bridgeCfg.bridgeCommand, placeholder: DEFAULT_BRIDGE_COMMAND });
    const bridgeUrlInput = BMUtil.el('input', { type: 'text', class: 'mono', value: bridgeCfg.bridgeUrl, placeholder: DEFAULT_BRIDGE_URL });
    const bridgeTokenInput = BMUtil.el('input', { type: 'password', class: 'mono', value: bridgeCfg.bridgeToken, placeholder: 'Optional bearer token' });
    const bridgeRefreshTokenInput = BMUtil.el('input', { type: 'password', class: 'mono', value: bridgeCfg.bridgeRefreshToken, placeholder: 'Optional refresh token' });
    const bridgeClientIdInput = BMUtil.el('input', { type: 'text', class: 'mono', value: bridgeCfg.bridgeClientId, placeholder: 'OAuth client ID' });
    const bridgeClientSecretInput = BMUtil.el('input', { type: 'password', class: 'mono', value: bridgeCfg.bridgeClientSecret, placeholder: 'OAuth client secret' });
    const maxStepsInput = BMUtil.el('input', { type: 'number', min: 1, max: 50, step: 1, value: bridgeCfg.maxAgentSteps });
    const bridgeResult = BMUtil.el('div', { class: 'mcp-bridge-result small dim' });
    const renderBridgeResult = (tools, status) => {
      bridgeResult.innerHTML = '';
      bridgeResult.appendChild(BMUtil.el('div', { class: 'mcp-tool-line' }, [
        BMUtil.el('span', { class: 'badge ' + (status && status.connected ? 'badge-on' : 'badge-off'), text: status && status.connected ? 'connected' : 'disconnected' }),
        BMUtil.el('span', { text: ` ${tools.length} tool(s)` })
      ]));
      for (const t of tools) {
        const fn = t && t.function ? t.function : t;
        bridgeResult.appendChild(BMUtil.el('div', { class: 'mcp-tool-line mono small', text: '  ' + (fn.name || 'tool') + (fn.description ? ' — ' + fn.description : '') }));
      }
      if (!tools.length) bridgeResult.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No tools discovered.' }));
    };
    const collectBridgeForm = () => ({
      bridgeTransport: bridgeTransportSelect.value,
      bridgeCommand: bridgeCommandInput.value,
      bridgeUrl: bridgeUrlInput.value,
      bridgeToken: bridgeTokenInput.value,
      bridgeRefreshToken: bridgeRefreshTokenInput.value,
      bridgeClientId: bridgeClientIdInput.value,
      bridgeClientSecret: bridgeClientSecretInput.value,
      maxAgentSteps: maxStepsInput.value
    });
    const saveBridgeBtn = BMUtil.el('button', {
      class: 'btn btn-primary btn-sm', text: 'Save bridge settings',
      onclick: async () => {
        try {
          const saved = await saveBridgeSettings(window.Bridge, collectBridgeForm());
          state.config.mcp = { ...(state.config.mcp || {}), ...saved };
          bridgeTransportSelect.value = saved.bridgeTransport;
          bridgeCommandInput.value = saved.bridgeCommand || '';
          bridgeUrlInput.value = saved.bridgeUrl;
          bridgeTokenInput.value = saved.bridgeToken || '';
          bridgeRefreshTokenInput.value = saved.bridgeRefreshToken || '';
          bridgeClientIdInput.value = saved.bridgeClientId || '';
          bridgeClientSecretInput.value = saved.bridgeClientSecret || '';
          maxStepsInput.value = saved.maxAgentSteps;
          syncBridgeTransportUi();
          toast('MCP bridge settings saved', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      }
    });
    const oauthBridgeBtn = BMUtil.el('button', {
      class: 'btn btn-primary btn-sm', text: 'Connect with OAuth',
      onclick: async () => {
        const mcp = (window.Bridge && window.Bridge.mcp) || {};
        if (typeof mcp.oauthConnect !== 'function') {
          toast('OAuth login is only available in the desktop app', 'err');
          return;
        }
        const originalText = oauthBridgeBtn.textContent;
        oauthBridgeBtn.disabled = true;
        oauthBridgeBtn.textContent = 'Waiting for browser…';
        bridgeResult.textContent = 'Opening the bridge consent page in your browser…';
        try {
          const existingMcp = (state.config && state.config.mcp) || {};
          const settings = normalizeBridgeSettings({
            ...collectBridgeForm(),
            bridgeToken: existingMcp.bridgeToken,
            bridgeRefreshToken: existingMcp.bridgeRefreshToken,
            bridgeClientId: existingMcp.bridgeClientId,
            bridgeClientSecret: existingMcp.bridgeClientSecret
          });
          await saveBridgeSettings(window.Bridge, settings);
          state.config.mcp = { ...existingMcp, ...settings };
          await mcp.oauthConnect();
          const cfg = await window.Bridge.getConfig();
          state.config = cfg;
          const savedMcp = (cfg && cfg.mcp) || {};
          bridgeTransportSelect.value = savedMcp.bridgeTransport || settings.bridgeTransport;
          bridgeCommandInput.value = savedMcp.bridgeCommand || '';
          bridgeUrlInput.value = savedMcp.bridgeUrl || settings.bridgeUrl;
          bridgeTokenInput.value = savedMcp.bridgeToken || '';
          bridgeRefreshTokenInput.value = savedMcp.bridgeRefreshToken || '';
          bridgeClientIdInput.value = savedMcp.bridgeClientId || '';
          bridgeClientSecretInput.value = savedMcp.bridgeClientSecret || '';
          maxStepsInput.value = savedMcp.maxAgentSteps || settings.maxAgentSteps;
          syncBridgeTransportUi();
          let listed = null;
          if (typeof mcp.listTools === 'function') listed = await mcp.listTools();
          const tools = Array.isArray(listed) ? listed : ((listed && listed.tools) || []);
          const status = (listed && listed.status) || (typeof mcp.status === 'function' ? await mcp.status() : null);
          renderBridgeResult(tools, status);
          toast('Connected to tim-mcp-bridge', 'ok');
        } catch (e) {
          bridgeResult.textContent = 'OAuth connection failed: ' + e.message;
          toast(e.message, 'err', 5000);
        } finally {
          oauthBridgeBtn.disabled = false;
          oauthBridgeBtn.textContent = originalText;
        }
      }
    });
    const testBridgeBtn = BMUtil.el('button', {
      class: 'btn btn-ghost btn-sm', text: 'Save & Test Connection',
      onclick: async () => {
        bridgeResult.textContent = 'Connecting…';
        try {
          const settings = normalizeBridgeSettings(collectBridgeForm());
          await saveBridgeSettings(window.Bridge, settings);
          state.config.mcp = { ...(state.config.mcp || {}), ...settings };
          const mcp = (window.Bridge && window.Bridge.mcp) || {};
          if (typeof mcp.connect === 'function') {
            if (settings.bridgeTransport === 'http') await mcp.connect(settings.bridgeUrl, settings.bridgeToken);
            else await mcp.connect();
          }
          let listed = null;
          if (typeof mcp.listTools === 'function') listed = await mcp.listTools();
          else if (typeof mcp.tools === 'function') listed = { tools: await mcp.tools() };
          const tools = Array.isArray(listed) ? listed : ((listed && listed.tools) || []);
          const status = (listed && listed.status) || (typeof mcp.status === 'function' ? await mcp.status() : null);
          renderBridgeResult(tools, status);
        } catch (e) {
          bridgeResult.textContent = 'Connection failed: ' + e.message;
        }
      }
    });
    const bridgeTransportRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Transport' }), bridgeTransportSelect,
      BMUtil.el('span', { class: 'hint', text: 'tim-mcp-bridge is a stdio server. Use HTTP only for a Streamable HTTP / SSE endpoint.' })
    ]);
    const bridgeCommandRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Launcher command' }), bridgeCommandInput,
      BMUtil.el('span', { class: 'hint', text: 'Command to start the stdio bridge. Leave empty to use tim-mcp-bridge from ~/.local/bin or PATH.' })
    ]);
    const bridgeUrlRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Bridge URL' }), bridgeUrlInput,
      BMUtil.el('span', { class: 'hint', text: 'Streamable HTTP endpoint, used only by the HTTP transport. Default http://127.0.0.1:8790/mcp.' })
    ]);
    const bridgeTokenRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Bridge token' }), bridgeTokenInput,
      BMUtil.el('span', { class: 'hint', text: 'Optional OAuth bearer token for the HTTP bridge. It is stored in config.json.' })
    ]);
    const bridgeRefreshRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Refresh token' }), bridgeRefreshTokenInput,
      BMUtil.el('span', { class: 'hint', text: 'Lets Black Mirror renew an expired access token automatically.' })
    ]);
    const bridgeClientIdRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'OAuth client ID' }), bridgeClientIdInput,
      BMUtil.el('span', { class: 'hint', text: 'The client that owns the refresh token.' })
    ]);
    const bridgeClientSecretRow = BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'OAuth client secret' }), bridgeClientSecretInput,
      BMUtil.el('span', { class: 'hint', text: 'Required only when the OAuth client has a secret.' })
    ]);
    const syncBridgeTransportUi = () => {
      const isHttp = bridgeTransportSelect.value === 'http';
      bridgeCommandRow.style.display = isHttp ? 'none' : '';
      for (const row of [bridgeUrlRow, bridgeTokenRow, bridgeRefreshRow, bridgeClientIdRow, bridgeClientSecretRow]) {
        row.style.display = isHttp ? '' : 'none';
      }
      oauthBridgeBtn.style.display = isHttp ? '' : 'none';
    };
    bridgeTransportSelect.addEventListener('change', syncBridgeTransportUi);
    syncBridgeTransportUi();
    box.appendChild(BMUtil.el('div', { class: 'mcp-bridge-section' }, [
      BMUtil.el('h4', { text: 'MCP Bridge (tim-mcp-bridge)' }),
      bridgeTransportRow,
      bridgeCommandRow,
      bridgeUrlRow,
      bridgeTokenRow,
      bridgeRefreshRow,
      bridgeClientIdRow,
      bridgeClientSecretRow,
      BMUtil.el('div', { class: 'settings-row' }, [
        BMUtil.el('span', { text: 'Max agent steps' }), maxStepsInput,
        BMUtil.el('span', { class: 'hint', text: 'Safety cap for tool-call rounds (default 15).' })
      ]),
      BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px' }, [oauthBridgeBtn, saveBridgeBtn, testBridgeBtn]),
      bridgeResult
    ]));

    function addRow(server = {}) {
      const enabled = BMUtil.el('input', { type: 'checkbox', title: 'Enabled' });
      enabled.checked = server.enabled !== false;
      const id = BMUtil.el('input', { type: 'text', placeholder: 'id', value: server.id || server.label || '' });
      const transport = BMUtil.el('select', {}, [
        BMUtil.el('option', { value: 'stdio', text: 'stdio' }),
        BMUtil.el('option', { value: 'http', text: 'http' })
      ]);
      transport.value = server.transport === 'http' || (!server.transport && server.url) ? 'http' : 'stdio';
      const command = BMUtil.el('input', { type: 'text', placeholder: 'command (stdio)', value: server.command || '' });
      const args = BMUtil.el('input', { type: 'text', placeholder: 'args (space-separated)', value: Array.isArray(server.args) ? server.args.join(' ') : (server.args || '') });
      const url = BMUtil.el('input', { type: 'text', placeholder: 'http://127.0.0.1:3001/mcp', value: server.url || '' });
      const remove = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '✕', title: 'Remove server', onclick: () => row.remove() });
      const row = BMUtil.el('div', { class: 'mcp-server-row' }, [enabled, id, transport, command, args, url, remove]);
      row._server = server;
      rows.appendChild(row);
    }
    for (const s of servers) addRow(s);

    const addBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '＋ Add server', onclick: () => addRow({}) });
    const saveBtn = BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: 'Save MCP servers', onclick: async () => {
      const next = [];
      rows.querySelectorAll('.mcp-server-row').forEach(row => {
        const inputs = row.querySelectorAll('input, select');
        const isEnabled = inputs[0].checked;
        const sid = inputs[1].value.trim();
        const tr = inputs[2].value;
        const cmd = inputs[3].value.trim();
        const argStr = inputs[4].value.trim();
        const link = inputs[5].value.trim();
        if (!sid && !cmd && !link) return;
        const server = {
          ...(row._server || {}),
          id: sid || ('server-' + (next.length + 1)),
          label: sid || cmd || link || ('server-' + (next.length + 1)),
          enabled: isEnabled,
          transport: tr
        };
        if (tr === 'stdio') { server.command = cmd; server.args = splitArgs(argStr); }
        else server.url = link;
        next.push(server);
      });
      try {
        let st = null;
        if (window.Bridge.mcp && window.Bridge.mcp.setServers) st = await window.Bridge.mcp.setServers(next);
        else await window.Bridge.setConfig('mcp.servers', next);
        state.config.mcp = {
          ...(cfgMcp || {}),
          servers: next,
          approvals: (st && st.approvals) || cfgMcp.approvals || {}
        };
        state.mcpServers = next;
        toast('MCP servers saved' + (st ? ' and refreshed' : ''), 'ok');
        renderMcp();
      } catch (e) { toast(e.message, 'err'); }
    } });
    const refreshBtn = BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⟳ Refresh tools', onclick: async () => {
      try {
        if (window.Bridge.mcp && window.Bridge.mcp.refresh) await window.Bridge.mcp.refresh();
        renderMcp();
        toast('MCP tools refreshed', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    } });

    box.appendChild(rows);
    box.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:8px 0' }, [addBtn, saveBtn, refreshBtn]));
    const statusBox = BMUtil.el('div', { class: 'mcp-status-list' });
    box.appendChild(statusBox);

    if (window.Bridge.mcp && window.Bridge.mcp.list) {
      window.Bridge.mcp.list().then(st => {
        statusBox.innerHTML = '';
        const list = (st && st.servers) || [];
        if (!list.length) {
          statusBox.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No MCP servers configured.' }));
          return;
        }
        for (const srv of list) {
          const badgeClass = srv.status === 'connected' ? 'badge-on' : (srv.status === 'error' ? 'badge-err' : 'badge-off');
          statusBox.appendChild(BMUtil.el('div', { class: 'mcp-tool-line' }, [
            BMUtil.el('span', { class: 'badge ' + badgeClass, text: srv.status }),
            BMUtil.el('span', { text: '  ' + srv.label + ' · ' + (srv.toolCount || 0) + ' tool(s)' }),
            srv.error ? BMUtil.el('span', { class: 'dim small', text: ' — ' + srv.error }) : null
          ]));
        }
        const tools = (st && st.tools) || [];
        if (tools.length) {
          for (const t of tools) {
            statusBox.appendChild(BMUtil.el('div', { class: 'mcp-tool-line mono small', text: '  ' + t.name + (t.description ? ' — ' + t.description : '') }));
          }
        } else {
          statusBox.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No tools discovered yet. Check the server status, then refresh.' }));
        }
      }).catch(e => {
        statusBox.innerHTML = '';
        statusBox.appendChild(BMUtil.el('div', { class: 'dim small', text: 'MCP status unavailable: ' + e.message }));
      });
    }
    box.appendChild(BMUtil.el('p', { class: 'hint', style: 'margin-top:6px', text: 'Advanced fields (env, headers, cwd, timeouts) can be edited in config.json under mcp.servers. Tool calls always ask for approval in chat unless allowed always.' }));
  }

  function renderDiag() {
    const box = $('settings-diag');
    const levels = ['debug', 'info', 'warn', 'error'];
    const sel = BMUtil.el('select', {}, levels.map(l => BMUtil.el('option', { value: l, text: l, selected: (state.config.logging.level || 'info') === l ? '' : null })));
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Diagnostic log level' }), sel,
      BMUtil.el('span', { class: 'hint', text: `Logs are written under the Black Mirror data directory (logs/blackmirror-*.log). App version ${window.Bridge.versions.app} · Electron ${window.Bridge.versions.electron || 'n/a'}` })
    ]));
    box.appendChild(BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Open data folder', onclick: async () => {
      if (window.Bridge.openDataDir) {
        try {
          const p = await window.Bridge.openDataDir();
          toast('Data folder: ' + p, 'ok', 6000);
          return;
        } catch (e) { toast(e.message, 'err'); return; }
      }
      const linux = window.Bridge.platform === 'linux';
      toast(linux ? 'Data folder: ~/.local/share/black-mirror (XDG)' : 'Data folder: %APPDATA%\\BlackMirror', 'ok', 6000);
    } }));
    box.appendChild(BMUtil.el('button', { class: 'btn btn-ghost btn-sm', style: 'margin-left:8px', text: 'Save log level', onclick: async () => {
      try {
        await window.Bridge.setConfig('logging.level', sel.value);
        toast('Log level saved (applies on next start)', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    } }));
  }

  async function renderDaemon() {
    let box = $('settings-daemon');
    if (!box) {
      const layout = document.querySelector('.settings-layout');
      if (!layout) return;
      box = BMUtil.el('div', { id: 'settings-daemon' });
      layout.appendChild(BMUtil.el('div', { class: 'panel glass' }, [
        BMUtil.el('h3', { text: 'Headless daemon (systemd user service)' }),
        box
      ]));
    }
    box.innerHTML = '';
    let st;
    try {
      if (!window.Bridge.daemon) throw new Error('Daemon controls are unavailable in this bridge');
      st = await window.Bridge.daemon.status();
    } catch (err) {
      box.appendChild(BMUtil.el('div', { class: 'model-err', text: 'Daemon status unavailable: ' + err.message }));
      return;
    }
    const modeText = st.attached
      ? `attached to daemon ${st.daemon && st.daemon.url ? st.daemon.url : ''}`.trim()
      : (st.daemon ? `daemon ${st.daemon.url || ''}`.trim() : 'embedded backend (this window owns the servers)');
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Current mode' }),
      BMUtil.el('span', { class: 'mono small', text: modeText }),
      BMUtil.el('span', { class: 'hint', text: st.attached ? 'This window is using the running daemon. Closing the window leaves the daemon and its servers running.' : 'Start the systemd user service and restart Black Mirror to attach the GUI to the background daemon instead of spawning servers from the window.' })
    ]));
    if (!st.supported) {
      box.appendChild(BMUtil.el('div', { class: 'small dim', text: 'Background service mode needs Linux with systemd user services.' }));
      return;
    }
    const summary = [
      st.installed ? 'unit installed' : 'unit not installed',
      `service: ${st.state || (st.active ? 'active' : 'inactive')}`,
      `enabled: ${st.enabledState || (st.enabled ? 'enabled' : 'disabled')}`
    ].join(' · ');
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Service status' }),
      BMUtil.el('span', { class: `mono small ${st.active ? '' : 'dim'}`, text: summary }),
      BMUtil.el('span', { class: 'hint mono', text: st.unitFile || '' }),
      st.error ? BMUtil.el('span', { class: 'hint', style: 'color:var(--warn)', text: st.error }) : null
    ]));
    const daemonCfg = (state.config && state.config.daemon) || { host: '127.0.0.1', port: 8788 };
    box.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Daemon bind / RPC port' }),
      BMUtil.el('span', { class: 'mono small', text: `${daemonCfg.host || '127.0.0.1'}:${daemonCfg.port || 8788}` }),
      BMUtil.el('span', { class: 'hint', text: 'Edit daemon.host and daemon.port in config.json before installing the service, then reinstall the unit to update ExecStart.' })
    ]));
    const runAction = async (action, label) => {
      try {
        const r = await window.Bridge.daemon.service(action);
        toast(`${label} completed${r && r.state ? ' — ' + r.state : ''}`, 'ok');
        await renderDaemon();
      } catch (err) { toast(err.message, 'err'); }
    };
    const btnRow = BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
    const addBtn = (action, text, cls) => {
      const b = BMUtil.el('button', { class: `btn ${cls || 'btn-ghost'} btn-sm`, text, onclick: () => runAction(action, text) });
      if (!st.available) b.disabled = true;
      btnRow.appendChild(b);
    };
    addBtn('install', 'Install user unit', 'btn-primary');
    addBtn('enable', 'Enable at login');
    addBtn('start', 'Start daemon', 'btn-primary');
    addBtn('stop', 'Stop daemon');
    addBtn('restart', 'Restart');
    addBtn('status', 'Refresh status');
    box.appendChild(btnRow);
    if (!st.available) {
      box.appendChild(BMUtil.el('p', { class: 'hint', text: st.error || 'systemctl --user is not available in this session.' }));
    }
  }

  /* ---------- Agent Skills manager ---------- */
  function skillsBridge() {
    return window.Bridge && window.Bridge.skills ? window.Bridge.skills : null;
  }

  async function loadSkills(opts = {}) {
    const sb = skillsBridge();
    if (!sb || typeof sb.list !== 'function') {
      state.skills = [];
      state.skillsStatus = { errors: ['Skill backend is not available in this bridge.'], mcpSupported: false };
      return;
    }
    try {
      const norm = normalizeSkillsList(await sb.list(opts));
      state.skills = norm.skills;
      state.skillsStatus = { errors: norm.errors, mcpSupported: norm.mcpSupported };
    } catch (e) {
      state.skills = [];
      state.skillsStatus = { errors: [e && e.message ? e.message : String(e)], mcpSupported: false };
    }
  }

  function skillOriginLabel(skill) {
    const origin = skill && skill.origin ? String(skill.origin).toLowerCase() : '';
    if (origin === 'user') return 'User';
    if (origin.startsWith('mcp')) return 'MCP';
    if (origin === 'builtin') return 'Built-in';
    return 'Unknown';
  }

  async function renderSkills(opts = {}) {
    const box = $('settings-skills');
    if (!box) return;
    await loadSkills(opts);
    box.innerHTML = '';
    const sb = skillsBridge();
    box.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:0 0 8px' }, [
      BMUtil.el('button', { class: 'btn btn-primary btn-sm', text: '＋ New user skill', onclick: () => openSkillEditor(null) }),
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Import folder', title: 'Import a skill folder that contains SKILL.md', onclick: () => importUserSkill('folder') }),
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Import .zip', title: 'Import a skill ZIP with SKILL.md and references/', onclick: () => importUserSkill('zip') }),
      BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: '⟳ Refresh MCP skills', onclick: async () => {
        try {
          await renderSkills({ refreshMcp: true });
          toast('Skills refreshed', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      } })
    ]));
    if (!state.skills.length) {
      box.appendChild(BMUtil.el('div', { class: 'dim small', text: 'No skills found. Create a user skill or add a SKILL.md under ~/.config/black-mirror/skills/.' }));
    } else {
      const list = BMUtil.el('div', { class: 'skills-list' });
      for (const skill of state.skills) {
        const toggle = BMUtil.el('input', { type: 'checkbox', 'aria-label': `Enable ${skill.name}` });
        toggle.checked = skill.enabled !== false;
        toggle.addEventListener('change', async () => {
          if (!sb || typeof sb.toggle !== 'function') {
            toggle.checked = !toggle.checked;
            toast('Skill toggling is not available in this bridge', 'warn');
            return;
          }
          try {
            await sb.toggle(skill.name, toggle.checked);
            await renderSkills();
          } catch (e) {
            toggle.checked = !toggle.checked;
            toast('Could not update skill: ' + e.message, 'err');
          }
        });
        const badges = BMUtil.el('span', { class: 'skill-row-badges' }, [
          BMUtil.el('span', { class: `skill-badge skill-badge-${skill.origin}`, text: skillOriginLabel(skill) }),
          BMUtil.el('span', { class: 'skill-badge ' + (skill.readOnly ? 'skill-badge-readonly' : 'skill-badge-readwrite'), text: skill.readOnly ? 'Read-Only' : 'Read/Write' })
        ]);
        const actions = BMUtil.el('div', { class: 'skill-row-actions' }, [
          BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'View', title: 'Inspect SKILL.md', onclick: () => viewSkill(skill) }),
          BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Export', title: 'Export this skill as a ZIP with SKILL.md and references/', onclick: () => exportUserSkill(skill) })
        ]);
        if (skill.origin === 'user') {
          actions.appendChild(BMUtil.el('button', { class: 'btn btn-ghost btn-sm', text: 'Edit', onclick: () => openSkillEditor(skill) }));
          actions.appendChild(BMUtil.el('button', { class: 'btn btn-danger btn-sm', text: 'Delete', onclick: () => deleteSkill(skill) }));
        }
        const title = skill.command ? `/${skill.command} · ${skill.name}` : skill.name;
        const toolsText = Array.isArray(skill.allowedTools) && skill.allowedTools.length
          ? 'tools: ' + skill.allowedTools.join(', ')
          : 'tools: default';
        list.appendChild(BMUtil.el('div', { class: 'skill-row' + (skill.enabled === false ? ' disabled' : '') }, [
          BMUtil.el('label', { class: 'check skill-row-toggle' }, [toggle]),
          BMUtil.el('div', { class: 'skill-row-main' }, [
            BMUtil.el('div', { class: 'skill-row-title' }, [
              BMUtil.el('span', { class: 'mono', text: title }),
              badges
            ]),
            BMUtil.el('div', { class: 'skill-row-desc', text: skill.description || 'No description' }),
            BMUtil.el('div', { class: 'hint mono', text: toolsText })
          ]),
          actions
        ]));
      }
      box.appendChild(list);
    }
    const statusLine = state.skillsStatus.mcpSupported
      ? 'Remote MCP skills (SEP-2640): available.'
      : 'Remote MCP skills: no connected server advertises the skills extension.';
    box.appendChild(BMUtil.el('p', { class: 'hint', style: 'margin:8px 0 0', text: statusLine }));
    if (state.skillsStatus.errors.length) {
      box.appendChild(BMUtil.el('div', { class: 'hint', style: 'color:var(--warn)', text: state.skillsStatus.errors.join('; ') }));
    }
  }

  async function viewSkill(skill) {
    const sb = skillsBridge();
    if (!sb || typeof sb.get !== 'function') {
      toast('Skill details are not available in this bridge', 'warn');
      return;
    }
    try {
      const full = await sb.get(skill.name);
      if (!full) {
        toast('Skill not found', 'warn');
        return;
      }
      const m = modal(`SKILL.md — ${full.name || skill.name}`);
      m.appendChild(BMUtil.el('pre', { class: 'skill-view-raw mono', text: full.raw || full.body || '' }));
      m.appendChild(BMUtil.el('div', { style: 'display:flex;justify-content:flex-end;margin-top:10px' }, [
        BMUtil.el('button', { class: 'btn btn-ghost', text: 'Close', onclick: () => closeModal() })
      ]));
    } catch (e) { toast(e.message, 'err'); }
  }

  async function importUserSkill(kind) {
    const sb = skillsBridge();
    if (!sb || typeof sb.importSkill !== 'function') {
      toast('Skill import is only available in the desktop app', 'warn');
      return;
    }
    try {
      const res = await sb.importSkill({ kind: kind === 'zip' ? 'zip' : 'folder' });
      if (!res || res.canceled) return;
      toast(`Imported skill ${res.name || ''}`.trim(), 'ok');
      await renderSkills();
    } catch (e) {
      toast('Could not import skill: ' + (e && e.message ? e.message : e), 'err', 6000);
    }
  }

  async function exportUserSkill(skill) {
    const sb = skillsBridge();
    if (!sb || typeof sb.exportSkill !== 'function') {
      toast('Skill export is only available in the desktop app', 'warn');
      return;
    }
    try {
      const res = await sb.exportSkill(skill.name);
      if (!res || res.canceled) return;
      toast(`Exported ${res.name || skill.name} to ${res.path || 'ZIP file'}`, 'ok', 5000);
    } catch (e) {
      toast('Could not export skill: ' + (e && e.message ? e.message : e), 'err', 6000);
    }
  }

  async function deleteSkill(skill) {
    const sb = skillsBridge();
    if (!sb || typeof sb.deleteUserSkill !== 'function') {
      toast('Skill deletion is not available in this bridge', 'warn');
      return;
    }
    const ok = await uiConfirm('Delete skill', `Delete user skill "${skill.name}"? This removes ~/.config/black-mirror/skills/${skill.name}.`, { danger: true, confirmLabel: 'Delete' });
    if (!ok) return;
    try {
      await sb.deleteUserSkill(skill.name);
      toast(`Deleted skill ${skill.name}`, 'ok');
      await renderSkills();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function openSkillEditor(existing) {
    const sb = skillsBridge();
    let source = existing || null;
    if (existing && sb && typeof sb.get === 'function') {
      try {
        const full = await sb.get(existing.name);
        if (full) source = { ...existing, ...full };
      } catch (e) { toast(e.message, 'err'); }
    }
    const initial = normalizeSkillForm(source || {});
    const m = modal(existing ? `Edit skill ${existing.name}` : 'New user skill');
    const editor = BMUtil.el('div', { class: 'skill-editor' });
    const nameInput = BMUtil.el('input', { type: 'text', placeholder: 'my-skill' });
    nameInput.value = initial.name;
    if (existing) nameInput.readOnly = true;
    const cmdInput = BMUtil.el('input', { type: 'text', placeholder: 'build' });
    cmdInput.value = initial.command;
    const descInput = BMUtil.el('textarea', { rows: '2', placeholder: 'What this skill does and when to use it' });
    descInput.value = initial.description;
    const toolsInput = BMUtil.el('input', { type: 'text', placeholder: 'read_*, list_*, edit_*' });
    toolsInput.value = initial.allowedToolsText;
    const readOnlyCheck = BMUtil.el('input', { type: 'checkbox' });
    readOnlyCheck.checked = initial.readOnly;
    const bodyInput = BMUtil.el('textarea', { rows: '10', class: 'skill-editor-body mono', placeholder: '# Instructions' });
    bodyInput.value = initial.body;
    const validation = BMUtil.el('div', { class: 'skill-editor-validation' });
    const saveBtn = BMUtil.el('button', { class: 'btn btn-primary', text: 'Save skill' });
    const readForm = () => ({
      name: nameInput.value,
      command: cmdInput.value,
      description: descInput.value,
      allowedTools: parseAllowedTools(toolsInput.value),
      readOnly: readOnlyCheck.checked,
      body: bodyInput.value
    });
    const refreshValidation = () => {
      const v = validateSkillForm(readForm());
      validation.textContent = v.ok ? 'Valid SKILL.md' : v.error;
      validation.className = 'skill-editor-validation ' + (v.ok ? 'valid' : 'invalid');
      saveBtn.disabled = !v.ok || !sb || typeof sb.saveUserSkill !== 'function';
    };
    for (const el of [nameInput, cmdInput, descInput, toolsInput, bodyInput]) el.addEventListener('input', refreshValidation);
    readOnlyCheck.addEventListener('change', refreshValidation);
    saveBtn.addEventListener('click', async () => {
      const v = validateSkillForm(readForm());
      if (!v.ok) { refreshValidation(); return; }
      if (!sb || typeof sb.saveUserSkill !== 'function') {
        toast('Skill saving is not available in this bridge', 'warn');
        return;
      }
      try {
        await sb.saveUserSkill({
          name: v.form.name,
          command: v.form.command || null,
          description: v.form.description,
          allowedTools: v.form.allowedTools,
          readOnly: v.form.readOnly,
          body: v.form.body
        });
        closeModal();
        toast(`Saved skill ${v.form.name}`, 'ok');
        await renderSkills();
      } catch (e) { toast('Could not save skill: ' + e.message, 'err'); }
    });
    editor.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Name (folder)' }), nameInput,
      BMUtil.el('span', { class: 'hint', text: 'Lowercase letters, digits and hyphens; saved under ~/.config/black-mirror/skills/' })
    ]));
    editor.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Slash command (optional)' }), cmdInput,
      BMUtil.el('span', { class: 'hint', text: 'Without the leading slash. Example: build shows as /build in the chat picker.' })
    ]));
    editor.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Description' }), descInput
    ]));
    editor.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Allowed tools (optional)' }), toolsInput,
      BMUtil.el('span', { class: 'hint', text: 'Comma or space separated tool names or globs. Leave empty for the default tool set.' })
    ]));
    editor.appendChild(BMUtil.el('label', { class: 'check', style: 'margin-bottom:12px' }, [readOnlyCheck, BMUtil.el('span', { text: 'Read-only skill (block write and command tools)' })]));
    editor.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      BMUtil.el('span', { text: 'Instructions (Markdown body)' }), bodyInput
    ]));
    editor.appendChild(validation);
    editor.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:6px' }, [
      BMUtil.el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: () => closeModal() }),
      saveBtn
    ]));
    m.appendChild(editor);
    refreshValidation();
    setTimeout(() => nameInput.focus(), 50);
  }

  return { init };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SettingsView, normalizeBridgeSettings, saveBridgeSettings, normalizeVoiceSettings, saveVoiceSettings,
    DEFAULT_BRIDGE_URL, DEFAULT_BRIDGE_TRANSPORT, DEFAULT_BRIDGE_COMMAND, DEFAULT_MAX_AGENT_STEPS, DEFAULT_VOICE_SETTINGS,
    parseAllowedTools, normalizeSkillForm, validateSkillForm, buildSkillMarkdown, normalizeSkillsList
  };
}

/* ---------- shared toast & modal ---------- */
function toast(message, kind = 'info', ms = 3500) {
  const box = document.getElementById('toasts');
  const t = BMUtil.el('div', { class: `toast toast-${kind === 'info' ? 'ok' : kind}`, role: 'status', 'aria-live': 'polite' }, [BMUtil.el('span', { text: message })]);
  box.appendChild(t);
  setTimeout(() => t.remove(), ms);
}
function modal(title) {
  const root = document.getElementById('modal-root');
  root.classList.remove('hidden');
  root.innerHTML = '';
  const m = BMUtil.el('div', { class: 'modal glass', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, [BMUtil.el('h3', { text: title })]);
  root.appendChild(m);
  root.addEventListener('click', e => { if (e.target === root) closeModal(); }, { once: true });
  return m;
}
function closeModal() {
  const root = document.getElementById('modal-root');
  root.classList.add('hidden');
  root.innerHTML = '';
}

/**
 * Electron-compatible replacements for window.prompt()/window.confirm()
 * (both are unsupported in Electron and would throw at runtime).
 */
function uiPrompt(title, { placeholder = '', value = '', hint = '' } = {}) {
  return new Promise(resolve => {
    const m = modal(title);
    const input = BMUtil.el('input', { type: 'text', placeholder, 'aria-label': title });
    input.value = value || '';
    const done = (result) => { closeModal(); resolve(result); };
    const submit = () => done(input.value.trim() || null);
    m.appendChild(BMUtil.el('div', { class: 'settings-row' }, [
      input,
      hint ? BMUtil.el('span', { class: 'hint', text: hint }) : null
    ]));
    m.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:6px' }, [
      BMUtil.el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: () => done(null) }),
      BMUtil.el('button', { class: 'btn btn-primary', text: 'OK', onclick: submit })
    ]));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    setTimeout(() => input.focus(), 50);
  });
}

function uiConfirm(title, message, { danger = true, confirmLabel = 'Confirm' } = {}) {
  return new Promise(resolve => {
    const m = modal(title);
    m.appendChild(BMUtil.el('p', { text: message, style: 'line-height:1.55;color:var(--text-1)' }));
    const done = (result) => { closeModal(); resolve(result); };
    m.appendChild(BMUtil.el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:10px' }, [
      BMUtil.el('button', { class: 'btn btn-ghost', text: 'Cancel', onclick: () => done(false) }),
      BMUtil.el('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: confirmLabel, onclick: () => done(true) })
    ]));
    setTimeout(() => m.querySelector('.btn-danger, .btn-primary').focus(), 50);
  });
}
