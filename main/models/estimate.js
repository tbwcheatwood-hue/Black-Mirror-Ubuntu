'use strict';
/**
 * Model memory estimation and pre-load assessment.
 *
 * Estimates are labeled as estimates everywhere in the UI. They follow the
 * standard llama.cpp-community approximation:
 *   weights  ≈ file size (the GGUF already contains quantized weights)
 *   KV cache ≈ n_ctx × n_layers × (K + V dims) × bytes_per_element
 *   overhead ≈ compute buffers + graph reserve (arch-aware constant)
 *
 * Never used to block the user — only to warn.
 */
const BPW = {
  F32: 32, F16: 16, BF16: 16,
  Q8_0: 8.5, Q8_1: 9.5,
  Q6_K: 6.59, Q5_K_M: 5.69, Q5_K_S: 5.54, Q5_0: 5.54, Q5_1: 6.0,
  Q4_K_M: 4.85, Q4_K_S: 4.58, Q4_0: 4.55, Q4_1: 5.0, IQ4_XS: 4.25, IQ4_NL: 4.5,
  Q3_K_L: 3.5, Q3_K_M: 3.91, Q3_K_S: 3.5, IQ3_XS: 3.3, IQ3_S: 3.44, IQ3_M: 3.66, IQ3_XXS: 3.06,
  Q2_K: 2.62, Q2_K_S: 2.56, IQ2_XS: 2.31, IQ2_S: 2.5, IQ2_M: 2.7, IQ2_XXS: 2.06,
  IQ1_S: 1.56, IQ1_M: 1.75,
  TQ1_0: 1.69, TQ2_0: 2.06, MXFP4: 4.25
};

// llama.cpp KV-cache formats: f8_e4m3 (OCP FP8) stores exactly 8 bits per
// element (no per-block scale); q8_0 stores 32 values in 34 bytes (8.5 bits)
// and q4_0 stores 32 values in 18 bytes (4.5 bits). Using the real sizes
// matters: q8_0 is ~53% of f16, not exactly 50%, while FP8 is 50%.
const KV_BITS = { f16: 16, bf16: 16, f8_e4m3: 8, q8_0: 8.5, q4_0: 4.5 };
const KV_BYTES = Object.fromEntries(Object.entries(KV_BITS).map(([k, bits]) => [k, bits / 8]));

function rpcVramBytesFromOpts(opts) {
  const raw = opts && (opts.rpcVramBytes !== undefined ? opts.rpcVramBytes : opts.clusterVramBytes);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function bitsPerWeight(quant) {
  if (!quant) return null;
  // Normalize "mostly q4_K_M", "Q4_K_M", "q4-k-m" → "Q4_K_M"
  const q = String(quant).replace(/[\s-]+/g, '_').replace(/^MOSTLY_/i, '').toUpperCase();
  if (BPW[q] !== undefined) return BPW[q];
  const m = q.match(/^Q(\d)_/);
  if (m) return Number(m[1]) + 0.5;
  return null;
}

/** Bytes per token per layer for the KV cache (K and V combined across all KV heads). */
function kvBytesPerTokenPerLayer(model, kvCacheType) {
  const nEmbd = Number(model.nEmbd) || 0;
  const nHead = Number(model.nHead) || 0;
  const nHeadKv = Number(model.nHeadKv) || nHead || 0;
  // GGUF attention.key_length / value_length are per-head dimensions. The KV
  // cache stores one K and one V vector for every KV head, so multiply by the
  // KV head count. The fallback derives the same per-head dimension from nEmbd.
  const perHeadK = Number.isFinite(Number(model.keyLength)) && Number(model.keyLength) > 0
    ? Number(model.keyLength)
    : (nHead > 0 ? Math.round(nEmbd / nHead) : nEmbd);
  const perHeadV = Number.isFinite(Number(model.valueLength)) && Number(model.valueLength) > 0
    ? Number(model.valueLength)
    : perHeadK;
  const heads = nHeadKv > 0 ? nHeadKv : 1;
  const bytes = KV_BYTES[kvCacheType] ?? KV_BYTES.f16;
  return heads * (perHeadK + perHeadV) * bytes;
}

/**
 * @param {object} model summary from gguf.summarize()
 * @param {object} opts { contextLength, kvCacheType, parallelSlots, kvUnified }
 * @returns {{weightsBytes, kvBytes, kvAllocationBytes, overheadBytes, totalBytes, totalBytesMax, paramCountEstimate}}
 */
function estimateMemory(model, opts = {}) {
  const rawCtx = Number(opts.contextLength ?? model.ctxTrain ?? 4096);
  const ctx = Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : 4096;
  const rawWeights = Number(model.sizeBytes);
  const weights = Number.isFinite(rawWeights) && rawWeights > 0 ? rawWeights : 0;
  const rawLayers = Number(model.nLayers);
  const layers = Number.isFinite(rawLayers) && rawLayers > 0 ? rawLayers : 0;
  const kvCacheType = KV_BYTES[opts.kvCacheType] ? opts.kvCacheType : 'f16';
  const kvPerTokenPerLayer = kvBytesPerTokenPerLayer(model, kvCacheType);
  const kvTotalPerToken = layers * kvPerTokenPerLayer;
  const kv = kvTotalPerToken * ctx;
  // Parallel slots allocate a separate KV cache per slot unless --kv-unified
  // shares one pool. kvBytes remains the single-context baseline; the
  // allocation fields and totals include the slot multiplier.
  const slots = Math.max(1, Math.trunc(Number(opts.parallelSlots) || 1));
  const kvUnified = !!opts.kvUnified;
  const kvScale = kvUnified ? 1 : slots;
  const kvAllocationBytes = kv * kvScale;
  // Baseline f16 cache lets the UI show the real saving from q8_0/q4_0.
  const kvF16PerToken = layers * kvBytesPerTokenPerLayer(model, 'f16');
  const kvBytesF16 = kvF16PerToken * ctx;
  const kvSavingsBytes = Math.max(0, kvBytesF16 - kv);
  const kvSavingsPct = kvBytesF16 > 0 ? Number(((kvSavingsBytes / kvBytesF16) * 100).toFixed(1)) : 0;
  // Compute buffers: llama.cpp graph reserves scale with context and arch;
  // a pragmatic constant of 0.5–2 GB covers most modern models.
  const isMoE = !!model.isMoE;
  const overhead = Math.max(512 * 1024 * 1024, Math.min(2 * 1024 * 1024 * 1024, ctx * layers * 320));
  const paramCountEstimate = weights && bitsPerWeight(model.quant)
    ? Math.round(weights / (bitsPerWeight(model.quant) / 8))
    : null;
  const rawMmproj = Number(opts.mmprojBytes);
  const mmproj = Number.isFinite(rawMmproj) && rawMmproj > 0 ? rawMmproj : 0;
  const rpcVramBytes = rpcVramBytesFromOpts(opts);
  return {
    weightsBytes: weights + mmproj,
    kvBytes: kv,
    kvAllocationBytes,
    kvBytesTotal: kvAllocationBytes,
    kvAllocationMode: kvUnified ? 'unified' : 'per-slot',
    parallelSlots: slots,
    kvUnified,
    kvScale,
    kvBytesF16,
    kvBytesF16Allocation: kvBytesF16 * kvScale,
    kvSavingsBytes,
    kvSavingsPct,
    kvCacheType,
    kvBitsPerElement: KV_BITS[kvCacheType],
    computeBufBytes: overhead,
    overheadBytes: overhead, // legacy field name
    mmprojBytes: mmproj,
    totalBytes: weights + mmproj + kvAllocationBytes + overhead,
    totalBytesMax: weights + mmproj + kvAllocationBytes * (isMoE ? 1.05 : 1.0) + overhead * 1.1,
    rpcVramBytes,
    clusterVramBytes: rpcVramBytes,
    uncertainty: 'weights from file size (±2%), KV from architecture math (±5%), compute buffer from a 0.5–2 GB documented allowance (±30%) — ESTIMATES, not measurements',
    paramCountEstimate,
    kvPerTokenBytes: kvPerTokenPerLayer,
    kvTotalPerTokenBytes: kvTotalPerToken,
    isMoE,
    moeActiveVsTotal: isMoE ? `speed follows ${model.expertUsed} active experts/token; memory follows all ${model.expertCount} resident` : null
  };
}

/**
 * Largest context that fits within availableBytes under the same estimate
 * model used before launch. Returns 0 when even a 1-token context cannot fit,
 * or null when no budget was supplied. This is a ceiling estimate, not a
 * measurement and never blocks the user.
 */
function maxContextForMemory(model, availableBytes, opts = {}) {
  const localBudget = Number(availableBytes);
  const rpcVramBytes = rpcVramBytesFromOpts(opts);
  if (!Number.isFinite(localBudget) || localBudget < 0) return null;
  const budget = localBudget + rpcVramBytes;
  if (budget <= 0) return null;
  const ctxTrain = Math.max(1, Number(opts.ctxTrain || model.ctxTrain || 131072));
  const kvCacheType = KV_BYTES[opts.kvCacheType] ? opts.kvCacheType : 'f16';
  const slots = Math.max(1, Math.trunc(Number(opts.parallelSlots) || 1));
  const kvUnified = !!opts.kvUnified;
  const mmprojBytes = opts.mmprojBytes || 0;
  const fits = ctx => {
    const est = estimateMemory({ ...model, ctxTrain }, { contextLength: ctx, kvCacheType, mmprojBytes, parallelSlots: slots, kvUnified, rpcVramBytes });
    return est.totalBytes <= budget;
  };
  if (fits(ctxTrain)) return ctxTrain;
  if (!fits(1)) return 0;
  let lo = 1;
  let hi = ctxTrain;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Pre-load assessment. Returns a structured warning, never a block.
 * @param {object} model  gguf summary
 * @param {object} memory estimateMemory() result
 * @param {object} avail  { freeBytes, totalBytes } currently available RAM
 * @param {number} contextLength chosen context
 * @param {number} parallelSlots n_parallel value (scales KV cache)
 */
function assess(model, memory, avail, contextLength, parallelSlots = 1, opts = {}) {
  const notes = [];
  let level = 'ok';
  // Parallel slots scale the KV cache allocation, not the model weights or
  // graph overhead. --kv-unified shares one KV pool across slots instead of
  // multiplying it by the slot count. Use the same estimate model as
  // maxContextForMemory().
  const slots = Math.max(1, Math.trunc(Number(parallelSlots) || 1));
  const kvUnified = !!(opts && opts.kvUnified);
  const kvScale = kvUnified ? 1 : slots;
  const kvAllocationBytes = memory.kvBytes * kvScale;
  const need = memory.weightsBytes + kvAllocationBytes + memory.computeBufBytes;
  const localFree = avail.freeBytes ?? avail.totalBytes ?? 0;
  const localTotal = avail.totalBytes ?? 0;
  // RPC worker VRAM extends the pool available to the model. Local RAM/VRAM
  // remains the host budget; remote capacity is added on top for fit checks.
  const rpcVramBytes = rpcVramBytesFromOpts(opts) || Number(memory.rpcVramBytes) || 0;
  const free = localFree + rpcVramBytes;
  const combinedTotal = localTotal + rpcVramBytes;
  const ratio = combinedTotal ? need / combinedTotal : null;
  const kvCacheType = (opts && opts.kvCacheType) || memory.kvCacheType || 'f16';
  const requestedCtx = Number(contextLength) || 0;
  const maxContextTokens = maxContextForMemory(model, localFree, {
    kvCacheType,
    parallelSlots,
    mmprojBytes: memory.mmprojBytes || 0,
    rpcVramBytes,
    kvUnified
  });
  const ctxTrain = model.ctxTrain || null;

  if (rpcVramBytes > 0) {
    notes.push(`Cluster pool: ${fmtGB(rpcVramBytes)} of enabled RPC worker VRAM is included in the available budget (combined ${fmtGB(free)} free, ${fmtGB(combinedTotal)} total).`);
  }

  if (free && need > free * 0.95) {
    level = 'danger';
    notes.push(`Estimated ${fmtGB(need)} needed but only ${fmtGB(free)} is free. Loading will very likely fail or push the system into heavy paging.`);
  } else if (ratio !== null && ratio > 0.85) {
    level = 'warning';
    notes.push(`Estimated ${fmtGB(need)} is above 85% of the combined memory pool (${fmtGB(combinedTotal)}${rpcVramBytes > 0 ? ' including RPC worker VRAM' : ''}). The system may become unresponsive under load.`);
  } else if (ratio !== null && ratio > 0.7) {
    level = 'caution';
    notes.push(`Estimated ${fmtGB(need)} is a large share of the combined memory pool (${fmtGB(combinedTotal)}${rpcVramBytes > 0 ? ' including RPC worker VRAM' : ''}). Close other heavy applications before loading.`);
  }

  if (maxContextTokens != null && requestedCtx > maxContextTokens) {
    if (level === 'ok') level = 'warning';
    notes.push(`Requested context ${requestedCtx.toLocaleString()} tokens exceeds the estimated ceiling of ${maxContextTokens.toLocaleString()} tokens for ${fmtGB(free)} free memory (${kvCacheType} KV cache). Reduce context, quantize the KV cache, or free memory.`);
  }

  if (avail.totalBytes && avail.totalBytes < 8 * 1024 ** 3) {
    notes.push('System has less than 8 GB of RAM; models above ~4 GB will not fit comfortably.');
  }
  // Windows commit headroom: a load that fits physical RAM can still fail or
  // force pagefile growth when the commit charge is near its limit.
  if (avail.commitFreeBytes != null) {
    const commitHeadroom = avail.commitFreeBytes + rpcVramBytes;
    if (need > commitHeadroom) {
      if (level === 'ok') level = 'warning';
      notes.push(`Estimated ${fmtGB(need)} exceeds the remaining Windows commit charge headroom (${fmtGB(avail.commitFreeBytes)} of commit limit free). The load may fail or grow the pagefile.`);
    } else if (need > commitHeadroom * 0.9 && level === 'ok') {
      level = 'caution';
      notes.push(`Loading will consume most of the remaining commit charge headroom (${fmtGB(avail.commitFreeBytes)} free of the commit limit).`);
    }
  }
  if (model.isMoE) {
    notes.push(`MoE model: ${model.expertCount} experts (${model.expertUsed} active per token). All expert weights stay resident in memory.`);
  }
  if (contextLength > 32768) {
    notes.push(`Context of ${contextLength.toLocaleString()} tokens multiplies KV cache memory — reduce it if memory pressure appears.`);
  }
  return {
    level, need, free, notes,
    localFreeBytes: localFree,
    localTotalBytes: localTotal,
    rpcVramBytes,
    clusterVramBytes: rpcVramBytes,
    combinedFreeBytes: free,
    combinedTotalBytes: combinedTotal,
    fitsProbably: level !== 'danger',
    maxContextTokens,
    maxContextCeiling: maxContextTokens,
    maxContextLimitedBy: maxContextTokens == null ? null : (ctxTrain && maxContextTokens >= ctxTrain ? 'training context' : 'available memory'),
    requestedContextTokens: requestedCtx,
    requestedContextExceedsCeiling: maxContextTokens != null && requestedCtx > maxContextTokens,
    kvCacheType,
    kvAllocationBytes,
    kvAllocationMode: kvUnified ? 'unified' : 'per-slot',
    kvUnified,
    parallelSlots: slots,
    kvSavingsBytes: memory.kvSavingsBytes || 0,
    kvSavingsPct: memory.kvSavingsPct || 0,
    estimateBasis: 'file size (quantized weights) + KV cache model + graph overhead allowance — an estimate, not a measurement'
  };
}

function fmtGB(b) {
  return (b / (1024 ** 3)).toFixed(1) + ' GB';
}

module.exports = { BPW, KV_BITS, KV_BYTES, rpcVramBytesFromOpts, bitsPerWeight, estimateMemory, maxContextForMemory, assess, kvBytesPerTokenPerLayer };
