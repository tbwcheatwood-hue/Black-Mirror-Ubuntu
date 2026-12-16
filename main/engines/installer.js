'use strict';
/**
 * Engine installer: download official release artifacts, extract into the
 * Black Mirror engines directory (isolated from system installs), register
 * versions, switch between them, update and roll back.
 *
 * Extraction: PowerShell Expand-Archive on Windows, `unzip` elsewhere.
 * Download: plain fetch with progress events. Injected fetchImpl makes the
 * whole flow testable against a local server.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { pipeline } = require('stream');
const { EngineError } = require('./adapters');
const { isWindows, findInstalledBinary } = require('../core/util');
const { validateArchive } = require('./archive');

class EngineInstaller {
  constructor(registry, logger, opts = {}) {
    this.registry = registry;
    this.logger = logger;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.maxZipBytes = opts.maxZipBytes || 3 * 1024 * 1024 * 1024; // sanity cap
    this.maxExtractBytes = opts.maxExtractBytes || 12 * 1024 * 1024 * 1024;
    this.maxArchiveEntries = opts.maxArchiveEntries || 20000;
    this.downloadTimeoutMs = opts.downloadTimeoutMs !== undefined ? Number(opts.downloadTimeoutMs) : 30 * 60 * 1000;
    this.onProgress = opts.onProgress || (() => {});
  }

  /**
   * Resolve the tag to install. Strategy chain (each step is optional and
   * failures fall through — no GitHub API credentials required):
   *   1. explicit tag argument
   *   2. stableTagPointer — text pointer file (llama.cpp nightly-tag.txt)
   *      or GitHub API latest (may be rate limited)
   *   3. releases page scrape — highest b<number> tag
   *   4. expanded_assets scrape — asset names of the newest listed release
   */
  async resolveTag(descriptor, explicitTag) {
    if (explicitTag) return { tag: safeSegment(explicitTag, 'version tag'), via: 'explicit' };
    const inst = descriptor.install;
    const attempts = [];
    // 2. stable pointer
    try {
      if (inst.stableTagPointer && inst.stableTagPointer.includes('nightly-tag')) {
        const res = await this.fetchImpl(inst.stableTagPointer, { ...timeoutOpts(15000) });
        if (res.ok) {
          const txt = (await res.text()).trim();
          if (/^[a-z][\w.-]*\d+$/i.test(txt)) return { tag: safeSegment(txt, 'version tag'), via: 'stable-pointer' };
          attempts.push('stable-pointer: unparseable content');
        } else attempts.push(`stable-pointer: HTTP ${res.status}`);
      } else if (inst.stableTagPointer && inst.stableTagPointer.includes('api.github.com')) {
        const res = await this.fetchImpl(inst.stableTagPointer, { ...timeoutOpts(15000), headers: { 'User-Agent': 'BlackMirror' } });
        if (res.ok) {
          const j = await res.json();
          if (j.tag_name) return { tag: safeSegment(j.tag_name, 'version tag'), via: 'github-api-latest' };
        } else attempts.push(`github-api: HTTP ${res.status}`);
      }
    } catch (e) {
      attempts.push(`stable pointer: ${e.message}`);
      if (this.logger) this.logger.warn('installer', `stable tag pointer failed: ${e.message}`);
    }
    // 3./4. page scrapes
    try {
      const tags = await this._scrapeReleaseTags(inst.repo);
      const bTags = tags.filter(t => /b\d+$/i.test(t))
        .map(t => ({ t, n: parseInt(t.match(/b(\d+)$/i)[1], 10) }))
        .sort((a, b) => b.n - a.n);
      if (bTags.length) return { tag: safeSegment(bTags[0].t, 'version tag'), via: 'releases-page', recentTags: bTags.slice(0, 6).map(x => x.t) };
      attempts.push('releases page: no b-tags');
      if (inst.tagStyle === 'semver') {
        const sem = tags.filter(t => /^v?\d+\.\d+\.\d+/.test(t));
        sem.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        if (sem.length) return { tag: safeSegment(sem[0], 'version tag'), via: 'releases-page-semver', recentTags: sem.slice(0, 6) };
        attempts.push('releases page: no semver tags');
      }
    } catch (e) {
      attempts.push(`releases page: ${e.message}`);
    }
    throw new EngineError(
      `Could not resolve a version tag for ${descriptor.id} (tried: ${attempts.join('; ')}). Install manually and set a custom executable path.`,
      'tag');
  }

  /** Scrape tag links from the releases listing page. */
  async _scrapeReleaseTags(repo) {
    const res = await this.fetchImpl(`https://github.com/${repo}/releases`, {
      ...timeoutOpts(20000),
      headers: { 'User-Agent': 'BlackMirror', 'Accept': 'text/html' }
    });
    if (!res.ok) throw new EngineError(`GitHub unreachable (${res.status})`, 'network');
    const html = await res.text();
    return [...html.matchAll(new RegExp(`/${repo}/releases/tag/([\\w.-]+)`, 'gi'))].map(m => m[1]);
  }

  /**
   * Resolve the concrete download asset: verify the templated URL exists
   * (HEAD) before downloading; on 404 walk recent tags (newest first, up to
   * 5) so a renamed/unbuilt asset never dead-ends the install. Never
   * hardcodes versions or asset names beyond the descriptor templates.
   */
  async resolveAsset(descriptor, tag, recentTags = []) {
    const inst = descriptor.install;
    const safeTag = safeSegment(tag, 'version tag');
    const tryTags = [safeTag, ...recentTags.filter(t => t !== tag && safeSegmentOrNull(t, 'version tag')).map(t => safeSegment(t, 'version tag'))].slice(0, 6);
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const platformKey = `${process.platform}-${arch}`;
    let templates = [];
    const fromMap = inst.assets && inst.assets[platformKey];
    if (Array.isArray(fromMap)) templates = fromMap.filter(Boolean);
    else if (fromMap) templates = [fromMap];
    else if (process.arch === 'arm64' && inst.assetTemplateArm64) templates = [inst.assetTemplateArm64];
    else if (inst.assetTemplate) templates = [inst.assetTemplate];
    if (!templates.length) throw new EngineError(`No install asset template for ${process.platform}/${arch}`, 'asset');
    const fill = (tpl, t) => String(tpl).replaceAll('{tag}', t).replaceAll('{version}', String(t).replace(/^v/, ''));
    for (const template of templates) {
      for (const t of tryTags) {
        const url = `https://github.com/${inst.repo}/releases/download/${t}/${fill(template, t)}`;
        try {
          const head = await this.fetchImpl(url, { method: 'HEAD', ...timeoutOpts(15000) });
          if (head.ok || head.status === 302 || head.status === 200) {
            if (t !== tag && this.logger) this.logger.warn('installer', `asset for ${tag} missing; using ${t} instead`);
            return { url, tag: t, via: `asset-verify(${platformKey})` };
          }
        } catch (_) { /* try next */ }
      }
    }
    return { url: `https://github.com/${inst.repo}/releases/download/${safeTag}/${fill(templates[0], safeTag)}`, tag: safeTag, via: 'unverified' };
  }

  /** Download a URL to a file with progress reporting. */
  async download(url, destFile) {
    let res;
    try {
      res = await this.fetchImpl(url, { ...timeoutOpts(this.downloadTimeoutMs) });
    } catch (e) {
      throw new EngineError(`Download failed: ${e.message}`, 'network');
    }
    if (!res.ok) throw new EngineError(`Download failed (${res.status}) for ${url}`, 'network');
    const total = Number((res.headers && res.headers.get && res.headers.get('content-length')) || 0);
    if (total > this.maxZipBytes) throw new EngineError('Download exceeds size cap', 'size');
    if (!res.body) throw new EngineError(`Download failed (empty body) for ${url}`, 'network');
    let received = 0;
    // Download to a sibling .part file and rename only after a complete write.
    // A failed/aborted/truncated transfer must never leave a temp file behind
    // or clobber a previous archive at destFile.
    const partFile = `${destFile}.part`;
    try { fs.rmSync(partFile, { force: true }); } catch (_) { /* ignore */ }
    const out = fs.createWriteStream(partFile);
    let outError = null;
    out.on('error', err => { outError = err; });
    const writeChunk = async value => {
      if (outError) throw outError;
      received += value.length;
      if (received > this.maxZipBytes) throw new EngineError('Download exceeded size cap', 'size');
      if (!out.write(Buffer.from(value))) {
        await new Promise((resolve, reject) => {
          const onDrain = () => { cleanup(); resolve(); };
          const onErr = err => { cleanup(); reject(err); };
          const cleanup = () => { out.removeListener('drain', onDrain); out.removeListener('error', onErr); };
          out.once('drain', onDrain);
          out.once('error', onErr);
        });
      }
      this.onProgress({ url, received, total, ratio: total ? received / total : null });
    };
    try {
      if (typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writeChunk(value);
        }
      } else {
        const { Readable } = require('stream');
        for await (const value of Readable.fromWeb(res.body)) {
          await writeChunk(value);
        }
      }
      if (total && received !== total) {
        throw new EngineError(`Download incomplete: expected ${total} bytes, got ${received}`, 'network');
      }
      await new Promise((resolve, reject) => {
        let settled = false;
        const ok = () => { if (!settled) { settled = true; resolve(); } };
        const fail = err => { if (!settled) { settled = true; reject(err); } };
        out.once('close', ok);
        out.once('error', fail);
        out.end();
      });
      await fs.promises.rename(partFile, destFile);
    } catch (e) {
      try { out.destroy(); } catch (_) { /* ignore */ }
      await new Promise(resolve => {
        if (out.closed) return resolve();
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        out.once('close', finish);
        out.once('error', finish);
        const timer = setTimeout(finish, 250);
        if (timer.unref) timer.unref();
      });
      try { fs.rmSync(partFile, { force: true }); } catch (_) { /* ignore */ }
      throw e;
    }
    return { bytes: received };
  }

  /** Extract a release archive (zip or tar.gz) into destDir. */
  async extractZip(archiveFile, destDir) {
    // Validate every entry BEFORE invoking an external extractor.
    await validateArchive(archiveFile, {
      maxExtractBytes: this.maxExtractBytes,
      maxEntries: this.maxArchiveEntries
    });
    fs.mkdirSync(destDir, { recursive: true });
    const lower = archiveFile.toLowerCase();
    const isTarZst = lower.endsWith('.tar.zst') || lower.endsWith('.tzst');
    const isTarGz = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
    if (isWindows() && !isTarGz && !isTarZst) {
      await new Promise((resolve, reject) => {
        const p = spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `Expand-Archive -LiteralPath '${archiveFile.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
        ], { windowsHide: true, shell: false });
        p.on('close', (c, signal) => c === 0 ? resolve() : reject(new EngineError(`Expand-Archive exited ${c}${signal ? ' (' + signal + ')' : ''}`, 'extract')));
        p.on('error', reject);
      });
    } else if (isTarZst) {
      await extractTarZst(archiveFile, destDir);
    } else if (isTarGz) {
      const r = spawnSync('tar', ['--no-same-owner', '-xzf', archiveFile, '-C', destDir], { timeout: 15 * 60 * 1000, encoding: 'utf8', windowsHide: true, shell: false });
      if (r.status !== 0) throw new EngineError(`tar extraction failed: ${r.stderr || r.error?.message || 'unknown error'}`, 'extract');
    } else {
      const r = spawnSync('unzip', ['-q', '-o', archiveFile, '-d', destDir], { timeout: 10 * 60 * 1000, encoding: 'utf8', windowsHide: true, shell: false });
      if (r.status !== 0) throw new EngineError(`unzip failed: ${r.stderr || r.error?.message || 'unknown error'}`, 'extract');
    }
    return destDir;
  }

  /**
   * Install (or update) an engine. If the resolved tag is already installed,
   * this is a no-op unless force=true. Never touches system installations of
   * Ollama/llama.cpp — everything lands under <dataDir>/engines/<id>/<tag>.
   */
  async install(engineId, { tag } = {}) {
    const safeId = safeSegment(engineId, 'engine id');
    const d = this._platformDescriptor(this.registry.descriptor(engineId));
    const resolved = await this.resolveTag(d, tag);
    const resolvedTag = safeSegment(resolved.tag, 'version tag');
    const existing = this.registry.state(engineId).versions.find(v => v.tag === resolvedTag);
    if (existing && d.install.type !== 'download-run-installer') {
      if (this.logger) this.logger.info('installer', `${engineId} ${resolvedTag} already installed`);
      return { tag: resolvedTag, via: resolved.via, dir: existing.dir, alreadyInstalled: true };
    }
    const engineDir = path.join(this.registry.enginesDir, safeId);
    const dir = path.join(engineDir, resolvedTag);
    // Never delete a target version directory before the replacement has been
    // downloaded, extracted and validated. Previous versions stay on disk for
    // rollback; the staging tree is swapped in only after validation passes.
    fs.mkdirSync(engineDir, { recursive: true });

    if (d.install.type === 'github-release-zip') {
      const asset = await this.resolveAsset(d, resolvedTag, resolved.recentTags || []);
      asset.tag = safeSegment(asset.tag, 'version tag');
      // Disk-space guard: refuse to start a download we cannot finish.
      await this._assertDiskSpace(this.registry.enginesDir, 600 * 1024 * 1024);
      // STAGING: extract into .staging-<tag> and validate BEFORE anything
      // touches an existing working install. Failed updates can never
      // destroy the previously working engine version.
      const staging = path.join(engineDir, `.staging-${asset.tag}`);
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      const tmp = path.join(engineDir, archiveName(asset.url, asset.tag));
      this.onProgress({ engineId, stage: 'downloading', url: asset.url, via: asset.via });
      try {
        await this.download(asset.url, tmp);
        await this._assertDiskSpace(this.registry.enginesDir, Math.max(600 * 1024 * 1024, fs.statSync(tmp).size * 3));
        // Official checksum verification when the descriptor provides one.
        await this._verifyChecksum(d, asset, tmp);
        this.onProgress({ engineId, stage: 'extracting', url: asset.url });
        await this.extractZip(tmp, staging);
        // Validate the staged tree before it becomes an install.
        this._validateStaged(d, staging);
        fs.rmSync(tmp, { force: true });
      } catch (e) {
        fs.rmSync(staging, { recursive: true, force: true });
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      // The verified asset may have walked to a different tag than the
      // pointer suggested — install under the tag actually shipped.
      const finalTag = asset.tag;
      const finalDir = path.join(engineDir, finalTag);
      const existingFinal = fs.existsSync(finalDir);
      if (existingFinal) {
        // Re-install/update of the same tag: keep the previous known-good tree
        // intact under a versioned backup directory for manual recovery.
        fs.renameSync(finalDir, `${finalDir}.prev-${Date.now()}`);
      }
      if (staging !== finalDir) fs.renameSync(staging, finalDir);
      this.registry.registerVersion(engineId, finalTag, finalDir, { activate: true });
      if (this.logger) this.logger.info('installer', `${engineId} ${finalTag} installed+validated at ${finalDir} (tag via ${resolved.via}, asset via ${asset.via})`);
      return { tag: finalTag, dir: finalDir, via: { tag: resolved.via, asset: asset.via }, alreadyInstalled: false, validated: true };
    } else if (d.install.type === 'download-run-installer') {
      // e.g. Ollama — download the official installer; user runs it (or we
      // launch it on Windows). We do NOT modify their existing installs.
      const url = d.install.url;
      const tmp = path.join(engineDir, 'installer.exe');
      this.onProgress({ engineId, stage: 'downloading', url });
      try {
        await this.download(url, tmp);
        if (d.install.checksumTemplate || d.install.repo) {
          await this._verifyChecksum(d, { tag: resolvedTag, url }, tmp);
        } else if (this.logger) {
          this.logger.warn('installer', `no checksum source declared for ${d.id} installer — download was not hash-verified`);
        }
      } catch (e) {
        try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
        throw e;
      }
      if (isWindows()) {
        this.onProgress({ engineId, stage: 'launching-installer' });
        const { spawn: sp } = require('child_process');
        const child = sp(tmp, [], { detached: true, stdio: 'ignore', shell: false });
        child.on('error', err => {
          if (this.logger) this.logger.warn('installer', `could not launch installer: ${err.message}`);
        });
        child.unref();
        this.registry.registerVersion(engineId, 'system', dir, { activate: false, label: 'installer launched' });
        return { tag: resolvedTag, dir: tmp, launchedInstaller: true };
      }
      return { tag: resolvedTag, dir: tmp, needsManualInstall: true };
    }

    fs.mkdirSync(dir, { recursive: true });
    this.registry.registerVersion(engineId, resolvedTag, dir, { activate: true });
    if (this.logger) this.logger.info('installer', `${engineId} ${resolvedTag} installed at ${dir}`);
    return { tag: resolvedTag, dir, via: { tag: resolved.via }, alreadyInstalled: false };
  }

  /** Refuse to fill a volume we cannot fit the work in. Uses fs.statfs. */
  async _assertDiskSpace(dirPath, neededBytes) {
    try {
      const st = fs.statfsSync ? fs.statfsSync(dirPath) : null;
      if (!st) return; // platform without statfs — skip honestly
      const free = st.bavail * st.bsize;
      if (free < neededBytes) {
        throw new EngineError(`Insufficient disk space: ${(free / 1024 ** 3).toFixed(1)} GB free, operation needs at least ${(neededBytes / 1024 ** 3).toFixed(1)} GB.`, 'disk-space');
      }
    } catch (e) {
      if (e.code === 'disk-space') throw e;
      // statfs unavailable/failed — do not block, but note it
      if (this.logger) this.logger.warn('installer', `disk space check unavailable: ${e.message}`);
    }
  }

  async _sha256File(file) {
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(file);
      stream.on('data', chunk => hash.update(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
    return hash.digest('hex');
  }

  async _checksumFromTemplate(inst, asset, name) {
    const url = String(inst.checksumTemplate)
      .replaceAll('{tag}', asset.tag)
      .replaceAll('{asset}', encodeURIComponent(name));
    let res;
    try { res = await this.fetchImpl(url, { ...timeoutOpts(20000) }); }
    catch (e) { throw new EngineError(`Checksum source unreachable (${e.message}) — refusing to install without verification.`, 'checksum'); }
    if (!res.ok) throw new EngineError(`Checksum source unreachable (HTTP ${res.status}) — refusing to install without verification.`, 'checksum');
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([0-9a-fA-F]{64})\s+[* ]?(.+?)\s*$/.exec(line);
      if (m && (m[2] === name || path.basename(m[2]) === name)) {
        return { expected: m[1].toLowerCase(), source: 'checksum-template' };
      }
    }
    throw new EngineError(`Checksum list does not contain ${name} — refusing install.`, 'checksum');
  }

  async _checksumFromGitHub(inst, asset, name) {
    const apiUrl = `https://api.github.com/repos/${inst.repo}/releases/tags/${encodeURIComponent(asset.tag)}`;
    let res;
    try {
      res = await this.fetchImpl(apiUrl, {
        ...timeoutOpts(20000),
        headers: { 'User-Agent': 'BlackMirror', 'Accept': 'application/vnd.github+json' }
      });
    } catch (e) {
      throw new EngineError(`GitHub checksum source unreachable (${e.message}) — refusing to install without verification.`, 'checksum');
    }
    if (!res.ok) {
      throw new EngineError(`GitHub checksum source unreachable (HTTP ${res.status}) — refusing to install without verification.`, 'checksum');
    }
    let release;
    try { release = await res.json(); }
    catch (_) { throw new EngineError('GitHub checksum response was not valid JSON — refusing install.', 'checksum'); }
    const item = (release && Array.isArray(release.assets) ? release.assets : []).find(a => a && a.name === name);
    if (!item) throw new EngineError(`GitHub release ${asset.tag} does not list ${name} — refusing install.`, 'checksum');
    const m = /^sha256:([0-9a-f]{64})$/i.exec(String(item.digest || ''));
    if (!m) throw new EngineError(`GitHub release ${asset.tag} has no SHA256 digest for ${name} — refusing install without verification.`, 'checksum');
    return { expected: m[1].toLowerCase(), source: 'github-release-digest' };
  }

  /**
   * Verify an archive against an official checksum source. Fail closed:
   * a descriptor checksum template or GitHub's immutable release-asset
   * SHA256 digest is required before an engine archive is extracted.
   */
  async _verifyChecksum(descriptor, asset, archiveFile) {
    const inst = descriptor.install || {};
    const name = assetFileName(asset.url);
    let expected, source;
    if (inst.checksumTemplate) {
      ({ expected, source } = await this._checksumFromTemplate(inst, asset, name));
    } else if (inst.repo) {
      ({ expected, source } = await this._checksumFromGitHub(inst, asset, name));
    } else {
      throw new EngineError(`No checksum source for ${descriptor.id} (${name}) — refusing to install without verification.`, 'checksum');
    }
    const actual = await this._sha256File(archiveFile);
    if (actual !== expected) {
      throw new EngineError(`Checksum mismatch for ${name}: expected ${expected}, got ${actual}. Archive corrupted or tampered — nothing was installed.`, 'checksum');
    }
    return { verified: true, sha256: actual, source };
  }

  /** Apply per-OS install overrides without mutating the shared descriptor. */
  _platformDescriptor(d) {
    const plat = d.install && d.install.platforms && d.install.platforms[process.platform];
    if (!plat) return d;
    return { ...d, serverBinary: plat.serverBinary || d.serverBinary, install: { ...d.install, ...plat } };
  }

  /**
   * Validate a staged engine tree BEFORE activation: the expected server
   * binary must be a regular, contained host executable (ELF/PE magic and
   * architecture checked), not a symlink, script, directory or wrong asset.
   */
  _validateStaged(descriptor, stagingDir) {
    const serverBinary = descriptor.serverBinary;
    if (!serverBinary) return { ok: true };
    const exeName = serverBinary + (isWindows() ? '.exe' : '');
    const found = findInstalledBinary(stagingDir, exeName);
    if (!found) {
      throw new EngineError(
        `Staged ${descriptor.id} archive does not contain the expected ${exeName} binary — wrong asset, wrong architecture, or corrupted archive. Nothing was installed; your previous version is untouched.`,
        'invalid-archive');
    }
    let stat;
    try { stat = fs.lstatSync(found); } catch (e) {
      throw new EngineError(`Cannot inspect staged ${exeName}: ${e.message}`, 'invalid-archive');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new EngineError(`Staged ${exeName} is not a regular file — refusing to activate it.`, 'invalid-archive');
    }
    let rootReal, foundReal;
    try {
      rootReal = fs.realpathSync(stagingDir);
      foundReal = fs.realpathSync(found);
    } catch (e) {
      throw new EngineError(`Cannot resolve staged ${exeName}: ${e.message}`, 'invalid-archive');
    }
    const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
    const contains = process.platform === 'win32'
      ? foundReal.toLowerCase().startsWith(rootPrefix.toLowerCase())
      : foundReal.startsWith(rootPrefix);
    if (!contains) {
      throw new EngineError(`Staged ${exeName} resolves outside the staging directory — refusing to activate it.`, 'invalid-archive');
    }
    assertExecutableFormat(found, descriptor.id, exeName);
    try { fs.chmodSync(found, 0o755); } catch (_) { /* Windows or read-only */ }
    return { ok: true, binary: found };
  }

  /** Uninstall one version (only files inside Black Mirror's engines dir). */
  uninstall(engineId, tag) {
    safeSegment(engineId, 'engine id');
    safeSegment(tag, 'version tag');
    const st = this.registry.state(engineId);
    const v = st.versions.find(v => v.tag === tag);
    if (!v) throw new EngineError(`Version ${tag} not installed`, 'not-installed');
    // Safety: only remove a version directory strictly inside our engines dir.
    const base = path.resolve(this.registry.enginesDir);
    const dir = path.resolve(v.dir);
    if (dir === base || !dir.startsWith(base + path.sep)) {
      throw new EngineError('Refusing to remove a directory outside Black Mirror engines folder', 'safety');
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return this.registry.removeVersion(engineId, tag);
  }
}

async function extractTarZst(archiveFile, destDir) {
  const zlib = require('zlib');
  if (typeof zlib.createZstdDecompress === 'function') {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = err => {
        if (settled) return;
        settled = true;
        if (err) reject(err); else resolve();
      };
      const child = spawn('tar', ['--no-same-owner', '-xf', '-', '-C', destDir], {
        windowsHide: true, shell: false, stdio: ['pipe', 'ignore', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', err => done(new EngineError(`tar extraction failed: ${err.message}`, 'extract')));
      child.on('close', code => {
        if (code === 0) done();
        else done(new EngineError(`tar extraction failed: ${(stderr.trim() || `exit ${code}`)}`, 'extract'));
      });
      const src = fs.createReadStream(archiveFile);
      const dec = zlib.createZstdDecompress();
      pipeline(src, dec, child.stdin, err => {
        if (err) {
          try { child.kill(); } catch (_) { /* already gone */ }
          done(new EngineError(`tar extraction failed: ${err.message}`, 'extract'));
        }
      });
    });
    return destDir;
  }
  const r = spawnSync('tar', ['--no-same-owner', '--zstd', '-xf', archiveFile, '-C', destDir], {
    timeout: 15 * 60 * 1000, encoding: 'utf8', windowsHide: true, shell: false
  });
  if (r.status !== 0) throw new EngineError(`tar extraction failed: ${r.stderr || r.error?.message || 'unknown error'}`, 'extract');
  return destDir;
}

function timeoutOpts(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return {};
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms) };
  }
  return {};
}

function safeSegmentOrNull(value, label) {
  try { return safeSegment(value, label); } catch (_) { return null; }
}

function safeSegment(value, label) {
  const s = String(value == null ? '' : value);
  if (!s || s === '.' || s === '..' || s.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(s)) {
    throw new EngineError(`Unsafe ${label} "${s}" — refusing a path with traversal or unusual characters.`, 'unsafe-path');
  }
  return s;
}

function archiveName(url, tag) {
  const base = String(url || '').split('?')[0].split('/').pop() || '';
  if (/\.(zip|tar\.gz|tgz|tar\.zst|tzst|tar\.xz)$/i.test(base)) return base;
  return `${tag || 'engine'}.zip`;
}

function assetFileName(url) {
  try {
    const part = new URL(String(url)).pathname.split('/').pop() || '';
    return decodeURIComponent(part);
  } catch (_) {
    return String(url || '').split('?')[0].split('/').pop() || '';
  }
}

const ARCH_MACHINE = {
  linux: { x64: 0x3e, arm64: 0xb7, ia32: 0x03, arm: 0x28, riscv64: 0xf3 },
  win32: { x64: 0x8664, arm64: 0xaa64, ia32: 0x014c, arm: 0x01c4 }
};

function assertExecutableFormat(file, engineId, exeName) {
  const fail = msg => {
    throw new EngineError(`Staged ${engineId} ${exeName} is not a valid executable for ${process.platform}/${process.arch}: ${msg}`, 'invalid-archive');
  };
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 64) fail('file is too small to be an engine binary');
    if (process.platform === 'linux') {
      const head = Buffer.alloc(64);
      fs.readSync(fd, head, 0, 64, 0);
      if (head[0] !== 0x7f || head[1] !== 0x45 || head[2] !== 0x4c || head[3] !== 0x46) fail('missing ELF magic');
      const cls = head[4];
      const endian = head[5];
      if (endian !== 1 && endian !== 2) fail('unknown ELF byte order');
      const machine = endian === 1 ? head.readUInt16LE(18) : head.readUInt16BE(18);
      const expected = ARCH_MACHINE.linux[process.arch];
      if (expected && machine !== expected) {
        fail(`ELF machine 0x${machine.toString(16)} does not match host architecture ${process.arch}`);
      }
      if ((process.arch === 'x64' || process.arch === 'arm64') && cls !== 2) fail('expected a 64-bit ELF binary');
      if ((process.arch === 'ia32' || process.arch === 'arm') && cls !== 1) fail('expected a 32-bit ELF binary');
    } else if (process.platform === 'win32') {
      const mz = Buffer.alloc(64);
      fs.readSync(fd, mz, 0, 64, 0);
      if (mz[0] !== 0x4d || mz[1] !== 0x5a) fail('missing MZ header');
      const peOffset = mz.readUInt32LE(0x3c);
      if (peOffset < 0x40 || peOffset + 26 > stat.size) fail('invalid PE header offset');
      const pe = Buffer.alloc(26);
      fs.readSync(fd, pe, 0, 26, peOffset);
      if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0 || pe[3] !== 0) fail('missing PE signature');
      const machine = pe.readUInt16LE(4);
      const expected = ARCH_MACHINE.win32[process.arch];
      if (expected && machine !== expected) {
        fail(`PE machine 0x${machine.toString(16)} does not match host architecture ${process.arch}`);
      }
      const optMagic = pe.readUInt16LE(24);
      if (optMagic !== 0x10b && optMagic !== 0x20b) fail('missing PE optional header magic');
    }
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { EngineInstaller, archiveName, assetFileName, assertExecutableFormat, safeSegment };
