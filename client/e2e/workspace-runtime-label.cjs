'use strict';
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const child = require('node:child_process').spawn(electron, [__filename, ...process.argv.slice(2)], { env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => { child.kill(); process.exitCode = 1; }, 90000);
  child.on('exit', code => { clearTimeout(timer); process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
  const client = path.resolve(__dirname, '..'), output = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(client, '../outputs/workspace-runtime-label');
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-runtime-label-')));
  fs.mkdirSync(output, { recursive: true });
  const report = { ok: false, boundary: 'Production history reconciliation, icon rendering and styles in isolated Electron with synthetic whole-conversation provenance; network blocked.', cases: [], screenshots: [] };
  const read = file => fs.readFileSync(path.join(client, file), 'utf8');
  let win;
  const js = code => win.webContents.executeJavaScript(code, true);
  async function setup() {
    await win.loadFile(path.join(__dirname, 'fixtures/library.html'));
    const sheets = [...read('desk.html').matchAll(/<link\s+rel=["']stylesheet["']\s+href=["']([^"']+)["']/g)].map(match => match[1]);
    const urls = sheets.map(file => require('node:url').pathToFileURL(path.join(client, file)).href);
    await js(`(()=>{const base=document.createElement('base');base.href=${JSON.stringify(require('node:url').pathToFileURL(client + path.sep).href)};document.head.prepend(base)})()`);
    await js(`(async()=>{document.querySelectorAll('link[rel=stylesheet]').forEach(e=>e.remove());await Promise.all(${JSON.stringify(urls)}.map(href=>new Promise((resolve,reject)=>{const e=document.createElement('link');e.rel='stylesheet';e.href=href;e.onload=resolve;e.onerror=reject;document.head.append(e)})));})()`);
    for (const file of ['components/panels/agent-brand.js', 'components/panels/panels-chat-chrome.js',
      'components/workspace/workspace-chat-history.js', 'components/workspace/workspace-chat-list.js']) await js(read(file) + '\nvoid 0;');
    await js(`document.documentElement.dataset.workspaceView='create';document.documentElement.dataset.workspaceLayout='conversation';document.documentElement.dataset.skin='box';
      document.body.innerHTML='<div class="workspace-shell"><nav class="ws-rail"></nav><aside class="ws-side"><div id="wsSideScroll"><section id="wsPinnedBox"><div id="pinned"></div></section><section id="wsChatsBox" class="ws-list"><div class="ws-list-title">最近聊天</div><div id="chats"></div></section></div></aside><main class="nchat-main" style="z-index:2"></main></div>';
      window.ctx={...WorkspaceChatHistory,root:document.querySelector('.workspace-shell'),active:'create',activeChatId:'',chatItems:[],chatNames:new Map(),wsT:(_k,f)=>f,icon:()=>'',mount:()=>{},_empty:()=>{}};
      ctx.chats=document.querySelector('#chats');ctx.pinnedChats=document.querySelector('#pinned');window.list=WorkspaceChatList.create(ctx);Object.assign(ctx,list);
      window.WorkspaceShell=list;
      const main=document.querySelector('.nchat-main');main.innerHTML=ChatChrome.header();ChatChrome.bind(main,()=>({}));
      window.openedChats=[];window.WorkspaceHost={open:(page,options)=>{
        openedChats.push({page,options});ChatChrome.resume(options.chatTitle);ChatChrome.identify(options.chatId);
      }};
      void 0;`);
  }
  async function header(id = '') {
    if (id) await js(`document.querySelector('[data-chat-id="${id}"]').click()`);
    return js(`(async()=>{
      const e=document.querySelector('.nchat-head-title .nchat-runtimes');
      const images=[...e.querySelectorAll('img')];
      await Promise.all(images.map(image=>image.decode()));
      const marks=[...e.querySelectorAll('[data-agent-brand]')];
      const title=document.querySelector('#nchatTitle'), rect=e.getBoundingClientRect();
      return {text:e.textContent,hidden:e.hidden,width:e.clientWidth,scrollWidth:e.scrollWidth,
        label:e.getAttribute('aria-label'),hint:e.title,titleHint:title.title,
        icons:marks.map(n=>n.dataset.agentBrand),imagesLoaded:images.every(n=>n.complete&&n.naturalWidth>0),
        titleWidth:title.clientWidth,titleOverflow:getComputedStyle(title).textOverflow,titleClipped:title.scrollWidth>title.clientWidth,
        titleEnd:title.getBoundingClientRect().right,start:rect.left,end:rect.right,
        marks:marks.map(n=>n.getBoundingClientRect().toJSON()),actions:document.querySelector('.nchat-head-actions').getBoundingClientRect().left};
    })()`);
  }
  app.whenReady().then(async () => {
    win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, done) => done({ cancel: true }));
    await setup();
    await js(`list.upsertChat({localId:'draft-harness',title:'你好',adapterId:'codex-harness',pending:true,state:'starting',at:1000});void 0;`);
    assert.equal((await header()).hidden, true, 'An unsent selection is not execution provenance');
    assert.doesNotMatch(await js(`document.querySelector('.ws-chat').getAttribute('aria-label')`), /Codex Harness/);
    const saved = [
      {id:'saved-harness',title:'你好',adapterId:'claude',usedHarnesses:['pi','codex-harness','Pi','harness2','Google Harness²'],state:'completed',live:false,at:1000},
      {id:'native',title:'使用 Codex 整理资料',adapterId:'codex',usedHarnesses:['codex'],at:900},
      {id:'legacy',title:'旧记录兼容',runtime:'codex-harness',at:800},
      {id:'unused',title:'尚未开始的需求草稿',adapterId:'pi',usedHarnesses:[],at:700},
      {id:'many',title:'多种底座一起完成的长期工作'.repeat(5),adapterId:'pi',usedHarnesses:['pi','codex-harness','harness2','codex','claude','qwen','dsh','opencode','pi'],at:600},
    ];
    await js(`list.setChats(${JSON.stringify(saved)});localStorage.setItem('fixture-history',JSON.stringify(ctx.chatItems));void 0;`);
    const sessions = [];
    for (const item of saved) sessions.push(await header(item.id));
    assert.deepEqual(sessions.map(row => row.icons), [['pi','codex-harness','custom'],['codex'],['codex-harness'],[],['pi','codex-harness','custom','codex','custom','qwen','dsh','opencode']]);
    assert.ok(sessions.every(row=>row.text===''), 'Harness names are no longer visible text');
    assert.ok(sessions.every((row,i)=>row.hidden===(saved[i].id==='unused')&&row.imagesLoaded));
    assert.equal(sessions[0].label, 'Pi、Codex Harness、Google Harness²');
    assert.equal(sessions[0].hint, sessions[0].label);
    assert.equal(sessions[4].titleHint, saved[4].title);
    assert.equal(await js(`document.querySelectorAll('.ws-chat-row [data-agent-brand]').length`), 0);
    await header('saved-harness');
    report.cases.push('Whole-conversation provenance renders each canonical harness once and ignores the current unused selection');
    await js(`list.updateChatState({sessionId:'saved-harness',presence:{...ctx.chatItems.find(c=>c.id==='saved-harness'),usedHarnesses:['pi','codex-harness','harness2','qwen']}});localStorage.setItem('fixture-history',JSON.stringify(ctx.chatItems));void 0;`);
    assert.deepEqual((await header()).icons, ['pi','codex-harness','custom','qwen']);
    assert.match(await js(`document.querySelector('[data-chat-id="saved-harness"]').getAttribute('aria-label')`), /Pi、Codex Harness、Google Harness²、Qwen Code/);
    report.cases.push('A provenance-only live update repaints icons even when title, state and live status are unchanged');
    await setup();
    await js(`list.setChats(JSON.parse(localStorage.getItem('fixture-history')));void 0;`);
    assert.deepEqual((await header('saved-harness')).icons, ['pi','codex-harness','custom','qwen']);
    report.cases.push('Reload restores the complete saved provenance and keeps native Codex distinct from Codex Harness');
    await js(`list.upsertChat({id:'automation-draft',title:'8分钟后提醒我',adapterId:'pi',usedHarnesses:[],
      count:0,workOnly:true,draftAdapterId:'qwen',state:'idle',live:false,at:650});void 0;`);
    assert.deepEqual((await header('automation-draft')).icons, ['qwen']);
    for (const id of ['codex-harness', 'dsh', 'pi']) {
      await js(`list.updateChatState({kind:'work-draft-selection-saved',sessionId:'automation-draft',
        presence:{...ctx.chatItems.find(c=>c.id==='automation-draft'),draftAdapterId:${JSON.stringify(id)}}});void 0;`);
      const selected = await header();
      assert.deepEqual(selected.icons, [id]);
      assert.match(selected.label, /已选底座/);
      assert.equal(await js(`document.querySelector('[data-chat-id="automation-draft"]').title`), '');
      assert.match(await js(`document.querySelector('[data-chat-id="automation-draft"]').getAttribute('aria-label')`), /已选底座/);
      assert.deepEqual(await js(`ctx.chatItems.find(c=>c.id==='automation-draft').usedHarnesses`), []);
    }
    await js(`localStorage.setItem('fixture-history',JSON.stringify(ctx.chatItems));void 0;`);
    await setup();
    await js(`list.setChats(JSON.parse(localStorage.getItem('fixture-history')));void 0;`);
    assert.deepEqual((await header('automation-draft')).icons, ['pi']);
    report.cases.push('Automation drafts show the selected runtime and repaint repeated selection-only updates; reload preserves the selection without fabricating execution');
    await js(`list.updateChatState({sessionId:'automation-draft',presence:{id:'automation-draft',
      title:'8分钟后提醒我',live:true,state:'running',usedHarnesses:['qwen']}});void 0;`);
    assert.deepEqual((await header()).icons, ['qwen']);
    assert.match(await js(`document.querySelector('[data-chat-id="automation-draft"]').getAttribute('aria-label')`), /Qwen Code$/);
    report.cases.push('Execution replaces draft selection with actual runtime provenance and clears the draft marker');
    for (const width of [220, 180, 320]) {
      await js(`document.documentElement.style.setProperty('--ws-side-w','${width}px');void 0;`);
      await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      assert.ok(await js(`[...document.querySelectorAll('.ws-chat-row')].every(row=>
        row.clientWidth>=row.scrollWidth && row.querySelector('.ws-chat-title').clientWidth>12 && !row.querySelector('[data-agent-brand]'))`));
      const single = await header('native'), four = await header('saved-harness'), many = await header('many');
      assert.equal(await js(`document.querySelector('.nchat-head-title > svg') === null`), true);
      assert.equal(many.titleWidth, 320);
      assert.ok(four.titleWidth < single.titleWidth && single.titleWidth < many.titleWidth);
      assert.ok(many.titleClipped && many.titleOverflow === 'ellipsis');
      for (const h of [single, four, many]) assert.ok(h.start - h.titleEnd > 0 && h.start - h.titleEnd <= 12);
      assert.equal(many.actions, single.actions);
      assert.equal(single.width, single.marks[0].width);
      assert.equal(four.marks.length, 4);
      assert.ok(four.marks.every((mark,i) => !i || mark.left >= four.marks[i-1].right + 4));
      assert.ok(many.width > four.width && many.width <= 134);
      assert.equal(many.marks.length, 8);
      assert.ok(many.width >= many.scrollWidth && many.titleEnd <= many.start && many.end <= many.actions);
      assert.ok(many.marks.every((mark,i) => mark.width === single.width && mark.left >= many.start && mark.right <= many.end + 0.5 &&
        (!i || (mark.left > many.marks[i-1].left && mark.left < many.marks[i-1].right))), JSON.stringify(many));
      assert.ok(many.imagesLoaded, 'All brand icons resolve to actual local assets');
      const file = path.join(output, `sidebar-${width}.png`);
      fs.writeFileSync(file, (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
      report.screenshots.push(file); report.cases.push(`Sidebar ${width}px leaves room for titles, eight header icons overlap without clipping`);
    }
    await js(`openedChats.length=0;document.querySelector('[data-chat-id="native"]').focus();void 0;`);
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});
    win.webContents.sendInputEvent({type:'char',keyCode:'\r'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(await js(`openedChats[0]?.options.chatId`), 'native');
    assert.deepEqual((await header()).icons, ['codex']);
    report.cases.push('Keyboard navigation still opens the same conversation while preserving its harness identity');
    const stable = await js(`(async () => {
      list.setChats([...ctx.chatItems, {id:'cloud-history', cloud:true, title:'Cloud history', usedHarnesses:['pi'], at:500}]);
      const scroller = document.querySelector('#wsSideScroll');
      scroller.style.cssText = 'height:100px;overflow-y:auto;flex:none';
      scroller.scrollTop = 24;
      const offset = scroller.scrollTop;
      const snapshot = [...ctx.chats.children].map(row => ({
        row, y:row.getBoundingClientRect().top, title:row.querySelector('.ws-chat-title').firstChild,
      }));
      const unchanged = () => offset > 0 && scroller.scrollTop === offset && snapshot.every(({row,y,title}, i) =>
        row === ctx.chats.children[i] && row.getBoundingClientRect().top === y &&
        row.querySelector('.ws-chat-title').firstChild === title);
      for (const id of ['cloud-history','native','cloud-history']) {
        document.querySelector('[data-chat-id="' + id + '"]').click();
        if (!unchanged()) return 'selection';
        const icon = document.querySelector('.nchat-runtimes [data-agent-brand]');
        if (icon?.dataset.agentBrand !== (id==='native' ? 'codex' : 'pi')) return 'incorrect header icon';
        await new Promise(requestAnimationFrame);
        list.setChats(ctx.chatItems.slice());
        if (document.querySelector('.nchat-runtimes [data-agent-brand]') !== icon) return 'icon remounted';
        if (!unchanged()) return 'history refresh';
        if (ctx.chats.querySelector('[aria-current="page"]')?.dataset.chatId !== id) return 'selection lost';
      }
      return 'stable';
    })()`);
    assert.equal(stable, 'stable', 'Switching chats and refreshing history must preserve the sidebar rows, labels, icons and scroll position');
    report.cases.push('Cloud chat selection and unchanged history refresh preserve row positions and rendered contents');
    report.ok = true;
  }).catch(error => { report.error = error.stack || String(error); }).finally(() => {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
    if (win && !win.isDestroyed()) win.destroy(); app.exit(report.ok ? 0 : 1);
  });
}
