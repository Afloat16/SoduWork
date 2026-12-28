'use strict';
// Run with Electron. The fixture uses local renderer scripts, synthetic file
// contents and a temporary profile. No desktop login or service is needed.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-pierre-'));
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const errors = [], report = { dir };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = code => win.webContents.executeJavaScript(code);
async function until(code) {
  for (let i = 0; i < 100; i++) {
    if (await js(code)) return;
    await delay(40);
  }
  throw Error('Timed out waiting for ' + code);
}
async function capture(name) {
  await js('document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))');
  await delay(250);
  fs.writeFileSync(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG());
}
async function run() {
  win = new BrowserWindow({ show: false, useContentSize: true, width: 1220, height: 710,
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
  win.webContents.on('console-message', event => {
    if (['error', 'warning'].includes(event.level)) errors.push(event.message);
  });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) => cb({ cancel: true }));
  const base = pathToFileURL(path.resolve(__dirname, '..') + path.sep).href;
  const css = ['theme/variables', 'theme/buttons', 'theme/cursor', 'theme/box-theme',
    'components/workspace/workspace-navigation', 'components/panels/panels-chat',
    'components/panels/code-workbench', 'components/panels/chat-diff'];
  const fixture = path.join(dir, 'fixture.html');
  fs.writeFileSync(fixture, '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><base href="' + base + '">' +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'self' 'wasm-unsafe-eval'\">" +
    css.map(file => '<link rel="stylesheet" href="' + file + '.css">').join('') +
    '<style>body{margin:0;font:14px var(--font-ui);background:var(--bg-1)}main{height:100vh}</style>' +
    '<script src="core/skin-registry.js"></script><script src="components/panels/chat-diff.js"></script>' +
    '<script src="components/panels/chat-dom-patch.js"></script><script src="components/panels/panels-chat-tools.js"></script>' +
    '<div class="ws-chat-row"><button class="ws-task ws-chat"><span class="ws-chat-title">' +
    '<span class="ws-chat-title-text">会话</span></span></button><div class="ws-chat-actions">' +
    '<button class="ws-chat-pin"></button><button class="ws-chat-more"></button></div></div>' +
    '<main class="ncw-diff-surface"></main></html>');
  await win.loadFile(fixture);
  await js("window.q = s => document.querySelector(s); window.root = () => q('diffs-container')?.shadowRoot; void 0");
  assert.equal(await js('typeof window.PierreDiffs'), 'undefined');
  win.webContents.focus();
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, x: 18, y: 15, button: 'left', clickCount: 1 });
    await delay(60);
    assert.equal(await js('getComputedStyle(document.elementFromPoint(18,15)).cursor'), 'default');
  }
  await js('q(".ws-chat").classList.add("is-active")');
  assert.deepEqual(await js('[".ws-chat",".ws-chat-title-text",".ws-chat-pin",".ws-chat-more"].map(s=>getComputedStyle(q(s)).cursor)'),
    ['default','default','pointer','pointer']);
  await js('q(".ws-chat-row").remove()');
  await js("window.skin = id => { const s = SkinRegistry.getSkin(id); Object.assign(document.documentElement.dataset, { theme:s.palette, character:s.character, skin:s.material, flowSkin:s.id }); }; skin('soduwork-logo');");
  const before = [
    'from datetime import datetime, timezone', 'from pathlib import Path', 'from typing import Iterable', '',
    'import asyncio', 'import tempfile', 'import unittest', '', 'from app.models import Session',
    'from app.services import schedules', '', '', 'class ScheduleTests(unittest.IsolatedAsyncioTestCase):',
    '    async def asyncSetUp(self):', '        self.session = Session()', '',
    '    async def test_idle_session(self):', '        result = await self.session.poll()', '        self.assertIsNone(result)',
    '', '    async def test_delivery(self):', '        await schedules.start(self.session)',
    '        self.assertEqual(self.session.pending, 1)', '', '        await self.session.close()', ''
  ].join('\n');
  const after = before.replace('import tempfile', 'import tempfile\nimport threading')
    .replace('import schedules', 'import ai_exec, schedules')
    .replace('pending, 1)', 'pending, 2)').replace('        await self.session.close()',
      '        tick = threading.Event()\n        await ai_exec.probe(tick.set)\n        self.assertTrue(tick.is_set())\n        await self.session.close()');
  await js('q("main").innerHTML=ChatTools.diffHtml(' + JSON.stringify(before) + ',' + JSON.stringify(after) + ',"test_schedule_loop.py");void 0');
  await until('root()?.querySelector("[data-line-type=change-addition]") != null');
  await until('root().querySelector("[data-diff-type=split]") != null');
  await capture('split');
  assert.equal(await js('q(".sw-diff-stats").textContent'), '+6−2');
  assert.equal(await js('q("[aria-pressed=true]").dataset.layout'), 'split');
  assert.ok(await js('root().querySelector("[data-separator]").textContent.includes("未修改")'));
  const count = await js('root().querySelectorAll("[data-line]").length');
  await js('root().querySelector("[data-expand-button]").click()');
  await until('root().querySelectorAll("[data-line]").length > ' + count);
  win.setContentSize(610, 710);
  await until('q("[aria-pressed=true]").dataset.layout === "unified"');
  await until('root().querySelector("[data-diff-type=single]") != null');
  await capture('unified');
  const themes = await js('SkinRegistry.getSelectableSkins().map(s => s.id)');
  assert.equal(themes.length, 7);
  for (const theme of [...themes, themes[0]]) {
    await js('skin(' + JSON.stringify(theme) + ')');
    assert.ok(await js('q(".sw-diff-bar").scrollWidth <= q(".sw-diff-bar").clientWidth'));
    if (theme === 'box-biz') assert.ok(await js('getComputedStyle(document.documentElement).getPropertyValue("--action-primary").includes("gradient")'));
  }
  report.themes = themes;
  await js('q("[data-layout=unified]").focus()');
  for (const keyCode of ['Tab', 'Space']) {
    for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({ type, keyCode });
    await delay(60);
    if (keyCode === 'Tab') assert.ok(await js('q("[data-layout=split]").matches(":focus-visible")'));
  }
  await until('q("[aria-pressed=true]").dataset.layout === "split"');
  await until('root().querySelector("[data-diff-type=split]") != null');
  await js('q("main").innerHTML=ChatDiff.html("",Array.from({length:6000},(_,i)=>"const value"+i+" = 1;").join("\\n"),"large.js","created");void 0');
  await until('root()?.querySelector("[data-line]") != null');
  report.visibleLines = await js('root().querySelectorAll("[data-line]").length');
  assert.ok(report.visibleLines < 600);
  await js('q(".ncw-diff-body").scrollTop=q(".ncw-diff-body").scrollHeight');
  await until('root().textContent.includes("value5999")');
  await js('q("main").innerHTML=ChatDiff.html("x","</template><img onerror=alert(1)>","<b>unsafe.js");void 0');
  await until('root()?.textContent.includes("onerror")');
  assert.equal(await js('!!q("img") || !!root().querySelector("img")'), false);
  await js('q("main").innerHTML=ChatDiff.html("equal","equal","unchanged.txt");void 0');
  await until('q(".ncw-diff-empty") != null');
  assert.deepEqual(errors, []);
  report.ok = true;
}
app.whenReady().then(run).catch(async error => {
  report.error = error.stack;
  report.errors = errors;
  if (win) await capture('failure').catch(() => {});
}).finally(() => {
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  app.exit(report.ok ? 0 : 1);
});
