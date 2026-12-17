'use strict';
/**
 * Validation tests for the bundled SKILL.md workflow pack.
 * Self-contained frontmatter parser so this suite does not depend on the
 * runtime skills loader.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKILLS_DIR = path.join(ROOT, 'skills');

const EXPECTED = [
  { folder: 'tdd-builder', command: '/build', readOnly: false },
  { folder: 'root-cause-debugger', command: '/debug', readOnly: false },
  { folder: 'repo-auditor', command: '/audit', readOnly: true },
  { folder: 'safe-refactor', command: '/refactor', readOnly: false },
  { folder: 'test-booster', command: '/tests', readOnly: false },
  { folder: 'docs-sync', command: '/docs', readOnly: false }
];

function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  assert.ok(text.startsWith('---\n'), 'SKILL.md must start with YAML frontmatter');
  const end = text.indexOf('\n---\n', 4);
  assert.ok(end > 0, 'frontmatter must be closed with ---');
  const lines = text.slice(4, end).split('\n');
  const data = {};
  let currentListKey = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listItem = /^\s+-\s+(.*)$/.exec(line);
    if (listItem) {
      assert.ok(currentListKey, `list item without key: ${line}`);
      data[currentListKey].push(listItem[1].trim());
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      const key = kv[1];
      const value = kv[2].trim();
      currentListKey = null;
      if (value === '') {
        data[key] = [];
        currentListKey = key;
      } else if (value === 'true') {
        data[key] = true;
      } else if (value === 'false') {
        data[key] = false;
      } else if (value.startsWith('"') && value.endsWith('"')) {
        data[key] = value.slice(1, -1);
      } else {
        data[key] = value;
      }
      continue;
    }
    assert.fail(`invalid frontmatter line: ${line}`);
  }
  const body = text.slice(end + 5);
  return { data, body, lineCount: text.split('\n').length };
}

function readSkill(folder) {
  const file = path.join(SKILLS_DIR, folder, 'SKILL.md');
  const raw = fs.readFileSync(file, 'utf8');
  return { file, raw, ...parseFrontmatter(raw) };
}

describe('Built-in SKILL.md pack', () => {
  test('all six expected skills exist with SKILL.md', () => {
    for (const item of EXPECTED) {
      const file = path.join(SKILLS_DIR, item.folder, 'SKILL.md');
      assert.ok(fs.existsSync(file), `missing ${file}`);
    }
  });

  test('every bundled SKILL.md parses cleanly with valid frontmatter', () => {
    const folders = fs.readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);
    assert.ok(folders.length >= EXPECTED.length, 'expected the six bundled skills');
    const names = new Set();
    const commands = new Set();
    for (const folder of folders) {
      const file = path.join(SKILLS_DIR, folder, 'SKILL.md');
      assert.ok(fs.existsSync(file), `${folder} is missing SKILL.md`);
      const { data, body, lineCount } = readSkill(folder);
      assert.equal(data.name, folder, 'name must match folder name');
      assert.match(data.name, /^[a-z0-9][a-z0-9-]*$/, 'name must be lowercase kebab-case');
      assert.equal(typeof data.description, 'string');
      assert.ok(data.description.length >= 20, 'description must explain when to use the skill');
      assert.equal(typeof data.command, 'string');
      assert.match(data.command, /^\/[a-z0-9][a-z0-9-]*$/, 'command must start with /');
      assert.ok(Array.isArray(data['allowed-tools']) && data['allowed-tools'].length > 0, 'allowed-tools must be a non-empty list');
      assert.ok(data['allowed-tools'].every(t => typeof t === 'string' && t.length > 0), 'allowed-tools entries must be strings');
      assert.equal(typeof data.readOnly, 'boolean', 'readOnly must be boolean');
      assert.ok(body.trim().length > 100, 'body must contain the workflow instructions');
      assert.ok(lineCount <= 500, `${folder} exceeds 500 lines`);
      assert.ok(lineCount <= 200, `${folder} exceeds 200 lines`);
      assert.ok(!names.has(data.name), `duplicate skill name ${data.name}`);
      assert.ok(!commands.has(data.command), `duplicate skill command ${data.command}`);
      names.add(data.name);
      commands.add(data.command);
    }
  });

  test('expected folder, command and readOnly mapping is present', () => {
    for (const item of EXPECTED) {
      const { data } = readSkill(item.folder);
      assert.equal(data.command, item.command);
      assert.equal(data.readOnly, item.readOnly);
    }
  });

  test('repo-auditor is strictly read-only with read-only allowed-tools', () => {
    const { data } = readSkill('repo-auditor');
    assert.equal(data.readOnly, true);
    const forbidden = /write|edit|patch|mkdir|shell|run_command|exec|delete|remove|apply/i;
    for (const tool of data['allowed-tools']) {
      assert.ok(!forbidden.test(tool), `read-only skill must not allow mutating tool pattern: ${tool}`);
    }
    assert.ok(data['allowed-tools'].some(t => /read/i.test(t)), 'should allow read tools');
  });

  test('writable skills allow write-capable tools', () => {
    for (const folder of ['tdd-builder', 'root-cause-debugger', 'safe-refactor', 'test-booster', 'docs-sync']) {
      const { data } = readSkill(folder);
      assert.equal(data.readOnly, false);
      const patterns = data['allowed-tools'];
      assert.ok(patterns.some(t => /write|edit|patch/i.test(t)), `${folder} should allow write/edit tools`);
    }
  });

  test('each skill states boundaries against neighboring skills and tool-list discipline', () => {
    for (const item of EXPECTED) {
      const { body } = readSkill(item.folder);
      assert.match(body, /## Boundaries/, `${item.folder} must define Boundaries`);
      assert.match(body, /Use only (the )?(read, list and search )?tools/, `${item.folder} must instruct to use only session tools`);
    }
  });
});
