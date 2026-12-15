'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const capabilities = require('../main/conversation/capabilities');
const sessionSpec = require('../main/conversation/session-spec');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, runnerRefForDispatch } = require('../main/agent-runtime/runner-adapter');
const { createZip } = require('../main/conversation/zip-archive');

const descriptions = {
  'frontend-design': 'Design and build polished web pages.',
  'browser-use': 'Inspect web pages, interact with the browser and take screenshots.',
  'computer-use': 'Click controls in native desktop applications.',
  'avatar-converter': 'Convert an existing image into a square avatar for use as a profile picture.',
  'studio-illustrator': 'Generate illustrations and images for ordinary chat requests.',
  'workflow-pack-a': 'Reconcile purchase orders against supplier invoices and report unmatched invoice lines.',
  'disabled-workflow': 'Reconcile purchase orders against supplier invoices.',
  'manual-workflow': 'Reconcile purchase orders against supplier invoices.',
  'unlisted-workflow': 'Reconcile purchase orders against supplier invoices.',
};
const marker = name => 'Instruction inside fixture guide [' + name + ']';
const turns = [
  '生成一个可爱的小女孩，PNG 格式。',
  '请把已有的图片转成头像。',
  '创建工作室网页，然后用浏览器打开页面截图验证。',
  '谢谢。',
];

function installGuide(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const explicitOnly = name === 'manual-workflow' ? 'disable-model-invocation: true\n' : '';
  fs.writeFileSync(path.join(dir, 'SKILL.md'),
    '---\nname: ' + name + '\ndescription: ' + descriptions[name] + '\n' + explicitOnly + '---\n' + marker(name));
  return dir;
}

function skillBundle(dir, packages) {
  for (const { name } of packages) installGuide(path.join(dir, 'skills'), name);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, skills: packages.map(row => ({ ...row, dir: row.name, version: 'v1' })),
  }));
  const data = createZip(dir).data;
  return { data, checksum: createHash('sha256').update(data).digest('hex') };
}

async function defaultSpec(root) {
  const userData = path.join(root, 'profile'), cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd); fs.mkdirSync(userData);
  const app = { getPath: () => userData };
  const packages = [
    { name: 'frontend-design', scope: 'company' },
    { name: 'workflow-pack-a', scope: 'personal', ownerClientId: 'fixture-user' },
  ];
  const archive = skillBundle(path.join(root, 'hub-package'), packages);
  // Another user's cached private package is absent from this user's catalog.
  const other = skillBundle(path.join(root, 'previous-package'), [
    { name: 'unlisted-workflow', scope: 'personal', ownerClientId: 'previous-user' },
  ]);
  require('../main/conversation/skill-cache').install(app, other.data, other.checksum);
  let fetched = false;
  const local = ['browser-use', 'computer-use', 'studio-illustrator', 'avatar-converter', 'disabled-workflow', 'manual-workflow'];
  const dirs = local.map(key => installGuide(path.join(root, 'local'), key));
  const scripts = path.join(root, 'local/computer-use/scripts');
  fs.mkdirSync(scripts); fs.writeFileSync(path.join(scripts, 'screen.ps1'), '');
  const chrome = path.join(root, 'fixture-browser');
  fs.writeFileSync(chrome, '');
  const identity = { hub: 'http://hub.invalid', clientId: 'fixture-user', session: 'test-session' };
  const policy = {
    ok: true,
    skills: [...packages.map(row => ({ ...row, downloadable: true, checksum: 'v1' })),
      ...local.map(name => ({ name }))],
    enabled: ['avatar-converter', 'browser-use', 'computer-use', 'frontend-design', 'studio-illustrator', 'workflow-pack-a', 'manual-workflow'],
  };
  const resolved = await capabilities.resolve({
    app, identity, skillDirs: dirs, policy,
    deviceGrants: ['browser', 'computer'],
    deps: { platform: 'win32', env: { SODUWORK_BROWSER: chrome }, run: () => ({ status: 0, stdout: process.version }) },
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).pathname, '/api/v1/skills/runtime');
      assert.deepEqual(JSON.parse(init.body).names.sort(), packages.map(row => row.name).sort());
      fetched = true;
      return new Response(archive.data, { headers: { 'x-soduwork-skill-sha256': archive.checksum } });
    },
  });
  const spec = sessionSpec.build({}, resolved, { cwd });
  assert.deepEqual(spec.capabilityIds, ['browser', 'computer']);
  assert.deepEqual(spec.selectedSkills, []);
  assert.equal(fetched, true);
  assert.deepEqual(spec.skillDirs.map(dir => path.basename(dir)).sort(),
    ['avatar-converter', 'browser-use', 'computer-use', 'frontend-design', 'manual-workflow', 'studio-illustrator', 'workflow-pack-a']);
  return spec;
}

test('every Runner substrate sends the original request and a live catalog without choosing a guide for the model', { timeout: 120000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-auto-guides-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = await defaultSpec(root);
  const runtimeSpecs = catalog.runtimes().filter(runtime => runtime.transport === 'runner');
  for (const runtimeSpec of runtimeSpecs) await t.test(runtimeSpec.id, async () => {
    const requests = [];
    const runnerRuntime = { async rpc(op, payload) {
      if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected(payload.key);
      if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: false, nativeDefaultAvailable: true, models: [] } };
      if (op === 'job.dispatch') {
        requests.push({ prompt: payload.task.note, skills: payload.ctx.skills, automatic: payload.ctx.automaticSkills });
        return { ok: true, data: { ref: runnerRefForDispatch(payload.dispatchId) } };
      }
      if (op === 'job.comment') {
        requests.push({ prompt: payload.promptText, skills: payload.cfg.skillSelection, automatic: payload.cfg.automaticSkills });
        return { ok: true, data: { ok: true } };
      }
      if (op === 'job.session') return { ok: true, data: {
        ok: true, status: 'done', round: requests.length,
        items: [{ seq: requests.length, kind: 'say', text: 'Done' }],
      } };
      if (op === 'job.stop') return { ok: true, data: { ok: true } };
      throw new Error('Unexpected Runner RPC: ' + op);
    } };
    const adapter = createRunnerRuntimeAdapter({ runtimeSpec, runnerRuntime,
      modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'test', baseUrl: 'http://model.invalid' } }) } });
    let enabled = spec;
    const session = await adapter.createSession({ runtimeId: runtimeSpec.id, identity: { clientId: 'fixture-user' },
      native: { runner: { openOptions: { ...spec, ...require('./fixture/runner-access.cjs').interactiveGrant(runtimeSpec.id, spec.cwd),
        resolveEnabledSkills: async () => enabled, ref: 'skill-test-' + runtimeSpec.id } } } });
    try {
      for (const [index, raw] of turns.entries()) {
        if (index === 2) enabled = { ...spec, skillDirs: [] };
        if (index === 3) enabled = spec;
        const text = index === 0 ? '附件示例：请把已有照片转成头像。\n' + raw : raw;
        const result = await session.send({ text, options: { inputPreparation: { userText: raw } } }).completion;
        assert.equal(result.ok, true, result.reason);
        assert.equal(requests.length, index + 1);
        const request = requests[index];
        assert.ok(request.prompt.includes(raw));
        if (text !== raw) assert.ok(request.prompt.includes('输入框原话：' + JSON.stringify(raw)));
        assert.equal(request.automatic, true);
        const expected = enabled.skillDirs.map(dir => path.basename(dir)).filter(name => name !== 'manual-workflow');
        assert.deepEqual(request.skills.map(row => row.name).sort(), expected.sort());
        for (const row of request.skills) assert.equal(row.description, descriptions[row.name]);
        for (const name of Object.keys(descriptions)) assert.ok(!request.prompt.includes(marker(name)));
      }
    } finally {
      await session.dispose();
    }
  });
});
