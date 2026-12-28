'use strict';
// Isolate Electron presentation tests from real accounts, Hub, and models.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE']) delete env[key];
  const result = require('node:child_process').spawnSync(electron, [__filename, '--disable-gpu'], {
    env, windowsHide: true, stdio: 'inherit', timeout: 60000,
  });
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = electron;
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-plugin-window-'));
app.setPath('userData', root);
app.setPath('sessionData', path.join(root, 'session'));
app.disableHardwareAcceleration();
let win;
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const client = path.resolve(__dirname, '..');
  const desktop = fs.readFileSync(path.join(client, 'desk.html'), 'utf8');
  await win.webContents.insertCSS(fs.readFileSync(path.join(client, 'components/panels/panels-schedules.css'), 'utf8'));
  const scripts = [...desktop.matchAll(/<script src="(components\/panels\/chat-(?:dom-patch|decorate-carry|plugin-draft-placement|output-links)\.js)"><\/script>/g)];
  if (scripts.length !== 4) throw Error('Desktop plugin script set must be complete');
  for (const [, file] of scripts) {
    await win.webContents.executeJavaScript(fs.readFileSync(path.join(client, file), 'utf8'));
  }
  const cases = await win.webContents.executeJavaScript(`(async () => {
    const check = (value, message) => { if (!value) throw Error(message); };
    const cases = [];
    const html = '<div class="nmsg user" data-chat-node="message:0">用户一</div>' +
      '<div class="nmsg ai" data-chat-node="message:1" data-delivery-current="false" data-delivery-final="false">处理中</div>' +
      '<div class="nmsg ai" data-chat-node="message:2" data-delivery-current="false" data-delivery-final="true">生成完成</div>' +
      '<div class="nmsg user" data-chat-node="message:3">用户二</div>' +
      '<div class="nmsg ai" data-chat-node="message:4" data-delivery-current="false" data-delivery-final="true">后续回复</div>';
    const files = [{ artifactId: 'art_draft', name: 'soduwork-plugin-draft.json', pluginDraft: true,
      pluginName: '测试插件', pluginIdentity: 'name:test', at: 130 }];
    const snapshot = { messages: [{ role: 'user', sentAt: 100 }, { role: 'assistant', completedAt: 120 },
      { role: 'assistant', completedAt: 140 }, { role: 'user', sentAt: 200 }, { role: 'assistant', completedAt: 240 }],
      history: { messageIndices: [0, 1, 2, 3, 4] } };
    const create = () => { const root = document.createElement('div'); root.innerHTML = html; return root; };
    const original = create();
    ChatOutputLinks.pluginDrafts(original, files, 'session-a', snapshot);
    check(original.querySelector('.nplugin-draft').dataset.pluginDraftOwner === '2', 'absolute owner captured');
    const shifted = { messages: snapshot.messages.map(item => ({ role: item.role })),
      history: { messageIndices: [10, 11, 12, 13, 14] } };
    const settled = document.createElement('div');
    settled.innerHTML = ChatOutputLinks.decorate(html, files, 'session-a', shifted, original);
    check(settled.querySelectorAll('.nplugin-draft').length === 1, 'settled keeps one historical entry');
    check(!settled.querySelector('.nplugin-draft').closest('.nmsg'), 'settled never copies into a reused local reply');
    cases.push('settled window slide');

    const captured = ChatDecorateCarry.capture(original);
    const streaming = create();
    ChatDecorateCarry.reconcile(streaming, files, captured, shifted);
    check(streaming.querySelectorAll('.nplugin-draft').length === 0, 'streaming never reattaches to a reused local reply');
    ChatDecorateCarry.reconcile(streaming, files, captured, snapshot);
    check(streaming.querySelectorAll('.nplugin-draft').length === 1, 'same absolute owner is retained');
    ChatDecorateCarry.reconcile(streaming, files, new Map(), shifted);
    check(streaming.querySelectorAll('.nplugin-draft').length === 0, 'in-place preserved stale card is removed');
    cases.push('streaming clone and in-place carry');

    const legacy = create();
    ChatOutputLinks.pluginDrafts(legacy, files, 'session-a', { messages: snapshot.messages });
    const legacyCaptured = ChatDecorateCarry.capture(legacy), rebuilt = create();
    ChatDecorateCarry.reconcile(rebuilt, files, legacyCaptured, { messages: snapshot.messages });
    check(rebuilt.querySelectorAll('.nplugin-draft').length === 1, 'legacy snapshots retain stable local ownership');
    cases.push('legacy snapshots without history');

    const first = ChatOutputLinks.decorate(html, files, 'memo-case', snapshot);
    const moved = ChatOutputLinks.decorate(html, files, 'memo-case', { ...snapshot, history: shifted.history });
    check(first.includes('data-plugin-draft-owner="2"') && moved.includes('data-plugin-draft-owner="12"'), 'memo observes history index changes');
    cases.push('settled memo invalidation');

    const repair = create();
    ChatOutputLinks.pluginDrafts(repair, [{ ...files[0], pluginRevision: 'original', pluginRevisionAt: 130 }], 'repair', snapshot);
    const failed = repair.querySelector('.nplugin-draft');
    check(!failed.querySelector('[data-install-plugin-draft]'), 'an unchecked revision cannot be installed');
    failed.querySelector('.nplugin-draft-error').hidden = false;
    failed.querySelector('.nplugin-draft-error').textContent = 'Resource checksum mismatch';
    const repairedFiles = [{ ...files[0], pluginRevision: 'resource-repaired', pluginRevisionAt: 230,
      pluginValidation: { state: 'ready' } }];
    ChatOutputLinks.pluginDrafts(repair, repairedFiles, 'repair', snapshot);
    const renewed = repair.querySelector('.nplugin-draft');
    check(renewed !== failed && renewed.dataset.pluginDraftOwner === '4', 'resource-only repair renews the card in its own turn');
    check(renewed.querySelector('.nplugin-draft-error').hidden, 'the previous revision error is cleared');
    check(renewed.querySelector('button').dataset.installPluginDraft === 'art_draft', 'repair retains the validated artifact action');
    check(repair.querySelectorAll('.nplugin-draft').length === 1, 'repair never duplicates the install action');
    const rerendered = document.createElement('div');
    rerendered.innerHTML = ChatOutputLinks.decorate(html, repairedFiles, 'repair', snapshot, repair);
    check(rerendered.querySelector('.nplugin-draft').dataset.pluginDraftOwner === '4', 'subsequent rendering preserves the repaired turn');
    cases.push('resource-only repair, error reset and stable placement');

    const list = create();
    document.body.appendChild(list);
    list.style.cssText = '--bg-2:rgb(235,235,235);--ink-4:rgb(120,120,120);--accent:blue';
    const checkInstalled = () => {
      const card = list.querySelector('.nplugin-draft');
      check(list.querySelectorAll('.nplugin-draft').length === 1 && card.offsetHeight > 0, 'one visible install card');
      const button = card.querySelector('button');
      check(button.disabled && button.textContent === '已安装', 'installed label and native disabled state');
      check(!card.querySelector('[data-install-plugin-draft],[data-plugin-draft-ref]'), 'no delegated or auto-review action');
      const style = getComputedStyle(button);
      check(style.color === 'rgb(120, 120, 120)' && style.backgroundColor === 'rgb(235, 235, 235)', 'muted disabled theme');
    };
    const checksum = 'a'.repeat(64), installed = [{ checksum }];
    const draft = { ...files[0], pluginRevision: 'v1', pluginValidation: { state: 'ready', checksum } };
    const paint = async (ref, rows, items, snap) => {
      const state = await ChatPluginDraftPlacement.withInstallState(rows, { list: async () => ({ ok: true, items }) });
      ChatDomPatch.patchList(list, ChatOutputLinks.decorate(html, state, ref, snap, list.dataset.ref === ref ? list : null));
      list.dataset.ref = ref;
      return list.querySelectorAll('.nplugin-draft').length;
    };
    for (const snap of [snapshot, shifted]) {
      check(await paint('a', [draft], [], snap) === 1, 'new package offers review');
      check(list.querySelector('[data-install-plugin-draft]:enabled'), 'review enabled');
      list.querySelector('.nplugin-draft').style.display = 'none'; // Creation dialogue hides its source during review.
      const captured = ChatDecorateCarry.capture(list);
      await paint('a', [draft], installed, snap);
      checkInstalled();
      const current = await ChatPluginDraftPlacement.withInstallState([draft], { list: async () => ({ items: installed }) });
      ChatDecorateCarry.reconcile(list, current, captured, snap);
      checkInstalled();
      const retained = ChatDecorateCarry.capture(list);
      list.innerHTML = html;
      ChatDecorateCarry.reconcile(list, current, retained, snap);
      checkInstalled();
      check(await paint('b', [], [], snapshot) === 0, 'another chat has no package');
      await paint('a', [draft], installed, snap);
      checkInstalled();
      await paint('a', [draft], [], snap);
      check(list.querySelector('[data-install-plugin-draft]:enabled'), 'uninstalled package can be installed again');
      await paint('a', [{ ...draft, pluginRevision: 'v2', pluginValidation: { state: 'ready', checksum: 'b'.repeat(64) } }], installed, snap);
      check(list.querySelector('[data-install-plugin-draft]:enabled'), 'new version can be reviewed');
    }
    cases.push('installed reply and historical cards across chat switches, streaming and uninstall');
    return cases;
  })()`);
  console.log(JSON.stringify({ ok: true, electron: process.versions.electron, cases }));
  app.exit(0);
}).catch(error => { console.error(error.stack || error); app.exit(1); });
