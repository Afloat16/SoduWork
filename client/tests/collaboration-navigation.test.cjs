const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('collaboration entries are ordered, unique and use the same page and window names', () => {
  const shell = read('components/workspace/workspace-shell.js');
  const home = vm.runInNewContext(shell.match(/const HOME_GROUPS = (\[[\s\S]*?\n  \]);/)[1]);
  const settings = vm.runInNewContext(shell.match(/const SETTINGS_GROUPS = (\[[\s\S]*?\n  \]);/)[1]);
  assert.equal(JSON.stringify(home.find(group => group[0] === '协作')[1]),
    JSON.stringify(['history']));
  assert.equal(home.flatMap(group => group[1]).includes('aidesk'), false);
  assert.equal(home.flatMap(group => group[1]).filter(key => key === 'briefs').length, 0);
  for (const key of ['aidesk', 'briefs', 'team']) {
    assert.equal(settings.flatMap(group => group[1]).filter(item => item === key).length, 0);
  }
  assert.equal(JSON.stringify(settings.map(([label, items]) => [label, items])), JSON.stringify([
    ['个人账户', ['account', 'usage']],
    ['AI 与执行', ['models', 'agents', 'cloud', 'codeacct']],
    ['记忆与数据', ['memory', 'archive']],
    ['偏好设置', ['settings', 'skin', 'companions', 'shortcuts']],
  ]));
  const titles = { history: '需求池' };
  const specs = require('../main/window-specs.js');
  const html = read('desk.html');
  for (const [key, title] of Object.entries(titles)) {
    assert.match(shell, new RegExp(key + ": \\['" + title + "'"));
    assert.match(html, new RegExp(key + ":'" + title + "'"));
    assert.equal(specs[key].title, title);
  }
});

test('one requirement board retains Task statuses and exposes no second pool entry', () => {
  const board = read('components/requirements/requirements-board.js');
  assert.match(board, /id="hbTitleText">需求池<\/span>/);
  assert.match(board, /global\.openHistoryBoard = open; global\.openTaskCenter = open/);
  assert.doesNotMatch(read('components/workspace/workspace-shell.js'), /workitems:/);
  assert.match(read('core/store.js'), /todo:'待办'/);
  assert.doesNotMatch(read('components/workspace/workspace-shell.js'), /请从待办重试/);
});

test('retired collaboration views have no window, restore target, or renderer route', () => {
  const specs = require('../main/window-specs.js');
  const { WORKSPACE_VIEWS } = require('../main/workspace-state.cjs');
  const boot = read('desk-boot.js');
  for (const name of ['aidesk', 'team', 'briefs', 'daily']) {
    assert.equal(specs[name], undefined);
    assert.equal(WORKSPACE_VIEWS.has(name), false);
    assert.doesNotMatch(boot, new RegExp('\\b' + name + '\\s*:|OPENERS\\.' + name + '\\b'));
  }
  assert.ok(WORKSPACE_VIEWS.has('inbox'));
  assert.equal(specs.inbox.title, '收件箱');
  assert.match(boot, /openInboxPanel\(\)/);
  for (const file of ['desk.html', 'index.html']) {
    assert.doesNotMatch(read(file), /panels-aidesk|team-overview|work-briefs|panels-compose-voice/);
  }
});

function inboxFixture(getTeamInbox, writes = {}) {
  const events = new Map(), classes = new Set();
  const element = () => ({
    classList: {
      add: key => classes.add(key), remove: key => classes.delete(key),
      contains: key => classes.has(key), toggle: (key, on) => on ? classes.add(key) : classes.delete(key),
    },
    setAttribute(key, value) { this[key] = value; },
    appendChild(child) { this.child = child; (this.children ||= []).push(child); },
    replaceChildren(child) { this.innerHTML = ''; this.child = child; },
    addEventListener(type, listener) { this[type] = listener; },
  });
  const elements = { inboxPanel: element(), inboxBody: element(), ibErr: element() };
  const controls = new Map();
  const document = {
    body: element(), createElement: element, getElementById: id => elements[id],
    querySelectorAll(selector) {
      if (!selector.includes('[data-claim]')) return [];
      controls.clear();
      elements.ibErr.textContent = '';
      for (const [, kind, id] of elements.inboxBody.innerHTML.matchAll(/data-(claim|assign)="([^"]+)"/g)) {
        controls.set(kind + id, {
          ...element(), hasAttribute: name => name === 'data-' + kind, getAttribute: () => id,
          closest: () => ({ querySelectorAll: () => [controls.get('claim' + id), controls.get('assign' + id)].filter(Boolean) }),
          value: 'u', selectedOptions: [{textContent: 'User'}],
        });
      }
      return [...controls.values()];
    }, addEventListener() {},
  };
  const window = { SoduWorkAPI: { getTeamInbox, ...writes }, addEventListener: (type, fn) => events.set(type, fn) };
  vm.runInNewContext(read('components/team/inbox.js'), { window, document, SoduWorkAPI: window.SoduWorkAPI });
  window.openInboxPanel();
  return {
    body: elements.inboxBody, banner: elements.ibErr, controls,
    claim: id => controls.get('claim' + id).click({ stopPropagation() {} }),
    assign: id => controls.get('assign' + id).change({ stopPropagation() {} }),
    switchAccount: () => events.get('soduwork-data-scope-changed')(),
    close: window.closeInboxPanel, open: window.openInboxPanel,
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const inboxRows = (...ids) => ({
  items: ids.map(id => ({id, title: 'Task ' + id})),
  members: [{userId: 'u', name: 'User', hasBox: true}],
});

for (const failureFirst of [true, false]) {
  test('overlapping inbox assignment and claim reconcile once, ' + (failureFirst ? 'failure first' : 'success first'), async () => {
    let reads = 0, committed = false;
    const claim = Promise.withResolvers(), assign = Promise.withResolvers();
    const panel = inboxFixture(() => { reads++; return committed ? inboxRows('a') : inboxRows('a', 'b'); }, {
      claimInboxTask: () => claim.promise, assignInboxTask: () => assign.promise,
    });
    await flush();
    const first = panel.assign('a'), second = panel.claim('b');
    const fail = async () => { assign.reject(Error('Assignment rejected')); await first; };
    const succeed = async () => { committed = true; claim.resolve({ok: true}); await second; };
    if (failureFirst) await fail(); else await succeed();
    assert.equal(reads, 1);
    const pending = failureFirst ? 'b' : 'a';
    assert.equal(panel.controls.get('claim' + pending).disabled, true);
    assert.equal(panel.controls.get('assign' + pending).disabled, true);
    if (failureFirst) await succeed(); else await fail();
    assert.equal(reads, 2);
    assert.match(panel.body.innerHTML, /data-claim="a"/);
    assert.doesNotMatch(panel.body.innerHTML, /data-claim="b"/);
    assert.equal(panel.banner.textContent, 'Assignment rejected');
  });
}

test('inbox blocks competing clicks on one card while other cards remain actionable', async () => {
  const calls = [], request = Promise.withResolvers();
  const panel = inboxFixture(() => inboxRows('a', 'b'), {
    claimInboxTask: id => { calls.push([id]); return {ok: true}; },
    assignInboxTask: (id, uid) => { calls.push([id, uid]); return request.promise; },
  });
  await flush();
  const first = panel.assign('a');
  assert.equal(panel.controls.get('claima').disabled, true);
  panel.claim('a'); panel.assign('a');
  await panel.claim('b');
  panel.open();
  panel.claim('a'); panel.assign('a');
  request.resolve({ok: true}); await first;
  assert.deepEqual(calls, [['a', 'u'], ['b']]);
  assert.match(panel.body.innerHTML, /ib-empty/);
});

test('all inbox write errors survive a failed reload and retry', async () => {
  const responses = [inboxRows('a', 'b'), null, inboxRows('a')];
  const panel = inboxFixture(() => responses.shift(), {
    claimInboxTask: async () => { throw Error('Already claimed'); },
    assignInboxTask: async () => ({ ok: false, message: 'No device' }),
  });
  await flush();
  await Promise.all([panel.claim('a'), panel.assign('b')]);
  const alert = panel.body.child;
  assert.equal(alert.role, 'alert');
  assert.match(alert.children[0].textContent, /Already claimed.*No device/);
  await alert.child.click();
  assert.match(panel.banner.textContent, /Already claimed.*No device/);
});

for (const change of ['switch account', 'close and reopen']) {
  test('old inbox successes and failures cannot change a fresh panel after ' + change, async () => {
    let reads = 0;
    const claim = Promise.withResolvers(), assign = Promise.withResolvers();
    const panel = inboxFixture(() => { reads++; return inboxRows('a', 'b'); }, {
      claimInboxTask: () => claim.promise, assignInboxTask: () => assign.promise,
    });
    await flush();
    const first = panel.assign('a'), second = panel.claim('b');
    if (change === 'switch account') panel.switchAccount();
    else { panel.close(); panel.open(); }
    await flush();
    const fresh = panel.body.innerHTML;
    assign.resolve({ok: true}); claim.reject(Error('Previous account'));
    await Promise.all([first, second]);
    assert.equal(reads, 2);
    assert.equal(panel.body.innerHTML, fresh);
    assert.equal(panel.banner.textContent, '');
    assert.equal(panel.controls.get('claima').disabled, false);
  });
}

test('inbox discards a late response after an account switch and only offers eligible assignees', async () => {
  let release;
  const old = new Promise(resolve => { release = resolve; });
  const fresh = {
    items: [{ id: 'new', title: '<New>', priority: 'high' },
      { id: 'repo', title: 'Issue', repositoryIssue: true, priority: 'unsupported' }],
    members: [{ userId: 'active', name: 'A & B', hasBox: true },
      { userId: 'unavailable', name: 'No device', hasBox: false }],
  };
  const replies = [old, fresh];
  const { body, switchAccount } = inboxFixture(() => replies.shift());
  switchAccount();
  await flush();
  assert.match(body.innerHTML, /&lt;New&gt;/);
  assert.match(body.innerHTML, /tt-prio-high/);
  assert.match(body.innerHTML, /value="active">A &amp; B/);
  assert.doesNotMatch(body.innerHTML, /No device|data-assign="repo"|tt-prio-unsupported/);
  const current = body.innerHTML;
  release({ items: [{ id: 'old', title: 'Previous account' }] });
  await flush();
  assert.equal(body.innerHTML, current);
});

test('a failed inbox read offers retry and only a successful empty response shows the empty state', async () => {
  const responses = [null, { items: [] }];
  const { body } = inboxFixture(() => responses.shift());
  await flush();
  assert.equal(body.child.role, 'alert');
  assert.doesNotMatch(body.innerHTML, /ib-empty/);
  await body.child.child.click();
  assert.match(body.innerHTML, /ib-empty/);
});

test('current Agent management can still rename the exact machine and clear its alias', async () => {
  const calls = [];
  const context = { window: {}, SoduWorkAPI: { setExecutionName: async (...args) => calls.push(args) } };
  vm.createContext(context);
  vm.runInContext(read('components/panels/panels-runners.js'), context);
  vm.runInContext("_rnNaming['runner-1'] = '  开发机  '", context);
  await context._rnSaveName('runner-1', [{ runnerId: 'runner-1', machineKey: 'machine-stable' }]);
  vm.runInContext("_rnNaming['runner-1'] = ''", context);
  await context._rnSaveName('runner-1', [{ runnerId: 'runner-1', machineKey: 'machine-stable' }]);
  assert.deepEqual(calls, [['machine', 'machine-stable', '开发机'], ['machine', 'machine-stable', '']]);
  assert.equal(vm.runInContext("_rnNaming['runner-1']", context), undefined);
});
