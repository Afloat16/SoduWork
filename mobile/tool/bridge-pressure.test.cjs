'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

test('bridge bounds pending dialogs and reserves receipts; teardown rejects every waiter', async () => {
  const events = new Map(), sent = [], timers = new Set();
  const window = {SoduWorkNativeBridge: {postMessage: raw => sent.push(JSON.parse(raw))},
    addEventListener: (name, callback) => events.set(name, callback)};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared-conversation/bridge.js'), 'utf8'), {
    window, URLSearchParams, location: {origin: 'null', hash: ''},
    setTimeout: fn => {timers.add(fn); return fn;}, clearTimeout: fn => timers.delete(fn),
  });
  window.soduWorkNativeActivate('fixture-nonce-more-than-twenty');
  const pending = Array.from({length: 20}, () => assert.rejects(window.SoduWorkMobileBridge.call('workForm'), /关闭/));
  await assert.rejects(window.SoduWorkMobileBridge.call('workForm'), /正在处理/);
  for (let i = 0; i < 4; i++) pending.push(assert.rejects(window.SoduWorkMobileBridge.call('composerAck', {commandId: String(i)}), /关闭/));
  await assert.rejects(window.SoduWorkMobileBridge.call('composerAck'), /正在处理/);
  assert.equal(sent.length, 24);
  events.get('pagehide')();
  await Promise.all(pending);
  assert.equal(timers.size, 0);
});
