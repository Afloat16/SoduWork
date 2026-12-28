'use strict';
const assert = require('node:assert/strict');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// A new profile starts two windows. The transparent desktop overlay can open first.
function hasStartupPages(pages) {
  const urls = pages.map(page => new URL(page.url)).filter(url => url.protocol === 'file:');
  return urls.some(url => url.pathname.endsWith('/index.html')) &&
    urls.some(url => url.pathname.endsWith('/desk.html') && url.searchParams.get('panel') === 'workspace');
}

// The pet and dock are hidden by default. Verify their renderer's first paint
// and generated controls independently of any transient speech bubble.
const inspectPage = `({
  title: document.title, url: location.href, ready: document.readyState,
  body: document.body?.innerText.slice(0, 800), scripts: document.scripts.length,
  bridge: typeof window.soduWorkAPI,
  overlayReady: location.protocol === 'file:' && location.pathname.endsWith('/index.html') &&
    typeof _initialPaintDone !== 'undefined' && _initialPaintDone === true &&
    typeof window.soduWorkAPI?.notifyReady === 'function' &&
    !!document.querySelector('.stage > #pet') &&
    ['workspace', 'schedules', 'requirements', 'notices'].every(action =>
      !!document.querySelector('#edgeDock button.ed-view[data-act="' + action + '"] svg'))
})`;

async function waitForRenderer(call, { timeoutMs = 30000, pollMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastState;
  do {
    const value = await call('Runtime.evaluate', { returnByValue: true, expression: inspectPage });
    assert.equal(value.exceptionDetails, undefined);
    const dom = value.result.value;
    lastState = JSON.stringify({ ready: dom.ready, scripts: dom.scripts, bodyChars: dom.body?.length || 0,
      overlayReady: dom.overlayReady, url: dom.url });
    const overlay = dom.url?.startsWith('file:') && new URL(dom.url).pathname.endsWith('/index.html');
    const rendered = overlay ? dom.overlayReady === true : dom.body?.trim().length > 0;
    if (dom.ready === 'complete' && dom.scripts > 0 && rendered) return dom;
    await delay(pollMs);
  } while (Date.now() < deadline);
  throw Error('Installed renderer did not finish loading within ' + timeoutMs + 'ms; last state: ' + lastState);
}

async function shouldCapturePage(dom, evaluateMain) {
  if (dom.overlayReady !== true || !dom.url.startsWith('file:') ||
      !new URL(dom.url).pathname.endsWith('/index.html')) return true;
  // backgroundThrottling is disabled for the overlay, so document.hidden can
  // be false even when Electron has unmapped the native window. Windows cannot
  // supply a compositor frame for that surface. Require a live, unique window.
  const visible = await evaluateMain(`(() => {
    const windows = process.mainModule.require('electron').BrowserWindow.getAllWindows()
      .filter(win => !win.isDestroyed() && win.webContents.getURL() === ${JSON.stringify(dom.url)});
    return windows.length === 1 ? windows[0].isVisible() : null;
  })()`);
  assert.equal(typeof visible, 'boolean', 'Could not identify the desktop overlay window');
  return visible;
}

// Use the workspace bridge so the packaged catalog worker and detail loader
// must both find the built-in plugin, even when running from app.asar.
async function inspectAppDeveloper(call) {
  const result = await call('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
    const api = window.soduWorkAPI.personalPlugins;
    const id = 'local:app-developer';
    const catalog = await api.list();
    if (!catalog.items?.some(row => row.pluginId === id && row.builtIn && row.enabled)) return null;
    const { plugin } = await api.get(id);
    const sdk = plugin.localDraft.resources.find(row => row.path === 'references/developer/sdk/soduwork-app.d.ts');
    return { id: plugin.pluginId, declarationBytes: sdk?.content ? sdk.size : 0 };
  })()` });
  assert.equal(result.exceptionDetails, undefined, 'Installed App Developer could not be read');
  const plugin = result.result.value;
  assert.equal(plugin?.id, 'local:app-developer', 'Installed App Developer is missing from the catalog');
  assert.ok(plugin.declarationBytes > 0, 'Installed App Developer is missing the SDK declarations');
  return plugin;
}

module.exports = { hasStartupPages, waitForRenderer, shouldCapturePage, inspectAppDeveloper };
