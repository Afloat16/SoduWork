'use strict';
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const result = require('node:child_process').spawnSync(electron, [__filename], { env, windowsHide: true, stdio: 'inherit', timeout: 90000 });
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow, ipcMain } = electron;
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const assert = require('node:assert/strict'), { pathToFileURL } = require('node:url');
const client = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-plugin-e2e-'));
const out = path.resolve(client, '../outputs/conversation-plugin-persistence'); fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(root, 'profile')); app.on('window-all-closed', () => {});
app.disableHardwareAcceleration();
const read = file => fs.readFileSync(path.join(client, file), 'utf8');
const report = { ok: false, cases: [], boundary: 'Electron + production preload, NativeChat, slash picker, send IPC, Pi SDK and HTTP/tool execution. Model endpoint and plugin grants are local fixtures; no live Tencent Meeting service or user profile.' };
const stage = name => { report.stage = name; console.log(name); };
const requests = [], results = [], resolutions = [], executions = [], grants = new Set(), errors = [];
let win, fixture, handle, off, ready = false, restoreLoader;
const js = code => win.webContents.executeJavaScript(code, true);
async function until(check, label) {
  const end = Date.now() + 12000;
  while (Date.now() < end) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 30)); }
  throw Error('Timed out: ' + label);
}
function publish(_windows, _session, event, snapshot) {
  if (ready) win.webContents.send('pi-session-event', { ref: handle.ref, ...event, snapshot: snapshot || handle.uiSnapshot() });
}
async function click(selector) {
  const point = await js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)throw Error('Unavailable control');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);if(!e.contains(document.elementFromPoint(x,y)))throw Error('Occluded control');return{x,y};})()`);
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
}
async function type(text) {
  await click('#nchatInput');
  await until(() => js("document.activeElement === document.querySelector('#nchatInput')"), 'native composer focus');
  await win.webContents.insertText(text);
}
async function send(text, count) {
  await type(text); await click('#nchatSend');
  await settled(text, count);
}
async function settled(text, count) {
  await until(() => results.length === count, 'turn ' + count);
  assert.equal(results.at(-1).ok, true, results.at(-1).reason);
  await until(() => !handle.inFlight(), 'settled turn');
  await until(() => js(`(()=>{const text=document.querySelector('#nchatList')?.textContent||'';return text.includes(${JSON.stringify(text)})&&(text.match(/已查询到 2 场会议/g)||[]).length>=${count};})()`), 'rendered answer ' + count);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await js("document.querySelector('#nchatInput').value"), '');
  assert.equal(await js("document.querySelectorAll('.nplugin-chip').length"), 0);
}
async function reopen() {
  off?.(); handle?.close();
  handle = await fixture.open({ resolvePlugins: async ids => {
    const grant = String(resolutions.length + 1); grants.add(grant); resolutions.push(ids.slice());
    return { items: ids.map(pluginId => ({ pluginId, name: '会议查询 · 回归验证', context: 'Use plugin_probe.' })),
      grant: { servers: [], guide: 'PLUGIN-GRANT-' + grant, cleanup() { grants.delete(grant); } } };
  } });
  off = handle.on(event => publish(null, handle, event, handle.uiSnapshot()));
}
function installSend() {
  const source = read('main/pi-session/ipc.js');
  const localRequire = require('node:module').createRequire(path.join(client, 'main/pi-session/ipc.js'));
  const code = source.slice(source.indexOf('  async function sendConversation('), source.indexOf("  ipcMain.handle('pi-session-send',"));
  const context = vm.createContext({ app, BrowserWindow, path, Promise, Date,
    firstTurnTitle: require('../main/conversation/first-turn-title').create({ app }),
    dshPlugins: require('../main/desktop-plugins/dsh-plugins.cjs'),
    _uiWindow: require('../main/pi-session/ui-window').create(),
    _cloudHandoff: { guard: () => false },
    require: id => id === '../access-control/preferences'
      ? { isTrusted: event => event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame }
      : localRequire(id),
    updateWorkloads: { guard: () => ({ ok: true }) }, session: { get: ref => ref === handle.ref ? handle : null },
    sendIdentityOf: async () => ({}), identityOf: async () => ({}), memories: { assertOwner() {} },
    pluginDebug: { guard: () => null, submitContinuation: () => null }, workDir: () => root,
    attachments: require('../main/pi-session/attachments'), _publish: publish, _scheduleRelease() {},
  });
  vm.runInContext(source.slice(source.indexOf('function _contextSnapshot('), source.indexOf('function _send(')) + '\n' + code, context);
  ipcMain.handle('pi-session-send', (event, ref, text, files, options) => {
    requests.push({ ref, text, options });
    handle.attachedWindow = win;
    return context.sendConversation(ref, text, files, options,
      completion => completion.then(result => results.push(result)), null, null, event);
  });
}
app.whenReady().then(async () => {
  stage('Prepare local runtime');
  fixture = await require('./fixtures/resumed-pi.cjs').create(root);
  const loader = require('../main/pi-session/sdk-loader'), load = loader.load;
  restoreLoader = () => { loader.load = load; };
  loader.load = async (...loadArgs) => {
    const sdk = await load(...loadArgs);
    return { ...sdk, createAgentSession: args => sdk.createAgentSession({ ...args, tools: ['plugin_probe', 'AskUserQuestion'],
      customTools: [...args.customTools.filter(tool => tool.name === 'AskUserQuestion'), {
      name: 'plugin_probe', label: 'Meeting fixture', description: 'Read isolated meetings using the current grant',
      parameters: { type: 'object', properties: { grant: { type: 'string' } }, required: ['grant'] },
      async execute(_id, args) {
        assert.ok(grants.has(args.grant), 'plugin requires a fresh live grant'); executions.push(args.grant);
        return { content: [{ type: 'text', text: 'Fixture meetings: 2' }], details: {} };
      },
    }] }) };
  };
  fixture.reply(body => {
    const user = body.messages.findLast(message => message.role === 'user');
    const grant = /PLUGIN-GRANT-(\d+)/.exec(JSON.stringify(user?.content))?.[1];
    if (grant && body.messages.at(-1).role !== 'tool') return { tool: 'plugin_probe', args: { grant } };
    return { text: '已查询到 2 场会议（本地验证数据）。' };
  });
  await reopen();
  stage('Load renderer');
  win = new BrowserWindow({ show: true, title: 'SoduWork 插件连续对话验证', width: 1100, height: 850, webPreferences: {
    preload: path.join(client, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false,
    backgroundThrottling: false } });
  win.webContents.on('render-process-gone', (_event, details) => console.error('Renderer exited', details));
  win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  installSend();
  let acp;
  ipcMain.handle('pi-session-answer-ui', require('../main/access-control/ipc').answerHandler({
    get: ref => ref === handle.ref ? acp || handle : undefined,
  }));
  ipcMain.handle('pi-session-open', () => ({ ok: true, ref: handle.ref, sessionId: handle.sessionId, adapterId: 'pi',
    cwd: fixture.cwd, model: { id: 'fixture-model', label: 'Local regression model' }, snapshot: handle.uiSnapshot() }));
  ipcMain.handle('pi-session-snapshot', () => ({ ok: true, snapshot: handle.uiSnapshot() }));
  for (const [channel, value] of Object.entries({ 'pi-session-open-application': { ok: true, handled: false },
    'pi-session-runtimes': { ok: true, runtimes: [{ id: 'pi', displayName: 'Pi', modelMode: 'managed' }] },
    'access-preferences-get': { ok: true, mode: 'standard', revision: 0 },
    'pi-session-history': { ok: true, chats: [] }, 'pi-session-outputs': { ok: true, items: [] },
    'pi-session-release': { ok: true }, 'pi-session-runtime-models': { ok: true, items: [] },
    'work-preview-hide': { ok: true }, 'work-preview-destroy': { ok: true },
    'work-preview-reset-embedded': { ok: true } })) ipcMain.handle(channel, () => value);
  const source = path.join(__dirname, 'fixtures/workbench-annotations.html'), scripts = [];
  const html = fs.readFileSync(source, 'utf8').replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attrs, body) => {
    const src = attrs.match(/src=["']([^"']+)/); scripts.push(src ? fs.readFileSync(path.resolve(path.dirname(source), src[1]), 'utf8') : body); return '';
  });
  const page = path.join(out, 'native-chat.html');
  fs.writeFileSync(page, html.replace('<meta charset="utf-8">', '<meta charset="utf-8"><base href="' + pathToFileURL(path.dirname(source) + path.sep).href + '">')
    .replace('</style>', '</style><link rel="stylesheet" href="../../theme/buttons.css">' +
      ['chat-plugin-mention', 'access-controls', 'ask-user-question'].map(file =>
        '<link rel="stylesheet" href="../../components/panels/' + file + '.css">').join('')));
  await win.loadFile(page);
  stage('Load production components');
  for (const file of JSON.parse(read('core/locales/manifest.json'))) await js(read('core/locales/' + file));
  for (const file of ['core/i18n-dom.js', 'core/i18n.js', 'components/panels/compose-candidate-navigation.js',
    'components/panels/ask-user-question.js', 'components/panels/access-controls.js',
    'components/panels/chat-plugin-mention-model.js', 'components/panels/chat-plugin-mention.js']) await js(read(file) + '\nvoid 0;');
  for (const script of scripts) await js(script + '\nvoid 0;');
  await js(`SoduWorkAPI.myModels=async()=>({usable:[{name:'fixture-model',id:'fixture-model',label:'Local regression model'}]});
    SoduWorkAPI.pluginCatalog=async()=>({items:[{pluginId:'meeting-fixture',key:'meeting-fixture',name:'会议查询 · 回归验证',personal:true,enabled:true,
    inputs:[{key:'goal',label:'查询目标',type:'text',required:true},
      {key:'meetingType',label:'需要查询什么类型的会议？',type:'text',required:true},
      {key:'note',label:'备注',type:'text'},
      {key:'format',label:'希望用哪种方式展示？',type:'select',required:true,
        options:[{value:'table',label:'表格'},{value:'summary',label:'摘要'}]}]}]});void 0;`);
  ready = true;
  stage('Open conversation');
  await js(`SoduWorkI18n.setLocale('zh-CN');NativeChat.enter('',${JSON.stringify(handle.sessionId)},{adapterId:'pi'});`);
  await until(() => js("document.querySelector('#nchatList')?.textContent.includes('Previous report is preserved.')"), 'history');
  await type('/会议');
  await until(() => js("Boolean(document.querySelector('.nplugin-menu .nplugin-option:not(.is-action)'))"), 'slash picker');
  await click('.nplugin-menu .nplugin-option:not(.is-action)');
  await until(() => js("document.querySelectorAll('.nplugin-chip').length === 1"), 'selected chip');
  stage('Compose freely and ask for missing fields on send');
  const dialog = 'dialog[data-ask-user-question][open]';
  const present = () => js(`Boolean(document.querySelector('${dialog}'))`);
  assert.equal(await js("!!document.querySelector('[data-ask-user-question], .pis-sheet')"), false);
  await click('#nchatSend');
  await until(present, 'plugin-only send');
  assert.equal(await js("document.querySelector('.ask-count').textContent"), '1 / 3');
  assert.equal(await js("document.querySelector('[data-ask-input=goal]').value"), '');
  await click('[data-ask-action=cancel]');
  await until(() => js("document.activeElement.id === 'nchatInput'"), 'focus returns to composer');
  assert.equal(requests.length, 0);
  await type('查询最近的会议');
  assert.equal(await present(), false);
  assert.equal(await js("document.querySelector('#nchatInput').value"), '查询最近的会议');
  await click('#nchatSend');
  await until(present, 'missing fields on send');
  assert.equal(await js("document.querySelector('.ask-count').textContent"), '1 / 2');
  assert.ok(await js("!!document.querySelector('[data-ask-input=meetingType]')"));
  assert.equal(await js("!!document.querySelector('#nchatScroll [data-ask-user-question],.pis-sheet')"), false);
  await click('[data-ask-action=cancel]');
  await until(async () => !await present(), 'cancel without dispatch');
  assert.equal(requests.length, 0);
  assert.equal(await js("document.querySelector('#nchatInput').value"), '查询最近的会议');
  assert.equal(await js("document.querySelectorAll('.nplugin-chip.has-form').length"), 1);
  await click('#nchatSend');
  await until(present, 'reopen on send');
  assert.equal(await js("document.querySelector('[data-ask-action=next]').disabled"), true);
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Enter' });
  await until(() => js("document.activeElement?.dataset.askInput === 'meetingType' && document.activeElement.getAttribute('aria-invalid') === 'true'"), 'focus invalid field');
  await win.webContents.insertText('项目例会');
  const previous = handle.uiSnapshot();
  const patch = text => publish(null, handle, { kind: 'changed' }, { ...previous, status: 'streaming',
    messages: [...previous.messages, { role: 'assistant', done: false,
      blocks: [{ kind: 'text', index: 0, done: false, text }] }] });
  patch('更新中');
  await until(() => js("document.querySelector('#nchatList').textContent.includes('更新中')"), 'first patch');
  patch('更新中，正在整理会议');
  await until(() => js("document.querySelector('#nchatList').textContent.includes('正在整理会议')"), 'second patch');
  publish(null, handle, { kind: 'changed' }, previous);
  await until(() => js("!document.querySelector('#nchatList').textContent.includes('更新中')"), 'restore transcript');
  for (const theme of ['steady', 'minimal', 'ruby', 'warm', 'jade', 'signature', 'vivid', 'azure']) {
    const state = await js(`(()=>{
      const html=document.documentElement;
      html.dataset.character='${theme}'==='vivid'?'box':'soduwork';html.dataset.theme='${theme}';
      const field=document.querySelector('[data-ask-input=meetingType]'),button=document.querySelector('[data-ask-action=next]');
      return {focused:document.activeElement===field, value:field.value, background:getComputedStyle(button).backgroundImage};
    })()`);
    assert.ok(state.focused);
    assert.equal(state.value, '项目例会');
    if (theme === 'vivid') assert.match(state.background, /linear-gradient/);
  }
  const hover = await js(`(()=>{const r=document.querySelector('[data-ask-action=next]').getBoundingClientRect();
    return {x: Math.round(r.x+r.width/2),y: Math.round(r.y+r.height/2)}})()`);
  win.webContents.sendInputEvent({type: 'mouseMove', ...hover});
  await until(() => js(`!!document.querySelector('[data-ask-action=next]:hover')`), 'primary button hover');
  assert.ok(await js(`(()=>{
    const button=document.querySelector('[data-ask-action=next]'), probe=document.createElement('span');
    probe.style.color='var(--action-on-primary, #fff)';button.after(probe);
    const ok=getComputedStyle(button).color===getComputedStyle(probe).color;probe.remove();return ok;
  })()`), 'hover keeps the theme foreground for the primary button');
  await click('[data-ask-action=next]');
  await until(() => js("!!document.querySelector('[data-ask-action=back]')"), 'question 2');
  await click('[data-ask-action=back]');
  await until(() => js("!!document.querySelector('[data-ask-input=meetingType]')"), 'question 1');
  assert.equal(await js("document.querySelector('[data-ask-input=meetingType]').value"), '项目例会');
  await click('[data-ask-action=next]');
  await until(() => js("!!document.querySelector('[data-ask-option=table]')"), 'choice available');
  fs.writeFileSync(path.join(out, 'before-send.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-ask-option=table]');
  await until(async () => !await present(), 'last answer closes questions');
  await settled('查询最近的会议', 1);
  assert.equal(await js("!!document.querySelector('[data-ask-user-question], .pis-sheet')"), false);
  report.cases.push('Send asks only for missing required fields, preserves drafts on cancel and answers across paging and stream updates, and submits once.');
  assert.deepEqual(resolutions, [['meeting-fixture']]); assert.deepEqual(executions, ['1']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].text, '查询最近的会议');
  assert.deepEqual(requests[0].options.plugins[0].inputValues, { goal: '查询最近的会议', meetingType: '项目例会', format: 'table' });
  assert.ok(fixture.requests.some(body => JSON.stringify(body.messages).includes('项目例会')),
    'the actual model request receives structured parameters');
  assert.ok(fixture.requests[0].tools.some(tool => tool.function?.name === 'AskUserQuestion'),
    'a plugin turn can ask a follow-up just like an ordinary chat');
  assert.doesNotMatch(JSON.stringify(handle.uiSnapshot().messages), /项目例会|本轮参数/,
    'visible history never includes private parameter data');
  report.cases.push('Slash selection sends its plugin, actually calls the tool, and clears the composer chip.');
  await send('再查询一次会议', 2);
  assert.equal(requests[1].options.plugins.length, 0, 'follow-up sends no picker selection');
  assert.deepEqual(resolutions, [['meeting-fixture'], ['meeting-fixture']]); assert.deepEqual(executions, ['1', '2']);
  report.cases.push('Follow-up without slash selection executes the inherited plugin with a fresh grant.');
  fs.writeFileSync(path.join(out, 'follow-up.png'), (await win.webContents.capturePage()).toPNG());
  await reopen();
  await js(`NativeChat.reset();NativeChat.enter('',${JSON.stringify(handle.sessionId)},{adapterId:'pi'});`);
  await until(() => js("document.querySelector('#nchatList')?.textContent.includes('已查询到 2 场会议')"), 'reopened history');
  await until(() => js('NativeChat.hasSession()'), 'reopened session ready');
  assert.equal(await js("document.querySelector('.nmsg.user .nmessage-plugin-label')?.textContent"), '会议查询 · 回归验证',
    'the original user message keeps its selected plugin after reopening');
  assert.equal(await js("document.querySelectorAll('.nplugin-chip').length"), 0, 'reopening must not repopulate composer');
  await send('重新打开后再次查询', 3);
  assert.deepEqual(executions, ['1', '2', '3']); assert.equal(grants.size, 0);
  report.cases.push('Reopened archive retains plugin use, keeps the composer empty and releases each turn grant.');
  stage('Pi SDK AskUserQuestion through the native answer channel');
  const replies = [], offered = [];
  const cities = ['北京', '上海', '广州', '深圳', '杭州', '成都', '南京', '武汉'];
  fixture.reply(body => {
    const last = body.messages.at(-1);
    if (last.role === 'tool') {
      replies.push(last.content);
      return { text: '已收到本轮反馈。' };
    }
    offered.push(body.tools?.some(tool => tool.function?.name === 'AskUserQuestion'));
    return { tool: 'AskUserQuestion', args: { questions: [{
      key: 'city', type: 'select', question: '你想查哪个城市今天的天气？', allowCustom: true, required: false,
      options: cities.map((label, i) => ({ label, value: 'city' + i })),
    }] } };
  });
  await reopen();
  await js(`NativeChat.reset();NativeChat.enter('',${JSON.stringify(handle.sessionId)},{adapterId:'pi'});`);
  await until(() => js('NativeChat.hasSession()'), 'ready for Pi questions');
  const cases = [
    ['查一下天气', { values: { city: 'city5' } }], ['再选一次城市', { cancelled: true }],
    ['其他城市呢', { values: { city: '澳门' } }], ['暂不指定城市', { values: {} }],
  ];
  for (const [i, [query, expected]] of cases.entries()) {
    await type(query); await click('#nchatSend');
    await until(() => offered.length > i, 'model request');
    assert.equal(offered[i], true, 'Pi exposes AskUserQuestion for an ordinary chat');
    await until(present, 'native Pi question');
    assert.equal(handle.uiSnapshot().pendingUi.method, 'askUserQuestion');
    assert.equal(handle.uiSnapshot().pendingPermissions?.length || 0, 0);
    if (!i) {
      const point = await js(`(()=>{const r=document.querySelector('[data-ask-option=city5]').getBoundingClientRect();
        return {x:Math.round(r.x+60),y:Math.round(r.y+r.height/2)}})()`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
      await until(() => js("!!document.querySelector('[data-ask-option=city5]:hover')"), 'city hover');
      await new Promise(resolve => setTimeout(resolve, 150));
      fs.writeFileSync(path.join(out, 'ask-user-question.png'), (await win.webContents.capturePage()).toPNG());
      await click('[data-ask-option=city5]');
    } else if (i === 1) await click('[data-ask-action=cancel]');
    else if (i === 2) {
      await click('[data-ask-input=city]');
      await until(() => js("document.activeElement?.dataset.askInput === 'city'"), 'custom reply focus');
      await win.webContents.insertText('澳门');
      await until(() => js("document.querySelector('[data-ask-input=city]')?.value === '澳门'"), 'custom reply before locale switch');
      for (const [locale, hint, skip, submit, cancel] of [
        ['en-US', 'Or write your own reply', 'Skip', 'Send', 'Cancel'],
        ['ja-JP', 'または自分で回答を入力', 'スキップ', '送信', 'キャンセル'],
        ['ko-KR', '또는 직접 답변 입력', '건너뛰기', '보내기', '취소'],
        ['zh-CN', '或自行撰写回复', '跳过', '发送', '取消'],
      ]) {
        await js(`SoduWorkI18n.setLocale('${locale}',{persist:false,broadcast:false})`);
        const controls = await js(`(()=>{
          const dialog = document.querySelector('dialog[data-ask-user-question]'), el = sel => dialog.querySelector(sel);
          const field = el('[data-ask-input=city]');
          return [field.placeholder,el('[data-ask-action=skip]').textContent,el('[data-ask-action=submit]').textContent,
            el('[data-ask-action=cancel]').getAttribute('aria-label'),field.value,document.activeElement===field,
            el('.access-target').textContent,el('[data-ask-option=city5] .ask-option-label').textContent];
        })()`);
        assert.deepEqual(controls, [hint, skip, submit, cancel, '澳门', true, '你想查哪个城市今天的天气？', '成都']);
        if (locale === 'en-US') fs.writeFileSync(path.join(out, 'ask-user-question-en.png'), (await win.webContents.capturePage()).toPNG());
      }
      await click('[data-ask-action=submit]');
    } else await click('[data-ask-action=skip]');
    await until(() => results.length === i + 4 && !handle.inFlight(), 'Pi question completed');
    assert.equal(results.at(-1).ok, true, results.at(-1).reason);
    assert.equal(await present(), false);
    assert.deepEqual(JSON.parse(replies[i]), expected);
  }
  report.cases.push('Pi SDK receives a choice, cancellation, custom text or skip through chat IPC. Switching UI languages preserves focus, draft and original question.');
  stage('Runner question keyboard handling');
  // Stop forwarding late Pi snapshots before swapping to a synthetic Runner.
  off(); off = null;
  await until(() => js("(document.querySelector('#nchatList')?.textContent.match(/已收到本轮反馈/g)||[]).length === 4"), 'Pi transcript complete');
  const acpAnswers = [];
  acp = { attachedWindow: win, answerUi: answer => { acpAnswers.push(answer); return { ok: true }; } };
  const request = { requestId: 'acp-city', policyRevision: 3, action: 'native.question', title: '请选择城市',
    options: cities.map((name, i) => ({ name, optionId: 'opaque:' + i, kind: 'allow_once' })) };
  const press = keyCode => {
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode });
  };
  for (const [i, key] of ['6', 'Escape'].entries()) {
    publish(null, handle, { kind: 'changed' }, { ...handle.uiSnapshot(), pendingPermissions: [request] });
    await until(() => js("!!document.activeElement.closest('.access-question')"), 'ACP choice focused ' + key);
    press('Down');
    await until(() => js("document.activeElement.dataset.permissionOption==='opaque:0'"), 'first ACP option ' + key);
    press(key);
    await until(() => acpAnswers.length === i + 1, 'ACP choice response');
    assert.deepEqual(acpAnswers[i], { requestId: 'acp-city', policyRevision: 3,
      ...(!i ? { decision: 'answer', optionId: 'opaque:5' } : { decision: 'deny' }) });
    publish(null, handle, { kind: 'changed' }, handle.uiSnapshot());
    await until(() => js("!document.querySelector('.access-question')"), 'ACP dismissed');
  }
  acp = null;
  report.cases.push('Synthetic ACP questions preserve opaque option IDs, focus and keyboard selection, with separate cancellation.');
  const draftResult = await js(`(async()=>{
    const host=document.createElement('div'),input=document.createElement('textarea');host.append(input);document.body.append(host);
    const previous=window.SoduWorkQuestions;let forms=0;
    window.SoduWorkQuestions={askUserQuestion(o){forms++;o.onAnswer({roomId:'room-123'});return{};},close(){}};
    const picker=ChatPluginMention.create({input,host,catalog:async()=>({items:[
      {pluginId:'required-input',name:'Required input',personal:true,enabled:true,inputs:[{key:'roomId',label:'Room ID',type:'text',required:true}]},
      {pluginId:'later-draft',name:'Later draft',personal:true,enabled:true}
    ]})});
    try {
      await picker.select('required-input');const beforeSend=forms;
      const first=await picker.resolve('test','','query');const saved=picker.draft();
      await picker.select('later-draft');picker.consume(first.items);const remaining=picker.selected().map(p=>p.pluginId);
      picker.clear();picker.restore(saved);await picker.resolve('test','','query');const afterRetry=forms;
      picker.consume(saved);await picker.select('required-input');await picker.resolve('test','','new query');
      return{beforeSend,remaining,afterRetry,afterNew:forms,savedValue:saved[0].inputValues.roomId};
    }finally{picker.destroy();host.remove();window.SoduWorkQuestions=previous;}
  })()`);
  assert.deepEqual(draftResult, { beforeSend: 0, remaining: ['later-draft'], afterRetry: 1, afterNew: 2, savedValue: 'room-123' });
  report.cases.push('Picker consumption preserves later picks, restores required inputs on retry, and does not reuse old parameters on a new selection.');
  assert.deepEqual(await js('window.errors'), []); assert.deepEqual(errors, []);
  report.ok = true;
}).catch(async error => {
  report.error = error.stack || String(error);
  if (win && !win.isDestroyed()) report.ui = await js('({text:document.body.innerText,menu:document.querySelector(".nplugin-menu")?.outerHTML,input:document.querySelector("#nchatInput")?.value,selection:document.querySelector("#nchatInput")?.selectionStart,focus:document.activeElement?.id,errors:window.errors})').catch(() => null);
}).finally(async () => {
  ready = false; off?.(); await fixture?.close(); restoreLoader?.(); win?.destroy();
  report.toolCalls = executions.length;
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, cases: report.cases, error: report.error, report: path.join(out, 'report.json') }));
  app.exit(report.ok ? 0 : 1);
});
