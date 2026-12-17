'use strict';
/**
 * Electron security helpers shared by main.js and unit tests.
 * Plain Node module: never imports Electron.
 */
const path = require('path');
const { fileURLToPath } = require('url');

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self' http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "form-action 'none'"
].join('; ');

const UNSAFE_KEYS = new Set([
  '__proto__', 'prototype', 'constructor',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'
]);

const MAX_IPC_DEPTH = 20;
const MAX_IPC_NODES = 200000;
const MAX_IPC_STRING = 32 * 1024 * 1024;
const MAX_IPC_ARRAY = 100000;

const DAEMON_ACTIONS = new Set([
  'install', 'uninstall', 'enable', 'disable', 'start', 'stop', 'restart', 'status'
]);

const NO_ARG_IPC_CHANNELS = new Set([
  'config:get',
  'dialog:directory', 'dialog:file', 'dialog:executable',
  'shell:dataDir',
  'library:refresh', 'library:listScanDirs', 'library:categories', 'library:hfDownloads',
  'engines:status', 'engines:hardware', 'engines:paramSchema',
  'servers:list', 'servers:external', 'cluster:listNodes',
  'gateway:status', 'gateway:start', 'gateway:stop', 'gateway:restart',
  'gateway:applyConfig', 'gateway:generateKey', 'gateway:rotateKey', 'gateway:clearKey',
  'monitor:sample', 'gpu:inventory',
  'lab:results', 'profiles:goals', 'diag:snapshot', 'diag:export', 'daemon:status',
  'chat:list',
  'voice:status',
  'mcp:list', 'mcp:refresh', 'mcp:tools', 'mcp:status', 'mcp:oauthConnect',
  'mcp:disconnect', 'mcp:listTools',
  'workspace:status', 'workspace:tools',
  'bench:results'
]);

function isAllowedExternalUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function normalizePath(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isAppEntryUrl(raw, appEntryPath, opts = {}) {
  try {
    const url = new URL(String(raw || ''));
    if (url.protocol !== 'file:' || url.hostname) return false;
    const filePath = fileURLToPath(url);
    return normalizePath(filePath, opts.platform) === normalizePath(appEntryPath, opts.platform);
  } catch (_) {
    return false;
  }
}

function isTrustedIpcEvent(event, appEntryPath) {
  if (!event) return false;
  if (event.senderFrame) return isAppEntryUrl(event.senderFrame.url, appEntryPath);
  if (event.sender && typeof event.sender.getURL === 'function') {
    return isAppEntryUrl(event.sender.getURL(), appEntryPath);
  }
  return false;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeKey(key) {
  return typeof key === 'string' &&
    key.length > 0 && key.length <= 256 &&
    !UNSAFE_KEYS.has(key) &&
    !/[\u0000-\u001f\u007f]/.test(key);
}

/** Config paths are dot-separated identifiers; prototype-polluting parts are refused. */
function isSafeConfigPath(value) {
  if (typeof value !== 'string' || !value || value.length > 256) return false;
  const parts = value.split('.');
  return parts.every(part => /^[A-Za-z][A-Za-z0-9_-]*$/.test(part) && !UNSAFE_KEYS.has(part));
}

function validateValue(value, ctx, depth) {
  if (depth > MAX_IPC_DEPTH) {
    ctx.error = 'IPC argument nesting is too deep';
    return false;
  }
  if (++ctx.nodes > MAX_IPC_NODES) {
    ctx.error = 'IPC argument is too large';
    return false;
  }
  if (value === null || value === undefined) return true;
  const type = typeof value;
  if (type === 'string') {
    if (value.length > MAX_IPC_STRING) {
      ctx.error = 'IPC string argument is too large';
      return false;
    }
    if (value.includes('\u0000')) {
      ctx.error = 'IPC argument contains a NUL byte';
      return false;
    }
    return true;
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      ctx.error = 'IPC argument contains a non-finite number';
      return false;
    }
    return true;
  }
  if (type === 'boolean') return true;
  if (type !== 'object') {
    ctx.error = 'IPC argument has an unsupported type';
    return false;
  }
  if (ctx.seen.has(value)) {
    ctx.error = 'IPC argument contains a cycle';
    return false;
  }
  ctx.seen.add(value);
  let ok = true;
  if (Array.isArray(value)) {
    if (value.length > MAX_IPC_ARRAY) {
      ctx.error = 'IPC array argument is too large';
      ok = false;
    } else {
      for (const item of value) {
        if (!validateValue(item, ctx, depth + 1)) { ok = false; break; }
      }
    }
  } else if (!isPlainObject(value)) {
    ctx.error = 'IPC argument must be a plain object';
    ok = false;
  } else if (Object.getOwnPropertySymbols(value).length) {
    ctx.error = 'IPC argument contains symbol keys';
    ok = false;
  } else {
    for (const [key, item] of Object.entries(value)) {
      if (!isSafeKey(key)) {
        ctx.error = 'IPC argument contains an unsafe key';
        ok = false;
        break;
      }
      if (!validateValue(item, ctx, depth + 1)) { ok = false; break; }
    }
  }
  ctx.seen.delete(value);
  return ok;
}

function isNonEmptyString(value, max = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\u0000');
}

function isOptionalPlainObject(value) {
  return value === undefined || value === null || isPlainObject(value);
}

function isClusterHost(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 253 &&
    /^[A-Za-z0-9.:_\-\[\]]+$/.test(value);
}

function validateClusterNodeFields(node, partial = false) {
  if (!isPlainObject(node)) return 'Invalid RPC node';
  if (!partial || node.host !== undefined) {
    if (!isClusterHost(node.host)) return 'Invalid RPC host';
  }
  if (!partial || node.port !== undefined) {
    const port = Number(node.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Invalid RPC port';
  }
  if (node.label !== undefined) {
    if (typeof node.label !== 'string' || node.label.length > 120 || /[\u0000-\u001f\u007f]/.test(node.label)) return 'Invalid RPC label';
  }
  if (node.reportedVramMb !== undefined && node.vramMb !== undefined) {
    // Both aliases are optional; reject non-numeric values for either.
    const a = Number(node.reportedVramMb);
    const b = Number(node.vramMb);
    if (!Number.isFinite(a) || a < 0 || a > 1024 * 1024 || !Number.isFinite(b) || b < 0 || b > 1024 * 1024) return 'Invalid RPC VRAM';
  } else if (node.reportedVramMb !== undefined || node.vramMb !== undefined) {
    const v = Number(node.reportedVramMb !== undefined ? node.reportedVramMb : node.vramMb);
    if (!Number.isFinite(v) || v < 0 || v > 1024 * 1024) return 'Invalid RPC VRAM';
  }
  if (node.enabled !== undefined && typeof node.enabled !== 'boolean') return 'Invalid RPC enabled flag';
  return null;
}

/**
 * Validate renderer IPC arguments before they reach handlers. Rejects
 * prototype-polluting keys, non-JSON values, cycles, oversized payloads and
 * channel-specific malformed arguments. Returns `{ ok, args }` or
 * `{ ok: false, error }`.
 */
function validateIpcArgs(channel, args) {
  if (typeof channel !== 'string' || !channel) return { ok: false, error: 'Invalid IPC channel' };
  if (!Array.isArray(args)) return { ok: false, error: 'Invalid IPC arguments' };
  if (NO_ARG_IPC_CHANNELS.has(channel) && args.length > 0) {
    return { ok: false, error: 'Unexpected IPC arguments' };
  }
  const ctx = { nodes: 0, seen: new WeakSet(), error: null };
  for (const arg of args) {
    if (!validateValue(arg, ctx, 0)) return { ok: false, error: ctx.error || 'Invalid IPC argument' };
  }

  switch (channel) {
    case 'config:set':
      if (args.length !== 2 || !isSafeConfigPath(args[0])) return { ok: false, error: 'Invalid config path' };
      break;
    case 'config:setParams':
      if (args.length !== 1 || !isPlainObject(args[0])) return { ok: false, error: 'Invalid params patch' };
      break;
    case 'mcp:connect': {
      if (args.length > 2) return { ok: false, error: 'Too many arguments' };
      const [url, token] = args;
      if (url !== undefined && url !== null && url !== '') {
        if (typeof url !== 'string' || url.length > 2048) return { ok: false, error: 'Invalid bridge URL' };
        let parsed;
        try { parsed = new URL(url); } catch (_) { return { ok: false, error: 'Invalid bridge URL' }; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { ok: false, error: 'Bridge URL must use http or https' };
        }
      }
      if (token !== undefined && token !== null && (typeof token !== 'string' || token.length > 16384)) {
        return { ok: false, error: 'Invalid bridge token' };
      }
      break;
    }
    case 'mcp:callTool':
    case 'workspace:callTool': {
      if (args.length < 1 || args.length > 3) return { ok: false, error: 'Invalid tool call arguments' };
      if (!isNonEmptyString(args[0], 256)) return { ok: false, error: 'Invalid tool name' };
      if (args[1] !== undefined && args[1] !== null && typeof args[1] !== 'string' && !isPlainObject(args[1])) {
        return { ok: false, error: 'Invalid tool arguments' };
      }
      if (!isOptionalPlainObject(args[2])) return { ok: false, error: 'Invalid tool options' };
      if (args[2] && args[2].timeoutMs !== undefined) {
        const timeout = Number(args[2].timeoutMs);
        if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 600000) {
          return { ok: false, error: 'Invalid tool timeout' };
        }
      }
      break;
    }
    case 'mcp:setServers':
      if (args.length !== 1 || !Array.isArray(args[0])) return { ok: false, error: 'Invalid MCP server list' };
      break;
    case 'mcp:setApproval':
      if (args.length !== 2 || !isNonEmptyString(args[0], 256) || typeof args[1] !== 'boolean') {
        return { ok: false, error: 'Invalid approval arguments' };
      }
      break;
    case 'daemon:service': {
      if (args.length < 1 || args.length > 2) return { ok: false, error: 'Invalid daemon service arguments' };
      if (typeof args[0] !== 'string' || !DAEMON_ACTIONS.has(args[0])) {
        return { ok: false, error: 'Invalid daemon service action' };
      }
      const opts = args[1];
      if (!isOptionalPlainObject(opts)) return { ok: false, error: 'Invalid daemon service options' };
      if (opts && opts.host !== undefined) {
        if (typeof opts.host !== 'string' || !opts.host || opts.host.length > 253 || !/^[A-Za-z0-9.:_-]+$/.test(opts.host)) {
          return { ok: false, error: 'Invalid daemon host' };
        }
      }
      if (opts && opts.port !== undefined) {
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) return { ok: false, error: 'Invalid daemon port' };
      }
      break;
    }
    case 'servers:start': {
      if (args.length !== 1 || !isPlainObject(args[0])) return { ok: false, error: 'Invalid server options' };
      const opts = args[0];
      if (typeof opts.engineId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(opts.engineId)) {
        return { ok: false, error: 'Invalid engine id' };
      }
      if (opts.modelPath !== undefined && opts.modelPath !== null && !isNonEmptyString(opts.modelPath, 4096)) {
        return { ok: false, error: 'Invalid model path' };
      }
      if (!isOptionalPlainObject(opts.params)) return { ok: false, error: 'Invalid launch params' };
      if (opts.bind !== undefined && !isNonEmptyString(opts.bind, 255)) return { ok: false, error: 'Invalid bind address' };
      break;
    }
    case 'servers:stop':
    case 'servers:restart':
    case 'servers:removeRemote':
    case 'cluster:removeNode':
    case 'engines:clearCustomBinary':
    case 'engines:capabilities':
    case 'engines:checkUpdate':
    case 'chat:get':
    case 'chat:remove':
    case 'bench:remove':
      if (args.length !== 1 || !isNonEmptyString(args[0], 512)) return { ok: false, error: 'Invalid identifier' };
      break;
    case 'servers:testRemote':
      if (args.length !== 1 || !isNonEmptyString(args[0], 2048)) return { ok: false, error: 'Invalid remote URL or id' };
      break;
    case 'cluster:addNode': {
      if (args.length !== 1) return { ok: false, error: 'Invalid RPC node arguments' };
      const err = validateClusterNodeFields(args[0], false);
      if (err) return { ok: false, error: err };
      break;
    }
    case 'cluster:updateNode': {
      if (args.length !== 2 || !isNonEmptyString(args[0], 128)) return { ok: false, error: 'Invalid RPC node update arguments' };
      const err = validateClusterNodeFields(args[1], true);
      if (err) return { ok: false, error: err };
      break;
    }
    case 'cluster:setEnabled':
      if (args.length !== 2 || !isNonEmptyString(args[0], 128) || typeof args[1] !== 'boolean') {
        return { ok: false, error: 'Invalid RPC toggle arguments' };
      }
      break;
    case 'cluster:testNode': {
      if (args.length < 1 || args.length > 2) return { ok: false, error: 'Invalid RPC test arguments' };
      const isStringTarget = isNonEmptyString(args[0], 512);
      const isObjectTarget = isPlainObject(args[0]) && !validateClusterNodeFields(args[0], false);
      if (!isStringTarget && !isObjectTarget) return { ok: false, error: 'Invalid RPC node target' };
      if (args[1] !== undefined && args[1] !== null && !isPlainObject(args[1])) return { ok: false, error: 'Invalid RPC test options' };
      break;
    }
    case 'server:listSlots':
      if (args.length !== 1 || !isNonEmptyString(args[0], 512)) return { ok: false, error: 'Invalid server id' };
      break;
    case 'server:saveSlot':
    case 'server:restoreSlot': {
      if (args.length !== 3 || !isNonEmptyString(args[0], 512)) return { ok: false, error: 'Invalid slot request arguments' };
      const slotId = args[1];
      const slotOk = (typeof slotId === 'number' && Number.isInteger(slotId) && slotId >= 0 && slotId <= 65535) ||
        (typeof slotId === 'string' && /^\d{1,5}$/.test(slotId.trim()) && Number(slotId) <= 65535);
      if (!slotOk) return { ok: false, error: 'Invalid slot id' };
      const name = args[2];
      if (typeof name !== 'string') return { ok: false, error: 'Invalid cache filename' };
      const trimmed = name.trim();
      if (!trimmed || trimmed.length > 128 || trimmed === '.' || trimmed === '..' ||
          /[\\/]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        return { ok: false, error: 'Invalid cache filename' };
      }
      break;
    }
    case 'chat:append':
      if (args.length < 2 || args.length > 3 || !isNonEmptyString(args[0], 256)) {
        return { ok: false, error: 'Invalid chat append arguments' };
      }
      if (!isPlainObject(args[1]) || !isOptionalPlainObject(args[2])) {
        return { ok: false, error: 'Invalid chat message or options' };
      }
      break;
    case 'voice:speak':
      if (args.length < 1 || args.length > 2) return { ok: false, error: 'Invalid speech arguments' };
      if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 100000) {
        return { ok: false, error: 'Invalid speech text' };
      }
      if (!isOptionalPlainObject(args[1])) return { ok: false, error: 'Invalid speech options' };
      break;
    case 'voice:transcribe':
      if (args.length < 1 || args.length > 2) return { ok: false, error: 'Invalid transcription arguments' };
      if (typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 24 * 1024 * 1024) {
        return { ok: false, error: 'Invalid audio payload' };
      }
      if (!isOptionalPlainObject(args[1])) return { ok: false, error: 'Invalid transcription options' };
      break;
    case 'voice:voices':
    case 'voice:testTts':
    case 'voice:testStt':
      if (args.length > 1 || !isOptionalPlainObject(args[0])) {
        return { ok: false, error: 'Invalid voice options' };
      }
      break;
    case 'engines:registerCustomBinary':
    case 'engines:updateSettings':
      if (args.length < 1 || args.length > 2 || !isNonEmptyString(args[0], 128) || !isOptionalPlainObject(args[1])) {
        return { ok: false, error: 'Invalid engine update arguments' };
      }
      break;
    case 'library:get':
    case 'library:importFile':
    case 'library:toggleFavorite':
    case 'library:mmprojFor':
    case 'library:getProfile':
    case 'library:deleteProfile':
    case 'library:addScanDir':
    case 'library:removeScanDir':
      if (args.length !== 1 || !isNonEmptyString(args[0], 4096)) return { ok: false, error: 'Invalid path' };
      break;
    case 'library:saveProfile':
      if (args.length !== 2 || !isNonEmptyString(args[0], 4096) || !isPlainObject(args[1])) {
        return { ok: false, error: 'Invalid profile arguments' };
      }
      break;
    case 'library:setCategories':
      if (args.length !== 2 || !isNonEmptyString(args[0], 4096) || !Array.isArray(args[1])) {
        return { ok: false, error: 'Invalid categories arguments' };
      }
      break;
    case 'library:linkMmproj':
      if (args.length !== 2 || !isNonEmptyString(args[0], 4096) || !isNonEmptyString(args[1], 4096)) {
        return { ok: false, error: 'Invalid mmproj paths' };
      }
      break;
    case 'bench:run':
    case 'bench:runSweep':
    case 'lab:runTest':
      if (args.length !== 1 || !isPlainObject(args[0])) return { ok: false, error: 'Invalid config object' };
      break;
    case 'lab:invalidate':
      if (args.length !== 1 || !isNonEmptyString(args[0], 4096)) return { ok: false, error: 'Invalid model path' };
      break;
    default:
      break;
  }
  return { ok: true, args };
}

function openExternalSafely(shell, rawUrl) {
  if (!shell || typeof shell.openExternal !== 'function' || !isAllowedExternalUrl(rawUrl)) return false;
  try {
    const result = shell.openExternal(rawUrl);
    if (result && typeof result.catch === 'function') result.catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

function attachNavigationGuards(webContents, shell, appEntryPath) {
  const guardNavigation = (event, url) => {
    if (isAppEntryUrl(url, appEntryPath)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    openExternalSafely(shell, url);
  };
  webContents.on('will-navigate', guardNavigation);
  webContents.on('will-redirect', guardNavigation);
  webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(shell, url);
    return { action: 'deny' };
  });
}

module.exports = {
  APP_CSP,
  isAllowedExternalUrl,
  isAppEntryUrl,
  isTrustedIpcEvent,
  isPlainObject,
  isSafeKey,
  isSafeConfigPath,
  validateIpcArgs,
  openExternalSafely,
  attachNavigationGuards
};
