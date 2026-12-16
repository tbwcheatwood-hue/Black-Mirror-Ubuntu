'use strict';
/**
 * Hardware & performance monitor.
 *
 * CPU/RAM come from os.* deltas (works everywhere). Windows commit charge,
 * per-process working sets and the external inference process list come from
 * the WinProbe PowerShell loop; on Linux dev machines a /proc fallback is
 * used so the UI can be exercised end-to-end.
 *
 * Honesty rules:
 *  - GPU metrics are reported ONLY when a working probe exists (nvidia-smi).
 *    Intel iGPU utilization is reported as null/“not available” — we never
 *    display invented numbers.
 *  - tok/s values come from engine logs or API usage — never synthesized.
 */
const os = require('os');
const fs = require('fs');
const { isWindows } = require('../core/util');
const { WinProbe } = require('./winprobe');

class Monitor {
  constructor(logger, opts = {}) {
    this.logger = logger;
    this.win = isWindows() ? new WinProbe(logger) : null;
    this.procFs = !isWindows();
    this.nvidia = null; // { name, vramMB } when nvidia-smi works (Windows path only)
    this._prevCpu = null;
    // Only the Windows branch of gpuSnapshot reads this.nvidia; on Linux the
    // identity comes from linuxprobe, so do not block startup with a sync call.
    if (isWindows()) this._detectNvidia();
    this.intervalMs = opts.intervalMs || 2000;
    this._timer = null;
    this.onSample = opts.onSample || (() => {});
    this.getManagedPids = opts.getManagedPids || (() => []);
    this.serverStartTimes = opts.serverStartTimes || (() => ({}));
    this.getGuardrails = opts.getGuardrails || (() => ({}));
    this.vramWarnPct = opts.vramWarnPct;
    this.tempWarnC = opts.tempWarnC;
    this._lastGpu = null;
  }

  _guardrailThresholds() {
    const g = (this.getGuardrails && this.getGuardrails()) || {};
    const vramWarnPct = Number.isFinite(Number(this.vramWarnPct)) ? Number(this.vramWarnPct)
      : (Number.isFinite(Number(g.vramWarnPct)) ? Number(g.vramWarnPct) : 90);
    const tempWarnC = Number.isFinite(Number(this.tempWarnC)) ? Number(this.tempWarnC)
      : (Number.isFinite(Number(g.tempWarnC)) ? Number(g.tempWarnC) : 80);
    return { vramWarnPct, tempWarnC };
  }

  _detectNvidia() {
    try {
      const { spawnSync } = require('child_process');
      const r = spawnSync('nvidia-smi', ['--query-gpu=name,memory.total,utilization.gpu,memory.used', '--format=csv,noheader,nounits'], { timeout: 5000, encoding: 'utf8', windowsHide: true });
      if (r.status === 0 && r.stdout.trim()) {
        const parts = r.stdout.trim().split(',').map(s => s.trim());
        this.nvidia = { name: parts[0], vramMB: parseInt(parts[1], 10) || null };
      }
    } catch (_) { /* not available */ }
  }

  _cpuSnapshot() {
    return os.cpus().map(c => {
      const t = c.times;
      return t.user + t.nice + t.sys + t.idle + t.irq;
    });
  }

  _cpuPct(prevIdle, prevTotal) {
    const cpus = os.cpus();
    let idle = 0, total = 0;
    for (const c of cpus) { idle += c.times.idle; total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq; }
    const dIdle = idle - prevIdle, dTotal = total - prevTotal;
    this._prevCpu = { idle, total };
    if (dTotal <= 0) return null;
    return Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100));
  }

  /** One monitoring sample. */
  async sample() {
    if (!this._prevCpu) {
      const cpus = os.cpus();
      this._prevCpu = { idle: cpus.reduce((a, c) => a + c.times.idle, 0), total: cpus.reduce((a, c) => a + c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq, 0) };
      await new Promise(r => setTimeout(r, 250));
    }
    const cpuPct = this._cpuPct(this._prevCpu.idle, this._prevCpu.total);
    const totalMem = os.totalmem();
    const freeMem = os.freemem();

    let committedTotal = null, committedFree = null;
    let pagefileAllocated = null, pagefileUsed = null;
    let topProcesses = [];
    const managedPids = this.getManagedPids();
    const managed = [];

    if (this.win) {
      const w = await this.win.sample();
      if (w) {
        committedTotal = w.committedLimitBytes ?? w.committedTotalBytes ?? null; // Windows commit limit (RAM + pagefile)
        committedFree = w.committedFreeBytes;
        pagefileAllocated = w.pagefileAllocatedBytes ?? null;
        pagefileUsed = w.pagefileUsedBytes ?? null;
        topProcesses = w.processes || [];
        for (const pid of managedPids) {
          const ws = this.win.pidWorkingSet(pid);
          if (ws) managed.push({ pid, memoryBytes: ws });
        }
      }
    } else {
      const mi = readMemInfo();
      if (mi) {
        // Linux dev approximation: Committed_AS ≈ commit charge; CommitLimit
        // exists on modern kernels when swap accounting is enabled.
        committedTotal = mi.CommitLimit !== undefined ? mi.CommitLimit : mi.Committed_AS;
        committedFree = mi.CommitLimit !== undefined && mi.Committed_AS !== undefined
          ? mi.CommitLimit - mi.Committed_AS
          : mi.MemAvailable;
        pagefileAllocated = mi.SwapTotal !== undefined ? mi.SwapTotal : null;
        pagefileUsed = mi.SwapTotal !== undefined && mi.SwapFree !== undefined ? mi.SwapTotal - mi.SwapFree : null;
      }
      for (const pid of managedPids) {
        const rss = readPidRss(pid);
        if (rss) managed.push({ pid, memoryBytes: rss });
      }
      topProcesses = readTopProcesses();
    }

    const sample = {
      ts: Date.now(),
      cpu: {
        percent: cpuPct !== null ? Number(cpuPct.toFixed(1)) : null,
        model: os.cpus()[0] ? os.cpus()[0].model.trim() : 'unknown',
        cores: os.cpus().length
      },
      memory: {
        totalBytes: totalMem,
        freeBytes: freeMem,
        usedPct: totalMem > 0 ? Number((100 * (1 - freeMem / totalMem)).toFixed(1)) : null,
        committedTotalBytes: committedTotal,
        committedFreeBytes: committedFree,
        committedUsedBytes: committedTotal && committedFree ? Math.max(0, committedTotal - committedFree) : null,
        pagefileAllocatedBytes: pagefileAllocated,
        pagefileUsedBytes: pagefileUsed
      },
      gpu: this.gpuSnapshot(),
      managedProcesses: managed,
      externalProcesses: null, // filled on demand (heavier probe)
      topProcesses,
      uptimeSec: Math.floor(os.uptime()),
      servers: Object.entries(this.serverStartTimes()).map(([id, t]) => ({ id, uptimeSec: Math.floor((Date.now() - t) / 1000) }))
    };
    return sample;
  }

  gpuSnapshot() {
    if (!isWindows()) {
      try {
        const { probeHardware, nvidiaProbeInfo: probeNvidiaInfo } = require('./linuxprobe');
        if (!this._linuxHw || Date.now() - (this._linuxHwAt || 0) > 8000) {
          this._linuxHw = probeHardware({ deep: false });
          this._linuxHwAt = Date.now();
        }
        const hw = this._linuxHw;
        const baseDevices = hw.gpus || [];
        const telemetry = nvidiaTelemetryState();
        // The identity probe above already timed nvidia-smi; a slow tool is not polled again.
        if (probeNvidiaInfo().slow && !telemetry.disabled) {
          nvidiaTelemetryState().disabled = true;
          nvidiaTelemetryState().callMs = probeNvidiaInfo().elapsedMs;
        }
        let liveDevices = [];
        let legacy = null;
        if (hw.nvidia && !telemetry.disabled && findNvidiaSmi()) {
          liveDevices = queryNvidiaAll() || [];
          if (!liveDevices.length) legacy = queryNvidiaLive();
        }
        const devices = mergeGpuDevices(baseDevices, liveDevices);
        const warnings = evaluateGpuWarnings(devices, this._guardrailThresholds());
        const firstLive = liveDevices[0] || null;
        const used = firstLive ? firstLive.vramUsedBytes : (legacy ? legacy.memoryUsedBytes : null);
        const total = firstLive ? firstLive.vramTotalBytes : (hw.nvidia && hw.nvidia.vramMB ? hw.nvidia.vramMB * 1024 * 1024 : null);
        const free = firstLive ? firstLive.vramFreeBytes : (used != null && total != null ? Math.max(0, total - used) : null);
        const util = firstLive ? firstLive.utilizationPercent : (legacy ? legacy.utilizationPercent : null);
        const tempC = firstLive ? firstLive.temperatureC : (devices.find(d => d.temperatureC != null)?.temperatureC ?? null);
        if (firstLive || legacy) {
          const result = {
            available: true,
            name: (firstLive && firstLive.name) || hw.nvidia.name,
            utilizationPercent: util,
            memoryUsedBytes: used,
            memoryTotalBytes: total,
            memoryFreeBytes: free,
            temperatureC: tempC,
            sharedMemoryBytes: null,
            devices,
            warnings,
            note: devices.length > 1 ? `${devices.length} GPUs reported. Per-card telemetry is in devices.` : null
          };
          this._lastGpu = result;
          return result;
        }
        const named = devices.map(g => g.name || `${g.vendor || 'gpu'}${g.deviceId ? ' ' + g.deviceId : ''}`).filter(Boolean);
        const note = telemetry.disabled
          ? `nvidia-smi answers too slowly on this host (about ${(telemetry.callMs / 1000).toFixed(1)} s), so live GPU utilization is not polled. Static GPU details are still reported.`
          : named.length
          ? `GPU hardware is visible (${named.join('; ')}) but no telemetry probe returned numbers. Seeing a device is not the same as working acceleration.`
          : 'No GPU telemetry probe available on this system (nvidia-smi absent or it returned no device). Vulkan, ROCm and SYCL are not assumed.';
        const result = {
          available: false,
          name: named[0] || null,
          utilizationPercent: null,
          memoryUsedBytes: null,
          memoryTotalBytes: null,
          memoryFreeBytes: null,
          temperatureC: devices.find(d => d.temperatureC != null)?.temperatureC ?? null,
          sharedMemoryBytes: null,
          devices,
          warnings,
          note
        };
        this._lastGpu = result;
        return result;
      } catch (e) {
        return { available: false, name: null, utilizationPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, memoryFreeBytes: null, temperatureC: null, sharedMemoryBytes: null, devices: [], warnings: [], note: `GPU probe failed: ${e.message}` };
      }
    }
    if (!this.nvidia) {
      return {
        available: false,
        name: null,
        utilizationPercent: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        memoryFreeBytes: null,
        temperatureC: null,
        sharedMemoryBytes: null,
        devices: [],
        warnings: [],
        note: 'No GPU telemetry probe available on this system (nvidia-smi absent). Intel iGPU utilization has no standard user-space API here; GPU acceleration may still work through Vulkan/SYCL but is not claimed.'
      };
    }
    try {
      const live = queryNvidiaLive();
      if (live) {
        const devices = [{ vendor: 'nvidia', name: this.nvidia.name, index: 0, vramTotalBytes: this.nvidia.vramMB ? this.nvidia.vramMB * 1024 * 1024 : null, vramUsedBytes: live.memoryUsedBytes, vramFreeBytes: live.memoryUsedBytes != null && this.nvidia.vramMB ? Math.max(0, this.nvidia.vramMB * 1024 * 1024 - live.memoryUsedBytes) : null, utilizationPercent: live.utilizationPercent }];
        const result = {
          available: true, name: this.nvidia.name,
          utilizationPercent: live.utilizationPercent,
          memoryUsedBytes: live.memoryUsedBytes,
          memoryTotalBytes: this.nvidia.vramMB ? this.nvidia.vramMB * 1024 * 1024 : null,
          memoryFreeBytes: devices[0].vramFreeBytes,
          temperatureC: null,
          sharedMemoryBytes: null,
          devices,
          warnings: evaluateGpuWarnings(devices, this._guardrailThresholds()),
          note: null
        };
        this._lastGpu = result;
        return result;
      }
    } catch (_) { /* fall through */ }
    return { available: false, name: this.nvidia.name, utilizationPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, memoryFreeBytes: null, temperatureC: null, sharedMemoryBytes: null, devices: [], warnings: [], note: 'nvidia-smi probe failed' };
  }

  /** Current GPU inventory for the auto-balance calculator (includes warnings). */
  gpuInventory() {
    const gpu = this.gpuSnapshot();
    return { ts: Date.now(), devices: gpu.devices || [], warnings: gpu.warnings || [], note: gpu.note || null, available: !!gpu.available };
  }

  /** Proportional --tensor-split suggestion from live per-card free VRAM. */
  autoBalanceGpus(opts = {}) {
    const snap = this.gpuInventory();
    const { autoBalanceGpuSplit } = require('./linuxprobe');
    const balance = autoBalanceGpuSplit(snap.devices, opts);
    return { ...balance, devices: snap.devices, warnings: snap.warnings };
  }

  /** Heavier external process listing (llama-server/ollama/lemonade). */
  async externalProcesses(controller) {
    if (controller && typeof controller.listExternal === 'function') {
      try { return await controller.listExternal(); } catch (_) { return []; }
    }
    return [];
  }

  start() {
    if (this._timer) return;
    this._stopped = false;
    const tick = async () => {
      if (this._stopped) return;
      try {
        const s = await this.sample();
        if (!this._stopped) this.onSample(s);
      } catch (_) { /* never crash the loop */ }
      if (this._stopped) return;
      // Schedule after the sample finishes so a slow probe can never overlap
      // the next polling interval.
      this._timer = setTimeout(tick, this.intervalMs);
      if (this._timer.unref) this._timer.unref();
    };
    this._timer = setTimeout(tick, this.intervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  stop() {
    this._stopped = true;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this.win) this.win.stop();
  }
}

function findNvidiaSmi() {
  const { findExecutable } = require('../core/util');
  return findExecutable('nvidia-smi');
}

// nvidia-smi is called synchronously from the sample loop. On some hosts
// (older Kepler-era drivers) a call takes several seconds, which would block
// the main process for longer than the sample interval. After one call slower
// than NVIDIA_LIVE_SLOW_MS, live telemetry is dropped and reported as absent.
const NVIDIA_LIVE_SLOW_MS = 1000;
const nvidiaTelemetry = { disabled: false, callMs: null };

function nvidiaTelemetryState() {
  return nvidiaTelemetry;
}

function resetNvidiaTelemetry() {
  nvidiaTelemetry.disabled = false;
  nvidiaTelemetry.callMs = null;
}

function queryNvidiaLive() {
  const { spawnSync } = require('child_process');
  if (nvidiaTelemetry.disabled) return null;
  const startedAt = Date.now();
  const r = spawnSync('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used', '--format=csv,noheader,nounits'], { timeout: 4000, encoding: 'utf8', windowsHide: true });
  const callMs = Date.now() - startedAt;
  if (callMs > NVIDIA_LIVE_SLOW_MS || r.error) {
    nvidiaTelemetry.disabled = true;
    nvidiaTelemetry.callMs = callMs;
    return null;
  }
  if (r.status !== 0 || !r.stdout) return null;
  const line = r.stdout.trim().split('\n')[0];
  const [util, used] = line.split(',').map(s => parseInt(s.trim(), 10));
  return {
    utilizationPercent: Number.isNaN(util) ? null : util,
    memoryUsedBytes: Number.isNaN(used) ? null : used * 1024 * 1024
  };
}

/** All-GPU live telemetry (memory free/used, temperature, utilization). */
function queryNvidiaAll() {
  const { spawnSync } = require('child_process');
  if (nvidiaTelemetry.disabled) return null;
  const startedAt = Date.now();
  const r = spawnSync('nvidia-smi', [
    '--query-gpu=index,name,memory.total,memory.used,memory.free,temperature.gpu,utilization.gpu',
    '--format=csv,noheader,nounits'
  ], { timeout: 4000, encoding: 'utf8', windowsHide: true });
  const callMs = Date.now() - startedAt;
  if (callMs > NVIDIA_LIVE_SLOW_MS || r.error) {
    nvidiaTelemetry.disabled = true;
    nvidiaTelemetry.callMs = callMs;
    return null;
  }
  if (r.status !== 0 || !r.stdout) return null;
  const { parseNvidiaTelemetry } = require('./linuxprobe');
  return parseNvidiaTelemetry(r.stdout);
}

/** Merge nvidia-smi live telemetry into the sysfs/probe GPU list. */
function mergeGpuDevices(baseDevices, liveDevices) {
  const out = (baseDevices || []).map(g => ({ ...g }));
  const used = new Set();
  for (const live of (liveDevices || [])) {
    const liveName = String(live.name || '').toLowerCase();
    let i = out.findIndex((g, idx) => {
      if (used.has(idx) || g.vendor !== 'nvidia') return false;
      const n = String(g.name || '').toLowerCase();
      return n && liveName && (n.includes(liveName) || liveName.includes(n));
    });
    if (i < 0) i = out.findIndex((g, idx) => !used.has(idx) && g.vendor === 'nvidia' && !g.name);
    if (i >= 0) {
      used.add(i);
      const prev = out[i];
      out[i] = {
        ...prev,
        ...live,
        id: prev.id || `nvidia${live.index}`,
        index: live.index,
        cudaIndex: live.index,
        vramBytes: live.vramTotalBytes ?? prev.vramBytes,
        vramTotalBytes: live.vramTotalBytes ?? prev.vramTotalBytes,
        vramUsedBytes: live.vramUsedBytes ?? prev.vramUsedBytes,
        vramFreeBytes: live.vramFreeBytes ?? prev.vramFreeBytes
      };
    } else {
      out.push({ ...live, id: `nvidia${live.index}`, cudaIndex: live.index });
    }
  }
  return out.map((g, i) => ({ ...g, index: Number.isInteger(g.index) ? g.index : i }));
}

function fmtGpuBytes(b) {
  const n = Number(b);
  if (!Number.isFinite(n)) return 'n/a';
  return (n / (1024 ** 3)).toFixed(1) + ' GB';
}

/** Evaluate VRAM and thermal threshold warnings from per-device telemetry. */
function evaluateGpuWarnings(devices, opts = {}) {
  const vramWarnPct = Number.isFinite(Number(opts.vramWarnPct)) ? Number(opts.vramWarnPct) : 90;
  const tempWarnC = Number.isFinite(Number(opts.tempWarnC)) ? Number(opts.tempWarnC) : 80;
  const out = [];
  for (const [i, g] of (devices || []).entries()) {
    const totalRaw = g.vramTotalBytes ?? g.vramBytes;
    const usedRaw = g.vramUsedBytes;
    const freeRaw = g.vramFreeBytes;
    const total = totalRaw == null ? null : Number(totalRaw);
    const used = usedRaw == null ? null : Number(usedRaw);
    const free = freeRaw == null ? null : Number(freeRaw);
    let usedPct = null;
    let usedForMessage = used;
    if (Number.isFinite(total) && total > 0) {
      if (Number.isFinite(used)) usedPct = Math.min(100, Math.max(0, (used / total) * 100));
      else if (Number.isFinite(free)) {
        usedForMessage = Math.max(0, total - free);
        usedPct = Math.min(100, Math.max(0, (usedForMessage / total) * 100));
      }
    }
    const label = g.name || `${g.vendor || 'GPU'} ${g.index ?? i}`;
    if (usedPct != null && usedPct >= vramWarnPct) {
      out.push({
        type: 'vram', severity: usedPct >= Math.min(99, vramWarnPct + 5) ? 'danger' : 'warning',
        device: label, value: Number(usedPct.toFixed(1)), threshold: vramWarnPct,
        message: `${label}: VRAM ${usedPct.toFixed(0)}% used (${fmtGpuBytes(usedForMessage)} of ${fmtGpuBytes(total)}) — threshold ${vramWarnPct}%`
      });
    }
    const temp = Number(g.temperatureC);
    if (g.temperatureC != null && Number.isFinite(temp) && temp >= tempWarnC) {
      out.push({
        type: 'thermal', severity: temp >= tempWarnC + 5 ? 'danger' : 'warning',
        device: label, value: temp, threshold: tempWarnC,
        message: `${label}: ${temp.toFixed(0)}°C — thermal threshold ${tempWarnC}°C`
      });
    }
  }
  return out;
}

/** Linux helpers (dev environment). */
function readMemInfo() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const out = {};
    for (const line of txt.split('\n')) {
      const m = line.match(/^(\w+):\s+(\d+)\s*kB/);
      if (m) out[m[1]] = parseInt(m[2], 10) * 1024;
    }
    return out;
  } catch (_) { return null; }
}

function readPidRss(pid) {
  try {
    const txt = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = txt.match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? parseInt(m[1], 10) * 1024 : null;
  } catch (_) { return null; }
}

function readTopProcesses() {
  try {
    const { spawnSync } = require('child_process');
    const r = spawnSync('ps', ['-eo', 'pid,comm,pcpu,rss', '--sort=-rss', '--no-headers'], {
      timeout: 3000,
      encoding: 'utf8',
      windowsHide: true
    });
    if (!r || r.status !== 0 || typeof r.stdout !== 'string') return [];
    return r.stdout
      .split('\n')
      .filter(line => line.trim())
      .slice(0, 10)
      .map(line => {
        const [pid, comm, pcpu, rss] = line.trim().split(/\s+/);
        const pidNum = parseInt(pid, 10);
        const rssKb = parseInt(rss, 10);
        const cpu = parseFloat(pcpu);
        if (!Number.isFinite(pidNum)) return null;
        return {
          pid: pidNum,
          name: comm || '',
          wsBytes: Number.isFinite(rssKb) && rssKb > 0 ? rssKb * 1024 : 0,
          cpuPercent: Number.isFinite(cpu) ? cpu : 0
        };
      })
      .filter(Boolean);
  } catch (_) { return []; }
}

module.exports = {
  Monitor, readMemInfo, readPidRss, readTopProcesses, queryNvidiaLive, queryNvidiaAll,
  mergeGpuDevices, evaluateGpuWarnings, nvidiaTelemetryState, resetNvidiaTelemetry
};
