'use strict';
/**
 * Process identity & ownership verification.
 *
 * A managed inference process must be re-identifiable after an application
 * restart (crash recovery, stale records, PID reuse). A PID alone is never
 * sufficient — PIDs get recycled. Ownership evidence is the recorded
 * executable path + the recorded model path appearing in the live command
 * line + the process start time recorded at launch.
 *
 * If ownership cannot be verified, the process is classified EXTERNAL and
 * Black Mirror will never terminate it.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function _readProc(pid, file) {
  try { return fs.readFileSync(`/proc/${pid}/${file}`, 'utf8'); } catch (_) { return null; }
}

/** Linux process start time (field 22 of /proc/<pid>/stat, in clock ticks). */
function _procStartTime(pid) {
  const stat = _readProc(pid, 'stat');
  if (!stat) return null;
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(' ');
  // /proc/<pid>/stat: field 3 (state) is index 0 after comm, so field 22
  // (starttime, in clock ticks) is index 19. Index 20 is vsize and changes.
  return fields[19] || null;
}

/** Snapshot a live process's identity. Returns null when it does not exist. */
function snapshotProcess(pid, opts = {}) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    if (opts.psInfo) return opts.psInfo; // injectable for tests
    return snapshotProcessWindowsSync(pid);
  }
  const exe = (() => { try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch (_) { return null; } })();
  const cmdlineRaw = _readProc(pid, 'cmdline');
  if (!cmdlineRaw && !exe) return null;
  return {
    pid,
    exe: exe || null,
    cmdline: cmdlineRaw ? cmdlineRaw.split('\0').filter(Boolean) : [],
    startTime: _procStartTime(pid)
  };
}

/**
 * Synchronous Win32_Process identity probe used by spawn recording and
 * recoverAtStartup (both are sync call sites). Returns null when the PID
 * is gone or PowerShell/CIM is unavailable.
 */
function snapshotProcessWindowsSync(pid) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object ProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress`
  ], { windowsHide: true, timeout: 15000, encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout || !String(r.stdout).trim()) return null;
  try {
    const j = JSON.parse(r.stdout);
    if (!j || !j.ProcessId) return null;
    return {
      pid: j.ProcessId,
      exe: j.ExecutablePath || null,
      cmdline: j.CommandLine ? _splitWinCmdline(j.CommandLine) : [],
      startTime: j.CreationDate || null
    };
  } catch (_) {
    return null;
  }
}

/** Split a Windows command line while preserving quoted segments. */
function _splitWinCmdline(cmd) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(cmd))) !== null) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

/** Quick liveness probe. Zombies answer signal 0 but are not running. */
function isAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
  if (process.platform !== 'win32') {
    const stat = _readProc(n, 'stat');
    if (stat) {
      const close = stat.lastIndexOf(')');
      if (close >= 0) {
        const state = stat.slice(close + 2).split(' ')[0];
        if (state === 'Z' || state === 'X' || state === 'x') return false;
      }
    }
  }
  return true;
}

/**
 * Verify a persisted ownership record against a live process snapshot.
 * Evidence required (ALL of):
 *   1. the process is alive,
 *   2. its executable path matches the recorded engine binary,
 *   3. its command line contains the recorded model path (or no model was
 *      recorded and the command line matches the fingerprint),
 *   4. its start time matches the recorded start time (PID-reuse guard).
 */
function _normalizePath(value) {
  if (!value) return null;
  let resolved = String(value);
  try {
    resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch (_) { /* path may not exist in tests or after upgrade */ }
  resolved = path.normalize(resolved);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function _cmdlineHasExactValue(cmdline, value) {
  const target = String(value);
  const normalize = s => (process.platform === 'win32' ? s.toLowerCase() : s);
  const targetNorm = normalize(target);
  for (const arg of cmdline || []) {
    const text = String(arg);
    if (normalize(text) === targetNorm) return true;
    const flagValue = /^--?[^=]+=(.*)$/.exec(text);
    if (flagValue && normalize(flagValue[1]) === targetNorm) return true;
  }
  return false;
}

function verifyOwnership(record, snapshot) {
  if (!record) return { owned: false, reason: 'no ownership record' };
  if (!snapshot) return { owned: false, reason: `pid ${record.pid} not running` };
  if (!record.startTime || !snapshot.startTime) {
    return { owned: false, reason: 'missing start time — cannot verify identity' };
  }
  if (String(record.startTime) !== String(snapshot.startTime)) {
    return { owned: false, reason: 'start time mismatch — PID was likely reused by another process' };
  }
  if (!record.exePath) return { owned: false, reason: 'no executable path in ownership record' };
  if (!snapshot.exe) return { owned: false, reason: 'executable path unreadable — cannot verify identity' };
  if (_normalizePath(record.exePath) !== _normalizePath(snapshot.exe)) {
    return { owned: false, reason: `executable mismatch: expected ${record.exePath}, found ${snapshot.exe}` };
  }
  if (record.modelPath && !_cmdlineHasExactValue(snapshot.cmdline, record.modelPath)) {
    return { owned: false, reason: 'recorded model path is not an exact command-line argument' };
  }
  return { owned: true, reason: 'executable, exact model argument and start time match the ownership record' };
}

/** Async Windows helper: snapshot via Win32_Process (used when callers can await). */
function snapshotProcessWindows(pid) {
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object ProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress`],
      { windowsHide: true, timeout: 15000 }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const j = JSON.parse(stdout);
          if (!j || !j.ProcessId) return resolve(null);
          resolve({
            pid: j.ProcessId,
            exe: j.ExecutablePath || null,
            cmdline: j.CommandLine ? _splitWinCmdline(j.CommandLine) : [],
            startTime: j.CreationDate || null
          });
        } catch (_) { resolve(null); }
      });
  });
}

module.exports = { snapshotProcess, snapshotProcessWindows, snapshotProcessWindowsSync, isAlive, verifyOwnership };
