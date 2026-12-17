'use strict';
/**
 * Agent Skills (`SKILL.md`) parser and progressive-disclosure loader.
 *
 * A skill is a folder `<skill-name>/SKILL.md` with YAML frontmatter and a
 * Markdown body. Optional `references/*` files are loaded strictly on demand.
 *
 * Progressive disclosure:
 *   - loadSkillMetadata() returns only the compact metadata (~100 tokens)
 *     and never retains the Markdown body.
 *   - loadSkillFull() reads the body only when the skill is activated.
 *   - readReference() reads a single file under `references/` with strict
 *     path-traversal protection.
 */
const fs = require('fs');
const path = require('path');
const BMAgentTools = require('../../renderer/js/agenttools');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 512 * 1024;
const MAX_REF_BYTES = 512 * 1024;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_REFERENCES = 100;

class SkillError extends Error {
  constructor(message, code = 'SKILL_ERROR') {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stripInlineComment(text) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text;
}

function splitTopLevel(text, delimiter) {
  const parts = [];
  let quote = null;
  let escaped = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ']' || ch === '}') { depth--; continue; }
    if (ch === delimiter && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseQuoted(text) {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new SkillError(`Invalid double-quoted YAML string: ${text}`);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return null;
}

/** Parse a single YAML scalar (string, boolean, null, number, inline array). */
function parseScalar(rawValue) {
  let text = String(rawValue == null ? '' : rawValue).trim();
  if (!text) return '';
  const quoted = parseQuoted(text);
  if (quoted !== null) return quoted;
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map(item => parseScalar(item.trim()));
  }
  const lower = text.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (lower === 'null' || text === '~') return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text)) {
    const num = Number(text);
    if (Number.isFinite(num)) return num;
  }
  return text;
}

function countIndent(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

/**
 * Parse the YAML frontmatter block and return `{ ok, data, body, raw, error }`.
 * Supports the YAML subset used by SKILL.md files: top-level key/value pairs,
 * nested maps (e.g. metadata), block scalars (`|`, `>`), inline arrays and
 * quoted strings. No external dependencies and no code evaluation.
 */
function parseFrontmatter(raw) {
  const text = String(raw == null ? '' : raw);
  if (text.includes('\u0000')) {
    return { ok: false, data: null, body: '', error: 'SKILL.md contains a NUL byte' };
  }
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 0 || lines[0].trim() !== '---') {
    return { ok: false, data: null, body: '', error: 'SKILL.md must start with a YAML frontmatter block (---)' };
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') { closeIndex = i; break; }
  }
  if (closeIndex < 0) {
    return { ok: false, data: null, body: '', error: 'YAML frontmatter is not closed with ---' };
  }
  const data = {};
  const yamlLines = lines.slice(1, closeIndex);
  let i = 0;
  while (i < yamlLines.length) {
    const line = yamlLines[i];
    if (!line.trim() || /^\s*#/.test(line)) { i++; continue; }
    if (/^\s/.test(line)) {
      return { ok: false, data: null, body: '', error: `Unexpected indentation at frontmatter line ${i + 2}` };
    }
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*)|\s*)$/.exec(line);
    if (!match) {
      return { ok: false, data: null, body: '', error: `Invalid frontmatter syntax at line ${i + 2}: ${line}` };
    }
    const key = match[1];
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      return { ok: false, data: null, body: '', error: `Duplicate frontmatter key "${key}" at line ${i + 2}` };
    }
    let valueRaw = match[2] === undefined ? '' : match[2];
    valueRaw = stripInlineComment(valueRaw).trim();
    i++;

    if (/^[|>][+-]?$/.test(valueRaw)) {
      const style = valueRaw[0];
      const chomp = valueRaw.slice(1);
      const collected = [];
      let indent = null;
      while (i < yamlLines.length) {
        const next = yamlLines[i];
        if (!next.trim()) {
          collected.push('');
          i++;
          continue;
        }
        const ind = countIndent(next);
        if (ind === 0) break;
        if (indent === null) indent = ind;
        collected.push(next.slice(Math.min(ind, indent)));
        i++;
      }
      while (collected.length && collected[collected.length - 1] === '') collected.pop();
      let value = style === '|'
        ? collected.join('\n')
        : collected.reduce((acc, cur, idx) => {
          if (idx === 0) return cur;
          if (cur === '') return acc + '\n';
          return acc + (/[\n]$/.test(acc) ? '' : ' ') + cur;
        }, '');
      if (chomp !== '-' && collected.length) value += '\n';
      data[key] = value;
      continue;
    }

    if (valueRaw === '') {
      const childLines = [];
      while (i < yamlLines.length) {
        const next = yamlLines[i];
        if (!next.trim()) { i++; continue; }
        if (countIndent(next) === 0) break;
        childLines.push(next);
        i++;
      }
      if (childLines.length === 0) {
        data[key] = '';
        continue;
      }
      const firstTrimmed = childLines[0].trim();
      if (/^-\s+/.test(firstTrimmed)) {
        const arr = [];
        let okList = true;
        for (const child of childLines) {
          const trimmed = child.trim();
          if (trimmed.startsWith('#')) continue;
          if (!/^-\s+\S/.test(trimmed)) { okList = false; break; }
          const rest = stripInlineComment(trimmed.replace(/^-\s+/, '')).trim();
          try { arr.push(parseScalar(rest)); } catch (_) { okList = false; break; }
        }
        if (!okList) {
          return { ok: false, data: null, body: '', error: `Invalid YAML list for "${key}" at frontmatter line ${i + 1}` };
        }
        data[key] = arr;
        continue;
      }
      const map = {};
      let okMap = true;
      for (const child of childLines) {
        const trimmed = child.trim();
        if (trimmed.startsWith('#')) continue;
        const childMatch = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*)|\s*)$/.exec(trimmed);
        if (!childMatch) { okMap = false; break; }
        const childKey = childMatch[1];
        const childVal = stripInlineComment(childMatch[2] || '').trim();
        map[childKey] = parseScalar(childVal);
      }
      if (!okMap) {
        return { ok: false, data: null, body: '', error: `Invalid nested mapping for "${key}" at frontmatter line ${i + 1}` };
      }
      data[key] = map;
      continue;
    }

    try {
      data[key] = parseScalar(valueRaw);
    } catch (error) {
      return { ok: false, data: null, body: '', error: error.message };
    }
  }
  const body = lines.slice(closeIndex + 1).join('\n').replace(/^\n/, '');
  return { ok: true, data, body, error: null };
}

function normalizeAllowedTools(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value
      .map(item => String(item == null ? '' : item).trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    return trimmed.split(/[\s,]+/).map(item => item.trim()).filter(Boolean);
  }
  throw new SkillError('"allowed-tools" must be a list or a comma/space separated string');
}

function normalizeCommand(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new SkillError('"command" must be a string');
  const trimmed = value.trim().replace(/^\/+/, '');
  if (!trimmed) return null;
  if (!NAME_RE.test(trimmed)) {
    throw new SkillError('"command" must match ^[a-z0-9][a-z0-9-]{0,63}$');
  }
  return trimmed;
}

function isReadOnlyPattern(pattern) {
  const p = String(pattern == null ? '' : pattern).trim();
  if (!p) return false;
  const wildcardIdx = p.search(/[*?]/);
  if (wildcardIdx < 0) return BMAgentTools.toolKind(p) === 'read';
  const literal = p.slice(0, wildcardIdx);
  if (!literal) return false;
  const tokens = literal
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!tokens.length) return false;
  const hasRead = tokens.some(t => BMAgentTools.READ_WORDS.has(t));
  const hasMutating = tokens.some(t => BMAgentTools.WRITE_WORDS.has(t) || BMAgentTools.EXEC_WORDS.has(t));
  return hasRead && !hasMutating;
}

function inferReadOnly(data, allowedTools) {
  if (data && data.readOnly === true) return true;
  if (Array.isArray(allowedTools) && allowedTools.length > 0) {
    return allowedTools.every(isReadOnlyPattern);
  }
  return false;
}

/** Validate parsed frontmatter against the SKILL.md contract. */
function validateFrontmatter(data, folderName) {
  const errors = [];
  if (!isPlainObject(data)) {
    return { ok: false, errors: ['Frontmatter must be a mapping'], value: null };
  }
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name) errors.push('Frontmatter field "name" is required');
  else if (!NAME_RE.test(name)) errors.push('Frontmatter field "name" must match ^[a-z0-9][a-z0-9-]{0,63}$');
  else if (folderName && name !== folderName) {
    errors.push(`Frontmatter name "${name}" does not match folder name "${folderName}"`);
  }

  const description = typeof data.description === 'string' ? data.description.trim() : '';
  if (!description) errors.push('Frontmatter field "description" is required');
  else if (description.length > MAX_DESCRIPTION_CHARS) {
    errors.push(`Frontmatter field "description" must be at most ${MAX_DESCRIPTION_CHARS} characters`);
  }

  let allowedTools = [];
  try {
    allowedTools = normalizeAllowedTools(data['allowed-tools']);
  } catch (error) {
    errors.push(error.message);
  }

  if (data.readOnly !== undefined && typeof data.readOnly !== 'boolean') {
    errors.push('Frontmatter field "readOnly" must be a boolean');
  }
  let command = null;
  try {
    command = normalizeCommand(data.command);
  } catch (error) {
    errors.push(error.message);
  }
  if (data.metadata !== undefined && !isPlainObject(data.metadata)) {
    errors.push('Frontmatter field "metadata" must be a mapping');
  }
  if (data.compatibility !== undefined && typeof data.compatibility !== 'string') {
    errors.push('Frontmatter field "compatibility" must be a string');
  }

  if (errors.length) return { ok: false, errors, value: null };
  return {
    ok: true,
    errors: [],
    value: {
      name,
      command,
      description,
      allowedTools,
      readOnly: inferReadOnly(data, allowedTools),
      metadata: isPlainObject(data.metadata) ? { ...data.metadata } : {},
      compatibility: typeof data.compatibility === 'string' ? data.compatibility : null
    }
  };
}

function parseSkillText(raw, opts = {}) {
  const parsed = parseFrontmatter(raw);
  if (!parsed.ok) return { ok: false, errors: [parsed.error], data: null, body: '' };
  const folderName = opts.folderName || null;
  const validated = validateFrontmatter(parsed.data, folderName);
  if (!validated.ok) return { ok: false, errors: validated.errors, data: parsed.data, body: parsed.body };
  return { ok: true, errors: [], data: parsed.data, body: parsed.body, value: validated.value };
}

function buildMetadata(value, opts = {}) {
  return {
    name: value.name,
    command: value.command,
    description: value.description,
    allowedTools: value.allowedTools.slice(),
    readOnly: !!value.readOnly,
    source: opts.source || 'builtin',
    origin: opts.origin || 'builtin',
    enabled: opts.enabled !== false,
    references: Array.isArray(opts.references) ? opts.references.slice() : []
  };
}

/**
 * Read only the compact metadata of `<skillDir>/SKILL.md`.
 * Returns `{ ok, meta, errors }`. The Markdown body is discarded.
 */
function loadSkillMetadata(skillDir, opts = {}) {
  const dir = path.resolve(String(skillDir || ''));
  const folderName = opts.folderName || path.basename(dir);
  const file = path.join(dir, 'SKILL.md');
  let raw;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      return { ok: false, meta: null, errors: ['SKILL.md must not be a symbolic link'] };
    }
    if (!stat.isFile()) return { ok: false, meta: null, errors: ['SKILL.md is not a regular file'] };
    if (stat.size > MAX_SKILL_BYTES) return { ok: false, meta: null, errors: ['SKILL.md is too large'] };
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, meta: null, errors: ['SKILL.md not found'] };
    return { ok: false, meta: null, errors: [`Cannot read SKILL.md: ${error.message}`] };
  }
  const parsed = parseSkillText(raw, { folderName });
  if (!parsed.ok) return { ok: false, meta: null, errors: parsed.errors };
  // The body from parseSkillText is intentionally dropped here.
  const meta = buildMetadata(parsed.value, {
    source: opts.source,
    origin: opts.origin,
    enabled: opts.enabled,
    references: listReferences(dir)
  });
  return { ok: true, meta, errors: [] };
}

/** Read the full skill (metadata + body + raw text) only when activated. */
function loadSkillFull(skillDir, opts = {}) {
  const dir = path.resolve(String(skillDir || ''));
  const folderName = opts.folderName || path.basename(dir);
  const file = path.join(dir, 'SKILL.md');
  let raw;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      return { ok: false, skill: null, errors: ['SKILL.md must not be a symbolic link'] };
    }
    if (!stat.isFile()) return { ok: false, skill: null, errors: ['SKILL.md is not a regular file'] };
    if (stat.size > MAX_SKILL_BYTES) return { ok: false, skill: null, errors: ['SKILL.md is too large'] };
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, skill: null, errors: ['SKILL.md not found'] };
    return { ok: false, skill: null, errors: [`Cannot read SKILL.md: ${error.message}`] };
  }
  const parsed = parseSkillText(raw, { folderName });
  if (!parsed.ok) return { ok: false, skill: null, errors: parsed.errors };
  const meta = buildMetadata(parsed.value, {
    source: opts.source,
    origin: opts.origin,
    enabled: opts.enabled,
    references: listReferences(dir)
  });
  return {
    ok: true,
    errors: [],
    skill: {
      ...meta,
      body: parsed.body,
      raw,
      frontmatter: { ...parsed.data },
      metadata: parsed.value.metadata,
      compatibility: parsed.value.compatibility
    }
  };
}

function validateReferencePath(ref) {
  if (typeof ref !== 'string') throw new SkillError('Reference path must be a string', 'INVALID_REFERENCE');
  const raw = ref;
  if (!raw || raw.length > 256) throw new SkillError('Reference path is empty or too long', 'INVALID_REFERENCE');
  if (raw.includes('\u0000')) throw new SkillError('Reference path contains a NUL byte', 'INVALID_REFERENCE');
  if (raw.includes('\\')) throw new SkillError('Reference path must use forward slashes', 'INVALID_REFERENCE');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new SkillError('Reference path must be relative', 'INVALID_REFERENCE');
  }
  const segments = raw.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new SkillError('Reference path traversal is not allowed', 'PATH_TRAVERSAL');
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new SkillError('Reference path contains control characters', 'INVALID_REFERENCE');
  }
  return segments.join('/');
}

function isSubPath(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** Read a single `references/<file>` strictly on demand with traversal guards. */
function readReference(skillDir, ref) {
  const safeRef = validateReferencePath(ref);
  const dir = path.resolve(String(skillDir || ''));
  const referencesDir = path.join(dir, 'references');
  let realRoot;
  try {
    realRoot = fs.realpathSync(referencesDir);
    if (!fs.statSync(realRoot).isDirectory()) {
      throw new SkillError('Skill references path is not a directory', 'INVALID_REFERENCE');
    }
  } catch (error) {
    if (error instanceof SkillError) throw error;
    throw new SkillError('Skill has no references directory', 'REFERENCE_NOT_FOUND');
  }
  const candidate = path.resolve(referencesDir, safeRef);
  if (!isSubPath(path.resolve(referencesDir), candidate)) {
    throw new SkillError('Reference path escapes the skill references directory', 'PATH_TRAVERSAL');
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch (_) {
    throw new SkillError(`Reference not found: ${safeRef}`, 'REFERENCE_NOT_FOUND');
  }
  if (!isSubPath(realRoot, realTarget)) {
    throw new SkillError('Reference path escapes the skill references directory through a symlink', 'PATH_TRAVERSAL');
  }
  let stat;
  try { stat = fs.statSync(realTarget); } catch (_) {
    throw new SkillError(`Reference not found: ${safeRef}`, 'REFERENCE_NOT_FOUND');
  }
  if (!stat.isFile()) throw new SkillError(`Reference is not a file: ${safeRef}`, 'REFERENCE_NOT_FOUND');
  if (stat.size > MAX_REF_BYTES) throw new SkillError('Reference file is too large', 'REFERENCE_TOO_LARGE');
  let content;
  try { content = fs.readFileSync(realTarget, 'utf8'); } catch (error) {
    throw new SkillError(`Cannot read reference: ${error.message}`, 'REFERENCE_ERROR');
  }
  return { ref: safeRef, content };
}

/** List relative reference paths under `references/` without reading contents. */
function listReferences(skillDir) {
  const dir = path.resolve(String(skillDir || ''));
  const referencesDir = path.join(dir, 'references');
  const out = [];
  function walk(absDir, relPrefix, depth) {
    if (depth > 4 || out.length >= MAX_REFERENCES) return;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= MAX_REFERENCES) return;
      if (!ent.name || ent.name.startsWith('.') || ent.name.includes('\u0000')) continue;
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) { walk(abs, rel, depth + 1); continue; }
      if (ent.isFile()) out.push(rel);
    }
  }
  walk(referencesDir, '', 0);
  return out;
}

function yamlQuote(value) {
  return JSON.stringify(String(value));
}

/** Serialize a user skill back to a validated SKILL.md document. */
function serializeSkillMd(input = {}) {
  const name = String(input.name == null ? '' : input.name).trim();
  const description = String(input.description == null ? '' : input.description).trim();
  const body = String(input.body == null ? '' : input.body).replace(/\r\n?/g, '\n');
  let allowedTools = [];
  try { allowedTools = normalizeAllowedTools(input.allowedTools !== undefined ? input.allowedTools : input['allowed-tools']); }
  catch (_) { allowedTools = []; }
  let command = null;
  try { command = normalizeCommand(input.command); } catch (_) { command = null; }
  const lines = ['---', `name: ${yamlQuote(name)}`];
  if (command) lines.push(`command: /${command}`);
  lines.push(`description: ${yamlQuote(description)}`);
  if (allowedTools.length) {
    lines.push('allowed-tools:');
    for (const tool of allowedTools) lines.push(`  - ${yamlQuote(tool)}`);
  }
  if (input.readOnly === true) lines.push('readOnly: true');
  if (typeof input.compatibility === 'string' && input.compatibility.trim()) {
    lines.push(`compatibility: ${yamlQuote(input.compatibility.trim())}`);
  }
  if (isPlainObject(input.metadata) && Object.keys(input.metadata).length) {
    lines.push('metadata:');
    for (const [key, value] of Object.entries(input.metadata)) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) continue;
      lines.push(`  ${key}: ${typeof value === 'string' ? yamlQuote(value) : JSON.stringify(value)}`);
    }
  }
  lines.push('---', '');
  return lines.join('\n') + body.replace(/^\n/, '');
}

module.exports = {
  NAME_RE,
  MAX_SKILL_BYTES,
  MAX_REF_BYTES,
  SkillError,
  parseFrontmatter,
  parseScalar,
  parseSkillText,
  validateFrontmatter,
  normalizeAllowedTools,
  normalizeCommand,
  inferReadOnly,
  isReadOnlyPattern,
  loadSkillMetadata,
  loadSkillFull,
  readReference,
  listReferences,
  validateReferencePath,
  serializeSkillMd
};
