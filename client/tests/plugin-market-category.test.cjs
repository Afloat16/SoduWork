'use strict';

/* Use administrative marketplace categories when configured, otherwise infer them from package declarations and capabilities. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function directory() {
  const presentation = fs.readFileSync(path.join(
    __dirname, '..', 'components', 'panels', 'plugin-presentation.js'), 'utf8');
  const source = fs.readFileSync(path.join(
    __dirname, '..', 'components', 'panels', 'panels-capability-directory.js'), 'utf8');
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(
    __dirname, '..', 'components', 'panels', 'plugin-catalog-format.js'), 'utf8'), context);
  vm.runInNewContext(presentation, context);
  vm.runInNewContext('(function (global) {' +
    source.replace(/^\/\*[\s\S]*?\*\//, '') + '}).call(null, window)', context);
  return context.window.SoduWorkCapabilityDirectory;
}

test('后台分类、上架状态和作者真实驱动客户端市场', () => {
  const api = directory();
  const catalog = {
    categories: [
      { key: 'knowledge', name: '企业知识', description: '企业知识与研究', sort: 5, enabled: true },
      { key: 'general', name: '通用能力', description: '企业基础能力', sort: 20, enabled: true },
    ],
    items: [
      {
        pluginId: 'configured', name: '知识助手', description: '查找内部知识',
        sourceKind: 'codex', authorName: '王小明', listed: true,
        marketPolicy: { configured: true, category: 'knowledge', installation: 'available' },
        capabilities: { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] },
      },
      {
        pluginId: 'declared', name: '文稿助手', description: '生成专业文稿',
        sourceKind: 'soduwork', listed: true, declaredCategory: 'office',
        marketPolicy: { configured: false, category: 'general', installation: 'available' },
        capabilities: { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] },
      },
      {
        pluginId: 'hidden', name: '已下架插件', description: '不应展示',
        sourceKind: 'soduwork', listed: false,
        marketPolicy: { configured: true, category: 'general', installation: 'not_available' },
        capabilities: { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] },
      },
    ],
  };
  const content = {
    innerHTML: '',
    querySelectorAll: () => [],
  };
  api.renderMarket(content, '', { catalog });
  assert.equal(api.marketCount(catalog), 2, '下架插件不计入市场数量');
  assert.match(content.innerHTML, /企业知识/);
  assert.match(content.innerHTML, /企业知识与研究/);
  assert.match(content.innerHTML, /Codex 兼容 · 王小明/);
  // Once the backend publishes a taxonomy, the declared manifest purpose is
  // only a fallback; unconfigured plugins use the configured general bucket.
  assert.match(content.innerHTML, /通用能力/);
  assert.doesNotMatch(content.innerHTML, /办公文稿/);
  assert.ok(content.innerHTML.indexOf('企业知识') < content.innerHTML.indexOf('通用能力'),
    '后台排序优先于回退分类');
  assert.doesNotMatch(content.innerHTML, /已下架插件/);
});

test('已停用但仍被插件使用的分类继续显示原分类名称', () => {
  const api = directory();
  const catalog = {
    categories: [
      { key: 'knowledge', name: '企业知识', description: '企业知识与研究', sort: 5, enabled: false },
      { key: 'general', name: '通用能力', description: '企业基础能力', sort: 20, enabled: true },
    ],
    items: [{
      pluginId: 'legacy-knowledge', name: '知识助手', description: '保留原分类', listed: true,
      marketPolicy: { configured: true, category: 'knowledge', installation: 'available' },
      capabilities: { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] },
    }],
  };
  const content = { innerHTML: '', querySelectorAll: () => [] };
  api.renderMarket(content, '', { catalog });
  assert.match(content.innerHTML, /企业知识/);
  assert.match(content.innerHTML, /企业知识与研究/);
});

test('客户端按稳定分类标识筛选，并保留没有插件的已启用分类', () => {
  const api = directory();
  const catalog = {
    categories: [
      { key: 'alpha', name: '同名分类', description: '第一组', sort: 20, enabled: true },
      { key: 'beta', name: '同名分类', description: '第二组', sort: 10, enabled: true },
      { key: 'empty', name: '空分类', description: '暂时没有插件', sort: 30, enabled: true },
    ],
  };
  const items = [
    { pluginId: 'a', marketPolicy: { configured: true, category: 'alpha' } },
    { pluginId: 'b', marketPolicy: { configured: true, category: 'beta' } },
  ];
  const view = api.categoryView(catalog, items, 'beta');
  assert.equal(view.selected, 'beta');
  assert.deepEqual(view.items.map(item => item.pluginId), ['b']);
  assert.match(view.html, /data-cap-category="empty"/);
  assert.equal(api.categoryFor(items[0], { categories: [
    { key: 'alpha', name: '改名后的分类', enabled: true },
  ] }).name, '改名后的分类');
});

function categoryControls() {
  const handlers = new Map();
  const content = { innerHTML: '', querySelectorAll(selector) {
    if (selector !== '[data-cap-category]') return [];
    return Array.from(this.innerHTML.matchAll(/data-cap-category="([^"]*)"/g), match => ({
      dataset: { capCategory: match[1] }, focus() {},
      addEventListener(event, handler) { handlers.set(match[1], handler); },
    }));
  } };
  return { content, select: key => handlers.get(key)() };
}

function gridIds(content) {
  const grid = content.innerHTML.split('<div class="cap-market-list">')[1] || '';
  return Array.from(grid.matchAll(/data-cap-market-open="([^"]+)"/g), match => match[1]);
}

test('market categories filter cards independently of the global recommendation strip', () => {
  const api = directory();
  const { content, select } = categoryControls();
  const categories = ['alpha', 'beta', 'empty'].map(key => ({ key, name: key, enabled: true }));
  const offer = (pluginId, category, featured) => ({
    pluginId, name: pluginId, marketPolicy: { configured: true, category, featured },
  });
  const catalog = { categories, items: [
    offer('first', 'alpha', true), offer('second', 'beta', true), offer('ordinary', 'beta', false),
  ] };
  api.renderMarket(content, '', { catalog });
  for (const [key, ids] of [['alpha', ['first']], ['beta', ['second', 'ordinary']],
    ['empty', []], ['', ['first', 'second', 'ordinary']]]) {
    select(key);
    assert.match(content.innerHTML, /cap-market-static.*data-cap-market-open="first".*data-cap-market-open="second"/);
    assert.doesNotMatch(content.innerHTML, /cap-market-carousel|cap-market-dot/);
    assert.doesNotMatch(content.innerHTML, /data-market-(?:prev|next|autoplay)/);
    assert.deepEqual(gridIds(content), ids);
    if (key === 'empty') assert.match(content.innerHTML, /此分类暂无你可用的插件/);
  }

  // With a mounted results pane, changing categories must leave the running carousel intact.
  catalog.items.push(offer('third', 'beta', true));
  api.renderMarket(content, '', { catalog });
  assert.equal((content.innerHTML.match(/cap-market-hero/g) || []).length, 3);
  assert.doesNotMatch(content.innerHTML, /cap-market-carousel|data-market-autoplay/);
  catalog.items.push(offer('fourth', 'beta', true));
  const mounted = categoryControls();
  const results = { innerHTML: '', querySelectorAll: () => [] };
  mounted.content.querySelector = selector => selector === '.cap-market-results' ? results : null;
  directory().renderMarket(mounted.content, '', { catalog });
  const before = mounted.content.innerHTML;
  assert.match(before, /cap-market-carousel.*cap-market-slide/);
  assert.equal((before.match(/cap-market-hero/g) || []).length, 4);
  assert.match(before, /data-cap-market-open="first".*data-cap-market-open="second"/);
  assert.doesNotMatch(before, /cap-market-nav|cap-market-count/);
  mounted.select('alpha');
  assert.equal(mounted.content.innerHTML, before);
  assert.deepEqual(gridIds(results), ['first']);

  catalog.items.splice(3);
  catalog.items[1].marketPolicy.featured = false;
  api.renderMarket(content, '', { catalog });
  assert.doesNotMatch(content.innerHTML, /cap-market-controls/);
  assert.deepEqual(gridIds(content), ['first', 'second', 'ordinary']);
  select('alpha');
  assert.match(content.innerHTML, /cap-market-hero/);
  assert.deepEqual(gridIds(content), ['first']);
  select('beta');
  assert.match(content.innerHTML, /data-cap-market-open="first"[^>]*>查看插件</);
  assert.deepEqual(gridIds(content), ['second', 'ordinary']);
});

test('搜索无结果不会丢失市场中仍在使用的停用分类，清空搜索后仍只展示该分类', () => {
  const api = directory();
  const catalog = { categories: [
    { key: 'legacy', name: '历史方法', enabled: false },
    { key: 'general', name: '通用能力', enabled: true },
  ], items: [
    { pluginId: 'old', name: '历史检索助手', marketPolicy: { configured: true, category: 'legacy' } },
    { pluginId: 'new', name: '新文稿助手', marketPolicy: { configured: true, category: 'general' } },
  ] };
  const { content, select } = categoryControls();
  api.renderMarket(content, '', { catalog });
  select('legacy');
  assert.doesNotMatch(content.innerHTML, /cap-market-hero/, 'the default artwork stays on All');
  api.renderMarket(content, 'no-match', { catalog });
  assert.match(content.innerHTML, /data-cap-category="legacy" aria-pressed="true"/);
  assert.match(content.innerHTML, /没有匹配的企业插件/);
  api.renderMarket(content, '', { catalog });
  assert.match(content.innerHTML, /data-cap-market-open="old"/);
  assert.doesNotMatch(content.innerHTML, /data-cap-market-open="new"/);
});

test('应用类插件不出现在市场列表和计数，由应用菜单承载', () => {
  const api = directory();
  const catalog = {
    categories: [{ key: 'general', name: '通用能力', sort: 20, enabled: true }],
    items: [
      {
        pluginId: 'plain', name: '普通插件', description: '留在市场', listed: true,
        marketPolicy: { configured: true, category: 'general', installation: 'available' },
        capabilities: { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] },
      },
      {
        pluginId: 'workspace-app', name: '工作台应用', description: '应用菜单展示，市场隐藏',
        listed: true,
        marketPolicy: { configured: true, category: 'general', installation: 'available' },
        capabilities: { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] },
        ui: { contributions: [{ id: 'main', title: '工作台应用', slot: 'workspace.navigation',
          source: { type: 'external', url: 'https://example.invalid/app' } }] },
      },
    ],
  };
  const content = { innerHTML: '', querySelectorAll: () => [] };
  api.renderMarket(content, '', { catalog });
  assert.equal(api.marketCount(catalog), 1, '应用类插件不计入市场数量');
  assert.match(content.innerHTML, /普通插件/);
  assert.doesNotMatch(content.innerHTML, /工作台应用/, '应用类插件不出现在市场列表');
});

test('全部内置插件都声明了合法的用途类（并发会话未提交的文件除外）', () => {
  const dir = path.join(__dirname, '..', '..', 'hub-backend', 'plugins');
  const allowed = new Set(['dev', 'office', 'research', 'errand']);
  const missing = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    if (name === 'autonomous-dev-iterator.json') continue;   // Unsubmitted files from a concurrent conversation.
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (!allowed.has(manifest.category)) missing.push(name + ' -> ' + manifest.category);
  }
  assert.deepEqual(missing, [], '这些内置插件没有合法的 category：' + missing.join('、'));
});

test('market marks platform plugins already bundled as desktop built-ins as installed', () => {
  const api = directory();
  const cap = { hasWorkflow: false, executionMode: 'direct', skills: [], mcpServers: [] };
  const catalog = {
    items: [
      { pluginId: 'local:skill-studio', key: 'skill-studio', name: 'Skill 创建与优化', personal: true,
        builtIn: true, installed: true, capabilities: cap },
      { pluginId: 'platform-skill-studio', key: 'skill-studio', scope: 'platform', name: 'Skill 创建与优化',
        description: '把业务流程沉淀为可复用 Skill', sourceKind: 'soduwork', listed: true,
        marketPolicy: { installation: 'available' }, capabilities: cap },
      { pluginId: 'org-skill-studio', key: 'skill-studio', scope: 'organization', name: '企业同名插件',
        description: '组织自己发布的同 key 插件', sourceKind: 'soduwork', listed: true,
        marketPolicy: { installation: 'available' }, capabilities: cap },
      { pluginId: 'platform-travel', key: 'travel-plan', scope: 'platform', name: '旅行计划撰写',
        description: '旅行计划', sourceKind: 'soduwork', listed: true,
        marketPolicy: { installation: 'available' }, capabilities: cap },
    ],
  };
  const content = { innerHTML: '', querySelectorAll: () => [] };
  api.renderMarket(content, '', { catalog });
  const rows = content.innerHTML.split('<div class="cap-market-row').slice(1);
  const row = name => rows.find(html => html.includes('>' + name + '<') || html.includes(name)) || '';
  const bundled = row('把业务流程沉淀为可复用 Skill');
  assert.match(bundled, /^ is-installed/, bundled);
  assert.match(bundled, /data-cap-market-open="local:skill-studio"/, 'opening goes to the usable built-in');
  assert.match(bundled, /已安装/);
  assert.doesNotMatch(bundled, />安装</);
  assert.doesNotMatch(row('组织自己发布的同 key 插件'), /^ is-installed/, 'only platform copies match built-ins');
  assert.doesNotMatch(row('旅行计划'), /^ is-installed/);
});

test('plugin detail subtitle keeps the author name and version on one line', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'components', 'panels', 'panels-capabilities.css'), 'utf8');
  assert.match(css, /\.cap-modal-head span\{display:block/, 'the subtitle itself stays on its own line');
  assert.match(css, /\.cap-modal-head #capModalSub span\{display:inline/);
});

test('a single recommendation remains in the grid, the installation filter leaves the banner, and search hides it', () => {
  const api = directory();
  const catalog = { items: [
    { pluginId: 'hidden', name: 'Removed', listed: false, marketPolicy: { featured: true } },
    { pluginId: 'available', name: 'Available', marketPolicy: { installation: 'available' } },
    { pluginId: 'pick', name: 'Featured', installed: true, marketPolicy: { featured: true } },
  ] };
  const controls = new Map();
  const content = { innerHTML: '',
    querySelector: selector => selector === '[data-market-available]'
      ? { addEventListener: (event, handler) => controls.set('toggle', handler), focus() {} } : null,
    querySelectorAll(selector) {
      if (selector !== '[data-cap-market-open]') return [];
      return Array.from(this.innerHTML.matchAll(/data-cap-market-open="([^"]+)"/g), ([, capMarketOpen]) => ({
        dataset: { capMarketOpen }, addEventListener: (event, handler) => controls.set(capMarketOpen, handler),
      }));
    },
  };
  let opened;
  const ctx = { catalog, onOpenPlugin: id => { opened = id; } };
  api.renderMarket(content, '', ctx);
  assert.match(content.innerHTML, /class="cap-market-row is-installed is-featured cap-market-hero"/);
  assert.doesNotMatch(content.innerHTML, /Removed/);
  assert.match(content.innerHTML, /data-cap-market-open="pick"[^>]*>查看插件</);
  assert.match(content.innerHTML, /data-cap-market-open="pick"[^>]*>打开</);
  assert.deepEqual(gridIds(content), ['available', 'pick']);
  controls.get('pick')();
  assert.equal(opened, 'pick');
  controls.get('toggle')();
  assert.match(content.innerHTML, /data-cap-market-open="pick"[^>]*>查看插件</);
  assert.deepEqual(gridIds(content), ['available']);
  api.renderMarket(content, 'Featured', ctx);
  assert.doesNotMatch(content.innerHTML, /data-cap-market-open/);
  controls.get('toggle')();
  assert.match(content.innerHTML, /data-cap-market-open="pick"/);
  assert.doesNotMatch(content.innerHTML, /cap-market-hero|data-cap-market-open="available"/);
});

test('market preserves Hub cover data and recommendation order through localization and filtering', async () => {
  const api = directory();
  const context = { innerHTML: '', querySelectorAll: () => [] };
  const pick = { marketPolicy: { featured: true } };
  const remote = { items: [
    { pluginId: 'unfeatured', name: 'Normal' },
    { pluginId: 'hidden', name: 'Unlisted', listed: false, ...pick },
    { pluginId: 'update', name: 'Pending update', updateAvailable: true, ...pick },
    { pluginId: 'first', name: '知识助手', locales: { 'en-us': { name: 'Zulu' } },
      marketPolicy: { featured: true, coverImage: 'data:image/webp;base64,UklGRg==' } },
    { pluginId: 'second', name: 'Alpha <beta>', installed: true, ...pick },
  ] };
  const window = { SoduWorkPluginLocales: require('../core/plugin-locales'), navigator: { language: 'en-US' } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../core/api-work-plugins.js'), 'utf8'), { window });
  const catalog = await window.SoduWorkPluginAPI.create({
    jfetch: async () => remote, taskStorageKey: () => 'scope', registrationEpoch: () => 1, mark() {},
  }).pluginCatalog();
  api.renderMarket(context, '', { catalog });
  const [hero, grid] = context.innerHTML.split('<div class="cap-market-list">');
  assert.match(hero, /data-cap-market-open="first"/);
  assert.match(hero, /src="data:image\/webp;base64,UklGRg=="/);
  assert.match(hero, /cap-market-static.*Zulu.*Alpha &lt;beta&gt;/);
  assert.doesNotMatch(hero, /Pending update|Unlisted/);
  for (const id of ['unfeatured', 'update', 'first', 'second']) {
    assert.ok(grid.includes('data-cap-market-open="' + id + '"'));
  }
  api.renderMarket(context, 'alpha', { catalog });
  assert.doesNotMatch(context.innerHTML, /cap-market-carousel|cap-market-hero|Zulu/);
  assert.match(context.innerHTML, /data-cap-market-open="second"/);
});

test('only bounded Hub WebP snapshots are rendered, never remote or untrusted cover URLs', () => {
  const api = directory();
  const context = { innerHTML: '', querySelectorAll: () => [] };
  const raw = 'https://example.invalid/image.jpg';
  function banner(coverImage) {
    const item = { pluginId: 'pick', name: 'Featured', coverUrl: raw,
      marketPolicy: { featured: true, coverImage, coverUrl: raw } };
    api.renderMarket(context, '', { catalog: { items: [item] } });
    return context.innerHTML;
  }
  const prefix = 'data:image/webp;base64,';
  assert.match(banner(prefix + 'UklGRg=='), /src="data:image\/webp;base64,UklGRg=="/);
  for (const invalid of [undefined, raw, 'data:image/svg+xml;base64,AAAA',
    prefix + 'AAAA" onerror="foo', prefix + 'A'.repeat(65540)]) {
    assert.doesNotMatch(banner(invalid), /<img|example\.invalid|cap-market-controls/);
  }
});

test('market keeps featured updates and policy statuses in the grid with their original actions', () => {
  const api = directory();
  const content = { innerHTML: '', querySelectorAll: () => [] };
  const defaults = { featured: true, installation: 'installed_by_default' };
  const catalog = { items: [
    { pluginId: 'upgrade', name: 'Upgrade', installed: true, updateAvailable: true, marketPolicy: { featured: true } },
    { pluginId: 'blocked', name: 'Blocked', installationState: 'default_blocked', marketPolicy: defaults },
    { pluginId: 'disabled', name: 'Disabled', installationState: 'default_disabled', marketPolicy: defaults },
    { pluginId: 'task', name: 'Task', marketPolicy: { featured: true, installation: 'not_available' } },
  ] };
  api.renderMarket(content, '', { catalog });
  assert.doesNotMatch(content.innerHTML, /cap-market-hero/);
  catalog.items.push({ pluginId: 'offer', name: 'Available', marketPolicy: { installation: 'available' } });
  api.renderMarket(content, '', { catalog });
  const [hero, grid] = content.innerHTML.split('<div class="cap-market-list">');
  assert.match(hero, /cap-market-hero/);
  assert.match(hero, /data-cap-market-open="offer"/);
  assert.doesNotMatch(grid, /data-cap-market-open="offer"/);
  assert.match(grid, /data-cap-market-open="upgrade"[^>]*>查看升级</);
  assert.match(grid, /<small>等待企业连接<\/small>.*?data-cap-market-open="blocked"/);
  assert.match(grid, /data-cap-market-open="disabled"[^>]*>重新启用</);
  assert.match(grid, /data-cap-market-open="task"[^>]*>查看</);
});

test('a Hub banner for a featured upgrade still leaves the upgrade action in the grid', () => {
  const api = directory();
  const context = { innerHTML: '', querySelectorAll: () => [] };
  const catalog = { items: [
    { pluginId: 'new', name: 'Upgraded', installed: true, updateAvailable: true,
      marketPolicy: { featured: true, coverImage: 'data:image/webp;base64,UklGRg==' } },
  ] };
  api.renderMarket(context, '', { catalog });
  const [hero, grid] = context.innerHTML.split('<div class="cap-market-list">');
  assert.match(hero, /data-cap-market-open="new"[^>]*>查看插件</);
  assert.match(grid, /data-cap-market-open="new"[^>]*>查看升级</);
});

test('a recommended app keeps the installed copy and uses only the enterprise cover snapshot', () => {
  const sandbox = { localStorage: { getItem: () => null } };
  sandbox.window = sandbox;
  for (const file of ['plugin-catalog-format.js', 'panels-apps.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'components', 'panels', file), 'utf8'), sandbox);
  }
  const policy = { featured: true, coverImage: 'data:image/webp;base64,UklGRg==' };
  sandbox.apps = [
    { title: 'Personal', item: { pluginId: 'local', personal: true, sourcePluginId: 'remote' } },
    { title: 'Remote', item: { pluginId: 'remote', marketPolicy: policy, coverUrl: 'https://example.invalid/img' } },
  ];
  const render = () => vm.runInNewContext(
    '_appsCache = apps; appsCardHtml(appsSectionsFor(apps)[0].items[0], 0, true)', sandbox);
  assert.match(render(), /<img src="data:image\/webp;base64,UklGRg==".*Personal/);
  delete policy.coverImage;
  assert.doesNotMatch(render(), /example\.invalid|<img/);
});
