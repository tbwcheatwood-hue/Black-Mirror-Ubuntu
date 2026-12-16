'use strict';
/**
 * Hugging Face Hub helpers for GGUF models.
 *
 * Pure Node module: uses fetchImpl injection so search, repository listing,
 * multimodal pairing and fit estimates are fully unit-testable without a
 * network. No Electron imports.
 */
const path = require('path');
const { estimateMemory, bitsPerWeight } = require('./estimate');

const HF_API_BASE = 'https://huggingface.co';

const QUANT_RE = /(IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[1-8]_K(?:_[A-Z0-9]{1,3})?|Q[1-8]_[01]|TQ[12]_[01]|MXFP4|BF16|F16|F32)/i;
const QUANT_RE_GLOBAL = /(IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[1-8]_K(?:_[A-Z0-9]{1,3})?|Q[1-8]_[01]|TQ[12]_[01]|MXFP4|BF16|F16|F32)/gi;

const QUANT_ORDER = [
  'F32', 'F16', 'BF16', 'Q8_0', 'Q6_K', 'Q5_K_M', 'Q5_K_S', 'Q4_K_M', 'Q4_K_S',
  'Q4_K_XL', 'Q4_0', 'IQ4_XS', 'Q3_K_L', 'Q3_K_M', 'Q3_K_S', 'IQ3_M', 'IQ3_XS',
  'Q2_K', 'IQ2_S', 'IQ2_XS', 'IQ1_S', 'MXFP4', 'TQ1_0', 'TQ2_0'
];

const GENERIC_IDENTITY_TOKENS = new Set([
  'mmproj', 'model', 'projector', 'clip', 'vision', 'vl', 'vlm', 'multimodal',
  'encoder', 'f16', 'f32', 'bf16', 'fp16', 'int8', 'instruct', 'chat', 'base',
  'it', 'gguf', 'merged', 'safetensors', 'preview', 'text'
]);

function normalizeQuantFilter(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim();
  if (!s || /^any$/i.test(s)) return '';
  return s.toUpperCase().replace(/[\s-]+/g, '_');
}

function parseQuantFromName(name) {
  const m = String(name || '').match(QUANT_RE);
  return m ? m[1].toUpperCase() : null;
}

/** Parse parameter count from labels such as 7B, 8x7B, Qwen3-30B-A3B. */
function parseParamSizeFromName(name) {
  const s = String(name || '');
  const moe = s.match(/(?:^|[-_.\s])(\d+)x(\d+(?:\.\d+)?)B(?=$|[-_.\s])/i);
  if (moe) {
    const total = Number(moe[1]) * Number(moe[2]);
    return {
      parameterSize: `${moe[1]}x${moe[2]}B`,
      parameterBillions: Number.isFinite(total) ? total : null
    };
  }
  // Exclude active-expert labels such as A3B in Qwen3-30B-A3B.
  const re = /(?:^|[-_.\s])(\d+(?:\.\d+)?)B(?=$|[-_.\s])/gi;
  let m;
  while ((m = re.exec(s))) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) {
      return { parameterSize: `${m[1]}B`, parameterBillions: n };
    }
  }
  return { parameterSize: null, parameterBillions: null };
}

function parseGgufFileName(nameOrPath) {
  const unified = String(nameOrPath || '').replace(/\\/g, '/');
  const fileName = path.posix.basename(unified);
  const isGguf = /\.gguf$/i.test(fileName);
  const base = fileName.replace(/\.gguf$/i, '');
  const param = parseParamSizeFromName(base);
  return {
    fileName,
    isGguf,
    quant: parseQuantFromName(base),
    parameterSize: param.parameterSize,
    parameterBillions: param.parameterBillions,
    isMmproj: /mmproj/i.test(base)
  };
}

function matchesQuant(parsed, filter) {
  const want = normalizeQuantFilter(filter);
  if (!want) return true;
  if (!parsed || !parsed.quant) return false;
  const got = parsed.quant.toUpperCase();
  return got === want || got.startsWith(want + '_');
}

function matchesParameterSize(parsed, filter) {
  if (filter === undefined || filter === null || String(filter).trim() === '' || /^any$/i.test(String(filter))) return true;
  if (!parsed || !Number.isFinite(parsed.parameterBillions)) return false;
  const want = parseParamSizeFromName(String(filter).trim());
  if (!Number.isFinite(want.parameterBillions)) {
    const n = Number(String(filter).replace(/b$/i, ''));
    if (!Number.isFinite(n)) return false;
    want.parameterBillions = n;
  }
  const tol = Math.max(0.55, want.parameterBillions * 0.08);
  return Math.abs(parsed.parameterBillions - want.parameterBillions) <= tol;
}

function encodeRepoId(repoId) {
  const clean = String(repoId || '').trim().replace(/^\/+|\/+$/g, '');
  if (!clean) throw new Error('A Hugging Face repository id is required');
  const segments = clean.split('/');
  if (segments.some(s => !s || s === '.' || s === '..')) throw new Error(`Invalid Hugging Face repository id: ${repoId}`);
  return segments.map(encodeURIComponent).join('/');
}

function encodePathSegments(p) {
  return String(p || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function authHeaders(opts = {}) {
  const headers = { Accept: 'application/json' };
  const token = opts.token || process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function timeoutSignal(ms) {
  try { return AbortSignal.timeout(ms || 20000); } catch (_) { return undefined; }
}

function normalizeSiblingPath(s) {
  if (typeof s === 'string') return s;
  if (!s) return null;
  return s.rfilename || s.path || s.name || null;
}

function decorateFile(file, opts = {}) {
  const parsed = file.parsed || parseGgufFileName(file.path || file.fileName || '');
  return {
    ...file,
    fileName: file.fileName || parsed.fileName,
    parsed,
    quant: file.quant || parsed.quant,
    parameterSize: file.parameterSize || parsed.parameterSize,
    parameterBillions: file.parameterBillions ?? parsed.parameterBillions,
    isMmproj: file.isMmproj ?? parsed.isMmproj
  };
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

/** Compare a model and projector name; returns 0 for no relationship. */
function scoreMmprojPair(modelName, mmprojName, opts = {}) {
  const modelParsed = parseGgufFileName(modelName);
  const mmParsed = parseGgufFileName(mmprojName);
  const sameDir = opts.sameDir !== false;
  const modelTokens = identityTokens(modelParsed.fileName);
  const mmTokens = identityTokens(mmParsed.fileName);
  const overlap = mmTokens.filter(t => modelTokens.includes(t));
  if (!sameDir) return overlap.length ? overlap.length * 3 : 0;

  let score = 2; // same directory is useful evidence, not proof
  score += overlap.length * 3;
  if (overlap.length && modelTokens[0] && modelTokens[0] === mmTokens[0]) score += 1;
  if (mmTokens.length === 0) {
    // Generic "mmproj-model-f16.gguf": these are shared by every model in the
    // repository. Prefer the sole projector, but still auto-pair one when a
    // repo ships several generic projector precisions (F16/BF16/F32).
    score += (opts.mmprojCount === undefined || opts.mmprojCount === null || opts.mmprojCount <= 1) ? 2 : 1;
  } else if (overlap.length === 0) {
    // A named projector with no shared identity is a weak candidate at best.
    score = 1;
  }
  return score;
}

function mmprojPreference(name) {
  const q = parseQuantFromName(name);
  const order = { F16: 0, BF16: 1, F32: 2, Q8_0: 3, Q6_K: 4, Q5_K_M: 5, Q4_K_M: 6 };
  return order[q] === undefined ? 9 : order[q];
}

function identityTokens(name) {
  const base = path.posix.basename(String(name || '').replace(/\\/g, '/')).replace(/\.gguf$/i, '');
  const stripped = base
    .replace(QUANT_RE_GLOBAL, ' ')
    .replace(/\b\d+x\d+(?:\.\d+)?b\b/gi, ' ')
    .replace(/(?:^|[-_.\s])\d+(?:\.\d+)?b(?=$|[-_.\s])/gi, ' ');
  return unique(
    stripped.toLowerCase()
      .split(/[^a-z0-9.]+/)
      .map(t => t.replace(/^\.+|\.+$/g, ''))
      .filter(t => t.length >= 2 && !/^\d+(?:\.\d+)?$/.test(t) && !GENERIC_IDENTITY_TOKENS.has(t))
  );
}

/**
 * Pair projector files with parent model files inside a repository listing or
 * local catalog. Mutates copies (never the input objects) and returns them.
 */
function pairMmprojFiles(files) {
  const list = (files || []).map(f => decorateFile({ ...f }));
  const byDir = new Map();
  for (const f of list) {
    const dir = path.posix.dirname(String(f.path || f.fileName || '').replace(/\\/g, '/'));
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f);
  }
  for (const group of byDir.values()) {
    const projectors = group.filter(f => f.isMmproj);
    const models = group.filter(f => !f.isMmproj);
    for (const model of models) {
      const scored = projectors
        .map(p => ({ file: p, score: scoreMmprojPair(model.fileName, p.fileName, { sameDir: true, mmprojCount: projectors.length }) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score || mmprojPreference(a.file.fileName) - mmprojPreference(b.file.fileName) || a.file.fileName.localeCompare(b.file.fileName));
      const best = scored[0];
      if (best && best.score >= 3) {
        model.pairedMmprojPath = best.file.path || best.file.fileName;
        model.pairedMmprojFileName = best.file.fileName;
        if (best.file.sizeBytes != null) model.pairedMmprojSizeBytes = best.file.sizeBytes;
        model.pairedMmprojScore = best.score;
        model.pairedMmprojCandidates = scored.map(x => ({ path: x.file.path || x.file.fileName, score: x.score }));
        if (!best.file.pairedModels) best.file.pairedModels = [];
        best.file.pairedModels.push(model.path || model.fileName);
      }
    }
  }
  return list;
}

function fitFromEstimate(estimatedBytes, opts = {}) {
  const availableBytes = Number(opts.availableBytes);
  const source = opts.source || opts.memoryKind || 'available memory';
  if (!Number.isFinite(availableBytes) || availableBytes <= 0 || !Number.isFinite(estimatedBytes)) {
    return {
      level: 'unknown', label: 'Fit unknown', availableBytes: null,
      estimatedBytes: Number.isFinite(estimatedBytes) ? estimatedBytes : null,
      ratio: null, percent: null, source
    };
  }
  const ratio = estimatedBytes / availableBytes;
  let level = 'ok';
  let label = 'Fits';
  if (ratio > 1) { level = 'danger'; label = 'Too large'; }
  else if (ratio > 0.9) { level = 'warning'; label = 'Very tight'; }
  else if (ratio > 0.75) { level = 'caution'; label = 'Tight fit'; }
  return {
    level, label, availableBytes, estimatedBytes: Math.round(estimatedBytes),
    ratio: Number(ratio.toFixed(4)), percent: Math.round(ratio * 100), source
  };
}

function heuristicShape(parameterBillions) {
  const p = parameterBillions || 0;
  if (p <= 2) return { nLayers: 24, nEmbd: 2048, nHead: 16, nHeadKv: 8 };
  if (p <= 4) return { nLayers: 32, nEmbd: 2560, nHead: 20, nHeadKv: 4 };
  if (p <= 9) return { nLayers: 32, nEmbd: 4096, nHead: 32, nHeadKv: 8 };
  if (p <= 16) return { nLayers: 40, nEmbd: 5120, nHead: 40, nHeadKv: 8 };
  if (p <= 35) return { nLayers: 48, nEmbd: 6144, nHead: 48, nHeadKv: 8 };
  if (p <= 80) return { nLayers: 80, nEmbd: 8192, nHead: 64, nHeadKv: 8 };
  return { nLayers: 96, nEmbd: 12288, nHead: 96, nHeadKv: 8 };
}

/**
 * Pre-download estimate for a Hub file. GGUF internals are not known until the
 * header is downloaded, so layer width/count come from the parameter label or
 * the file size + quantization. The result is explicitly an estimate.
 */
function estimateHFFile(file, opts = {}) {
  const decorated = decorateFile(file);
  const parsed = decorated.parsed;
  const sizeBytes = Number(decorated.sizeBytes || 0);
  const contextLength = Number(opts.contextLength || 8192);
  const kvCacheType = opts.kvCacheType || 'f16';
  let parameterBillions = parsed.parameterBillions;
  if (!parameterBillions && sizeBytes > 0) {
    const bpw = bitsPerWeight(parsed.quant);
    if (bpw) parameterBillions = Math.round((sizeBytes * 8) / (bpw * 1e9) * 10) / 10;
  }
  const shape = heuristicShape(parameterBillions);
  const summary = {
    name: decorated.fileName || parsed.fileName,
    quant: parsed.quant,
    sizeBytes,
    nLayers: shape.nLayers,
    nEmbd: shape.nEmbd,
    nHead: shape.nHead,
    nHeadKv: shape.nHeadKv,
    keyLength: 128,
    valueLength: 128,
    isMoE: false,
    expertCount: 0,
    ctxTrain: contextLength,
    parameterSize: parsed.parameterSize
  };
  const estimate = estimateMemory(summary, {
    contextLength,
    kvCacheType,
    mmprojBytes: Number(opts.mmprojBytes || 0)
  });
  return {
    fileName: decorated.fileName,
    quant: parsed.quant,
    parameterSize: parsed.parameterSize,
    parameterBillions: parameterBillions || null,
    estimatedParamsB: parameterBillions || null,
    sizeBytes,
    contextLength,
    kvCacheType,
    shape,
    estimate,
    fit: fitFromEstimate(estimate.totalBytes, opts),
    estimateBasis: 'file size + quant label + heuristic layer shape (pre-download estimate, not a measurement)'
  };
}

/** Search Hugging Face models filtered to GGUF repositories. */
async function searchModels(opts = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const baseUrl = String(deps.baseUrl || opts.baseUrl || HF_API_BASE).replace(/\/+$/, '');
  const query = String(opts.query || '').trim();
  const limit = Math.max(1, Math.min(Number(opts.limit) || 20, 50));
  const requestLimit = Math.min(100, Math.max(limit * 2, 20));
  const params = new URLSearchParams();
  if (query) params.set('search', query);
  if (opts.gguf !== false) params.set('filter', 'gguf');
  params.set('sort', opts.sort || 'downloads');
  params.set('direction', '-1');
  params.set('limit', String(requestLimit));
  params.set('full', 'true');
  const url = `${baseUrl}/api/models?${params.toString()}`;
  let res;
  try {
    res = await fetchImpl(url, { headers: authHeaders(opts), signal: timeoutSignal(opts.timeoutMs || 20000) });
  } catch (e) {
    throw new Error(`Hugging Face search failed: ${e.message}`);
  }
  if (!res || res.ok === false) {
    const status = res && res.status ? `HTTP ${res.status}` : 'request failed';
    throw new Error(`Hugging Face search failed (${status})`);
  }
  let data;
  try { data = await res.json(); } catch (e) { throw new Error(`Hugging Face returned invalid JSON: ${e.message}`); }
  const rawModels = Array.isArray(data) ? data : (data && data.models) || [];
  const results = [];
  for (const m of rawModels) {
    const repoId = m.id || m.modelId || m.name;
    if (!repoId) continue;
    const siblings = Array.isArray(m.siblings) ? m.siblings.map(normalizeSiblingPath) : [];
    const ggufPaths = siblings.filter(p => p && /\.gguf$/i.test(p));
    const files = pairMmprojFiles(ggufPaths.map(p => ({ path: p, repoId })));
    const modelFiles = files.filter(f => !f.isMmproj);
    const quants = unique(modelFiles.map(f => f.quant));
    const paramSizes = unique(modelFiles.map(f => f.parameterSize));
    const repoParsed = parseGgufFileName(`${repoId} ${Array.isArray(m.tags) ? m.tags.join(' ') : String(m.tags || '')}`);
    if (opts.quant && !modelFiles.some(f => matchesQuant(f.parsed, opts.quant)) &&
        !(modelFiles.length === 0 && matchesQuant(repoParsed, opts.quant))) continue;
    const paramFilter = opts.parameterSize || opts.paramSize;
    if (paramFilter && !modelFiles.some(f => matchesParameterSize(f.parsed, paramFilter)) &&
        !(modelFiles.length === 0 && matchesParameterSize(parseGgufFileName(repoId), paramFilter))) continue;
    results.push({
      repoId,
      author: m.author || (String(repoId).includes('/') ? String(repoId).split('/')[0] : null),
      downloads: m.downloads ?? null,
      likes: m.likes ?? null,
      lastModified: m.lastModified || m.last_modified || null,
      pipelineTag: m.pipeline_tag || null,
      tags: Array.isArray(m.tags) ? m.tags : [],
      gated: m.gated ?? false,
      private: !!m.private,
      quants,
      parameterSizes: paramSizes,
      ggufCount: modelFiles.length,
      mmprojCount: files.filter(f => f.isMmproj).length,
      files,
      url: `${baseUrl}/${repoId}`
    });
    if (results.length >= limit) break;
  }
  return results;
}

function lfsSha256(entry) {
  const raw = entry && entry.lfs && (entry.lfs.oid || entry.lfs.sha256);
  if (!raw) return null;
  const hex = String(raw).replace(/^sha256:/i, '').trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(hex) ? hex : null;
}

/** List GGUF files in a Hub repository using the tree API (includes LFS hashes). */
async function listRepoFiles(repoId, deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const baseUrl = String(deps.baseUrl || HF_API_BASE).replace(/\/+$/, '');
  const repo = encodeRepoId(repoId);
  const revision = deps.revision || 'main';
  const url = `${baseUrl}/api/models/${repo}/tree/${encodeURIComponent(revision)}`;
  let res;
  try {
    res = await fetchImpl(url, { headers: authHeaders(deps), signal: timeoutSignal(deps.timeoutMs || 20000) });
  } catch (e) {
    throw new Error(`Hugging Face repository listing failed: ${e.message}`);
  }
  if (!res || res.ok === false) {
    const status = res && res.status ? `HTTP ${res.status}` : 'request failed';
    throw new Error(`Hugging Face repository listing failed (${status})`);
  }
  let data;
  try { data = await res.json(); } catch (e) { throw new Error(`Hugging Face returned invalid JSON: ${e.message}`); }
  const entries = Array.isArray(data) ? data : (data && data.files) || [];
  const files = [];
  for (const entry of entries) {
    if (!entry || entry.type === 'directory') continue;
    const filePath = entry.path || entry.rfilename;
    if (!filePath || !/\.gguf$/i.test(filePath)) continue;
    const parsed = parseGgufFileName(filePath);
    const sizeBytes = entry.lfs && entry.lfs.size != null ? Number(entry.lfs.size) : (entry.size != null ? Number(entry.size) : null);
    files.push({
      repoId: String(repoId),
      path: filePath,
      fileName: parsed.fileName,
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
      sha256: lfsSha256(entry),
      lfs: entry.lfs || null,
      downloadUrl: `${baseUrl}/${String(repoId).split('/').map(encodeURIComponent).join('/')}/resolve/${encodeURIComponent(revision)}/${encodePathSegments(filePath)}`,
      parsed,
      quant: parsed.quant,
      parameterSize: parsed.parameterSize,
      parameterBillions: parsed.parameterBillions,
      isMmproj: parsed.isMmproj
    });
  }
  const paired = pairMmprojFiles(files);
  paired.sort((a, b) => {
    if (!!a.isMmproj !== !!b.isMmproj) return a.isMmproj ? 1 : -1;
    const qa = QUANT_ORDER.indexOf(a.quant), qb = QUANT_ORDER.indexOf(b.quant);
    if (qa >= 0 && qb >= 0 && qa !== qb) return qb - qa;
    return (a.fileName || '').localeCompare(b.fileName || '');
  });
  return paired;
}

module.exports = {
  HF_API_BASE, QUANT_ORDER, QUANT_RE,
  normalizeQuantFilter, parseQuantFromName, parseParamSizeFromName, parseGgufFileName,
  matchesQuant, matchesParameterSize, identityTokens, mmprojPreference, scoreMmprojPair, pairMmprojFiles,
  estimateHFFile, fitFromEstimate, searchModels, listRepoFiles, lfsSha256
};
