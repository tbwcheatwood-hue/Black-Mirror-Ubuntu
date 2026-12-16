'use strict';
/**
 * Resumable GGUF downloader for Hugging Face Hub files.
 *
 * - Writes to `<destination>.part`, so interrupted transfers survive restarts.
 * - Sends HTTP Range headers and resumes from the actual partial file size.
 * - Persists per-download state in downloads.json.
 * - Verifies SHA256 against Hugging Face LFS metadata when available.
 * - Never touches model files other than the destination and its `.part`.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { JsonStore } = require('../core/store');

class DownloadError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'DownloadError';
    this.code = code || 'download';
  }
}

function abortError() {
  const e = new Error('Download aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

function normalizeSha256(value) {
  if (!value) return null;
  const hex = String(value).replace(/^sha256:/i, '').trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(hex) ? hex : null;
}

function sanitizeGgufName(raw) {
  const unified = String(raw || '').split(/[?#]/)[0].replace(/\\/g, '/');
  const base = path.posix.basename(unified);
  if (!base || base === '.' || base === '..' || !/\.gguf$/i.test(base)) {
    throw new DownloadError('Only .gguf files can be downloaded', 'bad-file');
  }
  return base;
}

function downloadId(repoId, filePath, destPath) {
  return 'dl-' + crypto.createHash('sha1')
    .update(`${repoId || ''}:${filePath || ''}:${destPath}`)
    .digest('hex')
    .slice(0, 12);
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const k = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
  return k ? headers[k] : null;
}

function getBodyReader(body) {
  if (!body) return null;
  if (typeof body.getReader === 'function') return body.getReader();
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    let done = false;
    return {
      read: async () => {
        if (done) return { done: true, value: undefined };
        done = true;
        return { done: false, value: buf };
      },
      cancel: async () => { done = true; }
    };
  }
  if (typeof body.on === 'function') {
    const { Readable } = require('stream');
    return Readable.toWeb(body).getReader();
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const it = body[Symbol.asyncIterator]();
    return {
      read: async () => {
        const r = await it.next();
        return { done: !!r.done, value: r.value };
      },
      cancel: async () => { if (typeof it.return === 'function') await it.return(); }
    };
  }
  return null;
}

function readChunk(reader, signal) {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        const p = reader.cancel();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* ignore */ }
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => reader.read())
      .then(
        r => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(r);
        },
        e => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(e);
        }
      );
  });
}

function writeAll(fh, buf) {
  return (async () => {
    let off = 0;
    while (off < buf.length) {
      const r = await fh.write(buf, off, buf.length - off, null);
      if (!r || !r.bytesWritten) throw new DownloadError('Disk write returned zero bytes', 'write');
      off += r.bytesWritten;
    }
  })();
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

function parseContentRange(value) {
  const m = String(value || '').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === '*' ? null : Number(m[3])
  };
}

function deriveTotal(res, record, existingSize) {
  const cr = parseContentRange(getHeader(res.headers, 'content-range'));
  if (cr && cr.total != null) return cr.total;
  const len = Number(getHeader(res.headers, 'content-length'));
  if (Number.isFinite(len) && len >= 0) {
    return res.status === 206 && existingSize > 0 ? existingSize + len : len;
  }
  return record.sizeBytes || record.totalBytes || null;
}

class GgufDownloader {
  constructor(dataDir, logger, opts = {}) {
    this.logger = logger;
    this.fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
    this.onProgress = opts.onProgress || (() => {});
    this.onComplete = opts.onComplete || null;
    this.progressIntervalMs = opts.progressIntervalMs ?? 100;
    this._active = new Map();
    this._actions = new Map();
    this._lastProgressAt = new Map();
    this.store = new JsonStore(path.join(dataDir, 'downloads.json'), { downloads: {} });
    this.store.load();
    if (!this.store.data.downloads || typeof this.store.data.downloads !== 'object') {
      this.store.data.downloads = {};
    }
    // A transfer marked "downloading" when the process last stopped is paused
    // now: the `.part` file on disk is the source of truth for its resume point.
    for (const rec of Object.values(this.store.data.downloads)) {
      if (rec.status === 'downloading' || rec.status === 'verifying') {
        rec.status = 'paused';
        rec.resumedAfterRestart = true;
        rec.updatedAt = Date.now();
      }
    }
    this._save();
  }

  _save() {
    try { this.store.save(); } catch (e) { if (this.logger && this.logger.warn) this.logger.warn('downloader', `state save failed: ${e.message}`); }
  }

  _persist(rec) {
    rec.updatedAt = Date.now();
    this._save();
  }

  _snapshot(rec) {
    if (!rec) return null;
    const total = rec.totalBytes || rec.sizeBytes || null;
    return {
      id: rec.id,
      repoId: rec.repoId || null,
      path: rec.path || null,
      fileName: rec.fileName,
      url: rec.url,
      destinationDir: rec.destinationDir,
      destPath: rec.destPath,
      partPath: rec.partPath,
      sizeBytes: rec.sizeBytes || null,
      totalBytes: total,
      downloadedBytes: rec.downloadedBytes || 0,
      percent: total ? Math.min(100, Math.round(((rec.downloadedBytes || 0) / total) * 100)) : null,
      expectedSha256: rec.expectedSha256 || null,
      sha256: rec.sha256 || null,
      verified: !!rec.verified,
      status: rec.status,
      error: rec.error || null,
      errorCode: rec.errorCode || null,
      active: this._active.has(rec.id),
      resumedAfterRestart: !!rec.resumedAfterRestart,
      createdAt: rec.createdAt || null,
      updatedAt: rec.updatedAt || null,
      completedAt: rec.completedAt || null
    };
  }

  _emit(rec, force = false) {
    this._emitProgressOnly(rec, force);
    if (force) {
      this._persist(rec);
    } else {
      this._maybePersist(rec);
    }
  }

  _emitProgressOnly(rec, force = false) {
    const now = Date.now();
    const last = this._lastProgressAt.get(rec.id) || 0;
    if (!force && now - last < this.progressIntervalMs) return;
    this._lastProgressAt.set(rec.id, now);
    try { this.onProgress(this._snapshot(rec)); } catch (_) { /* listener errors must not break transfers */ }
  }

  _maybePersist(rec) {
    const now = Date.now();
    if (!this._lastPersistAt) this._lastPersistAt = new Map();
    const last = this._lastPersistAt.get(rec.id) || 0;
    if (now - last < 500) return;
    this._lastPersistAt.set(rec.id, now);
    this._persist(rec);
  }

  _get(id) {
    const rec = this.store.data.downloads[id];
    if (!rec) throw new DownloadError(`No download "${id}"`, 'not-found');
    return rec;
  }

  list() {
    return Object.values(this.store.data.downloads)
      .map(r => this._snapshot(r))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  get(id) {
    const rec = this.store.data.downloads[id];
    return rec ? this._snapshot(rec) : null;
  }

  /**
   * Start or resume a download in the background. Returns the initial snapshot;
   * `wait(id)` waits for completion. `download()` is the awaitable shorthand.
   */
  start(opts = {}) {
    if (!opts.destinationDir && !opts.destDir) throw new DownloadError('Choose a download directory first', 'no-destination');
    const destinationDir = path.resolve(String(opts.destinationDir || opts.destDir));
    const fileName = sanitizeGgufName(opts.fileName || opts.path || opts.filePath || opts.url);
    const destPath = path.join(destinationDir, fileName);
    const partPath = destPath + '.part';
    const repoId = opts.repoId || null;
    const filePath = opts.path || opts.filePath || fileName;
    const url = opts.url || opts.downloadUrl;
    if (!/^https?:\/\//i.test(String(url || ''))) throw new DownloadError('A valid download URL is required', 'bad-url');
    // Validate the request before creating the destination directory.
    fs.mkdirSync(destinationDir, { recursive: true });
    const id = opts.id || downloadId(repoId, filePath, destPath);
    let rec = this.store.data.downloads[id];
    if (rec && this._active.has(id)) return this._snapshot(rec);
    if (rec && rec.status === 'completed' && fs.existsSync(rec.destPath)) return this._snapshot(rec);
    // Never overwrite an existing model file. The user may have a different
    // model (or a previous download) at this path; refuse before any transfer.
    if (fs.existsSync(destPath)) {
      throw new DownloadError(`A file already exists at ${destPath}. Choose another folder or rename the existing file; it was not overwritten.`, 'dest-exists');
    }
    if (rec && rec.status === 'paused') return this.resume(id);
    if (!rec) {
      rec = {
        id,
        repoId,
        path: filePath,
        fileName,
        url,
        destinationDir,
        destPath,
        partPath,
        sizeBytes: Number(opts.sizeBytes) > 0 ? Number(opts.sizeBytes) : null,
        totalBytes: Number(opts.sizeBytes) > 0 ? Number(opts.sizeBytes) : null,
        downloadedBytes: 0,
        expectedSha256: normalizeSha256(opts.expectedSha256 || opts.sha256),
        sha256: null,
        verified: false,
        status: 'queued',
        error: null,
        errorCode: null,
        resumedAfterRestart: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        completedAt: null
      };
      this.store.data.downloads[id] = rec;
    } else {
      // Retry a failed/canceled download from whatever `.part` remains.
      rec.url = url;
      rec.destinationDir = destinationDir;
      rec.fileName = fileName;
      rec.destPath = destPath;
      rec.partPath = partPath;
      rec.expectedSha256 = normalizeSha256(opts.expectedSha256 || opts.sha256 || rec.expectedSha256);
      if (Number(opts.sizeBytes) > 0) rec.sizeBytes = rec.totalBytes = Number(opts.sizeBytes);
      rec.error = null;
      rec.errorCode = null;
      rec.verified = false;
      rec.completedAt = null;
    }
    this._launch(rec);
    return this._snapshot(rec);
  }

  _launch(rec) {
    const controller = new AbortController();
    const active = { controller, record: rec, promise: null };
    this._active.set(rec.id, active);
    this._actions.delete(rec.id);
    this._lastProgressAt.delete(rec.id);
    rec.status = 'downloading';
    rec.error = null;
    rec.errorCode = null;
    rec.resumedAfterRestart = false;
    this._persist(rec);
    this._emit(rec, true);
    active.promise = this._run(rec, controller)
      .catch(() => { /* _run converts failures into record state */ })
      .finally(() => {
        this._active.delete(rec.id);
        this._actions.delete(rec.id);
        this._lastProgressAt.delete(rec.id);
      });
    return active.promise;
  }

  async _fetch(rec, existingSize, signal) {
    const headers = {};
    if (existingSize > 0) headers.Range = `bytes=${existingSize}-`;
    return this.fetchImpl(rec.url, { headers, signal, redirect: 'follow' });
  }

  async _run(rec, controller) {
    let fh = null;
    let reader = null;
    try {
      let existingSize = 0;
      try { existingSize = fs.statSync(rec.partPath).size; } catch (_) { existingSize = 0; }
      rec.downloadedBytes = existingSize;
      let res = await this._fetch(rec, existingSize, controller.signal);
      if (controller.signal.aborted) throw abortError();

      if (res && res.status === 416) {
        const expected = Number(rec.sizeBytes || rec.totalBytes || 0);
        if (expected && existingSize === expected) {
          res = null; // the partial file is already complete; verify it
        } else {
          try { fs.rmSync(rec.partPath, { force: true }); } catch (_) { /* ignore */ }
          existingSize = 0;
          rec.downloadedBytes = 0;
          res = await this._fetch(rec, 0, controller.signal);
          if (controller.signal.aborted) throw abortError();
        }
      }

      if (res) {
        const status = res.status || 200;
        if (res.ok === false || status < 200 || status >= 300) {
          throw new DownloadError(`Download failed (HTTP ${status})`, 'http');
        }
        if (existingSize > 0 && status === 206) {
          rec.downloadedBytes = existingSize;
        } else {
          // A fresh download, or the server ignored Range and returned 200:
          // start over rather than appending duplicate bytes.
          existingSize = 0;
          rec.downloadedBytes = 0;
        }
        const total = deriveTotal(res, rec, existingSize);
        if (total) rec.totalBytes = total;
        if (res.status === 206) {
          const cr = parseContentRange(getHeader(res.headers, 'content-range'));
          if (cr && cr.start !== existingSize) {
            throw new DownloadError(`Server returned range starting at ${cr.start}, expected ${existingSize}`, 'bad-range');
          }
        }
        fh = await fs.promises.open(rec.partPath, existingSize > 0 ? 'a' : 'w');
        reader = getBodyReader(res.body);
        if (reader) {
          for (;;) {
            if (controller.signal.aborted) throw abortError();
            const chunk = await readChunk(reader, controller.signal);
            if (chunk.done) break;
            if (chunk.value == null) continue;
            const buf = Buffer.isBuffer(chunk.value) ? chunk.value : Buffer.from(chunk.value);
            if (!buf.length) continue;
            await writeAll(fh, buf);
            rec.downloadedBytes += buf.length;
            this._emit(rec, false);
          }
        } else if (res.body != null) {
          throw new DownloadError('Download response has an unsupported body stream', 'bad-body');
        }
        if (controller.signal.aborted) throw abortError();
        await fh.close();
        fh = null;
      }

      try { rec.downloadedBytes = fs.statSync(rec.partPath).size; } catch (_) { /* verify step reports the error */ }
      if (rec.sizeBytes && !rec.totalBytes) rec.totalBytes = rec.sizeBytes;

      rec.status = 'verifying';
      this._persist(rec);
      this._emit(rec, true);

      const actual = await sha256File(rec.partPath);
      rec.sha256 = actual;
      if (rec.expectedSha256) {
        if (actual !== rec.expectedSha256) {
          try { fs.rmSync(rec.partPath, { force: true }); } catch (_) { /* ignore */ }
          rec.verified = false;
          rec.status = 'error';
          rec.error = `SHA256 checksum mismatch (expected ${rec.expectedSha256}, got ${actual})`;
          rec.errorCode = 'checksum-mismatch';
          rec.downloadedBytes = 0;
          this._persist(rec);
          this._emit(rec, true);
          return;
        }
        rec.verified = true;
      } else {
        rec.verified = false;
      }
      if (controller.signal.aborted) throw abortError();

      // Verify the complete file size before publishing it. A truncated
      // transfer must never become a "completed" model.
      let actualSize = 0;
      try { actualSize = fs.statSync(rec.partPath).size; } catch (_) { /* handled below */ }
      const expectedSize = Number(rec.sizeBytes || rec.totalBytes || 0);
      if (expectedSize > 0 && actualSize !== expectedSize) {
        rec.downloadedBytes = actualSize;
        throw new DownloadError(`Download incomplete: expected ${expectedSize} bytes, got ${actualSize}`, 'truncated');
      }
      fs.mkdirSync(path.dirname(rec.destPath), { recursive: true });
      const failDestExists = () => {
        try { fs.rmSync(rec.partPath, { force: true }); } catch (_) { /* ignore */ }
        throw new DownloadError(`Destination already exists: ${rec.destPath}. The existing file was not overwritten.`, 'dest-exists');
      };
      if (fs.existsSync(rec.destPath)) failDestExists();
      // Publish without replacing a file that appeared during the transfer.
      let linked = false;
      try {
        fs.linkSync(rec.partPath, rec.destPath);
        linked = true;
      } catch (e) {
        if (e && e.code === 'EEXIST') failDestExists();
        // Filesystems without hard links: fall through to the checked rename.
      }
      if (linked) {
        fs.rmSync(rec.partPath, { force: true });
      } else {
        if (fs.existsSync(rec.destPath)) failDestExists();
        fs.renameSync(rec.partPath, rec.destPath);
      }
      rec.status = 'completed';
      rec.completedAt = Date.now();
      rec.downloadedBytes = fs.statSync(rec.destPath).size;
      if (!rec.totalBytes) rec.totalBytes = rec.downloadedBytes;
      this._persist(rec);
      this._emit(rec, true);
      if (this.onComplete) {
        try { this.onComplete(this._snapshot(rec)); } catch (_) { /* ignore observer errors */ }
      }
    } catch (e) {
      if (fh) { try { await fh.close(); } catch (_) { /* ignore */ } fh = null; }
      if (reader && typeof reader.cancel === 'function') { try { await reader.cancel(); } catch (_) { /* ignore */ } }
      const action = this._actions.get(rec.id);
      if (action === 'cancel') {
        try { fs.rmSync(rec.partPath, { force: true }); } catch (_) { /* ignore */ }
        rec.status = 'canceled';
        rec.downloadedBytes = 0;
        rec.error = null;
        rec.errorCode = null;
        this._persist(rec);
        this._emit(rec, true);
      } else if (action === 'pause' || (e && e.name === 'AbortError') || controller.signal.aborted) {
        try { rec.downloadedBytes = fs.existsSync(rec.partPath) ? fs.statSync(rec.partPath).size : 0; } catch (_) { /* ignore */ }
        rec.status = 'paused';
        rec.error = null;
        rec.errorCode = null;
        this._persist(rec);
        this._emit(rec, true);
      } else {
        rec.status = 'error';
        rec.error = (e && e.message) || String(e);
        rec.errorCode = (e && e.code) || 'download';
        this._persist(rec);
        this._emit(rec, true);
      }
    } finally {
      if (fh) { try { await fh.close(); } catch (_) { /* ignore */ } }
      if (reader && typeof reader.cancel === 'function') { try { await reader.cancel(); } catch (_) { /* ignore */ } }
    }
  }

  wait(id) {
    const active = this._active.get(id);
    if (active) return active.promise;
    return Promise.resolve();
  }

  async download(opts = {}) {
    const snap = this.start(opts);
    await this.wait(snap.id);
    return this.get(snap.id);
  }

  pause(id) {
    const rec = this._get(id);
    const active = this._active.get(id);
    if (!active) {
      if (rec.status === 'downloading' || rec.status === 'verifying') {
        rec.status = 'paused';
        this._persist(rec);
        this._emit(rec, true);
      }
      return Promise.resolve(this._snapshot(rec));
    }
    this._actions.set(id, 'pause');
    active.controller.abort();
    return active.promise.then(() => this._snapshot(rec));
  }

  async cancel(id) {
    const rec = this._get(id);
    if (rec.status === 'completed') return this._snapshot(rec);
    const active = this._active.get(id);
    if (active) {
      this._actions.set(id, 'cancel');
      active.controller.abort();
      await active.promise;
      // The transfer may have completed between the click and the abort.
      if (rec.status === 'completed') return this._snapshot(rec);
    }
    try { fs.rmSync(rec.partPath, { force: true }); } catch (_) { /* ignore */ }
    rec.status = 'canceled';
    rec.downloadedBytes = 0;
    rec.error = null;
    rec.errorCode = null;
    this._persist(rec);
    this._emit(rec, true);
    return this._snapshot(rec);
  }

  resume(id) {
    const rec = this._get(id);
    if (this._active.has(id)) return this._snapshot(rec);
    if (rec.status === 'completed' && fs.existsSync(rec.destPath)) return this._snapshot(rec);
    if (rec.status === 'canceled') {
      try { fs.rmSync(rec.partPath, { force: true }); } catch (_) { /* ignore */ }
      rec.downloadedBytes = 0;
    }
    this._launch(rec);
    return this._snapshot(rec);
  }
}

module.exports = {
  GgufDownloader, DownloadError, sanitizeGgufName, downloadId, normalizeSha256,
  sha256File, parseContentRange, abortError
};
