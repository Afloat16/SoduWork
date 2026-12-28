'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const handlers = new Map(), windowHandlers = new Map(), frames = new Map();
  const calls = { expand: 0, shrink: 0, begin: 0, end: 0, disarm: 0, positions: [] };
  const target = map => ({
    addEventListener: (name, cb) => map.set(name, cb),
    removeEventListener: (name, cb) => { if (map.get(name) === cb) map.delete(name); },
  });
  let nextFrame = 0;
  const sandbox = {
    document: target(handlers), window: { ...target(windowHandlers), innerWidth: 500, innerHeight: 500 },
    pet: { getBoundingClientRect: () => ({ left: 10, top: 10 }), offsetWidth: 30, offsetHeight: 30,
      classList: { add() {}, remove() {} }, style: {} },
    expandForOverlay: () => calls.expand++, shrinkFromOverlay: () => calls.shrink++,
    beginOverlayDrag: () => calls.begin++, endOverlayDrag: () => calls.end++,
    armGrabCursor() {}, disarmGrabCursor: () => calls.disarm++,
    setPetPos: (x, y) => calls.positions.push([x, y]),
    requestAnimationFrame: cb => { const id = ++nextFrame; frames.set(id, cb); return id; },
    cancelAnimationFrame: id => frames.delete(id),
    Date, Math, bubbleEventId: '',
  };
  const source = fs.readFileSync(path.join(__dirname, '../components/pet/pet-ui.js'), 'utf8');
  const begin = source.indexOf('/* Dragging. */');
  const end = source.indexOf('/* Update pet state. */', begin);
  assert.ok(begin >= 0 && end > begin);
  vm.runInNewContext(source.slice(begin, end), sandbox);
  const event = (x, y, options = {}) => ({ button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y,
    target: { closest: () => false }, preventDefault() {}, ...options });
  return { sandbox, calls, handlers, windowHandlers, frames, event };
}

test('lost release ends the drag when the mouse returns without a pressed button', () => {
  const f = fixture();
  f.sandbox._onPetPointerDown(f.event(0, 0));
  f.handlers.get('pointermove')(f.event(20, 20));
  assert.equal(f.calls.begin, 1);
  f.handlers.get('pointermove')(f.event(30, 30, { buttons: 0 }));
  assert.equal(f.calls.end, 1);
  assert.equal(f.calls.shrink, 1);
  assert.equal(f.calls.disarm, 1);
  assert.equal(f.handlers.size, 0);
  assert.equal(f.windowHandlers.size, 0);
  assert.equal(f.frames.size, 0);
});

test('blur ends an active drag once and ignores events from other pointers', () => {
  const f = fixture();
  f.sandbox._onPetPointerDown(f.event(10, 10));
  f.handlers.get('pointermove')(f.event(30, 30));
  f.handlers.get('pointerup')(f.event(30, 30, { pointerId: 2 }));
  assert.equal(f.calls.end, 0);
  f.windowHandlers.get('blur')();
  f.sandbox._onPetPointerUp(f.event(30, 30));
  assert.equal(f.calls.end, 1);
  assert.equal(f.calls.shrink, 1);
  assert.equal(f.handlers.size, 0);
});

test('a regular click does not expand or shrink the overlay', () => {
  const f = fixture();
  f.sandbox._onPetPointerDown(f.event(10, 10));
  f.handlers.get('pointerup')(f.event(10, 10));
  assert.equal(f.calls.expand, 0);
  assert.equal(f.calls.shrink, 0);
  assert.equal(f.handlers.size, 0);
});

test('left clicks on dynamic companions always belong to interactions, even for a native double click', () => {
  const f = fixture(), feedback = [];
  f.sandbox.cfg = {};
  f.sandbox.CompanionRegistry = { current: () => ({ renderer: 'three' }) };
  f.sandbox.CompanionHost = {
    click: () => feedback.push('click'),
    drag: active => feedback.push(active ? 'pickup' : 'drop')
  };
  f.sandbox.openNoticeEntry = () => feedback.push('notifications');
  const press = (options = {}) => f.sandbox._onPetPointerDown(f.event(10, 10, options));
  const release = (type = 'pointerup') => f.handlers.get(type)(f.event(10, 10, { type, buttons: 0 }));
  press(); release(); press();
  assert.deepEqual(feedback, ['click'], 'the first response is immediate');
  release();
  assert.equal(f.sandbox._onPetDblClick, undefined);
  assert.deepEqual(feedback, ['click', 'click']);
  feedback.length = 0;
  press({ target: { closest: selector => selector.includes('#petRing') } }); release();
  press(); release('pointercancel');
  press(); f.handlers.get('pointermove')(f.event(25, 25)); release();
  assert.deepEqual(feedback, ['pickup', 'drop']);
});

test('right click opens the menu and only the unread badge opens notifications outside a drag', () => {
  const f = fixture(), feedback = [];
  f.sandbox.openNoticeEntry = () => feedback.push('notifications');
  f.sandbox.cfg = {};
  f.sandbox.CompanionRegistry = { current: () => ({ renderer: 'illustration' }) };
  f.sandbox.CompanionHost = { click() { feedback.push('click'); }, drag() {} };
  f.sandbox.CompanionMenu = { open: () => feedback.push('menu') };
  const right = options => f.sandbox._onPetContextMenu(f.event(10, 10, {
    buttons: 0, button: 2, stopPropagation() {}, ...options
  }));
  const badge = { closest: selector => selector.includes('#petUnreadBadge'), hidden: false };
  const activate = detail => f.sandbox._onPetBadgeClick({ currentTarget: badge, detail, stopPropagation() {} });
  right();
  f.sandbox._onPetPointerDown(f.event(10, 10, { target: badge }));
  assert.equal(f.handlers.size, 0);
  activate(1); activate(2); activate(0);
  assert.deepEqual(feedback, ['menu', 'notifications', 'notifications']);
  feedback.length = 0;
  badge.hidden = true;
  activate(1);
  right({ target: { closest: () => true } });
  right({ buttons: 1 });
  f.sandbox._onPetPointerDown(f.event(10, 10));
  right();
  f.handlers.get('pointermove')(f.event(25, 25));
  right();
  f.handlers.get('pointerup')(f.event(25, 25, { type: 'pointerup', buttons: 0 }));
  assert.deepEqual(feedback, []);
});

test('macOS Control-click opens the menu without arming a pet drag or a reaction', () => {
  const f = fixture();
  f.sandbox.navigator = { platform: 'MacIntel' };
  let opened = 0;
  f.sandbox.CompanionMenu = { open: () => opened++ };
  const event = f.event(10, 10, { ctrlKey: true, stopPropagation() {} });
  f.sandbox._onPetPointerDown(event);
  f.sandbox._onPetContextMenu(event);
  assert.equal(f.handlers.size, 0);
  assert.equal(opened, 1);
});

test('static orbs ignore double clicks and keep the badge route separate from drag and ring actions', () => {
  const f = fixture();
  let opened = 0;
  f.sandbox.openNoticePanel = () => opened++;
  f.sandbox.cfg = {};
  f.sandbox.CompanionRegistry = { current: () => ({ renderer: 'static' }) };
  for (const selector of ['', '', '#petRing']) {
    f.sandbox._onPetPointerDown(f.event(10, 10, { target: { closest: s => selector && s.includes(selector) } }));
    f.handlers.get('pointerup')(f.event(10, 10, { type: 'pointerup', buttons: 0 }));
  }
  assert.equal(f.sandbox._onPetDblClick, undefined);
  f.sandbox._onPetPointerDown(f.event(10, 10));
  f.handlers.get('pointermove')(f.event(25, 25));
  f.handlers.get('pointerup')(f.event(25, 25, { type: 'pointerup', buttons: 0 }));
  assert.equal(opened, 0);
  f.sandbox._onPetBadgeClick({ currentTarget: { hidden: false }, detail: 1, stopPropagation() {} });
  assert.equal(opened, 1);
});

test('the question mark opens the pressed decision, never a replacement, a notice or a pet gesture', () => {
  const f = fixture(), opened = [];
  let action = { kind: 'review', id: 'A' };
  f.sandbox.CompanionActivity = { action: () => action };
  f.sandbox.openNoticeEntry = () => assert.fail('unexpected notification list');
  f.sandbox.CompanionHost = { click: () => assert.fail('unexpected gesture') };
  f.sandbox.WinSync = { routeToWorkWindow: (panel, extra) => {
    opened.push([panel, extra.requirementId, extra.focusApproval]); return true;
  } };
  f.sandbox.openPiChatEntry = id => opened.push(['chat', id]);
  const target = { hidden: false, closest: s => s.includes('#petActionBadge') };
  const press = () => f.sandbox._onPetPointerDown(f.event(10, 10, { target }));
  const click = detail => f.sandbox._onPetActionClick({ currentTarget: target, detail, stopPropagation() {} });
  press();
  assert.equal(f.handlers.size, 0);
  click(1);
  press(); click(2);
  press(); action = { kind: 'review', id: 'B' }; click(1);
  press(); action = null; click(1);
  action = { kind: 'chat', id: 'chat-A' }; click(0);
  target.hidden = true; click(0);
  assert.deepEqual(opened, [['history', 'A', true], ['chat', 'chat-A']]);
});

test('the question mark cancels a replaced review on the same task and forwards a stable review identity', () => {
  const f = fixture(), opened = [];
  let action = { kind: 'review', id: 'A', reviewRequestId: 'r1', reviewArtifactId: 'a1' };
  f.sandbox.CompanionActivity = { action: () => ({ ...action }) };
  f.sandbox.WinSync = { routeToWorkWindow: (panel, extra) => {
    opened.push([panel, { ...extra }]); return true;
  } };
  const target = { hidden: false, closest: s => s.includes('#petActionBadge') };
  for (const update of [{ reviewRequestId: 'r2' }, { reviewArtifactId: 'a2' }, {}]) {
    f.sandbox._onPetPointerDown(f.event(10, 10, { target }));
    action = { ...action, ...update };
    f.sandbox._onPetActionClick({ currentTarget: target, detail: 1, stopPropagation() {} });
  }
  assert.deepEqual(opened, [['history', {
    requirementId: 'A', focusApproval: true, reviewRequestId: 'r2', reviewArtifactId: 'a2',
  }]]);
});

test('drag updates immediately and uses the release point even without a final move', () => {
  const f = fixture();
  const steps = [];
  f.sandbox.setPetPos = (x, y, commit = true) => steps.push([x, y, commit]);
  f.sandbox._onPetPointerDown(f.event(20, 20));
  f.handlers.get('pointermove')(f.event(410, 310));
  assert.deepEqual(steps, [[400, 300, false]]);
  f.handlers.get('pointerup')(f.event(430, 335, { type: 'pointerup', buttons: 0 }));
  assert.deepEqual(steps, [[400, 300, false], [420, 325, false], [420, 325, true]]);
  assert.equal(f.frames.size, 0);
});

test('pointer loss and blur release the capture exactly once', () => {
  const f = fixture(); let releaseCount = 0, lost;
  f.sandbox.captureOverlayPointer = (_event, callback) => { lost = callback; return () => releaseCount++; };
  f.sandbox._onPetPointerDown(f.event(20, 20));
  f.handlers.get('pointermove')(f.event(100, 100));
  lost();
  f.sandbox._onPetPointerBlur();
  assert.equal(releaseCount, 1);
  assert.equal(f.calls.end, 1);
  assert.equal(f.handlers.size, 0);
});

for (const finish of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur', 'missing button']) {
  test('drag frames stay local and ' + finish + ' commits exactly the final pending move', () => {
    const f = fixture(), painted = [], committed = [];
    let lost;
    f.sandbox.captureOverlayPointer = (_event, callback) => { lost = callback; return () => {}; };
    f.sandbox.setPetPos = (x, y, commit = true) => (commit ? committed : painted).push([x, y]);
    f.sandbox._onPetPointerDown(f.event(10, 10));
    const move = f.handlers.get('pointermove');
    move(f.event(13, 10));
    assert.equal(f.frames.size, 0);
    assert.equal(f.calls.begin, 0);
    for (const px of [14, 40, 80]) {
      move(f.event(px, 20));
      assert.deepEqual(painted.at(-1), [px, 20]);
      move(f.event(px, 35));
      assert.deepEqual(painted.at(-1), [px, 35]);
      assert.equal(f.frames.size, 0);
    }
    assert.deepEqual(painted, [[14, 20], [14, 35], [40, 20], [40, 35], [80, 20], [80, 35]]);
    assert.deepEqual(committed, []);
    move(f.event(128, 81));
    if (finish === 'lostpointercapture') lost();
    else if (finish === 'blur') f.windowHandlers.get('blur')();
    else if (finish === 'missing button') move(f.event(175, 110, { buttons: 0 }));
    else if (finish === 'pointercancel') f.handlers.get(finish)(f.event(0, 0, { type: finish, buttons: 0 }));
    else f.handlers.get(finish)(f.event(128, 81, { type: finish, buttons: 0 }));
    lost();
    f.sandbox._onPetPointerUp(f.event(128, 81));
    assert.deepEqual(committed, [[128, 81]]);
    assert.equal(f.frames.size, 0);
    assert.equal(f.calls.end, 1);
    assert.equal(f.calls.shrink, 1);
  });
}
