'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function fixture() {
  const classes = new Set(), clicks = new Set(), timers = new Map(), opened = [];
  let nextTimer = 0;
  const bubble = {
    textContent: '', style: {}, offsetWidth: 180, offsetHeight: 70,
    classList: { add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)) },
    addEventListener: (type, handler) => { assert.equal(type, 'click'); clicks.add(handler); },
    removeEventListener: (_type, handler) => clicks.delete(handler),
  };
  const pet = { isConnected: true, style: {}, rect: { left: 300, top: 300, bottom: 372, width: 72, height: 72 },
    getBoundingClientRect() { return this.rect; } };
  const context = {
    cfg: { petVisible: true }, pet,
    document: { getElementById: id => id === 'petBubble' ? bubble : id === 'pet' ? pet : null },
    window: { innerWidth: 1000, innerHeight: 800 },
    getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: '1', ...el.style }),
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    openDetailEntry: id => opened.push(id),
  };
  vm.createContext(context);
  const petCode = source('components/pet/pet-ui.js');
  vm.runInContext(petCode.slice(petCode.indexOf('/* Speech bubbles. */'), petCode.indexOf('/* Reaction animation. */')), context);
  const settingsCode = source('components/settings/settings.js');
  vm.runInContext(settingsCode.slice(settingsCode.indexOf('function applyPetVisible()'),
    settingsCode.indexOf('/* Refresh dock visibility')), context);
  return { context, bubble, pet, classes, clicks, timers, opened,
    expire() { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback(); } };
}

test('business bubbles require an enabled, rendered, visible pet', () => {
  const mutations = [
    f => { f.context.cfg.petVisible = false; },
    f => { delete f.context.cfg.petVisible; },
    f => { f.pet.style.display = 'none'; },
    f => { f.pet.style.visibility = 'hidden'; },
    f => { f.pet.style.visibility = 'collapse'; },
    f => { f.pet.style.opacity = '0'; },
    f => { f.pet.isConnected = false; },
    f => { f.pet.rect.width = 0; },
    f => { f.pet.rect.height = 0; },
    f => { f.pet.rect.left = 1000; },
    f => { f.pet.rect.top = 800; },
    f => { f.pet.rect.left = -72; },
    f => { f.pet.rect.top = -72; },
  ];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f);
    assert.equal(f.context.canShowPetNotice(), false);
    assert.equal(f.context.showPetNotice('Incoming message', 5000, { taskId: 'task-1' }), false);
    assert.equal(f.classes.has('show'), false);
    assert.equal(f.clicks.size, 0);
    assert.equal(f.timers.size, 0);
  }
});

test('visible business bubble stays passive and expires cleanly', () => {
  const f = fixture();
  assert.equal(f.context.showPetNotice('Ready to review', 6000, { taskId: 'task-1' }), true);
  assert.equal(f.bubble.textContent, 'Ready to review');
  assert.equal(f.classes.has('show'), true);
  assert.equal(f.clicks.size, 0);
  assert.equal(f.timers.size, 1);
  f.expire();
  assert.deepEqual(f.opened, []);
  assert.equal(f.classes.has('show'), false);
  assert.equal(f.clicks.size, 0);
  assert.equal(f.timers.size, 0);
});

test('disabling the pet immediately removes an active notice and its click action', () => {
  const f = fixture();
  f.context.showPetNotice('Ready to review', 5000, { taskId: 'task-1' });
  f.context.cfg.petVisible = false;
  f.context.applyPetVisible();
  assert.equal(f.pet.style.display, 'none');
  assert.equal(f.classes.has('show'), false);
  assert.equal(f.classes.has('undoable'), false);
  assert.equal(f.clicks.size, 0);
  assert.equal(f.timers.size, 0);
  f.context.cfg.petVisible = true;
  f.context.applyPetVisible();
  assert.equal(f.classes.has('show'), false, 'enabling the pet does not resurrect a dismissed notice');
});

test('replacing a legacy notice clears its stale click action', () => {
  const f = fixture();
  const staleOpen = () => f.opened.push('stale-task');
  f.bubble._openHandler = staleOpen;
  f.clicks.add(staleOpen);
  f.context.showPetNotice('Ready to review', 5000, { taskId: 'task-1' });
  assert.equal(f.clicks.size, 0);
  f.expire();
  assert.equal(f.classes.has('show'), false);
  assert.equal(f.clicks.size, 0);
  assert.equal(f.timers.size, 0);
});

test('hiding the pet also cancels an undo bubble and both pending timers', () => {
  const f = fixture(); let undone = 0;
  f.context.petSayUndo('Removed', () => undone++);
  assert.equal(f.timers.size, 2);
  f.context.cfg.petVisible = false;
  f.context.applyPetVisible();
  assert.equal(f.classes.has('show'), false);
  assert.equal(f.clicks.size, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(undone, 0);
});

test('operation feedback always delegates to the shared toast route', () => {
  const f = fixture(), feedback = [];
  f.context.window.SoduWorkNotifications = { feedback: (...args) => feedback.push(args) };
  f.context.petSay('Saved', 2500);
  f.context.cfg.petVisible = false;
  f.context.petSay('Copied', 3000);
  assert.deepEqual(feedback, [['Saved', 2500], ['Copied', 3000]]);
  assert.equal(f.classes.has('show'), false);
  assert.equal(f.timers.size, 0);
});

test('undo delegates its callback to the toast while the pet is disabled', () => {
  const f = fixture(), actions = []; let undone = 0;
  f.context.cfg.petVisible = false;
  f.context.window.SoduWorkNotifications = { undo: (...args) => actions.push(args) };
  f.context.petSayUndo('Removed', () => undone++, 6000);
  assert.equal(actions[0][0], 'Removed');
  assert.equal(actions[0][2], 6000);
  actions[0][1]();
  assert.equal(undone, 1);
  assert.equal(f.classes.has('show'), false);
});

test('compatibility undo is clickable only while a visible pet can anchor it', () => {
  const f = fixture(); let undone = 0;
  assert.equal(f.context.petSayUndo('Removed', () => undone++), true);
  [...f.clicks][0]({ stopPropagation() {} });
  assert.equal(undone, 1);
  assert.equal(f.clicks.size, 0);
  assert.equal(f.timers.size, 0);
  f.context.cfg.petVisible = false;
  assert.equal(f.context.petSayUndo('Removed again', () => undone++), false);
  assert.equal(f.classes.has('show'), false);
});

test('desktop initialization no longer schedules a startup greeting', async () => {
  const delayed = [], spoken = [];
  const context = {
    tasks: [], cfg: { tube: 'saved', character: 'bear' }, window: {},
    initData: async () => {}, render() {}, _probeTeamCap() {}, watchClientUpdateNotices() {},
    setTimeout: callback => delayed.push(callback), setInterval() {},
    petSay: message => spoken.push(message),
  };
  const app = source('app/app.js'), start = app.indexOf('(async function init()');
  const end = app.indexOf('})();', start) + '})();'.length;
  await vm.runInNewContext(app.slice(start, end), context);
  delayed.forEach(callback => callback());
  assert.deepEqual(spoken, []);
});
