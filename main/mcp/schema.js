'use strict';
/**
 * MCP → OpenAI tool schema translation.
 *
 * MCP servers publish JSON Schema for tool inputs. llama.cpp's Jinja tool
 * templates accept a practical subset of JSON Schema, so unsupported keywords
 * are removed here instead of being sent to the engine. The original MCP tool
 * name is kept in the client's name map; this module only produces the
 * OpenAI-compatible function name.
 */

const BMAgentTools = require('../../renderer/js/agenttools');

const MAX_TOOL_NAME = 64;

const KEEP_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'additionalProperties',
  'enum',
  'const',
  'description',
  'anyOf',
  'oneOf',
  'allOf',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'format'
]);

const KEEP_FORMATS = new Set([
  'date-time',
  'date',
  'time',
  'email',
  'uri',
  'uuid'
]);

const READ_WORDS = BMAgentTools.READ_WORDS;
const EXEC_WORDS = BMAgentTools.EXEC_WORDS;
const WRITE_WORDS = BMAgentTools.WRITE_WORDS;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Classify a tool as read, write or exec for UI safety badges.
 * MCP annotations win when present; destructive tools are never read-only.
 * Unknown tools are treated as mutating (write).
 */
function toolKind(toolOrName, description = '', annotations = {}) {
  return BMAgentTools.toolKind(toolOrName, description, annotations);
}

function classifyTool(toolOrName, description = '', annotations = {}) {
  return BMAgentTools.classifyTool(toolOrName, description, annotations);
}

/** Make a name that OpenAI/llama.cpp accepts, while staying readable. */
function sanitizeToolName(name) {
  return BMAgentTools.sanitizeToolName(name).slice(0, MAX_TOOL_NAME);
}

function sanitizeType(type) {
  if (typeof type === 'string') return type;
  if (!Array.isArray(type)) return null;
  const types = type.filter(t => typeof t === 'string' && t !== 'null');
  if (!types.length) return 'null';
  if (types.length === 1) return types[0];
  return null;
}

/**
 * Recursively keep only JSON Schema keywords llama.cpp handles well.
 * Unknown/unsupported keywords are dropped; malformed values are ignored.
 */
function sanitizeSchema(schema, depth = 0) {
  if (!isPlainObject(schema) || depth > 20) return { type: 'object', properties: {} };

  const out = {};
  const type = sanitizeType(schema.type);
  if (type) out.type = type;

  if (isPlainObject(schema.properties)) {
    const props = {};
    for (const [key, value] of Object.entries(schema.properties)) {
      if (!key) continue;
      props[key] = sanitizeSchema(value, depth + 1);
    }
    out.properties = props;
  }

  if (Array.isArray(schema.required)) {
    const required = schema.required.filter(v => typeof v === 'string' && v);
    if (required.length) out.required = [...new Set(required)];
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      const items = schema.items.map(item => sanitizeSchema(item, depth + 1));
      out.items = items.length === 1 ? items[0] : { anyOf: items };
    } else if (isPlainObject(schema.items)) {
      out.items = sanitizeSchema(schema.items, depth + 1);
    }
  }

  if (typeof schema.additionalProperties === 'boolean') {
    out.additionalProperties = schema.additionalProperties;
  } else if (isPlainObject(schema.additionalProperties)) {
    out.additionalProperties = sanitizeSchema(schema.additionalProperties, depth + 1);
  }

  if (Array.isArray(schema.enum)) {
    const values = schema.enum.filter(v => v === null || ['string', 'number', 'boolean'].includes(typeof v));
    if (values.length) out.enum = values;
  }
  if (schema.const !== undefined && (schema.const === null || ['string', 'number', 'boolean'].includes(typeof schema.const))) {
    out.const = schema.const;
  }

  if (typeof schema.description === 'string' && schema.description.trim()) {
    out.description = schema.description.trim();
  }

  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[key])) {
      const list = schema[key].map(item => sanitizeSchema(item, depth + 1));
      if (list.length) out[key] = list;
    }
  }

  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (typeof schema[key] === 'number' && Number.isFinite(schema[key])) out[key] = schema[key];
  }

  if (typeof schema.pattern === 'string' && schema.pattern) out.pattern = schema.pattern;
  if (typeof schema.format === 'string' && KEEP_FORMATS.has(schema.format)) out.format = schema.format;

  // A property with only unsupported keywords becomes an unconstrained value.
  if (!Object.keys(out).length) return {};
  return out;
}

/** Convert one MCP tool entry into an OpenAI function tool. */
function mcpToolToOpenAI(tool) {
  const t = isPlainObject(tool) ? tool : {};
  const name = sanitizeToolName(t.name);
  const description = typeof t.description === 'string' ? t.description : '';
  let parameters = t.inputSchema;
  if (!isPlainObject(parameters)) parameters = t.parameters;
  if (!isPlainObject(parameters)) parameters = { type: 'object', properties: {} };
  const clean = sanitizeSchema(parameters);
  if (clean.type !== 'object') {
    clean.type = 'object';
    if (!isPlainObject(clean.properties)) clean.properties = {};
  }
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: clean
    }
  };
}

/** Convert an MCP tools/list array into an OpenAI tools array. */
function translateTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.filter(t => isPlainObject(t) && t.name).map(mcpToolToOpenAI);
}

module.exports = {
  MAX_TOOL_NAME,
  KEEP_KEYWORDS,
  sanitizeToolName,
  sanitizeSchema,
  mcpToolToOpenAI,
  translateTools,
  toolKind,
  classifyTool,
  filterMcpTools: BMAgentTools.filterMcpTools,
  normalizePolicy: BMAgentTools.normalizePolicy,
  policyBlocksWrites: BMAgentTools.policyBlocksWrites
};
