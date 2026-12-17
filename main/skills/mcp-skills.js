'use strict';
/**
 * SEP-2640 (`io.modelcontextprotocol/skills`) MCP skills client.
 *
 * A connected MCP server that advertises the extension can expose skills via
 * `skills/list`, `skills/get` and `resources/read`. Every payload is verified
 * against the returned manifest (SHA-256 digest and UTF-8 byte size) before
 * it is accepted. Servers that do not advertise the extension — or that do
 * not implement the methods — fall back cleanly to "no remote skills".
 *
 * This module is a pure client. It never spawns, stops or reconfigures any
 * MCP server, and tests use mocked request functions only.
 */
const crypto = require('crypto');
const { NAME_RE, validateReferencePath } = require('./loader');

const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';

class McpSkillsError extends Error {
  constructor(message, code = 'MCP_SKILLS_ERROR') {
    super(message);
    this.name = 'McpSkillsError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isMethodNotFound(error) {
  if (!error) return false;
  if (Number(error.code) === -32601) return true;
  return /method not found|not implemented/i.test(String(error.message || ''));
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Normalize `sha256:<hex>`, `sha256=<hex>`, `sha256-<base64>` or plain hex. */
function normalizeDigest(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;
  if (/^sha256[-:]/i.test(value)) {
    const rest = value.slice(7);
    if (/^[A-Fa-f0-9]{64}$/.test(rest)) return rest.toLowerCase();
    try {
      const decoded = Buffer.from(rest, 'base64');
      if (decoded.length === 32) return decoded.toString('hex');
    } catch (_) { /* fall through */ }
    return null;
  }
  if (/^[A-Fa-f0-9]{64}$/.test(value)) return value.toLowerCase();
  return null;
}

function normalizeByteSize(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

function extractManifestDigest(manifest) {
  if (!isPlainObject(manifest)) return { digest: null, bytes: null };
  const rawDigest = manifest.sha256 !== undefined ? manifest.sha256
    : (manifest.digest !== undefined ? manifest.digest
      : (manifest.hash !== undefined ? manifest.hash : manifest.integrity));
  const rawBytes = manifest.bytes !== undefined ? manifest.bytes
    : (manifest.size !== undefined ? manifest.size
      : (manifest.byteSize !== undefined ? manifest.byteSize : manifest.contentLength));
  return { digest: normalizeDigest(rawDigest), bytes: normalizeByteSize(rawBytes), hasDigestField: rawDigest !== undefined && rawDigest !== null && rawDigest !== '' };
}

function verifyPayload(buffer, manifest, label) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(String(buffer == null ? '' : buffer), 'utf8');
  if (!isPlainObject(manifest)) {
    throw new McpSkillsError(`Manifest verification failed for ${label}: manifest is missing`, 'MANIFEST_MISSING');
  }
  const { digest, bytes, hasDigestField } = extractManifestDigest(manifest);
  if (!hasDigestField) {
    throw new McpSkillsError(`Manifest verification failed for ${label}: manifest has no SHA-256 digest`, 'MANIFEST_INVALID');
  }
  if (!digest) {
    throw new McpSkillsError(`Manifest verification failed for ${label}: SHA-256 digest is malformed`, 'MANIFEST_INVALID');
  }
  const actual = sha256Hex(buffer);
  if (actual !== digest) {
    throw new McpSkillsError(
      `Manifest verification failed for ${label}: SHA-256 digest mismatch (expected ${digest}, got ${actual})`,
      'MANIFEST_MISMATCH'
    );
  }
  if (bytes !== null && bytes !== buffer.length) {
    throw new McpSkillsError(
      `Manifest verification failed for ${label}: byte size mismatch (expected ${bytes}, got ${buffer.length})`,
      'MANIFEST_SIZE_MISMATCH'
    );
  }
  return buffer.toString('utf8');
}

function extractResourceBuffer(result) {
  if (result == null) return null;
  if (typeof result === 'string') return { buffer: Buffer.from(result, 'utf8'), mimeType: null, uri: null };
  const list = Array.isArray(result.contents) ? result.contents
    : (Array.isArray(result.content) ? result.content : null);
  if (list) {
    for (const item of list) {
      if (!item) continue;
      if (typeof item === 'string') return { buffer: Buffer.from(item, 'utf8'), mimeType: null, uri: null };
      if (typeof item.text === 'string') return { buffer: Buffer.from(item.text, 'utf8'), mimeType: item.mimeType || null, uri: item.uri || null };
      if (typeof item.blob === 'string') {
        return { buffer: Buffer.from(item.blob, 'base64'), mimeType: item.mimeType || null, uri: item.uri || null };
      }
    }
  }
  if (typeof result.text === 'string') return { buffer: Buffer.from(result.text, 'utf8'), mimeType: null, uri: result.uri || null };
  if (typeof result.blob === 'string') return { buffer: Buffer.from(result.blob, 'base64'), mimeType: null, uri: result.uri || null };
  if (typeof result.body === 'string') return { buffer: Buffer.from(result.body, 'utf8'), mimeType: null, uri: null };
  if (typeof result.content === 'string') return { buffer: Buffer.from(result.content, 'utf8'), mimeType: null, uri: null };
  return null;
}

function normalizeAllowedTools(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.trim().split(/[\s,]+/).filter(Boolean);
  return [];
}

function normalizeCommand(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^\/+/, '');
  return trimmed && NAME_RE.test(trimmed) ? trimmed : null;
}

function normalizeRefKey(ref) {
  const raw = String(ref == null ? '' : ref).trim().replace(/^\.\//, '');
  if (raw.startsWith('references/')) return raw.slice('references/'.length);
  return raw;
}

class McpSkillsClient {
  /**
   * @param {object} opts
   * @param {string} [opts.serverName]
   * @param {Function} [opts.request] async (method, params) => result
   * @param {object|Function} [opts.capabilities] server capabilities or getter
   * @param {object} [opts.client] raw MCP client (fallback for request/capabilities)
   * @param {object} [opts.logger]
   */
  constructor(opts = {}) {
    this.serverName = opts.serverName || 'mcp';
    this.request = typeof opts.request === 'function' ? opts.request : null;
    this.capabilities = opts.capabilities !== undefined ? opts.capabilities : null;
    this.client = opts.client || null;
    this.logger = opts.logger || { info() {}, warn() {}, error() {} };
    this.lastError = null;
    this._manifests = new Map();
    this._resources = new Map();
  }

  /** Build a client over an existing McpBridgeClient (never writes to the server). */
  static fromBridge(bridge, opts = {}) {
    const serverName = opts.serverName || 'tim-mcp-bridge';
    const rawClient = () => (bridge && bridge._client ? bridge._client : null);
    const capabilities = () => {
      const c = rawClient();
      if (!c) return null;
      try {
        if (typeof c.getServerCapabilities === 'function') return c.getServerCapabilities();
        if (typeof c.getCapabilities === 'function') return c.getCapabilities();
        return c.serverCapabilities || null;
      } catch (_) { return null; }
    };
    const request = async (method, params) => {
      const c = rawClient();
      if (!c) throw new McpSkillsError('MCP bridge is not connected', 'MCP_SKILLS_UNSUPPORTED');
      if (bridge && typeof bridge.request === 'function') return bridge.request(method, params);
      if (typeof c.request !== 'function') {
        const err = new Error('MCP client does not support raw protocol requests');
        err.code = -32601;
        throw err;
      }
      try {
        return await c.request({ method, params });
      } catch (error) {
        if (error && /invalid params|expected|method.*string/i.test(String(error.message || ''))) {
          return await c.request(method, params);
        }
        throw error;
      }
    };
    return new McpSkillsClient({ serverName, request, capabilities, logger: opts.logger });
  }

  _capabilities() {
    let caps = this.capabilities;
    if (typeof caps === 'function') {
      try { caps = caps(); } catch (_) { caps = null; }
    }
    if (!caps && this.client) {
      const c = this.client;
      try {
        if (typeof c.getServerCapabilities === 'function') caps = c.getServerCapabilities();
        else if (typeof c.getCapabilities === 'function') caps = c.getCapabilities();
        else caps = c.serverCapabilities || null;
      } catch (_) { caps = null; }
    }
    return isPlainObject(caps) ? caps : null;
  }

  /** True when the connected server advertises `io.modelcontextprotocol/skills`. */
  supportsExtension() {
    const caps = this._capabilities();
    if (!caps) return false;
    if (isPlainObject(caps.extensions) && caps.extensions[SKILLS_EXTENSION] !== undefined) return true;
    if (isPlainObject(caps.experimental) && caps.experimental[SKILLS_EXTENSION] !== undefined) return true;
    if (caps[SKILLS_EXTENSION] !== undefined) return true;
    const nested = isPlainObject(caps.capabilities) ? caps.capabilities : null;
    if (nested) {
      if (isPlainObject(nested.extensions) && nested.extensions[SKILLS_EXTENSION] !== undefined) return true;
      if (nested[SKILLS_EXTENSION] !== undefined) return true;
    }
    return false;
  }

  async _call(method, params) {
    if (this.request) return this.request(method, params);
    if (this.client) {
      if (typeof this.client.request === 'function') return this.client.request({ method, params });
      if (typeof this.client.callMethod === 'function') return this.client.callMethod(method, params);
    }
    const err = new Error('No MCP request transport is configured');
    err.code = -32601;
    throw err;
  }

  async listSkills() {
    this.lastError = null;
    if (!this.supportsExtension()) return { supported: false, skills: [] };
    let result;
    try {
      result = await this._call('skills/list', {});
    } catch (error) {
      if (isMethodNotFound(error)) return { supported: false, skills: [] };
      throw error;
    }
    const rawSkills = Array.isArray(result) ? result
      : (result && Array.isArray(result.skills) ? result.skills : []);
    const skills = [];
    for (const item of rawSkills) {
      if (!isPlainObject(item)) continue;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!NAME_RE.test(name)) continue;
      const description = typeof item.description === 'string' ? item.description.trim() : '';
      const manifest = item.manifest || item.integrity || (item.sha256 || item.digest ? item : null);
      if (manifest) this._manifests.set(name, manifest);
      const resources = new Map();
      const rawResources = item.resources !== undefined ? item.resources : item.references;
      if (Array.isArray(rawResources)) {
        for (const res of rawResources) {
          if (!isPlainObject(res)) continue;
          const ref = res.path || res.ref || res.name;
          if (typeof ref !== 'string' || !ref.trim()) continue;
          resources.set(normalizeRefKey(ref), {
            uri: res.uri || res.resourceUri || null,
            manifest: res.manifest || res.integrity || res
          });
        }
      } else if (isPlainObject(rawResources)) {
        for (const [ref, res] of Object.entries(rawResources)) {
          if (!isPlainObject(res)) continue;
          resources.set(normalizeRefKey(ref), {
            uri: res.uri || res.resourceUri || null,
            manifest: res.manifest || res.integrity || res
          });
        }
      }
      this._resources.set(name, resources);
      const references = [...resources.keys()].sort();
      skills.push({
        name,
        command: normalizeCommand(item.command),
        description,
        allowedTools: normalizeAllowedTools(item.allowedTools !== undefined ? item.allowedTools : item['allowed-tools']),
        readOnly: item.readOnly === true,
        source: `mcp:${this.serverName}`,
        origin: 'mcp',
        enabled: true,
        references
      });
    }
    return { supported: true, skills };
  }

  async _readResourceVerified(uri, manifest, label) {
    const result = await this._call('resources/read', { uri });
    const extracted = extractResourceBuffer(result);
    if (!extracted) {
      throw new McpSkillsError(`resources/read returned no content for ${label}`, 'MCP_SKILLS_BAD_RESPONSE');
    }
    const content = verifyPayload(extracted.buffer, manifest, label);
    return { content, mimeType: extracted.mimeType, uri: extracted.uri || uri };
  }

  /**
   * Fetch one skill body (`skills/get`, with `resources/read` fallback for
   * URI-based manifests). Every payload is verified against its manifest.
   */
  async getSkill(name) {
    const skillName = String(name == null ? '' : name).trim();
    if (!NAME_RE.test(skillName)) throw new McpSkillsError('Invalid skill name', 'INVALID_SKILL_NAME');
    let result;
    try {
      result = await this._call('skills/get', { name: skillName });
    } catch (error) {
      if (isMethodNotFound(error)) throw new McpSkillsError('MCP server does not implement skills/get', 'MCP_SKILLS_UNSUPPORTED');
      throw error;
    }
    const payload = isPlainObject(result) && isPlainObject(result.skill) ? result.skill : (isPlainObject(result) ? result : {});
    const manifest = payload.manifest || payload.integrity || result.manifest || result.integrity
      || (payload.sha256 || payload.digest || payload.bytes || payload.size ? payload : null)
      || this._manifests.get(skillName);
    let body = null;
    if (typeof payload.content === 'string') body = verifyPayload(Buffer.from(payload.content, 'utf8'), manifest, `skill ${skillName}`);
    else if (typeof payload.body === 'string') body = verifyPayload(Buffer.from(payload.body, 'utf8'), manifest, `skill ${skillName}`);
    else if (typeof result.content === 'string' && !Array.isArray(result.content)) {
      body = verifyPayload(Buffer.from(result.content, 'utf8'), manifest, `skill ${skillName}`);
    }
    if (body === null) {
      const uri = payload.uri || payload.resourceUri || result.uri || result.resourceUri;
      if (!uri) {
        throw new McpSkillsError(`skills/get returned no content for ${skillName}`, 'MCP_SKILLS_BAD_RESPONSE');
      }
      const fetched = await this._readResourceVerified(uri, manifest, `skill ${skillName}`);
      body = fetched.content;
    }
    const resources = this._resources.get(skillName) || new Map();
    return {
      name: skillName,
      command: normalizeCommand(payload.command),
      description: typeof payload.description === 'string' ? payload.description.trim() : '',
      allowedTools: normalizeAllowedTools(payload.allowedTools !== undefined ? payload.allowedTools : payload['allowed-tools']),
      readOnly: payload.readOnly === true,
      source: `mcp:${this.serverName}`,
      origin: 'mcp',
      enabled: true,
      references: [...resources.keys()].sort(),
      body,
      raw: body,
      frontmatter: null,
      content: body
    };
  }

  /** Read `references/<ref>` for a remote skill through `resources/read`. */
  async readRef(name, ref) {
    const skillName = String(name == null ? '' : name).trim();
    if (!NAME_RE.test(skillName)) throw new McpSkillsError('Invalid skill name', 'INVALID_SKILL_NAME');
    const safeRef = validateReferencePath(ref);
    const resources = this._resources.get(skillName);
    if (!resources) {
      await this.listSkills();
    }
    const map = this._resources.get(skillName) || new Map();
    const entry = map.get(normalizeRefKey(safeRef));
    if (!entry || !entry.uri) {
      throw new McpSkillsError(`MCP skill manifest does not list reference "${safeRef}"`, 'REFERENCE_NOT_FOUND');
    }
    const fetched = await this._readResourceVerified(entry.uri, entry.manifest, `skill ${skillName} reference ${safeRef}`);
    return { ref: safeRef, content: fetched.content };
  }
}

module.exports = {
  SKILLS_EXTENSION,
  McpSkillsClient,
  McpSkillsError,
  normalizeDigest,
  verifyPayload,
  sha256Hex,
  isMethodNotFound
};
