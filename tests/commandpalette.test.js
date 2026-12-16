'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { filterCommands, buildCommands, dispatchCommand } = require('../renderer/js/commandpalette');

describe('command palette filtering', () => {
  const commands = [
    { id: 'view.chat', label: 'Go to Chat', group: 'Navigate', keywords: 'conversation' },
    { id: 'view.servers', label: 'Go to Servers', group: 'Navigate', keywords: 'launch stop logs' },
    { id: 'servers.load', label: 'Load model…', group: 'Models', keywords: 'start launch server servers' },
    { id: 'proxy.toggle', label: 'Enable API proxy', group: 'API', keywords: 'gateway openai' }
  ];

  test('empty query keeps the original order', () => {
    assert.deepEqual(filterCommands(commands, '').map(c => c.id), commands.map(c => c.id));
  });

  test('label matches rank before keyword matches', () => {
    const ids = filterCommands(commands, 'servers').map(c => c.id);
    assert.equal(ids[0], 'view.servers');
    assert.ok(ids.includes('servers.load'));
  });

  test('multi-word queries match across label and keywords', () => {
    const ids = filterCommands(commands, 'launch server').map(c => c.id);
    assert.ok(ids.includes('servers.load'));
  });

  test('no match returns an empty list', () => {
    assert.deepEqual(filterCommands(commands, 'zzzz'), []);
  });
});

describe('command palette actions', () => {
  test('builds navigation, model, server and proxy actions', () => {
    const calls = [];
    const actions = {
      navigate: id => calls.push(['navigate', id]),
      newChat: () => calls.push(['newChat']),
      openLaunchForm: () => calls.push(['openLaunchForm']),
      focusServer: id => calls.push(['focusServer', id]),
      stopServer: id => calls.push(['stopServer', id]),
      stopAll: () => calls.push(['stopAll']),
      toggleProxy: () => calls.push(['toggleProxy'])
    };
    const commands = buildCommands({
      servers: [
        { id: 's1', displayName: 'Qwen 8B', engineId: 'llamacpp-cpu', status: 'running' },
        { id: 's2', displayName: 'Llama 3', engineId: 'ollama', status: 'stopped' }
      ],
      config: { proxy: { enabled: true } },
      actions
    });
    const ids = commands.map(c => c.id);
    assert.ok(ids.includes('view.chat'));
    assert.ok(ids.includes('chat.new'));
    assert.ok(ids.includes('servers.load'));
    assert.ok(ids.includes('servers.stop-all'));
    assert.ok(ids.includes('servers.focus.s1'));
    assert.ok(ids.includes('servers.stop.s1'));
    assert.ok(!ids.includes('servers.stop.s2'), 'stopped servers are not unload actions');
    assert.equal(commands.find(c => c.id === 'proxy.toggle').label, 'Disable API proxy');

    assert.equal(dispatchCommand(commands, 'servers.stop.s1'), true);
    assert.deepEqual(calls.at(-1), ['stopServer', 's1']);
    assert.equal(dispatchCommand(commands, 'servers.focus.s1'), true);
    assert.deepEqual(calls.at(-1), ['focusServer', 's1']);
    assert.equal(dispatchCommand(commands, 'missing'), false);
  });

  test('proxy action label follows the disabled state', () => {
    const commands = buildCommands({ config: { proxy: { enabled: false } } });
    assert.equal(commands.find(c => c.id === 'proxy.toggle').label, 'Enable API proxy');
  });
});
