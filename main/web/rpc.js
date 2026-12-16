'use strict';
/**
 * HTTP RPC for the Ubuntu live preview and headless daemon.
 * Same operations as Electron IPC. This module never imports Electron.
 */
const { createBackend } = require('../core/backend');
const { dispatch } = require('../core/rpc-dispatch');

let core = null;
const events = [];

function push(channel, payload) {
  events.push({ channel, payload });
  if (events.length > 300) events.shift();
}

function createRpcResponder({ backend, events, getDaemonInfo } = {}) {
  return async function handle(body) {
    const method = body && body.method;
    const args = (body && body.args) || [];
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
      return { ok: false, error: e.message, code: e.code || null };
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

module.exports = { handleRpc, getCore, createRpcResponder };
