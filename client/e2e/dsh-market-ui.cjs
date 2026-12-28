'use strict';

// Opt-in test for dsh-extension-panels.cjs. Read the public registry and
// pinned browser assets. Stop at the native installation confirmation.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = async function exercise({ win, run, shot, skins, temp }) {
  const root = process.env.SODUWORK_TEST_DSH_ROOT;
  const cache = process.env.SODUWORK_TEST_DSH_CACHE || temp;
  assert.ok(path.isAbsolute(root));
  const { clientScripts } = require('../main/desktop-plugins/dsh-market-client.cjs');
  const { catalog } = require('../main/desktop-plugins/dsh-market-catalog.cjs');
  const source = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json';
  const signal = AbortSignal.timeout(40000);
  const scripts = await clientScripts(root, cache, signal);
  const index = catalog({ root, home: cache });
  const { revision } = fs.existsSync(path.join(cache, 'market.snapshot')) ?
    await index.header() : await index.refresh({ source }, signal);
  const items = [];
  let offset = 0;
  do {
    const page = await index.marketPage({ revision, offset, locale: 'zh-CN' });
    items.push(...page.items);
    offset = page.next;
  } while (offset !== null);
  const sample = items.find(row => row.name === 'dsh-calc-tool');
  assert.ok(sample);
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const status = { installed: [], available: true, source, revision, version };
  win.setContentSize(1220, 910);
  win.webContents.on('console-message', (_event, details) => {
    if (details.level === 'error') console.warn(details.message.slice(0, 240));
  });
  await run(`(async () => {
    const items = ${JSON.stringify(items)}, scripts = ${JSON.stringify(scripts)};
    const status = ${JSON.stringify(status)};
    window.soduWorkAPI.dshExtensions.request = async (action, opts) => {
      if (action === 'installAndStart') {
        window.selected = opts;
        return {ok:false, cancelled:true, error:'操作已取消。'};
      }
      const data = {status, marketClient:scripts, marketPage:{items,next:null}, search:{...status,total:0,items:[]}}[action];
      if (!data) throw Error(action);
      return {ok:true,data};
    };
    await SoduWorkCapabilities.openDshExtensions();
    pick('market').focus();
    pick('market').click();
  })()`);
  const until = async check => {
    for (let retry=0; retry<100; retry++) {
      if (await check()) return;
      await wait(150);
    }
    throw Error('Market timeout: ' + await run("document.querySelector('.dsh-feedback')?.textContent"));
  };
  const frame = () => win.webContents.mainFrame.frames.find(f => f.url.endsWith('dsh-market-frame.html'));
  const inside = code => frame().executeJavaScript(code);
  await until(() => frame() && inside('!!document.querySelector("input")'));
  assert.ok(await run("document.querySelector('.dsh-market-frame').sandbox.value==='allow-scripts'"));
  assert.ok(await inside("typeof require==='undefined' && !window.soduWorkAPI && self.origin==='null'"));
  await wait(500);
  await shot('market');
  const accent = await run(`(() => {
    skin(${JSON.stringify(skins.find(s=>s.id==='box-biz'))});
    return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  })()`);
  await until(async () => await inside("document.documentElement.style.getPropertyValue('--accent').trim()") === accent);
  await inside(`(() => {
    const field = document.querySelector('input[type=search],input[placeholder]');
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field, 'dsh-calc-tool');
    field.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  await wait(700);
  await shot('market-search');
  console.log('Market results', items.length);
  const install = `[...document.querySelectorAll('button')].filter(b=>b.textContent.trim()==='安装' && !b.disabled)`;
  await until(() => inside(install + '.length === 1'));
  await inside(install + '[0].click()');
  await wait(300);
  await shot('market-confirm');
  if (!await run('!!window.selected')) {
    await inside(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='确认安装').click()`);
  }
  await until(() => run('!!window.selected'));
  assert.deepEqual(await run('window.selected'), { name: sample.name, version: sample.version, revision });
  await until(() => run("document.querySelector('.dsh-feedback').textContent === '操作已取消。'"));
  assert.equal(await inside("document.querySelector('input[type=search],input[placeholder]').value"), sample.name);
  await run("pick('installed').click()");
  assert.equal(await run("document.querySelector('.dsh-market-frame')"), null);
  console.log('Original market panel, isolated frame, theme, pinned install and cancellation passed.');
};
