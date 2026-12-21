'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function element() {
  const listeners = {};
  return {
    dataset: {}, children: [], attributes: {}, classList: { add() {}, remove() {} },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(type, handler) { listeners[type] = handler; },
    emit(type, event = {}) { listeners[type](event); },
    focus() { this.focused = true; },
    setAttribute(key, value) { this.attributes[key] = value; }
  };
}

function setup(catalog) {
  const elements = Object.fromEntries(['companionsPanel', 'companionName', 'companionVisibleChk',
    'companionsHint', 'companionBehavior', 'companionEnabled', 'companionClick', 'companionIdle', 'companionIdleMinutes',
    'companionPreviewStatus', 'companionIdleDetails', 'companionIdleHint', 'companionIdleFlow', 'companionUntilRest', 'companionUntilSleep',
    'companionTryHint', 'companionTrySleep', '.companion-tabs', '.companions-body', '.companions-catalog', '.companion-model', '.companion-states', '.companion-actions', '.companion-size'
  ].map(key => [key, element()]));
  const panel = elements.companionsPanel;
  const strips = Array.from({ length: 3 }, () => ({ getAttribute() { return this.src; } }));
  elements.companionIdleFlow.querySelectorAll = () => strips;
  elements.companionIdleFlow.style = { setProperty() {} };
  panel.hidden = true;
  panel.querySelector = key => elements[key];
  const buttonsFor = (key, values) => values.map(value => ({ ...element(), dataset: { [key]: value } }));
  const tabs = buttonsFor('companionTab', ['appearance', 'behavior']);
  const follow = buttonsFor('companionFollow', ['gaze', 'fixed']);
  panel.querySelectorAll = key => ({ '[data-companion-tab]': tabs, '[data-companion-follow]': follow })[key];
  elements.companionBehavior.hidden = true;
  elements['.companions-catalog'].hidden = false;
  const document = Object.assign(element(), { hidden: false, createElement: element, getElementById: id => elements[id] });
  const cfg = { petVisible: false, petStyleId: 'ball', _lastSkinId: 'box-biz' };
  const items = catalog || [
    { group: 'assistant', id: 'assistant', name: '天青', renderer: 'three', width: 96, height: 152 },
    { group: 'still', id: 'ball', name: '玻璃球', renderer: 'static', width: 72, height: 72 },
    { group: 'animal', id: 'office-hamster', name: '加班仓鼠', renderer: 'three', width: 144, height: 152 },
  ];
  const mounts = [], writes = [], bindings = [], changes = [];
  const host = {
    ...element(), document, cfg,
    setTimeout(fn, ms) { host.pending = { fn, ms }; return fn; },
    clearTimeout(fn) { if (host.pending?.fn === fn) host.pending = null; },
    SoduWorkI18n: {
      translateText: text => text,
      t: (_, fallback, params) => fallback.replace(/\{(\w+)\}/g, (match, key) => params[key])
    },
    CompanionBehavior: {
      restSeconds: 10,
      preferences: config => ({enabled:true, follow:'gaze', click:true, idle:true, idleMinutes:5, ...config.petBehavior}),
      preview(container, instance, item, config, onSleep) {
        assert.equal(container, elements['.companion-model']);
        assert.equal(config, cfg);
        assert.equal(instance.id, item.id);
        const binding = {
          disposed: false, refreshes: 0, asleep: false,
          wake() { this.asleep = false; onSleep(false); },
          toggleSleep() { this.asleep = !this.asleep; onSleep(this.asleep, this.asleep ? 'resting' : 'ready'); return this.asleep; },
          refresh() { this.refreshes++; },
          dispose() {
            assert.equal(this.disposed, false);
            assert.equal(instance.disposed, false, 'release the behavior before the renderer');
            this.disposed = true;
          }
        };
        bindings.push(binding);
        return binding;
      }
    },
    applyCompanionBehavior(change) {
      changes.push({ ...change });
      cfg.petBehavior = { ...cfg.petBehavior, ...change };
      host.refreshCompanionSettings();
    },
    CompanionRegistry: {
      list: () => items,
      current: config => items.find(item => item.id === config.petStyleId),
      mount(container, id, options) {
        assert.equal(options.preview, true);
        const instance = { id, thumbnail: options.thumbnail, disposed: false, states: [],
          setState(state) { this.state = state; this.states.push(state); },
          dispose() { assert.equal(this.disposed, false); this.disposed = true; }
        };
        mounts.push(instance);
        return instance;
      }
    },
    applyPetStyle(id) { writes.push(id); cfg.petStyleId = id; host.refreshCompanionSettings(); }
  };
  vm.runInNewContext(read('components/settings/companions.js'), host);
  const groups = elements['.companions-catalog'].children;
  const buttons = () => groups.flatMap(group => group.children[1].children);
  const states = () => elements['.companion-states'].children;
  const active = () => mounts.filter(instance => !instance.disposed);
  return {host, cfg, panel, groups, buttons, states, elements, writes, mounts, active, bindings, changes, tabs, follow};
}

test('desktop companion navigation opens in the workspace and the separate preferences window', () => {
  const page = read('desk.html');
  assert.equal(page.split('id="companionsPanel"').length, 2);
  assert.match(page, /companions:'桌面伙伴'/);
  assert.match(page, /id="petVisibleChk">桌面伙伴<\/label>/);
  assert.match(page, /src="components\/settings\/companions\.js"/);
  assert.match(page, /href="components\/settings\/companions\.css"/);
  assert.match(page, /companion-renderer\.js"><\/script>\s*<script src="components\/pet\/companion-behavior\.js"/);
  assert.match(page, /<button [^>]*class="companion-model"[^>]*aria-describedby="companionTryHint"/);
  for (const key of ['Appearance', 'Behavior']) {
    assert.match(page, new RegExp('role="tab" id="companion' + key + 'Tab"[^>]*aria-controls="companion' + key + '"'));
    assert.match(page, new RegExp('role="tabpanel" id="companion' + key + '" aria-labelledby="companion' + key + 'Tab"'));
  }
  const boot = read('desk-boot.js');
  assert.match(boot, /companions:\s*'companionsPanel'/);
  assert.match(boot, /companions:\s*\(\) => window\.openCompanionSettings\(\)/);
  assert.match(boot, /companions:\s*'closeCompanionSettings'/);
  const state = require('../main/workspace-state.cjs').create();
  assert.equal(state.set('companions'), true);
  assert.equal(state.get(), 'companions');
});

test('the grouped picker mounts one preview and changing its action never saves a live state', () => {
  const f = setup();
  f.host.refreshCompanionSettings();
  assert.equal(f.mounts.length, 0, 'closed settings stay unloaded');
  f.host.openCompanionSettings();
  assert.deepEqual(f.groups.map(group => group.dataset.group), ['still', 'animal', 'assistant']);
  assert.deepEqual(f.groups.map(group => group.children[0].textContent), ['桌角小星球', '萌宠事务所', '搭子工作室']);
  assert.equal(f.active().filter(instance => instance.thumbnail).length, 3);
  assert.equal(f.elements['.companion-actions'].hidden, true);
  assert.equal(f.buttons()[0].attributes['aria-pressed'], 'true');
  f.buttons()[2].emit('click');
  assert.equal(f.elements.companionName.textContent, '天青');
  assert.equal(f.elements['.companion-actions'].hidden, false);
  assert.equal(f.elements['.companion-size'].textContent, '96 × 152 px');
  assert.equal(f.buttons()[0].attributes['aria-pressed'], 'false');
  assert.equal(f.buttons()[2].attributes['aria-pressed'], 'true');
  assert.equal(f.active().filter(instance => !instance.thumbnail).length, 1);
  const preview = f.active().at(-1);
  for (const button of f.states().slice(1)) button.emit('click');
  assert.deepEqual(preview.states, ['ready', 'working', 'resting', 'complete']);
  assert.equal(f.states()[3].attributes['aria-pressed'], 'true');
  f.host.refreshCompanionSettings();
  assert.equal(f.active().at(-1), preview, 'unrelated configuration changes preserve the preview');
  assert.deepEqual(f.writes, ['assistant']);
  assert.deepEqual(f.cfg, { petVisible:false, petStyleId:'assistant', _lastSkinId:'box-biz' });
});

test('completion returns to standing and switching character discards the old deadline', () => {
  const f = setup();
  f.cfg.petStyleId = 'assistant';
  f.host.openCompanionSettings();
  const complete = f.states()[3];
  complete.emit('click');
  assert.equal(f.host.pending.ms, 2600);
  f.host.pending.fn();
  assert.deepEqual(f.active().at(-1).states, ['ready', 'complete', 'ready']);
  assert.equal(f.states()[0].attributes['aria-pressed'], 'true');
  complete.emit('click');
  assert.equal(f.host.pending.ms, 2600);
  f.buttons()[1].emit('click');
  assert.equal(f.host.pending, null);
  assert.deepEqual(f.writes, ['office-hamster']);
});

test('the bundled roster contains only six orbs and two rows of four articulated characters', () => {
  const context = {};
  vm.runInNewContext(read('components/pet/companion-registry.js'), context);
  const items = context.CompanionRegistry.list();
  const f = setup(items);
  f.cfg.petStyleId = 'soduwork-logo';
  f.host.openCompanionSettings();
  assert.deepEqual(f.groups.map(group => group.children[1].children.length), [6, 4, 4]);
  assert.deepEqual(f.buttons().map(button => button.dataset.companionId), [
    'soduwork-logo', 'bear-vivid', 'box-biz', 'diamond-ice', 'bear-ruby', 'jade-orb',
    'soduwork-signature', 'red-panda', 'basketball-chick', 'office-hamster',
    'tianqing', 'yaochuan', 'silver-boy', 'silver-girl'
  ]);
  for (const item of items.filter(x => x.group !== 'still')) {
    assert.equal(item.renderer, 'three');
    assert.equal(item.capabilities.gaze, 'eyes');
    for (const url of [item.portrait, item.clip, item.poses]) {
      assert.ok(fs.statSync(path.join(__dirname, '..', url)).size > 0, url);
    }
    const clip = fs.readFileSync(path.join(__dirname, '..', item.clip));
    assert.ok(clip.includes('ANIM') && clip.indexOf('ANMF') !== clip.lastIndexOf('ANMF'), item.id);
  }
  for (const [id, name, size] of [['basketball-chick', '篮球小鸡', '136 × 152 px'], ['yaochuan', '曜川', '96 × 152 px']]) {
    const item = context.CompanionRegistry.get(id);
    assert.equal(item.renderer, 'three');
    assert.equal(item.capabilities.gaze, 'eyes');
    f.buttons().find(button => button.dataset.companionId === id).emit('click');
    assert.equal(f.elements.companionName.textContent, name);
    assert.equal(f.elements['.companion-size'].textContent, size);
    assert.deepEqual(f.active().filter(instance => !instance.thumbnail).map(instance => instance.id), [id]);
  }
  assert.deepEqual(f.writes, ['basketball-chick', 'yaochuan']);
});

test('opening a minimized window defers even the thumbnails until the first visible frame', () => {
  const f = setup();
  f.host.document.hidden = true;
  f.host.openCompanionSettings();
  assert.equal(f.mounts.length, 0);
  f.host.document.hidden = false;
  f.host.document.emit('visibilitychange');
  assert.equal(f.active().length, 4);
});

test('a hidden or closed picker releases its live preview, and restored choices never overwrite preferences', () => {
  const f = setup();
  f.host.openCompanionSettings();
  Object.assign(f.cfg, {petVisible:true, petStyleId:'office-hamster'});
  f.host.emit('soduwork-config-hydrated');
  assert.equal(f.elements.companionVisibleChk.checked, true);
  assert.equal(f.elements.companionName.textContent, '加班仓鼠');
  f.states().find(button => button.dataset.previewState === 'working').emit('click');
  f.host.document.hidden = true;
  f.host.document.emit('visibilitychange');
  assert.equal(f.active().length, 0);
  f.host.refreshCompanionSettings();
  f.host.emit('soduwork-config-hydrated');
  assert.equal(f.active().length, 0, 'hidden pages never remount even thumbnails');
  f.host.document.hidden = false;
  f.host.document.emit('visibilitychange');
  assert.deepEqual(f.active().at(-1).states, ['working']);
  f.host.emit('soduwork-locale-change');
  assert.equal(f.active().length, 4);
  f.host.closeCompanionSettings();
  assert.equal(f.panel.hidden, true);
  assert.equal(f.active().length, 0);
  f.host.emit('soduwork-store-hydrated');
  assert.equal(f.active().length, 0);
  f.host.openCompanionSettings();
  assert.equal(f.active().length, 4);
  f.host.emit('pagehide');
  assert.equal(f.active().length, 0);
  assert.deepEqual(f.writes, []);
  assert.ok(f.bindings.every(binding => binding.disposed));
});

test('switching tabs reuses the selected model, supports keyboard navigation and resets the sleep preview', () => {
  const f = setup();
  f.cfg.petStyleId = 'assistant';
  f.host.openCompanionSettings();
  const e = f.elements;
  f.states().find(button => button.dataset.previewState === 'working').emit('click');
  const instance = f.active().at(-1);
  const binding = f.bindings[0];
  let prevented = 0;
  const key = (index, name) => f.tabs[index].emit('keydown', { key: name, preventDefault() { prevented++; } });
  key(0, 'ArrowRight');
  assert.equal(e.companionBehavior.hidden, false);
  assert.equal(e.companionsHint.textContent, '设置伙伴的互动方式');
  assert.equal(e['.companions-catalog'].hidden, true);
  assert.equal(f.tabs[1].attributes['aria-selected'], 'true');
  assert.equal(f.tabs[1].focused, true);
  assert.equal(f.tabs[0].tabIndex, -1);
  assert.equal(instance.states.at(-1), 'ready');
  assert.equal(e.companionPreviewStatus.textContent, '互动预览 · 待命');
  assert.equal(e.companionUntilRest.textContent, '5 分钟后');
  assert.equal(e.companionUntilSleep.textContent, '10 秒后');
  assert.equal(e.companionTrySleep.hidden, false);
  assert.equal(e['.companion-model'].tabIndex, 0);
  assert.match(e.companionTryHint.textContent, /移动鼠标.*单击和连点/);
  e.companionTrySleep.emit('click');
  assert.equal(e.companionTrySleep.textContent, '唤醒');
  assert.equal(e.companionPreviewStatus.textContent, '互动预览 · 坐下休息');
  binding.wake();
  assert.equal(e.companionIdleFlow.dataset.current, 'ready');
  assert.equal(e.companionTrySleep.textContent, '试试打盹');
  e.companionTrySleep.emit('click');
  key(1, 'Home');
  assert.equal(binding.asleep, false);
  assert.equal(e['.companion-actions'].hidden, false);
  assert.equal(e['.companions-catalog'].hidden, false);
  assert.equal(e.companionTrySleep.hidden, true);
  key(0, 'ArrowLeft');
  assert.equal(f.tabs[1].tabIndex, 0);
  key(1, 'ArrowRight');
  assert.equal(f.tabs[0].tabIndex, 0);
  key(0, 'End');
  key(1, 'Tab');
  assert.equal(prevented, 5);
  assert.equal(f.active().at(-1), instance);
  assert.equal(f.bindings.length, 1);
  assert.ok(binding.refreshes > 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.changes, []);
  f.host.closeCompanionSettings();
  f.host.openCompanionSettings();
  assert.equal(f.tabs[0].attributes['aria-selected'], 'true');
  assert.equal(e.companionBehavior.hidden, true);
});

test('interaction controls patch only the chosen preference and respect the master and idle switches', () => {
  const f = setup();
  f.host.openCompanionSettings();
  const e = f.elements;
  f.tabs[1].emit('click');
  assert.equal(f.tabs[1].hidden, true);
  assert.equal(e['.companion-tabs'].hidden, true);
  assert.equal(e.companionBehavior.hidden, true);
  assert.equal(e['.companion-actions'].hidden, true);
  assert.equal(e['.companions-catalog'].hidden, false);
  assert.equal(f.bindings.length, 0);
  assert.equal(e.companionTrySleep.hidden, true);
  assert.equal(e['.companion-model'].tabIndex, -1);
  assert.equal(e.companionIdleMinutes.value, '5');
  assert.equal(f.follow[0].attributes['aria-pressed'], 'true');
  f.cfg.petStyleId = 'office-hamster';
  f.host.emit('soduwork-config-hydrated');
  assert.equal(e['.companion-tabs'].hidden, false);
  assert.equal(f.tabs[1].hidden, false);
  f.tabs[1].emit('click');
  assert.match(e.companionTryHint.textContent, /单击和连点/);
  assert.equal(e.companionTrySleep.hidden, false);
  const change = (input, checked) => { input.checked = checked; input.emit('change'); };
  e.companionIdleMinutes.value = '30';
  e.companionIdleMinutes.emit('change');
  assert.equal(e.companionUntilRest.textContent, '30 分钟后');
  change(e.companionIdle, false);
  assert.equal(e.companionIdleDetails.hidden, true);
  assert.equal(e.companionIdleMinutes.disabled, true);
  assert.equal(e.companionTrySleep.hidden, true);
  change(e.companionClick, false);
  assert.equal(e['.companion-model'].attributes['aria-disabled'], 'true');
  assert.match(e.companionTryHint.textContent, /移动鼠标/);
  f.follow[1].emit('click');
  assert.equal(f.follow[1].attributes['aria-pressed'], 'true');
  assert.equal(e.companionTryHint.hidden, true);
  change(e.companionEnabled, false);
  for (const control of [e.companionClick, e.companionIdle, e.companionIdleMinutes, ...f.follow]) {
    assert.equal(control.disabled, true);
  }
  assert.equal(e.companionEnabled.disabled, false);
  change(e.companionEnabled, true);
  assert.equal(e.companionIdleMinutes.disabled, true, 'the master switch retains the idle preference');
  assert.equal(e.companionClick.checked, false);
  assert.equal(f.follow[1].disabled, false);
  change(e.companionIdle, true);
  assert.equal(e.companionIdleDetails.hidden, false);
  assert.equal(e.companionIdleMinutes.value, '30');
  assert.equal(e.companionIdleMinutes.disabled, false);
  assert.deepEqual(f.changes, [
    {idleMinutes:30}, {idle:false}, {click:false}, {follow:'fixed'}, {enabled:false}, {enabled:true}, {idle:true}
  ]);
  assert.equal(f.cfg.petVisible, false);
  assert.equal(f.cfg._lastSkinId, 'box-biz');
  assert.equal(f.bindings.length, 1);
  f.cfg.petStyleId = 'ball';
  f.host.emit('soduwork-config-hydrated');
  assert.equal(f.bindings[0].disposed, true);
  assert.equal(e['.companion-tabs'].hidden, true);
  assert.equal(e.companionBehavior.hidden, true);
  assert.equal(e['.companions-catalog'].hidden, false);
  assert.equal(f.cfg.petBehavior.idleMinutes, 30);
  assert.deepEqual(f.writes, []);
});
