'use strict';
/**
 * Client for an already-running Black Mirror headless daemon.
 * The Electron main process uses this to attach to the daemon instead of
 * creating a second set of controllers / managed servers.
 */
const fs = require('fs');
const path = require('path');

class DaemonClient {
  constructor(info, opts = {}) {
    this.info = { ...info };
    this.token = typeof info.token === 'string' ? info.token : '';
    this.fetchImpl = opts.fetchImpl || fetch;
    this.pollMs = opts.pollMs || 300;
    this.rpcTimeoutMs = Number(opts.rpcTimeoutMs) > 0 ? Number(opts.rpcTimeoutMs) : 0;
    this.eventPollTimeoutMs = Number(opts.eventPollTimeoutMs) > 0 ? Number(opts.eventPollTimeoutMs) : 10000;
    let host = info.host || '127.0.0.1';
    if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
    const bracketed = host.includes(':') ? `[${host}]` : host;
    this.baseUrl = `http://${bracketed}:${Number(info.port)}`;
    this.rpcUrl = this.baseUrl + (info.rpcPath || '/api/bm');
    this._timer = null;
    this._stopped = true;
  }

  static async discover(dataDir, opts = {}) {
    const file = opts.discoveryFile || path.join(dataDir, 'daemon.json');
    let info;
    try {
      info = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
    if (!info || !info.port) return null;
    const client = new DaemonClient(info, opts);
    try {
      const health = await client.health();
      if (!health || health.ok !== true) return null;
      if (health.dataDir && path.resolve(health.dataDir) !== path.resolve(dataDir)) return null;
      client.info = { ...client.info, ...health, port: Number(client.info.port) };
      return client;
    } catch (_) {
      return null;
    }
  }

  async health() {
    const res = await this.fetchImpl(`${this.baseUrl}/health`, {
      signal: AbortSignal.timeout(2000)
    });
    if (!res.ok) throw new Error(`daemon health HTTP ${res.status}`);
    return res.json();
  }

  async call(method, args = [], opts = {}) {
    const headers = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const timeoutMs = opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : this.rpcTimeoutMs;
    const init = {
      method: 'POST',
      headers,
      body: JSON.stringify({ method, args: args || [] })
    };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    let res;
    try {
      res = await this.fetchImpl(this.rpcUrl, init);
    } catch (e) {
      if (init.signal && init.signal.aborted) {
        const err = new Error(`daemon request timed out after ${timeoutMs}ms: ${method}`);
        err.code = 'timeout';
        throw err;
      }
      throw e;
    }
    const j = await res.json();
    if (!j || j.ok !== true) {
      const err = new Error(j && j.error ? j.error : 'daemon request failed');
      err.code = j && j.code;
      throw err;
    }
    return j.data;
  }

  /**
   * Poll events:poll and deliver each {channel,payload} to onEvent.
   * Returns a stop function. The timer is unref'd so tests can exit freely.
   */
  startEvents(onEvent) {
    this._stopped = false;
    const loop = async () => {
      if (this._stopped) return;
      try {
        const batch = await this.call('events:poll', [], { timeoutMs: this.eventPollTimeoutMs });
        for (const ev of (batch && batch.events) || []) {
          try {
            const result = onEvent(ev);
            if (result && typeof result.catch === 'function') result.catch(() => { /* async listener error must not break polling */ });
          } catch (_) { /* listener error must not break polling */ }
        }
      } catch (_) { /* daemon may be restarting; keep polling */ }
      if (!this._stopped) {
        this._timer = setTimeout(loop, this.pollMs);
        if (this._timer.unref) this._timer.unref();
      }
    };
    loop();
    return () => {
      this._stopped = true;
      if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    };
  }

  close() {
    this._stopped = true;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }
}

module.exports = { DaemonClient };
