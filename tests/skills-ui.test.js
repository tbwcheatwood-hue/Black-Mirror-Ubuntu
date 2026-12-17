'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { SkillUI } = require('../renderer/js/views/chat');
const {
  parseAllowedTools,
  normalizeSkillForm,
  validateSkillForm,
  buildSkillMarkdown,
  normalizeSkillsList
} = require('../renderer/js/views/settings');

const SKILLS = [
  {
    name: 'tdd-builder',
    command: 'build',
    description: 'Write failing tests first, then implement until green.',
    allowedTools: ['read_*', 'write_*', 'run_*'],
    readOnly: false,
    source: 'builtin',
    origin: 'builtin',
    enabled: true
  },
  {
    name: 'repo-auditor',
    command: 'audit',
    description: 'Read-only architecture and security audit.',
    allowedTools: ['read_*', 'list_*'],
    readOnly: true,
    source: 'builtin',
    origin: 'builtin',
    enabled: true
  },
  {
    name: 'my-debug',
    command: 'debug',
    description: 'User root-cause debugging workflow.',
    allowedTools: ['read_*'],
    readOnly: true,
    source: 'user',
    origin: 'user',
    enabled: true
  },
  {
    name: 'remote-docs',
    command: 'docs',
    description: 'Remote docs sync skill.',
    allowedTools: null,
    readOnly: false,
    source: 'mcp:docs-server',
    origin: 'mcp',
    enabled: true
  },
  {
    name: 'disabled-skill',
    command: 'off',
    description: 'Disabled skill must not appear in the picker.',
    allowedTools: null,
    readOnly: false,
    source: 'user',
    origin: 'user',
    enabled: false
  }
];

describe('SkillUI payload normalization and badges', () => {
  test('normalizes object and array payloads', () => {
    const wrapped = SkillUI.normalizeSkillsPayload({ skills: SKILLS, errors: ['one'], mcpSupported: true });
    assert.equal(wrapped.skills.length, SKILLS.length);
    assert.deepEqual(wrapped.errors, ['one']);
    assert.equal(wrapped.mcpSupported, true);

    const plain = SkillUI.normalizeSkillsPayload(SKILLS);
    assert.equal(plain.skills.length, SKILLS.length);
    assert.equal(plain.mcpSupported, false);

    const empty = SkillUI.normalizeSkillsPayload(null);
    assert.deepEqual(empty, { skills: [], errors: [], mcpSupported: false });

    const objectErrors = SkillUI.normalizeSkillsPayload({
      skills: [],
      errors: [
        { type: 'shadowed', message: 'Skill "demo" is shadowed' },
        { folder: 'bad', errors: ['SKILL.md not found'] }
      ]
    });
    assert.deepEqual(objectErrors.errors, ['Skill "demo" is shadowed', 'SKILL.md not found']);
  });

  test('derives origin from source and normalizes command aliases', () => {
    const remote = SkillUI.normalizeSkill({ name: 'mcp-one', source: 'mcp:server-a', command: '/Help', allowedTools: 'read_*, list_*' });
    assert.equal(remote.origin, 'mcp');
    assert.equal(remote.command, 'help');
    assert.deepEqual(remote.allowedTools, ['read_*', 'list_*']);
    assert.equal(remote.enabled, true);

    const bad = SkillUI.normalizeSkill({ name: 'x', command: 'Not Valid!' });
    assert.equal(bad.command, '');
    assert.equal(SkillUI.normalizeSkill({}), null);
  });

  test('labels origin and access badges', () => {
    const builtin = SkillUI.normalizeSkill(SKILLS[0]);
    const user = SkillUI.normalizeSkill(SKILLS[2]);
    const mcp = SkillUI.normalizeSkill(SKILLS[3]);
    const readonly = SkillUI.normalizeSkill(SKILLS[1]);
    assert.equal(SkillUI.skillOriginLabel(builtin), 'Built-in');
    assert.equal(SkillUI.skillOriginLabel(user), 'User');
    assert.equal(SkillUI.skillOriginLabel(mcp), 'MCP');
    assert.equal(SkillUI.skillAccessLabel(builtin), 'Read/Write');
    assert.equal(SkillUI.skillAccessLabel(readonly), 'Read-Only');
    assert.equal(SkillUI.skillCommandLabel(builtin), '/build');
  });
});

describe('Chat "/" skill picker filtering', () => {
  test('opens only for a leading slash without spaces', () => {
    assert.equal(SkillUI.composerSkillQuery('/'), '');
    assert.equal(SkillUI.composerSkillQuery('/au'), 'au');
    assert.equal(SkillUI.composerSkillQuery('hello /au'), null);
    assert.equal(SkillUI.composerSkillQuery('/audit repo'), null);
    assert.equal(SkillUI.composerSkillQuery('plain text'), null);
    assert.equal(SkillUI.composerSkillQuery(''), null);
  });

  test('empty query lists all enabled skills sorted by command', () => {
    const picker = SkillUI.skillPickerState(SKILLS, '/');
    assert.equal(picker.open, true);
    const names = picker.items.map(s => s.name);
    assert.deepEqual(names, ['repo-auditor', 'tdd-builder', 'my-debug', 'remote-docs']);
    assert.ok(!names.includes('disabled-skill'));
  });

  test('matches command alias, skill name, prefix and substring case-insensitively', () => {
    const byAlias = SkillUI.skillPickerState(SKILLS, '/au');
    assert.deepEqual(byAlias.items.map(s => s.name), ['repo-auditor']);
    const byName = SkillUI.skillPickerState(SKILLS, '/tdd');
    assert.deepEqual(byName.items.map(s => s.name), ['tdd-builder']);
    const bySubstring = SkillUI.skillPickerState(SKILLS, '/DEBUG');
    assert.deepEqual(bySubstring.items.map(s => s.name), ['my-debug']);
    const none = SkillUI.skillPickerState(SKILLS, '/zzz');
    assert.equal(none.open, true);
    assert.deepEqual(none.items, []);
    const closed = SkillUI.skillPickerState(SKILLS, '/audit repo');
    assert.equal(closed.open, false);
    assert.deepEqual(closed.items, []);
  });

  test('arrow key highlight moves and wraps inside the item list', () => {
    const picker = SkillUI.skillPickerState(SKILLS, '/');
    assert.equal(picker.activeIndex, 0);
    const down = SkillUI.movePickerHighlight(picker, 1);
    assert.equal(down.activeIndex, 1);
    const wrap = SkillUI.movePickerHighlight({ ...picker, activeIndex: picker.items.length - 1 }, 1);
    assert.equal(wrap.activeIndex, 0);
    const upWrap = SkillUI.movePickerHighlight(picker, -1);
    assert.equal(upWrap.activeIndex, picker.items.length - 1);
  });
});

describe('Active skill pills and slash command parsing', () => {
  test('keeps one active skill pill: attaching replaces, remove clears by name', () => {
    let pills = [];
    pills = SkillUI.attachSkillPill(pills, SKILLS[0]);
    assert.deepEqual(pills.map(p => p.name), ['tdd-builder']);
    pills = SkillUI.attachSkillPill(pills, SKILLS[0]);
    assert.equal(pills.length, 1);
    pills = SkillUI.attachSkillPill(pills, SKILLS[1]);
    assert.deepEqual(pills.map(p => p.name), ['repo-auditor'], 'attaching a skill replaces the previous pill');
    pills = SkillUI.removeSkillPill(pills, 'repo-auditor');
    assert.deepEqual(pills, []);
    assert.deepEqual(SkillUI.removeSkillPill([], 'missing'), []);
  });

  test('resolveSlashCommand strips the prefix and matches alias or name', () => {
    const byAlias = SkillUI.resolveSlashCommand('/build add feature', SKILLS);
    assert.equal(byAlias.matched, true);
    assert.equal(byAlias.text, 'add feature');
    assert.equal(byAlias.skill.name, 'tdd-builder');

    const byName = SkillUI.resolveSlashCommand('/repo-auditor check auth layer', SKILLS);
    assert.equal(byName.matched, true);
    assert.equal(byName.text, 'check auth layer');
    assert.equal(byName.skill.name, 'repo-auditor');

    const bare = SkillUI.resolveSlashCommand('/build', SKILLS);
    assert.equal(bare.matched, true);
    assert.equal(bare.text, '');
    assert.equal(bare.skill.name, 'tdd-builder');

    const disabled = SkillUI.resolveSlashCommand('/off do thing', SKILLS);
    assert.equal(disabled.matched, false);
    assert.equal(disabled.text, '/off do thing');

    const unknown = SkillUI.resolveSlashCommand('/nope task', SKILLS);
    assert.equal(unknown.matched, false);
    assert.equal(unknown.text, '/nope task');

    const active = SkillUI.resolveSlashCommand('/audit extra', [], SkillUI.normalizeSkill(SKILLS[1]));
    assert.equal(active.matched, true);
    assert.equal(active.text, 'extra');
    assert.equal(active.skill.name, 'repo-auditor');

    const plain = SkillUI.resolveSlashCommand('just a message', SKILLS);
    assert.equal(plain.matched, false);
    assert.equal(plain.text, 'just a message');
  });
});

describe('Skills Manager form validation', () => {
  test('parses allowed-tools from strings and arrays', () => {
    assert.deepEqual(parseAllowedTools('read_*, list_*'), ['read_*', 'list_*']);
    assert.deepEqual(parseAllowedTools(['read_*', ' edit_* ']), ['read_*', 'edit_*']);
    assert.deepEqual(parseAllowedTools(''), []);
    assert.deepEqual(parseAllowedTools(null), []);
  });

  test('accepts a valid skill form', () => {
    const v = validateSkillForm({
      name: 'my-skill',
      command: '/Build',
      description: 'Does a thing for the repo.',
      allowedTools: 'read_*, write_*',
      readOnly: false,
      body: '# Steps\n1. Read.\n2. Write.'
    });
    assert.equal(v.ok, true);
    assert.equal(v.error, null);
    assert.equal(v.form.name, 'my-skill');
    assert.equal(v.form.command, 'build');
    assert.deepEqual(v.form.allowedTools, ['read_*', 'write_*']);
  });

  test('rejects bad names, empty descriptions, bad commands and bad tool patterns', () => {
    assert.equal(validateSkillForm({ name: 'Bad Name', description: 'ok' }).ok, false);
    assert.match(validateSkillForm({ name: '', description: 'ok' }).errors.name, /required/i);
    assert.match(validateSkillForm({ name: 'ok', description: '   ' }).errors.description, /required/i);
    assert.match(validateSkillForm({ name: 'ok', description: 'ok', command: 'Not Valid' }).errors.command, /lowercase/i);
    const badTools = validateSkillForm({ name: 'ok', description: 'ok', allowedTools: 'read_*, bad tool!' });
    assert.equal(badTools.ok, false);
    assert.match(badTools.errors.allowedTools, /Invalid tool pattern/);
    const longDesc = validateSkillForm({ name: 'ok', description: 'x'.repeat(1025) });
    assert.equal(longDesc.ok, false);
  });

  test('normalizes form fields and trims line endings', () => {
    const form = normalizeSkillForm({
      name: '  My-Skill ',
      command: ' /run ',
      description: ' desc ',
      allowedTools: ['read_*', ' list_* '],
      readOnly: true,
      body: 'line1\r\nline2\r\n'
    });
    assert.equal(form.name, 'my-skill');
    assert.equal(form.command, 'run');
    assert.equal(form.description, 'desc');
    assert.equal(form.allowedToolsText, 'read_*, list_*');
    assert.equal(form.readOnly, true);
    assert.equal(form.body, 'line1\nline2');
  });

  test('buildSkillMarkdown writes valid frontmatter and body', () => {
    const raw = buildSkillMarkdown({
      name: 'my-skill',
      command: 'build',
      description: 'Build: implement tests first',
      allowedTools: ['read_*', 'write_*'],
      readOnly: true,
      body: '# Instructions\nDo the work.'
    });
    assert.ok(raw.startsWith('---\n'));
    assert.match(raw, /\nname: my-skill\n/);
    assert.match(raw, /\ncommand: \/build\n/);
    assert.match(raw, /\nreadOnly: true\n/);
    assert.match(raw, /\nallowed-tools:\n  - read_\*\n  - write_\*\n/);
    assert.match(raw, /description: "Build: implement tests first"/);
    assert.match(raw, /\n---\n\n# Instructions\nDo the work\.\n$/);
    assert.throws(() => buildSkillMarkdown({ name: 'Bad Name', description: 'ok' }), /lowercase/i);
  });

  test('normalizeSkillsList normalizes metadata and errors', () => {
    const norm = normalizeSkillsList({
      skills: [
        { name: 'one', command: '/one', source: 'mcp:server', description: ' remote ', readOnly: true, allowedTools: 'read_*' },
        { name: 'two', source: 'user', description: 'user', enabled: false },
        { name: '' }
      ],
      errors: ['bad skill'],
      mcpSupported: true
    });
    assert.equal(norm.skills.length, 2);
    assert.equal(norm.skills[0].origin, 'mcp');
    assert.equal(norm.skills[0].command, 'one');
    assert.deepEqual(norm.skills[0].allowedTools, ['read_*']);
    assert.equal(norm.skills[1].origin, 'user');
    assert.equal(norm.skills[1].enabled, false);
    assert.deepEqual(norm.errors, ['bad skill']);
    assert.equal(norm.mcpSupported, true);
  });
});
