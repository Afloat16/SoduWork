'use strict';
// Real Electron layout/DOM regression with isolated fixture data; no Hub/model calls.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const output = process.argv[2], observe = process.argv.includes('--observe');
if (!output || !path.isAbsolute(output)) throw Error('Pass an absolute evidence directory');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-render-stability-')));
app.commandLine.appendSwitch('disable-lcd-text');
let win;
const report = { ok: false, observe, checks: [] };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = async code => {
  const result = await win.webContents.executeJavaScript(`(() => { try { return eval(${JSON.stringify(code)}); }
    catch (error) { return { __fixtureError: error.stack || String(error) }; } })()`, true);
  if (result?.__fixtureError) throw new Error(result.__fixtureError);
  return result;
};
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, useContentSize: true, width: 600, height: 500, webPreferences: {
    offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_r, cb) => cb({ cancel: true }));
  await win.loadFile(path.join(__dirname, 'fixtures/long-conversation.html'));
  await js(`(() => {
    document.querySelector('#root').insertAdjacentHTML('beforeend','<button id="nchatMeta" class="nmeta show-detail"></button><button id="nchatSend"></button>');
    ctx._snap.contextWindow=128000;ctx._snap.contextUsage={input:1000};fill(4);draw();
    window.kept={text:document.querySelector('.ntext'),heading:document.querySelector('.ntext h2'),
      pop:document.querySelector('.nctx-pop'),send:document.querySelector('#nchatSend svg')};
  })()`);
  await wait(200);
  report.chat = await js(`(() => {
    for(let i=0;i<40;i++){
      ctx._snap.messages[1].blocks[0].text+='增量';ctx._snap.contextUsage.input+=100;draw();
    }
    const host=document.createElement('div');
    const cases=['<p>甲</p><p>乙</p>','<p>甲</p><h2>标题</h2><p>丙</p>','<p>甲</p>',
      '<p title="说明">甲<strong>重点</strong></p>','<svg><circle r="7"/></svg><span>尾部</span>',
      '<svg><circle r="8"/><circle r="4"/></svg><span>尾部</span>','<svg><circle r="8"/></svg><span>尾部</span>',''];
    const patchCorrect=cases.every(html=>{const next=document.createElement('div');next.innerHTML=html;
      const expected=next.innerHTML;ChatTools.patchContent(host,next);return host.innerHTML===expected;});
    return {text:kept.text===document.querySelector('.ntext'),heading:kept.heading===document.querySelector('.ntext h2'),
      intermediateActionsHidden:document.querySelectorAll('.ntext-copy').length===0,pop:kept.pop===document.querySelector('.nctx-pop'),
      send:kept.send===document.querySelector('#nchatSend svg'),usage:document.querySelector('.nctx-total').textContent,patchCorrect};
  })()`);
  if (!observe) {
    for (const k of ['text','heading','intermediateActionsHidden','pop','send','patchCorrect']) assert.equal(report.chat[k],true,k);
    assert.match(report.chat.usage,/5(?:\.0)?k|5,?000/);
  }
  await wait(50);
  report.chat.restartedTooltip = await js('document.querySelector(".nctx-pop").getAnimations().some(a=>a.playState==="running")');
  if (!observe) assert.equal(report.chat.restartedTooltip,false);
  report.contextAccounting = await js(`(() => {
    const rows = [];
    for (const [name, value, expected] of [
      ['Pi cache', {input:1000,cacheRead:90000,cacheWrite:5000}, '96,000'],
      ['normalized cache', {input:96000,cacheRead:95000,inputIncludesCache:true}, '96,000'],
      ['OpenAI cache', {input_tokens:96000,cached_input_tokens:95000}, '96,000'],
      ['compacted', null, '暂未获取用量'],
    ]) {
      ctx._snap.contextUsage=value;ctx._snap.usage={input:900000};draw();
      const popup=document.querySelector('.nctx-pop');
      rows.push({name,expected,text:popup.textContent,visible:popup.getBoundingClientRect().width>0,
        overflow:popup.scrollWidth>popup.clientWidth+1});
    }
    return rows;
  })()`);
  if (!observe) for (const row of report.contextAccounting) {
    assert.ok(row.text.includes(row.expected),JSON.stringify(row));
    assert.ok(row.visible && !row.overflow,JSON.stringify(row));
    assert.ok(!row.text.includes('900,000'),JSON.stringify(row));
  }
  if (process.argv.includes('--context-only')) { report.ok = true; return; }
  await win.loadFile(path.join(__dirname,'fixtures/overlay-stability.html'));
  await wait(850);
  report.overlay = await js(`(() => {
    const image=document.querySelector('#petSvg').firstElementChild;
    const observer=new MutationObserver(()=>{});observer.observe(pet,{childList:true,subtree:true,attributes:true});
    for(let i=0;i<100;i++)updatePet();
    const mutations=observer.takeRecords().length;observer.disconnect();
    shapeCalls.length=0;pet.classList.add('awake');
    return {sameSvg:image===document.querySelector('#petSvg').firstElementChild,mutations};
  })()`);
  await wait(750);
  report.overlay.nativeRegionRequests=await js('shapeCalls.length');
  report.overlay.errors=await js('errors');
  if (!observe) {
    assert.equal(report.overlay.sameSvg,true);assert.equal(report.overlay.mutations,0);
    assert.ok(report.overlay.nativeRegionRequests<=4,JSON.stringify(report.overlay));assert.deepEqual(report.overlay.errors,[]);
    report.checks.push('Streaming preserves text blocks, copy controls and context tooltip without replaying its entry animation',
      '100 unchanged pet updates perform zero DOM mutations; CSS scale transition uses at most 4 native-region requests');
  }
  report.ok = true;
}).catch(error => { report.error = error.stack; })
.finally(() => {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report)); if (win) win.destroy(); app.exit(report.ok ? 0 : 1);
});
