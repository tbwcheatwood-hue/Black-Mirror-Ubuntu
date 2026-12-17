'use strict';
/**
 * Multi-source Agent Skills registry.
 *
 * Sources:
 *   1. bundled skills/      -> origin 'builtin', source 'builtin'
 *   2. ~/.config/black-mirror/skills/ -> origin 'user', source 'user'
 *   3. SEP-2640 MCP server -> origin 'mcp', source `mcp:<server>`
 *
 * Metadata-only listings power the compact prompt index. Full SKILL.md bodies
 * and references are loaded lazily only when a skill is activated.
 *
 * Name shadowing is never silent: every entry keeps its origin tag, shadowed
 * names are flagged, and an explicit warning is added to the list errors.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const loader = require('./loader');
const archive = require('./archive');
const BMAgentTools = require('../../renderer/js/agenttools');
const { McpSkillsClient } = require('./mcp-skills');

const PREFERRED_READ_TOOLS = ['ide_read_file', 'read_file'];
const MAX_AGENTS_MD_BYTES = 64 * 1024;
const MAX_IMPORT_REFS = 100;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function configGet(config, key, fallback) {
  if (!config) return fallback;
  if (typeof config.get === 'function') {
    try {
      const value = config.get(key, fallback);
      return value === undefined ? fallback : value;
    } catch (_) { return fallback; }
  }
  const data = config && isPlainObject(config.data) ? config.data : config;
  let cur = data;
  for (const part of String(key).split('.')) {
    if (cur == null || typeof cur !== 'object') return fallback;
    cur = cur[part];
  }
  return cur === undefined ? fallback : cur;
}

function configSet(config, key, value) {
  if (!config) return value;
  if (typeof config.set === 'function') {
    try { return config.set(key, value); } catch (_) { /* fall through to plain object */ }
  }
  const data = config && isPlainObject(config.data) ? config.data : config;
  if (!data || typeof data !== 'object') return value;
  const parts = String(key).split('.');
  let cur = data;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return value;
}

function expandHome(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function defaultUserSkillsDir() {
  const envDir = process.env.BLACK_MIRROR_SKILLS_DIR;
  if (typeof envDir === 'string' && envDir.trim()) return path.resolve(expandHome(envDir));
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'black-mirror', 'skills');
}

function isSubPath(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function extractResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (typeof result.text === 'string') return result.text;
  if (Array.isArray(result.content)) {
    return result.content.map(item => {
      if (!item) return '';
      if (typeof item === 'string') return item;
      if (item.type === 'text') return item.text || '';
      if (item.type === 'resource' && item.resource) {
        return item.resource.text || item.resource.uri || '';
      }
      return typeof item.text === 'string' ? item.text : '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

class SkillRegistry {
  /**
   * @param {object} opts
   * @param {string} [opts.builtinDir]
   * @param {string} [opts.userDir]
   * @param {object} [opts.config] Config instance or plain object
   * @param {object} [opts.logger]
   * @param {object} [opts.mcpSkills] McpSkillsClient instance
   */
  constructor(opts = {}) {
    this.builtinDir = opts.builtinDir !== undefined
      ? opts.builtinDir
      : path.join(__dirname, '..', '..', 'skills');
    this._userDirOverride = opts.userDir !== undefined ? opts.userDir : null;
    this.config = opts.config || null;
    this.logger = opts.logger || { info() {}, warn() {}, error() {} };
    this.mcpSkills = opts.mcpSkills || null;
    this._remoteSkills = [];
    this._remoteErrors = [];
    this._mcpSupported = false;
  }

  get userDir() {
    if (this._userDirOverride) return path.resolve(expandHome(this._userDirOverride));
    const configured = configGet(this.config, 'skills.userDir', null);
    if (typeof configured === 'string' && configured.trim()) {
      return path.resolve(expandHome(configured));
    }
    return defaultUserSkillsDir();
  }

  _disabledList() {
    const raw = configGet(this.config, 'skills.disabled', []);
    if (!Array.isArray(raw)) return [];
    return raw.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim());
  }

  _isEnabled(key) {
    return !this._disabledList().includes(key);
  }

  _scanDir(dir, origin, source, errors) {
    const out = [];
    if (!dir) return out;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || !loader.NAME_RE.test(ent.name)) continue;
      const skillDir = path.join(dir, ent.name);
      const probe = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(probe)) continue;
      const loaded = loader.loadSkillMetadata(skillDir, { origin, source, folderName: ent.name });
      if (!loaded.ok) {
        errors.push({ source, folder: ent.name, errors: loaded.errors || ['Invalid SKILL.md'] });
        continue;
      }
      const key = `${source}:${ent.name}`;
      out.push({
        dir: skillDir,
        key,
        meta: { ...loaded.meta, key, enabled: this._isEnabled(key) }
      });
    }
    return out;
  }

  _collect() {
    const errors = [];
    const entries = [];
    entries.push(...this._scanDir(this.builtinDir, 'builtin', 'builtin', errors));
    const userDir = this.userDir;
    entries.push(...this._scanDir(userDir, 'user', 'user', errors));
    for (const remote of this._remoteSkills) {
      if (!remote || typeof remote.name !== 'string') continue;
      const source = remote.source || `mcp:${this.mcpSkills ? this.mcpSkills.serverName : 'mcp'}`;
      const key = `${source}:${remote.name}`;
      entries.push({
        dir: null,
        key,
        remote: true,
        meta: {
          ...remote,
          source,
          origin: 'mcp',
          command: remote.command || null,
          allowedTools: Array.isArray(remote.allowedTools) ? remote.allowedTools.slice() : [],
          references: Array.isArray(remote.references) ? remote.references.slice() : [],
          key,
          enabled: this._isEnabled(key)
        }
      });
    }
    errors.push(...this._remoteErrors);

    const byName = new Map();
    for (const entry of entries) {
      const name = entry.meta.name;
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(entry);
    }
    for (const [name, group] of byName.entries()) {
      if (group.length < 2) continue;
      const sources = group.map(e => e.meta.source);
      for (const entry of group) entry.meta.shadowed = true;
      errors.push({
        type: 'shadowed',
        name,
        sources,
        message: `Skill "${name}" is provided by multiple sources (${sources.join(', ')}) and is not silently replaced.`
      });
    }
    const map = new Map();
    for (const entry of entries) map.set(entry.key, entry);
    return { entries: entries.map(e => ({ ...e, meta: { ...e.meta } })), map, errors };
  }

  /** Same-source preference when a plain name matches multiple origins. */
  _resolve(entries, nameOrKey) {
    const key = String(nameOrKey == null ? '' : nameOrKey).trim();
    if (!key) return null;
    const exact = entries.find(e => e.key === key);
    if (exact) return exact;
    const matches = entries.filter(e => e.meta.name === key);
    if (!matches.length) return null;
    for (const origin of ['user', 'builtin', 'mcp']) {
      const hit = matches.find(e => e.meta.origin === origin);
      if (hit) return hit;
    }
    return matches[0];
  }

  async refreshRemote() {
    this._remoteErrors = [];
    if (!this.mcpSkills) {
      this._mcpSupported = false;
      this._remoteSkills = [];
      return { supported: false, skills: [] };
    }
    try {
      const result = await this.mcpSkills.listSkills();
      this._mcpSupported = !!(result && result.supported);
      this._remoteSkills = Array.isArray(result && result.skills) ? result.skills : [];
      return { supported: this._mcpSupported, skills: this._remoteSkills.slice() };
    } catch (error) {
      this._mcpSupported = false;
      this._remoteSkills = [];
      this._remoteErrors.push({ source: 'mcp', errors: [error && error.message ? error.message : String(error)] });
      return { supported: false, skills: [], error: error && error.message ? error.message : String(error) };
    }
  }

  /** Metadata list for the prompt index and UI. Full bodies are not read. */
  async list(opts = {}) {
    // Remote skills refresh automatically unless the caller explicitly skips it;
    // non-supporting or disconnected servers return cleanly without an error.
    if (this.mcpSkills && (!opts || opts.refreshMcp !== false)) await this.refreshRemote();
    const collected = this._collect();
    return {
      skills: collected.entries.map(e => ({ ...e.meta })),
      errors: collected.errors,
      mcpSupported: this.mcpSkills ? !!this._mcpSupported : false
    };
  }

  async getSkill(nameOrKey) {
    if (!this._remoteSkills.length && !this.mcpSkills) {
      // still allow local lookup
    }
    const collected = this._collect();
    const entry = this._resolve(collected.entries, nameOrKey);
    if (!entry) {
      const err = new Error(`Skill not found: ${nameOrKey}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    if (entry.remote) {
      if (!this.mcpSkills) {
        const err = new Error('MCP skills are not available');
        err.code = 'MCP_SKILLS_UNSUPPORTED';
        throw err;
      }
      const full = await this.mcpSkills.getSkill(entry.meta.name);
      return {
        ...entry.meta,
        ...full,
        name: entry.meta.name,
        source: entry.meta.source,
        origin: 'mcp',
        enabled: entry.meta.enabled,
        shadowed: !!entry.meta.shadowed
      };
    }
    const loaded = loader.loadSkillFull(entry.dir, {
      source: entry.meta.source,
      origin: entry.meta.origin,
      folderName: entry.meta.name,
      enabled: entry.meta.enabled
    });
    if (!loaded.ok) {
      const err = new Error(`Invalid skill "${entry.meta.name}": ${(loaded.errors || []).join('; ')}`);
      err.code = 'INVALID_SKILL';
      throw err;
    }
    return { ...loaded.skill, shadowed: !!entry.meta.shadowed };
  }

  async readRef(nameOrKey, ref) {
    const collected = this._collect();
    const entry = this._resolve(collected.entries, nameOrKey);
    if (!entry) {
      const err = new Error(`Skill not found: ${nameOrKey}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    if (entry.remote) {
      if (!this.mcpSkills) {
        const err = new Error('MCP skills are not available');
        err.code = 'MCP_SKILLS_UNSUPPORTED';
        throw err;
      }
      return this.mcpSkills.readRef(entry.meta.name, ref);
    }
    return loader.readReference(entry.dir, ref);
  }

  async toggle(nameOrKey, enabled) {
    if (typeof enabled !== 'boolean') {
      const err = new Error('Skill toggle requires a boolean enabled value');
      err.code = 'INVALID_TOGGLE';
      throw err;
    }
    const collected = this._collect();
    const entry = this._resolve(collected.entries, nameOrKey);
    if (!entry) {
      const err = new Error(`Skill not found: ${nameOrKey}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    const next = new Set(this._disabledList());
    if (enabled) next.delete(entry.key);
    else next.add(entry.key);
    configSet(this.config, 'skills.disabled', [...next].sort());
    return { name: entry.meta.name, enabled };
  }

  _readImportReferencesFromDir(sourceDir, maxRefBytes, maxRefs) {
    const refs = [];
    const root = path.resolve(sourceDir);
    let refsDir = path.join(root, 'references');
    let stat;
    try { stat = fs.lstatSync(refsDir); } catch (error) {
      if (error && error.code === 'ENOENT') return refs;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      const err = new Error('Imported references directory must not be a symbolic link');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (!stat.isDirectory()) {
      const err = new Error('Imported references path is not a directory');
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    const walk = (absDir, relPrefix, depth) => {
      if (depth > 4) return;
      const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.') || ent.name.includes('\u0000')) continue;
        const abs = path.join(absDir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        let st;
        try { st = fs.lstatSync(abs); } catch (_) { continue; }
        if (st.isSymbolicLink()) {
          const err = new Error(`Imported reference must not be a symbolic link: references/${rel}`);
          err.code = 'PATH_TRAVERSAL';
          throw err;
        }
        if (st.isDirectory()) { walk(abs, rel, depth + 1); continue; }
        if (!st.isFile()) continue;
        if (refs.length >= (maxRefs || MAX_IMPORT_REFS)) {
          const err = new Error('Imported skill has too many reference files');
          err.code = 'INVALID_IMPORT';
          throw err;
        }
        if (st.size > (maxRefBytes || loader.MAX_REF_BYTES)) {
          const err = new Error(`Imported reference is too large: references/${rel}`);
          err.code = 'INVALID_IMPORT';
          throw err;
        }
        const safeRel = loader.validateReferencePath(rel);
        refs.push({ ref: safeRel, data: fs.readFileSync(abs) });
      }
    };
    walk(refsDir, '', 0);
    return refs;
  }

  _readImportFromFolder(sourceDir) {
    const dir = path.resolve(String(sourceDir || ''));
    let dirStat;
    try { dirStat = fs.lstatSync(dir); } catch (_) {
      const err = new Error(`Skill folder not found: ${sourceDir}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    if (dirStat.isSymbolicLink()) {
      const err = new Error('Skill import folder must not be a symbolic link');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (!dirStat.isDirectory()) {
      const err = new Error('Skill import path must be a folder containing SKILL.md');
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    const file = path.join(dir, 'SKILL.md');
    let fileStat;
    try { fileStat = fs.lstatSync(file); } catch (_) {
      const err = new Error('Skill folder must contain SKILL.md');
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      const err = new Error('SKILL.md must be a regular file, not a symbolic link');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (fileStat.size > loader.MAX_SKILL_BYTES) {
      const err = new Error('SKILL.md is too large');
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    const raw = fs.readFileSync(file, 'utf8');
    const refs = this._readImportReferencesFromDir(dir, loader.MAX_REF_BYTES, MAX_IMPORT_REFS);
    return { raw, refs };
  }

  _readImportFromZip(zipPath) {
    let buffer;
    try {
      const st = fs.lstatSync(zipPath);
      if (st.isSymbolicLink()) {
        const err = new Error('Skill ZIP must not be a symbolic link');
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      if (!st.isFile()) {
        const err = new Error('Skill ZIP path is not a file');
        err.code = 'INVALID_IMPORT';
        throw err;
      }
      if (st.size > 8 * 1024 * 1024) {
        const err = new Error('Skill ZIP is too large');
        err.code = 'INVALID_IMPORT';
        throw err;
      }
      buffer = fs.readFileSync(zipPath);
    } catch (error) {
      if (error && ['PATH_TRAVERSAL', 'INVALID_IMPORT'].includes(error.code)) throw error;
      const err = new Error(`Cannot read skill ZIP: ${error.message}`);
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    let entries;
    try { entries = archive.readZip(buffer); } catch (error) {
      const err = new Error(`Invalid skill ZIP: ${error.message}`);
      err.code = error && error.code ? error.code : 'INVALID_ZIP';
      throw err;
    }
    const files = [];
    for (const entry of entries) {
      let name = String(entry.name || '').replace(/^\.\//, '');
      if (!name) continue;
      if (name.includes('\\') || name.includes('\u0000') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
        const err = new Error(`Unsafe ZIP entry path: ${entry.name}`);
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      const isDir = name.endsWith('/');
      if (isDir) continue;
      const segments = name.split('/');
      if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
        const err = new Error(`Unsafe ZIP entry path: ${entry.name}`);
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      files.push({ name, data: entry.data });
    }
    let rootPrefix = '';
    const topSkill = files.find(f => f.name === 'SKILL.md');
    if (topSkill) {
      rootPrefix = '';
    } else {
      const candidates = files.filter(f => /^[^/]+\/SKILL\.md$/.test(f.name));
      const tops = [...new Set(candidates.map(f => f.name.split('/')[0]))];
      if (tops.length !== 1) {
        const err = new Error('Skill ZIP must contain SKILL.md at the root or inside one top-level folder');
        err.code = 'INVALID_IMPORT';
        throw err;
      }
      rootPrefix = `${tops[0]}/`;
    }
    let raw = null;
    const refs = [];
    for (const f of files) {
      if (rootPrefix && !f.name.startsWith(rootPrefix)) {
        const err = new Error(`ZIP entry is outside the skill folder: ${f.name}`);
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      const rel = rootPrefix ? f.name.slice(rootPrefix.length) : f.name;
      if (rel === 'SKILL.md') {
        if (raw !== null) {
          const err = new Error('Skill ZIP contains duplicate SKILL.md entries');
          err.code = 'INVALID_IMPORT';
          throw err;
        }
        if (f.data.length > loader.MAX_SKILL_BYTES) {
          const err = new Error('SKILL.md is too large');
          err.code = 'INVALID_IMPORT';
          throw err;
        }
        raw = f.data.toString('utf8');
        continue;
      }
      if (rel.startsWith('references/')) {
        const refRel = rel.slice('references/'.length);
        if (refs.length >= MAX_IMPORT_REFS) {
          const err = new Error('Imported skill has too many reference files');
          err.code = 'INVALID_IMPORT';
          throw err;
        }
        if (f.data.length > loader.MAX_REF_BYTES) {
          const err = new Error(`Imported reference is too large: references/${refRel}`);
          err.code = 'INVALID_IMPORT';
          throw err;
        }
        const safeRel = loader.validateReferencePath(refRel);
        refs.push({ ref: safeRel, data: f.data });
      }
    }
    if (raw === null) {
      const err = new Error('Skill ZIP does not contain SKILL.md');
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    return { raw, refs };
  }

  /** Import a user skill from a folder or .zip containing SKILL.md (+ references/). */
  importSkill(input) {
    const opts = isPlainObject(input) ? input : { path: input };
    const sourcePath = typeof opts.path === 'string' ? opts.path.trim() : '';
    if (!sourcePath) {
      const err = new Error('An import path is required');
      err.code = 'INVALID_IMPORT';
      throw err;
    }
    let source;
    try { source = fs.statSync(sourcePath); } catch (_) {
      const err = new Error(`Import path not found: ${sourcePath}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    const { raw, refs } = source.isDirectory()
      ? this._readImportFromFolder(sourcePath)
      : this._readImportFromZip(sourcePath);
    const parsed = loader.parseSkillText(raw, { folderName: null });
    if (!parsed.ok) {
      const err = new Error(`Invalid SKILL.md: ${parsed.errors.join('; ')}`);
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    const name = parsed.value.name;
    const recheck = loader.parseSkillText(raw, { folderName: name });
    if (!recheck.ok) {
      const err = new Error(`Invalid SKILL.md: ${recheck.errors.join('; ')}`);
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    const userDir = path.resolve(this.userDir);
    const targetDir = path.resolve(userDir, name);
    if (!isSubPath(userDir, targetDir) || path.basename(targetDir) !== name) {
      const err = new Error('Skill path escapes the user skills directory');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    let targetExists = false;
    try {
      const st = fs.lstatSync(targetDir);
      if (st.isSymbolicLink()) {
        const err = new Error('Refusing to import into a symbolic link in the user skills directory');
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      targetExists = true;
    } catch (error) {
      if (error && error.code === 'PATH_TRAVERSAL') throw error;
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (targetExists && opts.overwrite !== true) {
      const err = new Error(`Skill "${name}" already exists; delete it first or overwrite it`);
      err.code = 'SKILL_EXISTS';
      throw err;
    }
    fs.mkdirSync(userDir, { recursive: true });
    const tmpDir = path.join(userDir, `.import-${name}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'SKILL.md'), raw.replace(/\r\n?/g, '\n'), 'utf8');
      for (const item of refs) {
        const dest = path.resolve(tmpDir, 'references', item.ref);
        if (!isSubPath(path.join(tmpDir, 'references'), dest)) {
          const err = new Error('Imported reference path escapes references directory');
          err.code = 'PATH_TRAVERSAL';
          throw err;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, item.data);
      }
      const check = loader.loadSkillMetadata(tmpDir, { origin: 'user', source: 'user', folderName: name });
      if (!check.ok) {
        const err = new Error(`Imported skill failed validation: ${(check.errors || []).join('; ')}`);
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      if (targetExists) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, targetDir);
    } catch (error) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      throw error;
    }
    const loaded = loader.loadSkillMetadata(targetDir, { origin: 'user', source: 'user', folderName: name });
    const key = `user:${name}`;
    return {
      ...loaded.meta,
      key,
      enabled: this._isEnabled(key),
      path: path.join(targetDir, 'SKILL.md'),
      importedReferences: refs.map(r => r.ref).sort()
    };
  }

  /** Build a portable `<skill>.zip` containing SKILL.md and references/. */
  async exportSkill(nameOrKey) {
    const collected = this._collect();
    const entry = this._resolve(collected.entries, nameOrKey);
    if (!entry) {
      const err = new Error(`Skill not found: ${nameOrKey}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    const name = entry.meta.name;
    let raw;
    const refs = [];
    if (entry.remote) {
      if (!this.mcpSkills) {
        const err = new Error('MCP skills are not available');
        err.code = 'MCP_SKILLS_UNSUPPORTED';
        throw err;
      }
      const full = await this.getSkill(entry.key);
      raw = typeof full.raw === 'string' && full.raw.trim()
        ? full.raw
        : loader.serializeSkillMd({
          name: full.name,
          command: full.command,
          description: full.description,
          allowedTools: full.allowedTools,
          readOnly: full.readOnly === true,
          body: full.body || full.content || ''
        });
      for (const ref of Array.isArray(full.references) ? full.references : []) {
        const safeRel = loader.validateReferencePath(ref);
        const out = await this.readRef(entry.key, safeRel);
        refs.push({ ref: safeRel, data: Buffer.from(String(out && out.content != null ? out.content : ''), 'utf8') });
      }
    } else {
      const loaded = loader.loadSkillFull(entry.dir, {
        origin: entry.meta.origin,
        source: entry.meta.source,
        folderName: name,
        enabled: entry.meta.enabled
      });
      if (!loaded.ok) {
        const err = new Error(`Invalid skill "${name}": ${(loaded.errors || []).join('; ')}`);
        err.code = 'INVALID_SKILL';
        throw err;
      }
      raw = loaded.skill.raw;
      const file = path.join(entry.dir, 'SKILL.md');
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) {
        const err = new Error('SKILL.md must not be a symbolic link');
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      raw = fs.readFileSync(file, 'utf8');
      for (const ref of loader.listReferences(entry.dir)) {
        const safeRel = loader.validateReferencePath(ref);
        const out = loader.readReference(entry.dir, safeRel);
        refs.push({ ref: safeRel, data: Buffer.from(out.content, 'utf8') });
      }
    }
    const zipEntries = [{ name: `${name}/SKILL.md`, data: Buffer.from(raw, 'utf8') }];
    for (const ref of refs) zipEntries.push({ name: `${name}/references/${ref.ref}`, data: ref.data });
    let buffer;
    try { buffer = archive.writeZip(zipEntries); } catch (error) {
      const err = new Error(`Could not build skill ZIP: ${error.message}`);
      err.code = 'EXPORT_FAILED';
      throw err;
    }
    return { name, filename: `${name}.zip`, buffer, references: refs.map(r => r.ref).sort() };
  }

  /** Create or replace a user skill in ~/.config/black-mirror/skills/<name>/SKILL.md. */
  saveUserSkill(input) {
    if (!isPlainObject(input)) {
      const err = new Error('Skill input must be an object');
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!loader.NAME_RE.test(name)) {
      const err = new Error('Skill name must match ^[a-z0-9][a-z0-9-]{0,63}$');
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    let raw;
    let fields;
    if (typeof input.raw === 'string' && input.raw.trim()) {
      const parsed = loader.parseSkillText(input.raw, { folderName: name });
      if (!parsed.ok) {
        const err = new Error(`Invalid SKILL.md: ${parsed.errors.join('; ')}`);
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      fields = parsed.value;
      raw = input.raw.replace(/\r\n?/g, '\n');
    } else {
      const description = typeof input.description === 'string' ? input.description.trim() : '';
      if (!description) {
        const err = new Error('Skill description is required');
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      const body = typeof input.body === 'string' ? input.body : '';
      if (!body.trim()) {
        const err = new Error('Skill body is required');
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      if (input.readOnly !== undefined && typeof input.readOnly !== 'boolean') {
        const err = new Error('Skill readOnly flag must be a boolean');
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      if (input.compatibility !== undefined && input.compatibility !== null && typeof input.compatibility !== 'string') {
        const err = new Error('Skill compatibility must be a string');
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      if (input.metadata !== undefined && !isPlainObject(input.metadata)) {
        const err = new Error('Skill metadata must be an object');
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      let allowedTools = [];
      try {
        allowedTools = loader.normalizeAllowedTools(input.allowedTools !== undefined ? input.allowedTools : input['allowed-tools']);
      } catch (error) {
        const err = new Error(error.message);
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      let command = null;
      try {
        command = loader.normalizeCommand(input.command);
      } catch (error) {
        const err = new Error(error.message);
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      raw = loader.serializeSkillMd({
        name,
        description,
        body,
        allowedTools,
        readOnly: input.readOnly === true,
        compatibility: input.compatibility || null,
        metadata: isPlainObject(input.metadata) ? input.metadata : {},
        command
      });
      const reparsed = loader.parseSkillText(raw, { folderName: name });
      if (!reparsed.ok) {
        const err = new Error(`Invalid SKILL.md: ${reparsed.errors.join('; ')}`);
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
      fields = reparsed.value;
    }

    const userDir = this.userDir;
    const targetDir = path.resolve(userDir, name);
    if (!isSubPath(path.resolve(userDir), targetDir) || path.basename(targetDir) !== name) {
      const err = new Error('Skill path escapes the user skills directory');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    try {
      const stat = fs.lstatSync(targetDir);
      if (stat.isSymbolicLink()) {
        const err = new Error('Refusing to write through a symbolic link in the user skills directory');
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
      if (!stat.isDirectory()) {
        const err = new Error(`User skill path exists and is not a directory: ${name}`);
        err.code = 'INVALID_USER_SKILL';
        throw err;
      }
    } catch (error) {
      if (error && (error.code === 'PATH_TRAVERSAL' || error.code === 'INVALID_USER_SKILL')) throw error;
      if (!error || error.code !== 'ENOENT') throw error;
    }
    fs.mkdirSync(targetDir, { recursive: true });
    const targetFile = path.join(targetDir, 'SKILL.md');
    const tmp = path.join(targetDir, `.SKILL.md.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, raw, 'utf8');
      fs.renameSync(tmp, targetFile);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore */ }
      throw error;
    }
    const loaded = loader.loadSkillMetadata(targetDir, { origin: 'user', source: 'user', folderName: name });
    if (!loaded.ok) {
      const err = new Error(`Saved skill failed validation: ${(loaded.errors || []).join('; ')}`);
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    const key = `user:${name}`;
    return {
      ...loaded.meta,
      key,
      enabled: this._isEnabled(key),
      command: fields.command,
      path: targetFile
    };
  }

  deleteUserSkill(name) {
    const skillName = typeof name === 'string' ? name.trim() : '';
    if (!loader.NAME_RE.test(skillName)) {
      const err = new Error('Invalid user skill name');
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    const userDir = path.resolve(this.userDir);
    const targetDir = path.resolve(userDir, skillName);
    if (!isSubPath(userDir, targetDir) || path.basename(targetDir) !== skillName) {
      const err = new Error('Skill path escapes the user skills directory');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    let stat;
    try {
      stat = fs.lstatSync(targetDir);
    } catch (_) {
      const err = new Error(`User skill not found: ${skillName}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const err = new Error('Refusing to delete a symbolic link in the user skills directory');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (!stat.isDirectory()) {
      const err = new Error(`User skill path is not a directory: ${skillName}`);
      err.code = 'INVALID_USER_SKILL';
      throw err;
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    return { deleted: true };
  }
}

/**
 * Read-only workspace AGENTS.md loader.
 *
 * When Agent Mode starts, this checks the active tim-mcp-bridge workspace for a
 * root AGENTS.md using one read-classified MCP tool only and caches the text
 * for system-prompt injection. It never writes to or mutates the workspace.
 */
class WorkspaceAgentsLoader {
  constructor(opts = {}) {
    this.bridge = opts.bridge || null;
    this.config = opts.config || null;
    this.logger = opts.logger || { info() {}, warn() {}, error() {} };
    this.maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_AGENTS_MD_BYTES;
    this.cache = new Map();
  }

  _workspaceRoot(opts = {}) {
    if (typeof opts.workspaceRoot === 'string' && opts.workspaceRoot.trim()) return opts.workspaceRoot.trim();
    if (this.bridge && typeof this.bridge.getStatus === 'function') {
      try {
        const st = this.bridge.getStatus();
        if (st && typeof st.workspaceRoot === 'string' && st.workspaceRoot.trim()) return st.workspaceRoot.trim();
      } catch (_) { /* ignore */ }
    }
    if (this.bridge && this.bridge.config) {
      const configured = configGet(this.bridge.config, 'workspace.root', null);
      if (typeof configured === 'string' && configured.trim()) return configured.trim();
    }
    const configured = configGet(this.config, 'workspace.root', null);
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
    return null;
  }

  _pickReadTool(tools) {
    const list = (Array.isArray(tools) ? tools : []).filter(t => t && typeof t.name === 'string');
    const readOnly = list.filter(tool => BMAgentTools.toolKind(tool) === 'read');
    for (const name of PREFERRED_READ_TOOLS) {
      const hit = readOnly.find(t => t.name.toLowerCase() === name);
      if (hit) return hit;
    }
    return readOnly.find(t => {
      const n = t.name.toLowerCase();
      return /read/.test(n) && /file|text|workspace|document/.test(n) && !/write|edit|delete|create/.test(n);
    }) || null;
  }

  _pathArgKey(tool) {
    const schema = tool && (isPlainObject(tool.inputSchema) ? tool.inputSchema : tool.parameters);
    const props = schema && isPlainObject(schema.properties) ? schema.properties : {};
    for (const key of ['path', 'file_path', 'filePath', 'file']) {
      if (Object.prototype.hasOwnProperty.call(props, key)) return key;
    }
    return 'path';
  }

  clearCache() {
    this.cache.clear();
  }

  async load(opts = {}) {
    const workspaceRoot = this._workspaceRoot(opts);
    const cacheKey = workspaceRoot || '';
    if (!(opts && opts.refresh) && this.cache.has(cacheKey)) {
      return { ...this.cache.get(cacheKey), cached: true };
    }
    const result = await this._fetch(workspaceRoot);
    if (result.found) this.cache.set(cacheKey, result);
    return result;
  }

  async _fetch(workspaceRoot) {
    const base = { found: false, content: '', cached: false, workspaceRoot, source: null, error: null };
    if (!this.bridge || typeof this.bridge.listTools !== 'function' || typeof this.bridge.callTool !== 'function') {
      return { ...base, error: 'MCP bridge client is not available' };
    }
    let listed;
    try {
      listed = await this.bridge.listTools();
    } catch (error) {
      return { ...base, error: `MCP tool discovery failed: ${error && error.message ? error.message : String(error)}` };
    }
    const tools = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.tools) ? listed.tools : []);
    const tool = this._pickReadTool(tools);
    if (!tool) return { ...base, error: 'No read-only file tool is available in the MCP bridge' };
    const argKey = this._pathArgKey(tool);
    let result;
    try {
      result = await this.bridge.callTool(tool.name, { [argKey]: 'AGENTS.md' });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (/not found|no such file|enoent|does not exist|missing/i.test(message)) return base;
      return { ...base, error: `AGENTS.md read failed: ${message}` };
    }
    const isError = !!(result && typeof result === 'object' && result.isError);
    const rawText = extractResultText(result);
    if (isError) {
      if (/not found|no such file|enoent|does not exist|missing/i.test(rawText)) return base;
      return { ...base, error: `AGENTS.md read failed: ${rawText || 'tool error'}` };
    }
    if (typeof rawText !== 'string' || !rawText.length) return base;
    const content = rawText.length > this.maxBytes ? rawText.slice(0, this.maxBytes) : rawText;
    return { found: true, content, cached: false, workspaceRoot, source: tool.name, error: null };
  }
}

module.exports = {
  SkillRegistry,
  WorkspaceAgentsLoader,
  McpSkillsClient,
  defaultUserSkillsDir,
  configGet,
  configSet,
  MAX_AGENTS_MD_BYTES
};
