'use strict';
/**
 * Agent Skill runtime helpers (renderer + Node tests).
 *
 * Progressive disclosure:
 *   - Skill metadata (name, command, description, allowedTools, readOnly) is
 *     small enough to keep in every Agent Mode prompt.
 *   - A full SKILL.md body is injected ONLY when that skill is active.
 *   - References resolve strictly inside the active skill's folder.
 *
 * Tool allowlist:
 *   - Glob patterns (`*`) and exact names are supported (case-insensitive).
 *   - `readOnly: true` always restricts tools to read-classified tools, even
 *     if `allowedTools` is missing or too broad.
 */
const BMSkillRuntime = (() => {
  const BM = (typeof BMAgentTools !== 'undefined')
    ? BMAgentTools
    : (typeof require === 'function' ? (() => {
      try { return require('./agenttools'); } catch (_) { return null; }
    })() : null);

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeAllowedTools(raw) {
    if (raw == null) return null;
    let list = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (/^\[.*\]$/.test(trimmed)) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) list = parsed;
        } catch (_) { /* fall back to splitting */ }
      }
      if (typeof list === 'string') list = trimmed.replace(/^\[|\]$/g, '').split(/[,\s]+/);
    }
    if (!Array.isArray(list)) return null;
    const out = list
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
    return out.length ? [...new Set(out)] : null;
  }

  function normalizeCommand(raw) {
    if (raw == null) return null;
    const s = String(raw).trim().replace(/^\/+/, '').trim().toLowerCase();
    return s || null;
  }

  function normalizeSkillMeta(raw = {}) {
    const src = isPlainObject(raw) ? raw : {};
    const name = typeof src.name === 'string' ? src.name.trim() : '';
    const command = normalizeCommand(src.command !== undefined ? src.command : (src.slash || src['slash-command']));
    const description = typeof src.description === 'string' ? src.description.replace(/\s+/g, ' ').trim() : '';
    const allowedTools = normalizeAllowedTools(
      src.allowedTools !== undefined ? src.allowedTools : (src['allowed-tools'] !== undefined ? src['allowed-tools'] : src.allowed_tools)
    );
    const readOnly = src.readOnly === true || src['read-only'] === true || src.read_only === true
      || (src.readOnly !== false && src.readOnly === 'true');
    const origin = typeof src.origin === 'string' && src.origin
      ? src.origin
      : (typeof src.source === 'string' && src.source.startsWith('mcp:') ? 'mcp'
        : (typeof src.source === 'string' && (src.source === 'builtin' || src.source === 'user') ? src.source : 'user'));
    const source = typeof src.source === 'string' && src.source ? src.source : origin;
    const references = Array.isArray(src.references)
      ? src.references.map(r => String(r)).filter(Boolean)
      : [];
    return {
      ...src,
      name,
      command,
      description,
      allowedTools,
      readOnly,
      origin,
      source,
      enabled: src.enabled === false ? false : true,
      references
    };
  }

  function skillCommandOf(skill) {
    if (!skill || typeof skill !== 'object') return null;
    return normalizeCommand(skill.command) || normalizeCommand(skill.name);
  }

  function findSkillForCommand(skills, command) {
    const token = normalizeCommand(command);
    if (!token) return null;
    const list = Array.isArray(skills) ? skills : [];
    const enabled = list.filter(s => s && s.enabled !== false);
    for (const raw of enabled) {
      const skill = normalizeSkillMeta(raw);
      if (skill.command && skill.command === token) return skill;
    }
    for (const raw of enabled) {
      const skill = normalizeSkillMeta(raw);
      if (skill.name && skill.name.toLowerCase() === token) return skill;
    }
    return null;
  }

  /**
   * Parse a leading `/skill-name task` (or `/command task`).
   * Unknown commands are not stripped: the text is returned unchanged.
   */
  function parseSkillCommand(text, skills) {
    const raw = String(text == null ? '' : text);
    const m = raw.match(/^\s*\/([A-Za-z0-9][A-Za-z0-9_-]*)(?=\s|$)([\s\S]*)$/);
    if (!m) return { matched: false, skill: null, command: null, task: raw };
    const command = m[1].toLowerCase();
    const skill = findSkillForCommand(skills, command);
    if (!skill) return { matched: false, skill: null, command: null, task: raw };
    const task = m[2].replace(/^\s+/, '');
    return { matched: true, skill, command, task };
  }

  /** Compact, metadata-only index of enabled skills for the system prompt. */
  function buildSkillsIndex(skills) {
    const list = Array.isArray(skills) ? skills : [];
    const lines = [];
    const seen = new Set();
    for (const raw of list) {
      if (!raw || raw.enabled === false) continue;
      const skill = normalizeSkillMeta(raw);
      if (!skill.name || seen.has(skill.name)) continue;
      seen.add(skill.name);
      const label = skill.command ? `${skill.name} (/${skill.command})` : skill.name;
      const desc = skill.description ? skill.description.slice(0, 240) : '';
      lines.push(`- ${label}${desc ? ': ' + desc : ''}`);
    }
    return lines.join('\n');
  }

  function globToRegExp(pattern) {
    const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i');
  }

  function globMatch(pattern, name) {
    const p = String(pattern == null ? '' : pattern).trim();
    const n = String(name == null ? '' : name).trim();
    if (!p || !n) return false;
    if (p === '*') return true;
    if (!p.includes('*') && !p.includes('?')) return p.toLowerCase() === n.toLowerCase();
    return globToRegExp(p).test(n);
  }

  function toolKindOf(toolName, toolOrDescription) {
    let description = '';
    let annotations = {};
    if (typeof toolOrDescription === 'string') description = toolOrDescription;
    else if (isPlainObject(toolOrDescription)) {
      description = typeof toolOrDescription.description === 'string'
        ? toolOrDescription.description
        : (isPlainObject(toolOrDescription.function) && typeof toolOrDescription.function.description === 'string'
          ? toolOrDescription.function.description : '');
      if (isPlainObject(toolOrDescription.annotations)) annotations = toolOrDescription.annotations;
      else if (isPlainObject(toolOrDescription.function) && isPlainObject(toolOrDescription.function.annotations)) annotations = toolOrDescription.function.annotations;
    }
    if (BM && typeof BM.toolKind === 'function') return BM.toolKind(toolName, description, annotations);
    return 'write';
  }

  function allowedToolsOf(skill) {
    if (!skill || typeof skill !== 'object') return null;
    return normalizeAllowedTools(
      skill.allowedTools !== undefined ? skill.allowedTools : (skill['allowed-tools'] !== undefined ? skill['allowed-tools'] : skill.allowed_tools)
    );
  }

  function skillIsReadOnly(skill) {
    if (!skill || typeof skill !== 'object') return false;
    return skill.readOnly === true || skill['read-only'] === true || skill.read_only === true;
  }

  /** True when `toolName` is allowed under the skill's allowlist/read-only flag. */
  function toolAllowedBySkill(toolName, skill, toolOrDescription) {
    if (!skill) return true;
    const name = String(toolName == null ? '' : toolName).trim();
    if (!name) return false;
    const readOnly = skillIsReadOnly(skill);
    const kind = toolKindOf(name, toolOrDescription);
    if (readOnly && kind !== 'read') return false;
    const allowed = allowedToolsOf(skill);
    if (!allowed || !allowed.length) return true;
    return allowed.some(pattern => globMatch(pattern, name));
  }

  function filterToolsForSkill(openAITools, skill) {
    const list = Array.isArray(openAITools) ? openAITools : [];
    if (!skill) return list.slice();
    return list.filter(tool => {
      if (!tool || typeof tool !== 'object') return false;
      const fn = isPlainObject(tool.function) ? tool.function : tool;
      const name = fn.name || tool.name || '';
      return toolAllowedBySkill(name, skill, tool);
    });
  }

  function skillBlockedError(toolName, skill) {
    const skillName = skill && skill.name ? skill.name : 'active skill';
    const command = skill ? skillCommandOf(skill) : null;
    const label = command ? `/${command} (${skillName})` : skillName;
    const readOnly = skillIsReadOnly(skill);
    const message = readOnly
      ? `Skill ${label} is read-only and blocked tool "${toolName}".`
      : `Skill ${label} allowlist blocked tool "${toolName}".`;
    const err = new Error(message);
    err.code = 'SKILL_TOOL_BLOCKED';
    err.structured = {
      code: 'SKILL_TOOL_BLOCKED',
      message,
      skill: skillName,
      command,
      readOnly,
      tool: String(toolName || '')
    };
    return err;
  }

  function assertToolAllowedForSkill(toolName, skill, toolOrDescription) {
    if (!skill) return true;
    if (toolAllowedBySkill(toolName, skill, toolOrDescription)) return true;
    throw skillBlockedError(toolName, skill);
  }

  /**
   * Validate a reference request against the active skill folder.
   * Only `references/<relative file>` is accepted; traversal and absolute
   * paths are rejected.
   */
  function resolveReferenceRequest(skill, argsOrPath) {
    let raw = '';
    if (typeof argsOrPath === 'string') raw = argsOrPath;
    else if (isPlainObject(argsOrPath)) {
      const pick = argsOrPath.ref !== undefined ? argsOrPath.ref
        : (argsOrPath.reference !== undefined ? argsOrPath.reference
          : (argsOrPath.path !== undefined ? argsOrPath.path
            : (argsOrPath.file !== undefined ? argsOrPath.file : argsOrPath.file_path)));
      raw = typeof pick === 'string' ? pick : '';
    }
    const fail = (code, message) => {
      const err = new Error(message);
      err.code = code;
      err.structured = { code, message, skill: skill && skill.name ? skill.name : null, request: raw };
      return err;
    };
    const text = String(raw == null ? '' : raw).trim();
    if (!text) throw fail('SKILL_REF_INVALID', 'A skill reference path is required.');
    if (text.includes('\u0000')) throw fail('SKILL_REF_TRAVERSAL', 'Skill reference contains a NUL byte.');
    if (/\\/.test(text)) throw fail('SKILL_REF_TRAVERSAL', 'Skill reference must use forward slashes inside references/.');
    if (/^[A-Za-z]:/.test(text) || text.startsWith('/') || text.startsWith('~')) {
      throw fail('SKILL_REF_TRAVERSAL', 'Absolute skill reference paths are not allowed.');
    }
    const normalized = text.replace(/^\.\//, '');
    let rel = normalized;
    if (/^references(?:\/|$)/.test(rel)) rel = rel.slice('references'.length).replace(/^\/+/, '');
    if (!rel) throw fail('SKILL_REF_INVALID', 'A skill reference file name is required.');
    const parts = rel.split('/');
    if (parts.some(p => p === '..' || p === '.' || p === '')) {
      throw fail('SKILL_REF_TRAVERSAL', 'Skill reference path traversal is not allowed.');
    }
    if (parts.some(p => /[\u0000-\u001f\u007f]/.test(p))) {
      throw fail('SKILL_REF_INVALID', 'Skill reference contains a control character.');
    }
    return { ref: `references/${parts.join('/')}`, file: parts.join('/'), name: skill && skill.name ? skill.name : null };
  }

  const LOAD_SKILL_TOOL_NAME = 'load_skill';

  /** Synthetic read-only meta tool: lets the model load an enabled skill body. */
  function buildLoadSkillTool() {
    return {
      type: 'function',
      function: {
        name: LOAD_SKILL_TOOL_NAME,
        description: 'Load the full instructions for an enabled agent skill by its name or /command. Call this when the task matches a skill description before doing the work.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Skill name or /command, for example tdd-builder or /build' }
          },
          required: ['name'],
          additionalProperties: false
        }
      }
    };
  }

  function buildSkillBodySection(skill) {
    if (!skill || typeof skill !== 'object') return '';
    const name = skill.name || 'skill';
    const command = skillCommandOf(skill);
    const body = typeof skill.body === 'string'
      ? skill.body
      : (typeof skill.content === 'string' ? skill.content : (typeof skill.raw === 'string' ? skill.raw : ''));
    if (!body.trim()) return '';
    const constraints = [];
    if (skillIsReadOnly(skill)) {
      constraints.push('This skill is READ-ONLY. Use only read/list/search tools. Never call write, edit, patch, delete, or shell/command tools.');
    }
    const allowed = allowedToolsOf(skill);
    if (allowed && allowed.length) constraints.push(`Allowed tools for this skill: ${allowed.join(', ')}.`);
    if (Array.isArray(skill.references) && skill.references.length) {
      constraints.push(`Reference files (load on demand from references/): ${skill.references.join(', ')}.`);
    }
    const header = `## Active skill: ${name}${command ? ` (/${command})` : ''}`;
    const lines = [header];
    if (constraints.length) lines.push(constraints.join('\n'));
    lines.push('--- skill begin ---');
    lines.push(body.trim());
    lines.push('--- skill end ---');
    return lines.join('\n');
  }

  /**
   * Build the Agent Mode prompt with progressive disclosure:
   * compact enabled-skills index + cached workspace AGENTS.md, and the full
   * body only for the active skill.
   */
  function buildProgressivePrompt(opts = {}) {
    const o = isPlainObject(opts) ? opts : {};
    const tools = Array.isArray(o.tools) ? o.tools : [];
    const basePrompt = o.basePrompt || '';
    const skillsIndex = typeof o.skillsIndex === 'string'
      ? o.skillsIndex
      : (Array.isArray(o.skills) ? buildSkillsIndex(o.skills) : '');
    const promptOpts = {
      localToolNames: o.localToolNames,
      toolKinds: o.toolKinds,
      skills: o.skills,
      skillsIndex,
      agentsMd: typeof o.agentsMd === 'string' ? o.agentsMd : (o.agentsMd && typeof o.agentsMd.content === 'string' ? o.agentsMd.content : ''),
      activeSkill: o.activeSkill || null
    };
    if (BM && typeof BM.buildAgentSystemPrompt === 'function') {
      return BM.buildAgentSystemPrompt(tools, basePrompt, promptOpts);
    }
    const parts = [];
    if (String(basePrompt).trim()) parts.push(String(basePrompt).trim());
    parts.push('Use only the tools registered for this session. Never call a tool that is not in the registered list.');
    const toolLines = tools.map(t => {
      const fn = isPlainObject(t.function) ? t.function : t;
      return `- ${fn.name}${fn.description ? ': ' + fn.description : ''}`;
    });
    parts.push(toolLines.length ? `Available tools:\n${toolLines.join('\n')}` : 'Available tools: none.');
    if (skillsIndex.trim()) parts.push(`Available agent skills (invoke with /command or select a skill):\n${skillsIndex.trim()}`);
    if (promptOpts.agentsMd.trim()) parts.push(`Workspace AGENTS.md (cached, read-only):\n${promptOpts.agentsMd.trim()}`);
    const body = buildSkillBodySection(promptOpts.activeSkill);
    if (body) parts.push(body);
    return parts.join('\n\n');
  }

  return {
    normalizeSkillMeta,
    normalizeAllowedTools,
    normalizeCommand,
    skillCommandOf,
    findSkillForCommand,
    parseSkillCommand,
    buildSkillsIndex,
    globMatch,
    toolKindOf,
    skillIsReadOnly,
    allowedToolsOf,
    toolAllowedBySkill,
    filterToolsForSkill,
    skillBlockedError,
    assertToolAllowedForSkill,
    resolveReferenceRequest,
    LOAD_SKILL_TOOL_NAME,
    buildLoadSkillTool,
    buildSkillBodySection,
    buildProgressivePrompt
  };
})();

if (typeof window !== 'undefined') window.BMSkillRuntime = BMSkillRuntime;
if (typeof module !== 'undefined' && module.exports) module.exports = BMSkillRuntime;
