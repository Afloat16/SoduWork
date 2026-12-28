'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createIndex } = require('./desktop-plugins/dsh-market-index.cjs');

const source = 'https://market.invalid/index.json';
const version = (value, dsh, target = { type: 'npm' }) => ({
  version: value, engines: dsh ? { dsh } : {}, publishTimestamp: 1, source: target,
});
const plugin = (name, versions = [version('1.0.0')]) => ({ name, versions, metadata: { keywords: [], labels: [] } });
const data = plugins => ({ format: 1, title: { en: 'Catalog', zh: '目录' }, plugins,
  metadata: { categories: { dev: { title: { en: 'Development', zh: '开发' } } },
    labels: { beta: { title: 'Preview' } } } });

// The ordinary test suite has no global DSH prerequisite. Return prevalidated
// fixtures through the package interface; the integration test uses DSH itself.
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-dsh-market-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'node_modules/@deepseek-ai/dsh-plugin-market-index');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules/semver'));
  fs.writeFileSync(path.join(root, 'node_modules/semver/index.js'),
    'module.exports = require(' + JSON.stringify(require.resolve('semver')) + ')');
  const manifest = name => JSON.stringify({ name, version: '0.3.0-rc.4', type: 'module' });
  fs.writeFileSync(path.join(root, 'package.json'), manifest('@deepseek-ai/dsh'));
  fs.writeFileSync(path.join(dir, 'package.json'), manifest('@deepseek-ai/dsh-plugin-market-index'));
  fs.writeFileSync(path.join(dir, 'lib/index.js'), `
    export function parseMarketIndex(value, url) {
      if (url !== '${source}' || value.format !== 1) throw Error('fixture rejection');
      return structuredClone(value);
    }
    export function marketInstallTarget(name, { version, source }) {
      return { spec: 'fixture-' + name + '@' + version, registry: source.registry };
    }`);
  return root;
}

test('market reader uses only the installed matching package and fails closed without DSH', async t => {
  const root = fixture(t);
  await assert.rejects(createIndex({ root, source, data: {} }), /fixture rejection/);
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.4.0"}');
  for (const location of [root, '.', path.join(root, 'missing')]) {
    await assert.rejects(createIndex({ root: location, source, data: data([]) }), { code: 'DSH_MARKET_UNAVAILABLE' });
  }
});

test('DSH compatibility includes RC runtimes and install resolves exact versions of this snapshot only', async t => {
  const root = fixture(t);
  const pkg = plugin('@demo/tool', [version('4.0.0', '>=1.0.0'), version('3.0.0-beta.1'),
    version('2.0.0', '>=0.2.0 <0.4.0', { type: 'npm', registry: 'https://registry.invalid/' })]);
  const index = await createIndex({ root, source, data: data([pkg, plugin('early', [version('1.0.0-alpha.1')]),
    plugin('future', [version('3.0.0', '^1'), version('2.0.0', '^1')])]) });
  const { items } = index.search();
  assert.deepEqual(items.map(row => [row.name, row.version, row.compatible]), [
    ['@demo/tool', '2.0.0', true], ['early', '1.0.0-alpha.1', true], ['future', '3.0.0', false],
  ]);
  items[0].source.registry = 'https://example.invalid/';
  items[0].engines.dsh = '^1';
  assert.deepEqual(index.resolve('@demo/tool', '2.0.0'), {
    name: '@demo/tool', version: '2.0.0', spec: 'fixture-@demo/tool@2.0.0',
    source: { type: 'npm', registry: 'https://registry.invalid/' }, registry: 'https://registry.invalid/',
  });
  assert.throws(() => index.resolve('@demo/tool', '4.0.0'), { code: 'DSH_MARKET_INCOMPATIBLE' });
  for (const [name, tag] of [['@demo/tool', 'latest'], ['__proto__', '1.0.0'], ['early', '*']]) {
    assert.throws(() => index.resolve(name, tag), { code: 'DSH_MARKET_VERSION_NOT_FOUND' });
  }
});

test('search is multilingual, preserves publisher order and keeps bulk metadata in the worker', async t => {
  const root = fixture(t);
  const item = { ...plugin('z-first'), author: 'A. Reader', title: { en: 'Editor', zh: '编辑器' },
    description: { en: 'Workspace', 'zh-cn': '工作区' }, icon: 'data:image/png;base64,AA==',
    metadata: { keywords: ['Docs'], labels: ['beta'], category: 'dev' } };
  const entries = [item, ...Array.from({ length: 12000 }, (_, i) => plugin('a-' + i))];
  const index = await createIndex({ root, source, data: data(entries) });
  const page = index.search({ locale: 'zh-CN', limit: 500 });
  assert.equal(page.title, '目录');
  assert.equal(page.total, 12001);
  assert.equal(page.items.length, 50);
  assert.deepEqual(page.items[0], { name: 'z-first', title: '编辑器', description: '工作区',
    version: '1.0.0', compatible: true, engines: {}, source: { type: 'npm' } });
  assert.equal(index.search({ offset: 50, limit: 1 }).items[0].name, 'a-49');
  assert.equal(index.search({ offset: 12001 }).items.length, 0);
  for (const query of ['编辑', 'A. reader', ' docs ', '开发', 'preview', '工作区', 'z-first']) {
    const hits = index.search({ query, locale: 'ja' });
    assert.equal(hits.total, 1);
    assert.equal(hits.items[0].title, 'Editor');
  }
});

test('installed DSH parses format 1, sorts versions and pins npm and Git sources', {
  skip: !process.env.SODUWORK_TEST_DSH_ROOT,
}, async () => {
  const root = process.env.SODUWORK_TEST_DSH_ROOT;
  const git = { type: 'git', url: 'https://git.invalid/org/repo', path: 'packages/one', commit: 'a'.repeat(40) };
  const pkg = plugin('test-tool', [version('1.0.0'), version('2.0.0', '*', git)]);
  const index = await createIndex({ root, source, data: data([pkg]) });
  assert.equal(index.search().items[0].version, '2.0.0');
  assert.equal(index.resolve(pkg.name, '1.0.0').spec, 'test-tool@1.0.0');
  assert.equal(index.resolve(pkg.name, '2.0.0').spec,
    'git+https://git.invalid/org/repo.git#' + git.commit + '&path:/packages/one');
  await assert.rejects(createIndex({ root, source, data: data([pkg, pkg]) }), { name: 'MarketIndexError' });
  git.commit = 'main';
  await assert.rejects(createIndex({ root, source, data: data([pkg]) }), { name: 'MarketIndexError' });
});
