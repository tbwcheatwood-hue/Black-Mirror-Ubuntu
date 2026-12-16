'use strict';
/**
 * Model library: indexes existing GGUF files in place.
 *
 * Core invariants:
 *  - NEVER copy, move, rename or delete existing model files. The library
 *    stores path references and a metadata cache only. Hub downloads are new
 *    files requested by the user; only their own `.part` file is removed on
 *    cancel or checksum failure.
 *  - User-added directories are scanned recursively (bounded depth).
 *  - Imports without copying: any .gguf path can be registered directly.
 *
 * Persistence: models.json in the app data dir; download state lives in
 * downloads.json (managed by GgufDownloader).
 */
const fs = require('fs');
const path = require('path');
const { JsonStore } = require('../core/store');
const gguf = require('./gguf');
const huggingface = require('./huggingface');
const { GgufDownloader } = require('./downloader');
const { estimateMemory } = require('./estimate');

const DEFAULTS = {
  schemaVersion: 2,
  scanDirs: [],          // user-chosen directories
  importedFiles: [],     // individually imported .gguf paths (no copy)
  models: {},            // path -> cached metadata summary
  favorites: [],         // paths
  categories: {},        // category name -> [paths]
  profiles: {},          // path -> per-model config overrides
  mmprojLinks: {},       // model path -> explicitly linked mmproj path
  origins: {}            // model path -> download provenance (HF repo/file)
};

const AUTO_MMPROJ_MIN_SCORE = 3;

class ModelLibrary {
  constructor(dataDir, logger, opts = {}) {
    this.logger = logger;
    this.maxDepth = opts.maxDepth ?? 6;
    this._onIndex = opts.onIndex; // callback after refresh
    this._onDownload = opts.onDownload || null;
    this._hfFetch = opts.fetchImpl || ((...a) => fetch(...a));
    this._hfBaseUrl = opts.hfBaseUrl || huggingface.HF_API_BASE;
    this.store = new JsonStore(path.join(dataDir, 'models.json'), DEFAULTS);
    this.store.load();
    if (!this.data.mmprojLinks || typeof this.data.mmprojLinks !== 'object') this.data.mmprojLinks = {};
    if (!this.data.origins || typeof this.data.origins !== 'object') this.data.origins = {};
    this.downloader = new GgufDownloader(dataDir, logger, {
      fetchImpl: opts.downloadFetchImpl || this._hfFetch,
      progressIntervalMs: opts.downloadProgressIntervalMs,
      onProgress: p => { if (this._onDownload) this._onDownload(p); },
      onComplete: rec => this._handleDownloadComplete(rec)
    });
  }

  get data() { return this.store.data; }

  listScanDirs() { return [...this.data.scanDirs]; }

  addScanDir(dir) {
    const norm = path.resolve(dir);
    if (!fs.existsSync(norm) || !fs.statSync(norm).isDirectory()) {
      throw new Error(`Not a directory: ${norm}`);
    }
    if (!this.data.scanDirs.includes(norm)) this.data.scanDirs.push(norm);
    this.store.save();
    return norm;
  }

  removeScanDir(dir) {
    const norm = path.resolve(dir);
    this.data.scanDirs = this.data.scanDirs.filter(d => d !== norm);
    this.store.save();
    return true;
  }

  /** Import an existing GGUF file without copying it. */
  importFile(filePath) {
    const norm = path.resolve(filePath);
    if (!fs.existsSync(norm)) throw new Error(`File not found: ${norm}`);
    if (!norm.toLowerCase().endsWith('.gguf')) throw new Error(`Not a GGUF file: ${norm}`);
    if (!this.data.importedFiles.includes(norm)) this.data.importedFiles.push(norm);
    this.store.save();
    return this.indexFile(norm);
  }

  /**
   * Index one file: parse GGUF metadata (cached by path+mtime+size and
   * metadata schema version). Invalid files are reported, not thrown.
   */
  indexFile(filePath, opts = {}) {
    let stat;
    try { stat = fs.statSync(filePath); } catch (_) { return null; }
    if (!stat.isFile()) return null;
    if (!filePath.toLowerCase().endsWith('.gguf')) return null;
    const cached = this.data.models[filePath];
    if (!opts.force && cached && cached.sizeBytes === stat.size && cached.mtimeMs === stat.mtimeMs &&
        (cached.invalid || cached.metadataVersion === gguf.GGUF_METADATA_VERSION)) {
      if (this.data.origins[filePath]) cached.origin = this.data.origins[filePath];
      return cached;
    }
    try {
      const summary = gguf.summarize(filePath, stat);
      const fileName = path.basename(filePath);
      const isMmproj = gguf.isMmprojFile(fileName);
      const isLora = !isMmproj && gguf.isLoraFile(fileName, summary);
      const model = {
        ...summary,
        fileName,
        kind: isMmproj ? 'mmproj' : (isLora ? 'lora' : 'model'),
        split: gguf.detectSplit(fileName), // null for single-file models
        mtimeMs: stat.mtimeMs,
        indexedAt: Date.now(),
        error: null,
        invalid: false,
        origin: this.data.origins[filePath] || null
      };
      if (model.kind === 'mmproj') model.hasVision = true;
      if (model.kind === 'lora') model.isLora = true;
      this.data.models[filePath] = model;
      return model;
    } catch (e) {
      const model = {
        path: filePath,
        fileName: path.basename(filePath),
        sizeBytes: stat.size,
        sizeMB: Math.round(stat.size / (1024 * 1024)),
        mtimeMs: stat.mtimeMs,
        indexedAt: Date.now(),
        error: e.code === 'bad-magic' ? 'Not a GGUF file'
          : e.code === 'truncated' ? 'File appears truncated or still downloading'
          : `Failed to parse: ${e.message}`,
        invalid: true
      };
      this.data.models[filePath] = model;
      return model;
    }
  }

  /** Recursive bounded scan of a directory. */
  _walk(dir, files, depth = 0) {
    if (depth > this.maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (_) { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue; // skip hidden dirs (pip/temp noise)
      const p = path.join(dir, e.name);
      if (e.isDirectory()) this._walk(p, files, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.gguf')) files.add(p);
    }
  }

  /**
   * Refresh the whole library: scan all configured dirs + imported files.
   * Existing cached metadata for unchanged files is kept (fast refresh).
   */
  async refresh(opts = {}) {
    const paths = new Set();
    for (const dir of this.data.scanDirs) this._walk(dir, paths);
    for (const f of this.data.importedFiles) {
      if (fs.existsSync(f)) paths.add(f);
    }
    let added = 0, updated = 0, invalid = 0;
    for (const p of paths) {
      const before = this.data.models[p];
      const after = this.indexFile(p, { force: !!opts.force });
      if (after) {
        if (!before) added++;
        else if (before.error !== after.error) updated++;
        if (after.invalid) invalid++;
      }
    }
    // Group split-GGUF shards: total group size drives estimates and the UI
    // (llama.cpp loads the first shard and finds its siblings automatically).
    this._annotateSplits();
    // Drop cache entries for files that vanished (we never delete the files,
    // only the index reference).
    for (const p of Object.keys(this.data.models)) {
      if (!paths.has(p)) delete this.data.models[p];
    }
    // Prune dangling favorites / categories / profiles / links / origins.
    this.data.favorites = this.data.favorites.filter(p => paths.has(p));
    for (const cat of Object.keys(this.data.categories)) {
      this.data.categories[cat] = this.data.categories[cat].filter(p => paths.has(p));
    }
    for (const p of Object.keys(this.data.profiles)) {
      if (!paths.has(p)) delete this.data.profiles[p];
    }
    for (const [p, target] of Object.entries(this.data.mmprojLinks || {})) {
      if (typeof target !== 'string' || !paths.has(p) || !paths.has(path.resolve(target))) delete this.data.mmprojLinks[p];
    }
    for (const p of Object.keys(this.data.origins || {})) {
      if (!paths.has(p)) delete this.data.origins[p];
    }
    this._annotateMmprojLinks();
    this.store.save();
    const result = {
      total: Object.keys(this.data.models).length,
      added, updated, invalid,
      models: this.list()
    };
    if (this._onIndex) this._onIndex(result);
    return result;
  }

  /** Sum sizes per split group; write splitTotalBytes + missing-shard info. */
  _annotateSplits() {
    const groups = new Map(); // `${dir}::${base}` -> [models]
    for (const m of Object.values(this.data.models)) {
      if (m.invalid || !m.split || m.kind !== 'model') continue;
      const key = `${path.dirname(m.path)}::${m.split.base}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }
    // reset annotations on single files first
    for (const m of Object.values(this.data.models)) {
      if (m.split) continue;
      delete m.splitTotalBytes;
      delete m.splitMissingShards;
    }
    for (const [key, shards] of groups) {
      const total = shards[0].split.total;
      const byIndex = new Map(shards.map(s => [s.split.index, s]));
      const groupBytes = shards.reduce((a, s) => a + (s.sizeBytes || 0), 0);
      const missing = [];
      for (let i = 1; i <= total; i++) if (!byIndex.has(i)) missing.push(i);
      for (const s of shards) {
        s.splitTotalBytes = groupBytes;
        s.splitMissingShards = missing;
        s.splitComplete = missing.length === 0;
      }
      void key;
    }
  }

  /** Multimodal projector files found in the library. */
  listMmproj() {
    return Object.values(this.data.models).filter(m => m.kind === 'mmproj' && !m.invalid);
  }

  /** LoRA/adapter GGUF files found in the library. */
  listLoras() {
    return Object.values(this.data.models).filter(m => m.kind === 'lora' && !m.invalid);
  }

  /** Convenience alias for callers that prefer the explicit adapter name. */
  listLoraAdapters() {
    return this.listLoras();
  }

  /**
   * Resolve a LoRA adapter path safely. Rejects empty/NUL paths, non-GGUF
   * files, missing files and indexed files that are not LoRA adapters.
   */
  resolveLoraPath(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\u0000')) return null;
    const p = path.resolve(filePath.trim());
    if (!p.toLowerCase().endsWith('.gguf')) return null;
    try { if (!fs.statSync(p).isFile()) return null; } catch (_) { return null; }
    const indexed = this.data.models[p];
    if (indexed && (indexed.invalid || indexed.kind !== 'lora')) return null;
    return p;
  }

  /**
   * Normalize a list of LoRA attachments into [{ path, scale }].
   * Accepts path strings or { path, scale } objects; scales clamp to 0..2.
   */
  resolveLoraAdapters(adapters) {
    if (!Array.isArray(adapters)) return [];
    const out = [];
    for (const entry of adapters) {
      let rawPath = null;
      let rawScale = 1;
      if (typeof entry === 'string') rawPath = entry;
      else if (entry && typeof entry === 'object') {
        rawPath = entry.path || entry.filePath || entry.file || entry.adapter || null;
        if (entry.scale !== undefined && entry.scale !== null && entry.scale !== '') rawScale = entry.scale;
      }
      const resolved = this.resolveLoraPath(rawPath);
      if (!resolved) continue;
      const n = Number(rawScale);
      const scale = Number.isFinite(n) ? Math.min(2, Math.max(0, Math.round(n * 1000) / 1000)) : 1;
      out.push({ path: resolved, scale });
    }
    return out;
  }

  _mmprojCandidates(model) {
    if (!model || model.kind !== 'model' || model.invalid) return [];
    const dir = path.dirname(model.path);
    const projectors = this.listMmproj();
    const sameDirCount = projectors.filter(p => path.dirname(p.path) === dir).length;
    const modelName = model.split ? `${model.split.base}.gguf` : model.fileName;
    return projectors
      .map(pm => {
        const pdir = path.dirname(pm.path);
        const sameDir = pdir === dir;
        const score = huggingface.scoreMmprojPair(modelName, pm.fileName, {
          sameDir,
          mmprojCount: sameDir ? sameDirCount : undefined
        });
        return { model: pm, score };
      })
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || huggingface.mmprojPreference(a.model.fileName) - huggingface.mmprojPreference(b.model.fileName) || a.model.fileName.localeCompare(b.model.fileName));
  }

  /**
   * Projector candidates for a model: generic single projectors in the same
   * directory, plus name-matched projectors. Nearest match first.
   */
  mmprojForModel(modelPath) {
    const model = this.data.models[path.resolve(modelPath)];
    if (!model) return [];
    return this._mmprojCandidates(model).map(x => x.model);
  }

  /** Recompute auto/explicit mmproj links for every indexed model. */
  _annotateMmprojLinks() {
    const links = this.data.mmprojLinks || (this.data.mmprojLinks = {});
    for (const m of Object.values(this.data.models)) {
      m.mmprojPath = null;
      m.mmprojFileName = null;
      m.mmprojAuto = false;
      m.mmprojScore = null;
      if (m.kind === 'mmproj') delete m.pairedModelPath;
    }
    for (const m of Object.values(this.data.models)) {
      if (!m || m.invalid || m.kind !== 'model') continue;
      const explicitPath = links[m.path] ? path.resolve(links[m.path]) : null;
      const explicit = explicitPath ? this.data.models[explicitPath] : null;
      if (explicit && !explicit.invalid && explicit.kind === 'mmproj') {
        m.mmprojPath = explicit.path;
        m.mmprojFileName = explicit.fileName;
        m.mmprojAuto = false;
        m.mmprojScore = 1000;
        explicit.pairedModelPath = m.path;
        continue;
      }
      if (links[m.path]) delete links[m.path]; // stale explicit link
      const candidates = this._mmprojCandidates(m);
      const best = candidates[0];
      if (best && best.score >= AUTO_MMPROJ_MIN_SCORE) {
        m.mmprojPath = best.model.path;
        m.mmprojFileName = best.model.fileName;
        m.mmprojAuto = true;
        m.mmprojScore = best.score;
        if (!best.model.pairedModelPath) best.model.pairedModelPath = m.path;
      }
    }
  }

  /** Resolve the projector that should be passed as --mmproj for this model. */
  linkedMmprojFor(modelPath) {
    const p = path.resolve(modelPath);
    const model = this.data.models[p];
    if (!model || model.invalid || model.kind !== 'model') return null;
    const links = this.data.mmprojLinks || {};
    if (links[p]) {
      const explicitPath = path.resolve(links[p]);
      const explicit = this.data.models[explicitPath];
      if (explicit && !explicit.invalid && explicit.kind === 'mmproj' && fs.existsSync(explicitPath)) return explicitPath;
    }
    if (model.mmprojPath) {
      const linkedPath = path.resolve(model.mmprojPath);
      const linked = this.data.models[linkedPath];
      if (linked && !linked.invalid && linked.kind === 'mmproj' && fs.existsSync(linkedPath)) return linkedPath;
    }
    const best = this._mmprojCandidates(model)[0];
    return best && best.score >= AUTO_MMPROJ_MIN_SCORE && fs.existsSync(best.model.path) ? best.model.path : null;
  }

  /**
   * Persist an explicit model → projector link. Pass a falsy mmprojPath to
   * clear the override and return to automatic pairing.
   */
  linkMmproj(modelPath, mmprojPath) {
    const mp = path.resolve(modelPath);
    const model = this.data.models[mp];
    if (!model) throw new Error(`Model not indexed: ${mp}`);
    if (!this.data.mmprojLinks) this.data.mmprojLinks = {};
    if (!mmprojPath) {
      delete this.data.mmprojLinks[mp];
      this._annotateMmprojLinks();
      this.store.save();
      return this.linkedMmprojFor(mp);
    }
    const pj = path.resolve(mmprojPath);
    const projector = this.data.models[pj];
    if (!projector || projector.invalid || projector.kind !== 'mmproj') {
      throw new Error(`Projector not indexed as mmproj: ${pj}`);
    }
    this.data.mmprojLinks[mp] = pj;
    this._annotateMmprojLinks();
    this.store.save();
    return pj;
  }

  _handleDownloadComplete(rec) {
    if (!rec || rec.status !== 'completed' || !rec.destPath) return;
    try {
      if (!this.data.importedFiles.includes(rec.destPath)) this.data.importedFiles.push(rec.destPath);
      if (!this.data.origins) this.data.origins = {};
      this.data.origins[rec.destPath] = {
        source: 'huggingface',
        repoId: rec.repoId || null,
        path: rec.path || null,
        url: rec.url || null,
        sha256: rec.sha256 || null,
        verified: !!rec.verified,
        downloadedAt: rec.completedAt || Date.now()
      };
      const model = this.indexFile(rec.destPath, { force: true });
      if (model) {
        model.origin = this.data.origins[rec.destPath];
      }
      this._annotateSplits();
      this._annotateMmprojLinks();
      this.store.save();
      if (this._onIndex) {
        this._onIndex({ total: Object.keys(this.data.models).length, added: 1, models: this.list(), refreshNeeded: true });
      }
    } catch (e) {
      if (this.logger && this.logger.warn) this.logger.warn('library', `download finalize failed: ${e.message}`);
    }
  }

  /* ---------- Hugging Face Hub ---------- */

  async searchHuggingFace(opts = {}) {
    return huggingface.searchModels(opts, {
      fetchImpl: opts.fetchImpl || this._hfFetch,
      baseUrl: opts.baseUrl || this._hfBaseUrl
    });
  }

  async listHuggingFaceFiles(repoId, opts = {}) {
    const files = await huggingface.listRepoFiles(repoId, {
      fetchImpl: opts.fetchImpl || this._hfFetch,
      baseUrl: opts.baseUrl || this._hfBaseUrl,
      revision: opts.revision,
      token: opts.token
    });
    const availableBytes = opts.availableBytes != null ? Number(opts.availableBytes) : null;
    for (const f of files) {
      if (f.sizeBytes == null) continue;
      const est = huggingface.estimateHFFile(f, {
        availableBytes,
        contextLength: opts.contextLength || 8192,
        kvCacheType: opts.kvCacheType || 'f16',
        mmprojBytes: f.pairedMmprojSizeBytes || 0,
        source: opts.source || opts.memoryKind || undefined
      });
      f.estimate = est.estimate;
      f.fit = est.fit;
      f.estimatedParamsB = est.estimatedParamsB;
    }
    return files;
  }

  estimateHFFile(file, opts = {}) {
    const merged = { ...opts };
    if (merged.mmprojBytes == null && file && file.pairedMmprojSizeBytes != null) {
      merged.mmprojBytes = file.pairedMmprojSizeBytes;
    }
    return huggingface.estimateHFFile(file, merged);
  }

  startHuggingFaceDownload(opts = {}) {
    const repoId = opts.repoId;
    const filePath = opts.path || opts.filePath || opts.fileName;
    let url = opts.url || opts.downloadUrl;
    if (!url && repoId && filePath) {
      const repo = String(repoId).split('/').map(encodeURIComponent).join('/');
      const encodedPath = String(filePath).split('/').filter(Boolean).map(encodeURIComponent).join('/');
      url = `${this._hfBaseUrl || huggingface.HF_API_BASE}/${repo}/resolve/${encodeURIComponent(opts.revision || 'main')}/${encodedPath}`;
    }
    return this.downloader.start({
      ...opts,
      repoId,
      path: filePath,
      fileName: opts.fileName || (filePath ? path.posix.basename(String(filePath).replace(/\\/g, '/')) : undefined),
      url,
      expectedSha256: opts.expectedSha256 || opts.sha256 || null
    });
  }

  pauseDownload(id) { return this.downloader.pause(id); }
  cancelDownload(id) { return this.downloader.cancel(id); }
  resumeDownload(id) { return this.downloader.resume(id); }
  listDownloads() { return this.downloader.list(); }

  list(filter = {}) {
    let models = Object.values(this.data.models);
    if (filter.search) {
      const s = filter.search.toLowerCase();
      models = models.filter(m =>
        (m.name || '').toLowerCase().includes(s) ||
        (m.fileName || '').toLowerCase().includes(s) ||
        (m.architecture || '').toLowerCase().includes(s));
    }
    if (filter.arch) models = models.filter(m => m.architecture === filter.arch);
    if (filter.quant) models = models.filter(m => m.quant === filter.quant);
    if (filter.kind) models = models.filter(m => m.kind === filter.kind);
    if (Array.isArray(filter.kinds)) models = models.filter(m => filter.kinds.includes(m.kind));
    if (Array.isArray(filter.excludeKinds)) models = models.filter(m => !filter.excludeKinds.includes(m.kind));
    if (filter.category) models = models.filter(m => (this.data.categories[filter.category] || []).includes(m.path));
    if (filter.onlyValid) models = models.filter(m => !m.invalid);
    // decorate with favorite flag + profile existence
    models = models.map(m => ({
      ...m,
      favorite: this.data.favorites.includes(m.path),
      hasProfile: !!this.data.profiles[m.path],
      categories: Object.keys(this.data.categories).filter(c => this.data.categories[c].includes(m.path))
    }));
    models.sort((a, b) => (a.fileName || '').localeCompare(b.fileName || ''));
    return models;
  }

  get(filePath) {
    return this.data.models[path.resolve(filePath)] || null;
  }

  /** Memory estimate for a model at a given context/cache config.
   *  Split models estimate against the whole shard group. */
  estimate(filePath, opts) {
    const m = this.get(filePath);
    if (!m || m.invalid) throw new Error('Model not indexed or invalid');
    const effective = m.splitTotalBytes ? { ...m, sizeBytes: m.splitTotalBytes } : m;
    const merged = { ...(opts || {}) };
    if (merged.mmprojBytes == null) {
      const projectorPath = this.linkedMmprojFor(filePath);
      const projector = projectorPath ? this.data.models[projectorPath] : null;
      if (projector && !projector.invalid) merged.mmprojBytes = projector.sizeBytes || 0;
    }
    return estimateMemory(effective, merged);
  }

  toggleFavorite(filePath) {
    const p = path.resolve(filePath);
    const i = this.data.favorites.indexOf(p);
    if (i >= 0) this.data.favorites.splice(i, 1); else this.data.favorites.push(p);
    this.store.save();
    return i < 0;
  }

  setCategories(filePath, categories) {
    const p = path.resolve(filePath);
    for (const cat of Object.keys(this.data.categories)) {
      this.data.categories[cat] = this.data.categories[cat].filter(x => x !== p);
      if (!this.data.categories[cat].length) delete this.data.categories[cat];
    }
    for (const cat of categories || []) {
      if (!this.data.categories[cat]) this.data.categories[cat] = [];
      this.data.categories[cat].push(p);
    }
    this.store.save();
    return true;
  }

  listCategories() {
    return Object.entries(this.data.categories).map(([name, models]) => ({ name, count: models.length }));
  }

  /** Per-model configuration profile (overrides global defaults). */
  getProfile(filePath) {
    return this.data.profiles[path.resolve(filePath)] || null;
  }

  saveProfile(filePath, profile) {
    this.data.profiles[path.resolve(filePath)] = { ...profile, savedAt: Date.now() };
    this.store.save();
    return this.data.profiles[path.resolve(filePath)];
  }

  deleteProfile(filePath) {
    delete this.data.profiles[path.resolve(filePath)];
    this.store.save();
    return true;
  }
}

module.exports = { ModelLibrary, DEFAULTS, AUTO_MMPROJ_MIN_SCORE };
