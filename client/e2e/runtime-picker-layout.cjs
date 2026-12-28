"use strict";
// Real composer markup, CSS and controllers; runtime responses are isolated fixtures.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  require('node:child_process').spawn(electron, [__filename, ...process.argv.slice(2)], { env, windowsHide: true, stdio: 'inherit' })
    .on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
  app.disableHardwareAcceleration();
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-runtime-layout-')));
  const out = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '../../outputs/runtime-picker-compact-20261103');
  fs.mkdirSync(out, { recursive: true });
  const report = { boundary: 'Isolated Electron rendering with production composer code; fixture runtime catalog, no Agent execution.', checks: [] };
  let win;
  const js = code => win.webContents.executeJavaScript(code, true).catch(error => {
    throw Error(error.message + '\nFixture expression: ' + code.slice(0, 220), { cause: error });
  });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(code) {
    for (let i = 0; i < 100; i++) { if (await js(`Boolean(${code})`)) return; await sleep(30); }
    throw Error('Timed out: ' + code);
  }
  async function settle() { await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'); }
  async function pointAt(selector) {
    await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'nearest',inline:'nearest'});void 0`);
    await settle();
    const point = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await settle();
    return point;
  }
  async function click(selector) {
    const point = await pointAt(selector);
    for (const type of ['mousePressed', 'mouseReleased']) await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    await settle();
  }
  async function key(key) {
    const code = { ArrowDown: 40, ArrowRight: 39, ArrowUp: 38, ArrowLeft: 37, Escape: 27, Enter: 13 }[key];
    for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',
      { type, key, code: key, windowsVirtualKeyCode: code, text: key === 'Enter' && type === 'keyDown' ? '\r' : '' });
    await settle();
  }
  async function geometry(trigger, popup) {
    return js(`(()=>{
      const b=document.querySelector(${JSON.stringify(trigger)}).getBoundingClientRect(), p=document.querySelector(${JSON.stringify(popup)}), r=p.getBoundingClientRect();
      const host=p.querySelector('.cp-runtime-rows'), rows=[...host.querySelectorAll(':scope > .cp-runtime-row[data-runtime]:not([hidden])')];
      const positions=rows.map(row=>row.getBoundingClientRect());
      const search=p.querySelector('.cp-runtime-search input'), footer=p.querySelector('.cp-runtime-footer');
      const longName=host.querySelector('[data-runtime=opencode] .cp-runtime-head b');
      const marker=longName?.getBoundingClientRect(), option=longName?.closest('[data-runtime]').getBoundingClientRect();
      const canReach=node=>{const b=node.getBoundingClientRect();return node.contains(document.elementFromPoint(b.left+8,b.top+b.height/2))};
      return {width:r.width,height:r.height,left:r.left,right:r.right,top:r.top,bottom:r.bottom,vw:innerWidth,vh:innerHeight,
        button:{left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width},placement:p.dataset.placement,
        pointer:r.left+parseFloat(p.style.getPropertyValue('--runtime-anchor-x')),
        rowHeights:positions.map(x=>x.height), ids:rows.map(x=>x.dataset.runtime),
        firstGroup:[...host.children].slice(0,3).map(x=>x.dataset.runtime||x.textContent.trim()),
        columns:new Set(positions.map(x=>Math.round(x.left))).size,
        paired:positions.length>1&&Math.abs(positions[0].top-positions[1].top)<1&&positions[0].right<=positions[1].left,
        rightPadding:Math.min(...positions.map(x=>r.right-x.right)),
        accessible:canReach(search)&&canReach(footer), parentScroll:p.closest('.cp-task')?.scrollLeft||0,
        count:p.querySelector('.cp-runtime-heading em:not([hidden])').innerText,
        longFits:!longName||marker.right<=option.right&&longName.title===longName.textContent&&getComputedStyle(longName).textOverflow==='ellipsis',
        horizontalOverflow:[host,p,footer].some(x=>x.scrollWidth>x.clientWidth+1), scrollable:host.scrollHeight>host.clientHeight,
        searchVisible:search.checkVisibility()&&search.getBoundingClientRect().bottom<=host.getBoundingClientRect().top+1,
        footerVisible:footer.checkVisibility()&&footer.getBoundingClientRect().top>=host.getBoundingClientRect().bottom-1&&
          footer.getBoundingClientRect().bottom<=r.bottom+1&&p.querySelector('[data-runtime-more]').checkVisibility()};
    })()`);
  }
  async function iconSizes(popup) {
    return js(`(()=>Object.fromEntries([...document.querySelectorAll(${JSON.stringify(popup)}+' [data-runtime]')].map(row=>{
      const id=row.dataset.runtime, mark=row.querySelector('[data-agent-brand] img, [data-agent-brand] svg, [data-agent-brand] .agent-monogram');
      const rect=mark?.getBoundingClientRect();
      return [id, rect ? {width:rect.width,height:rect.height} : null];
    })))()`);
  }
  function check(g, count) {
    assert.ok(Math.abs(g.width - Math.min(g.vw - 32, 432)) <= 1 && g.height <= g.vh - 30, JSON.stringify(g));
    assert.ok(g.left >= 15 && g.right <= g.vw - 15 && g.top >= 15 && g.bottom <= g.vh - 15, JSON.stringify(g));
    assert.equal(g.rowHeights.length, count);
    assert.ok(g.rowHeights.every(h => h >= 34 && h <= 44), JSON.stringify(g.rowHeights));
    assert.ok(g.rightPadding >= 5, JSON.stringify(g));
    assert.ok(g.searchVisible && g.footerVisible && g.accessible && g.longFits, JSON.stringify(g));
    assert.equal(g.parentScroll, 0, 'Opening the picker must not move the whole composer sideways');
    assert.equal(parseInt(g.count,10),count);
    assert.equal(g.columns, count > 1 && g.width >= 380 ? 2 : 1);
    if (count > 1) {
      assert.deepEqual(g.firstGroup, ['推荐', 'pi', 'codex-harness']);
      assert.equal(g.paired, g.columns === 2);
      assert.equal(g.scrollable, true);
    }
    assert.equal(g.horizontalOverflow, false);
    assert.ok(Math.abs(g.pointer - (g.button.left + g.button.width / 2)) <= 1.5, JSON.stringify(g));
    assert.ok(Math.abs(g.left - Math.max(16,g.button.right - g.width)) <= 1.5, JSON.stringify(g));
    if (g.placement === 'above') assert.ok(Math.abs(g.button.top - g.bottom - 10) <= 1.5, JSON.stringify(g));
    else assert.ok(Math.abs(g.top - g.button.bottom - 10) <= 1.5, JSON.stringify(g));
  }
  async function capture(name) {
    await settle();
    const shot = await win.webContents.debugger.sendCommand('Page.captureScreenshot');
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(shot.data, 'base64'));
  }
  async function checkHistoryOverlap(trigger, popup) {
    await js(`window.layoutRuntimes=layoutRuntimes.slice(0,3);
      window.dispatchEvent(new Event('agent-runtimes-changed'));
      document.querySelector('#nchatList').style.minHeight='200vh';
      const follow=ChatScrollFollow.create({_ref:state.ref});
      follow._followLatest(follow._ensureScrollFollow(document.querySelector('main')));`);
    await settle();
    const center = await pointAt('#nchatScroll');
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
      { type:'mouseWheel', ...center, deltaX:0, deltaY:-360 });
    const jump = '.nchat-jump-latest';
    await until(`document.querySelector('${jump}')?.checkVisibility()`);
    const { x, y } = await pointAt(jump);
    const hit = selector => js(`document.querySelector('${selector}').contains(document.elementFromPoint(${x},${y}))`);
    assert.ok(await hit(jump), 'Jump to latest is clickable while reading history');
    const top = await js("document.querySelector('#nchatScroll').scrollTop");
    await click(trigger);
    await until(`document.querySelectorAll('${popup} [data-runtime]').length===3`);
    await capture('chat-history-picker');
    assert.ok(await hit(popup), 'The runtime picker must receive clicks over the jump button');
    await key('Escape');
    assert.equal(await js("document.querySelector('#nchatScroll').scrollTop"), top);
    assert.ok(await hit(jump), 'Closing the picker restores the jump button hit target');
    await click(jump);
    await until(`document.querySelector('${jump}').hidden`);
    assert.ok(await js(`(()=>{const s=document.querySelector('#nchatScroll');return s.scrollHeight-s.clientHeight-s.scrollTop<=2})()`));
    report.checks.push({surface:'chat',case:'runtime picker covers jump to latest while reading history'});
  }
  async function checkInteraction(surface, trigger, popup) {
    const input = popup + ' .cp-runtime-search input';
    const rows = popup + ' .cp-runtime-row[data-runtime]';
    const info = `document.querySelector('${popup} .cp-runtime-info').innerText`;
    const visible = `Array.from(document.querySelectorAll('${rows}')).filter(x=>x.checkVisibility()).map(x=>x.dataset.runtime)`;
    const focused = () => js('document.activeElement.dataset.runtime');
    const isOpen = `document.querySelector('${popup}').checkVisibility()`;
    await pointAt(popup + ' [data-runtime=codex]');
    assert.match(await js(info), /个人账号/);
    assert.match(await js(info), /0\.164\.0/);
    assert.match(await js(info), /可用/);
    await capture(surface + '-hover');
    await click(input);
    await key('ArrowDown');
    assert.equal(await focused(), 'pi');
    await key('ArrowRight');
    assert.equal(await focused(), 'codex-harness');
    await key('ArrowDown');
    assert.equal(await focused(), 'codex');
    assert.match(await js(info), /个人账号/);
    await key('ArrowLeft');
    assert.equal(await focused(), 'opencode');
    assert.match(await js(info), /企业模型/);
    await key('ArrowUp');
    assert.equal(await focused(), 'pi');
    await click(input);
    await win.webContents.debugger.sendCommand('Input.insertText', { text: 'zErOcLaW' });
    await until(`${visible}.length === 1`);
    assert.deepEqual(await js(visible), ['zeroclaw']);
    assert.match(await js(`document.querySelector('${popup} .cp-runtime-heading em:not([hidden])').innerText`), /^1\s*\/\s*26$/);
    await capture(surface + '-filtered');
    await win.webContents.debugger.sendCommand('Input.insertText', { text: 'no-match' });
    await until(`${visible}.length === 0`);
    assert.equal(await js(`document.querySelector('${popup} .cp-runtime-empty').innerText`), '没有匹配的底座');
    await key('Escape');
    assert.equal(await js(isOpen), true);
    assert.equal(await js(`document.querySelector('${input}').value`), '');
    assert.equal((await js(visible)).length, 26);
    await win.webContents.debugger.sendCommand('Input.insertText', { text: 'Cursor' });
    await until(`${visible}.length === 0`);
    await key('ArrowDown'); await key('Enter');
    assert.equal(await js(isOpen), true);
    assert.equal(await js(`document.querySelector('${popup} [data-runtime=cursor]') === null`), true);
    assert.match(await js(`document.querySelector('${popup} [data-runtime-missing=cursor]').title`), /需登录/);
    await key('Escape');
    await key('Escape');
    assert.equal(await js(isOpen), false);
    await click(trigger);
    await click(input);
    await win.webContents.debugger.sendCommand('Input.insertText', { text: 'qwen' });
    await until(`${visible}.length === 1`);
    await key('ArrowDown');
    assert.equal(await focused(), 'qwen');
    await key('Enter');
    await until(`!${isOpen} && document.querySelector('${trigger}').textContent.includes('Qwen')`);
    await click(trigger);
    await until(`${visible}.length === 26`);
    assert.equal(await js(`document.querySelector('${popup} .cp-runtime-row.on')?.dataset.runtime`), 'qwen');
    assert.equal(await js(`document.querySelector('${popup} [data-runtime-more]').innerText.trim()`), '管理底座');
    await click(popup + ' [data-runtime-more]');
    assert.equal(await js('agentManagementOpened'), 1);
    if (await js(isOpen)) await click(trigger);
    if (surface === 'chat') {
      assert.deepEqual(await js('calls'), [{ ref: 'same-conversation', agentId: 'qwen' }]);
    } else {
      assert.equal(await js('fixtureCalls.some(call=>call[0]==="send")'), false);
    }
    report.checks.push({ surface, case: 'hover, arrow navigation, search, no results, Escape, Enter and management' });
  }
  app.whenReady().then(async () => {
    win = new BrowserWindow({ show: false, width: 1600, height: 950, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
    win.webContents.debugger.attach('1.3');
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*'] }, (_, done) => done({ cancel: true }));
    for (const [surface,fixture] of [['chat','fixtures/conversation-runtime-picker.html'],
      ['new-chat','../tests/composer-menu.html'], ['compact','fixtures/cloud-start-compose.html']]) {
      await win.loadFile(path.join(__dirname, fixture));
      const trigger = surface === 'chat' ? '#nchatRuntime' : '#cpRuntime', popup = surface === 'chat' ? '.nchat-runtime-pop' : '#cpRuntimePop';
      await until(`document.querySelector(${JSON.stringify(trigger)})`);
      const runtimes = require('../main/agent-runtime/runtime-catalog').runtimes().filter(row => row.id !== 'cursor').slice(0,26).map(({id,displayName,order,group,modelMode}) => {
        const version = id === 'codex' ? '0.164.0' : '2.5.0';
        if (id === 'opencode') displayName = 'OpenCode enterprise workspace development tools';
        return { id, displayName, version, order, group, modelMode, availability: {ok:true,version} };
      });
      await js(`window.layoutRuntimes=window.runtimes=${JSON.stringify(runtimes)};
        window.agentManagementOpened=0;window.openAgentsEntry=()=>{agentManagementOpened++;};
        window.draft=document.querySelector('${surface === 'chat' ? '#nchatInput' : '#cpInput'}');
        draft.value='Unsent draft';draft.dispatchEvent(new Event('input',{bubbles:true}));
        const signedOut={id:'cursor',displayName:'Cursor Agent',modelMode:'account',availability:{ok:false,state:'unauthed'}};
        window.runtimeReply=()=>({ok:true,runtimes:[...layoutRuntimes,signedOut],availableRuntimes:layoutRuntimes,missing:[signedOut]});
        soduWorkAPI.conversationSession.runtimes=async()=>runtimeReply();
        soduWorkAPI.conversationSession.conversationRuntimes=async()=>runtimeReply();
        soduWorkAPI.conversationSession.probe=async id=>({ok:true,version:layoutRuntimes.find(r=>r.id===id)?.version});
        window.dispatchEvent(new Event('agent-runtimes-changed'));void 0`);
      // The full workspace includes a sidebar. Exercise the standalone composer
      // for viewports below the native main window's minimum width.
      const sizesToCheck = surface === 'compact' ? [[500,960,1.25]] :
        [[1440,900,1],[900,700,1],[960,520,1],surface==='chat'?[500,760,1.25]:[1040,680,1.25]];
      for (const [width, height, zoom] of sizesToCheck) {
        win.setSize(width,height);win.webContents.setZoomFactor(zoom);await sleep(100);
        await click(trigger);
        await until(`document.querySelector(${JSON.stringify(popup)})?.querySelectorAll('[data-runtime]').length===26`);
        await settle();
        const g=await geometry(trigger,popup);
        await capture(surface+'-'+width);
        check(g,26);
        assert.deepEqual(g.ids, runtimes.map(row=>row.id));
        const sizes=await iconSizes(popup);
        for (const size of Object.values(sizes)) {
          assert.ok(Math.abs(size.width-19)<.1 && Math.abs(size.height-19)<.1,JSON.stringify(size));
        }
        report.checks.push({surface,width,height,zoom,...g,iconSizes:sizes});
        if (width===1440) await checkInteraction(surface,trigger,popup);
        else await click(trigger);
      }
      if (surface === 'compact') continue;
      win.webContents.setZoomFactor(1);win.setSize(1600,950);await sleep(80);
      await click(trigger);await settle();
      win.setSize(900,700);await sleep(100);await settle();
      check(await geometry(trigger,popup),26);
      const last=runtimes.at(-1);
      await click(popup+' [data-runtime="'+last.id+'"]');
      await until(`document.querySelector(${JSON.stringify(trigger)}).textContent.includes(${JSON.stringify(last.displayName)})`);
      assert.equal(await js('draft.value'),'Unsent draft');
      report.checks.push({surface,case:'resize-open-picker-and-select-last-scrolled-runtime'});
      if (surface === 'chat') await checkHistoryOverlap(trigger, popup);
      win.setSize(1600,950);await sleep(80);
      await js('window.layoutRuntimes=layoutRuntimes.slice(0,1);window.dispatchEvent(new Event("agent-runtimes-changed"));void 0');
      await click(trigger);await until(`document.querySelector(${JSON.stringify(popup)}).querySelectorAll('[data-runtime]').length===1`);
      const single=await geometry(trigger,popup);check(single,1);assert.equal(single.footerVisible,true);
      assert.ok(single.height<200,JSON.stringify(single));
      await capture(surface+'-single-runtime');report.checks.push({surface,case:'single-runtime-with-management',...single});
      assert.deepEqual(await js(surface==='chat'?'errors':'fixtureErrors'),[]);
      await click(trigger);
    }
    report.ok=true;fs.writeFileSync(path.join(out,'layout-report.json'),JSON.stringify(report,null,2));
    console.log('PASS: 26 runtimes on both composer surfaces, search, keyboard, pointer, footer details, management, single runtime and 125% zoom');app.exit(0);
  }).catch(error=>{report.error=error.stack;fs.writeFileSync(path.join(out,'layout-report.json'),JSON.stringify(report,null,2));console.error(error);app.exit(1);});
}
