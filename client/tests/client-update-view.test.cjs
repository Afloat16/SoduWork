'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const window = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../components/settings/client-update-view.js'), 'utf8'), { window });
const describe = window.ClientUpdateView.describe;
test('release notes are plain text, preserve expansion across progress and clear stale versions', () => {
  const summary = {}, body = { textContent: '' };
  const host = { dataset: {}, open: true, querySelector: selector => selector === 'summary' ? summary : body };
  const render = window.ClientUpdateView.renderReleaseNotes;
  const status = { targetVersion: '2.0.0', releaseNotes: '<img src=x onerror=alert(1)>\n修复问题' };
  render(host, status); assert.equal(host.hidden, false); assert.equal(host.open, false);
  assert.equal(body.textContent, status.releaseNotes); assert.match(summary.textContent, /2.0.0/);
  host.open = true; render(host, { ...status, progress: 50 }); assert.equal(host.open, true);
  render(host, { targetVersion: '2.0.1' }); assert.equal(host.hidden, true); assert.equal(host.open, false);
  assert.equal(body.textContent, ''); render(null, status);
});
test('update view uses real transfer bytes and phase progress, never download 100% for installation', () => {
  const downloading = describe({ state: 'downloading', phase: 'downloading', phaseProgress: 42, receivedBytes: 42 * 1024 ** 2, totalBytes: 100 * 1024 ** 2 });
  assert.equal(downloading.percent, 42); assert.equal(downloading.amount, '42 MB / 100 MB');
  for (const phase of ['preparing', 'installing', 'restarting', 'waiting']) {
    const row = describe({ state: phase === 'waiting' ? 'waiting' : 'installing', phase, progress: 100, phaseProgress: null });
    assert.equal(row.percent, null, phase); assert.equal(row.metrics, '');
  }
  assert.equal(describe({ state: 'downloading', phase: 'verifying', phaseProgress: 17, progress: 99 }).percent, 17);
});
test('old updater payloads stay compatible and failed/current states override stale phase', () => {
  assert.equal(describe({ state: 'downloading', progress: 37 }).percent, 37);
  assert.equal(describe({ state: 'downloaded', targetVersion: '1.2.3' }).installable, true);
  assert.equal(describe({ state: 'failed', phase: 'downloading', progress: 98 }).phase, 'failed');
  assert.equal(describe({ state: 'current', phase: 'restarting' }).visible, false);
  assert.equal(describe({ state: 'downloading', phaseProgress: null }).percent, null);
  assert.equal(describe({ state: 'downloading', progress: Infinity }).percent, null);
});
test('waiting does not invent blocked work or report success, quiet checks stay unobtrusive', () => {
  assert.match(describe({ state: 'waiting', blockers: [] }).detail, /正在确认/);
  assert.match(describe({ state: 'waiting', blockers: [{}, {}] }).detail, /2 项/);
  assert.match(describe({ state: 'waiting', blockers: [{ kind: 'drain-barrier' }] }).detail, /正在确认/);
  assert.match(describe({ state: 'waiting', blockers: [{ kind: 'drain-barrier' }, { kind: 'runtime-cleanup' }] }).detail, /1 项/);
  assert.equal(describe({ state: 'checking' }).visible, false);
  assert.equal(describe({ state: 'checking', interactive: true }).visible, true);
  assert.equal(describe({ state: 'installed' }).stage, 3);
  assert.equal(describe({ state: 'downloaded' }).stage, 2);
});

test('failed automatic checks stay quiet until a real update is known, with errors still available in settings', () => {
  const background = describe({ state: 'failed', interactive: false, error: 'HTTP 503' });
  assert.equal(background.visible, false);
  assert.equal(background.detail, 'HTTP 503');
  assert.equal(describe({ state: 'failed', interactive: true, error: 'HTTP 503' }).visible, true);
  assert.equal(describe({ state: 'failed', interactive: false, targetVersion: '1.12.97', error: 'HTTP 503' }).visible, true);
});
test('ready and waiting remain pending, only an active install highlights the installation step', () => {
  const ready = describe({ state: 'downloaded', targetVersion: '1.2.3', progress: 100 });
  assert.deepEqual(Array.from(ready.steps), ['下载完成', '校验通过', '待重启']);
  assert.equal(ready.currentStage, -1);
  assert.equal(ready.percent, null);
  const waiting = describe({ state: 'waiting', blockers: [{}] });
  assert.equal(waiting.steps[2], '安装前等待');
  assert.equal(waiting.currentStage, -1);
  assert.equal(describe({ state: 'installing', phase: 'installing' }).currentStage, 2);
  assert.equal(describe({ state: 'downloading', phase: 'verifying' }).currentStage, 1);
  const installed = describe({ state: 'installed' });
  assert.equal(installed.steps[2], '安装完成');
  assert.equal(installed.currentStage, -1);
});

test('macOS DMG updates guide the user through quitting and replacing the app in Finder', () => {
  const offer = { macDmg: true, targetVersion: '1.2.3' };
  const ready = describe({ ...offer, state: 'downloaded' });
  assert.equal(ready.installable, true);
  assert.equal(ready.installAction, '退出并打开安装包');
  assert.equal(ready.steps[2], '待打开安装包');
  assert.match(ready.detail, /Finder.*拖到“应用程序”.*“替换”/);

  const handoff = describe({ ...offer, state: 'installing', phase: 'restarting' });
  assert.equal(handoff.active, true);
  assert.equal(handoff.installable, false);
  assert.equal(handoff.title, '正在退出 SoduWork');
  assert.equal(handoff.detail, ready.detail);

  const retry = describe({ ...offer, state: 'deferred', error: '安装尚未完成。' });
  assert.equal(retry.installable, true);
  assert.equal(retry.installAction, ready.installAction);
  assert.equal(retry.detail, '安装尚未完成。');
  assert.equal(describe({ ...offer, state: 'failed' }).installable, false);
});

test('only eligible macOS DMGs offer automatic installation and a restart', () => {
  const offer = { macDmg: true, macAutoInstall: true, targetVersion: '1.2.3' };
  const ready = describe({ ...offer, state: 'downloaded' });
  assert.equal(ready.installable, true);
  assert.equal(ready.installAction, '重启并安装');
  assert.equal(ready.steps[2], '待重启');
  assert.equal(ready.detail, '选择「重启并安装」后，SoduWork 会自动更新并重新打开。');
  for (const phase of ['installing', 'restarting']) {
    const handoff = describe({ ...offer, state: 'installing', phase });
    assert.equal(handoff.active, true);
    assert.equal(handoff.installable, false);
    assert.equal(handoff.detail, 'SoduWork 将退出并自动更新，完成后重新打开。');
    assert.doesNotMatch(handoff.title, /退出/);
  }
  const deferred = { ...offer, state: 'deferred', phase: 'restarting' };
  assert.equal(describe(deferred).detail, '继续当前工作，方便时再安装。');
  assert.equal(describe(deferred).installAction, ready.installAction);
  const error = '自动更新失败，已恢复旧版本。请重新检查更新。';
  assert.equal(describe({ ...deferred, error }).detail, error);
  assert.equal(describe({ ...deferred, macAutoInstall: false }).installAction, '退出并打开安装包');
  assert.equal(describe({ ...deferred, macDmg: false }).installAction, '');
});

test('a newly deferred macOS update error reopens a dismissed notice once', () => {
  const close = { addEventListener(type, fn) { this[type] = fn; } };
  const detail = {}, action = { addEventListener() {} };
  const notice = {
    dataset: {}, isConnected: true, setAttribute() {}, addEventListener() {},
    querySelector(selector) {
      if (selector === '[data-update-close]') return close;
      if (selector === '[data-update-detail]') return detail;
      if (selector === '[data-update-action]') return action;
      if (selector === '[data-update-progress]' || selector === '[data-update-notes]') return null;
      return { addEventListener() {} };
    },
  };
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../components/settings/client-update-view.js'), 'utf8'), {
    window: sandbox, document: { createElement: () => notice, body: { appendChild() {} } },
  });
  const { present } = sandbox.ClientUpdateView;
  const offer = { macDmg: true, macAutoInstall: true, targetVersion: '1.2.3', state: 'deferred' };
  present(offer);
  assert.equal(action.textContent, '重启并安装');
  close.click();
  present(offer);
  assert.equal(notice.hidden, true);
  const fallback = { ...offer, macAutoInstall: false, error: '无法自动更新，请从安装包手动替换“应用程序”中的 SoduWork。' };
  present(fallback);
  assert.equal(notice.hidden, false);
  assert.equal(detail.textContent, fallback.error);
  assert.equal(action.textContent, '退出并打开安装包');
  close.click();
  present(fallback);
  assert.equal(notice.hidden, true);
});

function detailsFixture(useEntry) {
  const frames = [], events = [], panel = { scrollTop: 900 };
  const openSettings = () => {
    events.push('settings');
    panel.scrollTop = 0;
    frames.push(() => { panel.scrollTop = 0; });
  };
  const sandbox = {
    openSettings,
    requestAnimationFrame: callback => frames.push(callback),
  };
  if (useEntry) sandbox.openSettingsEntry = () => { events.push('navigation'); openSettings(); };
  const card = { scrollIntoView: () => { panel.scrollTop = 900; events.push('reveal'); } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../components/settings/client-update-view.js'), 'utf8'), {
    window: sandbox,
    document: { getElementById: id => id === 'clientUpdateBadge' ? { closest: () => card }
      : id === 'clientUpdateAction' ? { focus: options => events.push(['focus', options.preventScroll]) } : null },
  });
  sandbox.ClientUpdateView.showDetails();
  while (frames.length) frames.shift()();
  return { events, panel };
}

test('details navigate through the settings entry and reveal the update card after its scroll reset', () => {
  const { events, panel } = detailsFixture(true);
  assert.deepEqual(events, ['navigation', 'settings', 'reveal', ['focus', true]]);
  assert.equal(panel.scrollTop, 900);
});

test('details remain available in standalone settings without the window routing bridge', () => {
  const { events, panel } = detailsFixture(false);
  assert.deepEqual(events, ['settings', 'reveal', ['focus', true]]);
  assert.equal(panel.scrollTop, 900);
});
