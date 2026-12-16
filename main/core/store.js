'use strict';
/**
 * Simple persistent JSON store with atomic writes.
 * Plain Node module (no Electron imports) so it is fully unit-testable.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class JsonStore {
  /**
   * @param {string} filePath absolute path of the JSON file
   * @param {object} defaults defaults merged over empty/invalid files
   */
  constructor(filePath, defaults = {}) {
    this.filePath = filePath;
    this.defaults = defaults;
    this._data = null;
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        this._data = { ...structuredClone(this.defaults), ...parsed };
        return this._data;
      }
    } catch (e) {
      // Corrupt store: keep a backup and fall back to defaults so the app
      // never fails to start because of a broken config file.
      try {
        const backup = this.filePath + '.corrupt.' + Date.now();
        fs.copyFileSync(this.filePath, backup);
      } catch (_) { /* ignore */ }
    }
    this._data = structuredClone(this.defaults);
    this.save();
    return this._data;
  }

  get data() {
    if (this._data === null) this.load();
    return this._data;
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
    return value;
  }

  /** Replace the whole stored object (used by index rebuilds). */
  replace(value) {
    this._data = value;
    this.save();
    return this._data;
  }

  get(key, fallback) {
    const v = this.data[key];
    return v === undefined ? fallback : v;
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    // Atomic write: a unique temp file in the same directory, then rename.
    // A fixed temp name could collide with another writer; a failed save must
    // not leave a stale temp file behind.
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(this._data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) { /* ignore cleanup failure */ }
      throw e;
    }
    return true;
  }
}

module.exports = { JsonStore };
