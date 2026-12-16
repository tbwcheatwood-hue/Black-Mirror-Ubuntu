'use strict';
/**
 * Keyboard-first command palette (Ctrl+K).
 *
 * The filtering and command construction are pure helpers so they can be
 * tested in Node. The DOM controller is only instantiated by app.js.
 */
(function (root) {
  const VIEWS = [
    { id: 'chat', label: 'Chat', keywords: 'conversation messages' },
    { id: 'library', label: 'Model Library', keywords: 'models gguf files' },
    { id: 'engines', label: 'Inference Engines', keywords: 'llama cpp cuda vulkan' },
    { id: 'servers', label: 'Servers', keywords: 'launch stop logs endpoint' },
    { id: 'compatlab', label: 'Compat Lab', keywords: 'compatibility test' },
    { id: 'diagnostics', label: 'Diagnostics', keywords: 'health errors report' },
    { id: 'performance', label: 'Performance', keywords: 'monitor gpu memory' },
    { id: 'benchmarks', label: 'Benchmarks', keywords: 'speed tokens benchmark' },
    { id: 'settings', label: 'Settings', keywords: 'config preferences network' }
  ];

  function norm(v) {
    return String(v == null ? '' : v).toLowerCase().trim();
  }

  function scoreCommand(cmd, query) {
    const q = norm(query);
    if (!q) return 1;
    const label = norm(cmd.label);
    const group = norm(cmd.group);
    const keywords = norm(cmd.keywords);
    if (label === q) return 1000;
    if (label.startsWith(q)) return 800;
    if (label.includes(q)) return 600;
    if (group.includes(q)) return 300;
    if (keywords.includes(q)) return 200;
    // Match all query words in any searchable field.
    const hay = `${label} ${group} ${keywords}`;
    const words = q.split(/\s+/).filter(Boolean);
    if (words.length > 1 && words.every(w => hay.includes(w))) return 100;
    return 0;
  }

  function filterCommands(commands, query) {
    const list = Array.isArray(commands) ? commands : [];
    const q = norm(query);
    if (!q) return list.slice();
    return list
      .map((cmd, index) => ({ cmd, index, score: scoreCommand(cmd, q) }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(x => x.cmd);
  }

  /**
   * Build the palette command list from current app state.
   * `actions` is injected so the same list can be tested without a DOM.
   */
  function buildCommands(opts = {}) {
    const servers = Array.isArray(opts.servers) ? opts.servers : [];
    const config = opts.config || {};
    const actions = opts.actions || {};
    const commands = VIEWS.map(v => ({
      id: `view.${v.id}`,
      label: `Go to ${v.label}`,
      group: 'Navigate',
      keywords: v.keywords,
      run: () => actions.navigate && actions.navigate(v.id)
    }));

    commands.push({
      id: 'chat.new',
      label: 'New chat',
      group: 'Chat',
      keywords: 'new conversation compose',
      run: () => actions.newChat && actions.newChat()
    });
    commands.push({
      id: 'servers.load',
      label: 'Load model…',
      group: 'Models',
      keywords: 'start launch server servers profile',
      run: () => actions.openLaunchForm && actions.openLaunchForm()
    });

    if (servers.length) {
      commands.push({
        id: 'servers.stop-all',
        label: 'Stop all running servers',
        group: 'Models',
        keywords: 'unload stop runaway processes',
        run: () => actions.stopAll && actions.stopAll()
      });
    }

    for (const s of servers) {
      const name = s.displayName || s.model || s.id || 'server';
      commands.push({
        id: `servers.focus.${s.id}`,
        label: `Switch to server: ${name}`,
        group: 'Servers',
        keywords: `active profile ${s.engineId || ''} ${s.status || ''}`,
        run: () => actions.focusServer && actions.focusServer(s.id)
      });
      if (s.status === 'running' || s.status === 'starting') {
        commands.push({
          id: `servers.stop.${s.id}`,
          label: `Unload model: ${name}`,
          group: 'Models',
          keywords: 'stop server release vram',
          run: () => actions.stopServer && actions.stopServer(s.id)
        });
      }
    }

    const proxyEnabled = !!(config.proxy && config.proxy.enabled);
    commands.push({
      id: 'proxy.toggle',
      label: proxyEnabled ? 'Disable API proxy' : 'Enable API proxy',
      group: 'API',
      keywords: 'gateway openai port toggle',
      run: () => actions.toggleProxy && actions.toggleProxy()
    });

    return commands;
  }

  function dispatchCommand(commands, id, ctx) {
    const cmd = (commands || []).find(c => c.id === id);
    if (!cmd || typeof cmd.run !== 'function') return false;
    cmd.run(ctx);
    return true;
  }

  class CommandPalette {
    constructor(opts = {}) {
      this.getCommands = opts.getCommands || (() => []);
      this.onError = opts.onError || (() => {});
      this.overlay = opts.overlay || document.getElementById('command-palette');
      this.input = opts.input || document.getElementById('command-palette-input');
      this.list = opts.list || document.getElementById('command-palette-list');
      this.commands = [];
      this.filtered = [];
      this.activeIndex = 0;
      this._open = false;
      this._onKey = this._onKey.bind(this);
      if (this.input) this.input.addEventListener('input', () => this._render());
      if (this.overlay) {
        this.overlay.addEventListener('mousedown', e => {
          if (e.target === this.overlay) this.close();
        });
      }
    }

    get isOpen() { return this._open; }

    async open() {
      if (!this.overlay) return;
      this._open = true;
      this.overlay.classList.remove('hidden');
      if (this.input) {
        this.input.value = '';
        this.input.focus();
      }
      document.addEventListener('keydown', this._onKey, true);
      try {
        this.commands = (await this.getCommands()) || [];
      } catch (e) {
        this.commands = [];
        this.onError(e);
      }
      this.activeIndex = 0;
      this._render();
    }

    close() {
      this._open = false;
      if (this.overlay) this.overlay.classList.add('hidden');
      document.removeEventListener('keydown', this._onKey, true);
      if (this.list) this.list.innerHTML = '';
    }

    _render() {
      if (!this.list) return;
      this.filtered = filterCommands(this.commands, this.input ? this.input.value : '');
      if (this.activeIndex >= this.filtered.length) this.activeIndex = Math.max(0, this.filtered.length - 1);
      this.list.innerHTML = '';
      if (!this.filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'command-empty dim small';
        empty.textContent = 'No matching commands';
        this.list.appendChild(empty);
        return;
      }
      let lastGroup = null;
      this.filtered.forEach((cmd, i) => {
        if (cmd.group && cmd.group !== lastGroup) {
          lastGroup = cmd.group;
          const h = document.createElement('div');
          h.className = 'command-group';
          h.textContent = cmd.group;
          this.list.appendChild(h);
        }
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'command-item' + (i === this.activeIndex ? ' active' : '');
        b.dataset.commandId = cmd.id;
        b.innerHTML = `<span>${escapeHtml(cmd.label)}</span>${cmd.keywords ? `<span class="command-keywords">${escapeHtml(cmd.keywords)}</span>` : ''}`;
        b.addEventListener('click', () => this._execute(cmd));
        this.list.appendChild(b);
      });
      const active = this.list.querySelector('.command-item.active');
      if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
    }

    _onKey(e) {
      if (!this._open) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.activeIndex = Math.min(this.filtered.length - 1, this.activeIndex + 1);
        this._render();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.activeIndex = Math.max(0, this.activeIndex - 1);
        this._render();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const cmd = this.filtered[this.activeIndex];
        if (cmd) this._execute(cmd);
      }
    }

    async _execute(cmd) {
      this.close();
      try {
        await cmd.run();
      } catch (e) {
        this.onError(e);
      }
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  root.CommandPalette = CommandPalette;
  root.CommandPaletteUtil = { VIEWS, filterCommands, buildCommands, dispatchCommand, scoreCommand };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { CommandPalette, VIEWS, filterCommands, buildCommands, dispatchCommand, scoreCommand };
  }
})(typeof window !== 'undefined' ? window : globalThis);
