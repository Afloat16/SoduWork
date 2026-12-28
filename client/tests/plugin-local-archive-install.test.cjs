'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { File } = require('node:buffer');
const personal = require('../main/personal-plugins');
const { readPersonalArchive } = require('../main/plugin-package-reader.cjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-plugin-archive-'));
  return {
    root,
    app: { getPath: () => root },
    close: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function renderer(personalPlugins) {
  const window = { soduWorkAPI: { personalPlugins } }, requests = [];
  const input = { addEventListener(type, callback) { this[type] = callback; }, click() {} };
  const context = vm.createContext({ window, File, atob, btoa, document: { createElement: () => input } });
  for (const file of ['core/api-work-plugins.js', 'components/panels/panels-plugin-maker-utils.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  const transport = async (route, data) => { requests.push({ route, data }); return { ok: true }; };
  const api = window.SoduWorkPluginAPI.create({
    uploadFile: transport, jfetch: transport, mark() {}, pluginsChanged() {},
  });
  return { api, requests, input, choose: window.SoduWorkPluginMakerUtils.choosePackage };
}

test('local archive errors never fall back to a Hub even with an old upload API present', async () => {
  const bytes = Buffer.from('invalid private archive');
  const { api, choose, requests } = renderer({
    choosePackage: async () => ({ name: 'private.zip', content: bytes.toString('base64') }),
    preflightArchive: (_name, content) => personal.preflightArchive(content),
  });
  const callbacks = { archive: assert.fail, local: assert.fail, error: error => { throw error; } };
  assert.equal(api.preflightPlugin, undefined);
  api.preflightPlugin = () => { requests.push('legacy upload'); };
  await assert.rejects(choose(api, callbacks), /ZIP/);
  delete api.preflightPluginArchive;
  await assert.rejects(choose(api, callbacks), /预检|桌面/);
  assert.deepEqual(requests, []);
});

test('archive and JSON selection without a desktop bridge require the desktop instead of uploading', async () => {
  const { api, choose, requests, input } = renderer();
  for (const name of ['private.zip', 'private.json']) {
    input.files = [new File(['{}'], name)];
    let error;
    await choose(api, { local: assert.fail, archive: assert.fail, error: reason => { error = reason; } });
    await input.change();
    assert.match(error.detail, /桌面/);
  }
  await assert.rejects(api.createPluginDraft({}), /桌面/);
  assert.deepEqual(requests, []);
  const file = input.files[0];
  await api.submitPlugin(file);
  assert.deepEqual(requests, [{ route: '/plugins/submissions', data: file }]);
});

test('personal plugin archives keep author and resources through local preflight and install', async () => {
  const source = fixture();
  const target = fixture();
  try {
    const body = {
      template: 'method', key: 'offline-package', name: 'Offline package', version: '0.1.0',
      author: 'Alice', description: 'A portable personal plugin',
      instructions: 'Use the bundled template and return a checked result.',
      resources: [{ path: 'templates/report.md', kind: 'template', encoding: 'utf8',
        content: '# Report\n' }],
    };
    const created = personal.create(source.app, body).plugin;
    assert.equal(created.authorName, 'Alice');

    const exported = await personal.exportToFile(source.app, {
      showSaveDialog: async () => ({
        canceled: false,
        filePath: path.join(source.root, 'offline-package.soduwork-plugin'),
      }),
    }, created.pluginId);
    assert.equal(exported.ok, true);
    assert.equal(exported.archive, true);

    const archive = fs.readFileSync(exported.filePath);
    const draft = readPersonalArchive(archive);
    assert.equal(draft.author, 'Alice');
    assert.equal(draft.resources.length, 1);
    assert.equal(draft.resources[0].path, 'templates/report.md');
    assert.equal(Buffer.from(draft.resources[0].content, 'base64').toString('utf8'), '# Report\n');

    const { api, choose, requests } = renderer({
      choosePackage: async () => ({ name: 'offline-package.soduwork-plugin', content: archive.toString('base64') }),
      preflightArchive: (_name, content) => personal.preflightArchive(content),
      preflight: personal.preflight,
      create: body => personal.create(target.app, body),
    });
    let preview;
    await choose(api, { archive: (_file, value) => { preview = value; }, local: assert.fail,
      error: error => { throw error; } });
    assert.equal(preview.ok, true);
    assert.equal(preview.local, true);
    assert.equal(preview.personalDraft.author, 'Alice');
    assert.equal(preview.personalDraft.resources[0].sha256, draft.resources[0].sha256);

    const checked = await api.preflightPluginDraft(preview.personalDraft);
    assert.equal(checked.checksum, preview.checksum);
    const installed = (await api.createPluginDraft(preview.personalDraft)).plugin;
    assert.deepEqual(requests, []);
    assert.equal(installed.authorName, 'Alice');
    assert.deepEqual(installed.capabilities.resources, [{
      path: 'templates/report.md', kind: 'template', sha256: draft.resources[0].sha256, size: 9,
    }]);
  } finally {
    source.close();
    target.close();
  }
});

test('personal catalog exposes external MCP readiness before a user tries the plugin', () => {
  const f = fixture();
  try {
    const item = personal.create(f.app, {
      template: 'connector', key: 'needs-connection', name: 'Needs connection', version: '0.1.0',
      author: 'Alice', description: 'A connector', instructions: 'Use the configured service.',
      mcpServers: ['knowledge-base'],
    }).plugin;
    const card = personal.catalog(f.app, false).find(row => row.pluginId === item.pluginId);
    assert.deepEqual(card.dependencyReadiness, {
      requiredMcp: ['knowledge-base'], missingMcp: ['knowledge-base'], state: 'needs_connection',
    });
  } finally { f.close(); }
});

