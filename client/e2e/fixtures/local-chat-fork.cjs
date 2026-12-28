'use strict';
const assert = require('node:assert/strict');
const runnerId = process.env.SODUWORK_FORK_RUNNER_ID || 'opencode';
const runnerRule = '个人约定：#1971 的交付日为星期三。';
const ordinaryRule = '个人约定：#1988 的核对日为星期二。';

module.exports = async function run({ win, js, click, wait, key, shot, mark, opened, openMenu, delay, report, ready, json, fill, profile }) {
  const fs = require('node:fs'), path = require('node:path');
  function personal() {
    const root = path.join(profile, 'memory');
    return Object.fromEntries(fs.readdirSync(root, { recursive: true })
      .filter(file => fs.statSync(path.join(root, file)).isFile())
      .map(file => [file, require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
  }
  const requests = async () => (await json(ready.hub + '/__fixture__/state',
    { headers: { 'x-fixture-key': ready.controlKey } })).body.providerRequests;
  const trigger = '.ws-chat-menu:popover-open .ws-fork-trigger';
  const worktree = process.env.SODUWORK_FORK_WORKTREE === '1';
  const memory = path.join(profile, 'memory');
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && (!fs.existsSync(memory) ||
      !fs.readdirSync(memory, { recursive: true }).some(file => path.basename(file) === 'personal.md'))) await delay(100);
  const original = personal();
  assert.ok(Object.keys(original).some(file => path.basename(file) === 'personal.md'), 'original memory persisted');
  const before = await requests();
  await openMenu(opened.sessionId);
  report.menu = await js(`document.querySelector('.ws-chat-menu:popover-open')?.innerText`);
  assert.ok(await js(`!!window.LocalChatFork`), 'local module loaded');
  assert.ok(await js(`!!soduWorkAPI.conversationSession.localFork`), 'main feature enabled in preload');
  assert.equal(await js(`document.querySelector('${trigger}').innerText.trim()`), '分叉');
  assert.equal(await js(`document.querySelector('${trigger}').hasAttribute('aria-haspopup')`), false);
  await shot('fork-menu');
  assert.equal(await js(`document.querySelectorAll('.ws-chat-menu:popover-open .ws-fork-trigger').length`), 1);
  assert.equal(await js(`!!document.querySelector('.ws-fork-options, .ws-fork-sub')`), false);
  key('Escape');
  await delay(200);
  assert.equal(await js(`document.querySelectorAll('.ws-chat-menu:popover-open').length`), 0);
  mark('a single fork action without a secondary menu dismisses with one Escape');
  const sessions = [opened.sessionId];
  const verifySettings = async label => {
    if (process.env.SODUWORK_FORK_READONLY !== '1') return;
    await wait("!!NativeChat.sessionInfo().ref && !!document.querySelector('#nchatAccessPop [aria-pressed=true]')",
      label + ' composer settings', 8000);
    const prefs = await js(`(async () => {
      const info = NativeChat.sessionInfo();
      const reply = await soduWorkAPI.conversationSession.snapshot(info.ref);
      const snap = reply.snapshot || reply;
      return { adapter: info.adapterId, name: snap.modelSelection?.name, provider: snap.modelSelection?.providerId,
        mode: snap.execution?.continuationAccess?.mode || snap.accessPolicy?.mode,
        selected: document.querySelector('#nchatAccessPop [aria-pressed="true"]')?.dataset.accessMode };
    })()`);
    report.settings ||= {};
    report.settings[label] = prefs;
    assert.equal(prefs.adapter, 'pi');
    assert.equal(prefs.name, label === 'fork-4' ? 'platform-other' : 'platform-model', label + JSON.stringify(prefs));
    assert.equal(prefs.provider, 'fixture-platform', label + JSON.stringify(prefs));
    assert.equal(prefs.mode, 'readonly', label + JSON.stringify(prefs));
    assert.equal(prefs.selected, 'readonly', label + JSON.stringify(prefs));
    mark(label + ' retains the selected model and read-only mode');
  };
  const row = id => '.ws-chat[data-chat-id="' + id + '"]';
  const archiveRoot = path.join(profile, 'pi-agent', 'sessions');
  const more = id => '.ws-chat-row:has(' + row(id) + ') .ws-chat-more:not([hidden])';
  const current = id => wait('NativeChat.sessionInfo().sessionId === ' + JSON.stringify(id), 'opened ' + id, 12000);
  const expectFork = async ordinal => {
    await wait("!!document.querySelector('.ws-fork-history .nmsg.ai .ntext')", 'inherited messages', 15000);
    await wait("document.getElementById('nchatTitle')?.textContent===" + JSON.stringify('B29 original conversation (' + ordinal + ')'), 'numbered title', 8000);
    const id = await js('NativeChat.sessionInfo().sessionId');
    assert.ok(id && !sessions.includes(id), 'fork needs a new native session before sending');
    sessions.push(id);
    await wait('!!document.querySelector(' + JSON.stringify(more(id)) + ')', 'normal chat actions', 7000);
    assert.equal(await js("!!document.querySelector('.ws-chat[data-fork-id], .ws-fork-preview, .ws-fork-drafts')"), false);
    assert.equal(await js("document.querySelectorAll('#nchatList .nmsg').length"), 0);
    assert.equal(await js("document.querySelector('#nchatInput').value"), '');
    assert.doesNotMatch(await js("document.querySelector('.ws-fork-history').innerText"), /暂时无法读取原会话的成果/);
    mark('normal numbered chat ' + ordinal + ' has its own ID, menu and no duplicate transcript');
    await verifySettings('fork-' + ordinal);
    return id;
  };
  await click(row(opened.sessionId));
  await current(opened.sessionId);
  await verifySettings('source');
  if (process.env.SODUWORK_FORK_FILES === '1') {
    await wait("!!document.querySelector('#nchatList [data-catt-message-image] img')?.naturalWidth", 'original thumbnail', 9000);
    await shot('source-materials');
  }
  await fill('#nchatInput', 'UNSENT_PARENT_ONLY');
  await openMenu(opened.sessionId);
  if (worktree) {
    key('Escape');
    await wait("!document.querySelector('.ws-chat-menu:popover-open')");
    const result = await js(`soduWorkAPI.conversationSession.localFork('create', {id:${JSON.stringify(opened.sessionId)},tree:true})`);
    assert.ok(result.ok, result.reason);
    await js(`void WorkspaceShell.upsertChat(${JSON.stringify(result.value)})`);
    await js(`void WorkspaceHost.open('create', {tab:'chat',chatId:${JSON.stringify(result.value.id)}})`);
  } else {
    await click(trigger, ['shift']);
  }
  const branchTitle = 'B29 original conversation (2)';
  report.child = await expectFork(2);
  await shot('fork-native');
  if (process.env.SODUWORK_FORK_RUNNER === '1') {
    const see = selector => wait('!!document.querySelector(' + JSON.stringify(selector) + ')', selector);
    await click('#nchatRuntime');
    const runtime = require('../../main/agent-runtime/runtime-catalog').runtime(runnerId);
    const perRequest = runtime.accessControl.approval === 'acp-request';
    const selector = '.nchat-runtime-pop [data-runtime="' + runtime.id + '"]';
    await see(selector);
    await click(selector);
    await wait('NativeChat.sessionInfo().adapterId === ' + JSON.stringify(runtime.id), 'selected Runner ' + runtime.id);
    await click('.nmodel-button');
    const model = '[data-model-name="platform-other"]';
    await see('[data-native-list], ' + model);
    if (await js("!!document.querySelector('[data-native-list]')")) await click('[data-native-list]');
    await see(model);
    await click(model);
    await wait("NativeChat.sessionInfo().model === 'platform-other'", 'selected model');
    if (await js("document.querySelector('.nmodel-button').getAttribute('aria-expanded') === 'true'")) key('Escape');
    await openMenu(report.child);
    await click(trigger);
    await wait("document.getElementById('nchatTitle')?.textContent === 'B29 original conversation (3)'", 'new chat');
    const selected = await js('NativeChat.sessionInfo()');
    assert.equal(selected.adapterId, runtime.id);
    assert.equal(selected.model, 'platform-other');
    assert.equal(report.dispatches.length, 0);
    mark('a pending runtime and model selection survives a fork before first send');
    await shot('fork-runtime');
    const recall = process.env.SODUWORK_FORK_RECALL === '1' && process.env.SODUWORK_FORK_MEMORY === '1';
    if (perRequest) assert.equal(await js("document.getElementById('nchatModeName').textContent"), '按次确认');
    await fill('#nchatInput', recall ? runnerRule : 'SYNTHETIC_RUNNER_FOLLOWUP');
    await click('#nchatSend');
    await wait("document.querySelector('#nchatList').innerText.includes('RUNNER_DONE')", 'Runner completed', 15000)
      .catch(async error => { throw Error(error.message + ' ' + await js("document.querySelector('#cpChat').innerText.slice(-350)")); });
    assert.deepEqual(report.dispatches, [{ id: runtime.id, model: 'platform-other', mode: perRequest ? undefined : 'readonly', previous: true }]);
    mark('Runner dispatch receives inherited context with the original access policy');
    if (recall) {
      await wait(`soduWorkAPI.conversationSession.localFork('summaries').then(r =>
        r.value?.rows.some(x => x.goal.includes('#1971') && x.result.includes('RUNNER_DONE')))`, 'Runner fork digest', 12000);
      await wait(`soduWorkAPI.conversationSession.localFork('catalog').then(r =>
        r.value?.rows.some(x => x.text.includes('#1971')))`, 'Runner input indexed', 12000);
      const query = '请核实 #1971 的交付日';
      await fill('#nchatInput', query);
      await click('#nchatSend');
      await wait("document.querySelector('#nchatList').innerText.includes('RUNNER_SECOND')", 'Runner second turn', 15000);
      assert.equal(report.comment?.text, query);
      assert.equal(report.comment?.references, 1);
      await wait(`soduWorkAPI.conversationSession.localFork('summaries').then(r =>
        r.value?.rows.length === 1 && r.value.rows[0].goal === '${query}' && r.value.rows[0].result.includes('RUNNER_SECOND'))`,
        'Runner updates its own digest', 12000);
      mark('Runner indexes new work, recalls the rule once and updates the fork digest without rewriting user text');
    }
    // Keep discovery pending on this reply fork until the permission label has been observed.
    let resume, started;
    const pending = new Promise(resolve => { resume = resolve; });
    const probing = new Promise(resolve => { started = resolve; });
    report.holdProbe = () => { started(); return pending; };
    try {
      win.webContents.send('agent-runtimes-changed');
      await Promise.race([probing, delay(5000).then(() => { throw Error('Runtime refresh did not start'); })]);
      await see('#nchatList [data-local-fork]');
      await js("document.querySelector('#nchatList [data-local-fork]').scrollIntoView({block:'center',behavior:'instant'})");
      await click('#nchatList [data-local-fork]');
      await see('.ws-chat-menu:popover-open [data-fork-reply]');
      await click('.ws-chat-menu:popover-open [data-fork-reply]');
      await wait("document.getElementById('nchatTitle')?.textContent === 'B29 original conversation (4)'", 'mixed history');
      await wait("document.querySelector('.ws-fork-history')?.innerText.includes('RUNNER_DONE')", 'Runner history');
      assert.equal(await js('NativeChat.sessionInfo().adapterId'), runtime.id);
      mark('reply fork after a Runner send preserves both native segments');
      if (!perRequest) {
        report.initialMode = await js("document.getElementById('nchatModeName').textContent");
        assert.equal(report.initialMode, '只读');
        await click('#nchatMode');
        assert.equal(await js("document.querySelector('#nchatAccessPop .nchat-access-options')?.hidden"), true);
        key('Escape');
        report.pendingMode = await js("document.getElementById('nchatModeName').textContent");
        assert.equal(report.pendingMode, '只读');
      }
    } finally { delete report.holdProbe; resume(); }
    if (perRequest) {
      await wait("document.getElementById('nchatModeName').textContent === '按次确认'", 'per-request approval');
      mark('reply fork keeps per-request approval without a stale unified policy');
    } else {
      await wait("document.querySelector('#nchatAccessPop .nchat-access-options')?.hidden === false", 'verified controls');
      mark('reply fork shows its own permission before discovery completes and keeps changes gated');
    }
    report.runtimeRemoved = true;
    await fill('#nchatInput', 'NO_FALLBACK');
    await click('#nchatSend');
    await wait("document.querySelector('#nchatSend') && document.querySelector('#nchatInput').value === 'NO_FALLBACK'",
      'preserve original input', 6000);
    await delay(1800);
    assert.ok(report.removalDetected);
    assert.equal(report.dispatches.length, 1);
    assert.equal(await js('NativeChat.sessionInfo().adapterId'), runtime.id);
    assert.ok(await js("document.querySelector('.ws-fork-history')?.innerText.includes('RUNNER_DONE')"));
    assert.equal((await requests()).length, before.length);
    mark('unavailable runtime leaves history readable and never dispatches a fallback');
    if (recall) {
      report.runtimeRemoved = false;
      win.webContents.send('agent-runtimes-changed');
      const mixed = await js('NativeChat.sessionInfo().sessionId');
      await click('#nchatRuntime');
      await click('.nchat-runtime-pop [data-runtime="pi"]');
      await wait("NativeChat.sessionInfo().adapterId === 'pi'", 'selected Pi');
      await openMenu(mixed);
      await click(trigger);
      await wait("document.getElementById('nchatTitle')?.textContent === 'B29 original conversation (5)'", 'back to Pi');
      assert.equal(await js('NativeChat.sessionInfo().adapterId'), 'pi');
      await fill('#nchatInput', 'PI_BACK #1971');
      await click('#nchatSend');
      await wait("!!document.querySelector('#nchatList [data-local-fork]')", 'Pi reply after Runner fork', 24000);
      const back = (await requests()).filter(row => JSON.stringify(row.messages).includes('PI_BACK'));
      assert.equal(back.length, 1);
      assert.equal(JSON.stringify(back[0].messages).split(runnerRule).length, 2);
      assert.doesNotMatch(JSON.stringify(back[0].messages), /RUNNER_SECOND|NO_FALLBACK/);
      mark('switching back to Pi includes the selected Runner rule once and excludes later turns');
      const ordinary = await js(`soduWorkAPI.conversationSession.open(${JSON.stringify({
        adapterId: runtime.id, modelName: 'platform-other', cwd: archiveCwd(opened.sessionId),
        mode: perRequest ? 'full' : 'readonly',
      })})`);
      assert.ok(ordinary.ok, ordinary.reason);
      for (const text of [ordinaryRule, '核实 #1988 的核对日']) {
        const sent = await js(`soduWorkAPI.conversationSession.send(${JSON.stringify(ordinary.ref)},${JSON.stringify(text)},[],{})`);
        assert.ok(sent.ok, sent.reason);
        const reply = text === ordinaryRule ? 'RUNNER_DONE' : 'RUNNER_SECOND';
        await wait(`soduWorkAPI.conversationSession.snapshot(${JSON.stringify(ordinary.ref)}).then(r => {
          const last = (r.snapshot || r).messages?.at(-1);
          return last?.done && JSON.stringify(last).includes('${reply}');
        })`, 'ordinary Runner completion ' + reply, 12000);
        if (text === ordinaryRule) await wait(`soduWorkAPI.conversationSession.localFork('catalog').then(r =>
          r.value?.rows.some(x => x.text.includes('#1988')))`, 'ordinary Runner input indexed', 12000);
      }
      assert.equal(report.comment.ordinaryReferences, 1);
      assert.equal(report.comment.references, 0);
      mark('ordinary Runner chat indexes and recalls its own rule independently');
    }
    return;
  }
  for (const ordinal of [3,4]) {
    await delay(800);
    if (ordinal === 4 && process.env.SODUWORK_FORK_READONLY === '1') {
      await click('.nmodel-button');
      await wait(`!!document.querySelector('[data-model-name="platform-other"]')`, 'other model');
      await click('[data-model-name="platform-other"]');
      await wait(`NativeChat.sessionInfo().model === 'platform-other'`, 'unsent picker change');
    }
    await openMenu(sessions.at(-1));
    await click(trigger);
    await expectFork(ordinal);
  }
  assert.equal((await requests()).length, before.length);
  await shot('fork-fourth');
  mark('three consecutive forks before any send make zero provider calls');
  await click(row(report.child));
  await current(report.child);
  await wait("!!document.querySelector('.ws-fork-history .nmsg.ai .ntext')", 'restore second chat');
  if (process.env.SODUWORK_FORK_FILES === '1') {
    report.materials = await js(`(() => {
      const root = document.querySelector('.ws-fork-page'), view = LocalChatFork.pageFor(root);
      return { links: [...root.querySelectorAll('[data-open-app]')].map(el=>el.innerText),
        text: root.innerText, files: view?.files.map(f=>[f.name,f.userMessageIndex,f.turnId]),
        replies: view?.snapshot.replyFiles.map(f=>f.relative), tools: view?.snapshot.tools.length };
    })()`);
    await wait(`!!document.querySelector('.ws-fork-page [data-catt-message-image] img')?.naturalWidth`, 'inherited thumbnail', 5000);
    await click('.ws-fork-page [data-catt-message-image]');
    await wait(`!!document.querySelector('.catt-preview-body img')?.naturalWidth`, 'full image preview');
    await shot('fork-image');
    await click('[data-catt-preview-close]');
    mark('original image can be opened inline from the fork');
    await click('.ws-fork-page [data-catt-message-file]');
    await delay(600);
    assert.equal(report.revealed, 'fixture.log');
    mark('original attachment reaches the isolated shell with its verified name');
    for (const name of ['middle.js', 'result.md']) assert.ok(report.materials.links.includes(name), name);
    const verifyFile = async (name, marker) => {
      const target = '.ws-fork-page .ntext [data-open-app]';
      const button = await js(`[...document.querySelectorAll('${target}')].find(el=>el.textContent===${JSON.stringify(name)})?.dataset.openApp`);
      assert.ok(button, name);
      await click(target + '[data-open-app="' + button + '"]');
      await wait(`document.body.innerText.includes(${JSON.stringify(marker)}) && ChatWorkbench.state().open`, 'open ' + name, 7000);
      await shot('fork-' + name);
      await click('[data-wb-close]');
      mark('verified original bytes via the workbench for ' + name);
    };
    await verifyFile('middle.js', 'INHERITED_INTERMEDIATE');
    await verifyFile('result.md', 'INHERITED_FINAL');
    await click('.ws-fork-page [data-turn-toggle]');
    await wait(`!!document.querySelector('.ws-fork-page [data-tool]')?.checkVisibility()`, 'show original steps', 4000);
    await click('.ws-fork-page [data-tool]');
    await wait(`ChatWorkbench.state().open && document.body.innerText.includes('INHERITED_INTERMEDIATE')`, 'historical tool opens its own content', 4000);
    await click('[data-wb-close]');
    await click('.ws-fork-page [data-turn-toggle]');
    mark('the original process toggle and intermediate write card remain usable');
  }
  assert.equal(await js(`document.getElementById('nchatInput').value`), '');
  function archiveCwd(id) {
    const file = fs.readdirSync(archiveRoot, { recursive: true }).find(item => item.endsWith('_' + id + '.jsonl'));
    return JSON.parse(fs.readFileSync(path.join(archiveRoot, file), 'utf8').split('\n')[0]).cwd;
  }
  assert.ok(fs.statSync(archiveCwd(report.child)).isDirectory());
  assert.equal(archiveCwd(report.child) === archiveCwd(opened.sessionId),
    !worktree && process.env.SODUWORK_FORK_SCRATCH !== '1');
  assert.equal((await requests()).length, before.length);
  await fill('#nchatInput', 'DRAFT_UNSENT');
  await delay(700);
  win.webContents.reload();
  const unsent = row(report.child);
  await wait('!!document.querySelector(' + JSON.stringify(unsent) + ')', 'reload history', 15000);
  await delay(500);
  await shot('recent-unsent');
  await click(unsent);
  await current(report.child);
  await wait(`document.getElementById('nchatInput')?.value==='DRAFT_UNSENT'`, 'restore typed draft');
  assert.equal((await requests()).length, before.length);
  await wait("document.getElementById('nchatTitle')?.textContent===" + JSON.stringify(branchTitle), 'restore numbered title');
  await wait("!!document.querySelector('.ws-fork-history .nmsg.ai .ntext')", 'restore native fork after reload');
  mark('draft and numbered title survive a renderer reload without starting execution');
  await click('.ws-chat[data-chat-id="' + opened.sessionId + '"]');
  await wait(`NativeChat.sessionInfo().sessionId === ` + JSON.stringify(opened.sessionId), 'return from unsent fork');
  await wait(`document.querySelector('#nchatList')?.innerText.includes('B29 sidebar menu verification')`, 'parent transcript');
  assert.equal(await js(`!!document.querySelector('#nchatScroll .ws-fork-history')`), false, 'stale fork history in parent');
  assert.equal(await js(`document.querySelector('#nchatInput').value`), 'UNSENT_PARENT_ONLY');
  await click(unsent);
  await wait(`document.getElementById('nchatTitle')?.textContent === ` + JSON.stringify(branchTitle), 'reselect unsent fork');
  await wait(`document.querySelectorAll('#nchatScroll .ws-fork-history').length === 1 &&
    document.getElementById('nchatInput').value === 'DRAFT_UNSENT'`, 'recover only the fork draft');
  assert.equal((await requests()).length, before.length);
  mark('the parent and unsent fork can be reopened independently without duplicate history or shared input');
  const scratch = process.env.SODUWORK_FORK_SCRATCH === '1';
  const first = '个人约定：FORK_FIRST #3432' + (scratch ? '。个人约定：茶具保存到三楼。' : '');
  for (const [turn, text] of [first, 'FORK_SECOND #3432'].entries()) {
    await fill('#nchatInput', text);
    key('Escape');
    await delay(250);
    await click('#nchatSend');
    await wait(`document.querySelectorAll('#nchatList .nmsg.ai [data-local-fork]').length >= ` + (turn + 1),
      'completed branch response ' + turn, 26000).catch(async error => {
        throw Error(error.message + ' ' + await js("document.querySelector('#cpChat').innerText.slice(-420)"));
      });
    const calls = (await requests()).filter(row => JSON.stringify(row.messages).includes(text));
    await verifySettings('sent-' + turn);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(calls[0].messages), /UNSENT_PARENT_ONLY/);
    assert.equal(JSON.stringify(calls[0].messages).split('B29 sidebar menu verification').length, 2);
    assert.doesNotMatch(JSON.stringify(calls[0].messages), /Quoted conversation/);
    if (worktree) {
      const branch = await js(`NativeChat.sessionInfo().cwd`);
      assert.equal(fs.readFileSync(path.join(branch, 'file.txt'), 'utf8'), 'first');
      assert.equal(fs.readFileSync(path.resolve(profile, '../workspace/qa-repo/file.txt'), 'utf8'), 'dirty');
    }
    const child = await js(`NativeChat.sessionInfo().sessionId`);
    assert.ok(child && child !== opened.sessionId);
    assert.ok(!report.child || child === report.child);
    report.child = child;
    assert.doesNotMatch(await js(`document.querySelector('#cpChat').innerText`), /分支草稿已变化/);
    if (process.env.SODUWORK_FORK_RECALL === '1') {
      if (!turn) {
        await wait(`soduWorkAPI.conversationSession.localFork('catalog').then(r =>
          r.value?.rows.some(x => x.text.includes('FORK_FIRST')))`, 'first rule is indexed', 10000);
      } else {
        const catalog = await js(`soduWorkAPI.conversationSession.localFork('catalog')`);
        const match = catalog.value.rows.find(x => x.text.includes('FORK_FIRST'));
        assert.equal(match?.usage?.state, 'present', JSON.stringify(match));
        assert.equal(match.usage.reason, 'identifier');
        assert.equal(JSON.stringify(calls[0].messages).split('FORK_FIRST').length, 2);
        mark('the second request finds the earlier rule without duplicating the existing statement');
      }
    }
    await shot('fork-reply-' + turn);
    mark('independent request respects the reviewed history and directory, turn ' + turn);
  }
  await delay(1200);
  assert.deepEqual(personal(), original);
  if (process.env.SODUWORK_FORK_MEMORY === '1') {
    const summaries = await js(`soduWorkAPI.conversationSession.localFork('summaries')`);
    assert.equal(summaries.value?.rows?.length, 1, JSON.stringify(summaries));
    assert.match(summaries.value.rows[0].goal, /FORK_SECOND/);
    assert.doesNotMatch(JSON.stringify(summaries), /B29 sidebar menu verification/);
    mark('personal documents byte identical and one branch-only summary updated');
    const evidence = await js(`soduWorkAPI.conversationSession.localFork('evidence',{query:'FORK_FIRST'})`);
    assert.ok(evidence.value.rows.some(item => item.sessionId === report.child && item.turn === 1), JSON.stringify(evidence));
    mark('earlier user evidence remains retrievable after summary changes');
    await js(`openSessionMemoryPanel()`);
    await wait("!!document.querySelector('.cmem-head-actions [data-import]')", 'normal memory actions');
    assert.doesNotMatch(await js("document.querySelector('.cmem-head-actions').innerText"), /分支|另存|原话|长期记忆/);
    await shot('fork-memory');
    await js('closeSessionMemoryPanel()');
  }
  await delay(350);
  await click('.ws-chat[data-chat-id="' + opened.sessionId + '"]');
  await wait(`NativeChat.sessionInfo().sessionId === ` + JSON.stringify(opened.sessionId), 'original chat active');
  await wait(`document.querySelector('#nchatList')?.innerText.includes('B29 sidebar menu verification')`, 'original archive');
  assert.doesNotMatch(await js(`document.querySelector('#cpChat').innerText`), /FORK_FIRST|FORK_SECOND/);
  assert.equal(await js(`!!document.querySelector('#nchatScroll .ws-fork-history')`), false);
  {
    await wait(`document.getElementById('nchatInput')?.value === 'UNSENT_PARENT_ONLY'`, 'restore parent draft', 5000);
    mark('original unsent text stays out of the fork and survives reload and return to the parent');
  }
  mark('switching to the parent clears the inherited banner and does not expose child replies');
  const append = process.env.SODUWORK_FORK_FILES === '1' && worktree;
  if (append) {
    await fill('#nchatInput', 'B29 later parent');
    await click('#nchatSend');
    await wait(`document.querySelector('#nchatList')?.innerText.includes('LATER_PARENT_ONLY')`, 'parent continues after the cut', 18000);
    const repo = path.resolve(profile, '../workspace/qa-repo');
    assert.match(fs.readFileSync(path.join(repo, 'middle.js'), 'utf8'), /LATER_PARENT_ONLY/);
    assert.match(fs.readFileSync(path.join(repo, 'later.md'), 'utf8'), /LATER_PARENT_ONLY/);
  }
  await click('.ws-chat[data-chat-id="' + report.child + '"]');
  await wait(`NativeChat.sessionInfo().sessionId === ` + JSON.stringify(report.child), 'reopened branch');
  await wait(`!!document.querySelector('#nchatScroll .ws-fork-history')`, 'restored prefix', 12000);
  await wait(`document.getElementById('nchatTitle')?.textContent===` + JSON.stringify(branchTitle), 'reopened fork title', 7000);
  await shot('fork-reopened');
  await verifySettings('reopened');
  if (append) {
    await wait(`!!document.querySelector('.ws-fork-page .ntext [data-open-app]')`, 'reopen previous version');
    assert.doesNotMatch(await js(`document.querySelector('.ws-fork-history').innerText`), /later\.md|LATER_PARENT_ONLY|B29 later parent/);
    await click('.ws-fork-page .ntext [data-open-app]');
    await wait(`ChatWorkbench.state().open && document.body.innerText.includes('INHERITED_INTERMEDIATE')`, 'read the earlier write after replacement', 5000);
    assert.doesNotMatch(await js(`document.body.innerText`), /LATER_PARENT_ONLY/);
    await shot('fork-after-parent-change');
    await click('[data-wb-close]');
    mark('a later parent turn, new file and same-name overwrite do not change the fork history');
  }
  mark('sent branch restores its private prefix and numbered title independently');
  const count = (await requests()).length;
  const action = '.ws-chat-menu:popover-open [data-fork-reply]';
  await click('#nchatList [data-local-fork]');
  await wait("document.querySelector('" + action + "')?.innerText.trim()==='分支到新聊天'", 'normal reply menu');
  await shot('reply-menu');
  key('Escape');
  await wait("!document.querySelector('" + action + "')", 'dismiss reply menu');
  await click('#nchatList [data-local-fork]');
  await click(action);
  await wait(`document.getElementById('nchatTitle')?.textContent==='B29 original conversation (5)'`, 'numbered descendant');
  await wait(`document.querySelector('.ws-fork-history')?.innerText.includes('FORK_FIRST')`, 'descendant has the selected reply');
  await wait(`document.querySelector('.ws-fork-page')?.innerText.includes('B29 sidebar menu verification')`, 'descendant can read the ancestor');
  assert.doesNotMatch(await js(`document.querySelector('.ws-fork-history').innerText`), /FORK_SECOND/);
  if (process.env.SODUWORK_FORK_FILES === '1') {
    await wait(`!!document.querySelector('.ws-fork-history [data-catt-message-image] img')?.naturalWidth`, 'ancestor thumbnail');
    await delay(650);
    const scroll = await js("(()=>{const r=document.querySelector('#nchatScroll').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()");
    const zoom = win.webContents.getZoomFactor();
    win.webContents.sendInputEvent({ type: 'mouseWheel', x: Math.round(scroll[0]*zoom), y: Math.round(scroll[1]*zoom),
      deltaX: 0, deltaY: 1200, canScroll: true });
    await delay(500);
    await click('.ws-fork-history [data-catt-message-image]');
    await wait(`!!document.querySelector('.catt-preview-body img')?.naturalWidth`, 'ancestor full image');
    await click('[data-catt-preview-close]');
  }
  mark('grandchild retains the ancestor and excludes the later reply');
  await verifySettings('reply-fork');
  await click('.ws-fork-page [data-local-fork]');
  await click(action);
  await expectFork(6);
  await wait("document.querySelector('.ws-fork-history')?.innerText.includes('B29 sidebar menu verification')", 'inherited cut');
  assert.doesNotMatch(await js("document.querySelector('.ws-fork-history').innerText"), /FORK_FIRST|FORK_SECOND/);
  assert.equal((await requests()).length, count);
  assert.equal(await js("soduWorkAPI.conversationSession.localFork('list').then(r=>r.value.length)"), 0);
  await shot('fork-sixth');
  mark('both normal and inherited reply menus cut at the selected answer without sending');
  if (worktree) return;
  const target = sessions.at(-1);
  const selector = row(target);
  const pin = '.ws-chat-row:has(' + selector + ') .ws-chat-pin';
  await delay(650);
  await click(pin);
  await wait('document.querySelector(' + JSON.stringify(pin) + ')?.getAttribute("aria-pressed")==="true"', 'pinned child');
  await click(pin);
  await openMenu(target);
  await click('.ws-chat-menu:popover-open .ws-chat-rename');
  await fill('.ws-chat-rename-input,.nchat-rename-input', 'Fork renamed');
  await click('.ws-chat-rename-form [type=submit],.nchat-rename-form [type=submit]');
  await wait("document.getElementById('nchatTitle').innerText==='Fork renamed'", 'custom title');
  mark('unsent fork can be pinned, unpinned and renamed');
  await click('#wsProjectAdd');
  await fill('#wsProjectName', 'Fork project');
  await click('.ws-project-save');
  await wait("!document.querySelector('.ws-project-dialog[open]')");
  await openMenu(target);
  await click('.ws-chat-menu:popover-open .ws-chat-move');
  await wait("!!document.querySelector('.ws-project-move-dialog[open]')");
  await js("void ([...document.querySelectorAll('.ws-move-option')].find(e=>e.textContent.includes('Fork project')).dataset.forkMove='1')");
  await click('[data-fork-move]');
  await wait('!!document.querySelector(' + JSON.stringify('#wsProjectsList ' + selector) + ')', 'moved unsent fork');
  const info = id => js('WorkspaceShell.projectForChat(' + JSON.stringify(id) + ')?.id');
  const project = await info(target);
  assert.ok(project);
  await openMenu(target);
  await click(trigger);
  await wait("document.getElementById('nchatTitle').textContent==='Fork renamed (2)'", 'restart numbering after rename');
  const descendant = await js('NativeChat.sessionInfo().sessionId');
  assert.ok(descendant && !sessions.includes(descendant));
  assert.equal(await info(descendant), project);
  await wait("!!document.querySelector('.ws-fork-history .nmsg.ai .ntext')");
  await shot('fork-project');
  mark('new chat follows the moved parent project and custom name');
  const reply = '.ws-fork-page [data-local-fork]';
  win.setSize(920, 660);
  await delay(800);
  for (const theme of ['steady', 'vivid', 'enlarged']) {
    await js('document.documentElement.dataset.theme=' + JSON.stringify(theme));
    await delay(250);
    for (const [button, item] of [[more(descendant), trigger], [reply, action]]) {
      await click(button);
      const visible = await js(`(()=>{const e=document.querySelector('${item}'),r=e.getBoundingClientRect();
        return r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
          e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
      assert.ok(visible, theme + item);
      if (item === action) await shot('reply-' + theme);
      key('Escape');
      await wait("!document.querySelector('.ws-chat-menu:popover-open')", 'dismiss menu');
    }
    mark(theme + ' narrow window keeps both menu targets visible');
  }
  const archive = async () => {
    await openMenu(descendant);
    await click('.ws-chat-menu:popover-open .ws-chat-archive');
    await wait('!document.querySelector(' + JSON.stringify(row(descendant)) + ')', 'archive hides only selected chat');
    await delay(700);
    await js("void WorkspaceHost.open('archive')");
    await wait("document.querySelector('.archive-history-item')?._archiveChatId===" + JSON.stringify(descendant), 'archived chat');
  };
  await archive();
  await click('.archive-history-restore');
  await js("void WorkspaceHost.open('create',{tab:'chat',newSession:true})");
  await wait('!!document.querySelector(' + JSON.stringify(row(descendant)) + ')', 'restored fork');
  await archive();
  await click('.archive-history-delete');
  await click('.archive-delete-cancel');
  await click('.archive-history-delete');
  report.recycleId = descendant;
  await click('.archive-delete-confirm');
  await wait("!document.querySelector('.archive-history-item')", 'independent deletion');
  await js("void WorkspaceHost.open('create',{tab:'chat',newSession:true})");
  assert.equal(report.recycled, descendant);
  await delay(450);
  await click(selector);
  await current(target);
  await wait("!!document.querySelector('.ws-fork-history .nmsg.ai .ntext')");
  assert.equal((await requests()).length, count);
  mark('archive, restore, cancel deletion and permanent deletion leave the parent usable');
};

module.exports.installRunner = report => {
  const catalog = require('../../main/agent-runtime/runtime-catalog');
  const runtime = require('../../main/runner-runtime');
  const runs = new Map();
  report.dispatches = [];
  runtime.rpc = async (op, input) => {
    if (op === 'runtime.models' && input.key === 'codex') return { ok: true, data: { ok: true,
      catalogAvailable: true, models: [{ id: 'platform-model' }, { id: 'platform-other' }] } };
    if (op === 'runtime.detect' && input.key === runnerId) await report.holdProbe?.();
    if (op === 'runtime.detect' && input.key === runnerId && report.runtimeRemoved) {
      report.removalDetected = true;
      return { ok: true, data: { installed: false, state: 'missing', reason: 'Fixture runtime removed' } };
    }
    if (op === 'runtime.detect') return { ok: true, data: { installed: true, state: 'ready',
      accessControl: catalog.runtime(input.key)?.accessControl } };
    if (op === 'runtime.sessions') return { ok: true, data: { runs: [...runs.values()] } };
    if (op === 'job.dispatch') {
      const ref = require('../../main/agent-runtime/runner-adapter').runnerRefForDispatch(input.dispatchId);
      report.dispatches.push({ id: input.cli, model: input.cfg.llm?.model || input.cfg.codex_model, mode: input.cfg.accessPolicy?.mode,
        previous: input.task.note.includes('B29 sidebar menu verification') });
      runs.set(ref, { ref, cli: input.cli, taskId: input.task.id, title: input.task.title,
        workDir: input.ctx.workDir, state: 'done', items: [{ seq: 1, kind: 'user', text: input.ctx.conversationUserText },
          { seq: 2, kind: 'say', text: 'RUNNER_DONE' }] });
      return { ok: true, data: { ref } };
    }
    if (op === 'job.comment' && runs.has(input.ref)) {
      report.comment = { text: input.text, references: input.promptText.split(runnerRule).length - 1,
        ordinaryReferences: input.promptText.split(ordinaryRule).length - 1 };
      runs.get(input.ref).items.push({ seq: 3, kind: 'user', text: input.text },
        { seq: 4, kind: 'say', text: 'RUNNER_SECOND' });
      return { ok: true, data: { ok: true, ref: input.ref } };
    }
    if (op === 'job.session' && runs.has(input.ref)) {
      const run = runs.get(input.ref);
      return { ok: true, data: { ref: input.ref, status: 'done', round: run.items.length / 2, seq: run.items.length,
        items: run.items.filter(item => item.seq > (input.since || 0)).slice(0, input.limit || 500) } };
    }
    return { ok: false, reason: 'Unavailable in isolated Runner fixture: ' + op };
  };
};
