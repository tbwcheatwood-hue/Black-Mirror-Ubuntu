'use strict';
/** Port availability checks. */
const net = require('net');

/**
 * Check whether a TCP port is free for binding on a given host.
 * Returns { free, reason } — 'in-use' when something already listens there.
 */
function checkPort(port, host = '127.0.0.1', timeoutMs = 800) {
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    return Promise.resolve({ free: false, reason: 'invalid-port' });
  }
  return new Promise(resolve => {
    const srv = net.createServer();
    let settled = false;
    let timer = null;
    const cleanupTimer = () => {
      if (timer) { clearTimeout(timer); timer = null; }
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      resolve(result);
    };
    srv.on('error', err => {
      if (settled) return;
      try { srv.close(); } catch (_) { /* already closed */ }
      finish(err.code === 'EADDRINUSE' || err.code === 'EACCES'
        ? { free: false, reason: err.code === 'EACCES' ? 'no-permission' : 'in-use' }
        : { free: false, reason: err.code });
    });
    srv.on('listening', () => {
      if (settled) {
        try { srv.close(); } catch (_) { /* timed out earlier */ }
        return;
      }
      settled = true;
      cleanupTimer();
      srv.close(() => resolve({ free: true, reason: null }));
    });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer = null;
      // Close the probe if listen completes after the deadline, and resolve now.
      try { srv.close(); } catch (_) { /* not listening yet */ }
      resolve({ free: false, reason: 'timeout' });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    try {
      srv.listen({ port: portNumber, host, exclusive: true });
    } catch (e) {
      finish({ free: false, reason: e.code });
    }
  });
}

/** Find the first free port in a range, preferring `preferred`. */
async function findFreePort(preferred, host = '127.0.0.1', span = 20) {
  const rawStart = Number(preferred);
  const start = Number.isFinite(rawStart) ? Math.max(1, Math.min(65535, Math.trunc(rawStart))) : 1;
  const rawSpan = Number(span);
  const count = Number.isFinite(rawSpan) ? Math.max(1, Math.trunc(rawSpan)) : 20;
  const end = Math.min(65535, start + count - 1);
  for (let p = start; p <= end; p++) {
    const st = await checkPort(p, host);
    if (st.free) return p;
  }
  return null;
}

/**
 * Find a free port while also skipping ports reserved by the caller (for
 * example the gateway port and already running managed servers).
 */
async function findFreePortExcluding(preferred, host = '127.0.0.1', reservedPorts = [], span = 40) {
  const reserved = new Set((reservedPorts || []).map(Number).filter(n => Number.isFinite(n) && n > 0));
  const start = Math.max(1, Number(preferred) || 1);
  const end = Math.min(65535, start + Math.max(1, Number(span) || 1));
  for (let p = start; p <= end; p++) {
    if (reserved.has(p)) continue;
    const st = await checkPort(p, host);
    if (st.free) return p;
  }
  return null;
}

const isPrivileged = port => port < 1024;
const isLoopbackHost = host => ['127.0.0.1', 'localhost', '::1'].includes(String(host || '').trim().toLowerCase());

module.exports = { checkPort, findFreePort, findFreePortExcluding, isPrivileged, isLoopbackHost };
