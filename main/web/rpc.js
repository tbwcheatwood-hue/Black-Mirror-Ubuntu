'use strict';
/**
 * HTTP RPC for the Ubuntu live preview and headless daemon.
 * Same operations as Electron IPC. This module never imports Electron.
 */
const { createBackend } = require('../core/backend');
const { dispatch } = require('../core/rpc-dispatch');
const { validateIpcArgs } = require('../core/security');

const MAX_RPC_BODY_BYTES = 16 * 1024 * 1024;
const MAX_RPC_ERROR_LENGTH = 500;
const MAX_RPC_ARGS = 2000;
const RPC_METHOD_RE = /^[A-Za-z][A-Za-z0-9:_-]{0,127}$/;
const UNSAFE_KEYS = new Set([
  '__proto__', 'prototype', 'constructor',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'
]);

let core = null;
const events = [];

function push(channel, payload) {
  events.push({ channel, payload });
  if (events.length > 300) events.shift();
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnsafeKeys(value, depth = 0, seen = new WeakSet()) {
  if (depth > 20) return true;
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return true;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) if (hasUnsafeKeys(item, depth + 1, seen)) return true;
      return false;
    }
    for (const [key, item] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key) || /[\u0000-\u001f\u007f]/.test(key)) return true;
      if (hasUnsafeKeys(item, depth + 1, seen)) return true;
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

function validateRpcRequest(body) {
  if (!isPlainObject(body)) {
    return { ok: false, error: 'RPC body must be a JSON object', code: 'bad-request' };
  }
  const method = body.method;
  if (typeof method !== 'string' || !RPC_METHOD_RE.test(method)) {
    return { ok: false, error: 'Invalid RPC method', code: 'bad-request' };
  }
  const args = body.args === undefined ? [] : body.args;
  if (!Array.isArray(args)) {
    return { ok: false, error: 'RPC args must be an array', code: 'bad-request' };
  }
  if (args.length > MAX_RPC_ARGS) {
    return { ok: false, error: 'RPC args are too large', code: 'too-large' };
  }
  if (hasUnsafeKeys(args)) {
    return { ok: false, error: 'RPC args contain unsafe keys', code: 'bad-request' };
  }
  let serialized;
  try {
    serialized = JSON.stringify(args);
  } catch (_) {
    return { ok: false, error: 'RPC args are not serializable', code: 'bad-request' };
  }
  if (typeof serialized === 'string' && serialized.length > MAX_RPC_BODY_BYTES) {
    return { ok: false, error: 'RPC args are too large', code: 'too-large' };
  }
  if (method !== 'events:poll' && method !== 'bench:trackPid') {
    const validated = validateIpcArgs(method, args);
    if (!validated.ok) {
      return { ok: false, error: validated.error || 'Invalid RPC arguments', code: 'invalid-args' };
    }
  }
  return { ok: true, method, args };
}

function sanitizeRpcError(error) {
  const raw = error && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : (typeof error === 'string' ? error : 'RPC operation failed');
  const firstLine = String(raw || '').split(/\r?\n/)[0]
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  return firstLine.slice(0, MAX_RPC_ERROR_LENGTH) || 'RPC operation failed';
}

function isAllowedRpcOrigin(origin) {
  if (origin === undefined || origin === null || origin === '') return true;
  let url;
  try { url = new URL(String(origin)); } catch (_) { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function createRpcResponder({ backend, events, getDaemonInfo } = {}) {
  return async function handle(body) {
    const check = validateRpcRequest(body);
    if (!check.ok) return { ok: false, error: check.error, code: check.code };
    const method = check.method;
    const args = check.args;
    try {
      let data;
      if (method === 'events:poll') {
        const drained = (events || []).splice(0, (events || []).length);
        data = {
          events: drained,
          platform: process.platform,
          versions: { app: backend.appVersion, electron: null, node: process.versions.node },
          daemon: typeof getDaemonInfo === 'function' ? getDaemonInfo() : (backend.daemonInfo || null)
        };
      } else {
        data = await dispatch(backend, method, args);
      }
      return { ok: true, data };
    } catch (e) {
      const code = e && typeof e.code === 'string'
        ? e.code.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || null
        : null;
      return { ok: false, error: sanitizeRpcError(e), code };
    }
  };
}

function getCore() {
  if (core) return core;
  core = createBackend({ send: push });
  core.ready = core.start().catch(e => core.logger.warn('web', e.message));
  core.pollEvents = () => events.splice(0, events.length);
  return core;
}

async function handleRpc(body) {
  const c = getCore();
  const responder = createRpcResponder({
    backend: c,
    events,
    getDaemonInfo: () => c.daemonInfo || null
  });
  return responder(body);
}

module.exports = {
  handleRpc,
  getCore,
  createRpcResponder,
  validateRpcRequest,
  sanitizeRpcError,
  isAllowedRpcOrigin,
  MAX_RPC_BODY_BYTES,
  MAX_RPC_ERROR_LENGTH
};
