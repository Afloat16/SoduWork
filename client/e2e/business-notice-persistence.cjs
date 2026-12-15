'use strict';
// Real Chromium IndexedDB/Web Locks and production store, reconciliation and presentation.
// All identities, task events and inbox responses are synthetic; no Hub or private profile.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const electron = require('electron');
const output = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-business-notices-')));
if (typeof electron === 'string') {
  fs.mkdirSync(output, { recursive: true });
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const run = require('node:child_process').spawnSync(electron, [__filename, output],
    { env, windowsHide: true, stdio: 'inherit', timeout: 45000 });
  process.exit(run.status ?? 1);
} else {
  const { app, BrowserWindow, session } = electron;
  const windows = [], report = { ok: false, cases: [],
    boundary: 'Isolated real IndexedDB and Web Locks with synthetic identities/events; production modules remain unchanged.' };
  app.setPath('userData', path.join(output, 'profile'));
  app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
  const source = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const scripts = ['core/task-sync.js', 'core/store-lifecycle.js', 'core/store.js',
    'core/notice-persistence.js', 'core/mate-notice-sync.js', 'core/notifications.js'];
  const petCode = source('components/pet/pet-ui.js');
  const speech = petCode.slice(petCode.indexOf('/* Speech bubbles. */'), petCode.indexOf('/* Reaction animation. */'));
  const html = `<!doctype html><meta charset="utf-8"><style>
    #pet{position:fixed;left:300px;top:300px;width:72px;height:72px;display:none}
    ${source('components/pet/pet.css')}${source('components/panels/feedback-toast.css')}
  </style><div id="pet"></div><div id="petBubble" class="pet-bubble"></div><script>
    var owner='synthetic-alice',sounds=0,failures=[];
    addEventListener('error',e=>failures.push(e.message));
    addEventListener('unhandledrejection',e=>failures.push(String(e.reason)));
    var playOpenBox=()=>sounds++;
    var SoduWorkAPI={taskStorageKey:kind=>owner+':'+kind,
      clientAuthSnapshot:()=>({state:'active',user:{id:owner}}),
      mateMessages:async()=>({ok:true,items:[],nextCursor:''}),
      markMateMessageDelivered:async()=>({ok:true,status:'delivered',deliveredAt:200})};
  </script>${scripts.map(file => '<script>' + source(file).replace(/<\/script/gi, '<\\/script') + '</script>').join('')}
  <script>${speech}</script><script>
    var snapshot=()=>({persistent:MateNoticeSync.persistent,
      ids:MateNoticeSync.rows('received').map(r=>r.id),
      local:JSON.parse(localStorage.getItem(SoduWorkAPI.taskStorageKey('notices'))||'[]').map(r=>r.id),
      sounds,bubble:document.getElementById('petBubble').classList.contains('show'),
      toast:!!document.getElementById('deskToast')?.classList.contains('show'),failures});
    var settle=async()=>{await MateNoticeSync.restore();await new Promise(r=>setTimeout(r,0));return snapshot()};
    var resetPresentation=()=>{hidePetBubble();document.getElementById('deskToast')?.classList.remove('show')};
  </script>`;
  const code = win => script => win.webContents.executeJavaScript(`(async()=>{${script}})()`);
  const event = (id, text = 'Synthetic delivery is ready for review') => ({ type: 'notice',
    text, recipientId: 'synthetic-alice', taskId: 'synthetic-task', noticeEventId: 'review:' + id });
  async function check(name, fn) { const result = await fn(); report.cases.push({ name, result }); }
  app.whenReady().then(async () => {
    fs.mkdirSync(output, { recursive: true });
    session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith('file:') }));
    async function windowFor(name) {
      const file = path.join(output, name + '.html'); fs.writeFileSync(file, html);
      const win = new BrowserWindow({ show: false, width: 900, height: 650,
        webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
      win.webContents.on('console-message', details => {
        if (details.level === 'error') console.error(details.message);
      });
      windows.push(win); await win.loadFile(file); await code(win)('return settle()'); return win;
    }
    const first = await windowFor('first'), js = code(first);
    await check('local notice with real persistent storage reaches a toast', async () => {
      const state = await js(`Store.applyServerEvent(${JSON.stringify(event('empty-cache'))});return settle()`);
      assert.equal(state.persistent, true); assert.equal(state.sounds, 1);
      assert.equal(state.toast, true); assert.equal(state.bubble, false);
      assert.ok(state.ids.includes('review:empty-cache')); assert.ok(state.local.includes('review:empty-cache'));
      return state;
    });
    await check('enabled visible pet receives a new persistent local notice', async () => {
      const state = await js(`resetPresentation();cfg.petVisible=true;pet.style.display='block';
        Store.applyServerEvent(${JSON.stringify(event('pet-on'))});return settle()`);
      assert.equal(state.bubble, true); assert.equal(state.toast, false); assert.equal(state.sounds, 2);
      assert.ok(state.ids.includes('review:pet-on')); return state;
    });
    await check('remote durable history survives a later local review notice', async () => {
      const remote = { type: 'notice', serverMessageId: 'remote-1', messageId: 'remote-1', senderId: 'synthetic-bob',
        recipientId: 'synthetic-alice', text: 'Synthetic colleague message', createdAt: 100, kind: 'mate_message' };
      const state = await js(`await MateNoticeSync.handle(${JSON.stringify(remote)});resetPresentation();cfg.petVisible=false;pet.style.display='none';
        Store.applyServerEvent(${JSON.stringify(event('after-remote'))});return settle()`);
      assert.ok(state.ids.includes('mate_remote-1')); assert.ok(state.ids.includes('review:after-remote'));
      assert.equal(state.local.includes('mate_remote-1'), false); assert.equal(state.toast, true);
      assert.equal(state.sounds, 3); return state;
    });
    const second = await windowFor('second'), other = code(second);
    await check('two renderers share one transaction and present the same local event once', async () => {
      await Promise.all([js('resetPresentation()'), other('resetPresentation()')]);
      const before = await Promise.all([js('return snapshot()'), other('return snapshot()')]);
      await Promise.all([js(`Store.applyServerEvent(${JSON.stringify(event('shared'))})`),
        other(`Store.applyServerEvent(${JSON.stringify(event('shared'))})`)]);
      const after = await Promise.all([js('return settle()'), other('return settle()')]);
      assert.equal(after.reduce((sum, value) => sum + value.sounds, 0) - before.reduce((sum, value) => sum + value.sounds, 0), 1);
      assert.equal(after.filter(value => value.bubble || value.toast).length, 1);
      assert.equal(after[0].ids.filter(id => id === 'review:shared').length, 1); return after;
    });
    await check('cleared review replay stays silent but a new review version presents', async () => {
      await js('await MateNoticeSync.clear();resetPresentation()');
      const before = await other('resetPresentation();return snapshot()');
      const replay = await other(`Store.applyServerEvent(${JSON.stringify(event('shared'))});return settle()`);
      assert.equal(replay.sounds, before.sounds); assert.equal(replay.toast, false);
      const next = await other(`Store.applyServerEvent(${JSON.stringify(event('new-version'))});return settle()`);
      assert.equal(next.sounds, before.sounds + 1); assert.equal(next.toast, true);
      assert.ok(next.ids.includes('review:new-version')); return { replay, next };
    });
    await check('self-created task is silent while its later delivery notice still presents', async () => {
      const task = { id: 'self-task', title: 'Synthetic self assignment', status: 'todo', readOnly: false,
        myRoles: ['creator', 'requester', 'executor'], ownerClientId: 'synthetic-device' };
      const before = await other('resetPresentation();return snapshot()');
      const created = await other(`Store.applyServerEvent(${JSON.stringify({ type: 'task.created', task, arrival: 'self' })});return settle()`);
      assert.equal(created.sounds, before.sounds); assert.equal(created.toast, false);
      const updated = await other(`Store.applyServerEvent(${JSON.stringify({ type: 'task.updated', task: { ...task, status: 'doing' } })});return settle()`);
      assert.equal(updated.sounds, before.sounds); assert.equal(updated.toast, false);
      const reviewed = await other(`Store.applyServerEvent(${JSON.stringify(event('self-delivery'))});return settle()`);
      assert.equal(reviewed.sounds, before.sounds + 1); assert.equal(reviewed.toast, true);
      return { created, updated, reviewed };
    });
    await check('storage transaction failure is silent and a replay after recovery presents', async () => {
      const before = await other('resetPresentation();return snapshot()');
      const failed = await other(`const original=IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction=function(){throw Error('Synthetic storage unavailable')};
        try{Store.applyServerEvent(${JSON.stringify(event('storage-recovery'))});
          await navigator.locks.request('soduwork-notices:'+SoduWorkAPI.taskStorageKey('notices'),()=>true);
          await Promise.resolve();return snapshot();
        }finally{IDBDatabase.prototype.transaction=original}`);
      assert.equal(failed.sounds, before.sounds); assert.equal(failed.toast, false);
      assert.equal(failed.ids.includes('review:storage-recovery'), false);
      const recovered = await other(`Store.applyServerEvent(${JSON.stringify(event('storage-recovery'))});return settle()`);
      assert.equal(recovered.sounds, before.sounds + 1); assert.equal(recovered.toast, true);
      assert.ok(recovered.ids.includes('review:storage-recovery')); return { failed, recovered };
    });
    for (const win of windows) assert.deepEqual((await code(win)('return snapshot()')).failures, []);
    report.ok = true;
  }).catch(error => { report.error = error.stack; console.error(error); }).finally(() => {
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
    console.log(JSON.stringify({ ok: report.ok, output, cases: report.cases.length, error: report.error }));
    app.exit(report.ok ? 0 : 1);
  });
}
