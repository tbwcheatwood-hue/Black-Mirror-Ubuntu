'use strict';
/** Port availability checks. */
const net = require('net');

/**
 * Check whether a TCP port is free for binding on a given host.
 * Returns { free, reason } — 'in-use' when something already listens there.
 */
function checkPort(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise(resolve => {
    const srv = net.createServer();
    let settled = false;
    const done = r => { if (!settled) { settled = true; resolve(r); } };
    srv.once('error', err => {
      done(err.code === 'EADDRINUSE' || err.code === 'EACCES'
        ? { free: false, reason: err.code === 'EACCES' ? 'no-permission' : 'in-use' }
        : { free: false, reason: err.code });
    });
    srv.once('listening', () => {
      srv.close(() => done({ free: true, reason: null }));
    });
    try {
      srv.listen({ port, host, exclusive: true });
    } catch (e) {
      done({ free: false, reason: e.code });
    }
    setTimeout(() => done({ free: false, reason: 'timeout' }), timeoutMs);
  });
}

/** Find the first free port in a range, preferring `preferred`. */
async function findFreePort(preferred, host = '127.0.0.1', span = 20) {
  for (let p = preferred; p < preferred + span; p++) {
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
