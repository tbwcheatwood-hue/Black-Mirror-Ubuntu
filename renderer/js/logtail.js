'use strict';
/**
 * Batched, bounded log tail. Server stderr can arrive faster than the DOM
 * should be touched; this keeps the newest N lines and renders once per frame.
 */
class LogTail {
  constructor(opts = {}) {
    this.limit = Math.max(1, Math.trunc(Number(opts.limit) || 2000));
    this.render = opts.render || (() => {});
    this.lines = [];
    this._dirty = false;
    this._frame = null;
    const scheduler = opts.scheduler || (typeof createFrameScheduler === 'function'
      ? createFrameScheduler(opts)
      : {
          request: cb => setTimeout(() => cb(Date.now()), 16),
          cancel: id => clearTimeout(id)
        });
    this._requestFrame = scheduler.request;
    this._cancelFrame = scheduler.cancel;
  }

  setLines(lines) {
    this.lines = (Array.isArray(lines) ? lines : []).slice(-this.limit);
    this._dirty = true;
    this._schedule();
  }

  push(line) {
    if (line == null) return;
    this.lines.push(String(line));
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit);
    this._dirty = true;
    this._schedule();
  }

  _schedule() {
    if (this._frame !== null) return;
    this._frame = this._requestFrame(() => {
      this._frame = null;
      this.flush();
    });
  }

  flush() {
    if (!this._dirty) return;
    this._dirty = false;
    this.render(this.lines.slice());
  }

  dispose() {
    if (this._frame !== null) {
      this._cancelFrame(this._frame);
      this._frame = null;
    }
    this._dirty = false;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { LogTail };
}
