'use strict';

const electron = require('electron');
const { isolateProfile, withTemporaryRoot } = require('./lib/isolated-profile.cjs');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const run = withTemporaryRoot('soduwork-history-pages-', temp => require('node:child_process').spawnSync(electron, [__filename], {
    env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp }, stdio: 'inherit', windowsHide: true, timeout: 180000 }));
  if (run.error) console.error(run.error.message);
  process.exit(run.status ?? 1);
}

const { app, BrowserWindow, ipcMain } = electron;
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { createHash } = require('node:crypto'), { pathToFileURL } = require('node:url');
const { userData: profile } = isolateProfile(app, 'history-pages');
const client = path.resolve(__dirname, '..');
app.disableHardwareAcceleration();
let win, history;
const js = expression => win.webContents.executeJavaScript(expression, true);
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const marker = (id, index) => id + ' message ' + index + '.';
const list = '#nchatList';
const node = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
const contains = (selector, text) => node(selector) + '?.textContent.includes(' + JSON.stringify(text) + ')';
async function until(condition, description) {
  for (const deadline = Date.now() + 12000; Date.now() < deadline; ) {
    if (await js(condition)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const status = await js("JSON.stringify({older:document.querySelector('[data-load-older]')?.textContent,page:document.querySelector('[data-history-status]')?.textContent,notices,errors})");
  throw Error(description + ' · ' + status);
}
async function scrollEarlier(anchorSelector) {
  return js(`(async () => {
    const scroll = document.querySelector('#nchatScroll');
    scroll.focus(); scroll.scrollTop = 0;
    const selector = ${JSON.stringify(anchorSelector || '')};
    const offset = selector ? document.querySelector(selector).getBoundingClientRect().top : null;
    scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    await new Promise(resolve => requestAnimationFrame(resolve));
    return offset;
  })()`);
}
const enter = id => js("NativeChat.enter(''," + JSON.stringify(id) + ")");

app.whenReady().then(async () => {
  const actor = require('../tests/helpers/platform-session-fixture.cjs').identity();
  const owner = require('../main/platform-connections/runtime.cjs').scope(actor);
  const directory = path.join(profile, 'pi-agent', 'sessions', 'fixture');
  fs.mkdirSync(directory, { recursive: true });
  const attachment = path.join(profile, 'layout-note.txt');
  fs.writeFileSync(attachment, 'Synthetic attachment for historical prompt alignment.');
  const rows = [['history-medium', 302], ['history-long', 2184]].map(([id, count]) => {
    const entries = [{ type: 'session', id }];
    for (let index = 0; index < count; index++) {
      // The initial window starts inside the last turn of the medium archive.
      // Its user's saved timestamp is needed to display the final reply duration.
      const longTurn = id === 'history-medium' && index >= 200;
      const commandTurn = id === 'history-long' && index >= 143 && index <= 145;
      const question = !commandTurn && (longTurn ? index === 200 : index % 2 === 0);
      const turn = longTurn ? 100 : Math.floor(index / 2);
      const elapsedMs = longTurn ? Math.round(23000 * (index - 200) / (count - 201)) : question ? 0 : 23000;
      const timestamp = Date.UTC(2026, 0, 1) + turn * 60000 + elapsedMs;
      let content = [{ type: 'text', text: marker(id, index) }];
      if (id === 'history-medium' && index === 2) content[0].text += ' Long prompt content.'.repeat(30);
      if (id === 'history-medium' && index === 4) content[0].text = require('../main/pi-session/attachment-contract')
        .augment(content[0].text, [{ path: attachment, name: 'layout-note.txt', type: 'text/plain' }]);
      if (id === 'history-long' && index === 135) content = [{ type: 'thinking', thinking: 'Saved early reasoning' }];
      if (id === 'history-long' && index === 137)
        content.push({ type: 'toolCall', id: 'cancelled-edit', name: 'edit', arguments: { path: 'fixture.txt' } });
      if (commandTurn) content = index === 144
        ? [{ type: 'thinking', thinking: 'Archived command reasoning' }]
        : [{ type: 'toolCall', id: 'command-' + index, name: 'bash', arguments: { command: 'fixture-command' } }];
      entries.push({ type: 'message', id: 'm' + index, parentId: index ? entries.at(-1).id : null,
        timestamp: new Date(timestamp).toISOString(), message: { role: question ? 'user' : 'assistant', timestamp,
          content, ...(question ? {} : { completedAt: timestamp, stopReason: 'stop' }) } });
      if (commandTurn && index !== 144) entries.push({ type: 'message', id: 'result-' + index, parentId: 'm' + index,
        message: { role: 'toolResult', toolName: 'bash', toolCallId: 'command-' + index, timestamp,
          content: [{ type: 'text', text: 'Fixture command receipt' }], isError: false } });
      if (id === 'history-long' && index === 137) entries.push({ type: 'message', id: 'edit-result', parentId: 'm137',
        message: { role: 'toolResult', toolName: 'edit', toolCallId: 'cancelled-edit', timestamp, content: [], isError: false,
          details: { soduWorkAccessChange: { state: 'cancelled', cancelReason: 'access-change' } } } });
    }
    const archive = path.join(directory, id + '.jsonl');
    fs.writeFileSync(archive, entries.map(item => JSON.stringify(item)).join('\n') + '\n');
    return { id, path: archive, adapterId: 'pi', title: id, count, cwd: profile, workOwner: owner,
      creator: { account: 'one', hub: actor.hub } };
  });
  const initialDigests = rows.map(row => digest(row.path));
  const session = { findBySessionId: () => null, historyEntry: require('../main/pi-session/session').historyEntry,
    archivedConversation: async (_app, id) => rows.find(row => row.id === id) };
  require('../main/conversation/requirement-context').cachedIdentity = () => actor;
  const store = require('../main/conversation/replica-store.cjs').create(path.join(profile, 'history.sqlite'));
  const dbReads = { deviceHistory: 0, conversationTranscript: 0, deviceHistoryVersion: 0, deviceHistoryAnchor: 0, previewGeneration: 0 };
  for (const method of Object.keys(dbReads)) {
    const original = store[method];
    store[method] = function (...args) { dbReads[method]++; return original.apply(this, args); };
  }
  history = require('../main/conversation/shared-history.cjs').create({ app, session, store, identityOf: () => actor });
  await history.register(rows);
  const views = new Map(), reads = [];
  let intercept, nextOpen, snapshotCalls = 0;
  function holdNextRead() {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    intercept = async payload => {
      started.resolve(payload);
      return { ok: true, snapshot: await release.promise || payload.snapshot };
    };
    return { started: started.promise, release: release.resolve };
  }
  ipcMain.handle('pi-session-open', async (_event, options) => {
    assert.equal(options.historyIntent, 'view');
    if (nextOpen) { const wait = nextOpen; nextOpen = null; await wait(); }
    const view = await history.open(options.chatId, { historyPreview: true, allowContinuation: true });
    views.set(view.ref, view);
    return require('../main/pi-session/open-reply').openReply(app, view);
  });
  ipcMain.handle('pi-session-release', async (_event, ref) => { await views.get(ref)?.close(); views.delete(ref); return { ok: true }; });
  ipcMain.handle('pi-session-snapshot', async (_event, ref, options = {}) => {
    snapshotCalls++;
    const view = views.get(ref), snapshot = await view.loadHistory(options) || view.snapshot();
    if (options.messageLimit) reads.push({ options, start: snapshot.history.messageStart, end: snapshot.history.messageEnd });
    if (options.messageLimit && intercept) {
      const reply = intercept; intercept = null; return reply({ ref, snapshot });
    }
    return { ok: true, snapshot };
  });
  for (const [channel, reply] of Object.entries({ 'pi-session-open-application': { ok: true, handled: false },
    'pi-session-history': { ok: true, chats: rows }, 'pi-session-outputs': { ok: true, items: [] },
    'pi-session-runtimes': { ok: true, runtimes: [{ id: 'pi' }], availableRuntimes: [{ id: 'pi' }] },
    'access-preferences-get': { ok: true, mode: 'standard' }, 'work-preview-hide': { ok: true },
    'work-preview-destroy': { ok: true }, 'work-preview-reset-embedded': { ok: true } })) ipcMain.handle(channel, () => reply);

  const fixture = path.join(__dirname, 'fixtures/workbench-annotations.html');
  const html = fs.readFileSync(fixture, 'utf8')
    .replace('<title>', '<link rel="stylesheet" href="../../components/panels/chat-collaboration.css"><title>')
    .replace('<meta charset="utf-8">', '<meta charset="utf-8"><base href="' +
    pathToFileURL(path.dirname(fixture) + path.sep).href + '">').replace('<script src="../../components/panels/chat-message-renderer.js">', tag =>
    ['compose-candidate-navigation', 'chat-plugin-mention-model', 'chat-plugin-mention', 'chat-turn-summary', 'chat-reading-position', 'chat-tool-details']
      .map(name => '<script src="../../components/panels/' + name + '.js"></script>').join('') + tag);
  const file = path.join(profile, 'long-history.html');
  fs.writeFileSync(file, html);
  win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(client, 'preload.js'),
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_request, callback) => callback({ cancel: true }));
  await win.loadFile(file);
  await js("SoduWorkAPI.taskStorageKey=()=> 'fixture'; SoduWorkAPI.myModels=async()=>({usable:[{name:'fixture-model'}]}); void 0");

  // The sidebar opens the bounded text page first, then requests its native
  // view without a send. Hold the second IPC to exercise the actual handoff.
  const desktop = require('../main/conversation/desktop-history-reader.cjs').create({ app, session, store,
    trusted: event => event.sender === win.webContents, cards: async () => ({ cards: [] }) });
  ipcMain.handle('pi-session-read-local', (event, id, options) => desktop.request(event, id, options));
  const pendingView = Promise.withResolvers();
  nextOpen = () => pendingView.promise;
  assert.equal(await js(`window.WorkspaceNavigation={consumeApplicationRoute:()=>true};
    NativeChat.enter('', 'history-medium', {passiveHistory:true, applicationRoute:{deviceHistory:true}})`), true);
  await until(contains(list, marker('history-medium', 301)), 'Device text is readable before the detail view resolves');
  assert.equal(await js('NativeChat.sessionInfo().devicePage'), true);
  assert.equal(await js('!!document.querySelector("[data-device-details]")'), false);
  await js("document.querySelector('#nchatInput').focus()");
  await win.webContents.insertText('Next draft');
  pendingView.resolve();
  await until(contains('.nturn-summary', '23s'), 'The selected archive restores elapsed time without a click');
  assert.equal(nextOpen, null);
  assert.equal(await js("document.querySelector('#nchatInput').value"), 'Next draft');
  assert.equal(await js('!!document.querySelector("[data-device-details]")'), false);
  await js("delete window.WorkspaceNavigation; NativeChat.reset(); void 0");

  for (const row of rows) {
    assert.equal(await enter(row.id), true);
    await until(contains(list, marker(row.id, row.count - 1)), 'Latest message visible');
    if (row.id === 'history-medium')
      assert.equal(await js(contains(list, marker(row.id, 200))), false, 'The first screen omits the beginning of this turn');
    await until(contains('.nturn-summary', '23s'), 'Completed turn has its archived elapsed time');
    const region = '.nchat-archive', status = '[data-history-status]';
    const first = region + ' [data-history-index]';
    const delayed = row.id === 'history-medium' ? holdNextRead() : null;
    await scrollEarlier();
    if (delayed) {
      // Deliver a newer same-ref publication while the one live expansion is held.
      const { ref, snapshot } = await delayed.started;
      const final = { ...snapshot.messages.at(-1), text: 'Newly settled reply',
        blocks: [{ kind: 'text', text: 'Newly settled reply', done: true }] };
      win.webContents.send('pi-session-event', { ref, kind: 'settled', snapshot: { ...snapshot, status: 'idle',
        messages: [...snapshot.messages.slice(0, -1), final] } });
      await until(contains(list, final.text), 'Settled publication reaches the selected chat');
      delayed.release({ ...snapshot, status: 'streaming' });
      await until(node(status) + '.textContent === ""', 'Older request completes');
      assert.equal(await js(contains(list, final.text)), true);
      assert.equal(await js('NativeChat.isBusy()'), false);
    }
    const liveStart = row.count - 160;
    await until(contains(list, marker(row.id, liveStart)), 'One expanded live window');
    await until(node(status) + '.textContent === ""', 'Anchor has settled');
    assert.equal(reads.at(-1).options.messageLimit, 160);
    if (delayed) {
      // A byte-limited page may be shorter than requested: resume at the
      // boundary actually returned, including when it cuts through a turn.
      intercept = ({ snapshot }) => ({ ok: true, snapshot: { ...snapshot,
        messages: snapshot.messages.slice(40), history: { ...snapshot.history,
          messageStart: snapshot.history.messageIndices[40], messageIndices: snapshot.history.messageIndices.slice(40) } } });
      for (const start of [102, 22, 0]) {
        await scrollEarlier(); await until(contains(first, marker(row.id, start)), 'Byte-limited page boundary');
      }
      assert.equal(await js('document.querySelectorAll("[data-history-index]").length'), liveStart);
      const size = win.getSize();
      try {
        for (const width of [1200, 760, 390]) {
          win.setSize(width, 800);
          for (const [index, expanded] of [[0, false], [2, false], [2, true], [4, false]]) {
            const geometry = await js(`(async()=>{
              const row=document.querySelector('.nchat-archive [data-history-index="${index}"]');
              const message=row.querySelector('.nmsg.user'), bubble=message.querySelector('.nbubble');
              const details=message.querySelector('.nuser-long');
              if(details) details.open=${expanded};
              bubble.scrollIntoView({block:'start'});
              await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
              const column=document.querySelector('.nchat-archive').getBoundingClientRect(), rect=bubble.getBoundingClientRect();
              const files=message.querySelector('.nuser-atts')?.getBoundingClientRect();
              return {width:column.width,rightGap:column.right-rect.right,bubbleWidth:rect.width,
                long:message.classList.contains('long'), columnWidth:message.closest('.nchat-main').clientWidth,
                attachmentRightGap:files?column.right-files.right:null,
                rowDisplay:getComputedStyle(row).display};
            })()`);
            const context = JSON.stringify({ width, index, expanded, ...geometry });
            assert.ok(Math.abs(geometry.rightGap) <= 1, 'Historical prompts align to the right: ' + context);
            // Long prompts follow the chat column's compact layout, including in the archive.
            const longLimit = geometry.columnWidth <= 520 ? 0.96 : 0.88;
            const maxRatio = geometry.long ? longLimit : 0.8;
            assert.ok(geometry.bubbleWidth <= geometry.width * maxRatio + 1, 'Historical prompts retain width limits: ' + context);
            assert.equal(geometry.rowDisplay, 'block', 'Message owners retain the original block layout');
            if (index === 4) {
              assert.notEqual(geometry.attachmentRightGap, null, 'The historical attachment remains visible');
              assert.ok(Math.abs(geometry.attachmentRightGap) <= 1, 'Attachments remain aligned with the prompt: ' + context);
            }
          }
        }
      } finally { win.setSize(...size); }
      continue;
    }
    for (let end = liveStart; end > 184; end -= 80) {
      const owner = '[data-message-owner="' + liveStart + '"]';
      const before = await scrollEarlier(end === liveStart ? owner : '');
      await until(contains(first, marker(row.id, end - 80)), 'Cursor page above live window');
      assert.deepEqual(reads.at(-1).options, { messageEnd: end, messageLimit: 80, toolLimit: 160 });
      if (end === liveStart) {
        const after = await js(node(owner) + '.getBoundingClientRect().top');
        assert.ok(Math.abs(after - before) <= 2, 'First prepend retains the live anchor: ' + JSON.stringify({ before, after }));
      }
    }
    intercept = () => ({ ok: false, reason: 'Page read interrupted' });
    await scrollEarlier();
    await until(contains(status, '加载失败'), 'Inline failure, retry by scrolling up again');
    await scrollEarlier();
    await until(contains(first, marker(row.id, 104)), 'Nearest prior page is above the live transcript');
    assert.equal(await js(contains(region + ' > :last-child', '用时 23s')), true);
    assert.equal(await js(contains(region, 'Saved early reasoning')), true);
    assert.deepEqual(await js(`(() => {
      const page = document.querySelector('.nchat-archive');
      const owners = [143, 144, 145].map(i => page.querySelector('[data-history-index="' + i + '"]'));
      const card = owners[0]?.querySelector('.ntool-batch.has-reasoning');
      const group = card?.querySelector('[data-tool-group]'), thought = card?.querySelector('[data-think]');
      const collapsed = group?.getAttribute('aria-expanded') === 'false';
      group?.click();
      thought?.click();
      return { owners: owners.filter(Boolean).length, collapsed, count: card?.querySelector('.ntool-batch-count')?.textContent,
        opened: group?.getAttribute('aria-expanded') === 'true' && thought?.getAttribute('aria-expanded') === 'true',
        thoughtInCard: card?.textContent.includes('Archived command reasoning'),
        standalone: owners.some(row => row?.querySelector('.nmsg > .nthink')),
        nextPrompt: page.querySelector('[data-history-index="146"] .nmsg.user')?.textContent.includes('history-long message 146.') };
    })()`), { owners: 3, collapsed: true, count: '2 次调用', opened: true, thoughtInCard: true, standalone: false, nextPrompt: true });
    await js(node(region + ' [data-tool="history-long:cancelled-edit"]') + '.click()');
    await until(contains(region + ' .ntool.open pre', '此操作在执行前因权限调整而取消'), 'Read the archived tool receipt inline');
    const anchorSelector = '[data-history-index="104"]';
    const anchorTop = await scrollEarlier(anchorSelector);
    await until(contains(first, marker(row.id, 24)), 'Previous page');
    const geometry = await js(`(()=>{const scroll=document.querySelector('#nchatScroll');return {
      anchor:document.querySelector('${anchorSelector}').getBoundingClientRect().top, top:scroll.scrollTop,
      viewport:scroll.clientHeight, height:scroll.scrollHeight, follow:scroll.__soduworkScrollFollow?.follow
    }})()`);
    assert.ok(Math.abs(geometry.anchor - anchorTop) <= 2,
      'Prepending a page retains the viewport offset: ' + JSON.stringify({ anchorTop, ...geometry }));
    await scrollEarlier(); await until(contains(first, marker(row.id, 0)), 'First message');
    const indices = await js('Array.from(document.querySelectorAll("[data-history-index]"), row => Number(row.dataset.historyIndex))');
    assert.deepEqual(indices, Array.from({ length: liveStart }, (_, index) => index), 'Every older message appears once in order');
    assert.equal(await js(node(first) + '.querySelector("[data-copy-message]").getAttribute("data-copy-message")'), marker(row.id, 0));
    await js(`Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async text => { window.copiedHistoryText = text; } } });
      document.querySelector('.nchat-archive [data-copy-message]').click()`);
    await until('window.copiedHistoryText === ' + JSON.stringify(marker(row.id, 0)), 'Archived copy uses the message text');
    assert.equal(await js(contains(list, marker(row.id, liveStart - 1))), false, 'The live window remains bounded');
    assert.equal(await js('document.querySelector("dialog[open]") === null'), true);
    const readCount = reads.length;
    await scrollEarlier(); assert.equal(reads.length, readCount, 'Stop when all messages are visible');
    // The live projection skips internal messages; raw owners need not be consecutive.
    const live = views.get(await js('NativeChat.sessionInfo().ref'));
    const snapshot = await live.loadHistory({ messageLimit: 160, toolLimit: 320 }) || live.snapshot();
    assert.equal(snapshot.history.messageStart, liveStart);
    const readingIndex = await js('NativeChat.readingPosition().anchor.index');
    const owners = snapshot.history.messageIndices.map((owner, i) => i ? owner + 1 : owner);
    const publishTail = offset => win.webContents.send('pi-session-event', { ref: live.ref, kind: 'settled',
      snapshot: { ...snapshot, messages: snapshot.messages.slice(offset), history: { ...snapshot.history,
        totalMessages: owners.at(-1) + 1, messageEnd: owners.at(-1) + 1,
        messageStart: owners[offset], messageIndices: owners.slice(offset) } } });
    publishTail(0);
    await until(node('[data-message-owner="' + owners.at(-1) + '"]') + ' !== null', 'Sparse projection rendered');
    publishTail(1);
    await until(node('[data-message-owner="' + owners[0] + '"]') + ' === null', 'Live tail advances across the hidden message');
    assert.equal(await js(contains(region, marker(row.id, liveStart))), true, 'Displaced visible message joins the archive');
    assert.equal(await js('NativeChat.readingPosition().anchor.index'), readingIndex, 'Sparse live updates preserve earlier pages');
    win.webContents.send('pi-session-event', { ref: live.ref, kind: 'settled', snapshot });
    await until(node('[data-message-owner="' + liveStart + '"]') + ' !== null', 'Original live tail restored');
    await js("document.querySelector('.nchat-jump-latest').click()");
    await until("document.querySelector('#nchatScroll').__soduworkScrollFollow.follow", 'Return to latest');
    await js("window.dispatchEvent(new Event('soduwork-data-scope-changed'))");
    const abandoned = holdNextRead();
    await scrollEarlier(); await abandoned.started;
    await js("document.querySelector('.nchat-jump-latest').click()");
    abandoned.release();
    await until(node(status) + '.textContent === ""', 'Abandoned page request finishes');
    assert.equal(await js(node(region) + ' === null'), true, 'A late page cannot displace the jump to latest');
    const pending = holdNextRead();
    await scrollEarlier(); await pending.started;
    await js("window.dispatchEvent(new Event('soduwork-data-scope-changed'))");
    pending.release();
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert.equal(await js(node(region) + ' === null'), true, 'Discard a page returned after an account switch');

    const beforeRestore = reads.length;
    assert.equal(await js('NativeChat.restoreReadingPosition({follow:false,messageStart:184,messageLimit:2000,anchor:{index:104,offset:0}})'), true);
    const restoreReads = reads.slice(beforeRestore);
    assert.ok(restoreReads.length > 1 && restoreReads.every(read => read.options.messageLimit <= 160),
      'Recover old bookmarks without restoring the entire 2,000-message live window');
    assert.equal(await js('NativeChat.readingPosition().anchor.index'), 104);
  }
  const [other, selected] = rows;
  const paint = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  async function revisit(index) {
    assert.equal(await enter(selected.id), true);
    assert.equal(await js('NativeChat.restoreReadingPosition(' + JSON.stringify({ follow: false,
      messageStart: selected.count - 160, messageLimit: 160, anchor: { index, offset: -5 } }) + ')'), true);
    const before = await js('NativeChat.readingPosition()');
    assert.equal(before.anchor.index, index);
    assert.equal(await enter(other.id), true);
    assert.equal(await js(contains('#nchatScroll', marker(selected.id, index))), false, 'Another chat has its own history');
    await paint();
    const previous = { ...dbReads }, cursor = reads.length, beforeReturnSnapshots = snapshotCalls, started = performance.now();
    assert.equal(await enter(selected.id), true);
    await paint();
    const after = await js('NativeChat.readingPosition()');
    const elapsed = Math.round(performance.now() - started);
    const difference = Object.fromEntries(Object.entries(dbReads).map(([key, count]) => [key, count - previous[key]]));
    const pages = reads.slice(cursor).filter(read => Number.isInteger(read.options.messageEnd));
    console.log(JSON.stringify({ index, returnedIndex: after.anchor?.index, follow: after.follow,
      elapsedMs: elapsed, cursorRequests: pages.length, snapshotRequests: snapshotCalls - beforeReturnSnapshots,
      sqliteCalls: difference }));
    assert.equal(after.anchor?.index, index, 'Return to the same message');
    assert.ok(Math.abs(after.anchor.offset - before.anchor.offset) < 3, 'Return to the same viewport offset');
    assert.ok(pages.every(page => page.options.messageLimit <= 80), 'Earlier pages stay bounded');
    return { pages, difference };
  }
  await js("NativeChat.reset(); dispatchEvent(new Event('soduwork-data-scope-changed'))");
  for (const index of [selected.count - 315, 25]) {
    const { pages, difference } = await revisit(index);
    assert.equal(pages.length, 0, 'A warm bookmark reuses its cached cursor page');
    assert.equal(difference.deviceHistory, 0, 'An unchanged warm Pi preview avoids reading the full SQLite body');
    assert.equal(difference.conversationTranscript, 0, 'An unchanged preview avoids reading the full dialogue');
  }
  // Expire only the renderer's detached page cache; the reading position survives.
  await enter(other.id);
  const expired = reads.length;
  await js('window.originalNow=Date.now; Date.now=()=>originalNow()+600000; void 0');
  try { assert.equal(await enter(selected.id), true); }
  finally { await js('Date.now=window.originalNow; delete window.originalNow; void 0'); }
  assert.equal(await js('NativeChat.readingPosition().anchor.index'), 25);
  assert.equal(reads.slice(expired).filter(read => Number.isInteger(read.options.messageEnd)).length, 1,
    'An expired deep bookmark fetches only its visible page');
  const gap = '.nchat-history-gap';
  const nextIndex = Number(await js("document.querySelector('.nchat-history-page:last-of-type [data-history-index]:last-child').dataset.historyIndex")) + 1;
  // Drive native keyboard activation without bringing the hidden fixture window forward.
  const keyboard = win.webContents.debugger;
  keyboard.attach();
  try {
    await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(node(gap) + '.focus({preventScroll:true})');
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await keyboard.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
    await keyboard.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    await until(contains('.nchat-archive', marker(selected.id, nextIndex)), 'Enter loads the next contiguous message');
    assert.equal(await js('document.activeElement === ' + node(gap)), true, 'The reader can request another page by keyboard');
  } finally { keyboard.detach(); }
  await js("document.querySelector('.nchat-jump-latest').click()");
  await until("NativeChat.readingPosition()?.follow", 'The reader returned to latest');
  await enter(other.id);
  const followed = reads.length;
  await enter(selected.id);
  assert.equal(await js('NativeChat.readingPosition().follow'), true);
  assert.equal(reads.length, followed, 'Returning at latest avoids fetching earlier pages');
  assert.deepEqual(rows.map(row => digest(row.path)), initialDigests);

  const oldIndex = selected.count - 315;
  const bookmark = { follow: false, messageLimit: 160, messageStart: selected.count - 160,
    anchor: { index: oldIndex, offset: 0 } };
  assert.equal(await js('NativeChat.restoreReadingPosition(' + JSON.stringify(bookmark) + ')'), true);
  const revision = () => js('NativeChat.sessionInfo().ref').then(ref => views.get(ref).snapshot().history.pageRevision);
  const previousRevision = await revision();
  assert.ok(previousRevision);
  await enter(other.id);
  const oldTail = marker(selected.id, selected.count - 1), newTail = 'New reply while another chat was open.';
  const newEntries = ['A new question while away.', newTail].map((text, offset) => {
    const index = selected.count + offset, timestamp = Date.UTC(2026, 0, 3) + offset * 1000;
    return { type: 'message', id: 'm' + index, parentId: 'm' + (index - 1), timestamp: new Date(timestamp).toISOString(),
      message: { role: offset ? 'assistant' : 'user', timestamp, content: [{ type: 'text', text }],
        ...(offset ? { stopReason: 'stop', completedAt: timestamp } : {}) } };
  });
  fs.appendFileSync(selected.path, newEntries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const priorRevisionReads = reads.length;
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  nextOpen = () => { started.resolve(); return proceed.promise; };
  await js("window.pendingVisit=NativeChat.enter('', " + JSON.stringify(selected.id) + "); void 0");
  await started.promise;
  try {
    assert.equal(await js(contains('#nchatScroll', oldTail)), false, 'Reopening waits for the validated local preview');
  } finally { proceed.resolve(); }
  assert.equal(await js('pendingVisit'), true);
  await until(contains(list, newTail), 'An extended native history produces the new tail');
  assert.notEqual(await revision(), previousRevision, 'An appended turn invalidates the old page revision');
  assert.equal(await js('NativeChat.restoreReadingPosition(' + JSON.stringify(bookmark) + ')'), true);
  assert.ok(reads.slice(priorRevisionReads).some(read => Number.isInteger(read.options.messageEnd)),
    'A new history revision fetches fresh cursor pages for the bookmark');
  assert.equal(await js(contains('.nchat-archive', marker(selected.id, oldIndex))), true);
  await enter(other.id);
  await js("SoduWorkAPI.taskStorageKey=()=> 'another-fixture-scope'; dispatchEvent(new Event('soduwork-data-scope-changed'))");
  await enter(selected.id);
  assert.equal(await js('NativeChat.readingPosition().follow'), true, 'An account change discards the previous bookmark');
  assert.equal(await js(node('.nchat-archive') + ' === null'), true, 'Another account receives no retained pages');
  // Exercise both tool cursor controls with real DOM, IPC and detached page
  // lifecycles. The backend's projection and budget are covered separately.
  const ref = await js('NativeChat.sessionInfo().ref'), original = views.get(ref).snapshot();
  const tool = id => ({ id, name:'inspect_data', args:{}, state:'done', after:1, detailsDeferred:true, detailVersion:'1' });
  const at = (snapshot, id) => ({...tool(id),after:snapshot.messages.length - 2});
  const marked = snapshot => ({ ...snapshot, tools:[at(snapshot,'retained')], history:{...snapshot.history, toolPageBefore:'retained'} });
  const continueTools = ({snapshot}) => ({ok:true,snapshot:{...snapshot,tools:[at(snapshot,'expanded'),at(snapshot,'retained')]}});
  let detailReads = 0;
  ipcMain.handle('pi-session-tool-detail',(_event,_ref,id) => {
    detailReads++;
    return {ok:true,tool:{...tool(id),name:'inspect_data',result:'Verified detailed receipt',detailsDeferred:false}};
  });
  win.webContents.send('pi-session-event',{ref,kind:'settled',snapshot:marked(original)});
  const button = '[data-earlier-tools]';
  async function expandTools(root) {
    await until('Boolean('+node(root+' '+button)+')','An earlier-operation button is visible');
    intercept = continueTools;
    await js(node(root+' '+button)+'.click()');
    const target = root+' [data-tool="expanded"]';
    await until('Boolean('+node(target)+')','An earlier operation is mounted');
    assert.equal(await js('document.querySelectorAll('+JSON.stringify(root+' [data-tool="retained"]')+').length'),1);
    await js(node(target)+'.click()');
    await until(contains(root,'Verified detailed receipt'),'Expanded operation can load its detail');
    assert.equal(await js(node(root+' '+button)+' === null'), true);
  }
  await expandTools(list);
  await scrollEarlier();
  await until(contains(list,marker(selected.id,selected.count+2-160)),'Live message window is expanded');
  intercept = ({snapshot})=>({ok:true,snapshot:marked(snapshot)});
  await scrollEarlier();
  await expandTools('.nchat-archive');
  assert.equal(detailReads,2);
  const dsh = { id: 'dsh-plan-history', adapterId: 'dsh', title: 'DSH follow-up', cwd: profile, workOwner: owner,
    creator: { account: 'one', hub: actor.hub } };
  const progress = 'Check the outline', dialogue = [
    { role: 'user', text: 'Outline\n' }, { role: 'assistant', text: 'First answer' },
    { role: 'user', text: 'Revise' }, { role: 'assistant', text: 'Second answer' },
  ];
  const events = dialogue.flatMap((message, i) => message.role === 'user' ? [{ kind: 'user', text: message.text.trim() }] : [
    { kind: 'step', tool: 'Plan', text: progress }, { kind: 'say', streamId: 'answer-' + i, text: message.text, done: true },
  ]).map((event, index) => ({ seq: index + 1, ...event }));
  require('../main/runner-runtime').rpc = async (method, { ref, since }) => {
    assert.equal(method, 'job.session');
    return { ok: true, data: { ok: true, ref, seq: events.length, items: events.slice(since) } };
  };
  const [registered] = await history.register([dsh]);
  assert.equal(store.saveConversationTranscript(dsh.id, dialogue, { expectedRevision: registered.replicaRevision,
    expectedCatalogRevision: registered.revision, expectedTransferId: '' }).ok, true);
  assert.equal(await enter(dsh.id), true);
  assert.equal(await enter(rows[0].id), true);
  assert.equal(await enter(dsh.id), true);
  await until(contains(list, 'Second answer'), 'The verified DSH conversation opens');
  assert.deepEqual(await js("[...document.querySelectorAll('#nchatList .nmsg.user .nbubble')].map(p => p.textContent.trim())"),
    ['Outline', 'Revise']);
  assert.deepEqual(await js("[...document.querySelectorAll('#nchatList .nruntime-notice p')].map(p => p.textContent)"),
    [progress, progress]);
  assert.deepEqual(await js("[...document.querySelectorAll('#nchatList .nmsg.ai .ntext')].map(p => p.textContent.trim())"),
    ['First answer', 'Second answer']);
  assert.equal(await js("document.querySelector('#nchatInput').disabled"), false);
  await js("document.querySelector('#nchatInput').focus()");
  await win.webContents.insertText('Continue the outline');
  assert.equal(await js("document.querySelector('#nchatInput').value"), 'Continue the outline');
  assert.deepEqual(await js('errors'), []);
  console.log('PASS historical prompt alignment, paging, elapsed time, reasoning, cancelled tools, retry, account switch, late snapshots and DSH Plan progress.');
}).catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await history?.close(); win?.destroy(); app.exit(process.exitCode || 0); });
