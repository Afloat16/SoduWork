'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const composer = read('components/panels/panels-compose.js');
const surface = read('components/panels/compose-surface.js');
const shell = read('components/panels/work-composer.js');
const css = read('components/panels/work-composer.css');
const chatCss = read('components/panels/panels-chat.css');
const intentCss = read('components/panels/work-intent.css');

test('workspace navigation reads the compose stage while titlebar flow stays independent', () => {
  const navigation = read('components/workspace/workspace-navigation.css');
  assert.doesNotMatch(navigation, /:has\([^)]*#composePanel/);
  assert.match(navigation, /\[data-compose-stage=["']compose["']\]/);
  assert.doesNotMatch(read('components/skin-manager/skin-flow.css'), /#composePanel|data-compose-stage|data-workspace-view/);
});

test('new composer groups add/access/workspace separately from compact model and Agent controls', () => {
  assert.match(composer, /querySelector\('\.wc-tools'\)\.appendChild\(more\)/);
  assert.match(composer, /toolbarContext\.insertBefore\(permission, workspace\)/);
  assert.match(composer, /morePop\.appendChild\(intent\)/);
  assert.match(composer, /runtimeWrap\.appendChild\(runtime\)/);
  assert.match(composer, /actions\.insertBefore\(model, send\)/);
  assert.match(composer, /actions\.insertBefore\(runtimeWrap, send\)/);
  assert.doesNotMatch(composer, /toolbarContext\.insertBefore\(model,/);
  assert.match(css, /\.wc-actions>\.cp-modelwrap\{[^}]*max-width:100%/);
  assert.match(css, /\.wc-actions>\.cp-modelwrap>\.cp-modelbtn>span\{[^}]*text-overflow:clip[^}]*white-space:normal/);
  assert.doesNotMatch(composer, /morePop\.appendChild\(model\)/);
  assert.match(shell, /o\.id !== 'cpWorkspace'/);
});

test('active model trigger is compact without shrinking its label or model list', () => {
  const declarations = (rule, name) => rule.split(';').map(s => s.trim()).filter(s => s.startsWith(name + ':'));
  const models = [...chatCss.matchAll(/(?:@media\s*\(max-width:\s*(\d+px)\)\s*\{\s*)?\.nmodel\s*\{([^}]*)\}/g)];
  assert.deepEqual(models.map(([, breakpoint]) => breakpoint), [undefined, '720px', '480px']);
  assert.deepEqual(models.map(([, , rule]) => declarations(rule, 'max-width')), [
    ['max-width:164px'], ['max-width:142px'], ['max-width:112px'],
  ]);
  assert.match(css, /\.nbox\.work-composer \.nmodel\{max-width:120px\}/);
  const buttons = [...chatCss.matchAll(/\.nmodel-button\s*\{([^}]*)\}/g)];
  assert.deepEqual(buttons.flatMap(([, rule]) => declarations(rule, 'gap')), ['gap:5px']);
  assert.match(chatCss, /\.nmodel-button\{[^}]*max-width:100%[^}]*font-size:max\(var\(--font-min-readable,\s*14\.5px\),\s*var\(--ui-font-13,\s*13px\)\)/);
  assert.match(chatCss, /\.nmodel-button>span\{[^}]*min-width:0[^}]*text-overflow:ellipsis/);
  assert.match(chatCss, /\.nmodel-button>svg\{[^}]*width:12px;height:12px;flex:none/);
  assert.match(chatCss, /\.nmodel-pop\{[^}]*width:min\(368px,calc\(100vw - 28px\)\)/);
});

test('model labels distinguish sources without repeating billing and protocol metadata', () => {
  const window = {};
  require('node:vm').runInNewContext(read('components/panels/panels-compose-model-picker.js'), { window });
  const { modelPresentation } = window.ComposeModelPicker;
  const runtime = { id: 'codex-harness', modelMode: 'managed' };
  const model = { label: 'shared-model', providerKind: 'openai-compat', providerName: 'Test gateway' };
  const local = modelPresentation(runtime, { ...model, name: 'local:test', own: true });
  const account = modelPresentation(runtime, { ...model, own: true, keyFrom: 'mine' });
  assert.equal(local.subtitle, '本机 · Test gateway');
  assert.equal(account.subtitle, '账号 · Test gateway');
  assert.match(account.details, /账号添加的模型.*Test gateway.*OpenAI 兼容.*自己的额度/);
  assert.doesNotMatch(local.details, /local:test/);
  assert.equal(modelPresentation({ vendorModels: true }, model).subtitle, 'SoduWork · Test gateway');
  assert.equal(modelPresentation({ vendorModels: true }, model, true).subtitle, 'Test gateway');
});

test('plus menu uses real file and plugin entry points', () => {
  assert.match(composer, /id="cpMoreFile"/);
  assert.doesNotMatch(surface, /id="cpMoreExecution"/);
  assert.match(surface, /WorkComposer\.executionMode\('data-execution'\)/);
  assert.match(shell, /executionMode\('data-chat-execution'\)/);
  assert.doesNotMatch(surface, /cp-execution-options/);
  assert.match(composer, /SoduWorkAPI\.pluginCatalog\(\)/);
  assert.match(composer, /WorkComposer\.pluginSection\('cpMorePlugins', 'cpMoreAllPlugins'\)/);
  assert.match(shell, /id="nchatFilePick"/);
  assert.match(shell, /pluginSection\('nchatMorePlugins', 'nchatPlugins'\)/);
});

test('add and mention menus align with the composer and stay within the workspace', () => {
  const {place} = require('../components/panels/compose-candidate-navigation');
  const view = {innerWidth: 1000, innerHeight: 800};
  const menu = {style: {}};
  const host = {
    closest: () => ({getBoundingClientRect: () => ({left: 200, top: 0, right: 960, bottom: 780})}),
    getBoundingClientRect: () => ({left: 240, width: 680, top: 365, bottom: 505}),
  };
  place(menu, host, view);
  assert.equal(menu.style.width, '680px');
  assert.equal(menu.style.left, '240px');
  assert.equal(menu.style.bottom, '440px');
  assert.equal(menu.style.top, 'auto');
  host.getBoundingClientRect = () => ({left: 180, width: 830, top: 100, bottom: 240});
  place(menu, host, view);
  assert.equal(menu.style.left, '208px');
  assert.equal(menu.style.width, '744px');
  assert.equal(menu.style.top, '245px');
  assert.equal(menu.style.bottom, 'auto');
});

test('default and active chat composers retain their input and toolbar dimensions', () => {
  assert.match(css, /work-composer\.cp-box\{width:min\(800px/);
  assert.match(css, /cp-box>\.wc-input\{height:auto;min-height:98px/);
  assert.match(css, /cp-box>\.wc-toolbar\{min-height:43px/);
  assert.match(chatCss, /min-height:68px/);
});

test('new conversation starter keeps a compact responsive input height', () => {
  assert.match(css, /#cpTask \.cp-box>\.wc-input\{min-height:clamp\(82px,10vh,100px\)/);
});

test('selected plugin capsules hide the scrolling placeholder rail', () => {
  assert.match(css, /\.nplugin-strip:not\(\[hidden\]\) ~ \.wc-placeholder-rail\{[^}]*opacity:0[^}]*visibility:hidden/);
  assert.match(css, /\.nplugin-strip:not\(\[hidden\]\) ~ \.wc-placeholder-track\{[^}]*animation-play-state:paused/);
});

test('workspace chevron can be removed without changing popup behavior', () => {
  assert.match(shell, /o\.popup && o\.chevron !== false/);
});

test('goal status rail shares the task surface below the add cap', () => {
  assert.match(chatCss, /\.nchat-compose-shell\{[^}]*gap:7px/);
  assert.match(chatCss, /\.nchat-main\{[^}]*--nchat-column-max:780px/);
  assert.match(chatCss, /\.nchat-footin\{width:min\(var\(--nchat-column-max\),100%\)/);
  assert.match(intentCss,
    /\.nqueue-goal-slot > \.wi-rail \{[^}]*min-height: 34px;[^}]*border-radius: 16px 16px 0 0/s);
});

test('transcript and composer share column width and responsive gutters without scrollbar centering drift', () => {
  assert.match(chatCss, /\.nchat-inner\{width:min\(var\(--nchat-column-max\),calc\(100cqw - 2 \* var\(--nchat-column-gutter\)\)\)/);
  assert.match(chatCss, /margin:0 0 0 max\(var\(--nchat-column-gutter\),calc\(\(100cqw - var\(--nchat-column-max\)\) \/ 2\)\)/);
  assert.match(chatCss, /\.nchat-foot\{[^}]*padding:10px var\(--nchat-column-gutter\) 20px/);
  assert.match(chatCss, /@container chat-column \(max-width:380px\)\{\.nchat-inner,\.nchat-foot\{--nchat-column-gutter:10px\}\}/);
});

test('a session memory chip pauses the rotating hint and restores the in-field placeholder', () => {
  assert.match(css, /\.work-composer:has\(> \.cmem-context-chip\) \.wc-placeholder-rail[^{]*\{[^}]*visibility:hidden/);
  assert.match(css, /\.work-composer:has\(> \.cmem-context-chip\) \.wc-placeholder-track[^{]*\{[^}]*animation-play-state:paused/);
  assert.match(css, /\.work-composer:has\(> \.cmem-context-chip\)>\.wc-input::placeholder\{color:var\(--ink-5\)/);
});

test('rotating placeholder yields to composer overlays', () => {
  assert.match(shell, /<kbd>\/<\/kbd>/);
  assert.match(shell, /<kbd>#<\/kbd>/);
  assert.match(shell, /<kbd>@<\/kbd>/);
  assert.match(shell, /\\u544a\\u8bc9 SoduWork \\u4f60\\u60f3\\u5b8c\\u6210\\u4ec0\\u4e48\\u2026/);
  assert.match(css, /wc-placeholder-item\.wc-placeholder-title\{[^}]*font-family:var\(--font-ui\);font-size:var\(--ui-font-13-5,\s*13\.5px\);font-weight:400/);
  assert.match(css, /cp-box>\.wc-placeholder-rail\{[^}]*--wc-placeholder-step:28px;font-size:var\(--ui-font-13-5,\s*13\.5px\)/);
  assert.match(css, /wc-placeholder-item\{[^}]*font-weight:400/);
  assert.match(css, /\.work-composer:has\(\.nplugin-strip:not\(\[hidden\]\)\) \.wc-placeholder-rail/);
  assert.match(css, /\.work-composer:has\(\.cp-skill-tags\.show\) \.wc-placeholder-rail/);
  assert.match(css, /\.work-composer:has\(\.wi-rail\.show\) \.wc-placeholder-rail/);
  assert.match(css, /\.work-composer:has\(\.catt-tray\.show\) \.wc-placeholder-rail/);
  assert.match(css, /\.work-composer:has\(\.nannotation-tray:not\(\[hidden\]\)\) \.wc-placeholder-rail/);
  assert.match(css, /\.work-composer:has\(\.nannotation-list:not\(\[hidden\]\)\) \.wc-placeholder-rail/);
});
