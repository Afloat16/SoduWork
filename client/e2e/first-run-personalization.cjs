'use strict';

// Exercise production sign-in events and onboarding controls in an isolated Chromium profile.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = require('node:child_process').spawn(electron, [__filename], { env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 30000);
  child.on('exit', code => { clearTimeout(timer); process.exitCode = code ?? 1; });
} else {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const { app, BrowserWindow } = electron;
  const client = path.resolve(__dirname, '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-first-use-'));
  app.setPath('userData', path.join(root, 'profile'));
  app.disableHardwareAcceleration();
  const fixture = path.join(root, 'first-run.html');
  const preview = process.env.SODUWORK_FIRST_RUN_PREVIEW_DIR;
  if (preview) { assert.ok(path.isAbsolute(preview)); fs.mkdirSync(preview, { recursive: true }); }
  const source = pathToFileURL(client + path.sep).href;
  const styles = ['theme/variables.css', 'theme/buttons.css', 'components/client-auth/client-auth.css',
    'components/client-auth/first-run.css', 'theme/box-theme.css'];
  const scripts = ['core/api-work-plugins.js', 'api.js', 'components/client-auth/account-ui.js', 'components/client-auth/email-auth.js',
    'components/client-auth/first-run-copy.js', 'components/client-auth/first-run.js', 'components/client-auth/client-auth.js'];

  function setupFixture() {
    window.fixtureLocale = 'en-US';
    document.documentElement.dataset.theme = 'vivid';
    document.documentElement.dataset.character = 'soduwork';
    window.SoduWorkI18n = { getLocale: () => fixtureLocale, translateText: text => text };
    window.user = JSON.parse(sessionStorage.getItem('fixture.user') || 'null');
    window.savedFolders = [];
    window.cfg = { remind: 'light' };
    window.saveCfg = () => sessionStorage.setItem('fixture.remind', cfg.remind);
    window.authReply = () => user ? {
      ok: true, stored: true, user, session: 'synthetic-test-session',
      clientId: 'fixture-first-run-device', expiresIn: 1000,
    } : { ok: true, stored: true, activationRequired: true, clientId: 'fixture-first-run-device' };
    window.soduWorkAPI = {
      onWorkspaceMotion: callback => { window.reportMotion = callback; },
      configureRunner: async () => ({ ok: true }),
      getAppVersion: async () => 'fixture',
      getHubConnection: async () => ({ hub: sessionStorage.getItem('fixture.hub') || 'https://service.soduwork.ai', editable: true }),
      deviceAuthBootstrap: async () => authReply(),
      deviceAccountAction: async payload => {
        const id = payload.email.split('@')[0];
        window.user = { id, username: id, email: payload.email, displayName: 'Fixture user' };
        sessionStorage.setItem('fixture.user', JSON.stringify(user));
        return { ...authReply(), created: payload.action === 'register', firstDeviceLogin: id === 'fresh-device' };
      },
      conversationSession: {
        pickWorkdir: async options => {
          if (options.persist !== false) throw Error('Folder choice must wait for Done');
          return { ok: true, dir: window.fixtureFolder || 'C:/fixture/work' };
        },
        saveWorkdir: async dir => { savedFolders.push(dir); return { ok: true }; },
      },
    };
    window.fetch = async (url, options) => {
      if (String(url).includes('policy')) return Response.json({ mailReady: false });
      if (String(url).endsWith('/client-auth/me') && options?.method === 'PATCH') {
        user.displayName = JSON.parse(options.body).displayName;
        sessionStorage.setItem('fixture.user', JSON.stringify(user));
      }
      return Response.json({ user });
    };
  }

  fs.writeFileSync(fixture, '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;unsafe-inline&#39; file:; style-src file:; img-src file:;"><base href="' + source + '">' +
    styles.map(file => '<link rel="stylesheet" href="' + file + '">').join('') +
    '</head><body><button id="firstRunEdit">Personalization</button><p id="introAnchor"></p><textarea id="draft"></textarea>' +
    '<script>(' + setupFixture.toString() + ')()</script>' +
    scripts.map(file => '<script src="' + file + '"></script>').join('') +
    '<script>addEventListener("DOMContentLoaded",()=>{SoduWorkFirstRun.mountStarter(document.getElementById("introAnchor"),document.getElementById("draft"));dispatchEvent(new Event("soduwork-workspace-ready"));});</script>' +
    '</body></html>');

  let win;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const js = code => win.webContents.executeJavaScript(code, true).catch(error => { throw Error(code + ': ' + error.message); });
  async function until(expression) {
    for (let i = 0; i < 100; i++) {
      try { if (await js(expression)) return; } catch (_) { /* Reload is in progress. */ }
      await pause(30);
    }
    throw Error('Not observed: ' + expression);
  }
  const opened = '!!document.querySelector("#soduworkFirstRun[open]")';
  const active = 'SoduWorkAPI.clientAuthSnapshot().state === "active"';
  async function action(name, account) {
    const reloaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    const response = await js('Promise.resolve().then(() => SoduWorkAPI.clientAccountAction(' + JSON.stringify(name) + ', {email:' +
      JSON.stringify(account + '@example.test') + '})).catch(error => ({error:String(error.stack)}))');
    assert.ok(response.ok, response.error);
    await reloaded;
    await until(active);
  }
  async function reload() {
    const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    win.webContents.reload();
    await loaded;
    await until(active);
  }
  async function capture(name) {
    if (!preview) return;
    await js('fixtureLocale="zh-CN";dispatchEvent(new Event("soduwork-locale-change"));void 0');
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    await pause(40);
    fs.writeFileSync(path.join(preview, name + '.png'), (await win.capturePage()).toPNG());
    await js('fixtureLocale="en-US";dispatchEvent(new Event("soduwork-locale-change"));void 0');
  }
  async function click(text) {
    await js('[...document.querySelectorAll(".sw-intro button")].find(b=>b.textContent===' +
      JSON.stringify(text) + ').click();void 0');
  }

  app.whenReady().then(async () => {
    win = new BrowserWindow({ show: false, width: 1000, height: 760,
      webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
      (_request, done) => done({ cancel: true }));

    await win.loadFile(fixture);
    await until('!!document.querySelector("#soduWorkClientAuthGate")');
    assert.equal(await js(opened), false);

    await action('emailCode', 'returning-user');
    assert.equal(await js(opened), false, 'A returning user bypasses onboarding');
    await action('emailCode', 'fresh-device');
    await until(opened);
    await click('Skip');
    assert.equal(await js(opened), false);
    await reload();
    assert.equal(await js(opened), false, 'Skip persists across reload');

    // A profile refresh while the sign-in reload is pending must not consume the replay.
    await js('sessionStorage.removeItem("fixture.user");void 0');
    await win.loadFile(fixture);
    await until('!!document.querySelector("#soduWorkClientAuthGate")');
    await js('reportMotion({previewOnboarding:true,previewFlow:true});void 0');
    const signedIn = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    await js(`(async () => {
      await SoduWorkAPI.clientAccountAction('emailCode', {email:'returning-user@example.test'});
      await SoduWorkAPI.clientAuthMe();
      await new Promise(resolve => setTimeout(resolve, 0));
    })()`);
    assert.equal(await js(opened), false, 'No flash in the outgoing document');
    assert.equal(await js('sessionStorage.getItem("soduwork.onboarding.previewed")'), null);
    await signedIn;
    await until(active);
    await js('reportMotion({previewOnboarding:true,previewFlow:true});void 0');
    await until(opened);
    await click('Skip');
    await js('sessionStorage.removeItem("soduwork.onboarding.previewed");void 0');
    await reload();

    await action('register', 'new-account');
    await until(opened);
    await capture('profile');
    await js('document.querySelector(".sw-intro input").value="New nickname";document.querySelector(".sw-intro input").dispatchEvent(new Event("input"));void 0');
    assert.match(await js('document.querySelector(".sw-intro-hello").textContent'), /New nickname/);
    await click('Continue');
    await click('Office documents');
    await capture('purposes');
    await click('Back');
    assert.equal(await js('document.querySelector(".sw-intro input").value'), 'New nickname');
    await click('Continue');
    assert.equal(await js('[...document.querySelectorAll(".sw-intro button")].find(b=>b.textContent==="Office documents").getAttribute("aria-pressed")'), 'true');
    await click('Continue');
    await click('Choose folder');
    await until('document.querySelector(".sw-intro-folder").innerText.includes("C:/fixture/work")');
    assert.deepEqual(await js('savedFolders'), []);
    assert.ok(!await js('document.querySelector(".sw-intro").innerText.includes("Prominent")'));
    await capture('device');
    await click('Finish setup');
    await until('!' + opened);
    assert.equal(await js('SoduWorkAPI.clientAuthSnapshot().user.displayName'), 'New nickname');
    assert.deepEqual(await js('savedFolders'), ['C:/fixture/work']);
    assert.equal(await js('sessionStorage.getItem("fixture.remind")'), null);
    assert.equal(await js('localStorage.getItem("soduwork_work_root")'), 'C:/fixture/work');
    const starter = 'document.querySelector(".sw-intro-starters button")';
    assert.equal(await js(starter + '.querySelector("[aria-hidden=true]").dataset.icon'), 'documents');
    await js(starter + '.querySelector("svg").dispatchEvent(new MouseEvent("click", {bubbles:true}));void 0');
    assert.match(await js('document.getElementById("draft").value'), /work document/);
    assert.equal(await js(starter + '.disabled && document.activeElement.id === "draft"'), true);

    await reload();
    assert.equal(await js(opened), false, 'Completed onboarding does not reopen after reload');
    await js('reportMotion({previewFlow:true});void 0');
    assert.equal(await js(opened), false, 'Flow replay is independent');
    const prefs = 'JSON.stringify(Object.entries(localStorage).filter(([key])=>key.startsWith("soduwork.personalization.")))';
    const beforeReplay = await js(prefs);
    await js('reportMotion({previewOnboarding:true});void 0');
    await until(opened);
    await click('Continue');
    await click('Data analysis');
    await click('Skip');
    await js('reportMotion({previewOnboarding:true});void 0');
    assert.equal(await js(opened), false, 'Focus does not replay onboarding twice');
    assert.equal(await js(prefs), beforeReplay, 'Skip preserves existing answers and completion');
    await reload();
    await js('reportMotion({previewOnboarding:true});void 0');
    assert.equal(await js(opened), false, 'Reload in the same window does not repeat preview');
    await js('sessionStorage.removeItem("soduwork.onboarding.previewed");void 0');
    await reload();
    await js('reportMotion({previewOnboarding:true});void 0');
    await until(opened);
    await click('Continue');
    await click('Data analysis');
    await click('Continue');
    await click('Finish setup');
    await until('!' + opened);
    await reload();
    assert.equal(await js(opened), false, 'A normal launch still respects completion');
    assert.equal(await js('document.querySelectorAll(".sw-intro-starters button").length'), 2);
    assert.equal(await js('document.querySelector(".sw-intro-starters").hidden'), false);
    await js('sessionStorage.setItem("fixture.hub", "https://other-hub.invalid");void 0');
    await reload();
    assert.equal(await js('document.querySelector(".sw-intro-starters").hidden'), true, 'Suggestions cannot cross Hubs even for the same account');
    await js('sessionStorage.removeItem("fixture.hub");void 0');
    await reload();
    await action('emailCode', 'returning-user');
    assert.equal(await js('document.querySelector(".sw-intro-starters").hidden'), true, 'Suggestions cannot cross accounts');
    await js('document.getElementById("firstRunEdit").click();void 0');
    assert.equal(await js(opened), true, 'Settings can open personalization for any authenticated user');
    assert.equal(await js('document.querySelector(".sw-intro").classList.contains("is-editing")'), true);
    const empty = 'document.querySelector(".sw-intro-preview .sw-intro-examples[aria-hidden=true]")';
    assert.ok(await js('!!' + empty));
    assert.equal(await js('document.querySelectorAll(".sw-intro-preview summary").length'), 0);
    await capture('personalization-empty');
    await click('Software and testing');
    assert.equal(await js('!!' + empty), false);
    await click('Software and testing');
    assert.ok(await js('!!' + empty), 'Deselecting the last use restores the empty preview');
    await click('Software and testing');
    await click('Office documents');
    await click('Data analysis');
    assert.equal(await js('document.querySelectorAll(".sw-intro-orbit .is-picked").length'), 3);
    await js('document.querySelector(".sw-intro-preview summary").click();void 0');
    assert.match(await js('document.querySelector(".sw-intro-preview details[open] p").textContent'), /code issue/);
    await click('Replay setup');
    await click('Keep editing');
    assert.equal(await js('document.querySelectorAll(".sw-intro-preview details").length'), 3);
    await click('Save changes');
    await until('document.querySelectorAll(".sw-intro-starters button").length === 3');
    await capture('personalization-selected');
    await js('window.fixtureFolder="C:/fixture/other";void 0');
    await click('Choose folder');
    await until('document.querySelector(".sw-intro-folder").innerText.includes("C:/fixture/other")');
    await click('Cancel');
    assert.deepEqual(await js('savedFolders'), []);
    assert.equal(await js('localStorage.getItem("soduwork_work_root")'), 'C:/fixture/work');
    await js('document.querySelector(".sw-intro-extra summary").click();void 0');
    await click('GitHub');
    await click('Cursor');
    await click('Replay setup');
    await click('Discard changes');
    assert.equal(await js('document.querySelector(".sw-intro-options [aria-pressed=true]")'), null);
    await click('Cancel');
    await click('Replay setup');
    await click('Continue');
    await click('Study and research');
    await click('Cancel');
    assert.equal(await js('document.querySelectorAll(".sw-intro-preview details").length'), 3);
    await js('document.querySelector(".sw-intro-uses button").focus();void 0');
    assert.equal(await js('document.activeElement.matches(".sw-intro-uses button")'), true);
    await capture('personalization');
    const originalBorder = await js('getComputedStyle(' + starter + ').borderColor');
    for (const [theme, character] of [['vivid','bear'],['vivid','box'],['vivid','diamond'],['ruby','bear'],['jade','flatball'],['signature','soduwork'],['vivid','soduwork']]) {
      await js('Object.assign(document.documentElement.dataset,' + JSON.stringify({ theme, character }) + ');void 0');
      assert.equal(await js('document.querySelector(".sw-intro").scrollWidth<=document.querySelector(".sw-intro").clientWidth'), true);
      const icons = await js(`['.sw-intro-starters button', '.sw-intro-preview summary'].map(selector =>
        Array.from(document.querySelectorAll(selector + ' .sw-intro-icon'), icon => [icon.dataset.icon, getComputedStyle(icon).color]))`);
      assert.deepEqual(icons[0], icons[1], 'Starter and preview icons follow the same palette and order');
      const border = await js('getComputedStyle(' + starter + ').borderColor');
      if (theme === 'jade') assert.notEqual(border, originalBorder, 'Switching skin updates existing suggestions');
      if (theme === 'vivid' && character === 'soduwork') assert.equal(border, originalBorder, 'Restoring the default resets the tint');
      if (character === 'box') {
        assert.match(await js('getComputedStyle(document.querySelector(".sw-intro .sw-btn-primary")).backgroundImage'), /linear-gradient/);
        await capture('multicolor');
      }
    }
    win.setContentSize(390, 540);
    await until('innerWidth === 390');
    await click('Study and research');
    await capture('narrow');
    assert.ok(await js('document.querySelector(".sw-intro-actions").getBoundingClientRect().bottom <= innerHeight'));
    assert.equal(await js('document.querySelector(".sw-intro").scrollWidth<=document.querySelector(".sw-intro").clientWidth'), true);
    await click('Cancel');
    assert.equal(await js('document.querySelectorAll(".sw-intro-preview details").length'), 3);
    await click('Data analysis');
    await click('Back to new chat');
    await click('Save and continue');
    await until('!' + opened);
    assert.equal(await js('document.querySelectorAll(".sw-intro-starters button").length'), 2);
    await js('document.getElementById("firstRunEdit").click();void 0');
    await js('document.querySelector(".sw-intro-top button:last-child").click();void 0');
    assert.equal(await js(opened), false);
    const checks = ['verified-email registration', 'first login on a new device', 'returning email-code login', 'back', 'skip', 'persistent completion', 'nickname request', 'workspace folder', 'preserve reminder preference', 'draft-only suggestions', 'account and Hub isolation', 'reopen from settings', 'theme changes', 'narrow window', 'cancel edits'];
    if (preview) fs.writeFileSync(path.join(preview, 'report.json'), JSON.stringify({ ok: true, electron: process.versions.electron, platform: process.platform, checks }, null, 2));
    console.log('First-use Chromium checks passed: ' + checks.join(', '));
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
