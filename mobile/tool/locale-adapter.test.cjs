'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const base = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(base, 'shared-conversation/locale-adapter.js'), 'utf8');
function fixture() {
  const nodes = [], events = new Map();
  class Element {
    constructor(selectors, text = '', attrs = {}, protectedContent = false) {
      this.selectors = selectors; this.attrs = {...attrs}; this.protectedContent = protectedContent;
      this.childNodes = [{nodeType: 3, nodeValue: text}]; this.value = '';
    }
    matches(selector) { return this.selectors.includes(selector); }
    closest() { return this.protectedContent ? this : null; }
    hasAttribute(key) { return key in this.attrs; }
    getAttribute(key) { return this.attrs[key] ?? null; }
    setAttribute(key, value) { this.attrs[key] = value; }
    get text() { return this.childNodes[0].nodeValue; }
    set text(value) { this.childNodes[0].nodeValue = value; }
  }
  let callback, observing = false;
  const document = {body: {}, documentElement: {}, readyState: 'complete',
    querySelectorAll: selector => nodes.filter(node => selector.split(',').some(part => node.matches(part)))};
  const global = {document,
    SoduWorkI18n: {getLocale: () => 'zh-CN', translateText: (value, locale) => locale === 'en-US'
      ? ({'发送': 'Send', '选择模型': 'Choose model', '正在加载…': 'Loading…', '下载': 'Download'}[value] || value) : value},
    addEventListener: (name, listener) => events.set(name, listener),
    removeEventListener: (name, listener) => { if (events.get(name) === listener) events.delete(name); },
    MutationObserver: class {
      constructor(listener) {callback = listener;}
      observe() {observing = true;}
      disconnect() {observing = false;}
    },
  };
  vm.runInNewContext(source, {window: global});
  return {global, document, add(selectors, text, attrs, protect) {
    const node = new Element(selectors, text, attrs, protect); nodes.push(node); return node;
  }, mutate() {if (observing) callback();}, locale(value) {events.get('soduwork-locale-change')?.({detail: {locale: value}});}};
}
test('fixed model controls switch languages and restore their original Chinese', () => {
  const f = fixture(), heading = f.add(['.nmodel-heading b'], '选择模型');
  const search = f.add(['.nmodel-search input'], '', {placeholder: '搜索可用模型', 'aria-label': '搜索模型'});
  search.value = '员工输入不应改变';
  f.locale('en-US');
  assert.equal(heading.text, 'Choose model');
  assert.equal(search.attrs.placeholder, 'Search available models');
  assert.equal(search.value, '员工输入不应改变');
  f.locale('zh-CN');
  assert.equal(heading.text, '选择模型'); assert.equal(search.attrs.placeholder, '搜索可用模型');
});
test('late menus and PC updates translate without restoring stale state', () => {
  const f = fixture(); f.locale('en-US');
  const status = f.add(['.nmodel-message'], '正在加载…'); f.mutate();
  assert.equal(status.text, 'Loading…');
  status.text = '没有匹配的可用模型'; f.mutate();
  assert.equal(status.text, 'No available models match your search');
  f.locale('zh-CN'); assert.equal(status.text, '没有匹配的可用模型');
});
test('location guidance switches languages without translating device names', () => {
  const f = fixture();
  const original = '暂无可用执行位置。请在电脑客户端登录同一账号，或检查云端执行环境。';
  const hint = f.add(['.mobile-target-list p'], original);
  const label = f.add(['.mobile-target-copy strong'], '云端');
  const name = f.add(['.mobile-target-copy small'], '我的电脑');
  f.locale('en-US');
  assert.match(hint.text, /^No execution locations/);
  assert.equal(label.text, 'Cloud');
  assert.equal(name.text, '我的电脑');
  f.locale('zh-CN');
  assert.equal(hint.text, original);
});
test('user messages, model names, Agent names, filenames and tool contents remain untouched', () => {
  const f = fixture();
  const untouched = [
    f.add(['.nmd'], '选择模型'), f.add(['#nchatRuntimeName'], '选择模型'),
    f.add(['[data-model-name]'], '选择模型'), f.add(['.mtv-heading h2'], '文件路径'),
    f.add(['.mtv-code'], '发送'), f.add(['.wc-more-plugin'], '发送'),
    f.add(['.nmodel-heading b'], '选择模型', {}, true),
  ];
  const values = untouched.map(node => node.text);
  f.locale('en-US'); f.mutate(); f.locale('zh-CN');
  assert.deepEqual(untouched.map(node => node.text), values);
});
test('model accessibility template preserves the literal model label', () => {
  const f = fixture(), model = f.add(['.nmodel-button'], '', {'aria-label': '模型：选择模型 · 用于之后发送的消息'});
  f.locale('en-US'); assert.equal(model.attrs['aria-label'], 'Model: 选择模型 · Used for subsequent messages');
  model.setAttribute('aria-label', '模型：研发模型 B · 用于之后发送的消息'); f.mutate();
  assert.equal(model.attrs['aria-label'], 'Model: 研发模型 B · Used for subsequent messages');
  f.locale('zh-CN'); assert.equal(model.attrs['aria-label'], '模型：研发模型 B · 用于之后发送的消息');
});
test('translation keeps icons and unknown server error text unchanged', () => {
  const f = fixture(), button = f.add(['.mtv-file-button'], '查看已同步文件');
  const icon = {nodeType: 1, tagName: 'SVG'}; button.childNodes.push(icon);
  const error = f.add(['#conversationNotice'], '无法连接 https://internal/model?id=17');
  f.locale('en-US'); assert.equal(button.text, 'View synced file');
  assert.equal(button.childNodes[1], icon); assert.equal(error.text, '无法连接 https://internal/model?id=17');
});
test('receipt copy translates while literal filenames and diagnostics remain intact', () => {
  const f = fixture();
  const status = f.add(['[data-mobile-delivery-copy]'], '成果已收集，可查看或下载。');
  const details = f.add(['[data-mobile-delivery-copy]'], '查看错误详情');
  const emptyDraft = f.add(['[data-mobile-delivery-copy]'], '本轮未生成草稿文件，暂时无法安装。');
  const continuePlugin = f.add(['[data-mobile-delivery-copy]'], '继续制作');
  const file = f.add(['[data-mobile-delivery-copy]'], '下载.txt', {}, true);
  const error = f.add(['[data-mobile-delivery-copy]'], '成果字段不正确：title', {}, true);
  f.locale('en-US');
  assert.equal(status.text, 'Deliverables collected. Ready to view or download.');
  assert.equal(details.text, 'View error details');
  assert.equal(emptyDraft.text, 'No draft file was created in this turn. Installation is unavailable.');
  assert.equal(continuePlugin.text, 'Continue creating');
  assert.equal(file.text, '下载.txt');
  assert.equal(error.text, '成果字段不正确：title');
  f.locale('zh-CN');
  assert.equal(status.text, '成果已收集，可查看或下载。');
  assert.equal(details.text, '查看错误详情');
  assert.equal(emptyDraft.text, '本轮未生成草稿文件，暂时无法安装。');
  assert.equal(continuePlugin.text, '继续制作');
});

test('destroy removes locale and mutation handlers', () => {
  const f = fixture(), status = f.add(['.nmodel-message'], '正在加载…');
  f.global.SoduWorkMobileLocale.destroy(); f.locale('en-US'); f.mutate();
  assert.equal(status.text, '正在加载…');
});
test('official desktop catalogs are included before locale state without enabling whole-page scanning', () => {
  const {scripts} = require('../shared-conversation/manifest.cjs');
  assert.ok(scripts.indexOf('core/locales/en-US.js') < scripts.indexOf('core/i18n.js'));
  assert.ok(scripts.includes('core/locales/en-US-chat.js'));
  assert.equal(scripts.includes('core/i18n-dom.js'), false);
  const build = fs.readFileSync(path.join(base, 'tool/build-shared-conversation.cjs'), 'utf8');
  assert.ok(build.indexOf('<script src="locale-adapter.js') < build.indexOf('<script src="entry.js'));
  assert.equal(build.match(/'locale-adapter.js'/g).length, 2);
});
