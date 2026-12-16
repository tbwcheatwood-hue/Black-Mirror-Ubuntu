'use strict';
/**
 * Small windowing helpers for long chat histories and log tails.
 * Pure functions so they can be tested in Node without a DOM.
 */
function clampInt(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * Return the visible slice for a windowed list.
 * - size is the default page size when no explicit start/end is supplied.
 * - start/end let the caller page through older/newer messages.
 */
function windowRange(total, opts = {}) {
  const count = Math.max(0, Math.trunc(Number(total) || 0));
  const size = Math.max(1, Math.trunc(Number(opts.size) || 80));
  let end = opts.end == null ? count : clampInt(opts.end, 0, count);
  let start = opts.start == null ? Math.max(0, end - size) : clampInt(opts.start, 0, end);
  if (opts.start == null && end - start > size) start = end - size;
  return {
    start,
    end,
    size,
    total: count,
    count: Math.max(0, end - start),
    hasEarlier: start > 0,
    hasLater: end < count
  };
}

/** Keep only the newest `limit` lines of a log buffer. */
function tailLines(lines, limit = 2000) {
  const arr = Array.isArray(lines) ? lines : [];
  const n = Math.max(1, Math.trunc(Number(limit) || 2000));
  return arr.length > n ? arr.slice(arr.length - n) : arr.slice();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { windowRange, tailLines, clampInt };
}
