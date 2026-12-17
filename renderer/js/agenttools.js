'use strict';
/**
 * Shared Agent Mode tool helpers (renderer + Node main process + tests).
 *
 * One source of truth for:
 *   - tool classification (read / write / exec) from annotations and names
 *   - client-side filtering of MCP write tools blocked by server policy
 *   - merging local workspace tools ahead of MCP tools
 *   - fail-fast when a writable session has no writable tools
 *   - building the system prompt from the exact live tool schema
 */
const BMAgentTools = (() => {
  const READ_WORDS = new Set([
    'read', 'list', 'search', 'find', 'get', 'stat', 'tree', 'grep', 'open',
    'view', 'show', 'inspect', 'fetch', 'query', 'glob', 'ls', 'cat', 'head',
    'tail', 'describe', 'info', 'status', 'health', 'capabilities', 'capability',
    'telemetry', 'explore', 'outline', 'map', 'scan', 'audit', 'probe', 'diff',
    'log', 'logs', 'versions', 'version', 'check', 'detect', 'survey', 'list'
  ]);
  const EXEC_WORDS = new Set([
    'run', 'exec', 'execute', 'shell', 'command', 'bash', 'sh', 'terminal',
    'spawn', 'kill', 'chmod', 'chown', 'sudo', 'process', 'start', 'stop',
    'restart', 'launch', 'terminate', 'click', 'type', 'delegate', 'submit',
    'cancel'
  ]);
  const WRITE_WORDS = new Set([
    'write', 'edit', 'create', 'delete', 'remove', 'move', 'rename', 'mkdir',
    'rmdir', 'patch', 'append', 'update', 'save', 'copy', 'cp', 'mv', 'rm',
    'touch', 'apply', 'install', 'uninstall', 'upload', 'download', 'overwrite',
    'upsert', 'replace', 'stage', 'commit', 'stash', 'build', 'lint', 'format',
    'compile', 'set', 'put', 'post', 'send', 'push'
  ]);

  const WRITABLE_SESSION_KINDS = new Set(['coding', 'build', 'autonomous', 'agentic']);

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function tokensFor(name, description) {
    return `${name || ''} ${description || ''}`
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }

  function toolAnnotations(tool) {
    if (!isPlainObject(tool)) return {};
    const ann = isPlainObject(tool.annotations) ? tool.annotations : {};
    return ann;
  }

  function flagValue(ann, camel, snake) {
    if (ann[camel] !== undefined) return ann[camel];
    if (ann[snake] !== undefined) return ann[snake];
    return undefined;
  }

  /** Classify a tool as read, write or exec. MCP annotations win over names. */
  function toolKind(toolOrName, description = '', annotations = {}) {
    let name = toolOrName;
    let desc = description;
    let hints = annotations;
    if (isPlainObject(toolOrName)) {
      const fn = isPlainObject(toolOrName.function) ? toolOrName.function : null;
      name = toolOrName.name || (fn && fn.name) || '';
      desc = toolOrName.description || (fn && fn.description) || '';
      hints = toolOrName.annotations || annotations;
    }
    const ann = isPlainObject(hints) ? hints : {};
    const destructive = flagValue(ann, 'destructiveHint', 'destructive_hint');
    const readOnly = flagValue(ann, 'readOnlyHint', 'read_only_hint');
    const tokens = tokensFor(name, desc);
    const inferredExec = tokens.some(t => EXEC_WORDS.has(t));
    const inferredWrite = tokens.some(t => WRITE_WORDS.has(t));
    const inferredRead = tokens.some(t => READ_WORDS.has(t));

    if (destructive === true) return inferredExec ? 'exec' : 'write';
    if (readOnly === true) return 'read';
    if (readOnly === false) return inferredExec ? 'exec' : 'write';
    if (inferredExec) return 'exec';
    if (inferredWrite) return 'write';
    if (inferredRead) return 'read';
    return 'write'; // unknown tools are treated as potentially mutating
  }

  function classifyTool(toolOrName, description = '', annotations = {}) {
    return toolKind(toolOrName, description, annotations) === 'read' ? 'read' : 'write/exec';
  }

  function normalizePolicy(raw) {
    if (!isPlainObject(raw)) {
      return { readOnly: null, writeAllow: null, workspaceRoot: null, readOnlyTools: [], writeTools: [], killSwitch: false };
    }
    const pick = (...keys) => {
      for (const key of keys) {
        if (raw[key] !== undefined && raw[key] !== null) return raw[key];
      }
      return undefined;
    };
    let readOnly = pick('read_only_mode', 'readOnlyMode', 'read_only', 'readOnly');
    if (readOnly === undefined && typeof raw.mode === 'string') {
      const mode = raw.mode.toLowerCase();
      if (mode.includes('read') && mode.includes('only')) readOnly = true;
      else if (mode === 'readwrite' || mode === 'write' || mode === 'writable') readOnly = false;
    }
    if (typeof readOnly === 'string') {
      if (/^(true|1|yes|on)$/i.test(readOnly.trim())) readOnly = true;
      else if (/^(false|0|no|off)$/i.test(readOnly.trim())) readOnly = false;
      else readOnly = null;
    }
    if (typeof readOnly !== 'boolean') readOnly = null;

    let writeAllow = pick('write_allow', 'writeAllow', 'allowed_write_paths', 'write_paths');
    if (typeof writeAllow === 'string') writeAllow = writeAllow.trim() ? [writeAllow.trim()] : [];
    if (writeAllow !== undefined && !Array.isArray(writeAllow)) writeAllow = null;
    if (writeAllow === undefined) writeAllow = null;
    if (Array.isArray(writeAllow)) writeAllow = writeAllow.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());

    const workspaceRootRaw = pick('workspace_root', 'workspaceRoot', 'active_workspace', 'activeWorkspace', 'project_root', 'projectRoot');
    const workspaceRoot = typeof workspaceRootRaw === 'string' && workspaceRootRaw.trim() ? workspaceRootRaw.trim() : null;

    const listOfStrings = value => (Array.isArray(value) ? value.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : []);
    const readOnlyTools = listOfStrings(pick('read_only_tools', 'readOnlyTools'));
    const writeTools = listOfStrings(pick('write_tools', 'writeTools'));
    const killSwitch = pick('kill_switch', 'killSwitch') === true;

    return { readOnly, writeAllow, workspaceRoot, readOnlyTools, writeTools, killSwitch };
  }

  function normalizePathLike(value) {
    let s = String(value == null ? '' : value).trim();
    if (!s) return '';
    s = s.replace(/\\/g, '/');
    const driveMatch = /^[A-Za-z]:/.exec(s);
    const drive = driveMatch ? driveMatch[0].toLowerCase() : '';
    const rest = drive ? s.slice(2) : s;
    const absolute = drive ? true : rest.startsWith('/');
    const parts = [];
    for (const part of rest.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
        else if (!absolute) parts.push('..');
      } else {
        parts.push(part);
      }
    }
    return (drive || '') + (absolute ? '/' : '') + parts.join('/');
  }

  function isPathInside(child, parent) {
    const c = normalizePathLike(child);
    const p = normalizePathLike(parent);
    if (!c || !p) return false;
    if (c === p) return true;
    return c.startsWith(p.endsWith('/') ? p : p + '/');
  }

  function isWorkspaceAllowed(policy, workspaceRoot) {
    const writeAllow = policy && Array.isArray(policy.writeAllow) ? policy.writeAllow : null;
    if (!writeAllow) return true;
    const active = normalizePathLike(workspaceRoot || (policy && policy.workspaceRoot) || '');
    if (!active) return false;
    const policyRoot = policy && policy.workspaceRoot ? normalizePathLike(policy.workspaceRoot) : '';
    for (const entryRaw of writeAllow) {
      const entry = String(entryRaw || '').trim();
      if (!entry) continue;
      if (entry === '*' || entry === '**') return true;
      const normalized = normalizePathLike(entry);
      const looksAbsolute = /^(?:[A-Za-z]:|\/)/.test(entry) || entry.startsWith('~');
      if (looksAbsolute) {
        if (entry.startsWith('~')) {
          // '~' cannot be expanded in the renderer; compare path segments only.
          const tail = normalized.replace(/^\/?~\/?/, '');
          if (tail && (active === tail || active.endsWith('/' + tail) || active.includes('/' + tail + '/'))) return true;
          continue;
        }
        if (isPathInside(active, normalized)) return true;
      } else {
        const resolved = policyRoot ? normalizePathLike(`${policyRoot}/${normalized}`) : normalized;
        if (isPathInside(active, resolved)) return true;
        if (active === normalized || active.endsWith('/' + normalized) || active.includes('/' + normalized + '/')) return true;
      }
    }
    return false;
  }

  function policyBlocksWrites(policy, workspaceRoot) {
    if (!policy) return false;
    if (policy.killSwitch === true) return true;
    if (policy.readOnly === true) return true;
    if (policy.writeAllow !== null && policy.writeAllow !== undefined) {
      return !isWorkspaceAllowed(policy, workspaceRoot);
    }
    return false;
  }

  function policyBlockReason(policy, workspaceRoot) {
    if (!policyBlocksWrites(policy, workspaceRoot)) return null;
    if (policy.killSwitch === true) return 'the MCP server kill switch is on';
    if (policy.readOnly === true) return 'the MCP server is in read-only mode';
    return 'writes are not allowed for the active workspace';
  }

  function toolNameOf(tool) {
    if (!isPlainObject(tool)) return '';
    if (isPlainObject(tool.function) && typeof tool.function.name === 'string') return tool.function.name.trim();
    return typeof tool.name === 'string' ? tool.name.trim() : '';
  }

  function toolDescriptionOf(tool) {
    if (!isPlainObject(tool)) return '';
    if (isPlainObject(tool.function) && typeof tool.function.description === 'string') return tool.function.description;
    return typeof tool.description === 'string' ? tool.description : '';
  }

  /** True when the tool changes state or executes something. */
  function isMutatingTool(tool, policy = null) {
    const name = toolNameOf(tool);
    const ann = toolAnnotations(tool);
    if (flagValue(ann, 'destructiveHint', 'destructive_hint') === true) return true;
    if (flagValue(ann, 'readOnlyHint', 'read_only_hint') === true) return false;
    if (policy && policy.writeTools.includes(name)) return true;
    if (policy && policy.readOnlyTools.includes(name)) return false;
    return toolKind(tool) !== 'read';
  }

  function sanitizeToolName(name) {
    let out = String(name == null ? '' : name)
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!out) out = 'tool';
    if (!/^[A-Za-z_]/.test(out)) out = 'tool_' + out;
    return out.slice(0, 64);
  }

  /** Convert raw MCP tools or OpenAI tools to OpenAI function definitions. */
  function toOpenAITools(tools) {
    return (Array.isArray(tools) ? tools : []).map(tool => {
      if (!tool || typeof tool !== 'object') return null;
      if (tool.type === 'function' && isPlainObject(tool.function)) {
        const name = sanitizeToolName(tool.function.name);
        const parameters = isPlainObject(tool.function.parameters)
          ? tool.function.parameters
          : { type: 'object', properties: {} };
        return {
          type: 'function',
          function: {
            name,
            description: typeof tool.function.description === 'string' ? tool.function.description : '',
            parameters
          }
        };
      }
      const name = sanitizeToolName(tool.name);
      if (!name || name === 'tool') return null;
      const parameters = isPlainObject(tool.inputSchema)
        ? tool.inputSchema
        : (isPlainObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} });
      return {
        type: 'function',
        function: {
          name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters
        }
      };
    }).filter(Boolean);
  }

  /**
   * Remove mutating MCP tools when the server policy blocks writes for the
   * active workspace. Read/search tools stay intact. Annotations win over
   * names; policy tool lists win over unknown names.
   */
  function filterMcpTools(tools, opts = {}) {
    const list = Array.isArray(tools) ? tools.filter(t => t && typeof t === 'object') : [];
    const rawPolicy = Object.prototype.hasOwnProperty.call(opts, 'policy') ? opts.policy : opts;
    const policy = normalizePolicy(rawPolicy);
    const workspaceRoot = opts.workspaceRoot || policy.workspaceRoot || null;
    const writesBlocked = policyBlocksWrites(policy, workspaceRoot);
    const reason = policyBlockReason(policy, workspaceRoot);
    if (!writesBlocked) {
      return { tools: list.slice(), blocked: [], blockedTools: [], policy, writesBlocked: false, workspaceRoot, reason: null };
    }
    const kept = [];
    const blocked = [];
    for (const tool of list) {
      const name = toolNameOf(tool);
      if (!name) continue;
      if (isMutatingTool(tool, policy)) {
        blocked.push({
          name,
          sanitized: sanitizeToolName(name),
          reason: reason || 'writes are blocked by the MCP server policy'
        });
      } else {
        kept.push(tool);
      }
    }
    return { tools: kept, blocked, blockedTools: blocked, policy, writesBlocked: true, workspaceRoot, reason };
  }

  function isWritableSession(kind) {
    return WRITABLE_SESSION_KINDS.has(String(kind || '').toLowerCase());
  }

  function makeWriteUnavailableError(details = {}) {
    const availableTools = Array.isArray(details.availableTools) ? details.availableTools.slice() : [];
    const blockedTools = Array.isArray(details.blockedTools) ? details.blockedTools.slice() : [];
    const cause = details.cause ? `${String(details.cause).trim()} ` : '';
    const message = `No writable tools are available for this coding session. ${cause}Local workspace tools are not registered and every MCP write/execute tool is blocked or read-only. Nothing was sent to the model.`;
    const err = new Error(message);
    err.code = 'NO_WRITABLE_TOOLS';
    err.structured = {
      code: 'NO_WRITABLE_TOOLS',
      message,
      availableTools,
      blockedTools,
      workspaceRoot: details.workspaceRoot || null,
      sessionKind: details.sessionKind || null,
      cause: details.cause ? String(details.cause) : null
    };
    return err;
  }

  /** Fail fast when a writable session has no write or exec tool. */
  function requireWritableTools(tools = [], opts = {}) {
    const list = Array.isArray(tools) ? tools : [];
    const preclassified = opts.toolKinds && typeof opts.toolKinds === 'object' ? opts.toolKinds : null;
    const kinds = { read: 0, write: 0, exec: 0 };
    const names = [];
    for (const tool of list) {
      const name = toolNameOf(tool);
      if (!name) continue;
      names.push(name);
      const mapped = preclassified && typeof preclassified[name] === 'string' ? preclassified[name] : null;
      const kind = mapped && kinds[mapped] != null ? mapped : toolKind(tool);
      if (kinds[kind] != null) kinds[kind]++;
    }
    const writableCount = kinds.write + kinds.exec;
    if (writableCount > 0) {
      return { ok: true, kinds, writableCount, availableTools: names };
    }
    throw makeWriteUnavailableError({
      availableTools: names,
      blockedTools: opts.blockedTools || [],
      workspaceRoot: opts.workspaceRoot || null,
      sessionKind: opts.sessionKind || null,
      cause: opts.cause || null
    });
  }

  /**
   * Merge local workspace tools and MCP tools into one session schema.
   * Local tools come first; duplicates keep the local definition. MCP write
   * tools blocked by policy are filtered out. Throws NO_WRITABLE_TOOLS when a
   * writable session ends up with zero writable tools.
   */
  function mergeSessionTools(opts = {}) {
    const localRaw = Array.isArray(opts.localTools) ? opts.localTools : [];
    const mcpRaw = Array.isArray(opts.mcpTools) ? opts.mcpTools : [];
    const policy = normalizePolicy(opts.policy);
    const workspaceRoot = opts.workspaceRoot || null;
    const filtered = filterMcpTools(mcpRaw, { policy, workspaceRoot });
    const kindByName = new Map();
    if (opts.toolKinds && typeof opts.toolKinds === 'object') {
      for (const [name, kind] of Object.entries(opts.toolKinds)) {
        if (typeof kind === 'string' && ['read', 'write', 'exec'].includes(kind)) kindByName.set(name, kind);
      }
    }
    const localTools = toOpenAITools(localRaw);
    for (const raw of localRaw) {
      const name = sanitizeToolName(toolNameOf(raw));
      if (name && name !== 'tool') kindByName.set(name, toolKind(raw));
    }
    const mcpTools = toOpenAITools(filtered.tools);
    for (const raw of filtered.tools) {
      const name = sanitizeToolName(toolNameOf(raw));
      if (name && name !== 'tool') kindByName.set(name, toolKind(raw));
    }
    const tools = [];
    const localNames = [];
    const mcpNames = [];
    const seen = new Set();
    for (const tool of localTools) {
      const name = tool.function.name;
      if (seen.has(name)) continue;
      seen.add(name);
      tools.push(tool);
      localNames.push(name);
    }
    const suppressedMcp = [];
    for (const tool of mcpTools) {
      const name = tool.function.name;
      if (seen.has(name)) {
        suppressedMcp.push(name);
        continue;
      }
      seen.add(name);
      tools.push(tool);
      mcpNames.push(name);
    }
    const kinds = { read: 0, write: 0, exec: 0 };
    const toolKinds = {};
    for (const tool of tools) {
      const name = tool.function.name;
      const mapped = kindByName.get(name);
      const kind = mapped || toolKind(tool);
      toolKinds[name] = kind;
      if (kinds[kind] != null) kinds[kind]++;
    }
    const writableCount = kinds.write + kinds.exec;
    const sessionKind = opts.sessionKind || null;
    const requireWritable = opts.requireWritable === true || isWritableSession(sessionKind);
    if (requireWritable && writableCount === 0) {
      throw makeWriteUnavailableError({
        availableTools: tools.map(t => t.function.name),
        blockedTools: filtered.blocked,
        workspaceRoot,
        sessionKind,
        cause: opts.cause || null
      });
    }
    return {
      tools,
      localNames,
      mcpNames,
      suppressedMcp,
      blockedTools: filtered.blocked,
      policy,
      workspaceRoot,
      writesBlocked: filtered.writesBlocked,
      blockReason: filtered.reason,
      kinds,
      toolKinds,
      writableCount,
      sessionKind
    };
  }

  /**
   * Build the Agent Mode system prompt from the exact live tool list.
   * Every tool name in the prompt comes from that list.
   */
  function buildAgentSystemPrompt(tools = [], basePrompt = '', opts = {}) {
    const list = [];
    const seen = new Set();
    const preclassified = opts.toolKinds && typeof opts.toolKinds === 'object' ? opts.toolKinds : null;
    for (const tool of (Array.isArray(tools) ? tools : [])) {
      const name = toolNameOf(tool);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const fn = isPlainObject(tool.function) ? tool.function : tool;
      const rawDesc = typeof fn.description === 'string' ? fn.description : '';
      const description = rawDesc.replace(/\s+/g, ' ').trim().slice(0, 240);
      const mapped = preclassified && typeof preclassified[name] === 'string' ? preclassified[name] : null;
      const kind = mapped && ['read', 'write', 'exec'].includes(mapped) ? mapped : toolKind(tool);
      list.push({ name, description, kind });
    }
    const hasRead = list.some(t => t.kind === 'read');
    const hasWrite = list.some(t => t.kind === 'write');
    const hasExec = list.some(t => t.kind === 'exec');
    const parts = [];
    const base = String(basePrompt == null ? '' : basePrompt).trim();
    if (base) parts.push(base);
    if (hasWrite || hasExec) {
      parts.push('You are in Agent Mode. Use only the tools listed for this session. Never call a tool that is not in the list, and never claim you cannot create files or run commands when a matching tool is listed.');
    } else if (hasRead) {
      parts.push('You are in Agent Mode with read-only tools. You cannot write files or run commands in this session. Use the listed read tools to inspect information, and say plainly when a task needs a write or command capability that is not available.');
    } else {
      parts.push('You are in Agent Mode, but no tools are registered for this session. Do not claim you can read, write, edit or execute anything; say plainly that no tools are available.');
    }
    if (list.length) {
      const lines = list.map(t => `- ${t.name}${t.description ? ': ' + t.description : ''}`);
      parts.push(`Available tools (${list.length}) — these are the only tools registered for this session:\n${lines.join('\n')}`);
    } else {
      parts.push('Available tools: none.');
    }
    const localNames = Array.isArray(opts.localToolNames) ? opts.localToolNames.filter(Boolean) : [];
    if (localNames.length && hasWrite) {
      parts.push('Prefer the local workspace tools for reading, writing, editing, listing and shell commands inside the workspace.');
    }
    if (hasWrite || hasExec) {
      parts.push('Read before you write. After a tool runs, inspect its result and continue until the task is complete. Never fabricate a tool name that is not in the list above.');
    } else if (hasRead) {
      parts.push('These tools are read-only. Do not claim that you created or changed files or ran commands.');
    } else {
      parts.push('Do not claim access to files or commands.');
    }
    // Progressive-disclosure skill context: compact metadata index, cached
    // workspace AGENTS.md and (only when active) the full SKILL.md body.
    const compactDescription = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 240);
    let skillsIndex = typeof opts.skillsIndex === 'string' ? opts.skillsIndex : '';
    const skillList = Array.isArray(opts.skills) ? opts.skills : [];
    if (!skillsIndex && skillList.length) {
      const lines = [];
      const seenSkills = new Set();
      for (const rawSkill of skillList) {
        if (!rawSkill || typeof rawSkill !== 'object' || rawSkill.enabled === false) continue;
        const name = typeof rawSkill.name === 'string' ? rawSkill.name.trim() : '';
        if (!name || seenSkills.has(name)) continue;
        seenSkills.add(name);
        const cmd = String(rawSkill.command || '').trim().replace(/^\/+/, '').toLowerCase();
        const desc = compactDescription(rawSkill.description);
        lines.push(`- ${name}${cmd ? ` (/${cmd})` : ''}${desc ? ': ' + desc : ''}`);
      }
      skillsIndex = lines.join('\n');
    }
    if (skillsIndex.trim()) {
      parts.push(`Available agent skills (compact index only; invoke with /command, select a skill, or call load_skill when it is available to load the full body):\n${skillsIndex.trim()}`);
    }
    const agentsRaw = typeof opts.agentsMd === 'string'
      ? opts.agentsMd
      : (isPlainObject(opts.agentsMd) && typeof opts.agentsMd.content === 'string' ? opts.agentsMd.content : '');
    if (agentsRaw.trim()) {
      const MAX_AGENTS_MD = 16000;
      const trimmedAgents = agentsRaw.trim().length > MAX_AGENTS_MD
        ? agentsRaw.trim().slice(0, MAX_AGENTS_MD) + '\n[… truncated …]'
        : agentsRaw.trim();
      parts.push(`Workspace AGENTS.md (cached, read-only; follow it for this workspace):\n${trimmedAgents}`);
    }
    let activeSkill = opts.activeSkill || null;
    if (typeof activeSkill === 'string' && skillList.length) {
      const wanted = activeSkill.trim().replace(/^\/+/, '').toLowerCase();
      activeSkill = skillList.find(s => s && typeof s === 'object'
        && ((s.name && s.name.toLowerCase() === wanted)
          || (s.command && String(s.command).replace(/^\/+/, '').toLowerCase() === wanted))) || null;
    }
    if (isPlainObject(activeSkill)) {
      const skillName = typeof activeSkill.name === 'string' ? activeSkill.name : 'skill';
      const cmd = String(activeSkill.command || '').trim().replace(/^\/+/, '').toLowerCase();
      const body = typeof activeSkill.body === 'string'
        ? activeSkill.body
        : (typeof activeSkill.content === 'string' ? activeSkill.content
          : (typeof activeSkill.raw === 'string' ? activeSkill.raw : ''));
      if (body.trim()) {
        const skillLines = [`## Active skill: ${skillName}${cmd ? ` (/${cmd})` : ''}`];
        const constraints = [];
        const readOnly = activeSkill.readOnly === true || activeSkill['read-only'] === true || activeSkill.read_only === true;
        if (readOnly) constraints.push('This skill is READ-ONLY. Use only read/list/search tools. Never call write, edit, patch, delete, or shell/command tools.');
        const rawAllowed = activeSkill.allowedTools !== undefined ? activeSkill.allowedTools
          : (activeSkill['allowed-tools'] !== undefined ? activeSkill['allowed-tools'] : activeSkill.allowed_tools);
        let allowedList = [];
        if (Array.isArray(rawAllowed)) allowedList = rawAllowed.map(v => String(v).trim()).filter(Boolean);
        else if (typeof rawAllowed === 'string' && rawAllowed.trim()) {
          allowedList = rawAllowed.trim().replace(/^\[|\]$/g, '').split(/[,\s]+/).map(v => v.trim()).filter(Boolean);
        }
        if (allowedList.length) constraints.push(`Allowed tools for this skill: ${allowedList.join(', ')}.`);
        if (Array.isArray(activeSkill.references) && activeSkill.references.length) {
          constraints.push(`Reference files (load on demand from references/): ${activeSkill.references.join(', ')}.`);
        }
        if (constraints.length) skillLines.push(constraints.join('\n'));
        skillLines.push('--- skill begin ---');
        skillLines.push(body.trim());
        skillLines.push('--- skill end ---');
        parts.push(skillLines.join('\n'));
      }
    }
    return parts.join('\n\n');
  }

  return {
    READ_WORDS,
    EXEC_WORDS,
    WRITE_WORDS,
    toolAnnotations,
    toolKind,
    classifyTool,
    normalizePolicy,
    normalizePathLike,
    isPathInside,
    isWorkspaceAllowed,
    policyBlocksWrites,
    policyBlockReason,
    toolNameOf,
    toolDescriptionOf,
    isMutatingTool,
    sanitizeToolName,
    toOpenAITools,
    filterMcpTools,
    filterBlockedMcpTools: filterMcpTools,
    isWritableSession,
    makeWriteUnavailableError,
    requireWritableTools,
    mergeSessionTools,
    buildAgentSystemPrompt
  };
})();

if (typeof window !== 'undefined') window.BMAgentTools = BMAgentTools;
if (typeof module !== 'undefined' && module.exports) module.exports = BMAgentTools;
