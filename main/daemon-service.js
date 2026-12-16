'use strict';
/**
 * systemd user-service management for the headless Black Mirror daemon.
 * Plain Node module: installs a rendered unit file under
 * ~/.config/systemd/user and calls `systemctl --user` for lifecycle actions.
 * Nothing here installs system packages or needs root.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { defaultAppDataDir, findExecutable } = require('./core/util');
const { EngineError } = require('./engines/adapters');

const SERVICE_NAME = 'black-mirror.service';

const FALLBACK_UNIT = `[Unit]
Description=Black Mirror headless inference daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory="@APP_ROOT@"
Environment="BLACK_MIRROR_DATA_DIR=@DATA_DIR@"
Environment="BLACK_MIRROR_APP_ROOT=@APP_ROOT@"
Environment=NODE_ENV=production
ExecStart="@NODE@" "@APP_ROOT@/main/daemon.js" --host "@HOST@" --port @PORT@
Restart=on-failure
RestartSec=3
KillMode=mixed
TimeoutStopSec=25

[Install]
WantedBy=default.target
`;

function resolveNodePath() {
  if (process.env.BLACK_MIRROR_NODE) return process.env.BLACK_MIRROR_NODE;
  if (!process.versions.electron) return process.execPath;
  return findExecutable('node') || 'node';
}

function resolveAppRoot() {
  if (process.env.BLACK_MIRROR_APP_ROOT) return path.resolve(process.env.BLACK_MIRROR_APP_ROOT);
  return path.resolve(__dirname, '..');
}

function escapeUnitValue(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '%%')
    .replace(/"/g, '\\"');
}

function defaultRunner(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, windowsHide: true });
    return {
      status: typeof r.status === 'number' ? r.status : 1,
      stdout: r.stdout || '',
      stderr: r.stderr || '',
      error: r.error || null
    };
  } catch (error) {
    return { status: 1, stdout: '', stderr: '', error };
  }
}

class DaemonService {
  constructor(opts = {}) {
    this.platform = opts.platform || process.platform;
    this.appRoot = opts.appRoot ? path.resolve(opts.appRoot) : resolveAppRoot();
    this.dataDir = opts.dataDir || process.env.BLACK_MIRROR_DATA_DIR || defaultAppDataDir();
    this.configHome = opts.configHome || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    this.unitDir = opts.unitDir || path.join(this.configHome, 'systemd', 'user');
    this.unitFile = path.join(this.unitDir, SERVICE_NAME);
    this.templateFile = opts.templateFile || path.join(this.appRoot, 'packaging', SERVICE_NAME);
    this.nodePath = opts.nodePath || resolveNodePath();
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port === undefined ? 8788 : Number(opts.port);
    this.run = opts.run || defaultRunner;
  }

  unitText(opts = {}) {
    if (this.platform !== 'linux') {
      throw new EngineError('Background service mode is available on Linux (systemd) only.', 'unsupported');
    }
    const appRoot = opts.appRoot ? path.resolve(opts.appRoot) : this.appRoot;
    if (/\.asar([\\/]|$)/i.test(appRoot)) {
      throw new EngineError('The headless daemon service must run from a source checkout. Set BLACK_MIRROR_APP_ROOT to the source directory.', 'asar');
    }
    if (!fs.existsSync(path.join(appRoot, 'main', 'daemon.js'))) {
      throw new EngineError(`Cannot install service: ${path.join(appRoot, 'main', 'daemon.js')} does not exist.`, 'daemon-missing');
    }
    let template = FALLBACK_UNIT;
    try {
      if (fs.existsSync(this.templateFile)) template = fs.readFileSync(this.templateFile, 'utf8');
    } catch (_) { /* use embedded fallback */ }
    const host = opts.host || this.host || '127.0.0.1';
    const port = opts.port === undefined ? this.port : Number(opts.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new EngineError(`Invalid service port: ${opts.port}`, 'bad-unit-value');
    }
    for (const [key, value] of Object.entries({ APP_ROOT: appRoot, DATA_DIR: this.dataDir, NODE: opts.nodePath || this.nodePath, HOST: host })) {
      if (/[\r\n\0]/.test(String(value))) {
        throw new EngineError(`Invalid ${key} for service unit: control characters are not allowed.`, 'bad-unit-value');
      }
    }
    const values = {
      APP_ROOT: escapeUnitValue(appRoot),
      DATA_DIR: escapeUnitValue(this.dataDir),
      NODE: escapeUnitValue(opts.nodePath || this.nodePath),
      HOST: escapeUnitValue(host),
      PORT: String(port || 8788)
    };
    return template.replace(/@([A-Z_]+)@/g, (m, key) => (key in values ? values[key] : m));
  }

  _systemctl(args) {
    const result = this.run('systemctl', ['--user', ...args]);
    const error = result && result.error;
    const unavailable = !!(error && (error.code === 'ENOENT' || /ENOENT/.test(String(error.message || error))));
    return {
      status: result && typeof result.status === 'number' ? result.status : 1,
      stdout: String((result && result.stdout) || ''),
      stderr: String((result && result.stderr) || ''),
      unavailable,
      error: error ? String(error.message || error) : null
    };
  }

  status() {
    const base = {
      supported: this.platform === 'linux',
      platform: this.platform,
      serviceName: SERVICE_NAME,
      unitFile: this.unitFile,
      installed: false,
      active: false,
      enabled: false,
      state: 'unavailable',
      enabledState: 'unavailable',
      available: false,
      error: null
    };
    if (this.platform !== 'linux') {
      base.state = 'unsupported';
      base.enabledState = 'unsupported';
      return base;
    }
    base.installed = fs.existsSync(this.unitFile);
    const active = this._systemctl(['is-active', SERVICE_NAME]);
    const enabled = this._systemctl(['is-enabled', SERVICE_NAME]);
    if (active.unavailable || enabled.unavailable) {
      base.state = base.installed ? 'inactive' : 'unavailable';
      base.enabledState = base.installed ? 'disabled' : 'unavailable';
      base.error = active.error || enabled.error || 'systemctl --user is not available in this environment';
      return base;
    }
    base.available = true;
    base.state = (active.stdout || active.stderr || 'inactive').trim().split(/\s+/)[0] || 'inactive';
    base.enabledState = (enabled.stdout || enabled.stderr || 'disabled').trim().split(/\s+/)[0] || 'disabled';
    base.active = active.status === 0 && base.state === 'active';
    base.enabled = enabled.status === 0 && base.enabledState === 'enabled';
    return base;
  }

  _requireAvailable() {
    if (this.platform !== 'linux') {
      throw new EngineError('Background service mode is available on Linux (systemd) only.', 'unsupported');
    }
  }

  _ok(action, extra = {}) {
    return { ok: true, action, ...this.status(), ...extra };
  }

  install(opts = {}) {
    this._requireAvailable();
    const text = this.unitText(opts);
    fs.mkdirSync(this.unitDir, { recursive: true });
    fs.writeFileSync(this.unitFile, text, { encoding: 'utf8', mode: 0o644 });
    const reload = this._systemctl(['daemon-reload']);
    if (reload.unavailable) {
      throw new EngineError('systemctl --user is not available in this environment.', 'systemd-unavailable');
    }
    if (reload.status !== 0) {
      throw new EngineError(`systemctl --user daemon-reload failed: ${(reload.stderr || reload.stdout || '').trim()}`, 'systemd');
    }
    return this._ok('install', { unitFile: this.unitFile });
  }

  action(action, opts = {}) {
    this._requireAvailable();
    const supported = ['install', 'uninstall', 'enable', 'disable', 'start', 'stop', 'restart', 'status'];
    if (!supported.includes(action)) {
      throw new EngineError(`Unknown daemon service action "${action}". Use one of: ${supported.join(', ')}.`, 'bad-action');
    }
    if (action === 'status') return { ok: true, action: 'status', ...this.status() };
    if (action === 'install') return this.install(opts);

    const fail = (step, r) => {
      if (r.unavailable) throw new EngineError('systemctl --user is not available in this environment.', 'systemd-unavailable');
      if (r.status !== 0) {
        throw new EngineError(`systemctl --user ${step} failed: ${(r.stderr || r.stdout || '').trim()}`, 'systemd');
      }
      return this._ok(action, { unitFile: this.unitFile });
    };

    if (action === 'uninstall') {
      if (!fs.existsSync(this.unitFile)) return this._ok(action, { unitFile: this.unitFile, removed: false });
      // Best effort stop/disable before deleting the unit file.
      this._systemctl(['disable', '--now', SERVICE_NAME]);
      fs.rmSync(this.unitFile, { force: true });
      return fail('daemon-reload', this._systemctl(['daemon-reload']));
    }
    if (action === 'disable') return fail(`disable ${SERVICE_NAME}`, this._systemctl(['disable', SERVICE_NAME]));
    if (action === 'start') return fail(`start ${SERVICE_NAME}`, this._systemctl(['start', SERVICE_NAME]));
    if (action === 'stop') return fail(`stop ${SERVICE_NAME}`, this._systemctl(['stop', SERVICE_NAME]));
    if (action === 'restart') return fail(`restart ${SERVICE_NAME}`, this._systemctl(['restart', SERVICE_NAME]));
    if (action === 'enable') return fail(`enable ${SERVICE_NAME}`, this._systemctl(['enable', SERVICE_NAME]));
    throw new EngineError(`Unknown daemon service action "${action}".`, 'bad-action');
  }
}

module.exports = { DaemonService, SERVICE_NAME, FALLBACK_UNIT, resolveNodePath, resolveAppRoot };
