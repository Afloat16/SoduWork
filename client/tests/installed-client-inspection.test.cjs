'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const vm = require('node:vm');
const { hasStartupPages, waitForRenderer, shouldCapturePage, inspectAppDeveloper } = require('../../tools/ci/installed-client-inspection.cjs');

const overlay = 'file:///app/index.html';
const workspace = 'file:///app/desk.html?panel=workspace&view=create';

test('installed acceptance rejects a hidden App Developer or missing type declarations', async () => {
  const plugin = { pluginId: 'local:app-developer', builtIn: true, enabled: true, localDraft: { resources: [] } };
  const items = [];
  const personalPlugins = { list: async () => ({ items }), get: async () => ({ plugin }) };
  const call = async (method, params) => {
    assert.equal(method, 'Runtime.evaluate');
    assert.equal(params.awaitPromise, true);
    const window = { soduWorkAPI: { personalPlugins } };
    return { result: { value: await vm.runInNewContext(params.expression, { window }) } };
  };
  await assert.rejects(inspectAppDeveloper(call), /missing from the catalog/);
  items.push(plugin);
  await assert.rejects(inspectAppDeveloper(call), /missing the SDK declarations/);
  plugin.localDraft.resources.push({ path: 'references/developer/sdk/soduwork-app.d.ts', content: 'YWJj', size: 3 });
  assert.equal((await inspectAppDeveloper(call)).declarationBytes, 3);
});

test('installed startup requires both the desktop overlay and the workspace', () => {
  assert.equal(hasStartupPages([{ url: overlay }]), false);
  assert.equal(hasStartupPages([{ url: workspace }]), false);
  assert.equal(hasStartupPages([{ url: overlay }, { url: 'file:///app/desk.html?panel=settings' }]), false);
  assert.equal(hasStartupPages([{ url: workspace }, { url: overlay }]), true);
});

function renderer({ url = overlay, painted = true, bridge = true, missing = '', text = '' } = {}) {
  const context = {
    location: new URL(url),
    _initialPaintDone: painted,
    document: {
      readyState: 'complete', body: { innerText: text }, scripts: [{}],
      querySelector: selector => missing && selector.includes(missing) ? null : {},
    },
    window: { soduWorkAPI: bridge ? { notifyReady() {} } : undefined },
  };
  return async (method, { expression }) => ({ result: { value: vm.runInNewContext(expression, context) } });
}

test('a hidden pet and dock need no speech bubble after the desktop renderer has painted', async () => {
  const dom = await waitForRenderer(renderer());
  assert.equal(dom.overlayReady, true);
  assert.equal(dom.body, '');
});

test('only a painted overlay confirmed hidden by Electron can omit a screenshot', async () => {
  const dom = await waitForRenderer(renderer());
  const main = (...windows) => expression => vm.runInNewContext(expression, {
    process: { mainModule: { require: () => ({ BrowserWindow: { getAllWindows: () => windows } }) } },
  });
  const windowFor = (url, visible) => ({
    isDestroyed: () => false, webContents: { getURL: () => url }, isVisible: () => visible,
  });
  const hidden = windowFor(overlay, false);
  assert.equal(await shouldCapturePage(dom, main(hidden, windowFor(workspace, true))), false);
  assert.equal(await shouldCapturePage(dom, main(windowFor(overlay, true))), true);
  assert.equal(await shouldCapturePage({ ...dom, url: workspace }, main(hidden)), true);
  assert.equal(await shouldCapturePage({ ...dom, overlayReady: false }, main(hidden)), true);
  await assert.rejects(shouldCapturePage(dom, main()), /identify the desktop overlay/);
  await assert.rejects(shouldCapturePage(dom, main(hidden, hidden)), /identify the desktop overlay/);
});

test('an incomplete overlay or empty workspace cannot pass installed acceptance', async () => {
  for (const state of [{ painted: false, text: 'Loading' }, { bridge: false }, { missing: '#pet' },
    { missing: 'notices' }, { url: workspace }, { url: 'file:///app/other.html' }]) {
    await assert.rejects(waitForRenderer(renderer(state), { timeoutMs: 10, pollMs: 1 }),
      /did not finish loading/);
  }
});

test('installed renderer acceptance waits for actual page load completion', async () => {
  const states = ['loading', 'interactive', 'complete'];
  const observed = [];
  const dom = await waitForRenderer(async (method, params) => {
    assert.equal(method, 'Runtime.evaluate');
    assert.match(params.expression, /document.readyState/);
    const ready = states.shift(); observed.push(ready);
    return { result: { value: { ready, body: 'Rendered application', scripts: 2 } } };
  }, { pollMs: 1 });
  assert.deepEqual(observed, ['loading', 'interactive', 'complete']);
  assert.equal(dom.body, 'Rendered application');
});

test('a renderer that stays loading fails with a bounded timeout', async () => {
  await assert.rejects(waitForRenderer(async () => ({ result: { value: { ready: 'loading' } } }),
    { timeoutMs: 20, pollMs: 1 }), /did not finish loading.*"ready":"loading"/);
});

test('renderer inspection exceptions cannot produce a passing result', async () => {
  await assert.rejects(waitForRenderer(async () => ({ exceptionDetails: { text: 'DOM evaluation failed' } })),
    { code: 'ERR_ASSERTION' });
});

test('a complete navigation with empty application content waits for the real renderer', async () => {
  const states = [
    { ready: 'complete', scripts: 0, body: '' },
    { ready: 'complete', scripts: 2, body: '' },
    { ready: 'complete', scripts: 2, body: 'Rendered application' },
  ];
  let calls = 0;
  const dom = await waitForRenderer(async () => ({ result: { value: states[calls++] } }), { pollMs: 1 });
  assert.equal(calls, 3); assert.equal(dom.body, 'Rendered application');
});

test('a page that remains complete but empty still fails and reports the last state', async () => {
  await assert.rejects(waitForRenderer(async () => ({ result: { value: {
    ready: 'complete', scripts: 2, body: '', url: 'file:///app/index.html',
  } } }), { timeoutMs: 20, pollMs: 1 }), /did not finish loading.*"bodyChars":0.*index.html/);
});
