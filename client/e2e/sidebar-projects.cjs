'use strict';
// Actual Electron, production preload and renderer. History and directory picker
// are isolated fixtures: no business data, model calls or settings are changed.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw Error('Absolute evidence path required');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-sidebar-projects-')));
const report = { ok: false, cases: [], screenshots: [] };
let win, picks = 0, finishArchive, accountUnavailable = false, localRevision = 0;
let localRows = [];
// These account-directory fixtures exercise private grouping and late account
// replies. Runtime labels do not imply a native transcript in this empty profile.
const rows = Array.from({ length: 50 }, (_, i) => ({ id: 'chat-' + i,
  title: ['合同审核与修改建议', '本周产品进展', '讨论客户需求', '整理交付资料'][i % 4] + (i > 3 ? ' ' + i : ''),
  adapterId: ['pi', 'codex', 'opencode'][i % 3], accountProjection: true,
  at: 1000 - i, state: i === 0 ? 'running' : 'completed' }));
ipcMain.handle('pi-session-history', require('./fixtures/history-ipc.cjs').create(() =>
  accountUnavailable ? { ok: false, reason: 'Fixture account unavailable' } : { ok: true, chats: rows }, {
  local: options => ({ ok: true, chats: localRows, next: null,
    localCatalog: { workspace: 'sidebar-project-fixture', revision: localRevision,
      ...(options.catalogRevision === localRevision ? {} : { items: localRows.map(row => ({ id: row.id,
        historyAliasIds: row.historyAliasIds || [], originIds: row.source?.id ? [row.source.id] : [] })) }) } }),
}));
ipcMain.handle('recent-workspace-get', () => ({ ok: true, dir: '' }));
ipcMain.handle('pi-session-pick-cwd', () => { picks++; return { ok: true, dir: 'C:\\Work\\paperclip', name: 'paperclip' }; });
ipcMain.handle('pi-session-history-delete', (_, id) => {
  const i = rows.findIndex(r => r.id === id); if (i >= 0) rows.splice(i, 1); return { ok: true };
});
ipcMain.handle('pi-session-history-archive', () => new Promise(resolve => { finishArchive = () => resolve({ ok: true }); }));
ipcMain.handle('pi-session-history-restore', () => ({ ok: true }));
let publishedOrder;
ipcMain.handle('device-direct-sidebar-order', (_, value) => { publishedOrder = value; return true; });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = code => win.webContents.executeJavaScript(code, true);
async function reload() {
  const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.webContents.reload(); await loaded;
}
async function until(code) { for (let i = 0; i < 100; i++) { if (await js(code)) return; await delay(40); } throw Error('Timed out: ' + code); }
async function shot(name) { const file = path.join(output, name + '.png'); fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG()); report.screenshots.push(file); }
async function run() {
  win = new BrowserWindow({ show: false, width: 1080, height: 820, webPreferences: {
    preload: path.join(__dirname, '../preload.js'), contextIsolation: true, nodeIntegration: false,
    offscreen: true, backgroundThrottling: false,
  } });
  await win.loadFile(path.join(__dirname, 'fixtures/sidebar-projects.html'));
  await until('document.querySelectorAll(".ws-chat-row").length===50');
  const edges = await js(`(() => {
    const scroll = document.querySelector('#wsSideScroll');
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const {right} = rect('.ws-side'), y = rect('#wsSideScroll').top + 20;
    const header = rect('.ws-new-chat'), gutter = scroll.offsetWidth - scroll.clientWidth;
    return {
      overflowing: scroll.scrollHeight > scroll.clientHeight,
      gap: right - rect('#wsSideScroll').right,
      aligned: ['.ws-projects-heading', '#wsChatsBox'].every(selector => {
        const row = rect(selector);
        return row.left === header.left && row.right + gutter === header.right;
      }),
      targets: [-3, 3].map(dx => document.elementFromPoint(right + dx, y)?.id)
    };
  })()`);
  assert.deepEqual(edges, { overflowing:true, gap:0, aligned:true, targets:['wsSideScroll','wsResizer'] });
  report.cases.push('The scrollbar touches the divider, preserves row insets and remains draggable separately from the resize handle.');
  assert.equal(await js('!!document.querySelector("#wsAccountChatsBox,#wsAccountChats")'), false,
    'All eligible history uses the existing project, pinned and recent organization');
  await js(`window.marqueeRow=row('chat-0');window.marqueeTitle=marqueeRow.querySelector('.ws-chat-title-text');window.originalTitle=marqueeTitle.textContent;
    window.titleOffset=()=>{const transform=getComputedStyle(marqueeTitle).transform;return transform==='none'?0:new DOMMatrixReadOnly(transform).m41};
    marqueeTitle.textContent='这是需要完整阅读的长会话标题，用于确认悬停后可以缓慢滚动看到最后的内容';marqueeRow.dispatchEvent(new MouseEvent('mouseenter'))`);
  await until('titleOffset() < -8');
  await js("marqueeRow.dispatchEvent(new MouseEvent('mouseleave'))");
  await until('titleOffset() === 0');
  await js("marqueeTitle.textContent='短标题';marqueeRow.dispatchEvent(new MouseEvent('mouseenter'))");
  await delay(850); assert.equal(await js('titleOffset()'), 0);
  await js("marqueeRow.dispatchEvent(new MouseEvent('mouseleave'));marqueeTitle.textContent=originalTitle");
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await js("marqueeTitle.textContent='减少动画时保留完整辅助阅读名称，不自动滚动很长很长的会话标题';marqueeRow.dispatchEvent(new MouseEvent('mouseenter'))");
  await delay(850); assert.equal(await js('titleOffset()'), 0);
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
  await js("marqueeRow.dispatchEvent(new MouseEvent('mouseleave'));marqueeRow.querySelector('.ws-chat').blur();marqueeRow.querySelector('.ws-chat').focus()");
  await until('titleOffset() < -8');
  await js("marqueeRow.querySelector('.ws-chat').blur()"); await until('titleOffset() === 0');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:false});
  win.webContents.debugger.detach();
  await shot('00-long-title-hover');
  await js('marqueeTitle.textContent=originalTitle');
  report.cases.push('overflowing titles scroll on hover and reset on leave; short titles and reduced motion stay still; keyboard focus scrolls');
  assert.equal(await js('getComputedStyle(document.querySelector("[data-view=schedules]")).color'),
    await js('getComputedStyle(document.querySelector(".ws-chat")).color'));
  await js('document.querySelector("#wsProjectAdd").click()');
  await until('!!document.querySelector(".ws-project-dialog[open]")');
  assert.equal(await js('document.activeElement.id'), 'wsProjectName');
  assert.equal(await js('getComputedStyle(document.querySelector("#wsProjectName")).outlineStyle'), 'none');
  assert.equal(await js('getComputedStyle(document.querySelector("#wsProjectName")).boxShadow'), 'none');
  assert.notEqual(await js('getComputedStyle(document.querySelector(".ws-project-name")).boxShadow'), 'none');
  assert.ok(await js('Math.abs(document.querySelector(".ws-project-name>span").getBoundingClientRect().height-document.querySelector("#wsProjectName").getBoundingClientRect().height)<1'));
  await shot('01-create-project');
  // Change skins without recreating the dialog. A returned single-color skin
  // must clear the Box gradient as well as restore light button text.
  const actions = await js(`(() => {
    const root = document.documentElement, previous = {...root.dataset};
    const style = selector => getComputedStyle(document.querySelector(selector));
    const themes = [['diamond','vivid','diamond'],['box','vivid','box'],['bear','ruby','ruby']];
    const samples = themes.map(([character,theme,skin]) => {
      Object.assign(root.dataset,{character,theme,skin});
      const save=style('.ws-project-save');
      return {gradient:save.backgroundImage !== 'none', color:save.color, fill:save.backgroundColor,
        ring:style('.ws-project-name').borderColor, option:style('#wsBusinessProject option:checked').backgroundImage};
    });
    for (const key of ['character','theme','skin']) {
      if (previous[key] === undefined) delete root.dataset[key];
      else root.dataset[key] = previous[key];
    }
    return samples;
  })()`);
  assert.deepEqual(actions.map(s => s.gradient), [false, true, false]);
  assert.notEqual(actions[1].color, actions[0].color);
  assert.equal(actions[2].color, actions[0].color);
  for (const index of [0,2]) assert.equal(actions[index].fill, actions[index].ring);
  if (await js("CSS.supports('appearance:base-select') && matchMedia('(forced-colors:none)').matches")) {
    assert.match(actions[1].option, /linear-gradient/);
  }
  report.cases.push('open project dialog follows the current primary, focus and selected option colors');
  await js('document.querySelector(".ws-project-form").requestSubmit()');
  assert.equal(await js('document.querySelector(".ws-project-error").hidden'), false);
  await js('document.querySelector(".ws-project-folder-add").click()');
  await until('document.querySelector("#wsProjectName").value==="paperclip"');
  assert.equal(picks, 1);
  await js('document.querySelector(".ws-project-save").click()');
  assert.equal(await js('document.querySelector(".ws-project-toggle span").textContent'), 'paperclip');
  assert.deepEqual(await js('opens.map(item=>[item.key,item.options.newSession,item.options.cwd,item.options.sidebarProjectId===projectId()])'),
    [['create', true, 'C:\\Work\\paperclip', true]], 'a new project with a folder becomes the new-session workspace');
  report.cases.push('create project, validate empty name, choose source folder through IPC without changing workdir; the new session uses that folder');
  await js('opens.length=0;document.querySelector(".ws-project-edit").click();document.querySelector("#wsProjectName").value="产品孵化";document.querySelector(".ws-project-save").click()');
  assert.equal(await js('document.querySelector(".ws-project-toggle span").textContent'), '产品孵化');
  assert.equal(await js('opens.length'), 0, 'editing a project keeps the current session');
  await js('window.firstProject=projectId();drag("chat-1",firstProject);drag("chat-2",firstProject,"chat-1")');
  assert.deepEqual(await js('[...document.querySelectorAll(".ws-project-chats .ws-chat")].map(el=>el.dataset.chatId)'), ['chat-2', 'chat-1']);
  assert.equal(await js('opens.length'), 0);
  const projectKey = await js('firstProject');
  assert.equal(publishedOrder.account, 'employee');
  assert.deepEqual(publishedOrder.order.projects.find(p => p.id === projectKey).items, ['chat-2', 'chat-1']);
  await js('drag("chat-0","pinned");drag("chat-2","pinned","chat-0")');
  assert.deepEqual(await js('[...document.querySelectorAll("#wsPinnedChats .ws-chat")].map(el=>el.dataset.chatId)'), ['chat-2', 'chat-0']);
  await js('drag("chat-2","recent","chat-3")');
  assert.equal(await js('row("chat-2").parentElement.id'), 'wsChats');
  assert.equal(await js('document.querySelectorAll(".ws-chat-row").length'), 50);
  assert.equal(await js('document.querySelectorAll("[data-chat-dragging],.is-drop-target,.is-drop-before").length'), 0);
  report.cases.push('real DOM drag handlers move/reorder between project, pinned and recent; no duplicates or accidental navigation');
  await delay(350);
  await js('row("chat-3").querySelector(".ws-chat-more").click();row("chat-3").querySelector(".ws-chat-move").click()');
  await until('!!document.querySelector(".ws-project-move-dialog[open]")');
  await js('document.querySelector("[data-move-to=\\""+firstProject+"\\"]").click()');
  assert.equal(await js('row("chat-3").closest(".ws-project").dataset.projectId'), await js('firstProject'));
  await js('row("chat-0").querySelector(".ws-chat-pin").click()');
  assert.equal(await js('row("chat-0").parentElement.id'), 'wsChats');
  await js('row("chat-0").querySelector(".ws-chat-pin").click()');
  assert.equal(await js('row("chat-0").parentElement.id'), 'wsPinnedChats');
  report.cases.push('keyboard-accessible move dialog and existing pin button share the same placement state');
  await js('document.querySelector(".ws-project-toggle").click()');
  assert.equal(await js('document.querySelector(".ws-project-chats").hidden'), true);
  await reload(); await until('document.querySelectorAll(".ws-chat-row").length===50');
  assert.equal(await js('document.querySelector(".ws-project-toggle span").textContent'), '产品孵化');
  assert.equal(await js('document.querySelector(".ws-project-chats").hidden'), true);
  assert.equal(await js('row("chat-0").parentElement.id'), 'wsPinnedChats');
  await js('document.querySelector(".ws-project-toggle").click();document.querySelector("#wsSideScroll").scrollTop=180');
  await shot('02-organized-sidebar');
  // An older cloud entry remains a valid saved navigation target. Merely
  // labelling an account fixture as Pi does not prove a local archive exists.
  await js('WorkspaceShell.upsertChat({id:"chat-1",cloud:true});WorkspaceShell.upsertChat({id:"chat-3",cloud:true})');
  const newer = Array.from({ length: 50 }, (_, i) => ({ id: 'new-' + i, title: '新会话 ' + i, at: 3000 - i }));
  await js('WorkspaceShell.setChats(' + JSON.stringify(newer) + ')');
  assert.ok(await js('!!row("chat-1")&&!!row("chat-3")'));
  report.cases.push('project name, collapsed state, pin placement persist after reload; grouped old chats outlive latest-50 history window');
  await js('document.querySelector(".ws-project-edit").click()');
  assert.equal(await js('document.querySelector(".ws-project-folder span").textContent'), 'paperclip');
  await js('document.documentElement.dataset.theme="warm"');
  await shot('03-edit-project-warm');
  assert.equal(await js('getComputedStyle(document.querySelector(".ws-project-dialog")).backgroundColor'), 'rgb(255, 253, 250)');
  win.setSize(760, 560);
  report.smallWindow = { bounds: win.getBounds(), content: win.getContentSize(),
    viewport: await js('({width:innerWidth,height:innerHeight,ratio:devicePixelRatio})') };
  // Hidden offscreen Windows bounds may round up by one device-independent pixel.
  await until(`innerWidth <= ${report.smallWindow.bounds.width} && innerHeight <= ${report.smallWindow.bounds.height}`);
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.ok(await js('document.querySelector(".ws-project-dialog").getBoundingClientRect().right<=innerWidth'));
  assert.ok(await js('document.querySelector(".ws-project-dialog").getBoundingClientRect().bottom<=innerHeight'));
  await shot('04-small-window');
  await js('document.querySelector(".ws-project-remove").click();document.querySelector(".ws-project-remove-confirm button").click()');
  assert.equal(await js('document.querySelectorAll(".ws-project").length'), 0);
  assert.equal(await js('row("chat-1").parentElement.id'), 'wsChats');
  assert.equal(await js('row("chat-3").parentElement.id'), 'wsChats');
  report.cases.push('theme-aware editor fits short windows; confirmed removal only ungroups and preserves conversations');
  // This imported account group remains private; new UI-created groups above
  // now belong to the device and intentionally survive account switches.
  await js(`window.archiveProjectId='project-account-archive-scope';WorkspaceSidebarState.create(WorkspaceSidebarState.accountOptions({storage:localStorage,api:SoduWorkAPI}))
    .applyRemoteProject({id:archiveProjectId,name:'Archive scope',folders:[],chatIds:['chat-1']});WorkspaceShell.setChats(${JSON.stringify(rows)});`);
  await js(`window.firstKey=WorkspaceSidebarState.accountOptions({storage:localStorage,api:SoduWorkAPI}).key;fixtureAccount='second-employee';window.secondKey=WorkspaceSidebarState.accountOptions({storage:localStorage,api:SoduWorkAPI}).key;fixtureAccount='employee';
    window.secondState=JSON.parse(localStorage.getItem(firstKey));secondState.projects[0].name='Other account project';localStorage.setItem(secondKey,JSON.stringify(secondState));
    window.confirm=()=>true;document.querySelector('.ws-project-edit').click();document.querySelector('.ws-project-archive').click();void 0;
  `);
  for(let i=0;i<100&&!finishArchive;i++)await delay(20);
  assert.equal(typeof finishArchive,'function');
  await js('fixtureAccount="second-employee";void 0;');
  finishArchive();
  await until('!document.querySelector(".ws-project-dialog")');
  const scoped=await js('({before:JSON.parse(localStorage.getItem(firstKey)),after:JSON.parse(localStorage.getItem(secondKey))})');
  assert.equal(scoped.before.projects.length,0);
  assert.equal(scoped.before.archivedProjects[0].name,'Archive scope');
  assert.equal(scoped.after.projects[0].name,'Other account project');
  assert.equal(scoped.after.archivedProjects.length,0);
  assert.equal(await js('document.querySelector(".ws-project-toggle span").textContent'),'Other account project');
  report.cases.push('project archive completed after account switch only changes originating storage; other account keeps its project');

  const appIcon = 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, '../assets/rail-icons/home.png')).toString('base64');
  await js(`window.iconState=WorkspaceSidebarState.create({storage:localStorage,key:WorkspaceSidebarState.storageKey(SoduWorkAPI)});
    iconState.recordAppChat('local:artwork','应用图标测试',{id:'chat-2',title:'应用对话'},${JSON.stringify(appIcon)});
    iconState.recordAppChat('local:fallback','无图应用',{id:'chat-4',title:'无图对话'},'https://example.invalid/icon.png');
    window.iconGroups=iconState.get().projects;WorkspaceShell.setChats(${JSON.stringify(rows)});`);
  await delay(350); // Let the prior drag's deliberate click-suppression window expire.
  await js('row("chat-3").querySelector(".ws-chat-more").click();row("chat-3").querySelector(".ws-chat-move").click()');
  await until('!!document.querySelector(".ws-project-move-dialog[open]")');
  await until('document.querySelector(".ws-move-option>img")?.naturalWidth>0');
  const icons = await js(`iconGroups.map(p=>{const option=[...document.querySelectorAll('[data-move-to]')].find(el=>el.dataset.moveTo===p.id),image=option.querySelector('img'),head=[...document.querySelectorAll('.ws-project')].find(el=>el.dataset.projectId===p.id).querySelector('.ws-project-toggle');
    return {appId:p.appId||'',src:image?.getAttribute('src')||'',width:image?.getBoundingClientRect().width,
      rects:option.querySelectorAll('svg rect').length,paths:option.querySelectorAll('svg path').length,
      matchesHeading:option.querySelector('svg,img').outerHTML===head.querySelector('svg,img').outerHTML}})`);
  assert.equal(icons.find(p=>p.appId==='local:artwork').src, appIcon);
  assert.equal(icons.find(p=>p.appId==='local:artwork').width, 18);
  assert.equal(icons.find(p=>p.appId==='local:fallback').src, '');
  assert.equal(icons.find(p=>p.appId==='local:fallback').rects, 4, 'invalid artwork falls back to the app glyph');
  assert.equal(icons.find(p=>!p.appId).paths, 1, 'ordinary projects retain their folder');
  assert.equal(icons.every(p=>p.matchesHeading), true, 'move options and sidebar use the same group icon');
  await shot('05-move-application-icons');
  await js(`document.querySelector('[data-move-to="'+iconGroups.find(p=>p.appId==='local:artwork').id+'"]').click()`);
  assert.equal(await js('row("chat-3").closest(".ws-project").dataset.projectId'), await js('iconGroups.find(p=>p.appId==="local:artwork").id'));
  report.cases.push('Move dialog reuses each application group PNG or safe app-glyph fallback, ordinary folders stay unchanged, and selecting an app group still moves the chat through the existing state.');

  const originalRows = rows.slice();
  localRows = [
    { id: 'native-one', title: 'Native one', at: 4000, historyAliasIds: ['retired-native'] },
    { id: 'downloaded-copy', title: 'Local replay', at: 3500, cached: true, localReplica: true, source: { id: 'account-original' } },
    { id: 'native-two', title: 'Native two', at: 2000 },
  ];
  rows.splice(0, rows.length,
    { id: 'account-newest', title: 'Newest account conversation', at: 5000, accountConversation: true },
    { id: 'account-original', title: 'Executable account original', at: 4500, accountConversation: true, accountCanSend: true },
    { id: 'account-older', title: 'Older account conversation', at: 3000, accountConversation: true },
    { id: 'retired-native', title: 'Retired native alias', at: 4000 });
  localRevision++;
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll("#wsChats .ws-chat").length===6');
  const recentIds = '[...document.querySelectorAll("#wsChats .ws-chat")].map(el=>el.dataset.chatId)';
  assert.deepEqual(await js(recentIds), ['account-newest', 'account-original', 'native-one', 'downloaded-copy', 'account-older', 'native-two']);
  assert.equal(await js('!!document.querySelector("#wsAccountChatsBox,#wsAccountChats")'), false);
  assert.equal(await js('!!row("retired-native")'), false);
  assert.equal(await js('!!row("downloaded-copy")&&!!row("account-original")'), true,
    'The downloaded replay cannot replace its independently executable account original');
  report.cases.push('Mixed local and account history uses one chronological recent list, hides native aliases and preserves original/copy identities');
  await js('drag("account-older","recent","native-one");drag("native-two","recent","account-original")');
  const mixedOrder = ['account-newest', 'native-two', 'account-original', 'account-older', 'native-one', 'downloaded-copy'];
  assert.deepEqual(await js(recentIds), mixedOrder);
  await reload(); await until('document.querySelectorAll("#wsChats .ws-chat").length===6');
  assert.deepEqual(await js(recentIds), mixedOrder);
  await js('drag("native-one","pinned");drag("account-original","pinned","native-one")');
  assert.deepEqual(await js('[...document.querySelectorAll("#wsPinnedChats .ws-chat")].map(el=>el.dataset.chatId)'), ['account-original', 'native-one']);
  await reload(); await until('document.querySelectorAll(".ws-chat-row").length===6');
  assert.deepEqual(await js('[...document.querySelectorAll("#wsPinnedChats .ws-chat")].map(el=>el.dataset.chatId)'), ['account-original', 'native-one']);
  report.cases.push('Mixed-source recent and pinned drag order survives a real renderer reload');
  accountUnavailable = true;
  await js('WorkspaceShell.refreshConversationHistory()');
  assert.equal(await js('document.querySelector("#wsAccountHistoryStatus").hidden'), false);
  assert.equal(await js('document.querySelector("#wsAccountHistoryStatus").parentElement.id'), 'wsChatsBox');
  assert.equal(await js('document.querySelector("#wsAccountHistoryStatus").textContent'), '部分会话暂时无法读取');
  assert.equal(await js('document.querySelectorAll(".ws-chat-row").length'), 6);
  await shot('06-unified-history');
  accountUnavailable = false;
  await js('WorkspaceShell.refreshConversationHistory()');
  assert.equal(await js('document.querySelector("#wsAccountHistoryStatus").hidden'), true);
  report.cases.push('An account read failure preserves visible history and uses a compact recoverable status inside the original recent section');

  // Reproduce through the real pin, drag and move-dialog controls. Only the
  // history IPC boundary supplies synthetic newly-created conversations.
  const pinTime = Date.now();
  const pinHistory = (id, offset) => ({ id, title: id, createdAt: pinTime + offset,
    at: pinTime + offset, adapterId: 'pi', state: 'completed', accountProjection: true });
  localRows = []; localRevision++;
  rows.splice(0, rows.length, pinHistory('chat-A', 0), pinHistory('chat-B', 300000));
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll("#wsChats .ws-chat").length===2');
  assert.deepEqual(await js(recentIds), ['chat-B','chat-A']);
  const fastSend = await js(`(() => {
    const original = row('chat-A'), observer = new MutationObserver(() => {});
    observer.observe(document.querySelector('#wsProjectsToggle'), { attributes: true });
    WorkspaceShell.captureChatSend('chat-A', ${pinTime + 900000})();
    const moved = document.querySelector('#wsChats').firstElementChild === original;
    observer.observe(document.querySelector('#wsChats'), { childList: true });
    WorkspaceShell.captureChatSend('chat-A', ${pinTime + 900001})();
    const mutations = observer.takeRecords().length;
    observer.disconnect();
    return { moved, mutations };
  })()`);
  assert.deepEqual(fastSend, { moved: true, mutations: 0 }, 'reuse the row without repainting unrelated groups or moving it twice');
  assert.deepEqual(await js(recentIds), ['chat-A','chat-B']);
  rows[1].at = pinTime + 1200000;
  await reload(); await until('document.querySelectorAll("#wsChats .ws-chat").length===2');
  assert.deepEqual(await js(recentIds), ['chat-A','chat-B'], 'a newer background update cannot win after reload');
  await js('document.querySelector("#wsProjectAdd").click()');
  await until('!!document.querySelector(".ws-project-dialog[open]")');
  await js('document.querySelector("#wsProjectName").value="Activity";document.querySelector(".ws-project-save").click()');
  await until('!!document.querySelector(".ws-project")');
  await js('for (const chat of WorkspaceShell.searchChats()) WorkspaceShell.fileChatInProject(chat.id,projectId(),chat)');
  const activityProject = '[...document.querySelectorAll(".ws-project .ws-chat")].map(el=>el.dataset.chatId)';
  assert.deepEqual(await js(activityProject), ['chat-A','chat-B']);
  await js(`WorkspaceShell.captureChatSend('chat-B', ${pinTime + 1500000})()`);
  assert.deepEqual(await js(activityProject), ['chat-B','chat-A']);
  await reload(); await until('document.querySelectorAll(".ws-project .ws-chat").length===2');
  assert.deepEqual(await js(activityProject), ['chat-B','chat-A']);
  assert.deepEqual(await js(recentIds), []);
  report.cases.push('User sends move existing chats within their own section and survive renderer reloads');

  rows.splice(0, rows.length, ...Array.from('ABCDE', (id, i) => pinHistory(id, i * 1000)));
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll("#wsChats .ws-chat").length===5');
  await js('document.querySelector("#wsProjectAdd").click()');
  await until('!!document.querySelector("#wsProjectName")');
  await js('document.querySelector("#wsProjectName").value="Moves";document.querySelector(".ws-project-save").click()');
  await until('!!document.querySelector(".ws-project")');
  const destinationId = await js('projectId()');
  for (const [id, destination] of [['C', destinationId], ['D', destinationId], ['A', destinationId], ['A', 'recent']]) {
    await js(`row("${id}").querySelector(".ws-chat-more").click();row("${id}").querySelector(".ws-chat-move").click()`);
    await until('!!document.querySelector(".ws-project-move-dialog[open]")');
    await js(`document.querySelector('[data-move-to="${destination}"]').click()`);
  }
  await reload(); await until('document.querySelectorAll(".ws-project .ws-chat").length===2');
  assert.deepEqual(await js(recentIds), ['A', 'E', 'B']);
  assert.deepEqual(await js(activityProject), ['C', 'D']);
  await js(`WorkspaceShell.captureChatSend("B", ${pinTime + 5000})()`);
  assert.deepEqual(await js(recentIds), ['B', 'E', 'A']);
  assert.deepEqual(await js(activityProject), ['C', 'D']);
  await js(`WorkspaceShell.captureChatSend("D", ${pinTime + 6000})()`);
  assert.deepEqual(await js(activityProject), ['D', 'C']);
  await reload(); await until('document.querySelectorAll(".ws-project .ws-chat").length===2');
  assert.deepEqual(await js(recentIds), ['B', 'E', 'A']);
  assert.deepEqual(await js(activityProject), ['D', 'C']);
  report.cases.push('Menu positions last until the next send in each group, then time order survives reload');

  rows.splice(0, rows.length, pinHistory('pin-old-1', -10000), pinHistory('pin-old-2', -9000));
  await js('localStorage.clear();fixtureAccount="employee"'); await reload();
  await until('document.querySelectorAll("#wsChats .ws-chat").length===2');
  await js('drag("pin-old-1","recent","pin-old-2")');
  assert.deepEqual(await js(recentIds), ['pin-old-1', 'pin-old-2']);
  rows.unshift(pinHistory('pin-fresh-newer', -1000), pinHistory('pin-fresh-older', -2000));
  await js('WorkspaceShell.refreshConversationHistory()');
  const pinBaseOrder = ['pin-fresh-newer', 'pin-fresh-older', 'pin-old-1', 'pin-old-2'];
  assert.deepEqual(await js(recentIds), pinBaseOrder);
  await delay(350); // A drop deliberately suppresses row clicks for 300 ms.
  await js('row("pin-fresh-newer").querySelector(".ws-chat-pin").click()');
  assert.equal(await js('row("pin-fresh-newer").parentElement.id'), 'wsPinnedChats');
  rows.unshift(pinHistory('pin-later', 1000));
  await js('WorkspaceShell.refreshConversationHistory()');
  await reload(); await until('document.querySelectorAll(".ws-chat-row").length===5');
  assert.equal(await js('row("pin-fresh-newer").parentElement.id'), 'wsPinnedChats');
  await js('row("pin-fresh-newer").querySelector(".ws-chat-pin").click()');
  let pinOrder = ['pin-later', ...pinBaseOrder];
  assert.deepEqual(await js(recentIds), pinOrder,
    'Unpinning after refresh and reload must restore the original slot below conversations created while pinned');
  report.cases.push('After a manual reorder, button pin/unpin preserves multiple fresh conversations and the return slot through new history, refresh and renderer reload');

  for (const [entry, id, offset] of [['drag', 'pin-via-drag', 2000], ['menu', 'pin-via-menu', 3000]]) {
    rows.unshift(pinHistory(id, offset));
    await js('WorkspaceShell.refreshConversationHistory()');
    pinOrder = [id, ...pinOrder];
    assert.deepEqual(await js(recentIds), pinOrder);
    if (entry === 'drag') {
      await js(`drag(${JSON.stringify(id)},"pinned")`);
      await delay(350);
    } else {
      await js(`row(${JSON.stringify(id)}).querySelector(".ws-chat-more").click();row(${JSON.stringify(id)}).querySelector(".ws-chat-move").click()`);
      await until('!!document.querySelector(".ws-project-move-dialog[open]")');
      await js('document.querySelector("[data-move-to=pinned]").click()');
    }
    assert.equal(await js(`row(${JSON.stringify(id)}).parentElement.id`), 'wsPinnedChats');
    await js(`row(${JSON.stringify(id)}).querySelector(".ws-chat-pin").click()`);
    assert.deepEqual(await js(recentIds), pinOrder,
      entry + ' to Pinned must preserve the Recent return slot');
    await reload(); await until(`document.querySelectorAll("#wsChats .ws-chat").length===${pinOrder.length}`);
    assert.deepEqual(await js(recentIds), pinOrder);
  }
  report.cases.push('Dragging and Move to Pinned both preserve a fresh conversation return position, including after reload');
  await shot('07-pin-return-order');

  await js('document.querySelector("#wsProjectAdd").click()');
  await until('!!document.querySelector(".ws-project-dialog[open]")');
  await js('document.querySelector("#wsProjectName").value="Pin return project";document.querySelector(".ws-project-save").click()');
  await js('drag("pin-via-menu",projectId())');
  await delay(350);
  await js('row("pin-via-menu").querySelector(".ws-chat-pin").click()');
  assert.equal(await js('document.querySelectorAll(".ws-project-chats .ws-chat").length'), 1);
  await js('document.querySelector("#wsPinnedChats .ws-chat-pin").click()');
  assert.equal(await js('row("pin-via-menu").parentElement.classList.contains("ws-project-chats")'), true);
  assert.equal((await js(recentIds)).includes('pin-via-menu'), false);
  await js('drag("pin-via-menu","pinned")');
  await delay(350);
  assert.equal(await js('document.querySelectorAll(".ws-project-chats .ws-chat").length'), 0);
  await js('row("pin-via-menu").querySelector(".ws-chat-pin").click()');
  assert.equal(await js('row("pin-via-menu").parentElement.id'), 'wsChats');
  report.cases.push('Project pin buttons retain membership, while dragging a project conversation into Pinned remains an explicit move out of the project');

  rows.splice(0, rows.length, ...['drag-A', 'drag-B', 'drag-C'].map((id, i) => pinHistory(id, 6000 - i * 1000)));
  localRows = []; localRevision++;
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll("#wsChats .ws-chat").length===3');
  await js(`
    window.resetRecentOrder=()=>{drag('drag-B','recent','drag-C');drag('drag-A','recent','drag-B')};
    window.dropOn=(id, options)=>{
      const source=row(id), data=new DataTransfer(), start=source.getBoundingClientRect();
      const point=(element, part)=>{
        element.scrollIntoView({block:'nearest'});
        const box=element.getBoundingClientRect();
        return {x:box.left+Math.min(20,box.width/2),y:part==='top-gap'?box.top+2:
          part==='bottom-gap'||part==='lower'?box.bottom-2:box.top+box.height/2};
      };
      source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:data,clientX:start.left+20,clientY:start.top+5}));
      const endpoint=document.querySelector(options.drop);
      const over=options.over===undefined?endpoint:options.over&&document.querySelector(options.over);
      if(over){const at=point(over,options.overPoint||options.point);over.dispatchEvent(new DragEvent('dragover',{
        bubbles:true,cancelable:true,dataTransfer:data,clientX:at.x,clientY:at.y}));}
      const at=point(endpoint,options.point), hit=document.elementFromPoint(at.x,at.y);
      if(!endpoint.contains(hit))throw Error('Drop endpoint is not hit-testable: '+options.drop);
      const geometry={drop:options.drop,point:options.point,x:at.x,y:at.y,hit:hit.tagName};
      endpoint.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientX:at.x,clientY:at.y}));
      source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));
      return geometry;
    };
    document.querySelector('#wsChats').style.padding='8px 0';
    resetRecentOrder();
  `);
  report.dropGeometry = [];
  for (const [name, id, options, expected] of [
    ['Recent heading', 'drag-C', { drop: '#wsChatsToggle' }, ['drag-C', 'drag-A', 'drag-B']],
    ['Recent upper blank padding', 'drag-C', { drop: '#wsChats', point: 'top-gap' }, ['drag-C', 'drag-A', 'drag-B']],
    ['Recent lower blank padding', 'drag-A', { drop: '#wsChats', point: 'bottom-gap' }, ['drag-B', 'drag-C', 'drag-A']],
    ['Changed drop target in same section', 'drag-C', { drop: '#wsChats', point: 'top-gap',
      over: '#wsChats [data-chat-id="drag-B"]', overPoint: 'lower' }, ['drag-C', 'drag-A', 'drag-B']],
    ['Drop without a final dragover', 'drag-C', { drop: '#wsChats', point: 'top-gap', over: null }, ['drag-C', 'drag-A', 'drag-B']],
  ]) {
    await js('resetRecentOrder()');
    assert.deepEqual(await js(recentIds), ['drag-A', 'drag-B', 'drag-C']);
    report.dropGeometry.push({ name, ...await js('dropOn(' + JSON.stringify(id) + ',' + JSON.stringify(options) + ')') });
    assert.deepEqual(await js(recentIds), expected, name + ' must use the actual drop position');
    assert.equal(await js('document.querySelectorAll("[data-chat-dragging],.is-drop-target,.is-drop-before,.is-drop-after").length'), 0);
  }
  report.cases.push('Recent heading and upper whitespace prepend, lower whitespace appends, and actual drop coordinates win over stale or missing dragover');

  await js('resetRecentOrder()'); await delay(350);
  await js('row("drag-A").querySelector(".ws-chat-pin").click();row("drag-B").querySelector(".ws-chat-pin").click()');
  report.dropGeometry.push(await js('dropOn("drag-C",{drop:"#wsPinnedToggle",over:"#wsChats",overPoint:"bottom-gap"})'));
  assert.deepEqual(await js('[...document.querySelectorAll("#wsPinnedChats .ws-chat")].map(el=>el.dataset.chatId)'), ['drag-C', 'drag-A', 'drag-B']);
  report.cases.push('Dropping on the Pinned heading prepends even when the last dragover belonged to Recent');

  await js('drag("drag-A","recent");drag("drag-B","recent");drag("drag-C","recent");resetRecentOrder()');
  await js('document.querySelector("#wsProjectAdd").click()');
  await until('!!document.querySelector(".ws-project-dialog[open]")');
  await js('document.querySelector("#wsProjectName").value="Drop position project";document.querySelector(".ws-project-save").click()');
  await js('drag("drag-A",projectId());drag("drag-B",projectId(),"drag-A");drag("drag-A",projectId(),"drag-B");document.querySelector(".ws-project-chats").style.padding="8px 0"');
  const projectDropIds = '[...document.querySelectorAll(".ws-project-chats .ws-chat")].map(el=>el.dataset.chatId)';
  assert.deepEqual(await js(projectDropIds), ['drag-A', 'drag-B']);
  report.dropGeometry.push(await js('dropOn("drag-C",{drop:".ws-project-chats",point:"top-gap"})'));
  assert.deepEqual(await js(projectDropIds), ['drag-C', 'drag-A', 'drag-B']);
  await js('drag("drag-C","recent")');
  report.dropGeometry.push(await js('dropOn("drag-C",{drop:".ws-project-heading",over:null})'));
  assert.deepEqual(await js(projectDropIds), ['drag-A', 'drag-B', 'drag-C'], 'An expanded project heading retains append semantics');
  await js('drag("drag-C","recent")'); await delay(350);
  await js('document.querySelector(".ws-project-toggle").click()');
  assert.equal(await js('document.querySelector(".ws-project-chats").hidden'), true);
  report.dropGeometry.push(await js('dropOn("drag-C",{drop:".ws-project-heading"})'));
  assert.deepEqual(await js(projectDropIds), ['drag-A', 'drag-B', 'drag-C'], 'A collapsed project heading appends and expands');
  assert.equal(await js('document.querySelector(".ws-project-chats").hidden'), false);
  await reload(); await until('document.querySelectorAll(".ws-project-chats .ws-chat").length===3');
  assert.deepEqual(await js(projectDropIds), ['drag-A', 'drag-B', 'drag-C']);
  report.cases.push('Project upper whitespace prepends; expanded and collapsed project headings retain append-and-expand semantics and persist after reload');
  await shot('08-drop-target-order');

  // Pinning an unrelated old conversation must not turn newly discovered
  // automatic history into a permanent manual order.
  rows.splice(0, rows.length, pinHistory('auto-old-1', -20000), pinHistory('auto-old-2', -10000));
  localRows = []; localRevision++;
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll("#wsChats .ws-chat").length===2');
  await js('drag("auto-old-1","recent","auto-old-2")');
  assert.deepEqual(await js(recentIds), ['auto-old-1', 'auto-old-2']);
  rows.unshift(pinHistory('auto-A', 30000), pinHistory('auto-B', 10000));
  await js('WorkspaceShell.refreshConversationHistory()');
  assert.deepEqual(await js(recentIds), ['auto-A', 'auto-B', 'auto-old-1', 'auto-old-2']);
  await delay(350);
  await js('row("auto-old-1").querySelector(".ws-chat-pin").click()');
  rows.unshift(pinHistory('auto-C', 20000));
  await js('WorkspaceShell.refreshConversationHistory()');
  assert.deepEqual(await js(recentIds), ['auto-A', 'auto-C', 'auto-B', 'auto-old-2'],
    'History discovered between two existing automatic rows must retain its chronological position after an unrelated pin');
  await js('row("auto-old-1").querySelector(".ws-chat-pin").click()');
  const autoOrder = ['auto-A', 'auto-C', 'auto-B', 'auto-old-1', 'auto-old-2'];
  assert.deepEqual(await js(recentIds), autoOrder);
  await reload(); await until('document.querySelectorAll("#wsChats .ws-chat").length===5');
  assert.deepEqual(await js(recentIds), autoOrder);
  report.cases.push('Pinning an unrelated manually ordered old conversation leaves automatic history chronological: A30, late C20, B10, including after unpin and reload');

  await js('drag("auto-old-1","recent","auto-A")');
  assert.deepEqual(await js(recentIds), ['auto-old-1', 'auto-A', 'auto-C', 'auto-B', 'auto-old-2']);
  rows.unshift(pinHistory('auto-D', 15000));
  await js('WorkspaceShell.refreshConversationHistory()');
  const anchoredAutoOrder = ['auto-old-1', 'auto-A', 'auto-C', 'auto-D', 'auto-B', 'auto-old-2'];
  assert.deepEqual(await js(recentIds), anchoredAutoOrder,
    'Discovering older automatic history must not displace an explicitly dragged first conversation');
  await reload(); await until('document.querySelectorAll("#wsChats .ws-chat").length===6');
  assert.deepEqual(await js(recentIds), anchoredAutoOrder);
  report.cases.push('An explicitly dragged first conversation remains anchored while late older history sorts chronologically behind it, including after reload');
  await shot('09-auto-history-order');

  rows.splice(0, rows.length, ...originalRows); localRows = []; localRevision++;
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll(".ws-chat-row").length===50');
  const createProject = async (name, withFolder) => {
    await js('document.querySelector("#wsProjectAdd").click()');
    await until('!!document.querySelector(".ws-project-dialog[open]")');
    if (withFolder) {
      await js('document.querySelector(".ws-project-folder-add").click()');
      await until('!!document.querySelector(".ws-project-folder")');
    }
    await js('document.querySelector("#wsProjectName").value=' + JSON.stringify(name) + ';opens.length=0;document.querySelector(".ws-project-save").click()');
    await until('!document.querySelector(".ws-project-dialog")');
  };
  await createProject('无文件夹项目', false);
  assert.equal(await js('opens.length'), 0, 'a project without a folder keeps the current draft and its default workspace');
  await js('WorkspaceShell.activeChatId="chat-0"');
  await createProject('聊天中创建', true);
  assert.equal(await js('opens.length'), 0, 'creating a project during a conversation does not leave that conversation');
  await js('WorkspaceShell.activeChatId=""');
  await js('row("chat-4").querySelector(".ws-chat-more").click();row("chat-4").querySelector(".ws-chat-move").click()');
  await until('!!document.querySelector(".ws-project-move-dialog[open]")');
  await js('[...document.querySelectorAll(".ws-move-option")].pop().click()');
  await until('!!document.querySelector(".ws-project-dialog[open]")');
  await js('document.querySelector(".ws-project-folder-add").click()');
  await until('!!document.querySelector(".ws-project-folder")');
  await js('document.querySelector("#wsProjectName").value="移入的项目";opens.length=0;document.querySelector(".ws-project-save").click()');
  await until('!document.querySelector(".ws-project-dialog")');
  assert.equal(await js('opens.length'), 0, 'create-and-move keeps the moved conversation and its workspace');
  assert.equal(await js('row("chat-4").closest(".ws-project")?.querySelector(".ws-project-toggle span")?.textContent'), '移入的项目');
  report.cases.push('a new project only becomes the new-session workspace when it has a folder, no conversation is open and no chat is being moved');
  await js('localStorage.clear()'); await reload();
  await until('document.querySelectorAll(".ws-chat-row").length===50');

  assert.deepEqual(await js('errors'), []);
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Page.enable');
  await win.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: 'Storage.prototype.getItem=function(){throw Error("fixture denied")};Storage.prototype.setItem=function(){throw Error("fixture denied")};',
  });
  await reload(); await until('document.querySelectorAll(".ws-chat-row").length===50');
  await js('document.querySelector("#wsProjectAdd").click()');
  report.storageDiagnostics = await js('({notice:window.lastNotice,dialog:!!document.querySelector(".ws-project-dialog"),injected:Storage.prototype.getItem.toString().includes("fixture denied"),errors})');
  await js('document.querySelector("#wsProjectName").value="不会假装已保存";document.querySelector(".ws-project-save").click()');
  assert.equal(await js('document.querySelector(".ws-project-error").hidden'), false);
  assert.equal(await js('document.querySelectorAll(".ws-project").length'), 0);
  assert.deepEqual(await js('errors'), []);
  win.webContents.debugger.detach();
  report.cases.push('unavailable local storage does not block ordinary chat rendering and prevents false project-save success');
  report.ok = true;
}
app.whenReady().then(run).catch(async error => {
  if (win) report.ui = await js('({errors:window.errors,notice:window.lastNotice,add:!!document.querySelector("#wsProjectAdd"),state:typeof WorkspaceSidebarState,projects:typeof WorkspaceSidebarProjects,dialogs:document.querySelectorAll("dialog").length,body:document.body.innerText.slice(-900)})').catch(() => null);
  report.error = error.stack; console.error(error.stack); if (win) await shot('failure').catch(() => {});
}).finally(() => {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report)); win?.destroy(); app.exit(report.ok ? 0 : 1);
});
