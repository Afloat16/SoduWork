'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Context } = require('@cordisjs/core');
const { createDesktopPlugins } = require('./desktop-plugins/manager.cjs');
const ui = require('./desktop-plugins/ui-extensions.cjs');
const dsh = require('./desktop-plugins/dsh-ui.cjs');

function fixture(t) {
  const ctx = new Context();
  const plugins = createDesktopPlugins(ctx);
  t.after(async () => { await plugins.dispose(); await ctx.stop(); });
  ui.register(plugins);
  return { ctx, plugins, service: ctx.get('soduWorkUiExtensions') };
}

test('trusted panel registrations are isolated, disposable and expose no executable fields', async t => {
  const { ctx, plugins, service } = fixture(t);
  const entry = { key: 'notes', title: 'Notes', state: 'running', version: '1.0.0',
    tools: [{ name: 'list', description: 'List notes' }] };
  const remove = service.register('example', () => [{ ...entry, url: 'file:///a', handler() {},
    action: { type: 'script', code: 'ignored' } }]);
  assert.throws(() => service.register('example', () => []));
  const first = service.panels('example');
  assert.deepEqual(first, [entry]);
  first[0].tools[0].name = 'not list';
  assert.deepEqual(service.panels('example'), [entry]);
  remove();
  service.register('example', () => [entry]);
  remove();
  assert.deepEqual(service.panels('example'), [entry]);
  plugins.reload('ui-extensions');
  await plugins.idle();
  assert.deepEqual(service.panels('example'), []);
  assert.throws(() => service.register('example', () => []));
  assert.deepEqual(ctx.get('soduWorkUiExtensions').panels('example'), []);
});

test('DSH panel only offers chat for a running bundle with attributed tools and a current selection', async t => {
  const { ctx, plugins, service } = fixture(t);
  dsh.register(plugins);
  const pluginId = 'local:soduwork-dsh-scope-test';
  const data = {
    installed: ['notes', 'clock', 'off'].map(name => ({ name, version: '1', enabled: name !== 'off' })),
    running: true,
    tools: [
      { name: 'extension.read', description: 'List notes', pluginName: 'notes', private: true },
      { name: 'extension.unknown', description: 'No owner' },
      { name: 'extension.fake', pluginName: 'off' },
    ],
    selections: [{ pluginName: 'notes', pluginId }, { pluginName: 'off', pluginId }],
  };
  const panels = () => service.panels('dsh', data);
  assert.deepEqual(panels(), []);
  ctx.set('soduWorkDshPlugins', {});
  await plugins.idle();
  const [notes, clock, off] = panels();
  assert.deepEqual(notes.tools, [{ name: 'extension.read', description: 'List notes' }]);
  assert.deepEqual(notes.action, { type: 'compose', pluginId });
  assert.equal(notes.state, 'running');
  assert.deepEqual(clock.tools, []);
  assert.equal(clock.action, undefined);
  assert.equal(off.state, 'disabled');
  assert.deepEqual(off.tools, []);
  assert.equal(off.action, undefined);
  data.selections = [];
  assert.equal(panels()[0].action, undefined);
  data.running = false;
  assert.equal(panels()[0].state, 'idle');
  assert.deepEqual(panels()[0].tools, []);
  plugins.setEnabled('dsh-ui', false);
  await plugins.idle();
  assert.deepEqual(panels(), []);
  plugins.setEnabled('dsh-ui', true);
  await plugins.idle();
  assert.equal(panels().length, 3);
});
