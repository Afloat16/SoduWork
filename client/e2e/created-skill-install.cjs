'use strict';
// Exercise generated skill delivery through the production install dialog,
// account-scoped local store, an independent Hub and both runtime resource preparation paths.
const electron = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const fixture = require('./fixtures/created-skill-history.cjs');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
    'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-skill-e2e-')));
  function run(args, timeout) {
    const result = require('node:child_process').spawnSync(electron, args, { env, windowsHide: true, stdio: 'inherit', timeout });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }
  try {
    const seeded = run([require.resolve('./fixtures/created-skill-history.cjs'), root], 60000);
    process.exitCode = seeded || run([__filename, process.argv[2] || '', root], 180000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
  const { app, BrowserWindow, ipcMain } = electron;
  const net = require('node:net');
  const { spawn, execFileSync } = require('node:child_process');
  const assert = require('node:assert/strict'), { pathToFileURL } = require('node:url');
  const client = path.resolve(__dirname, '..'), repo = path.dirname(client);
  const root = process.argv[3] || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-skill-e2e-')));
  const out = path.resolve(process.argv[2] || path.join(repo, 'outputs/created-skill-install'));
  const { name, skillChat, otherChat } = fixture;
  const source = path.join(root, name);
  let references = fixture.references;
  const report = { ok: false, cases: [], errors: [] };
  fs.mkdirSync(out, { recursive: true });
  app.setPath('userData', path.join(root, 'profile')); app.disableHardwareAcceleration();
  let win, backend, identity, base, worker, history, current;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const js = code => win.webContents.executeJavaScript(code, true);
  async function until(check, label, timeout = 30000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await check()) return; } catch {} await pause(40); }
    throw Error('Timed out: ' + label);
  }
  async function request(route, account = identity) {
    const response = await fetch(base + '/api/v1' + route, {
      headers: { Authorization: 'Device ' + account.session } });
    assert.equal(response.ok, true, 'Fixture request failed: ' + route);
    return response.json();
  }
  async function mutations() {
    const response = await fetch(base + '/fixture/mutations');
    assert.equal(response.ok, true);
    return response.json();
  }
  async function expectInstallAction(label, disabled) {
    await until(() => js(`(() => {
      const layer = document.getElementById('capModalLayer'), button = document.getElementById('capImportDo');
      return layer && !layer.hidden && button?.textContent === ${JSON.stringify(label)} && button.disabled === ${disabled};
    })()`), 'installation action: ' + label);
  }
  async function click(selector) {
    let point;
    await until(async () => {
      point = await js(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)});
        if (!node || node.disabled) return null;
        node.scrollIntoView({ block: 'center' });
        const bounds = node.getBoundingClientRect();
        const x = Math.round(bounds.x + bounds.width / 2), y = Math.round(bounds.y + bounds.height / 2);
        if (!node.contains(document.elementFromPoint(x, y))) return null;
        return { x, y };
      })()`);
      return point;
    }, 'clickable control ' + selector, 5000);
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
  app.whenReady().then(async () => {
    const python = process.env.SODUWORK_TEST_PYTHON;
    if (!python) throw Error('Set SODUWORK_TEST_PYTHON to an interpreter with backend test dependencies');
    if (!process.argv[3]) await fixture.seed(app, root);
    const cwd = path.join(root, 'workspaces', skillChat);
    const relative = JSON.parse(fs.readFileSync(path.join(root, 'package-location.json'), 'utf8'));
    const packagePath = path.join(cwd, relative);
    const originalBytes = fs.readFileSync(packagePath);
    const handle = { ref: 'live-created-skill', cwd, sessionId: skillChat, inFlight: () => false,
      outputSnapshot: () => require('../main/pi-session/outputs').scan(cwd, 0, 1) };
    assert.match(packagePath, /\.skill$/);
    const artifact = require('../main/conversation/artifact-runtime').snapshot(handle).items.find(item => item.path === packagePath);
    assert.equal(artifact.pluginDraft, true, 'The generated skill must expose a conversation install action');
    assert.equal(artifact.skillPackage, true, 'The indexed artifact must retain its skill type');
    history = fixture.historyFor(app, root);
    const registry = { get: ref => current?.ref === ref ? current : undefined, list: () => [] };
    require('../main/pi-session/artifact-ipc').install({ app, ipcMain, BrowserWindow, session: registry, workDir: () => root });
    require('../main/pi-session/plugin-draft').installIpc(ipcMain, registry, app);
    async function activate(id) {
      if (current?.historyPreview) await current.close();
      current = id === handle.ref ? handle : await history.open(id, { historyPreview: true, allowContinuation: true });
      assert.ok(current);
      const snapshot = current.historyPreview ? current.uiSnapshot() : {};
      if (current.historyPreview) assert.equal(snapshot.messages.length, 2);
      return js(`showDelivery(${JSON.stringify(current.ref)}, ${JSON.stringify(snapshot)})`);
    }
    const listener = net.createServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
    base = 'http://127.0.0.1:' + port;
    backend = spawn(python, ['-u', path.join(__dirname, 'fixtures/created_skill_hub.py'), String(port), root], {
      cwd: path.join(repo, 'hub-backend'), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1' } });
    backend.stderr.on('data', bytes => { report.errors.push(String(bytes).slice(0, 500)); });
    await until(async () => (await fetch(base + '/healthz')).ok, 'isolated backend');
    const tokens = await (await fetch(base + '/fixture/auth')).json();
    identity = { hub: base, clientId: 'device-alice', session: tokens.alice };
    const localActions = [];
    const observedIpc = { handle(channel, handler) {
      ipcMain.handle(channel, (event, action, ...args) => {
        localActions.push(action);
        return handler(event, action, ...args);
      });
    } };
    require('../main/personal-skill-ipc.cjs').install({ app, ipcMain: observedIpc, identityOf: () => identity,
      trusted: event => event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame });
    require('../main/pi-session/environment-ipc').install({ app, ipcMain, session: {}, identityOf: async () => identity,
      capabilityGrantsOf: () => [], _skillDirs: () => [], workDir: () => root, _saveConf() {}, _conf: () => ({}) });
    ipcMain.handle('created-skill-auth', () => ({ ok: true, stored: true, clientId: identity.clientId,
      session: identity.session, user: { id: 'alice' }, expiresIn: 1800 }));
    ipcMain.handle('created-skill-send', async (_event, turn) => {
      const skillTurn = require('../main/pi-session/skill-turn');
      const resolveSkills = skillTurn.resolver({ app, identity, identityOf: async () => identity, skillDirs: () => [] });
      const prepared = await skillTurn.prepare({ cwd: root, resolveSkills }, turn);
      assert.equal(prepared.ok, true, prepared.reason);
      assert.deepEqual(prepared.names, [name]);
      assert.equal(fs.readFileSync(path.join(prepared.dirs[0], 'SKILL.md'), 'utf8'), fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'));
      assert.equal(fs.readFileSync(path.join(prepared.dirs[0], 'references/rules.md'), 'utf8'), references);
      worker ||= require('../main/agent-runtime/process-session');
      const runner = await skillTurn.prepareRunner({ app, cwd: root, resolveSkills }, turn, worker);
      assert.equal(runner.ok, true, runner.reason); assert.deepEqual(runner.names, [name]);
      return { ok: true, names: prepared.names, pi: true, runner: true };
    });
    require('../main/personal-plugins').install({ app, ipcMain, identityOf: async () => identity });
    const preload = path.join(root, 'preload.cjs');
    fs.writeFileSync(preload, `const { contextBridge, ipcRenderer } = require('electron');
      contextBridge.exposeInMainWorld('soduWorkAPI', {
        personalSkill: (action, input, owner) => ipcRenderer.invoke('personal-skill', action, input, owner),
        deviceAuthBootstrap: () => ipcRenderer.invoke('created-skill-auth'),
        personalPlugins: {
          list: options => ipcRenderer.invoke('personal-plugin-list', options),
          preflight: body => ipcRenderer.invoke('personal-plugin-preflight', body),
          create: body => ipcRenderer.invoke('personal-plugin-create', body)
        },
        conversationSession: {
          capabilities: options => ipcRenderer.invoke('conversation-capabilities', options),
          outputs: ref => ipcRenderer.invoke('pi-session-outputs', ref),
          pluginDraft: (ref, target, revision) => ipcRenderer.invoke('pi-session-plugin-draft', ref, target, revision)
        }, sendFixture: turn => ipcRenderer.invoke('created-skill-send', turn)
      });`);
    win = new BrowserWindow({ show: false, width: 1280, height: 1000,
      webPreferences: { preload, offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (event.level === 'error') report.errors.push(event.message.slice(0, 600)); });
    const skillRequests = [];
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (info, done) => {
      const url = new URL(info.url);
      if (url.pathname.startsWith('/api/v1/skills/') && url.pathname !== '/api/v1/skills/refresh')
        skillRequests.push([info.method, url.pathname]);
      done({ cancel: !info.url.startsWith(base + '/') });
    });
    await win.loadFile(path.join(__dirname, 'fixtures/created-skill-install.html'));
    const styles = [...fs.readFileSync(path.join(client, 'desk.html'), 'utf8').matchAll(/<link rel="stylesheet" href="([^"]+)"/g)]
      .map(match => pathToFileURL(path.join(client, match[1])).href);
    await js(`Promise.all(${JSON.stringify(styles)}.map(href => new Promise((resolve, reject) => {
      const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = href;
      link.onload = resolve; link.onerror = () => reject(Error('Could not load fixture stylesheet'));
      document.head.insertBefore(link, document.head.querySelector('style'));
    }))).then(() => true)`);
    await js(`window.__SODUWORK_TEST_HUB_CONFIG__ = { allowSwitch: true };
      localStorage.setItem('soduwork_work_hub_url', ${JSON.stringify(base)});
      localStorage.setItem('soduwork_work_hub_environment_v1', 'development');
      localStorage.setItem('soduwork_work_development_hub_url_v1', ${JSON.stringify(base)});
      window.User = { id: 'device-alice' }; window.fixtureMessages = []; window.petSay = text => fixtureMessages.push(text); void 0;`);
    const load = async file => js(fs.readFileSync(path.join(client, file), 'utf8') + '\nvoid 0;');
    for (const file of ['core/api-work-plugins.js', 'api.js', 'core/plugin-icon.js', 'core/connector-brand.js',
      'components/panels/skill-catalog-sync.js', 'components/panels/plugin-catalog-sync.js',
      'components/panels/plugin-catalog-format.js', 'components/panels/plugin-publication-ux.js',
      'components/panels/plugin-dependency-ux.js', 'components/panels/plugin-install-setup.js',
      'components/panels/plugin-lifecycle.js', 'components/panels/plugin-presentation.js',
      'components/panels/panels-capability-directory.js', 'components/panels/panels-capability-plugins.js',
      'components/panels/panels-capability-mcp.js', 'components/panels/connector-export.js',
      'core/connector-setup.js', 'components/panels/connector-config.js', 'components/panels/connector-auth.js',
      'components/panels/connector-editor.js', 'components/panels/connector-selection.js',
      'components/panels/connector-directory.js', 'components/panels/panels-capability-editors.js',
      'components/panels/panels-capabilities.js', 'components/panels/panels-plugin-maker-utils.js',
      'components/panels/chat-plugin-draft-placement.js', 'components/panels/chat-deliveries.js', 'components/panels/chat-output-links.js']) await load(file);
    await js(`(async () => {
      await SoduWorkAPI.registerClient();
      const delivery = document.getElementById('delivery'), message = delivery.innerHTML;
      window.showDelivery = async (ref, snapshot) => {
        const files = await ChatOutputLinks.load(soduWorkAPI.conversationSession, ref, [], []);
        window.indexedFiles = await ChatPluginDraftPlacement.withInstallState(files, soduWorkAPI.personalPlugins, window.SoduWorkAPI);
        delivery.innerHTML = ChatOutputLinks.decorate(message, indexedFiles, ref, snapshot);
        return delivery.querySelectorAll('[data-install-plugin-draft]').length;
      };
      document.getElementById('delivery').onclick = event => {
        const button = event.target.closest('[data-install-plugin-draft]');
        if (button) openConversationPluginDraft(button.dataset.pluginDraftRef, button.dataset.installPluginDraft, button);
      };
    })()`);
    assert.equal(await activate(skillChat), 1, 'A cold history view must restore the actionable skill card');
    async function expectSkillInstallCard() {
      assert.equal(await js("document.querySelectorAll('#delivery .nplugin-draft').length"), 1);
      assert.equal(await js("document.querySelectorAll('#delivery .ndelivery').length"), 0);
      const exports = await js("indexedFiles.filter(file => file.relative?.startsWith('delivery/') && /[.](?:skill|zip)$/.test(file.relative)).map(file => file.relative)");
      assert.deepEqual([...new Set(exports)].sort(), ['claude.zip', 'codex.zip', 'copilot.zip', 'portable.zip', 'soduwork.skill']
        .map(suffix => 'delivery/' + name + '-1.0.0-' + suffix));
    }
    await expectSkillInstallCard();
    // Older Pi sessions can combine live install metadata, frozen source files
    // and unversioned platform ZIPs. The ordinary outputs still belong to their turns.
    const mixed = await js(`(() => {
      const draft = indexedFiles.find(file => file.pluginDraft && file.skillPackage);
      const source = indexedFiles.find(file => file.relative === '${name}/SKILL.md');
      const copy = (file, turnId, index) => ({ ...file, artifactId: 'version:' + turnId + ':' + file.artifactId,
        originalArtifactId: file.artifactId, versionId: turnId + file.artifactId, turnId, userMessageIndex: index });
      const prior = copy(source, 'draft-doc', 0), current = copy(source, 'create-skill', 2);
      const report = { ...current, name: 'report.pdf', kind: 'pdf', relative: 'report.pdf', title: 'Report',
        versionId: 'independent', artifactId: 'version:independent', originalArtifactId: 'independent' };
      const files = [...indexedFiles, prior, current, report];
      const html = [1, 3].map(i => '<div class="nmsg ai" data-chat-node="message:' + i +
        '" data-delivery-final="true"><p>' + (i === 3 ? '<code>' + draft.relative + '</code>' : 'Documentation') + '</p></div>').join('');
      const snapshot = { status: 'idle', localReplica: true, messages: [
        { role: 'user', sentAt: 1, submissionId: 'draft-doc' }, { role: 'assistant', done: true, completedAt: 2 },
        { role: 'user', sentAt: 3, submissionId: 'create-skill' }, { role: 'assistant', done: true, completedAt: draft.at + 1000 }] };
      const view = document.createElement('div');
      view.innerHTML = ChatOutputLinks.decorate(html, files, 'mixed-skill-fixture', snapshot);
      return { installs: view.querySelectorAll('[data-install-plugin-draft]').length,
        results: [...view.querySelectorAll('.ndelivery')].map(card =>
          [card.closest('.nmsg')?.dataset.chatNode, card.querySelector('[data-open-app]')?.dataset.openApp]),
        prior: prior.artifactId };
    })()`);
    assert.equal(mixed.installs, 1);
    assert.deepEqual(mixed.results.sort(), [['message:1', mixed.prior], ['message:3', 'version:independent']]);
    report.cases.push('Skill installation keeps both the prior document and the independent report on their own turns');
    const carried = await js(`(() => {
      const draft = indexedFiles.find(file => file.skillPackage && file.pluginDraft);
      const source = { ...indexedFiles.find(file => file.relative === '${name}/SKILL.md'), primary: true, changedInTurn: true };
      const pdf = { ...source, artifactId: 'report', relative: 'report.pdf', name: 'report.pdf', title: 'Report' };
      const messages = [{ role: 'user', sentAt: draft.at - 100 }, { role: 'assistant', done: true, completedAt: draft.at + 100 }];
      const html = current => '<div class="nmsg ai" data-chat-node="message:1" data-delivery-final="true" data-delivery-current="' + current + '">Done</div>';
      const previous = document.createElement('div'), next = document.createElement('div');
      previous.innerHTML = ChatOutputLinks.decorate(html(true), [source, pdf], 'pending-install', { messages });
      const before = previous.querySelector('.ndelivery [data-delivery-title]').textContent;
      next.innerHTML = ChatOutputLinks.decorate(html(false) + '<div class="nmsg ai" data-chat-node="message:3" data-delivery-final="true">Hello</div>',
        [draft, { ...source, changedInTurn: false }, { ...pdf, changedInTurn: false }], 'pending-install', { messages: [...messages,
        { role: 'user', sentAt: draft.at + 200 }, { role: 'assistant', done: true, completedAt: draft.at + 300 }] }, previous);
      return { before, installs: next.querySelectorAll('[data-install-plugin-draft]').length,
        remaining: [...next.querySelectorAll('.ndelivery')].map(card => [card.closest('.nmsg')?.dataset.chatNode, card.querySelector('[data-delivery-title]')?.textContent]) };
    })()`);
    assert.match(carried.before, /[.]zip$/);
    assert.equal(carried.installs, 1);
    assert.deepEqual(carried.remaining, [['message:1', 'Report']]);
    report.cases.push('Late install metadata removes only package members from the carried ZIP');
    const firstRef = current.ref;
    const firstId = await js(`document.querySelector('[data-install-plugin-draft]').dataset.installPluginDraft`);
    assert.equal(await activate(otherChat), 0, 'Switching chats must remove the former skill card');
    assert.equal(await js(`soduWorkAPI.conversationSession.pluginDraft(${JSON.stringify(firstRef)}, ${JSON.stringify(firstId)}).then(row => row.ok)`), false);
    assert.equal(await activate(skillChat), 1, 'Returning to the chat must rebuild the skill card');
    await expectSkillInstallCard();
    report.cases.push('Cold reopen and switching back show only the skill install card; all five packages remain indexed');
    assert.notEqual(current.ref, firstRef);
    assert.equal(await js(`document.querySelector('[data-install-plugin-draft]').dataset.pluginDraftRef`), current.ref);
    report.cases.push('A second Electron process restores the skill action from SQLite and rebinds it after switching chats');
    const store = require('../main/conversation/personal-skills.cjs').create({ app, identity });
    const installed = () => store.list().skills.find(row => row.name === name);
    async function expectInstalledSkill(id, enabled = true) {
      assert.equal(await activate(id), 0, 'An installed package must not expose another install action');
      await expectSkillInstallCard();
      assert.equal(await js("document.querySelector('#delivery .nplugin-draft button:disabled')?.innerText"), '已安装');
      assert.match(await js("document.querySelector('#delivery .nplugin-draft-copy span').innerText"),
        enabled ? /已安装并启用/ : /可在「技能」页启用/);
    }
    async function reviewInstalledSkill() {
      // Exercise the standalone review without making the installed chat card actionable.
      await js(`openConversationPluginDraft(${JSON.stringify(current.ref)}, indexedFiles.find(file => file.skillPackage).artifactId)`);
    }
    async function openSkillReview(cancel = false) {
      const before = await mutations();
      assert.equal(await js('document.querySelector("[data-install-plugin-draft]").textContent.trim()'), '检查并安装');
      await click('[data-install-plugin-draft]');
      await until(() => js('document.querySelector(".cap-skill-detail-modal #capImportDo")?.checkVisibility()'),
        'direct skill installation dialog');
      assert.equal(await js('!!document.getElementById("capSkillPreflight")'), false);
      await until(() => js('document.querySelector(".cap-package-content pre")?.checkVisibility()'), 'local file preview');
      assert.deepEqual(await mutations(), before, 'Local review must not upload the archive');
      if (cancel) {
        await click('#capModalCancel');
        await until(() => js('!document.querySelector("[data-install-plugin-draft]").disabled'), 'review unlocked');
        assert.deepEqual(await mutations(), before, 'Cancelling must not submit or install the package');
        return;
      }
    }
    await openSkillReview(true);
    assert.equal(installed(), undefined);
    report.cases.push('Cancelled review does not upload the archive or install the skill');
    await openSkillReview();
    await until(() => js('document.querySelector("#capModalTitle")?.textContent === "安装技能"'), 'skill installation dialog');
    await expectInstallAction('安装并启用', false);
    assert.equal(localActions.includes('install'), false, 'A preview must not install a skill');
    assert.equal((await request('/capabilities')).skills.some(item => item.name === name), false);
    fs.writeFileSync(path.join(out, 'install-skill.png'), (await win.webContents.capturePage()).toPNG());
    report.cases.push('Generated .skill exposes the production conversation action and opens Install Skill before saving');
    await click('#capImportDo');
    await until(() => installed()?.enabled, 'local skill import and enable');
    assert.equal((await request('/capabilities')).skills.some(item => item.name === name), false);
    const bob = require('../main/conversation/personal-skills.cjs').create({ app,
      identity: { hub: base, clientId: 'device-bob', session: tokens.bob } });
    assert.equal(bob.list().skills.some(item => item.name === name), false);
    await until(() => js('!document.getElementById("capImportDo") || document.getElementById("capModalLayer").hidden'), 'installation completion');
    const details = store.details(name);
    assert.equal(details.deviceOnly, true);
    assert.equal(details.scope, 'personal');
    assert.equal(details.fileCount, 2);
    assert.equal((await request('/capabilities', { session: tokens.bob })).skills.some(item => item.name === name), false);
    assert.equal(fs.existsSync(path.join(app.getPath('userData'), 'personal-plugins.json')), false);
    assert.equal((await request('/plugins/catalog')).items.some(item => item.key === name || item.key === 'skill-' + name), false);
    assert.equal((await mutations()).imports, 0);
    report.cases.push('Confirmation imports an enabled private skill with both files, without adding a personal or Hub plugin');
    assert.equal(await activate(otherChat), 0);
    await expectInstalledSkill(skillChat);
    fs.writeFileSync(path.join(out, 'installed-skill-card.png'), (await win.webContents.capturePage()).toPNG());
    await reviewInstalledSkill();
    await expectInstallAction('已安装并启用', true);
    assert.equal((await mutations()).imports, 0, 'Reopening an installed package must not import it again');
    fs.writeFileSync(path.join(out, 'reopened-installed-skill.png'), (await win.webContents.capturePage()).toPNG());
    report.cases.push('Reopening the conversation card recognizes the identical enabled personal skill and disables installation');
    await click('#capModalClose');
    const localFile = path.join(store.runtime([name])[0].path, 'references', 'rules.md');
    const reviewedBytes = fs.readFileSync(localFile);
    fs.writeFileSync(localFile, 'locally edited');
    assert.equal(await activate(skillChat), 1, 'A modified local copy must remain repairable');
    await openSkillReview();
    await expectInstallAction('替换并启用', false);
    assert.equal(fs.readFileSync(localFile, 'utf8'), 'locally edited');
    await click('#capImportDo');
    await until(() => js('document.getElementById("capModalLayer").hidden'), 'same-version repair');
    assert.deepEqual(fs.readFileSync(localFile), reviewedBytes);
    report.cases.push('A modified local copy can be repaired from the identical archive with explicit replacement consent');
    await js('openCapabilityPanel()');
    await click('[data-cap-tab="skills"]');
    await until(() => js(`!!document.querySelector('[data-skill-details="${name}"]')`), 'installed skill in the production Skills tab');
    assert.equal(await js(`document.querySelector('[data-skill="${name}"]').getAttribute('aria-pressed')`), 'true');
    fs.writeFileSync(path.join(out, 'installed-skill.png'), (await win.webContents.capturePage()).toPNG());
    report.cases.push('The production Skills tab lists and enables the generated skill after installation');
    await click(`[data-skill="${name}"]`);
    await until(() => installed()?.enabled === false, 'personal skill disabled');
    await click('#capClose');
    await expectInstalledSkill(skillChat, false);
    await reviewInstalledSkill();
    await expectInstallAction('已安装（未启用）', true);
    assert.equal((await mutations()).imports, 0, 'Inspecting a disabled installed skill must not enable it');
    assert.equal(store.details(name).checksum, details.checksum);
    fs.writeFileSync(path.join(out, 'reopened-disabled-skill.png'), (await win.webContents.capturePage()).toPNG());
    await click('#capModalClose');
    await js('openCapabilityPanel()');
    await click('[data-cap-tab="skills"]');
    await until(() => js(`document.querySelector('[data-skill="${name}"]')?.getAttribute('aria-pressed') === 'false'`), 'disabled skill in catalog');
    await click(`[data-skill="${name}"]`);
    await until(() => installed()?.enabled, 'installed skill re-enabled');
    await click('#capClose');
    assert.equal((await mutations()).imports, 0, 'Re-enabling an installed skill must not overwrite its package');
    assert.equal(store.details(name).checksum, details.checksum);
    report.cases.push('A disabled identical skill stays installed without mutations and can be re-enabled from the Skills tab');
    await expectInstalledSkill(handle.ref);
    references += 'Compare the result against the original before returning it.\n';
    fs.writeFileSync(path.join(source, 'references/rules.md'), references);
    const replacementDelivery = path.join(root, 'replacement-delivery');
    const replacement = require('../../skills/skill-studio/scripts/skill-package.cjs').build({
      source, out: replacementDelivery, targets: 'soduwork' });
    fs.copyFileSync(path.join(replacementDelivery, replacement.exports[0].file), packagePath);
    assert.equal(await activate(handle.ref), 1, 'Review the new archive under its own revision');
    await openSkillReview();
    await expectInstallAction('替换并启用', false);
    assert.equal((await mutations()).imports, 0, 'A same-name changed package must await replacement confirmation');
    assert.equal(store.details(name).checksum, details.checksum);
    fs.writeFileSync(path.join(out, 'replacement-skill.png'), (await win.webContents.capturePage()).toPNG());
    await click('#capImportDo');
    await until(async () => store.details(name).checksum !== details.checksum, 'explicit same-name replacement');
    await until(() => js('document.getElementById("capModalLayer").hidden'), 'replacement completion');
    assert.equal((await mutations()).imports, 0);
    await expectInstalledSkill(handle.ref);
    await reviewInstalledSkill();
    await expectInstallAction('已安装并启用', true);
    assert.equal((await mutations()).imports, 0, 'Reopening the replacement must not repeat its installation');
    await click('#capModalClose');
    report.cases.push('A same-name different-checksum package requires Replace and Enable, then reopens as already installed');
    const prepared = await js(`soduWorkAPI.sendFixture({ text: 'Apply the supplied rules', skills: [${JSON.stringify(name)}] })`);
    assert.equal(prepared.pi && prepared.runner, true);
    report.cases.push('Fresh account authorization and immutable synchronization prepare the current SKILL.md and replacement reference for Pi and Runner');
    assert.equal(await activate(skillChat), 1, 'The historical installation card must use its archived package');
    const historical = await js(`(() => { const button = document.querySelector('[data-install-plugin-draft]');
      return soduWorkAPI.conversationSession.pluginDraft(button.dataset.pluginDraftRef, button.dataset.installPluginDraft); })()`);
    assert.equal(historical.ok, true);
    assert.deepEqual(Buffer.from(historical.skillPackage.base64, 'base64'), originalBytes);
    assert.notDeepEqual(originalBytes, fs.readFileSync(packagePath));
    report.cases.push('The original history card reads the exact archived package after the live workspace changes');
    await require('./fixtures/created-plugin-history.cjs').verify({ app, root, activate, click, js, until, report });
    assert.equal(localActions.filter(action => action === 'install').length, 3);
    assert.equal(localActions.filter(action => action === 'enable').length, 2);
    await js('openCapabilityPanel()');
    await click('[data-cap-tab="skills"]');
    await click(`[data-skill-details="${name}"]`);
    await until(() => js('document.querySelector(".cap-package-content pre")?.checkVisibility()'), 'installed file preview');
    assert.ok(localActions.includes('details') && localActions.includes('content'));
    await click('#capModalClose');
    await click(`[data-remove-skill="${name}"]`);
    await click('[data-delete-confirm]');
    await until(() => !installed(), 'delete from the local catalog');
    assert.equal(await activate(handle.ref), 1, 'Removing the installed replacement must restore the install action');
    assert.deepEqual(skillRequests, [], 'Personal packages, file paths and details never go to the Hub');
    report.cases.push('Installed details, preview and direct skill-card deletion use the local store');
    report.mutations = await mutations();
    assert.deepEqual(report.mutations, { imports: 0, selections: 0, preflights: 0, previews: 0 });
    assert.equal((await request('/capabilities')).skills.some(item => item.name === name), false);
    report.cases.push('No Hub preflight, file preview, import or selection write for this device-only skill');
    report.ok = true;
  }).catch(async error => {
    report.error = error.stack;
    if (win && !win.isDestroyed()) fs.writeFileSync(path.join(out, 'failure.png'), (await win.webContents.capturePage()).toPNG());
  }).finally(async () => {
    try { await worker?.closeAll?.(); } catch {}
    await current?.close?.(); await history?.close();
    if (win && !win.isDestroyed()) win.destroy();
    if (backend && backend.exitCode === null) {
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/pid', String(backend.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }); } catch {}
      } else backend.kill();
    }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: report.ok, cases: report.cases.length, error: report.error, report: path.join(out, 'report.json') }));
    app.exit(report.ok ? 0 : 1);
  });
}
