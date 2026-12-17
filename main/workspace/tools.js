'use strict';
/**
 * Local workspace coding tools.
 *
 * Every tool is bound to one explicit workspace root:
 *   - config `workspace.root` when a project is open
 *   - `BLACK_MIRROR_WORKSPACE` env override (for dev/testing)
 *   - otherwise a dedicated sandbox at `<dataDir>/sandbox`, provisioned on demand
 *
 * Paths are resolved inside that root. Path traversal (`..`), absolute paths
 * outside the root and symlinks that point outside the root are rejected.
 * The command runner is scoped to the root directory with a timeout, output
 * cap and reduced environment; it is not an OS container sandbox.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const MAX_READ_BYTES = 256 * 1024;
const MAX_LIST_ENTRIES = 2000;
const MAX_COMMAND_OUTPUT = 200 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const MAX_COMMAND_TIMEOUT_MS = 120000;

const TOOL_NAMES = Object.freeze([
  'list_files',
  'read_file',
  'write_file',
  'edit_file',
  'patch_file',
  'mkdir',
  'run_command'
]);

const DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and folders inside the local workspace root.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace root (default ".")' },
          depth: { type: 'integer', minimum: 1, maximum: 5, description: 'Folder depth to list (default 2)' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the local workspace root.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace root' },
          maxBytes: { type: 'integer', minimum: 1, maximum: 1048576, description: 'Maximum bytes to read' }
        },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file inside the local workspace root, creating parent folders when needed.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace root' },
          content: { type: 'string', description: 'Full UTF-8 file content' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing file (default true)' }
        },
        required: ['path', 'content'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Patch or edit a file inside the local workspace root by replacing an exact text block.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace root' },
          find: { type: 'string', description: 'Exact text block to replace' },
          replace: { type: 'string', description: 'Replacement text' },
          replaceAll: { type: 'boolean', description: 'Replace every occurrence (default false requires a unique match)' }
        },
        required: ['path', 'find', 'replace'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'patch_file',
      description: 'Patch a file inside the local workspace root by replacing an exact text block (same as edit_file).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace root' },
          find: { type: 'string', description: 'Exact text block to replace' },
          replace: { type: 'string', description: 'Replacement text' },
          replaceAll: { type: 'boolean', description: 'Replace every occurrence (default false requires a unique match)' }
        },
        required: ['path', 'find', 'replace'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'mkdir',
      description: 'Create a folder inside the local workspace root.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative folder path inside the workspace root' }
        },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell or test command inside the local workspace root with a timeout and output cap.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to run (or executable when args is provided)' },
          args: { type: 'array', items: { type: 'string' }, description: 'Optional argument list for a direct executable call' },
          cwd: { type: 'string', description: 'Relative working directory inside the workspace root' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Timeout in milliseconds (default 30000)' }
        },
        required: ['command'],
        additionalProperties: false
      }
    }
  }
]);

class WorkspaceError extends Error {
  constructor(message, code = 'WORKSPACE_ERROR') {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

function expandHome(value) {
  const raw = String(value == null ? '' : value);
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function isSubPath(root, candidate) {
  if (process.platform === 'win32') {
    root = root.toLowerCase();
    candidate = candidate.toLowerCase();
  }
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** Resolve a user path inside root and reject traversal or symlink escapes. */
function resolveInsideRoot(root, relPath, opts = {}) {
  const rootAbs = path.resolve(root);
  const raw = relPath === undefined || relPath === null || relPath === '' ? (opts.defaultPath || '.') : String(relPath);
  if (raw.includes('\0')) throw new WorkspaceError('Path contains a NUL byte', 'INVALID_PATH');
  const expanded = expandHome(raw);
  const candidate = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(rootAbs, expanded);
  if (!isSubPath(rootAbs, candidate)) {
    throw new WorkspaceError(`Path "${raw}" escapes the workspace root`, 'PATH_ESCAPE');
  }
  let probe = candidate;
  const tail = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  let realBase;
  try { realBase = fs.realpathSync(probe); } catch (_) { realBase = path.resolve(probe); }
  let realRoot;
  try { realRoot = fs.realpathSync(rootAbs); } catch (_) { realRoot = rootAbs; }
  const realCandidate = path.resolve(realBase, ...tail);
  if (!isSubPath(realRoot, realCandidate)) {
    throw new WorkspaceError(`Path "${raw}" escapes the workspace root through a symlink`, 'PATH_ESCAPE');
  }
  return candidate;
}

function relativePath(root, absPath) {
  const rel = path.relative(root, absPath);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

function readBodyText(result) {
  return JSON.stringify(result, null, 2);
}

class WorkspaceTools {
  constructor(opts = {}) {
    this.config = opts.config || null;
    this.dataDir = path.resolve(opts.dataDir || process.env.BLACK_MIRROR_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'black-mirror'));
    this.sandboxDir = path.join(this.dataDir, 'sandbox');
    this._explicitRoot = opts.root || opts.workspaceRoot || null;
  }

  configuredRootPath() {
    let raw = this._explicitRoot;
    if (!raw && this.config && typeof this.config.get === 'function') {
      try {
        const configured = this.config.get('workspace.root', null);
        if (typeof configured === 'string' && configured.trim()) raw = configured;
        if (!raw) {
          const active = this.config.get('workspace.activeProject', null);
          if (typeof active === 'string' && active.trim()) raw = active;
        }
      } catch (_) { /* fall through to sandbox */ }
    }
    if (!raw && process.env.BLACK_MIRROR_WORKSPACE) raw = process.env.BLACK_MIRROR_WORKSPACE;
    if (!raw) return this.sandboxDir;
    return path.resolve(expandHome(String(raw).trim()));
  }

  /** Ensure the root exists and return its canonical path. */
  root() {
    const target = this.configuredRootPath();
    try {
      fs.mkdirSync(target, { recursive: true });
      return fs.realpathSync(target);
    } catch (e) {
      throw new WorkspaceError(`Cannot prepare workspace root ${target}: ${e.message}`, 'WORKSPACE_ROOT');
    }
  }

  isSandbox() {
    const target = this.configuredRootPath();
    try {
      return fs.existsSync(target) && fs.existsSync(this.sandboxDir)
        && fs.realpathSync(target) === fs.realpathSync(this.sandboxDir);
    } catch (_) {
      return path.resolve(target) === path.resolve(this.sandboxDir);
    }
  }

  status() {
    const root = this.root();
    return {
      root,
      sandboxDir: this.sandboxDir,
      isSandbox: this.isSandbox(),
      writable: true,
      toolCount: TOOL_NAMES.length,
      tools: [...TOOL_NAMES]
    };
  }

  owns(name) {
    return TOOL_NAMES.includes(String(name || ''));
  }

  tools() {
    return DEFINITIONS.map(def => JSON.parse(JSON.stringify(def)));
  }

  async execute(name, args = {}) {
    const tool = String(name || '');
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    try {
      if (!this.owns(tool)) throw new WorkspaceError(`Unknown local workspace tool: ${tool}`, 'UNKNOWN_TOOL');
      const root = this.root();
      switch (tool) {
        case 'list_files': return await this._listFiles(root, a);
        case 'read_file': return await this._readFile(root, a);
        case 'write_file': return await this._writeFile(root, a);
        case 'edit_file':
        case 'patch_file':
          return await this._editFile(root, a, tool);
        case 'mkdir': return await this._mkdir(root, a);
        case 'run_command': return await this._runCommand(root, a);
        default:
          throw new WorkspaceError(`Unknown local workspace tool: ${tool}`, 'UNKNOWN_TOOL');
      }
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      return {
        name: tool,
        text: `Error: ${message}`,
        isError: true,
        error: { code: (e && e.code) || 'WORKSPACE_ERROR', message }
      };
    }
  }

  async _listFiles(root, args) {
    const dir = resolveInsideRoot(root, args.path === undefined ? '.' : args.path);
    if (!fs.existsSync(dir)) throw new WorkspaceError(`Path not found: ${relativePath(root, dir)}`, 'NOT_FOUND');
    if (!fs.statSync(dir).isDirectory()) throw new WorkspaceError(`Not a directory: ${relativePath(root, dir)}`, 'NOT_A_DIRECTORY');
    const depthRaw = Number(args.depth);
    const maxDepth = Number.isFinite(depthRaw) ? Math.min(5, Math.max(1, Math.trunc(depthRaw))) : 2;
    const entries = [];
    let truncated = false;
    const walk = (current, level) => {
      if (truncated) return;
      let dirents;
      try { dirents = fs.readdirSync(current, { withFileTypes: true }); } catch (e) {
        throw new WorkspaceError(`Cannot list ${relativePath(root, current)}: ${e.message}`, 'READ_FAILED');
      }
      dirents.sort((x, y) => x.name.localeCompare(y.name));
      for (const dirent of dirents) {
        if (entries.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
        const abs = path.join(current, dirent.name);
        const rel = relativePath(root, abs);
        if (dirent.isSymbolicLink()) {
          entries.push({ path: rel, type: 'symlink' });
          continue;
        }
        if (dirent.isDirectory()) {
          entries.push({ path: rel, type: 'dir' });
          if (level < maxDepth) walk(abs, level + 1);
        } else if (dirent.isFile()) {
          let bytes = null;
          try { bytes = fs.statSync(abs).size; } catch (_) { /* keep null */ }
          entries.push({ path: rel, type: 'file', bytes });
        }
      }
    };
    walk(dir, 1);
    return {
      name: 'list_files',
      text: readBodyText({ ok: true, directory: relativePath(root, dir), count: entries.length, truncated, entries }),
      isError: false
    };
  }

  async _readFile(root, args) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new WorkspaceError('path is required', 'INVALID_ARGUMENT');
    const file = resolveInsideRoot(root, args.path);
    if (!fs.existsSync(file)) throw new WorkspaceError(`File not found: ${relativePath(root, file)}`, 'NOT_FOUND');
    const stat = fs.statSync(file);
    if (stat.isDirectory()) throw new WorkspaceError(`Path is a directory: ${relativePath(root, file)}`, 'IS_A_DIRECTORY');
    const maxRaw = Number(args.maxBytes);
    const maxBytes = Number.isFinite(maxRaw) ? Math.min(1048576, Math.max(1, Math.trunc(maxRaw))) : MAX_READ_BYTES;
    const buffer = fs.readFileSync(file);
    const sliced = buffer.length > maxBytes ? buffer.subarray(0, maxBytes) : buffer;
    const content = sliced.toString('utf8');
    return {
      name: 'read_file',
      text: content,
      isError: false,
      path: relativePath(root, file),
      bytes: buffer.length,
      truncated: buffer.length > maxBytes
    };
  }

  async _writeFile(root, args) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new WorkspaceError('path is required', 'INVALID_ARGUMENT');
    if (typeof args.content !== 'string') throw new WorkspaceError('content must be a string', 'INVALID_ARGUMENT');
    const file = resolveInsideRoot(root, args.path);
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      throw new WorkspaceError(`Path is a directory: ${relativePath(root, file)}`, 'IS_A_DIRECTORY');
    }
    if (fs.existsSync(file) && args.overwrite === false) {
      throw new WorkspaceError(`File already exists: ${relativePath(root, file)}`, 'ALREADY_EXISTS');
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, args.content, 'utf8');
    return {
      name: 'write_file',
      text: readBodyText({ ok: true, path: relativePath(root, file), bytes: Buffer.byteLength(args.content, 'utf8') }),
      isError: false
    };
  }

  async _editFile(root, args, tool) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new WorkspaceError('path is required', 'INVALID_ARGUMENT');
    if (typeof args.find !== 'string' || !args.find.length) throw new WorkspaceError('find must be a non-empty string', 'INVALID_ARGUMENT');
    if (typeof args.replace !== 'string') throw new WorkspaceError('replace must be a string', 'INVALID_ARGUMENT');
    const file = resolveInsideRoot(root, args.path);
    if (!fs.existsSync(file)) throw new WorkspaceError(`File not found: ${relativePath(root, file)}`, 'NOT_FOUND');
    if (fs.statSync(file).isDirectory()) throw new WorkspaceError(`Path is a directory: ${relativePath(root, file)}`, 'IS_A_DIRECTORY');
    const content = fs.readFileSync(file, 'utf8');
    const parts = content.split(args.find);
    const occurrences = Math.max(0, parts.length - 1);
    if (!occurrences) throw new WorkspaceError(`Text block not found in ${relativePath(root, file)}`, 'NOT_FOUND');
    if (occurrences > 1 && args.replaceAll !== true) {
      throw new WorkspaceError(`Text block occurs ${occurrences} times in ${relativePath(root, file)}; make it unique or set replaceAll=true`, 'AMBIGUOUS_MATCH');
    }
    const updated = parts.join(args.replace);
    fs.writeFileSync(file, updated, 'utf8');
    return {
      name: tool,
      text: readBodyText({ ok: true, path: relativePath(root, file), replaced: occurrences, bytes: Buffer.byteLength(updated, 'utf8') }),
      isError: false
    };
  }

  async _mkdir(root, args) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new WorkspaceError('path is required', 'INVALID_ARGUMENT');
    const dir = resolveInsideRoot(root, args.path);
    fs.mkdirSync(dir, { recursive: true });
    return {
      name: 'mkdir',
      text: readBodyText({ ok: true, path: relativePath(root, dir) }),
      isError: false
    };
  }

  async _runCommand(root, args) {
    if (typeof args.command !== 'string' || !args.command.trim()) {
      throw new WorkspaceError('command must be a non-empty string', 'INVALID_ARGUMENT');
    }
    const command = args.command.trim();
    if (command.length > 4000 || command.includes('\0')) {
      throw new WorkspaceError('command is invalid or too long', 'INVALID_COMMAND');
    }
    let cwd = root;
    if (args.cwd !== undefined && args.cwd !== null && args.cwd !== '') {
      cwd = resolveInsideRoot(root, String(args.cwd));
      if (!fs.existsSync(cwd)) throw new WorkspaceError(`Working directory not found: ${relativePath(root, cwd)}`, 'NOT_FOUND');
      if (!fs.statSync(cwd).isDirectory()) throw new WorkspaceError(`Working directory is not a directory: ${relativePath(root, cwd)}`, 'NOT_A_DIRECTORY');
    }
    const timeoutRaw = Number(args.timeoutMs);
    const timeoutMs = Number.isFinite(timeoutRaw)
      ? Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(1000, Math.trunc(timeoutRaw)))
      : DEFAULT_COMMAND_TIMEOUT_MS;

    let file;
    let argv;
    let useShell = false;
    if (args.args !== undefined) {
      if (!Array.isArray(args.args) || args.args.some(a => typeof a !== 'string')) {
        throw new WorkspaceError('args must be an array of strings', 'INVALID_ARGUMENT');
      }
      if (args.args.length > 100) throw new WorkspaceError('too many command arguments', 'INVALID_ARGUMENT');
      for (const arg of args.args) this._assertArgSafe(root, cwd, arg);
      this._assertExecutableSafe(root, command);
      file = command;
      argv = args.args;
    } else {
      this._assertShellCommandSafe(root, cwd, command);
      useShell = true;
      file = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
      argv = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
    }

    const env = {
      PATH: process.env.PATH || '',
      HOME: root,
      USERPROFILE: root,
      TMPDIR: os.tmpdir(),
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      LANG: process.env.LANG || 'C.UTF-8',
      LC_ALL: process.env.LC_ALL || 'C.UTF-8',
      TERM: 'dumb'
    };
    if (process.platform === 'win32') {
      env.SYSTEMROOT = process.env.SYSTEMROOT || '';
      env.PATHEXT = process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM';
    }

    return await new Promise(resolve => {
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let child;
      const append = (current, chunk) => {
        if (current.length >= MAX_COMMAND_OUTPUT) { truncated = true; return current; }
        const next = current + chunk.toString('utf8');
        if (next.length > MAX_COMMAND_OUTPUT) {
          truncated = true;
          return next.slice(0, MAX_COMMAND_OUTPUT);
        }
        return next;
      };
      const finish = (exitCode, signal, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          resolve({
            name: 'run_command',
            text: `Error: ${error.message || String(error)}`,
            isError: true,
            error: { code: (error.code || 'COMMAND_FAILED'), message: error.message || String(error) }
          });
          return;
        }
        const lines = [`exit_code: ${exitCode == null ? 'null' : exitCode}${signal ? ` signal: ${signal}` : ''}${timedOut ? ' timed_out: true' : ''}${truncated ? ' output_truncated: true' : ''}`];
        if (stdout) lines.push('stdout:\n' + stdout);
        if (stderr) lines.push('stderr:\n' + stderr);
        resolve({
          name: 'run_command',
          text: lines.join('\n'),
          isError: exitCode !== 0 || timedOut || !!signal
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
      }, timeoutMs);
      if (timer.unref) timer.unref();
      try {
        child = spawn(file, argv, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (e) {
        finish(null, null, e);
        return;
      }
      child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
      child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
      child.on('error', error => finish(null, null, error));
      child.on('close', (code, signal) => finish(code, signal));
      if (useShell && process.platform !== 'win32') { /* shell child is /bin/sh */ }
    });
  }

  _assertExecutableSafe(root, command) {
    if (!command || command.includes('\0')) throw new WorkspaceError('Invalid command', 'INVALID_COMMAND');
    if (command === '..' || command.startsWith('../') || command.startsWith('..\\') || command.includes('/../') || command.includes('\\..\\')) {
      throw new WorkspaceError('Command path escapes the workspace root', 'PATH_ESCAPE');
    }
    if (command.startsWith('~')) throw new WorkspaceError('Command path cannot use "~" outside the workspace root', 'PATH_ESCAPE');
    if (path.isAbsolute(command) && !isSubPath(root, path.resolve(command))) {
      // Absolute system binaries can be launched by name from PATH; only
      // reject relative traversal and non-existent escape targets.
      if (!fs.existsSync(command)) throw new WorkspaceError('Command executable not found', 'COMMAND_NOT_FOUND');
    }
    if ((command.startsWith('./') || command.startsWith('.\\')) && !isSubPath(root, path.resolve(root, command))) {
      throw new WorkspaceError('Command path escapes the workspace root', 'PATH_ESCAPE');
    }
  }

  _assertArgSafe(root, cwd, arg) {
    if (arg.includes('\0')) throw new WorkspaceError('Argument contains a NUL byte', 'INVALID_ARGUMENT');
    if (arg === '..' || arg.startsWith('../') || arg.startsWith('..\\') || arg.includes('/../') || arg.includes('\\..\\') || arg.startsWith('~')) {
      throw new WorkspaceError(`Argument "${arg}" attempts to escape the workspace root`, 'PATH_ESCAPE');
    }
    const pathCandidate = arg.startsWith('-') && arg.includes('=')
      ? arg.slice(arg.indexOf('=') + 1)
      : arg;
    if (pathCandidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(pathCandidate)) {
      const resolved = path.resolve(pathCandidate);
      if (!isSubPath(root, resolved)) {
        throw new WorkspaceError(`Argument path "${pathCandidate}" escapes the workspace root`, 'PATH_ESCAPE');
      }
    }
  }

  _assertShellCommandSafe(root, cwd, command) {
    if (/(^|[\s'"=;|&()<>])\.\.(?=[/\\]|$)/.test(command)) {
      throw new WorkspaceError('Command contains a parent-directory traversal ("..")', 'PATH_ESCAPE');
    }
    if (/(^|[\s'"=;|&()<>])~(?=[/\\]|$)/.test(command)) {
      throw new WorkspaceError('Command uses "~" outside the workspace root', 'PATH_ESCAPE');
    }
    const checks = [
      /(^|[\s'"=;|&()<>])(\/[^\s'"|&;()<>]*)/g,
      /(^|[\s'"=;|&()<>])([A-Za-z]:[\\/][^\s'"|&;()<>]*)/g
    ];
    for (const re of checks) {
      let match;
      while ((match = re.exec(command)) !== null) {
        const token = match[2];
        if (!token || token === '/' || token === '//') continue;
        const resolved = path.resolve(token);
        if (!isSubPath(root, resolved)) {
          throw new WorkspaceError(`Command references "${token}" outside the workspace root`, 'PATH_ESCAPE');
        }
      }
    }
  }
}

module.exports = {
  WorkspaceTools,
  WorkspaceError,
  TOOL_NAMES,
  DEFINITIONS,
  resolveInsideRoot,
  isSubPath,
  expandHome,
  MAX_READ_BYTES,
  MAX_COMMAND_OUTPUT
};
