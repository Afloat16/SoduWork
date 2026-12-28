'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
test.beforeEach(() => require('../main/native-locale.cjs').setLocale('zh-CN'));

const contract = require('../main/client-update-contract');
const updater = require('../main/client-updater');

async function withPlatform(value, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}


async function fixture(deferredTarget = '1.2.13', options = {}) {
  const packageInfo = require('../package.json');
  const priorDistribution = packageInfo.soduworkDistribution;
  const priorChannel = packageInfo.soduworkUpdateChannel;
  if (options.channel) packageInfo.soduworkUpdateChannel = options.channel;
  if (options.distribution) packageInfo.soduworkDistribution =
    require('../main/distribution.cjs').getProfile(options.distribution);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'soduwork-updater-state-'));
  let appPath = options.platform === 'darwin'
    ? path.join(root, options.appBundleName || 'SoduWork.app', 'Contents', 'Resources', 'app.asar')
    : path.join(root, 'app');
  const updateRoot = path.join(root, 'client-updates');
  await fsp.mkdir(appPath, { recursive: true });
  await fsp.mkdir(updateRoot, { recursive: true });

  const pair = crypto.generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
  const publicKey = spki.subarray(spki.length - 32).toString('base64');
  const artifact = Buffer.alloc(1024 * 1024 + 17, 0x53);
  const releaseId = '12345678-1234-4234-8234-123456789abc';
  const platform = options.platform || 'win32';
  const arch = options.arch || 'x64';
  const artifactName = options.artifactName || (platform === 'win32'
    ? 'SoduWork-1.2.13-Setup.exe'
    : platform === 'darwin' ? 'SoduWork-1.2.13-mac-arm64.dmg'
      : 'SoduWork-1.2.13-linux-x64.tar.gz');
  const manifest = {
    schema: 1,
    releaseId,
    version: options.version || '1.2.13',
    channel: options.channel || 'stable',
    platform,
    arch,
    artifact: {
      name: artifactName,
      size: artifact.length,
      sha256: crypto.createHash('sha256').update(artifact).digest('hex'),
      url: `/api/v1/client-updates/artifacts/${releaseId}`,
    },
    mandatory: false,
    minVersion: options.minVersion || '',
    notes: 'Updater state regression',
    publishedAt: '2026-08-12T12:00:00Z',
    keyId: options.unknownKey ? 'rotated-state-test-key' : 'state-test-key',
  };
  manifest.signature = crypto.sign(
    null, contract.canonicalBytes(manifest), pair.privateKey,
  ).toString('base64');
  await fsp.writeFile(path.join(appPath, 'update-trust.json'), JSON.stringify({
    schema: 1, keys: options.noTrust ? {} : { 'state-test-key': publicKey },
  }));
  if (!options.download) await fsp.writeFile(path.join(updateRoot, manifest.artifact.name), artifact);
  await fsp.writeFile(path.join(updateRoot, 'state.json'), JSON.stringify({
    targetVersion: deferredTarget,
    deferredUntil: Date.now() + 60 * 60 * 1000,
  }));

  const events = [];
  const states = [], scheduled = [], relaunches = [];
  const prepareBodies = [], artifactRequests = [], checkRequests = [];
  let prompts = 0;
  const dialogs = [];
  const drains = [], updateQuits = [];
  let currentVersion = options.currentVersion || '1.2.12';
  const originalFetch = global.fetch;
  global.fetch = async (url, requestOptions = {}) => {
    const target = String(url);
    if (target.includes('/client-updates/check?')) {
      checkRequests.push(new URL(target));
      if (options.checkResponse) return options.checkResponse();
      return new Response(JSON.stringify({
        hasUpdate: options.hasUpdate !== false,
        manualInstallRequired: !!options.manualInstallRequired,
        attemptId: '22345678-1234-4234-8234-123456789abc',
        manifest,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.endsWith(manifest.artifact.url)) {
      artifactRequests.push(requestOptions);
      const response = await options.artifactResponse?.(requestOptions, artifactRequests.length, artifact);
      if (response) return response;
      const bytes = options.corruptDownload ? Buffer.alloc(artifact.length, 0x54) : artifact;
      let offset = 0;
      return new Response(new ReadableStream({ pull(controller) {
        if (offset === bytes.length) return controller.close();
        const end = Math.min(bytes.length, offset + 64 * 1024);
        controller.enqueue(bytes.subarray(offset, end)); offset = end;
      } }), { status: 200 });
    }
    if (target.endsWith('/prepare')) {
      prepareBodies.push(JSON.parse(String(requestOptions.body || '{}')));
      if (options.prepareResponse) return options.prepareResponse();
      return new Response(JSON.stringify(options.prepare || {
        safe: true, blockers: [], retryAfterMs: 1,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/client-updates/attempts/')) {
      const body = JSON.parse(String(requestOptions.body || '{}'));
      events.push(body);
      const response = await options.reportResponse?.(body, requestOptions, originalFetch);
      if (response) return response;
      return new Response(JSON.stringify({ ok: true, attempt: body }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`unexpected request: ${target}`);
  };

  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getVersion: () => currentVersion,
    getPath: (name) => {
      assert.equal(name, 'userData');
      return root;
    },
    getAppPath: () => appPath,
    whenReady: () => options.startup || Promise.resolve(),
    quit: options.quit || (() => assert.fail('defer path must not quit the app')),
    relaunch: options => relaunches.push(options),
  });
  updater.install({
    app,
    ipcMain: { handle: () => {} },
    dialog: { showMessageBox: async (...args) => {
      dialogs.push(args.at(-1));
      prompts += 1;
      if (options.dialogResponse) return options.dialogResponse(args.at(-1));
      return { response: Number(options.promptResponse ?? 1) };
    } },
    BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: {
      send(channel, state) { assert.equal(channel, 'client-update-status'); states.push(state); },
    } }] },
    identityOf: async () => ({
      hub: 'https://hub.test', clientId: 'state-client', session: 'session',
    }),
    getWindow: () => null,
    localWorkloads: options.localWorkloads || (() => options.local || { safe: true, blockers: [] }),
    setLocalDrain: (value, reason) => { drains.push(Boolean(value)); options.setLocalDrain?.(value, reason); },
    stopLocalWorkload: options.stopLocalWorkload,
    wait: options.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    launchHelper: options.launchHelper || (async () => assert.fail('fixture must never start a real installer')),
    prepareMacHandoff: options.prepareMacHandoff || (async () => assert.fail('fixture must never open a real DMG')),
    macCanReplace: options.macCanReplace, macEvent: options.macEvent, macLaunch: options.macLaunch,
    setUpdateQuit: (value) => updateQuits.push(value),
    shell: options.shell || null,
    schedule: (fn, ms) => scheduled.push({ fn, ms }),
    drainTimeoutMs: Number(options.drainTimeoutMs || 20),
    drainPollMs: 1,
    linuxExec: options.linuxExec || null,
  });
  return {
    app,
    events,
    states,
    scheduled,
    relaunches,
    manifest,
    root,
    updateRoot,
    prompts: () => prompts,
    dialogs,
    drains,
    updateQuits,
    prepareBodies,
    artifactRequests,
    checkRequests,
    setCurrentVersion: (value) => { currentVersion = value; },
    setAppPath: (value) => { appPath = value; },
    restore: async () => {
      global.fetch = originalFetch;
      if (priorChannel === undefined) delete packageInfo.soduworkUpdateChannel;
      else packageInfo.soduworkUpdateChannel = priorChannel;
      if (priorDistribution === undefined) delete packageInfo.soduworkDistribution;
      else packageInfo.soduworkDistribution = priorDistribution;
      await fsp.rm(root, { recursive: true, force: true });
    },
  };
}

test('Windows self-hosted beta downloads, verifies and hands off a newer beta for installation', async () => {
  await withPlatform('win32', async () => {
    let launches = 0;
    const ctx = await fixture('other', { distribution: 'self-hosted', download: true,
      currentVersion: '1.13.11-beta.532', version: '1.13.11-beta.533', channel: 'beta',
      minVersion: '1.13.11-beta.532', artifactName: 'SoduWork-1.13.11-beta.533-Setup.exe',
      launchHelper: async () => { launches++; },
    });
    try {
      const status = await updater.check({ interactive: true });
      assert.equal(ctx.checkRequests[0].searchParams.get('channel'), 'beta');
      assert.equal(ctx.checkRequests[0].searchParams.get('current'), '1.13.11-beta.532');
      assert.equal(status.targetVersion, '1.13.11-beta.533');
      assert.equal(ctx.artifactRequests.length, 1);
      assert.ok(ctx.events.some(event => event.state === 'downloaded'));
      assert.equal((await updater.installDownloaded()).state, 'installing');
      assert.equal(launches, 1);
    } finally { await ctx.restore(); }
  });
});

test('only verified manifest notes reach renderer status and the next check clears them', async () => {
  await withPlatform('win32', async () => {
    const ctx = await fixture();
    try {
      const state = await updater.check({ interactive: false });
      assert.equal(state.releaseNotes, ctx.manifest.notes);
      assert.equal('manifest' in state, false); assert.equal('installerPath' in state, false);
      ctx.manifest.notes = 'unsigned changed notes';
      const failed = await updater.check({ interactive: false });
      assert.equal(failed.state, 'failed'); assert.equal(failed.releaseNotes, '');
      assert.ok(!ctx.states.some(row => row.releaseNotes === 'unsigned changed notes'));
    } finally { await ctx.restore(); }
  });
});

test('install requested during download waits for preparation and launches only once', async () => {
  await withPlatform('win32', async () => {
    let release, entered, launches = 0;
    const downloading = new Promise(resolve => { entered = resolve; });
    const hold = new Promise(resolve => { release = resolve; });
    const f = await fixture('other', { download: true,
      artifactResponse: async () => { entered(); await hold; },
      launchHelper: async () => { launches++; },
    });
    try {
      const checking = updater.check({ interactive: true });
      await downloading;
      const installing = updater.installDownloaded();
      // Observe rejection immediately too: the old implementation fails here.
      const result = installing.then(value => ({ value }), error => ({ error }));
      release();
      await checking;
      const installed = await result;
      assert.equal(installed.error, undefined);
      assert.equal(installed.value.state, 'installing');
      assert.equal(f.dialogs.length, 0, 'explicit install must not prompt again');
      assert.equal(launches, 1);
      await updater.installDownloaded();
      await updater.check();
      assert.equal(launches, 1, 'handoff stays exclusive until exit');
    } finally { release(); await f.restore(); }
  });
});

test('drain barrier is a safety check, not a running task or a wait notice', async () => {
  await withPlatform('win32', async () => {
    let f, launches = 0;
    const options = { prepare: { safe: false, blockers: [{ kind: 'drain-barrier', title: '正在确认没有新的任务进入' }] },
      launchHelper: async () => { launches++; }, drainTimeoutMs: 10000,
      wait: async () => {
        assert.equal(launches, 0, 'barrier must still block installation');
        assert.equal(f.dialogs.length, 0, 'an idle safety check must not claim unfinished work');
        options.prepare = { safe: true, blockers: [] };
      } };
    f = await fixture('other', options);
    try {
      await updater.check();
      assert.equal((await updater.installDownloaded()).state, 'installing');
      assert.equal(launches, 1);
    } finally { await f.restore(); }
  });
});

test('an install waiting on a failed download preserves the failure and never launches', async () => {
  await withPlatform('win32', async () => {
    let entered, release;
    const downloading = new Promise(resolve => { entered = resolve; });
    const hold = new Promise(resolve => { release = resolve; });
    const f = await fixture('other', { download: true, corruptDownload: true,
      artifactResponse: async () => { entered(); await hold; } });
    try {
      const checking = updater.check();
      await downloading;
      const installing = updater.installDownloaded();
      release();
      const checked = await checking, installed = await installing;
      assert.equal(installed.state, 'failed');
      assert.equal(installed.error, checked.error);
      assert.doesNotMatch(installed.error, /没有可安装/);
      assert.equal(f.prepareBodies.length, 0);
      assert.equal(f.scheduled.length, 0);
    } finally { release(); await f.restore(); }
  });
});

test('a late defer dialog cannot overwrite installation requested in another window', async () => {
  await withPlatform('win32', async () => {
    let entered, release, launches = 0;
    const prompted = new Promise(resolve => { entered = resolve; });
    const f = await fixture('other', { dialogResponse: () => { entered(); return new Promise(resolve => { release = resolve; }); },
      launchHelper: async () => { launches++; } });
    try {
      const checking = updater.check({ interactive: true });
      await prompted;
      assert.equal((await updater.installDownloaded()).state, 'installing');
      release({ response: 1 });
      assert.equal((await checking).state, 'installing');
      assert.equal(launches, 1);
      assert.equal(f.events.some(event => event.state === 'deferred'), false);
    } finally { release?.({ response: 1 }); await f.restore(); }
  });
});

test('one real workload plus a drain barrier shows one task and still waits for both', async () => {
  await withPlatform('win32', async () => {
    let f, launches = 0;
    const options = { local: { safe: false, blockers: [{ kind: 'runtime-cleanup', title: '执行资源回收' }] },
      prepare: { safe: false, blockers: [{ kind: 'drain-barrier' }] }, drainTimeoutMs: 10000,
      launchHelper: async () => { launches++; },
      wait: async () => {
        assert.equal(launches, 0);
        assert.match(f.dialogs[0].message, /还有 1 项/);
        assert.equal(f.states.at(-1).blockers.length, 2, 'retain all safety evidence');
        options.local = { safe: true, blockers: [] };
        options.prepare = { safe: true, blockers: [] };
      } };
    f = await fixture('other', options);
    try {
      await updater.check();
      assert.equal((await updater.installDownloaded()).state, 'installing');
      assert.equal(launches, 1);
    } finally { await f.restore(); }
  });
});

test('background check failures retain diagnostics without claiming an available version', async () => {
  const ctx = await fixture('1.2.12', { checkResponse: () => new Response('Service unavailable', { status: 503 }) });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'failed');
    assert.equal(state.interactive, false);
    assert.equal(state.targetVersion, '');
    assert.match(state.error, /更新服务暂时不可用/);
    assert.match(state.rawError, /503/, 'raw HTTP status preserved in rawError');
    assert.equal(ctx.prompts(), 0);
    const manual = await withPlatform('win32', () => updater.check({ testMode: true, interactive: true }));
    assert.equal(manual.interactive, true);
    assert.equal(ctx.prompts(), 1);
  } finally { await ctx.restore(); }
});

test('stale equal or older manifests are current even when the server asks for manual installation', async () => {
  for (const version of ['1.2.13', '1.2.14']) {
    for (const manualInstallRequired of [false, true]) {
      const ctx = await fixture('1.2.12', { manualInstallRequired });
      try {
        ctx.setCurrentVersion(version);
        const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: true }));
        assert.equal(state.state, 'current');
        assert.equal(state.targetVersion, '');
        assert.equal(state.error, '');
        assert.equal(ctx.prompts(), 0);
        assert.equal(ctx.artifactRequests.length, 0);
      } finally { await ctx.restore(); }
    }
  }
});

test('key rotation can request manual installation without trusting or downloading its installer', async () => {
  const ctx = await fixture('1.2.12', { unknownKey: true, manualInstallRequired: true });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: true }));
    assert.equal(state.state, 'manual');
    assert.equal(state.targetVersion, '1.2.13');
    assert.match(state.error, /手动安装/);
    assert.equal(ctx.artifactRequests.length, 0);
    assert.deepEqual(ctx.scheduled, []);
    assert.equal(ctx.prompts(), 0);
  } finally { await ctx.restore(); }
});

test('an empty trust store cannot enter automatic download or installation', async () => {
  const ctx = await fixture('1.2.12', { noTrust: true });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'failed');
    assert.equal(ctx.artifactRequests.length, 0);
    assert.deepEqual(ctx.scheduled, []);
    assert.equal(ctx.prompts(), 0);
  } finally { await ctx.restore(); }
});

test('an unknown signing key cannot enter automatic download or installation', async () => {
  const ctx = await fixture('1.2.12', { unknownKey: true });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'failed');
    assert.match(state.error, /签名不受信任/);
    assert.equal(state.targetVersion, '');
    assert.equal(ctx.artifactRequests.length, 0);
    assert.deepEqual(ctx.scheduled, []);
    assert.equal(ctx.prompts(), 0);
  } finally { await ctx.restore(); }
});

test('manual key rotation metadata for equal or older versions stays current without an update prompt', async () => {
  for (const current of ['1.2.13', '1.2.14']) {
    const ctx = await fixture('1.2.12', { unknownKey: true, manualInstallRequired: true });
    try {
      ctx.setCurrentVersion(current);
      const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: true }));
      assert.equal(state.state, 'current');
      assert.equal(state.targetVersion, '');
      assert.equal(state.error, '');
      assert.equal(ctx.prompts(), 0);
      assert.equal(ctx.artifactRequests.length, 0);
    } finally { await ctx.restore(); }
  }
});

test('transient artifact 503 retries preserve the signed download and finish verified', async () => {
  const waits = [];
  const ctx = await fixture('1.2.12', { download: true,
    wait: async ms => { waits.push(ms); },
    artifactResponse: (_options, attempt) => attempt < 3 ? new Response('Unavailable', { status: 503 }) : null,
  });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'downloaded');
    assert.equal(ctx.artifactRequests.length, 3);
    assert.deepEqual(waits, [1000, 2000]);
    assert.ok(!ctx.events.some(event => event.state === 'failed'));
    assert.equal((await fsp.stat(path.join(ctx.updateRoot, ctx.manifest.artifact.name))).size, ctx.manifest.artifact.size);
  } finally { await ctx.restore(); }
});

test('persistent artifact 503 retains the resumable partial and server diagnosis after bounded retries', async () => {
  const ctx = await fixture('1.2.12', { download: true, wait: async () => {},
    artifactResponse: () => new Response(JSON.stringify({ detail: 'client release artifact is missing' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }),
  });
  const partial = path.join(ctx.updateRoot, ctx.manifest.artifact.name + '.part');
  await fsp.writeFile(partial, Buffer.alloc(65536, 0x53));
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'failed');
    assert.match(state.error, /更新服务暂时不可用/);
    assert.match(state.rawError, /HTTP 503.*client release artifact is missing/, 'server diagnostics preserved in rawError');
    assert.equal(ctx.artifactRequests.length, 3);
    assert.ok(ctx.artifactRequests.every(options => options.headers.Range === 'bytes=65536-'));
    assert.equal((await fsp.stat(partial)).size, 65536);
    assert.equal(ctx.events.at(-1).state, 'failed');
    await assert.rejects(fsp.stat(path.join(ctx.updateRoot, ctx.manifest.artifact.name)), { code: 'ENOENT' });
  } finally { await ctx.restore(); }
});

test('a resumed signed artifact survives transient 503 and completes using the original Range', async () => {
  const ctx = await fixture('1.2.12', { download: true, wait: async () => {},
    artifactResponse: (_options, attempt, bytes) => attempt === 1
      ? new Response('Unavailable', { status: 503 })
      : new Response(bytes.subarray(65536), { status: 206,
        headers: { 'Content-Range': `bytes 65536-${bytes.length - 1}/${bytes.length}` } }),
  });
  await fsp.writeFile(path.join(ctx.updateRoot, ctx.manifest.artifact.name + '.part'), Buffer.alloc(65536, 0x53));
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'downloaded');
    assert.equal(ctx.artifactRequests.length, 2);
    assert.ok(ctx.artifactRequests.every(options => options.headers.Range === 'bytes=65536-'));
    const bytes = await fsp.readFile(path.join(ctx.updateRoot, ctx.manifest.artifact.name));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), ctx.manifest.artifact.sha256);
  } finally { await ctx.restore(); }
});

test('an artifact server ignoring Range restarts once from zero and still verifies the complete file', async () => {
  const ctx = await fixture('1.2.12', { download: true });
  await fsp.writeFile(path.join(ctx.updateRoot, ctx.manifest.artifact.name + '.part'), Buffer.alloc(65536, 0x53));
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'downloaded');
    assert.equal(ctx.artifactRequests.length, 2);
    assert.equal(ctx.artifactRequests[0].headers.Range, 'bytes=65536-');
    assert.equal(ctx.artifactRequests[1].headers.Range, undefined);
  } finally { await ctx.restore(); }
});

for (const rejectFull of [false, true]) {
  test('a 416 on a resumed signed artifact retries from zero once (full request fails: ' + rejectFull + ')', async () => {
    const ctx = await fixture('1.2.12', { download: true,
      artifactResponse: (_options, attempt) => attempt === 1 || rejectFull
        ? new Response('Range Not Satisfiable', { status: 416 }) : null });
    const target = path.join(ctx.updateRoot, ctx.manifest.artifact.name);
    const partial = target + '.part';
    await fsp.writeFile(partial, Buffer.alloc(65536, 0x22));
    try {
      const state = await withPlatform('win32', () => updater.check({ testMode: true }));
      assert.equal(ctx.artifactRequests.length, 2);
      assert.equal(ctx.artifactRequests[0].headers.Range, 'bytes=65536-');
      assert.equal(ctx.artifactRequests[1].headers.Range, undefined);
      await assert.rejects(fsp.stat(partial), { code: 'ENOENT' });
      if (rejectFull) {
        assert.equal(state.state, 'failed');
        assert.match(state.rawError, /HTTP 416/);
        await assert.rejects(fsp.stat(target), { code: 'ENOENT' });
      } else {
        assert.equal(state.state, 'downloaded');
        const bytes = await fsp.readFile(target);
        assert.equal(bytes.length, ctx.manifest.artifact.size);
        assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), ctx.manifest.artifact.sha256);
      }
    } finally { await ctx.restore(); }
  });
}

test('artifact authorization failures are immediate, preserve diagnostics and never launch installation', async () => {
  const waits = [];
  const ctx = await fixture('1.2.12', { download: true, wait: async ms => waits.push(ms),
    artifactResponse: () => new Response(JSON.stringify({ detail: 'Device session expired' }), { status: 403 }),
  });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'failed');
    assert.match(state.error, /更新服务拒绝了本次请求/,
      'UI shows only the friendly message, never the raw error');
    assert.match(state.rawError, /HTTP 403.*Device session expired/,
      'server diagnostics preserved in rawError');
    assert.equal(ctx.artifactRequests.length, 1);
    assert.deepEqual(waits, []);
    assert.deepEqual(ctx.scheduled, []);
  } finally { await ctx.restore(); }
});

test('a real HTTP telemetry response that stalls after its headers cannot strand a downloaded update', { timeout: 12000 }, async t => {
  const http = require('node:http');
  let disconnected = false;
  let confirmDisconnected;
  const disconnectedReceipt = new Promise(resolve => { confirmDisconnected = resolve; });
  let closing = false;
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    request.resume();response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"ok":'); // Deliberately never finish the HTTP body.
    response.on('close', () => { disconnected = true; confirmDisconnected(); });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (closing) socket.destroy();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    // Stop accepting connections before closing sockets: fetch can establish a
    // replacement connection after an abort. Also cover already queued accepts.
    closing = true;
    // Drain queued accepts from the aborted fetch before closing the listener.
    if (process.platform === 'win32') await new Promise(resolve => setTimeout(resolve, 100));
    await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Fixture HTTP server did not close')), 2000);
    server.close(error => { clearTimeout(timer); error ? reject(error) : resolve(); });
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    });
  });
  let count = 0;
  const ctx = await fixture('1.2.12', { reportResponse: (_body, options, fetch) => {
    if (++count !== 1) return null;
    return fetch('http://127.0.0.1:' + server.address().port + '/events', options);
  } });
  try {
    const start = Date.now();
    const result = await withPlatform('win32', () => updater.check({ interactive: false, testMode: true }));
    assert.equal(result.state, 'downloaded');
    assert.ok(ctx.states.some(state => state.reportPending === true), 'timeout remains visible for diagnostics');
    // Observe the actual close receipt within the original operation deadline.
    // A fixed delay races Winsock completion under concurrent native tests.
    let deadline;
    try {
      await Promise.race([disconnectedReceipt, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(Error('Stalled telemetry socket did not close')),
          Math.max(0, 8000 - (Date.now() - start)));
      })]);
    } finally { clearTimeout(deadline); }
    assert.ok(Date.now() - start < 8000, 'nonessential telemetry and socket cleanup have a bounded whole-response timeout');
    assert.equal(disconnected, true, 'abort closes the stalled response instead of leaking a request');
    assert.equal(ctx.scheduled.length, 0, 'background check does not quit or install');
  } finally { await ctx.restore(); }
});


test('automatic checks preserve a deferral for the same target version', async () => {
  const ctx = await fixture('1.2.13');
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: false }));
    assert.equal(state.state, 'deferred');
    assert.equal(state.phase, 'deferred');
    assert.equal(state.phaseProgress, null);
    assert.equal(ctx.prompts(), 0);
    assert.deepEqual(ctx.events.map((event) => event.state), ['deferred']);
    assert.equal(ctx.events[0].detail.preserved, true);
  } finally {
    await ctx.restore();
  }
});

test('waiting upgrade can stop a listed conversation and cancel waiting without quitting', async () => {
  let phase = 0, stops = 0;
  const ctx = await fixture('1.2.12', {
    local: { safe: false, blockers: [{ kind: 'conversation', ref: 'live-ref', id: 'chat-id', title: 'Long task' }] },
    promptResponse: 1, drainTimeoutMs: 10000,
    stopLocalWorkload: async ref => { assert.equal(ref, 'live-ref'); stops++; },
    wait: async () => {
      if (phase++) return;
      await assert.rejects(updater.resolveBlocker({ kind: 'conversation', id: 'forged' }));
      const stopped = await updater.resolveBlocker({ kind: 'conversation', id: 'live-ref' });
      assert.equal(stopped.state, 'waiting');
      assert.equal(stopped.phase, 'waiting');
      assert.equal(stopped.phaseProgress, null);
      assert.match(stopped.actionMessage, /已请求停止/);
      await updater.resolveBlocker({ action: 'cancel-wait' });
    },
  });
  try {
    await withPlatform('win32', async () => {
      await updater.check({ testMode: true, interactive: false });
      const state = await updater.installDownloaded();
      assert.equal(stops, 1);
      assert.equal(state.state, 'deferred');
    });
    assert.equal(ctx.drains.at(-1), false);
    assert.equal(ctx.events.at(-1).detail.reason, 'user-cancelled-wait');
  } finally { await ctx.restore(); }
});


test('后台检查静默下载：不弹窗，停在 downloaded 等用户点小标识', async () => {


  const ctx = await fixture('1.2.12');
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: false }));
    assert.equal(state.state, 'downloaded');
    assert.equal(ctx.prompts(), 0);
    assert.deepEqual(ctx.events.map((event) => event.state), [
      'downloading', 'downloaded', 'downloaded',
    ]);
  } finally {
    await ctx.restore();
  }
});

test('主动检查更新仍然给出可选择的提示', async () => {
  const ctx = await fixture('1.2.12');
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: true }));
    assert.equal(state.state, 'deferred');
    assert.equal(ctx.prompts(), 1);
    assert.match(ctx.dialogs[0].message, /1\.2\.12\s*→\s*1\.2\.13/);
  } finally {
    await ctx.restore();
  }
});


test('post-install launch reports installed and removes pending state', async () => {
  const ctx = await fixture('1.2.13');
  try {
    const attemptId = '22345678-1234-4234-8234-123456789abc';
    await fsp.writeFile(path.join(ctx.updateRoot, 'pending.json'), JSON.stringify({
      schema: 1,
      attemptId,
      targetVersion: '1.2.13',
      createdAt: new Date().toISOString(),
      installer: ctx.manifest.artifact.name,
    }));
    ctx.setCurrentVersion('1.2.13');
    await updater.confirmPending();
    assert.equal(ctx.events.at(-1).state, 'installed');
    assert.equal(ctx.states.at(-1).phase, 'installed');
    assert.equal(ctx.events.at(-1).currentVersion, '1.2.13');
    await assert.rejects(() => fsp.stat(path.join(ctx.updateRoot, 'pending.json')));
    await assert.rejects(() => fsp.stat(path.join(ctx.updateRoot, 'state.json')));
  } finally {
    await ctx.restore();
  }
});


test('post-install launch never reports success while the binary version is still old', async () => {
  const ctx = await fixture('1.2.13');
  try {
    const pending = path.join(ctx.updateRoot, 'pending.json');
    await fsp.writeFile(pending, JSON.stringify({
      schema: 1,
      attemptId: '22345678-1234-4234-8234-123456789abc',
      targetVersion: '1.2.13',
      createdAt: new Date().toISOString(),
      installer: ctx.manifest.artifact.name,
    }));
    await updater.confirmPending();
    assert.equal(ctx.events.at(-1).state, 'failed');
    assert.equal(ctx.states.at(-1).phase, 'failed');
    assert.equal(ctx.states.at(-1).phaseProgress, null);
    assert.equal(ctx.events.at(-1).currentVersion, '1.2.12');
    assert.match(ctx.events.at(-1).error, /当前仍是 1\.2\.12/);
    assert.equal(fs.existsSync(pending), true,
      'failed installs remain recoverable and must not be acknowledged as installed');
  } finally {
    await ctx.restore();
  }
});

test('streamed signed download reports measured bytes but never starts a silent installation', async () => {
  const ctx = await fixture('1.2.12', { download: true });
  try {
    const result = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(result.state, 'downloaded');
    assert.equal(result.phase, 'ready');
    assert.equal(result.receivedBytes, ctx.manifest.artifact.size);
    assert.equal(result.totalBytes, ctx.manifest.artifact.size);
    const downloads = ctx.states.filter(s => s.phase === 'downloading');
    assert.ok(downloads.some(s => s.receivedBytes > 0 && s.receivedBytes < s.totalBytes));
    assert.ok(downloads.every(s => s.phaseProgress === s.progress && s.progress < 100));
    assert.ok(ctx.states.some(s => s.phase === 'verifying' && s.phaseProgress === null));
    assert.ok(ctx.states.every(s => !('installerPath' in s) && !('manifest' in s)));
    assert.equal(ctx.prompts(), 0);
    assert.deepEqual(ctx.scheduled, []);
    assert.ok(!ctx.states.some(s => ['preparing', 'restarting', 'installed'].includes(s.phase)));
  } finally { await ctx.restore(); }
});

test('a corrupt complete download reports failure, never ready or installation completion', async () => {
  const ctx = await fixture('1.2.12', { download: true, corruptDownload: true });
  try {
    const result = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(result.state, 'failed');
    assert.equal(result.phase, 'failed');
    assert.equal(result.phaseProgress, null);
    assert.match(result.error, /摘要校验失败/);
    assert.ok(!ctx.states.some(s => ['ready', 'installed'].includes(s.phase)));
    assert.equal(fs.existsSync(path.join(ctx.updateRoot, ctx.manifest.artifact.name)), false);
    assert.deepEqual(ctx.scheduled, []);
  } finally { await ctx.restore(); }
});

test('cached verification and install handoff expose separate phases, and quit waits for acknowledgement', async () => {
  let acknowledge, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const ctx = await fixture('1.2.12', { launchHelper: async (helper, env) => {
    assert.ok(fs.existsSync(helper));
    assert.ok(env.SODUWORK_HELPER_READY.startsWith(ctx.updateRoot));
    entered(); await new Promise(resolve => { acknowledge = resolve; });
  } });
  try {
    await withPlatform('win32', async () => { await updater.check({ testMode: true }); });
    const cached = ctx.states.filter(s => s.phase === 'verifying' && s.verifiedBytes > 0);
    assert.ok(cached.some(s => s.phaseProgress > 0 && s.phaseProgress < 100));
    assert.equal(cached.at(-1).verifiedBytes, ctx.manifest.artifact.size);
    const offset = ctx.states.length;
    const installation = withPlatform('win32', () => updater.installDownloaded());
    await started;
    assert.equal(ctx.states.at(-1).phase, 'preparing');
    assert.equal(ctx.states.at(-1).phaseProgress, null);
    assert.deepEqual(ctx.scheduled, []);
    assert.ok(ctx.states.slice(offset).some(s => s.phase === 'waiting' && s.phaseProgress === null));
    assert.ok(ctx.states.slice(offset).some(s => s.phase === 'verifying' && s.phaseProgress === 100));
    acknowledge();
    const result = await installation;
    assert.equal(result.state, 'installing');
    assert.equal(result.phase, 'restarting');
    assert.equal(result.phaseProgress, null);
    assert.deepEqual(ctx.scheduled.map(s => s.ms), [100, 5000]);
    assert.ok(!ctx.states.some(s => s.phase === 'installed'));
  } finally { acknowledge?.(); await ctx.restore(); }
});

test('failed helper handoff clears stale installation progress and releases the work drain', async () => {
  const ctx = await fixture('1.2.12', { launchHelper: async () => { throw Error('fixture helper rejected'); } });
  try {
    await withPlatform('win32', async () => {
      await updater.check({ testMode: true });
      await assert.rejects(updater.installDownloaded(), /fixture helper rejected/);
    });
    assert.equal(ctx.states.at(-1).phase, 'failed');
    assert.equal(ctx.states.at(-1).phaseProgress, null);
    assert.equal(ctx.drains.at(-1), false);
    assert.deepEqual(ctx.scheduled, []);
  } finally { await ctx.restore(); }
});

test('a fresh successful check clears failed phase and byte counters from the previous attempt', async () => {
  const options = { download: true, corruptDownload: true };
  const ctx = await fixture('1.2.12', options);
  try {
    assert.equal((await withPlatform('win32', () => updater.check({ testMode: true }))).phase, 'failed');
    options.hasUpdate = false;
    const state = await withPlatform('win32', () => updater.check({ testMode: true }));
    assert.equal(state.state, 'current');
    assert.equal(state.phase, 'current');
    assert.equal(state.error, '');
    assert.equal(state.receivedBytes, 0);
    assert.equal(state.totalBytes, 0);
    assert.equal(state.verifiedBytes, 0);
  } finally { await ctx.restore(); }
});


test('macOS DMG updates wait for helper readiness and only authorize Finder during final quit', async () => {
  let ready, preparing, quits = 0, authorizations = 0;
  const started = new Promise(resolve => { preparing = resolve; });
  const ctx = await fixture('1.2.12', {
    platform: 'darwin', arch: 'arm64',
    appBundleName: 'SoduWork Test Copy.app',
    quit: () => { quits++; },
    shell: { openPath: async () => assert.fail('Finder must open from the detached helper') },
    prepareMacHandoff: async ({ installer, bundlePath, targetBundlePath, root }) => {
      assert.equal(installer, path.join(ctx.updateRoot, ctx.manifest.artifact.name));
      assert.equal(bundlePath, path.join(ctx.root, 'SoduWork Test Copy.app'));
      assert.equal(targetBundlePath, path.resolve('/Applications/SoduWork.app'));
      assert.equal(root, ctx.updateRoot);
      preparing();
      await new Promise(resolve => { ready = resolve; });
      return {
        commit: () => { authorizations++; },
        cancel: () => assert.fail('successful quit must not cancel'),
        resultPath: path.join(root, 'macos-handoff-ABC123', 'result.json'),
      };
    },
  });
  try {
    await withPlatform('darwin', async () => {
      const checked = await updater.check({ testMode: true, interactive: true });
      assert.equal(checked.macDmg, true);
      assert.equal(checked.state, 'deferred');
      assert.deepEqual(ctx.dialogs.at(-1).buttons, ['退出并打开安装包', '稍后提醒']);
      assert.match(ctx.dialogs.at(-1).detail, /Finder.*选择“替换”/);
      assert.deepEqual(ctx.scheduled, []);
      const installation = updater.installDownloaded();
      await started;
      const duplicate = updater.installDownloaded();
      assert.deepEqual(ctx.scheduled, []);
      ready();
      const state = await installation;
      assert.equal((await duplicate).state, 'installing');
      assert.equal(state.phase, 'restarting');
      assert.equal(ctx.events.at(-1).state, 'installing');
      assert.equal(authorizations, 0);
      const pending = JSON.parse(await fsp.readFile(path.join(ctx.updateRoot, 'pending.json'), 'utf8'));
      assert.equal(pending.macDmg.handoffId, 'macos-handoff-ABC123');
      assert.equal(pending.targetVersion, '1.2.13');
      ctx.scheduled.find(timer => timer.ms === 100).fn();
      assert.equal(quits, 1);
      assert.equal(authorizations, 0);
      assert.deepEqual(ctx.updateQuits, [true]);
      ctx.app.emit('quit');
      ctx.app.emit('quit');
      assert.equal(authorizations, 1);
      assert.equal(ctx.events.some(event => event.state === 'installed'), false);

      ctx.setCurrentVersion('1.2.13');
      ctx.setAppPath(path.resolve('/Volumes/SoduWork/SoduWork.app/Contents/Resources/app.asar'));
      await updater.confirmPending();
      assert.equal(ctx.events.at(-1).state, 'failed');
      assert.ok(fs.existsSync(path.join(ctx.updateRoot, 'pending.json')));
      ctx.setAppPath(path.resolve('/Applications/SoduWork.app/Contents/Resources/app.asar'));
      await updater.confirmPending();
      assert.equal(ctx.events.at(-1).state, 'installed');
      assert.equal(fs.existsSync(path.join(ctx.updateRoot, 'pending.json')), false);
    });
  } finally { ready?.(); await ctx.restore(); }
});

test('a macOS quit without before-quit cancels the handoff and lets the cached DMG be retried', async () => {
  let cancels = 0;
  const ctx = await fixture('1.2.12', {
    platform: 'darwin', arch: 'arm64', quit() {},
    prepareMacHandoff: async ({ root }) => ({
      cancel: () => { cancels++; },
      commit: () => assert.fail('an expired update cannot open Finder'),
      resultPath: path.join(root, 'macos-handoff-ABC123', 'result.json'),
    }),
  });
  try {
    await withPlatform('darwin', async () => {
      await updater.check({ testMode: true });
      await updater.installDownloaded();
      ctx.scheduled.find(timer => timer.ms === 100).fn();
      const state = await ctx.scheduled.find(timer => timer.ms > 100).fn();
      ctx.app.emit('quit');
      assert.equal(state.state, 'deferred');
      assert.equal(state.macDmg, true);
      assert.equal(state.restartRequired, false);
      assert.equal(ctx.app.listenerCount('before-quit'), 0);
      assert.equal(cancels, 1);
      assert.equal(ctx.drains.at(-1), false);
      assert.deepEqual(ctx.updateQuits, [true, false]);
      assert.equal(ctx.events.at(-1).state, 'failed');
      assert.ok(fs.existsSync(path.join(ctx.updateRoot, ctx.manifest.artifact.name)));
    });
  } finally { await ctx.restore(); }
});

test('a macOS timeout after before-quit blocks new work and update retries until a full restart', async () => {
  const workloads = require('../main/update-workloads');
  let cancels = 0, commits = 0;
  const ctx = await fixture('1.2.12', {
    platform: 'darwin', arch: 'arm64', setLocalDrain: workloads.setDraining,
    quit() { ctx.app.emit('before-quit'); ctx.app.emit('before-quit'); },
    prepareMacHandoff: async ({ root }) => ({
      cancel: () => { cancels++; }, commit: () => { commits++; },
      resultPath: path.join(root, 'macos-handoff-ABC123', 'result.json'),
    }),
  });
  try {
    await withPlatform('darwin', async () => {
      await updater.check();
      await updater.installDownloaded();
      ctx.scheduled.find(timer => timer.ms === 100).fn();
      const failed = await ctx.scheduled.find(timer => timer.ms === 45000).fn();
      assert.equal(failed.state, 'failed');
      assert.equal(failed.restartRequired, true);
      assert.match(failed.error, /部分服务已停止.*完全退出/);
      assert.equal(ctx.dialogs.at(-1).detail, failed.error);
      assert.equal(ctx.events.at(-1).detail.macDmgHandoff, 'quit-timeout');
      assert.equal(workloads.guard().ok, false);
      assert.equal(workloads.guard().reason, failed.error);
      assert.equal((await updater.check()).error, failed.error);
      assert.equal((await updater.installDownloaded()).error, failed.error);
      await updater.confirmPending();
      assert.equal(ctx.states.at(-1).error, failed.error);
      assert.equal(ctx.checkRequests.length, 1);
      assert.equal(ctx.prepareBodies.length, 1);
      ctx.app.emit('quit');
      assert.equal(cancels, 1);
      assert.equal(commits, 0);
      assert.deepEqual(ctx.updateQuits, [true, false]);
    });
  } finally { workloads.setDraining(false); await ctx.restore(); }
});

test('a pending attachment delays the macOS handoff and an uncertain receipt defers the update', async () => {
  const workloads = require('../main/update-workloads');
  for (const accepted of [true, false]) {
    let settle, handoffs = 0;
    workloads.trackAttachment(new Promise(resolve => { settle = resolve; }));
    const ctx = await fixture('1.2.12', {
      platform: 'darwin', arch: 'arm64', drainTimeoutMs: 5000,
      setLocalDrain: workloads.setDraining, localWorkloads: () => workloads.snapshot(),
      wait: async () => {
        assert.equal(handoffs, 0);
        assert.equal(ctx.prepareBodies[0].blockers[0].kind, 'app-attachment');
        assert.equal(workloads.guard().ok, false);
        settle(accepted ? { accepted } : { ok: false, uncertain: true });
      },
      prepareMacHandoff: async ({ root }) => {
        handoffs++;
        return { commit() {}, cancel() {}, resultPath: path.join(root, 'macos-handoff-ABC123', 'result.json') };
      },
    });
    try {
      await withPlatform('darwin', async () => {
        await updater.check();
        const result = await updater.installDownloaded();
        assert.equal(handoffs, accepted ? 1 : 0);
        if (accepted) {
          assert.equal(result.state, 'installing');
          assert.equal(ctx.prepareBodies.length, 2);
          assert.equal(workloads.guard().ok, false);
        } else {
          assert.equal(result.state, 'deferred');
          assert.match(result.error, /即用附件/);
          assert.equal(workloads.guard().ok, true);
          assert.equal(workloads.snapshot().safe, true);
          assert.equal(ctx.events.at(-1).state, 'deferred');
          assert.deepEqual(ctx.scheduled, []);
        }
      });
    } finally { settle({}); workloads.setDraining(false); await ctx.restore(); }
  }
});

test('a Hub refusal before or after preparing a deferred DMG requires a new check and never quits', async () => {
  for (const stage of ['prepare', 'installing']) for (const code of [409, 410]) {
    let cancels = 0, handoffs = 0;
    const detail = code === 409 ? '该客户端版本已停用，请重新检查更新' : 'This release has been withdrawn';
    const refused = () => new Response(JSON.stringify({ detail }), { status: code });
    const options = {
      platform: 'darwin', arch: 'arm64',
      prepareResponse: stage === 'prepare' ? refused : null,
      reportResponse: event => event.state === 'installing' ? refused() : null,
      prepareMacHandoff: async ({ root }) => {
        handoffs++;
        return { cancel: () => { cancels++; }, commit: () => assert.fail('no authorization'),
          resultPath: path.join(root, 'macos-handoff-ABC123', 'result.json') };
      },
    };
    const ctx = await fixture('1.2.13', options);
    try {
      await withPlatform('darwin', async () => {
        const status = await updater.check();
        assert.equal(status.state, 'deferred');
        const file = path.join(ctx.updateRoot, 'pending.json');
        if (stage === 'prepare') await fsp.writeFile(file, JSON.stringify({
          attemptId: status.attemptId, targetVersion: status.targetVersion, macDmg: {},
        }));
        const result = await updater.installDownloaded();
        assert.equal(result.state, 'failed');
        assert.equal(result.error, detail);
        assert.equal(ctx.drains.at(-1), false);
        assert.deepEqual(ctx.scheduled, []);
        assert.deepEqual(ctx.updateQuits, []);
        assert.equal(ctx.app.listenerCount('quit'), 0);
        assert.equal(handoffs, stage === 'prepare' ? 0 : 1);
        assert.equal(cancels, handoffs);
        assert.equal(fs.existsSync(file), false);
        assert.equal(fs.existsSync(path.join(ctx.updateRoot, ctx.manifest.artifact.name)), true);
        assert.equal((await updater.installDownloaded()).state, 'failed');
        assert.equal(ctx.prepareBodies.length, 1);
        options.hasUpdate = false;
        assert.equal((await updater.check()).state, 'current');
        assert.equal(ctx.checkRequests.length, 2);
      });
    } finally { await ctx.restore(); }
  }
});

test('a macOS handoff failure keeps SoduWork open and reuses the cache; Finder failure survives restart', async () => {
  let prepares = 0;
  const options = {
    platform: 'darwin', arch: 'arm64',
    prepareMacHandoff: async ({ root }) => {
      if (!prepares++) throw Error('fixture not ready');
      const directory = path.join(root, 'macos-handoff-ABC123');
      await fsp.mkdir(directory);
      return { cancel() {}, commit() {}, resultPath: path.join(directory, 'result.json') };
    },
  };
  const ctx = await fixture('1.2.12', options);
  try {
    await withPlatform('darwin', async () => {
      await updater.check({ testMode: true });
      const failed = await updater.installDownloaded();
      assert.equal(failed.state, 'deferred');
      assert.match(failed.error, /准备打开安装包/);
      assert.equal(failed.restartRequired, false);
      assert.deepEqual(ctx.scheduled, []);
      assert.equal(ctx.drains.at(-1), false);
      assert.equal(ctx.events.at(-1).state, 'failed');
      await updater.installDownloaded();
      const dir = path.join(ctx.updateRoot, 'macos-handoff-ABC123');
      await fsp.writeFile(path.join(dir, 'result.json'), JSON.stringify({ status: 'open-failed', revealed: true }));
      await updater.confirmPending();
      assert.equal(ctx.states.at(-1).state, 'deferred');
      assert.equal(ctx.states.at(-1).error, '无法打开安装包，可重新尝试。');
      options.checkResponse = () => { throw Error('fetch failed'); };
      const afterCheck = await updater.check({ testMode: true });
      assert.equal(afterCheck.state, 'deferred');
      assert.equal(afterCheck.macDmg, true);
      assert.deepEqual(ctx.artifactRequests, []);
    });
  } finally { await ctx.restore(); }
});

test('legacy macOS DMG receipts require the target version to launch from Applications', async () => {
  const ctx = await fixture('1.2.12', { platform: 'darwin', arch: 'arm64' });
  const pendingPath = path.join(ctx.updateRoot, 'pending.json');
  const installedApp = path.resolve('/Applications/SoduWork.app/Contents/Resources/app.asar');
  const pending = {
    schema: 1,
    attemptId: '22345678-1234-4234-8234-123456789abc',
    targetVersion: '1.2.13',
    createdAt: new Date().toISOString(),
    installer: ctx.manifest.artifact.name,
  };
  try {
    await fsp.writeFile(pendingPath, JSON.stringify(pending), 'utf8');
    await withPlatform('darwin', async () => {
      ctx.setAppPath(installedApp);
      await updater.confirmPending();
      assert.equal(ctx.events.at(-1).state, 'failed', 'the old installed binary is still running');
      assert.equal(ctx.states.at(-1).state, 'failed', 'legacy receipt has no trusted manifest to resume');
      assert.deepEqual(JSON.parse(await fsp.readFile(pendingPath, 'utf8')), pending);

      ctx.setCurrentVersion(pending.targetVersion);
      ctx.setAppPath(path.resolve('/Volumes/SoduWork/SoduWork.app/Contents/Resources/app.asar'));
      await updater.confirmPending();
      assert.equal(ctx.events.at(-1).state, 'failed', 'launching the target from the DMG leaves replacement incomplete');
      assert.equal(ctx.states.at(-1).macDmg, true);
      assert.deepEqual(JSON.parse(await fsp.readFile(pendingPath, 'utf8')), pending);

      ctx.setAppPath(installedApp);
      await updater.confirmPending();
      assert.deepEqual(ctx.events.map(event => event.state), ['failed', 'failed', 'installed']);
      await assert.rejects(fsp.stat(pendingPath), { code: 'ENOENT' });
    });
  } finally { await ctx.restore(); }
});

test('legacy macOS ZIP receipts retain version-based confirmation', async () => {
  const ctx = await fixture('1.2.12', { platform: 'darwin', arch: 'arm64',
    artifactName: 'SoduWork-1.2.13-mac-arm64.zip' });
  const pendingPath = path.join(ctx.updateRoot, 'pending.json');
  try {
    await fsp.writeFile(pendingPath, JSON.stringify({
      schema: 1,
      attemptId: '22345678-1234-4234-8234-123456789abc',
      targetVersion: '1.2.13',
      createdAt: new Date().toISOString(),
      installer: ctx.manifest.artifact.name,
    }), 'utf8');
    ctx.setCurrentVersion('1.2.13');
    ctx.setAppPath(path.join(ctx.root, 'SoduWork.app', 'Contents', 'Resources', 'app.asar'));
    await withPlatform('darwin', () => updater.confirmPending());
    assert.equal(ctx.events.at(-1).state, 'installed');
    await assert.rejects(fsp.stat(pendingPath), { code: 'ENOENT' });
  } finally { await ctx.restore(); }
});

test('macOS ZIP updates continue to open manually and report deferred', { timeout: 12000 }, async () => {
  const opens = [];
  const ctx = await fixture('1.2.12', {
    platform: 'darwin', arch: 'arm64',
    artifactName: 'SoduWork-1.2.13-mac-arm64.zip',
    shell: { openPath: async (target) => { opens.push(target); return ''; } },
  });
  try {
    await withPlatform('darwin', async () => {
      await updater.check({ testMode: true });
      const result = await updater.installDownloaded();
      assert.equal(result.state, 'deferred');
    });
    assert.equal(opens.length, 1);
    assert.ok(opens[0].endsWith('SoduWork-1.2.13-mac-arm64.zip'));
    assert.equal(ctx.events.at(-1).state, 'deferred');
    assert.equal(ctx.events.at(-1).detail.manualInstall, true);
    assert.ok(!ctx.events.some((event) => event.state === 'installing'));
    assert.deepEqual(ctx.scheduled, []);
    const pending = JSON.parse(await fsp.readFile(
      path.join(ctx.updateRoot, 'pending.json'), 'utf8'));
    assert.equal(pending.targetVersion, '1.2.13');
  } finally { await ctx.restore(); }
});

test('a failed manual installer launch reports failure and drops the pending marker', { timeout: 12000 }, async () => {
  const packageProbes = [];
  const ctx = await fixture('1.2.12', {
    platform: 'linux', arch: 'x64',
    linuxExec: async (file, args) => {
      packageProbes.push({ file, args });
      return { error: { code: 'ENOENT' } };
    },
    shell: { openPath: async () => 'boom' },
  });
  try {
    await withPlatform('linux', async () => {
      await updater.check({ testMode: true });
      await assert.rejects(updater.installDownloaded(), /无法打开安装包/);
    });
    const binary = await fsp.realpath(process.execPath);
    assert.deepEqual(packageProbes, [
      { file: 'dpkg-query', args: ['-S', '--', binary.replace(/[\\*?[]/g, '\\$&')] },
      { file: 'rpm', args: ['-qf', '--qf', '%{NAME}\\n', '--', binary] },
    ], 'package ownership queries must use the isolated executor');
    assert.equal(ctx.events.at(-1).state, 'failed');
    assert.ok(!ctx.events.some((event) => event.state === 'deferred'));
    await assert.rejects(() => fsp.stat(path.join(ctx.updateRoot, 'pending.json')));
  } finally { await ctx.restore(); }
});

test('installation waits for workloads and safely defers instead of quitting', async () => {
  const ctx = await fixture('1.2.12', {
    promptResponse: 0,
    prepare: {
      safe: false, retryAfterMs: 1,
      blockers: [{ kind: 'runner-session', title: '正在执行的任务' }],
    },
    local: {
      safe: false,
      blockers: [{ kind: 'local-conversation', title: '本机直接会话' }],
    },
    drainTimeoutMs: 5,
    wait: () => new Promise((resolve) => setImmediate(resolve)),
  });
  try {
    const state = await withPlatform('win32', () => updater.check({ testMode: true, interactive: true }));
    assert.equal(state.state, 'deferred');
    assert.match(state.error, /没有中断任何任务/);
    assert.equal(ctx.drains[0], true);
    assert.equal(ctx.drains.at(-1), false);
    assert.equal(ctx.events.at(-1).state, 'deferred');
    assert.equal(ctx.events.at(-1).detail.reason, 'workloads-still-running');
    assert.equal(ctx.prepareBodies[0].blockers[0].title, '本机直接会话');
  } finally {
    await ctx.restore();
  }
});

/* Linux managed updates use pkexec and package managers within the shared update state machine. */

function fakeLinuxExec(over = {}) {
  const calls = [];
  const exec = async (file, args, options) => {
    calls.push({ file, args, options });
    if (file === 'dpkg-query') return { error: null,
      // Match the updater's native async realpath, including Windows temp casing.
      stdout: args[0] === '-S' ? 'soduwork:amd64: ' + await fsp.realpath(process.execPath) : 'install ok installed', stderr: '' };
    if (file === 'rpm') return { error: { code: 'ENOENT' } };
    if (file === 'which') return { error: null, stdout: '/usr/bin/' + args[0] + '\n', stderr: '' };
    if (file === '/usr/bin/pkexec') {
      if (over.pkexec) return over.pkexec(args);
      return { error: null, stdout: '', stderr: '' };
    }
    throw new Error('unexpected exec: ' + file);
  };
  exec.calls = calls;
  return exec;
}

for (const platform of ['win32', 'linux', 'darwin']) {
  test(platform + ' managed installation requires a positive Hub acknowledgement, with a reusable cache', async () => {
    const disabled = '该客户端版本已停用，请重新检查更新';
    for (const failure of ['disabled', 'unavailable', 'timeout', 'malformed', 'negative']) {
      let launches = 0, cancels = 0, commits = 0, opens = 0, deny = true;
      const linuxExec = fakeLinuxExec();
      const ctx = await fixture('1.2.12', {
        platform, arch: platform === 'darwin' ? 'arm64' : 'x64',
        artifactName: platform === 'linux' ? 'SoduWork-1.2.13-linux-x64.deb' : undefined,
        linuxExec,
        launchHelper: async () => { launches++; },
        shell: { openPath: async () => { opens++; return ''; } },
        prepareMacHandoff: async ({ root }) => ({
          cancel: () => { cancels++; }, commit: () => { commits++; },
          resultPath: path.join(root, 'macos-handoff-ABC123', 'result.json'),
        }),
        reportResponse(event) {
          if (event.state !== 'installing' || !deny) return null;
          if (failure === 'disabled') return new Response(JSON.stringify({ detail: disabled }), { status: 409 });
          if (failure === 'unavailable') return new Response('Gateway unavailable', { status: 503 });
          if (failure === 'timeout') throw Object.assign(Error('deadline exceeded'), { name: 'AbortError' });
          if (failure === 'malformed') return new Response('<html>Sign in</html>');
          return new Response(JSON.stringify({ ok: false }));
        },
      });
      try {
        await withPlatform(platform, async () => {
          await updater.check();
          const state = await updater.installDownloaded();
          assert.equal(state.state, 'failed', failure);
          assert.equal(state.error, failure === 'disabled' ? disabled : '更新服务未确认安装。安装包已保留，请重新检查更新。');
          assert.equal(ctx.events.at(-1).state, 'failed');
          assert.equal(ctx.drains.at(-1), false);
          assert.equal(fs.existsSync(path.join(ctx.updateRoot, 'pending.json')), false);
          assert.equal(fs.existsSync(path.join(ctx.updateRoot, 'install-update.vbs')), false);
          assert.equal(fs.existsSync(path.join(ctx.updateRoot, ctx.manifest.artifact.name)), true);
          assert.equal(launches + commits + opens, 0);
          assert.equal(cancels, platform === 'darwin' ? 1 : 0);
          assert.equal(linuxExec.calls.some(c => c.file === '/usr/bin/pkexec'), false);
          assert.deepEqual(ctx.scheduled, []);
          assert.deepEqual(ctx.relaunches, []);
          assert.deepEqual(ctx.updateQuits, []);
          assert.equal(ctx.app.listenerCount('quit'), 0);
          deny = false;
          assert.equal((await updater.check()).state, 'downloaded');
          assert.equal((await updater.installDownloaded()).state, 'installing');
          assert.deepEqual(ctx.artifactRequests, []);
        });
      } finally { await ctx.restore(); }
    }
  });
}

test('linux deb 更新走与 Windows 相同的静默升级链路（pkexec+apt-get）', { timeout: 12000 }, async () => {
  const linuxExec = fakeLinuxExec();
  const ctx = await fixture('1.2.12', {
    platform: 'linux', arch: 'x64',
    artifactName: 'SoduWork-1.2.13-linux-x64.deb',
    linuxExec,
  });
  try {
    await withPlatform('linux', async () => {
      await updater.check({ testMode: true });
      const result = await updater.installDownloaded();
      assert.equal(result.state, 'installing');
      assert.equal(result.phase, 'restarting');
      assert.equal(ctx.drains.at(-1), true, 'managed installation holds the gate through restart');
    });
    assert.deepEqual(ctx.scheduled.map(s => s.ms), [100, 5000]);
    assert.deepEqual(ctx.relaunches, [{ execPath: process.execPath, args: [] }]);
    const pkexec = linuxExec.calls.find(c => c.file === '/usr/bin/pkexec');
    assert.ok(pkexec, 'pkexec must be invoked for the system install');
    assert.deepEqual(pkexec.args.slice(0, 9), ['/usr/bin/apt-get', '-y', '--no-remove', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'install', '--']);
    assert.ok(pkexec.args[9].endsWith('SoduWork-1.2.13-linux-x64.deb'));
    assert.ok(ctx.states.some(s => s.phase === 'preparing'));
    assert.ok(ctx.events.some(e => e.state === 'installing'));
    assert.ok(!ctx.events.some(e => e.state === 'failed'));
    const pending = JSON.parse(await fsp.readFile(
      path.join(ctx.updateRoot, 'pending.json'), 'utf8'));
    assert.equal(pending.targetVersion, '1.2.13');
    assert.ok(!ctx.events.some(e => e.detail && e.detail.manualInstall));
  } finally { await ctx.restore(); }
});

test('linux 授权被拒时不静默回落人工链路，报告 failed 并清 pending', { timeout: 12000 }, async () => {
  const opens = [];
  const linuxExec = fakeLinuxExec({ pkexec: () => ({
    error: Object.assign(new Error('pkexec dismissed'), { code: 126 }),
    stdout: '', stderr: '',
  }) });
  const ctx = await fixture('1.2.12', {
    platform: 'linux', arch: 'x64',
    artifactName: 'SoduWork-1.2.13-linux-x64.deb',
    linuxExec,
    shell: { openPath: async (target) => { opens.push(target); return ''; } },
  });
  try {
    await withPlatform('linux', async () => {
      await updater.check({ testMode: true });
      await assert.rejects(updater.installDownloaded(), /未获得系统授权/);
    });
    assert.equal(ctx.events.at(-1).state, 'failed');
    assert.deepEqual(ctx.scheduled, []);
    await assert.rejects(() => fsp.stat(path.join(ctx.updateRoot, 'pending.json')));
    assert.equal(opens.length, 0, 'cancelled auth must not silently reopen the installer');
  } finally { await ctx.restore(); }
});

test('linux 无 pkexec 或包管理器未登记时回落人工安装链路', { timeout: 12000 }, async () => {
  const opens = [];
  for (const over of [{ pkexec: () => { throw Object.assign(new Error('no pkexec'), { code: 'ENOENT' }); } }]) {
    const linuxExec = fakeLinuxExec(over);
    const ctx = await fixture('1.2.12', {
      platform: 'linux', arch: 'x64',
      artifactName: 'SoduWork-1.2.13-linux-x64.deb',
      linuxExec,
      shell: { openPath: async (target) => { opens.push(target); return ''; } },
    });
    try {
      await withPlatform('linux', async () => {
        await updater.check({ testMode: true });
        const result = await updater.installDownloaded();
        assert.equal(result.state, 'deferred');
      });
      assert.equal(opens.length, 1);
      assert.ok(opens[0].endsWith('SoduWork-1.2.13-linux-x64.deb'));
      assert.equal(ctx.events.at(-1).detail.manualInstall, true);
      assert.deepEqual(ctx.drains, [true, false], 'manual handoff releases the local work gate');
      assert.equal(ctx.prompts(), 0, 'Linux handoff leaves the parent window interactive');
    } finally { await ctx.restore(); }
  }
  /* A portable installation can run on a system without either package manager. */
  const quietExec = async (file) => {
    assert.ok(['rpm', 'dpkg-query'].includes(file));
    return { error: { code: 'ENOENT' } };
  };
  const ctx = await fixture('1.2.12', {
    platform: 'linux', arch: 'x64',
    artifactName: 'SoduWork-1.2.13-linux-x64.tar.gz',
    linuxExec: quietExec,
    shell: { openPath: async (target) => { opens.push(target); return ''; } },
  });
  try {
    await withPlatform('linux', async () => {
      await updater.check({ testMode: true });
      const result = await updater.installDownloaded();
      assert.equal(result.state, 'deferred');
    });
    assert.equal(opens.length, 2);
    assert.deepEqual(ctx.drains, [true, false]);
    await fsp.unlink(path.join(ctx.updateRoot, ctx.manifest.artifact.name));
    const start = ctx.states.length;
    await withPlatform('linux', () => updater.check({ testMode: true }));
    const download = ctx.states.slice(start).filter(s => s.state === 'downloading');
    assert.ok(download.length > 0);
    assert.ok(download.every(s => !s.actionMessage), 'a fresh download must not claim the previous installer is open');
    assert.equal(ctx.drains.at(-1), false);
  } finally { await ctx.restore(); }
});

test('managed macOS installation requires explicit consent and a second safety check, then acknowledges startup offline', async () => {
  const logged = [];
  const desktop = Promise.withResolvers();
  let commits = 0, quits = 0;
  const ctx = await fixture('other', {
    platform: 'darwin', arch: 'arm64', macCanReplace: () => true, macEvent: value => logged.push(value),
    macLaunch: { pageReady: desktop.promise, releaseSchedules() {} },
    quit: () => { quits++; ctx.app.emit('before-quit'); ctx.app.emit('quit'); },
    prepareMacHandoff: async ({ update, root, recheck }) => {
      assert.deepEqual(update, { arch: 'arm64', sha256: ctx.manifest.artifact.sha256,
        version: '1.2.13', currentVersion: '1.2.12' });
      assert.equal(await recheck(), true);
      const directory = path.join(root, 'macos-handoff-ABC123');
      await fsp.mkdir(directory);
      return { resultPath: path.join(directory, 'result.json'), cancel: assert.fail, commit: () => { commits++; } };
    },
    reportResponse: body => {
      if (body.state === 'installed') throw Error('offline');
    },
  });
  try {
    await withPlatform('darwin', async () => {
      const background = await updater.check();
      assert.equal(background.macAutoInstall, true);
      assert.equal(ctx.prompts(), 0);
      assert.equal(quits, 0);
      await updater.check({ interactive: true });
      assert.deepEqual(ctx.dialogs.at(-1).buttons, ['重启并安装', '稍后提醒']);
      assert.match(ctx.dialogs.at(-1).detail, /选择「重启并安装」后.*自动更新/);
      assert.equal(ctx.prepareBodies.length, 0);
      const next = await updater.installDownloaded();
      assert.equal(next.phase, 'restarting');
      assert.equal(ctx.prepareBodies.length, 2);
      assert.equal(commits, 0);
      ctx.scheduled.find(timer => timer.ms === 100).fn();
      assert.equal(quits, 1);
      assert.equal(commits, 1);
      assert.deepEqual(logged, ['staging', 'ready', 'hub-confirmed', 'committed']);
      const ack = path.join(ctx.updateRoot, 'macos-handoff-ABC123', 'launched');
      ctx.setCurrentVersion(ctx.manifest.version);
      ctx.setAppPath(path.resolve('/Volumes/Update/SoduWork.app/Contents/Resources/app.asar'));
      await updater.confirmPending();
      assert.equal(fs.existsSync(ack), false);
      ctx.setAppPath(path.resolve('/Applications/SoduWork.app/Contents/Resources/app.asar'));
      assert.ok(updater.macLaunchGate(ctx.app));
      const pending = updater.confirmPending();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(fs.existsSync(ack), false, 'keep the backup until the workspace is ready');
      desktop.resolve();
      await pending;
      assert.equal(fs.existsSync(ack), true);
      assert.equal(logged.at(-1), 'launched');
      assert.equal(ctx.events.at(-1).state, 'installed');
      assert.equal(fs.existsSync(path.join(ctx.updateRoot, 'pending.json')), true);
    });
  } finally { await ctx.restore(); }
});

test('a busy startup receipt and a failed launch marker keep schedule identity intact until retry', async t => {
  await withPlatform('darwin', async () => {
    const startup = Promise.withResolvers();
    const gate = updater.macLaunchGate({ isPackaged: true });
    let released = false, reads = 0;
    gate.schedulesReady.then(() => { released = true; });
    const ctx = await fixture('other', { platform: 'darwin', macLaunch: gate,
      startup: startup.promise, currentVersion: '1.2.13', wait: async () => {} });
    try {
      ctx.setAppPath(path.resolve('/Applications/SoduWork.app/Contents/Resources/app.asar'));
      const handoffId = 'macos-handoff-XYZ123';
      const file = path.join(ctx.updateRoot, 'pending.json');
      const marker = path.join(ctx.updateRoot, handoffId, 'launched');
      await fsp.writeFile(file, JSON.stringify({ attemptId: 'test', targetVersion: '1.2.13',
        macDmg: { handoffId, automatic: true, bundleName: 'SoduWork.app' } }));
      await fsp.mkdir(marker, { recursive: true });
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (name, ...args) => {
        if (name === file && !reads++) throw Object.assign(new Error('Busy profile'), { code: 'EBUSY' });
        return read(name, ...args);
      });
      startup.resolve();
      const confirmation = updater.confirmPending();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reads, 2);
      assert.equal(released, false);
      gate.resolve();
      await assert.rejects(confirmation, { code: 'EEXIST' });
      assert.equal(released, false, 'the helper can still roll back');
      assert.equal(ctx.events.length, 0);
      await fsp.rmdir(marker);
      await updater.confirmPending();
      assert.equal((await fsp.lstat(marker)).isFile(), true);
      assert.equal(released, true);
      assert.equal(ctx.events.at(-1).state, 'installed');
    } finally { await ctx.restore(); }
  });
});

for (const reason of ['manualFallback', 'invalidPackage', 'late-work']) {
  test('macOS preparation stays open and releases the drain on ' + reason, async () => {
    let staged = false;
    const ctx = await fixture('other', {
      platform: 'darwin', arch: 'arm64', macCanReplace: () => true,
      localWorkloads: () => staged ? { safe: false, deferReason: 'pending receipt' } : { safe: true, blockers: [] },
      prepareMacHandoff: async ({ recheck }) => {
        staged = true;
        if (reason !== 'late-work') throw Object.assign(new Error('fixture'), { [reason]: true });
        assert.equal(await recheck(), false);
        return null;
      },
    });
    try {
      await withPlatform('darwin', async () => {
        await updater.check();
        const result = await updater.installDownloaded();
        assert.equal(result.state, reason === 'invalidPackage' ? 'failed' : 'deferred');
        assert.equal(result.macAutoInstall, reason === 'late-work');
        assert.equal(ctx.drains.at(-1), false);
        assert.deepEqual(ctx.scheduled, []);
        assert.ok(!ctx.events.some(event => event.state === 'installing'));
        assert.equal(fs.existsSync(path.join(ctx.updateRoot, 'pending.json')), false);
        if (reason === 'manualFallback') assert.match(result.error, /手动替换/);
        if (reason === 'invalidPackage') assert.match(result.error, /验证失败/);
      });
    } finally { await ctx.restore(); }
  });
}

test('a macOS rollback is reported as a failed attempt, with manual recovery from the verified cache', async () => {
  const ctx = await fixture('other', { platform: 'darwin', arch: 'arm64', macCanReplace: () => true });
  try {
    await withPlatform('darwin', async () => {
      const status = await updater.check();
      const handoffId = 'macos-handoff-XYZ321';
      await fsp.mkdir(path.join(ctx.updateRoot, handoffId));
      await fsp.writeFile(path.join(ctx.updateRoot, handoffId, 'result.json'), JSON.stringify({
        status: 'rolled-back', revealed: false,
      }));
      await fsp.writeFile(path.join(ctx.updateRoot, 'pending.json'), JSON.stringify({
        attemptId: status.attemptId, targetVersion: ctx.manifest.version, installer: ctx.manifest.artifact.name,
        macDmg: { handoffId, automatic: true, bundleName: 'SoduWork.app', manifest: ctx.manifest },
      }));
      await updater.confirmPending();
      assert.equal(ctx.events.at(-1).detail.macDmgHandoff, 'rolled-back');
      assert.equal(ctx.events.at(-1).state, 'failed');
      assert.equal(ctx.states.at(-1).macAutoInstall, false);
      assert.equal(ctx.states.at(-1).state, 'deferred');
      assert.match(ctx.states.at(-1).error, /已恢复旧版本/);
    });
  } finally { await ctx.restore(); }
});
