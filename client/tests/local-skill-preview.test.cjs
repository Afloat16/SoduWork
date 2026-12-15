'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { create } = require('../main/conversation/local-skill-preview.cjs');
const { MAX_BYTES } = require('../main/conversation/metadata-snapshot.cjs');
const { setRequestAdmission } = require('../main/device-auth-request');

const name = 'sample-checklist';
const sourceKey = 'pi';
const description = 'Check the status of a sample';
const content = `---\nname: ${name}\ndescription: ${description}\n---\n核对步骤 🔎\n`;
const unavailable = { ok: false, code: 'LOCAL_SKILL_UNAVAILABLE' };
const changed = { ok: false, code: 'LOCAL_SKILL_CHANGED' };

function account(uid = 'fixture-user', hub = 'https://fixture.invalid') {
  const now = Math.floor(Date.now() / 1000);
  const clientId = 'fixture-device';
  const claims = { uid, typ: 'device', cid: clientId, iat: now, exp: now + 3600 };
  return { hub, clientId, session: Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + '0'.repeat(64) };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-local-preview-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const pi = path.join(root, '.pi', 'agent', 'skills');
  const agents = path.join(root, '.agents', 'skills');
  const app = { getPath: () => profile };
  const identity = account();
  const row = { name, sourceKey, description, scope: 'local', localOnly: true };
  const page = pathToFileURL(path.resolve(__dirname, '../desk.html')).href;
  const frame = { url: page };
  const event = { sender: { getURL: () => page, isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
  let policyReads = 0;
  function handler(overrides) {
    return create({
      app,
      identityOf: async () => identity,
      loadPolicy: async (received, _timeout, _fetchImpl, force, receivedApp) => {
        policyReads++;
        assert.equal(received, identity);
        assert.equal(receivedApp, app);
        assert.equal(force, true);
        return { ok: true, skills: [row] };
      },
      skillOptions: { home: root, env: {} },
      ...overrides,
    });
  }
  function write(directory, text = content) {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'SKILL.md');
    fs.writeFileSync(file, text);
    return file;
  }
  return { root, app, pi, agents, row, event, handler, write, identity, policyReads: () => policyReads };
}

test('previews the reported local source as UTF-8 and returns no filesystem paths', async t => {
  const f = fixture(t);
  f.write(path.join(f.agents, name), content + 'Wrong source');
  f.write(path.join(f.pi, 'renamed-folder'));
  const result = await f.handler()(f.event, name, sourceKey);
  assert.equal(f.policyReads(), 1);
  assert.deepEqual(result, { ok: true, text: content });
  const windowsContent = content.replaceAll('\n', '\r\n');
  f.write(path.join(f.pi, 'renamed-folder'), '\ufeff' + windowsContent);
  assert.deepEqual(await f.handler()(f.event, name, sourceKey), { ok: true, text: windowsContent });
});

test('matches the catalog name after the Runner trims surrounding whitespace', async t => {
  const f = fixture(t);
  const paddedName = content.replace('name: ' + name, 'name: "  ' + name + '  "');
  f.write(path.join(f.pi, name), paddedName);
  assert.deepEqual(await f.handler()(f.event, name, sourceKey), { ok: true, text: paddedName });
});

test('does not substitute a same-name Hub, revoked or differently sourced skill', async t => {
  const f = fixture(t);
  f.write(path.join(f.pi, name));
  for (const policy of [
    { ok: false, skills: [f.row] },
    { ok: true, skills: [f.row], revoked: [name] },
    { ok: true, skills: [{ ...f.row, scope: 'company', localOnly: false }] },
    { ok: true, skills: [{ ...f.row, sourceKey: 'agents' }] },
    { ok: true, skills: [{ ...f.row, version: '123456789abc' }] },
  ]) {
    const preview = f.handler({ loadPolicy: async () => policy });
    assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
  }
  assert.deepEqual(await f.handler()({ ...f.event, senderFrame: {} }, name, sourceKey), unavailable);
  assert.equal(f.policyReads(), 0, 'an untrusted sender must not cause a policy request');
});

test('rejects symlinked roots, file symlinks and file hardlinks', async t => {
  const f = fixture(t);
  const outside = f.write(path.join(f.root, 'outside'));
  const directory = path.join(f.pi, name);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'SKILL.md');
  fs.linkSync(outside, file);
  const preview = f.handler();
  assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(outside, file);
    assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
    fs.unlinkSync(file);
  }
  fs.rmdirSync(directory);
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(path.dirname(outside), directory, symlinkType);
  assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
  fs.unlinkSync(directory);
  fs.rmdirSync(f.pi);
  fs.symlinkSync(path.dirname(outside), f.pi, symlinkType);
  assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
});

test('does not choose between two locally declared skills with identical provenance and metadata', async t => {
  const f = fixture(t);
  f.write(path.join(f.pi, 'first'));
  f.write(path.join(f.pi, 'second'), content + 'Another file');
  assert.deepEqual(await f.handler()(f.event, name, sourceKey), unavailable);
});

test('checks the latest declaration and refuses an oversized document', async t => {
  const f = fixture(t);
  const directory = path.join(f.pi, name);
  const preview = f.handler();
  f.write(directory, content.replace(description, 'Updated description'));
  assert.deepEqual(await preview(f.event, name, sourceKey), changed);
  f.write(directory, content + 'x'.repeat(MAX_BYTES));
  assert.deepEqual(await preview(f.event, name, sourceKey), { ok: false, code: 'LOCAL_SKILL_TOO_LARGE' });
  f.write(directory, Buffer.concat([Buffer.from(content), Buffer.from([0xff])]));
  assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
});

test('withholds the result when the original account, Hub, profile or page changes', async t => {
  const f = fixture(t);
  f.write(path.join(f.pi, name));
  for (const identity of [account('different-user'), account('fixture-user', 'https://other.invalid')]) {
    let calls = 0;
    const preview = f.handler({ identityOf: async () => ++calls === 1 ? f.identity : identity });
    assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
    assert.equal(calls, 2);
  }
  for (const change of ['profile', 'page']) {
    const original = f.app.getPath;
    const event = { ...f.event, sender: { ...f.event.sender } };
    let calls = 0;
    const preview = f.handler({ identityOf: async () => {
      if (++calls === 2) {
        if (change === 'profile') f.app.getPath = () => path.join(f.root, 'other-profile');
        else event.sender.getURL = () => pathToFileURL(path.resolve(__dirname, '../index.html')).href;
      }
      return f.identity;
    } });
    assert.deepEqual(await preview(event, name, sourceKey), unavailable);
    f.app.getPath = original;
  }
});

test('does not return a document replaced after discovery', async t => {
  const f = fixture(t);
  const file = f.write(path.join(f.pi, name));
  let calls = 0;
  const preview = f.handler({ identityOf: async () => {
    if (++calls === 2) fs.writeFileSync(file, content + 'changed');
    return f.identity;
  } });
  assert.deepEqual(await preview(f.event, name, sourceKey), changed);
});

test('a revoked login lifetime prevents disclosure even when account and Hub strings match', async t => {
  const f = fixture(t);
  f.write(path.join(f.pi, name));
  const controller = new AbortController();
  setRequestAdmission(() => ({ signal: controller.signal }));
  t.after(() => setRequestAdmission(null));
  let calls = 0;
  const preview = f.handler({ identityOf: async () => {
    if (++calls === 2) controller.abort();
    return f.identity;
  } });
  assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
});

test('rechecks ownership after asynchronous file reads before returning their contents', async t => {
  const f = fixture(t);
  f.write(path.join(f.pi, name));
  let calls = 0;
  const preview = f.handler({
    identityOf: async () => ++calls < 3 ? f.identity : account('different-user'),
  });
  assert.deepEqual(await preview(f.event, name, sourceKey), unavailable);
  assert.equal(calls, 3);
});
