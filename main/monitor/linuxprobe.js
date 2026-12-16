'use strict';
/**
 * Native Linux hardware probe.
 *
 * Reads /proc and /sys first. Optional tools (lscpu, nvidia-smi, vulkaninfo,
 * rocminfo, sycl-ls) are used only when they exist on PATH. Missing tools
 * produce honest "unknown" / "not probed" results — never invented devices,
 * VRAM figures or "acceleration works" claims.
 *
 * A GPU showing up in sysfs does NOT mean CUDA, ROCm, Vulkan or SYCL
 * inference will succeed. Those runtimes are reported separately, and only
 * when a probe actually responded.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { findExecutable } = require('../core/util');

const VENDOR = {
  '0x10de': 'nvidia',
  '0x1002': 'amd',
  '0x8086': 'intel'
};

function defaultRun(cmd, args, timeout = 4000) {
  try {
    const r = spawnSync(cmd, args, { timeout, encoding: 'utf8', windowsHide: true });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? r.error.message : null };
  } catch (e) {
    return { status: null, stdout: '', stderr: '', error: e.message };
  }
}

function parseCpuInfo(text) {
  const blocks = String(text || '').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  let model = 'unknown';
  let flags = [];
  const phys = new Set();
  let threads = 0;
  for (const block of blocks) {
    if (!/^processor\s*:/m.test(block)) continue;
    threads++;
    const modelLine = block.match(/^model name\s*:\s*(.+)$/m);
    if (modelLine) model = modelLine[1].trim();
    const flagLine = block.match(/^flags\s*:\s*(.+)$/m);
    if (flagLine && !flags.length) flags = flagLine[1].trim().split(/\s+/);
    const physId = (block.match(/^physical id\s*:\s*(\d+)/m) || [])[1];
    const coreId = (block.match(/^core id\s*:\s*(\d+)/m) || [])[1];
    if (physId != null && coreId != null) phys.add(`${physId}:${coreId}`);
  }
  return {
    model,
    logicalThreads: threads || null,
    physicalCores: phys.size || null,
    flags
  };
}

function parseMemInfo(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)\s+kB/);
    if (m) out[m[1]] = parseInt(m[2], 10) * 1024;
  }
  const total = out.MemTotal || null;
  const available = out.MemAvailable != null ? out.MemAvailable : (out.MemFree || null);
  const swapTotal = out.SwapTotal != null ? out.SwapTotal : null;
  const swapFree = out.SwapFree != null ? out.SwapFree : null;
  return {
    totalBytes: total,
    availableBytes: available,
    freeBytes: out.MemFree || null,
    swapTotalBytes: swapTotal,
    swapFreeBytes: swapFree,
    swapUsedBytes: swapTotal != null && swapFree != null ? Math.max(0, swapTotal - swapFree) : null,
    commitLimitBytes: out.CommitLimit != null ? out.CommitLimit : null,
    committedBytes: out.Committed_AS != null ? out.Committed_AS : null
  };
}

function readHwmonTemp(readdir, read, dev) {
  try {
    const base = path.join(dev, 'hwmon');
    const entries = readdir(base) || [];
    for (const entry of entries) {
      if (!/^hwmon\d+$/.test(entry)) continue;
      const raw = safeRead(read, path.join(base, entry, 'temp1_input'));
      if (raw && /^-?\d+$/.test(raw.trim())) return parseInt(raw.trim(), 10) / 1000;
    }
  } catch (_) { /* no hwmon node */ }
  return null;
}

function readSysGpus(opts) {
  const exists = opts.existsSync;
  const read = opts.readFileSync;
  const readdir = opts.readdirSync;
  const root = opts.sysRoot || '/sys/class/drm';
  const gpus = [];
  let names = [];
  try { names = readdir(root); } catch (_) { return gpus; }
  for (const name of names) {
    if (!/^card\d+$/.test(name)) continue;
    const dev = path.join(root, name, 'device');
    if (!exists(dev)) continue;
    const vendorRaw = safeRead(read, path.join(dev, 'vendor'));
    const deviceRaw = safeRead(read, path.join(dev, 'device'));
    if (!vendorRaw) continue;
    const vendorId = vendorRaw.trim().toLowerCase();
    const vendor = VENDOR[vendorId] || 'other';
    // Skip render-only duplicates: cardN is the primary node.
    let vramBytes = null;
    let shared = false;
    const vramTotal = safeRead(read, path.join(dev, 'mem_info_vram_total'));
    vramBytes = parseSysUint(vramTotal);
    const vramUsedRaw = safeRead(read, path.join(dev, 'mem_info_vram_used'));
    let vramUsedBytes = null;
    vramUsedBytes = parseSysUint(vramUsedRaw);
    const vramFreeBytes = vramBytes != null && vramUsedBytes != null ? Math.max(0, vramBytes - vramUsedBytes) : null;
    const gtt = safeRead(read, path.join(dev, 'mem_info_gtt_total'));
    let sharedBytes = null;
    sharedBytes = parseSysUint(gtt);
    const gttUsedRaw = safeRead(read, path.join(dev, 'mem_info_gtt_used'));
    let sharedUsedBytes = null;
    sharedUsedBytes = parseSysUint(gttUsedRaw);
    if (vendor === 'intel' && vramBytes == null) shared = true;
    const temperatureC = readHwmonTemp(readdir, read, dev);
    let driver = null;
    try {
      const link = opts.readlinkSync ? opts.readlinkSync(path.join(dev, 'driver')) : fs.readlinkSync(path.join(dev, 'driver'));
      driver = path.basename(link);
    } catch (_) { /* no driver bound */ }
    const product = safeRead(read, path.join(dev, 'product_name'))
      || safeRead(read, path.join(root, name, 'device', 'product_name'));
    gpus.push({
      id: name,
      index: parseInt(name.replace(/^card/, ''), 10),
      vendor,
      vendorId,
      deviceId: deviceRaw ? deviceRaw.trim().toLowerCase() : null,
      name: product ? product.trim() : null,
      driver,
      vramBytes,
      vramTotalBytes: vramBytes,
      vramUsedBytes,
      vramFreeBytes,
      temperatureC,
      sharedMemoryBytes: sharedBytes,
      sharedMemoryUsedBytes: sharedUsedBytes,
      shared,
      source: 'sysfs',
      telemetry: temperatureC != null || vramUsedBytes != null ? 'sysfs' : null
    });
  }
  return gpus;
}

function safeRead(read, p) {
  try { return read(p, 'utf8'); } catch (_) { return null; }
}

function parseSysUint(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseNvidiaSmi(text) {
  const gpus = [];
  const isNA = value => /^\[?n\/a\]?$/i.test(String(value == null ? '' : value).trim());
  // csv: name, memory.total, driver_version, compute_cap  OR multi-query
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^name\s*,/i.test(trimmed)) continue;
    const parts = trimmed.split(',').map(s => s.trim());
    if (parts.length < 2) continue;
    const name = parts[0] && !isNA(parts[0]) ? parts[0] : null;
    const vramDigits = String(parts[1] == null ? '' : parts[1]).replace(/[^\d]/g, '');
    const vram = vramDigits ? parseInt(vramDigits, 10) : NaN;
    const vramMB = Number.isFinite(vram) && vram >= 0 ? vram : null;
    const driver = parts[2] && !isNA(parts[2]) ? parts[2] : null;
    const ccRaw = parts[3] && !isNA(parts[3]) ? parts[3].trim() : '';
    const cc = /^\d+\.\d+$/.test(ccRaw) ? ccRaw : null;
    if (!name && vramMB == null && !driver && !cc) continue;
    gpus.push({
      vendor: 'nvidia',
      name,
      vramMB,
      vramBytes: vramMB == null ? null : vramMB * 1024 * 1024,
      driver,
      computeCapability: cc,
      computeMajor: cc ? parseInt(cc.split('.')[0], 10) : null,
      source: 'nvidia-smi',
      telemetry: 'nvidia-smi'
    });
  }
  return gpus;
}

function parseCudaVersion(text) {
  const m = String(text || '').match(/CUDA Version:\s*([0-9.]+)/i);
  return m ? m[1] : null;
}

function _num(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s || /^\[?n\/a\]?$/i.test(s)) return null;
  const n = parseFloat(s.replace(/,/g, '').replace(/[^0-9.+-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse live nvidia-smi telemetry CSV:
 *   index, name, memory.total, memory.used, memory.free, temperature.gpu, utilization.gpu
 * Units are optional (MiB/C/% suffixes are tolerated). Never invents numbers.
 */
function parseNvidiaTelemetry(text) {
  const gpus = [];
  const isNA = value => /^\[?n\/a\]?$/i.test(String(value == null ? '' : value).trim());
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^index\s*,/i.test(trimmed)) continue;
    const parts = trimmed.split(',').map(s => s.trim());
    if (parts.length < 5) continue;
    const index = _num(parts[0]);
    const name = parts[1] && !isNA(parts[1]) ? parts[1] : null;
    const totalMB = _num(parts[2]);
    const usedMB = _num(parts[3]);
    const freeMB = parts.length >= 6 ? _num(parts[4]) : (totalMB != null && usedMB != null ? Math.max(0, totalMB - usedMB) : null);
    const tempC = parts.length >= 6 ? _num(parts[5]) : _num(parts[4]);
    const util = parts.length >= 7 ? _num(parts[6]) : null;
    if (!name && totalMB == null && usedMB == null && freeMB == null && tempC == null && util == null) continue;
    const toBytes = mb => (mb == null || mb < 0 ? null : Math.round(mb * 1024 * 1024));
    gpus.push({
      index: index == null || index < 0 ? gpus.length : Math.round(index),
      name,
      vramTotalBytes: toBytes(totalMB),
      vramUsedBytes: toBytes(usedMB),
      vramFreeBytes: toBytes(freeMB),
      temperatureC: tempC,
      utilizationPercent: util,
      vendor: 'nvidia',
      source: 'nvidia-smi-live',
      telemetry: 'nvidia-smi'
    });
  }
  return gpus;
}

/**
 * Generate llama.cpp --tensor-split ratios and a main GPU from live per-card
 * free VRAM. Falls back to total VRAM when free figures are unavailable. The
 * result is advisory: it reflects the instant telemetry was read, not a benchmark.
 */
function autoBalanceGpuSplit(gpus, opts = {}) {
  const list = Array.isArray(gpus) ? gpus : [];
  const reserveBytes = Math.max(0, Number(opts.reserveBytes) || 0);
  const norm = list.map((g, i) => {
    const free = _num(g.vramFreeBytes ?? g.memoryFreeBytes ?? g.freeBytes);
    const total = _num(g.vramTotalBytes ?? g.vramBytes ?? g.memoryTotalBytes ?? g.totalBytes);
    return {
      index: Number.isInteger(g.index) ? g.index : (Number.isInteger(g.deviceIndex) ? g.deviceIndex : i),
      name: g.name || `${g.vendor || 'gpu'} ${i}`,
      vendor: g.vendor || null,
      freeBytes: free,
      totalBytes: total,
      shared: !!g.shared,
      usableFree: free != null ? Math.max(0, free - reserveBytes) : null
    };
  });
  let eligible = norm.filter(g => !g.shared && g.usableFree != null && g.usableFree > 0);
  let basis = 'free-vram';
  let sizes = eligible.map(g => g.usableFree);
  if (!eligible.length) {
    eligible = norm.filter(g => !g.shared && g.totalBytes != null && g.totalBytes > 0);
    basis = 'total-vram';
    sizes = eligible.map(g => g.totalBytes);
  }
  if (!eligible.length) {
    return {
      ratios: [], tensorSplit: '', mainGpu: null, deviceIndices: [], sizesBytes: [],
      basis: 'none',
      note: 'No GPU with a reported VRAM figure was found; auto-balance needs nvidia-smi or sysfs VRAM telemetry.'
    };
  }
  const min = Math.min(...sizes);
  const ratios = sizes.map(v => Math.round((v / min) * 100) / 100);
  const maxSize = Math.max(...sizes);
  const mainIdx = sizes.indexOf(maxSize);
  return {
    ratios,
    tensorSplit: ratios.join(','),
    mainGpu: eligible[mainIdx].index,
    deviceIndices: eligible.map(g => g.index),
    sizesBytes: sizes,
    basis,
    note: basis === 'free-vram'
      ? 'Ratios are proportional to current free VRAM. Values are a snapshot, not a benchmark.'
      : 'Free VRAM was not reported for these GPUs; ratios use total VRAM instead.'
  };
}

// Older nvidia-smi builds reject the compute_cap field and exit non-zero for
// the whole query. Retry without it and report the capability as unknown.
// Each call is synchronous, and on some hosts takes several seconds, so a
// slow round of calls is remembered and reused instead of repeated.
const NVIDIA_SLOW_MS = 1000;
// The cached round holds GPU identity, driver and CUDA version. None of
// those change while the app is open, so the reuse window is long.
const NVIDIA_SLOW_CACHE_MS = 30 * 60 * 1000;
const nvidiaCache = { at: 0, slow: false, elapsedMs: null, capRejected: false, result: null };

function probeNvidia(smi, run) {
  if (nvidiaCache.slow && nvidiaCache.result && Date.now() - nvidiaCache.at < NVIDIA_SLOW_CACHE_MS) {
    return nvidiaCache.result;
  }
  let elapsed = 0;
  const timed = (args) => {
    const startedAt = Date.now();
    const r = run(smi, args, 5000);
    elapsed += Date.now() - startedAt;
    return r;
  };
  const ok = r => !!r && r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim();
  const FULL = ['--query-gpu=name,memory.total,driver_version,compute_cap', '--format=csv,noheader'];
  const PLAIN = ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'];
  let query = nvidiaCache.capRejected ? null : timed(FULL);
  let capMissing = false;
  if (!ok(query)) {
    const plain = timed(PLAIN);
    if (ok(plain)) {
      query = plain;
      capMissing = true;
      nvidiaCache.capRejected = true;
    }
  }
  // The header is only read for the CUDA version, so skip it when no device answered.
  const header = ok(query) ? timed([]) : { stdout: '', stderr: '' };
  const result = {
    query,
    ok: ok(query),
    header: String((header && header.stdout) || '') + String((header && header.stderr) || ''),
    capMissing
  };
  if (elapsed > NVIDIA_SLOW_MS) {
    Object.assign(nvidiaCache, { at: Date.now(), slow: true, elapsedMs: elapsed, result });
  }
  return result;
}

/** True once a round of nvidia-smi calls on this host exceeded NVIDIA_SLOW_MS. */
function nvidiaProbeInfo() {
  return { slow: nvidiaCache.slow, elapsedMs: nvidiaCache.elapsedMs };
}

/**
 * @param {object} [opts] injectable readers for tests
 * @param {boolean} [opts.deep] when true, run vulkaninfo/rocminfo/sycl-ls if present
 */
function probeHardware(opts = {}) {
  const read = opts.readFileSync || ((p, enc) => fs.readFileSync(p, enc || 'utf8'));
  const exists = opts.existsSync || fs.existsSync;
  const readdir = opts.readdirSync || fs.readdirSync;
  const run = opts.run
    ? (cmd, args, timeout) => {
      try {
        const r = opts.run(cmd, args, timeout);
        return r || {};
      } catch (e) {
        return { status: null, stdout: '', stderr: '', error: e.message };
      }
    }
    : defaultRun;
  const io = { readFileSync: read, existsSync: exists, readdirSync: readdir, readlinkSync: opts.readlinkSync, sysRoot: opts.sysRoot, run };

  const cpuTxt = opts.cpuinfo != null ? opts.cpuinfo : safeRead(read, '/proc/cpuinfo');
  const memTxt = opts.meminfo != null ? opts.meminfo : safeRead(read, '/proc/meminfo');
  const cpu = parseCpuInfo(cpuTxt || '');
  const memory = parseMemInfo(memTxt || '');

  if (cpu.physicalCores == null && !opts.noLscpu) {
    const lscpu = findExecutable('lscpu');
    if (lscpu) {
      const r = run(lscpu, ['-p=CPU,Core,Socket'], 3000);
      if (r.status === 0 && typeof r.stdout === 'string') {
        const cores = new Set();
        let threads = 0;
        for (const line of r.stdout.split('\n')) {
          if (!line || line.startsWith('#')) continue;
          const [cpuId, core, socket] = line.split(',');
          if (cpuId == null || cpuId === '') continue;
          threads++;
          if (core != null && socket != null) cores.add(`${socket}:${core}`);
        }
        if (threads) cpu.logicalThreads = cpu.logicalThreads || threads;
        if (cores.size) cpu.physicalCores = cores.size;
      }
    }
  }

  const interesting = ['sse4_1', 'sse4_2', 'avx', 'avx2', 'avx512f', 'fma', 'f16c', 'neon', 'asimd', 'sve'];
  const isa = {};
  for (const f of interesting) isa[f] = cpu.flags.includes(f);

  let sysGpus = [];
  try { sysGpus = readSysGpus(io); } catch (_) { sysGpus = []; }

  const notes = [];
  let nvidiaRuntime = null;
  let cudaVersion = null;
  let nvidiaDriver = null;
  const smi = findExecutable('nvidia-smi');
  if (smi && !opts.skipNvidia) {
    const nv = probeNvidia(smi, run);
    if (nv.ok) {
      const parsed = parseNvidiaSmi(nv.query.stdout);
      cudaVersion = parseCudaVersion(nv.header);
      nvidiaDriver = parsed[0] && parsed[0].driver;
      nvidiaRuntime = parsed;
      // Prefer nvidia-smi identity over a bare sysfs card when both exist.
      for (const g of parsed) {
        const existing = sysGpus.find(s => s.vendor === 'nvidia' && !s.name);
        if (existing && !existing._filled) {
          Object.assign(existing, g, { id: existing.id, _filled: true });
        } else if (!sysGpus.some(s => s.vendor === 'nvidia' && s.name === g.name && s.vramMB === g.vramMB)) {
          sysGpus.push(g);
        }
      }
      if (nv.capMissing) {
        notes.push('This nvidia-smi does not report compute capability, so Kepler-class detection is unavailable. The CUDA builds here need compute capability 5.0 or newer; check the card against that before installing one.');
      }
    } else {
      notes.push('nvidia-smi is installed but did not return a device query. A GPU may be present without a working driver.');
    }
  } else if (!smi) {
    notes.push('nvidia-smi is not installed — NVIDIA telemetry and CUDA version were not queried.');
  }

  const legacy = (nvidiaRuntime || []).filter(g => g.computeMajor != null && g.computeMajor < 5);
  const modern = (nvidiaRuntime || []).filter(g => g.computeMajor != null && g.computeMajor >= 5);

  let vulkan = 'unknown';
  let rocm = 'unknown';
  let sycl = 'unknown';
  let cuda = 'unknown';

  if (nvidiaRuntime && nvidiaRuntime.length) cuda = 'runtime-present';
  else if (sysGpus.some(g => g.vendor === 'nvidia')) cuda = 'driver-present';
  else if (!smi) cuda = 'unknown';
  else cuda = 'missing';

  if (opts.deep) {
    const vulkanBin = findExecutable('vulkaninfo');
    if (!vulkanBin) {
      vulkan = 'unknown';
      notes.push('vulkaninfo is not installed — Vulkan support was not probed.');
    } else {
      const r = run(vulkanBin, ['--summary'], 8000);
      const blob = (r.stdout || '') + (r.stderr || '');
      if (r.status === 0 && /deviceName|GPU|deviceName\s*=/i.test(blob) && /deviceType/i.test(blob)) vulkan = 'available';
      else if (/cannot|ERROR|failed to/i.test(blob)) vulkan = 'missing';
      else vulkan = 'unknown';
    }
    const rocmBin = findExecutable('rocminfo');
    if (!rocmBin) {
      rocm = sysGpus.some(g => g.vendor === 'amd') ? 'unknown' : 'unknown';
      notes.push('rocminfo is not installed — ROCm/HIP was not probed.');
    } else {
      const r = run(rocmBin, [], 8000);
      const blob = (r.stdout || '') + (r.stderr || '');
      if (r.status === 0 && /Name:\s+.+/i.test(blob) && /Marketing Name|Device Type:\s+GPU/i.test(blob)) rocm = 'runtime-present';
      else rocm = 'missing';
    }
    const syclBin = findExecutable('sycl-ls') || findExecutable('sycl-ls.exe');
    if (!syclBin) {
      sycl = 'unknown';
      notes.push('sycl-ls is not installed — SYCL/Level Zero devices were not probed.');
    } else {
      const r = run(syclBin, [], 8000);
      const blob = (r.stdout || '') + (r.stderr || '');
      if (r.status === 0 && /\[(opencl|level_zero|cuda|hip):/i.test(blob)) sycl = 'runtime-present';
      else sycl = 'missing';
    }
  }

  const vendors = new Set(sysGpus.map(g => g.vendor).filter(v => v && v !== 'other'));
  const ccs = (nvidiaRuntime || []).map(g => g.computeCapability).filter(Boolean);

  return {
    platform: 'linux',
    arch: opts.arch || process.arch,
    cpu: {
      model: cpu.model,
      architecture: opts.arch || process.arch,
      physicalCores: cpu.physicalCores,
      logicalThreads: cpu.logicalThreads,
      flags: cpu.flags,
      isa
    },
    memory,
    gpus: sysGpus.map(g => {
      const copy = { ...g };
      delete copy._filled;
      return copy;
    }),
    vulkan,
    cuda,
    rocm,
    sycl,
    cudaVersion,
    nvidiaDriver,
    nvidia: nvidiaRuntime && nvidiaRuntime.length ? {
      name: nvidiaRuntime[0].name,
      vramMB: nvidiaRuntime[0].vramMB,
      driver: nvidiaDriver,
      cudaVersion,
      gpus: nvidiaRuntime
    } : null,
    legacyNvidia: legacy.length > 0 && modern.length === 0,
    legacyNvidiaDevices: legacy.map(g => ({ name: g.name, computeCapability: g.computeCapability })),
    mixedVendors: vendors.size > 1,
    mixedComputeCapabilities: new Set(ccs).size > 1,
    notes
  };
}

module.exports = {
  probeHardware,
  parseCpuInfo,
  parseMemInfo,
  parseNvidiaSmi,
  parseNvidiaTelemetry,
  parseCudaVersion,
  readSysGpus,
  readHwmonTemp,
  autoBalanceGpuSplit,
  nvidiaProbeInfo
};
