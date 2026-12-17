'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { refresh } = require('../main/pi-session/live-skill-catalog.cjs');
const resourceReads = require('../main/access-control/resource-read-scope');
const { canonical } = require('../main/access-control/policy');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-live-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function skill(folder, name, description) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nUse the workflow in ${folder}.`);
    return dir;
  }
  return { root, skill };
}

const catalog = (skillDirs, capabilityIds = []) => ({ skillDirs, optionalSkillDirs: [...skillDirs], capabilityIds });

test('plain Pi overlaps policy lookup with admission only for the head turn, never execution', async t => {
  const { root } = fixture(t);
  const identity = { hub: 'fixture', clientId: 'device', session: 'test' };
  const policy = { ok: true, skills: [], enabled: [] };
  let reads = 0;
  const live = require('../main/conversation/enabled-skill-catalog.cjs').create({
    identity, identityOf: async () => identity, deviceGrants: () => [], openingGrants: [],
    opening: { catalog: { policy }, ...catalog([]) },
    fetchPolicy: async () => { reads++; return policy; },
  });
  const { session, received } = await require('./fixture/pi-skill-model.cjs').open(t, root, {
    prefetchSkillPolicy: live.prefetch, resolveEnabledSkills: live.refresh,
  });
  let admit;
  const gate = new Promise(resolve => { admit = resolve; });
  const first = session.submit('First', [], { beforeTurn: () => gate });
  const next = session.submit('Next', [], { beforeTurn: async () => {} });
  await new Promise(resolve => setImmediate(resolve));
  const pending = { reads, requests: received.length };
  admit();
  assert.ok((await first.completion).ok);
  assert.ok((await next.completion).ok);
  assert.deepEqual(pending, { reads: 1, requests: 0 });
  assert.equal(reads, 2);
  const refused = session.submit('Denied', [], { beforeTurn: async () => { throw Error('No quota'); } });
  assert.equal((await refused.completion).ok, false);
  assert.equal(received.length, 2);
  assert.ok((await session.submit('Retry', [], { beforeTurn: async () => {} }).completion).ok);
  assert.equal(reads, 4);
});

test('an open Pi session applies additions, revocations, device grants and explicit overlays on the model wire', async t => {
  const { root, skill } = fixture(t);
  const browser = skill('browser-use', 'browser-use', 'Inspect websites in a browser.');
  const frontend = skill('frontend-design', 'frontend-design', 'Build web pages.');
  const manual = skill('manual-tool', 'manual-tool', 'Format internal reports.');
  let next = catalog([frontend]);
  let calls = 0;
  const { session, received, system } = await require('./fixture/pi-skill-model.cjs').open(t, root, {
    ...next, resolveEnabledSkills: async () => { calls++; return next; },
    resolveSkills: async names => ({ items: names.map(name => ({ name, path: manual })) }),
  });
  async function submit(text, advertised, options) {
    const result = await session.submit(text, [], options).completion;
    assert.equal(result.ok, true, result.reason);
    const prompt = JSON.stringify(system.at(-1));
    for (const name of ['frontend-design', 'browser-use', 'manual-tool']) {
      assert.equal(prompt.includes('<name>' + name + '</name>'), advertised.includes(name), 'SDK catalog ' + name);
      assert.equal(JSON.stringify(received.at(-1)).includes('Use the workflow in ' + name + '.'), false,
        'current user turn ' + name);
    }
  }
  await submit('Create a website.', ['frontend-design']);
  next = catalog([browser]);
  await submit('Open the website in the browser.', ['browser-use']);
  next = catalog([browser], ['browser']);
  await submit('Open the website in the browser.', ['browser-use']);
  await submit('Format this report.', ['browser-use', 'manual-tool'], { skills: ['manual-tool'] });
  next = catalog([]);
  await submit('Open the website in the browser.', []);
  assert.equal(calls, 5);
  assert.deepEqual(session.skills, []);
});

test('Pi retains extension skill grants across catalog swaps and preserves installed directory pins', async t => {
  const { root, skill } = fixture(t);
  const sdk = await import('@earendil-works/pi-coding-agent');
  const original = skill('original', 'retained', 'Original catalog entry.');
  const outside = skill('replacement', 'injected', 'Replacement entry.');
  const added = skill('added', 'added', 'Added catalog entry.');
  const ext = skill('extension-only', 'extension-only', 'Contributed by an extension.');
  const link = path.join(root, 'enabled');
  fs.symlinkSync(original, link, process.platform === 'win32' ? 'junction' : 'dir');
  const initial = sdk.loadSkills({ cwd: root, agentDir: root, skillPaths: [link, ext], includeDefaults: false });
  // Some SDK source paths use the native target while the grant uses a junction.
  const advertised = { ...initial, skills: initial.skills.map(row => ({
    ...row, filePath: canonical(row.filePath), baseDir: canonical(row.baseDir),
  })) };
  const opts = catalog([link]);
  let next = catalog([link, added]);
  opts.resolveEnabledSkills = async () => next;
  let rebuilds = 0;
  const resources = { resourceLoader: { getSkills: () => advertised }, skills: initial.skills.map(row => row.name),
    skillReadScope: resourceReads.fromSkills(initial.skills), skillCatalogRoots: resourceReads.create([link]) };
  const ctx = { sdk, opts, resources, effectiveCwd: root, prep: { agentDir: root },
    piSession: { getActiveToolNames: () => ['read'], setActiveToolsByName() { rebuilds++; } } };
  const allowed = (dir, scope = resources.skillReadScope) => {
    const file = path.join(dir, 'SKILL.md');
    return scope.allows(file, canonical(file));
  };
  assert.equal(allowed(link), true);
  fs.unlinkSync(link);
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(allowed(link, resourceReads.create([link, added], resources.skillCatalogRoots)), false);
  await refresh(ctx, () => false);
  assert.deepEqual(resources.skills, ['added', 'extension-only']);
  assert.equal(allowed(link), false);
  assert.equal(allowed(ext), true);
  assert.equal(allowed(added), true);
  assert.equal(resources.skillWarnings.length, 1);
  await refresh(ctx, () => false);
  assert.equal(rebuilds, 1);
  next = catalog([]);
  await refresh(ctx, () => true);
  assert.equal(allowed(added), true);
  await refresh(ctx, () => false);
  assert.deepEqual(resources.skills, ['extension-only']);
  assert.equal(allowed(added), false);
  assert.equal(allowed(ext), true);
  assert.equal(rebuilds, 2);
});
