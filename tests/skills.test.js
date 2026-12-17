'use strict';
/**
 * Agent Skills engine tests: SKILL.md frontmatter validation, progressive
 * disclosure, reference traversal guards, multi-source registry, user CRUD,
 * workspace AGENTS.md loader and SEP-2640 MCP skills verification.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const loader = require('../main/skills/loader');
const { SkillRegistry, WorkspaceAgentsLoader } = require('../main/skills/registry');
const { McpSkillsClient, SKILLS_EXTENSION } = require('../main/skills/mcp-skills');
const { Config } = require('../main/core/config');

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bm-skills-' + name + '-'));
}

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function writeSkill(rootDir, name, raw) {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), raw, 'utf8');
  return dir;
}

function skillDoc(overrides = {}) {
  const name = overrides.name || 'demo-skill';
  const lines = ['---', `name: ${name}`, `description: ${overrides.description || 'A demo skill'}`];
  if (overrides.command) lines.push(`command: ${overrides.command}`);
  if (overrides.allowedTools) {
    lines.push('allowed-tools:');
    for (const tool of overrides.allowedTools) lines.push(`  - ${tool}`);
  }
  if (overrides.readOnly !== undefined) lines.push(`readOnly: ${overrides.readOnly}`);
  lines.push('---', '', overrides.body || '# Demo\n\nDo the thing.');
  return lines.join('\n') + '\n';
}

function makeRegistry(opts = {}) {
  const root = tmpdir('reg');
  const builtinDir = opts.builtinDir || path.join(root, 'builtin');
  const userDir = opts.userDir || path.join(root, 'user');
  const config = opts.config || { skills: { disabled: [], userDir: null } };
  const registry = new SkillRegistry({
    builtinDir,
    userDir,
    config,
    mcpSkills: opts.mcpSkills || null
  });
  return { registry, root, builtinDir, userDir, config };
}

describe('SKILL.md frontmatter parser and validator', () => {
  test('parses full frontmatter including list allowed-tools, metadata and block description', () => {
    const raw = [
      '---',
      'name: "audit-skill"',
      'description: >-',
      '  Read the repository and',
      '  flag bugs without writing.',
      'allowed-tools:',
      '  - read_*',
      '  - ide_read_file',
      'command: /audit',
      'compatibility: ">=1.0"',
      'metadata:',
      '  author: team',
      '  version: 2',
      '---',
      '',
      '# Audit',
      'Check files.'
    ].join('\n');
    const parsed = loader.parseSkillText(raw, { folderName: 'audit-skill' });
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    assert.equal(parsed.value.name, 'audit-skill');
    assert.equal(parsed.value.description, 'Read the repository and flag bugs without writing.');
    assert.deepEqual(parsed.value.allowedTools, ['read_*', 'ide_read_file']);
    assert.equal(parsed.value.command, 'audit');
    assert.equal(parsed.value.readOnly, true);
    assert.equal(parsed.value.compatibility, '>=1.0');
    assert.deepEqual(parsed.value.metadata, { author: 'team', version: 2 });
    assert.match(parsed.body, /# Audit/);
  });

  test('accepts inline array and comma-separated allowed-tools', () => {
    const inline = loader.parseFrontmatter('---\nname: a\ndescription: d\nallowed-tools: [read_file, "list_files"]\n---\nBody');
    assert.equal(inline.ok, true);
    assert.deepEqual(inline.data['allowed-tools'], ['read_file', 'list_files']);
    const comma = loader.parseFrontmatter('---\nname: a\ndescription: d\nallowed-tools: read_file, list_files search_files\n---\nBody');
    assert.equal(comma.ok, true);
    assert.deepEqual(loader.normalizeAllowedTools(comma.data['allowed-tools']), ['read_file', 'list_files', 'search_files']);
  });

  test('rejects missing frontmatter, unclosed block, duplicate keys and malformed lines', () => {
    assert.equal(loader.parseFrontmatter('# Just markdown').ok, false);
    assert.equal(loader.parseFrontmatter('---\nname: a\ndescription: d\nBody').ok, false);
    const dup = loader.parseFrontmatter('---\nname: a\nname: b\n---\nBody');
    assert.equal(dup.ok, false);
    assert.match(dup.error, /Duplicate/);
    const bad = loader.parseFrontmatter('---\nname a\n---\nBody');
    assert.equal(bad.ok, false);
  });

  test('rejects missing or mismatched name, missing description and wrong field types', () => {
    const noName = loader.parseSkillText('---\ndescription: d\n---\nBody', { folderName: 'x' });
    assert.equal(noName.ok, false);
    assert.ok(noName.errors.some(e => /name/.test(e)));

    const mismatch = loader.parseSkillText(skillDoc({ name: 'other', description: 'd' }), { folderName: 'x' });
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.errors.some(e => /does not match folder/.test(e)));

    const badName = loader.parseSkillText(skillDoc({ name: 'Bad Name!' }), {});
    assert.equal(badName.ok, false);

    const noDesc = loader.parseSkillText('---\nname: x\n---\nBody', { folderName: 'x' });
    assert.equal(noDesc.ok, false);
    assert.ok(noDesc.errors.some(e => /description/.test(e)));

    const badReadOnly = loader.parseSkillText('---\nname: x\ndescription: d\nreadOnly: maybe\n---\nBody', { folderName: 'x' });
    assert.equal(badReadOnly.ok, false);
    assert.ok(badReadOnly.errors.some(e => /readOnly/.test(e)));

    const badTools = loader.parseSkillText('---\nname: x\ndescription: d\nallowed-tools: 42\n---\nBody', { folderName: 'x' });
    assert.equal(badTools.ok, false);
    assert.ok(badTools.errors.some(e => /allowed-tools/.test(e)));

    const badCommand = loader.parseSkillText('---\nname: x\ndescription: d\ncommand: /Bad Command\n---\nBody', { folderName: 'x' });
    assert.equal(badCommand.ok, false);
    assert.ok(badCommand.errors.some(e => /command/.test(e)));
  });

  test('readOnly is inferred only when every allowed-tools pattern is read-classified', () => {
    assert.equal(loader.isReadOnlyPattern('read_file'), true);
    assert.equal(loader.isReadOnlyPattern('ide_read_file'), true);
    assert.equal(loader.isReadOnlyPattern('read_*'), true);
    assert.equal(loader.isReadOnlyPattern('list_*'), true);
    assert.equal(loader.isReadOnlyPattern('search_*'), true);
    assert.equal(loader.isReadOnlyPattern('write_*'), false);
    assert.equal(loader.isReadOnlyPattern('run_command'), false);
    assert.equal(loader.isReadOnlyPattern('*'), false);
    assert.equal(loader.isReadOnlyPattern('ide_*'), false);
    const mixed = loader.parseSkillText(skillDoc({ name: 'mixed', allowedTools: ['read_file', 'write_file'] }), { folderName: 'mixed' });
    assert.equal(mixed.ok, true);
    assert.equal(mixed.value.readOnly, false);
    const readOnly = loader.parseSkillText(skillDoc({ name: 'ro', allowedTools: ['read_*', 'list_*'] }), { folderName: 'ro' });
    assert.equal(readOnly.ok, true);
    assert.equal(readOnly.value.readOnly, true);
  });
});

describe('Progressive disclosure and lazy loading', () => {
  test('metadata index has no body; full body is read only on activation', async () => {
    const { registry, builtinDir } = makeRegistry();
    const marker = 'UNIQUE-BODY-MARKER-12345';
    const dir = writeSkill(builtinDir, 'lazy-demo', skillDoc({ name: 'lazy-demo', body: marker }));
    fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'references', 'guide.md'), 'reference content', 'utf8');

    const listed = await registry.list();
    assert.equal(listed.errors.length, 0, JSON.stringify(listed.errors));
    assert.equal(listed.skills.length, 1);
    const meta = listed.skills[0];
    assert.equal(meta.name, 'lazy-demo');
    assert.equal(meta.source, 'builtin');
    assert.equal(meta.origin, 'builtin');
    assert.deepEqual(meta.references, ['guide.md']);
    assert.equal('body' in meta, false);
    assert.equal('raw' in meta, false);
    assert.equal('frontmatter' in meta, false);
    assert.equal(JSON.stringify(listed).includes(marker), false, 'metadata listing must not include the SKILL.md body');

    const full = await registry.getSkill('lazy-demo');
    assert.equal(full.body.includes(marker), true);
    assert.match(full.raw, /^---/);
    assert.equal(full.frontmatter.name, 'lazy-demo');

    // Body is re-read lazily on each activation, not cached in the index.
    const updated = marker + '-UPDATED';
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skillDoc({ name: 'lazy-demo', body: updated }), 'utf8');
    const again = await registry.getSkill('lazy-demo');
    assert.equal(again.body.includes(updated), true);
    const listedAgain = await registry.list();
    assert.equal(JSON.stringify(listedAgain).includes(updated), false);
  });

  test('references are read strictly on demand through registry.readRef', async () => {
    const { registry, builtinDir } = makeRegistry();
    const dir = writeSkill(builtinDir, 'ref-demo', skillDoc({ name: 'ref-demo' }));
    fs.mkdirSync(path.join(dir, 'references', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'references', 'guide.md'), 'GUIDE-CONTENT', 'utf8');
    fs.writeFileSync(path.join(dir, 'references', 'sub', 'nested.txt'), 'NESTED', 'utf8');
    // Before any readRef call, listing metadata never opens reference contents.
    const listed = await registry.list();
    assert.equal(JSON.stringify(listed).includes('GUIDE-CONTENT'), false);
    assert.deepEqual(listed.skills[0].references, ['guide.md', 'sub/nested.txt']);
    const result = await registry.readRef('ref-demo', 'sub/nested.txt');
    assert.deepEqual(result, { ref: 'sub/nested.txt', content: 'NESTED' });
  });
});

describe('references path-traversal protection', () => {
  test('reads inside references and blocks traversal, absolute, backslash and NUL paths', () => {
    const root = tmpdir('refs');
    const skillDir = writeSkill(root, 'safe-skill', skillDoc({ name: 'safe-skill' }));
    const refs = path.join(skillDir, 'references');
    fs.mkdirSync(refs, { recursive: true });
    fs.writeFileSync(path.join(refs, 'ok.md'), 'ok', 'utf8');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'SECRET', 'utf8');
    assert.deepEqual(loader.readReference(skillDir, 'ok.md'), { ref: 'ok.md', content: 'ok' });
    for (const bad of ['../secret.txt', '../../secret.txt', '/etc/passwd', 'sub/../../secret.txt', '..\\secret.txt', 'C:\\Windows\\win.ini', 'a\u0000b', '', './ok.md', 'sub//ok.md']) {
      assert.throws(() => loader.readReference(skillDir, bad), (err) => err.code === 'PATH_TRAVERSAL' || err.code === 'INVALID_REFERENCE', `expected rejection for ${JSON.stringify(bad)}`);
    }
    assert.throws(() => loader.readReference(skillDir, 'missing.md'), (err) => err.code === 'REFERENCE_NOT_FOUND');
  });

  test('blocks symlinks that resolve outside the references directory', () => {
    const root = tmpdir('refs-link');
    const skillDir = writeSkill(root, 'safe-link', skillDoc({ name: 'safe-link' }));
    const refs = path.join(skillDir, 'references');
    fs.mkdirSync(refs, { recursive: true });
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'OUTSIDE', 'utf8');
    try {
      fs.symlinkSync(outside, path.join(refs, 'escape.md'));
    } catch (_) {
      return; // platform without symlink permission
    }
    assert.throws(() => loader.readReference(skillDir, 'escape.md'), (err) => err.code === 'PATH_TRAVERSAL');
    assert.deepEqual(loader.listReferences(skillDir), [], 'symlinks are excluded from the reference listing');
  });

  test('registry.readRef rejects traversal through the registry API too', async () => {
    const { registry, builtinDir } = makeRegistry();
    const dir = writeSkill(builtinDir, 'reg-ref', skillDoc({ name: 'reg-ref' }));
    fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'references', 'a.md'), 'A', 'utf8');
    await assert.rejects(() => registry.readRef('reg-ref', '../SKILL.md'), (err) => err.code === 'PATH_TRAVERSAL');
  });
});

describe('Multi-source registry, shadowing, toggle and user CRUD', () => {
  test('tags origin and never silently shadows duplicate names', async () => {
    const { registry, builtinDir, userDir } = makeRegistry();
    writeSkill(builtinDir, 'alpha', skillDoc({ name: 'alpha', body: 'BUILTIN-ALPHA' }));
    writeSkill(userDir, 'alpha', skillDoc({ name: 'alpha', body: 'USER-ALPHA' }));
    writeSkill(userDir, 'beta', skillDoc({ name: 'beta', body: 'USER-BETA' }));
    const listed = await registry.list();
    const alphas = listed.skills.filter(s => s.name === 'alpha');
    assert.equal(alphas.length, 2, 'both shadowed entries stay visible');
    assert.deepEqual(alphas.map(s => s.source).sort(), ['builtin', 'user']);
    assert.ok(alphas.every(s => s.shadowed === true));
    assert.ok(listed.errors.some(e => e.type === 'shadowed' && e.name === 'alpha'));
    assert.ok(listed.errors.some(e => e.type === 'shadowed' && e.sources.includes('builtin') && e.sources.includes('user')));
    // Explicit resolution by name prefers user, by key is exact.
    const byName = await registry.getSkill('alpha');
    assert.equal(byName.source, 'user');
    assert.match(byName.body, /USER-ALPHA/);
    const builtin = await registry.getSkill('builtin:alpha');
    assert.match(builtin.body, /BUILTIN-ALPHA/);
    const beta = listed.skills.find(s => s.name === 'beta');
    assert.equal(beta.origin, 'user');
    assert.equal(beta.enabled, true);
  });

  test('toggle persists disabled state in config and reflects in listings', async () => {
    const { registry, builtinDir, config } = makeRegistry();
    writeSkill(builtinDir, 'toggle-me', skillDoc({ name: 'toggle-me' }));
    const off = await registry.toggle('toggle-me', false);
    assert.deepEqual(off, { name: 'toggle-me', enabled: false });
    assert.deepEqual(config.skills.disabled, ['builtin:toggle-me']);
    let listed = await registry.list();
    assert.equal(listed.skills[0].enabled, false);
    await registry.toggle('toggle-me', true);
    assert.deepEqual(config.skills.disabled, []);
    listed = await registry.list();
    assert.equal(listed.skills[0].enabled, true);
    await assert.rejects(() => registry.toggle('toggle-me', 'yes'));
    await assert.rejects(() => registry.toggle('missing-skill', false), (err) => err.code === 'SKILL_NOT_FOUND');
  });

  test('saveUserSkill creates, updates and validates user skills without touching builtin', async () => {
    const { registry, builtinDir, userDir } = makeRegistry();
    writeSkill(builtinDir, 'shared-name', skillDoc({ name: 'shared-name', body: 'BUILTIN' }));
    const saved = registry.saveUserSkill({
      name: 'my-skill',
      description: 'My own skill',
      body: '# My skill\n\nSteps.',
      allowedTools: ['read_*', 'list_*'],
      command: '/mine'
    });
    assert.equal(saved.name, 'my-skill');
    assert.equal(saved.origin, 'user');
    assert.equal(saved.source, 'user');
    assert.equal(saved.readOnly, true);
    assert.equal(saved.command, 'mine');
    const file = path.join(userDir, 'my-skill', 'SKILL.md');
    assert.equal(fs.existsSync(file), true);
    const raw = fs.readFileSync(file, 'utf8');
    assert.match(raw, /^---\n/);
    assert.match(raw, /name: "my-skill"/);
    assert.match(raw, /command: \/mine/);
    const full = await registry.getSkill('my-skill');
    assert.match(full.body, /My skill/);
    assert.equal(full.description, 'My skill'.length ? 'My own skill' : '');

    // Update in place
    registry.saveUserSkill({ name: 'my-skill', description: 'Updated skill', body: '# Updated' });
    const updated = await registry.getSkill('my-skill');
    assert.equal(updated.description, 'Updated skill');
    assert.match(updated.body, /# Updated/);
    assert.equal(updated.readOnly, false);

    // Saving a user skill with a builtin name creates a separate user entry; builtin stays.
    registry.saveUserSkill({ name: 'shared-name', description: 'User override', body: 'USER' });
    const listed = await registry.list();
    const matches = listed.skills.filter(s => s.name === 'shared-name');
    assert.equal(matches.length, 2);
    assert.equal((await registry.getSkill('builtin:shared-name')).body.includes('BUILTIN'), true);
    assert.equal((await registry.getSkill('user:shared-name')).body.includes('USER'), true);

    // Validation failures
    assert.throws(() => registry.saveUserSkill({ name: '../evil', description: 'x', body: 'y' }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'Bad Name', description: 'x', body: 'y' }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'ok-name', description: '', body: 'y' }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'ok-name', description: 'd', body: '   ' }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'ok-name', description: 'd', body: 'y', readOnly: 'yes' }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'ok-name', description: 'd', body: 'y', allowedTools: 42 }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'ok-name', description: 'd', body: 'y', command: '/bad command' }), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.saveUserSkill({ name: 'ok-name', raw: '---\nname: raw-other\ndescription: d\n---\nBody', description: 'd', body: 'x' }), (err) => err.code === 'INVALID_USER_SKILL', 'raw name mismatch must fail');

    // Raw input is validated and saved as-is
    const rawSaved = registry.saveUserSkill({
      name: 'raw-skill',
      raw: '---\nname: raw-skill\ndescription: Raw skill\nallowed-tools: read_file\n---\n# Raw body'
    });
    assert.equal(rawSaved.name, 'raw-skill');
    assert.equal(rawSaved.readOnly, true);
    assert.match(fs.readFileSync(path.join(userDir, 'raw-skill', 'SKILL.md'), 'utf8'), /# Raw body/);
  });

  test('deleteUserSkill removes only user folders and rejects traversal or missing names', async () => {
    const { registry, builtinDir, userDir } = makeRegistry();
    writeSkill(builtinDir, 'keep-builtin', skillDoc({ name: 'keep-builtin' }));
    registry.saveUserSkill({ name: 'delete-me', description: 'temp', body: 'body' });
    assert.equal(fs.existsSync(path.join(userDir, 'delete-me')), true);
    assert.deepEqual(registry.deleteUserSkill('delete-me'), { deleted: true });
    assert.equal(fs.existsSync(path.join(userDir, 'delete-me')), false);
    assert.equal(fs.existsSync(path.join(builtinDir, 'keep-builtin', 'SKILL.md')), true, 'builtin skill must never be deleted');
    assert.throws(() => registry.deleteUserSkill('delete-me'), (err) => err.code === 'SKILL_NOT_FOUND');
    assert.throws(() => registry.deleteUserSkill('../builtin'), (err) => err.code === 'INVALID_USER_SKILL');
    assert.throws(() => registry.deleteUserSkill('keep-builtin'), (err) => err.code === 'SKILL_NOT_FOUND', 'builtin-only names are not user skills');
  });
});

describe('Config skills section migration', () => {
  test('adds defaults for old configs and preserves valid values', () => {
    const dd = tmpdir('cfg');
    fs.writeFileSync(path.join(dd, 'config.json'), JSON.stringify({ version: 1 }), 'utf8');
    const cfg = new Config(dd);
    assert.deepEqual(cfg.skills(), { disabled: [], userDir: null });
    assert.deepEqual(cfg.data.skills, { disabled: [], userDir: null });

    const dd2 = tmpdir('cfg2');
    fs.writeFileSync(path.join(dd2, 'config.json'), JSON.stringify({
      skills: { disabled: ['user:b', 'user:a', 'user:a', 123, '   '], userDir: '  ' }
    }), 'utf8');
    const cfg2 = new Config(dd2);
    assert.deepEqual(cfg2.skills(), { disabled: ['user:a', 'user:b'], userDir: null });

    const dd3 = tmpdir('cfg3');
    fs.writeFileSync(path.join(dd3, 'config.json'), JSON.stringify({
      skills: { disabled: ['builtin:x'], userDir: '/tmp/custom-skills' }
    }), 'utf8');
    const cfg3 = new Config(dd3);
    assert.deepEqual(cfg3.skills(), { disabled: ['builtin:x'], userDir: '/tmp/custom-skills' });
    assert.ok(fs.readFileSync(path.join(dd3, 'config.json'), 'utf8').includes('skills'));
  });
});

describe('Workspace AGENTS.md auto-loader (read-only MCP)', () => {
  function makeBridge(opts = {}) {
    const calls = [];
    const tools = opts.tools || [
      { name: 'create_or_overwrite_file', description: 'Create or overwrite a file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      { name: 'ide_read_file', description: 'Read a file from the workspace', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }
    ];
    return {
      calls,
      getStatus: () => ({ connected: true, workspaceRoot: opts.workspaceRoot !== undefined ? opts.workspaceRoot : '/proj/root' }),
      listTools: async () => {
        if (opts.listError) throw new Error(opts.listError);
        return tools;
      },
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (opts.callError) throw new Error(opts.callError);
        if (opts.callResult !== undefined) return opts.callResult;
        if (name === 'ide_read_file' && args.path === 'AGENTS.md') return { text: opts.content !== undefined ? opts.content : '# Workspace rules\nBe careful.' };
        return { isError: true, text: 'File not found: ' + args.path };
      }
    };
  }

  test('reads root AGENTS.md through a read-only tool only and caches it', async () => {
    const bridge = makeBridge();
    const agents = new WorkspaceAgentsLoader({ bridge });
    const first = await agents.load();
    assert.equal(first.found, true);
    assert.match(first.content, /Workspace rules/);
    assert.equal(first.source, 'ide_read_file');
    assert.equal(first.cached, false);
    assert.equal(first.workspaceRoot, '/proj/root');
    assert.equal(bridge.calls.length, 1);
    assert.deepEqual(bridge.calls[0], { name: 'ide_read_file', args: { path: 'AGENTS.md' } });
    assert.equal(bridge.calls.some(c => c.name === 'create_or_overwrite_file'), false);

    const second = await agents.load();
    assert.equal(second.found, true);
    assert.equal(second.cached, true);
    assert.match(second.content, /Workspace rules/);
    assert.equal(bridge.calls.length, 1, 'cache avoids repeated tool calls');

    const refreshed = await agents.load({ refresh: true });
    assert.equal(refreshed.cached, false);
    assert.equal(bridge.calls.length, 2);
    agents.clearCache();
    await agents.load();
    assert.equal(bridge.calls.length, 3);
  });

  test('returns a clean not-found result without throwing and never calls write tools', async () => {
    const bridge = makeBridge({ callResult: { isError: true, text: 'File not found: AGENTS.md' } });
    const agents = new WorkspaceAgentsLoader({ bridge });
    const result = await agents.load();
    assert.equal(result.found, false);
    assert.equal(result.content, '');
    assert.equal(result.error, null);
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].name, 'ide_read_file');
  });

  test('handles missing read tool, bridge errors and cache per workspace root', async () => {
    const writeOnly = makeBridge({
      tools: [{ name: 'create_or_overwrite_file', description: 'Write a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }]
    });
    const r1 = await new WorkspaceAgentsLoader({ bridge: writeOnly }).load();
    assert.equal(r1.found, false);
    assert.match(r1.error, /No read-only file tool/);
    assert.equal(writeOnly.calls.length, 0, 'must not call a non-read tool');

    const failing = makeBridge({ listError: 'connection refused' });
    const r2 = await new WorkspaceAgentsLoader({ bridge: failing }).load();
    assert.equal(r2.found, false);
    assert.match(r2.error, /tool discovery failed/);

    const r3 = await new WorkspaceAgentsLoader({ bridge: null }).load();
    assert.equal(r3.found, false);
    assert.ok(r3.error);

    let root = '/proj/a';
    let content = 'A rules';
    const dynamic = {
      calls: [],
      getStatus: () => ({ workspaceRoot: root }),
      listTools: async () => [{ name: 'read_file', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
      callTool: async (name, args) => { dynamic.calls.push({ name, args }); return { text: content }; }
    };
    const agents = new WorkspaceAgentsLoader({ bridge: dynamic });
    const a = await agents.load();
    assert.equal(a.content, 'A rules');
    assert.deepEqual(dynamic.calls[0], { name: 'read_file', args: { file_path: 'AGENTS.md' } });
    root = '/proj/b';
    content = 'B rules';
    const b = await agents.load();
    assert.equal(b.content, 'B rules');
    assert.equal(b.cached, false);
  });
});

describe('SEP-2640 MCP skills client (mocked transport)', () => {
  function makeRemote(opts = {}) {
    const body = opts.body || '# Remote skill\n\nFollow these steps.';
    const ref = opts.ref || 'Remote reference text';
    const capabilities = opts.capabilities !== undefined
      ? opts.capabilities
      : { extensions: { [SKILLS_EXTENSION]: { version: '1.0' } } };
    const calls = [];
    const request = async (method, params) => {
      calls.push({ method, params });
      if (opts.methodMissing || opts.methodMissingMethods && opts.methodMissingMethods.includes(method)) {
        const err = new Error('Method not found');
        err.code = -32601;
        throw err;
      }
      if (method === 'skills/list') {
        return {
          skills: [{
            name: 'remote-one',
            command: '/remote',
            description: 'Remote skill from MCP',
            readOnly: true,
            allowedTools: ['read_*'],
            manifest: opts.listManifest || { sha256: opts.bodyHash || sha256(body), bytes: opts.bodyBytes !== undefined ? opts.bodyBytes : Buffer.byteLength(body, 'utf8') },
            resources: [{
              path: 'references/notes.md',
              uri: 'skill://remote-one/references/notes.md',
              sha256: opts.refHash || sha256(ref),
              bytes: opts.refBytes !== undefined ? opts.refBytes : Buffer.byteLength(ref, 'utf8')
            }]
          }]
        };
      }
      if (method === 'skills/get') {
        if (opts.getUriOnly) return { uri: 'skill://remote-one/SKILL.md', manifest: opts.getManifest || { sha256: sha256(body), bytes: Buffer.byteLength(body, 'utf8') } };
        return {
          content: opts.tamperedBody !== undefined ? opts.tamperedBody : body,
          manifest: opts.getManifest || { sha256: opts.bodyHash || sha256(body), bytes: opts.bodyBytes !== undefined ? opts.bodyBytes : Buffer.byteLength(body, 'utf8') }
        };
      }
      if (method === 'resources/read') {
        if (params.uri === 'skill://remote-one/SKILL.md') {
          return { contents: [{ uri: params.uri, mimeType: 'text/markdown', text: body }] };
        }
        return { contents: [{ uri: params.uri, mimeType: 'text/markdown', text: opts.tamperedRef !== undefined ? opts.tamperedRef : ref }] };
      }
      const err = new Error('Unknown method ' + method);
      err.code = -32601;
      throw err;
    };
    return { capabilities, request, calls };
  }

  test('detects the extension, lists and gets skills with verified SHA-256 and byte size', async () => {
    const remote = makeRemote();
    const client = new McpSkillsClient({ serverName: 'test-server', capabilities: remote.capabilities, request: remote.request });
    assert.equal(client.supportsExtension(), true);
    const listed = await client.listSkills();
    assert.equal(listed.supported, true);
    assert.equal(listed.skills.length, 1);
    const meta = listed.skills[0];
    assert.equal(meta.name, 'remote-one');
    assert.equal(meta.description, 'Remote skill from MCP');
    assert.equal(meta.source, 'mcp:test-server');
    assert.equal(meta.origin, 'mcp');
    assert.equal(meta.readOnly, true);
    assert.equal(meta.command, 'remote');
    assert.deepEqual(meta.allowedTools, ['read_*']);
    assert.deepEqual(meta.references, ['notes.md']);
    assert.equal(remote.calls[0].method, 'skills/list');

    const full = await client.getSkill('remote-one');
    assert.match(full.body, /Follow these steps/);
    assert.equal(full.source, 'mcp:test-server');
    assert.equal(full.raw, full.body);

    const ref = await client.readRef('remote-one', 'notes.md');
    assert.deepEqual(ref, { ref: 'notes.md', content: 'Remote reference text' });
    const readCall = remote.calls.find(c => c.method === 'resources/read');
    assert.equal(readCall.params.uri, 'skill://remote-one/references/notes.md');
    await assert.rejects(() => client.readRef('remote-one', '../SKILL.md'), (err) => err.code === 'PATH_TRAVERSAL');
  });

  test('verifies manifest digest and byte size failures and rejects tampered payloads', async () => {
    const body = '# Remote skill\n\nFollow these steps.';
    const tampered = makeRemote({ tamperedBody: body + ' TAMPERED' });
    const c1 = new McpSkillsClient({ serverName: 's', capabilities: tampered.capabilities, request: tampered.request });
    await c1.listSkills();
    await assert.rejects(() => c1.getSkill('remote-one'), (err) => err.code === 'MANIFEST_MISMATCH');

    const wrongSize = makeRemote({ bodyBytes: 99999 });
    const c2 = new McpSkillsClient({ serverName: 's', capabilities: wrongSize.capabilities, request: wrongSize.request });
    await c2.listSkills();
    await assert.rejects(() => c2.getSkill('remote-one'), (err) => err.code === 'MANIFEST_SIZE_MISMATCH');

    const badDigest = makeRemote({ getManifest: { sha256: 'not-a-digest', bytes: Buffer.byteLength(body, 'utf8') } });
    const c3 = new McpSkillsClient({ serverName: 's', capabilities: badDigest.capabilities, request: badDigest.request });
    await c3.listSkills();
    await assert.rejects(() => c3.getSkill('remote-one'), (err) => err.code === 'MANIFEST_INVALID');

    const noManifest = makeRemote({ getManifest: {} });
    const c4 = new McpSkillsClient({ serverName: 's', capabilities: noManifest.capabilities, request: noManifest.request });
    await c4.listSkills();
    await assert.rejects(() => c4.getSkill('remote-one'), (err) => err.code === 'MANIFEST_INVALID' || err.code === 'MANIFEST_MISSING');

    const tamperedRef = makeRemote({ tamperedRef: 'EVIL' });
    const c5 = new McpSkillsClient({ serverName: 's', capabilities: tamperedRef.capabilities, request: tamperedRef.request });
    await c5.listSkills();
    await assert.rejects(() => c5.readRef('remote-one', 'notes.md'), (err) => err.code === 'MANIFEST_MISMATCH');
  });

  test('supports sha256: prefix, sha256-<base64> digests and URI-based skills/get', async () => {
    const body = '# URI skill body';
    const digest = sha256(body);
    const prefixed = makeRemote({
      body,
      getUriOnly: true,
      getManifest: { sha256: `sha256:${digest}`, bytes: Buffer.byteLength(body, 'utf8') }
    });
    const c1 = new McpSkillsClient({ serverName: 's', capabilities: prefixed.capabilities, request: prefixed.request });
    await c1.listSkills();
    const full = await c1.getSkill('remote-one');
    assert.equal(full.body, body);
    const b64 = Buffer.from(digest, 'hex').toString('base64');
    const b64Remote = makeRemote({ body, listManifest: { sha256: `sha256-${b64}`, bytes: Buffer.byteLength(body, 'utf8') } });
    const c2 = new McpSkillsClient({ serverName: 's', capabilities: b64Remote.capabilities, request: b64Remote.request });
    const listed = await c2.listSkills();
    assert.equal(listed.supported, true);
  });

  test('falls back cleanly when the server does not advertise or implement the extension', async () => {
    const plain = makeRemote({ capabilities: { tools: {} } });
    const c1 = new McpSkillsClient({ serverName: 'plain', capabilities: plain.capabilities, request: plain.request });
    assert.equal(c1.supportsExtension(), false);
    assert.deepEqual(await c1.listSkills(), { supported: false, skills: [] });
    assert.equal(plain.calls.length, 0, 'must not send skills requests to a non-supporting server');

    const noImpl = makeRemote({ capabilities: { extensions: { [SKILLS_EXTENSION]: {} } }, methodMissing: true });
    const c2 = new McpSkillsClient({ serverName: 'noimpl', capabilities: noImpl.capabilities, request: noImpl.request });
    assert.equal(c2.supportsExtension(), true);
    assert.deepEqual(await c2.listSkills(), { supported: false, skills: [] });

    const disconnected = McpSkillsClient.fromBridge({ _client: null });
    assert.equal(disconnected.supportsExtension(), false);
    assert.deepEqual(await disconnected.listSkills(), { supported: false, skills: [] });

    // Registry integration: refreshMcp pulls remote entries tagged by server.
    const { registry } = makeRegistry();
    const remote = makeRemote();
    registry.mcpSkills = new McpSkillsClient({ serverName: 'test-server', capabilities: remote.capabilities, request: remote.request });
    const listed = await registry.list({ refreshMcp: true });
    assert.equal(listed.mcpSupported, true);
    const remoteMeta = listed.skills.find(s => s.name === 'remote-one');
    assert.ok(remoteMeta);
    assert.equal(remoteMeta.source, 'mcp:test-server');
    assert.equal(remoteMeta.origin, 'mcp');
    const full = await registry.getSkill('remote-one');
    assert.match(full.body, /Follow these steps/);
    const ref = await registry.readRef('remote-one', 'notes.md');
    assert.equal(ref.content, 'Remote reference text');
  });

  test('McpSkillsClient.fromBridge reads capabilities from a connected client', async () => {
    const body = '# Bridge skill';
    const request = async (method) => {
      if (method === 'skills/list') return { skills: [{ name: 'bridge-skill', description: 'From bridge', manifest: { sha256: sha256(body), bytes: Buffer.byteLength(body, 'utf8') } }] };
      if (method === 'skills/get') return { content: body, manifest: { sha256: sha256(body), bytes: Buffer.byteLength(body, 'utf8') } };
      const err = new Error('Method not found');
      err.code = -32601;
      throw err;
    };
    const rawClient = {
      getServerCapabilities: () => ({ extensions: { [SKILLS_EXTENSION]: {} } }),
      request: async (msg) => request(msg.method, msg.params)
    };
    const bridge = { _client: rawClient };
    const client = McpSkillsClient.fromBridge(bridge, { serverName: 'bridge-srv' });
    assert.equal(client.supportsExtension(), true);
    const listed = await client.listSkills();
    assert.equal(listed.skills[0].source, 'mcp:bridge-srv');
    assert.equal((await client.getSkill('bridge-skill')).body, body);
  });
});

describe('Skill import/export and automatic MCP refresh', () => {
  const archive = require('../main/skills/archive');

  test('registry.list refreshes remote MCP skills automatically', async () => {
    const { registry } = makeRegistry();
    const body = '# Auto remote skill\n\nBody.';
    const calls = [];
    const client = new McpSkillsClient({
      serverName: 'auto-server',
      capabilities: { extensions: { [SKILLS_EXTENSION]: {} } },
      request: async (method) => {
        calls.push(method);
        if (method === 'skills/list') {
          return {
            skills: [{
              name: 'auto-one',
              description: 'Auto remote',
              manifest: { sha256: sha256(body), bytes: Buffer.byteLength(body, 'utf8') }
            }]
          };
        }
        const err = new Error('Method not found');
        err.code = -32601;
        throw err;
      }
    });
    registry.mcpSkills = client;
    const listed = await registry.list();
    assert.equal(listed.mcpSupported, true);
    assert.deepEqual(calls, ['skills/list']);
    const remoteMeta = listed.skills.find(s => s.name === 'auto-one');
    assert.ok(remoteMeta, 'remote skill appears without passing refreshMcp');
    assert.equal(remoteMeta.source, 'mcp:auto-server');
  });

  test('imports a skill folder with nested references and enforces duplicate/overwrite rules', async () => {
    const { registry, userDir } = makeRegistry();
    const srcRoot = tmpdir('import-src');
    const source = path.join(srcRoot, 'downloaded-folder');
    fs.mkdirSync(path.join(source, 'references', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), skillDoc({
      name: 'imported-one',
      command: '/imported',
      description: 'Imported folder skill',
      allowedTools: ['read_*'],
      body: '# Imported\n\nDo the imported work.'
    }), 'utf8');
    fs.writeFileSync(path.join(source, 'references', 'checklist.md'), 'CHECKLIST_CONTENT', 'utf8');
    fs.writeFileSync(path.join(source, 'references', 'nested', 'notes.md'), 'NESTED_NOTES', 'utf8');
    fs.writeFileSync(path.join(source, 'README.md'), 'ignored extra file', 'utf8');

    const imported = registry.importSkill({ path: source });
    assert.equal(imported.name, 'imported-one');
    assert.equal(imported.origin, 'user');
    assert.equal(imported.command, 'imported');
    assert.deepEqual(imported.importedReferences, ['checklist.md', 'nested/notes.md']);
    assert.ok(imported.path.startsWith(userDir));
    assert.equal((await registry.getSkill('imported-one')).body.trim(), '# Imported\n\nDo the imported work.');
    assert.equal((await registry.readRef('imported-one', 'checklist.md')).content, 'CHECKLIST_CONTENT');
    assert.equal((await registry.readRef('imported-one', 'nested/notes.md')).content, 'NESTED_NOTES');

    assert.throws(() => registry.importSkill({ path: source }), err => err.code === 'SKILL_EXISTS');
    fs.writeFileSync(path.join(source, 'SKILL.md'), skillDoc({
      name: 'imported-one', description: 'Updated import', body: '# Updated body'
    }), 'utf8');
    const replaced = registry.importSkill({ path: source, overwrite: true });
    assert.equal(replaced.name, 'imported-one');
    assert.equal((await registry.getSkill('imported-one')).body.trim(), '# Updated body');
  });

  test('imports a skill ZIP, exports a portable ZIP, and round-trips it', async () => {
    const { registry } = makeRegistry();
    const zipRoot = tmpdir('zip-src');
    const zipFile = path.join(zipRoot, 'zip-skill.zip');
    fs.writeFileSync(zipFile, archive.writeZip([
      { name: 'zip-skill/SKILL.md', data: Buffer.from(skillDoc({
        name: 'zip-skill', command: '/zipped', description: 'Zipped skill', body: '# Zipped\n\nZIP_BODY'
      }), 'utf8') },
      { name: 'zip-skill/references/notes/a.md', data: Buffer.from('ZIP_REF_A', 'utf8') }
    ]));
    const imported = registry.importSkill({ path: zipFile });
    assert.equal(imported.name, 'zip-skill');
    assert.deepEqual(imported.importedReferences, ['notes/a.md']);
    assert.equal((await registry.readRef('zip-skill', 'notes/a.md')).content, 'ZIP_REF_A');

    const exported = await registry.exportSkill('zip-skill');
    assert.equal(exported.filename, 'zip-skill.zip');
    const entries = archive.readZip(exported.buffer);
    const names = entries.map(e => e.name);
    assert.ok(names.includes('zip-skill/SKILL.md'));
    assert.ok(names.includes('zip-skill/references/notes/a.md'));
    assert.equal(entries.find(e => e.name === 'zip-skill/SKILL.md').data.toString('utf8').includes('ZIP_BODY'), true);

    const fresh = makeRegistry();
    const outZip = path.join(tmpdir('zip-out'), 'zip-skill.zip');
    fs.writeFileSync(outZip, exported.buffer);
    const reimported = fresh.registry.importSkill({ path: outZip });
    assert.equal(reimported.name, 'zip-skill');
    assert.equal((await fresh.registry.getSkill('zip-skill')).body.trim(), '# Zipped\n\nZIP_BODY');
    assert.equal((await fresh.registry.readRef('zip-skill', 'notes/a.md')).content, 'ZIP_REF_A');
  });

  test('rejects unsafe ZIP paths, missing SKILL.md and symlinked references', () => {
    const { registry } = makeRegistry();
    const root = tmpdir('unsafe-zip');
    const traversal = path.join(root, 'traversal.zip');
    fs.writeFileSync(traversal, archive.writeZip([
      { name: 'zip-skill/SKILL.md', data: Buffer.from(skillDoc({ name: 'zip-skill', description: 'Bad zip' }), 'utf8') },
      { name: 'zip-skill/references/../escape.md', data: Buffer.from('escape', 'utf8') }
    ]));
    assert.throws(() => registry.importSkill({ path: traversal }), err => err.code === 'PATH_TRAVERSAL');
    assert.equal(fs.existsSync(path.join(registry.userDir, 'zip-skill')), false);

    const noSkill = path.join(root, 'no-skill.zip');
    fs.writeFileSync(noSkill, archive.writeZip([{ name: 'folder/readme.md', data: Buffer.from('hi') }]));
    assert.throws(() => registry.importSkill({ path: noSkill }), err => err.code === 'INVALID_IMPORT');

    const linkedSource = path.join(root, 'linked-source');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(linkedSource, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.md'), 'SECRET');
    fs.writeFileSync(path.join(linkedSource, 'SKILL.md'), skillDoc({ name: 'linked-skill', description: 'Linked refs' }), 'utf8');
    fs.symlinkSync(outside, path.join(linkedSource, 'references'));
    assert.throws(() => registry.importSkill({ path: linkedSource }), err => err.code === 'PATH_TRAVERSAL');
    assert.equal(fs.existsSync(path.join(registry.userDir, 'linked-skill')), false);
  });

  test('exports a built-in skill with its on-demand reference files', async () => {
    const root = tmpdir('export-builtin');
    const registry = new SkillRegistry({
      builtinDir: path.join(__dirname, '..', 'skills'),
      userDir: path.join(root, 'user'),
      config: { skills: { disabled: [], userDir: null } }
    });
    const exported = await registry.exportSkill('repo-auditor');
    assert.deepEqual(exported.references, ['review-checklist.md']);
    const names = archive.readZip(exported.buffer).map(e => e.name);
    assert.ok(names.includes('repo-auditor/SKILL.md'));
    assert.ok(names.includes('repo-auditor/references/review-checklist.md'));
    const listed = await registry.list();
    const meta = listed.skills.find(s => s.name === 'repo-auditor');
    assert.deepEqual(meta.references, ['review-checklist.md']);
  });
});
