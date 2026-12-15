'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createWindowsRuntimeOwner } = require('./windows-runtime-owner.cjs');

const pid = 410009, created = 1796617269759;
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}, kill) {
  const child = new EventEmitter();
  const calls = { kills: 0, attaches: [], jobStops: 0 };
  const exit = () => { child.pid = undefined; child.emit('exit', 0); };
  child.kill = () => {
    calls.kills++;
    if (kill) return kill();
    exit();
    return true;
  };
  const owner = createWindowsRuntimeOwner({
    child,
    getCreationTime: () => created + 0.327,
    attachJob: async (target, time) => {
      calls.attaches.push([target, time]);
      return { async stop() { calls.jobStops++; } };
    },
    ...options,
  });
  child.pid = pid;
  child.emit('spawn');
  return { child, owner, calls, exit };
}

test('waits for the matching Electron metric and a Job acknowledgement before confirming ownership', async () => {
  let reads = 0;
  const f = fixture({ getCreationTime(target) {
    assert.equal(target, pid);
    return ++reads === 1 ? undefined : created + 0.327;
  } });
  const opening = f.owner.start();
  assert.equal(opening, f.owner.start());
  assert.deepEqual(await opening, { rootFound: true, tracked: 1 });
  assert.equal(reads, 2);
  assert.deepEqual(f.calls.attaches, [[pid, created]]);
  f.exit();
  await Promise.all([f.owner.stop(), f.owner.stop()]);
  assert.equal(f.calls.jobStops, 1, 'root exit still requires Job shutdown confirmation');
  assert.equal(f.calls.kills, 0);
});

test('invalid, missing, or unreadable process identities refuse startup and only stop the forked child', async () => {
  for (const metric of [null, 0, Infinity, NaN, '123', undefined, Error('metrics unavailable')]) {
    const f = fixture({ identityTimeoutMs: 0, getCreationTime() {
      if (metric instanceof Error) throw metric;
      return metric;
    } });
    await assert.rejects(f.owner.start(), { code: 'RUNTIME_PROCESS_IDENTITY_UNAVAILABLE' });
    await f.owner.stop();
    assert.deepEqual(f.calls, { kills: 1, attaches: [], jobStops: 0 });
  }
});

test('an exit during metric discovery prevents assignment to a recycled PID', async () => {
  let reads = 0, f;
  f = fixture({ getCreationTime() {
    if (++reads === 1) {
      f.exit();
      f.child.pid = pid;
      return undefined;
    }
    return created;
  } });
  await assert.rejects(f.owner.start(), { code: 'RUNTIME_PROCESS_GONE' });
  await f.owner.stop();
  assert.equal(reads, 1);
  assert.deepEqual(f.calls, { kills: 0, attaches: [], jobStops: 0 });
});

test('a failed Job assignment preserves its diagnostic cause without showing command text', async () => {
  const cause = Error('Command failed: powershell.exe -EncodedCommand fixture');
  const f = fixture({ attachJob: async () => { throw cause; } });
  await assert.rejects(f.owner.start(), error => {
    assert.equal(error.code, 'RUNTIME_PROCESS_JOB_UNAVAILABLE');
    assert.equal(error.cause, cause);
    assert.doesNotMatch(error.message, /powershell/i);
    return true;
  });
  await f.owner.stop();
  assert.equal(f.calls.kills, 1);
});

test('stop racing a Job assignment waits for its handle and a retry verifies that same Job', async () => {
  let assign, stops = 0;
  const f = fixture({ attachJob: () => new Promise(resolve => { assign = resolve; }) });
  const opening = f.owner.start();
  await tick();
  const closing = f.owner.stop();
  const job = { async stop() { if (++stops === 1) throw Error('unverified'); } };
  assign(job);
  await assert.rejects(opening, { code: 'RUNTIME_PROCESS_GONE' });
  await assert.rejects(closing, { code: 'RUNTIME_JOB_CLEANUP_FAILED' });
  await f.owner.stop();
  assert.equal(stops, 2);
  assert.equal(f.calls.kills, 0);
});

test('unassigned-child cleanup is retryable and completes only after exit confirmation', async () => {
  const f = fixture({ exitTimeoutMs: 30 }, () => false);
  const attempt = f.owner.stop();
  assert.equal(attempt, f.owner.stop());
  await assert.rejects(attempt, { code: 'RUNTIME_CLEANUP_TIMEOUT' });
  assert.equal(f.child.listenerCount('spawn'), 0);
  const retry = f.owner.stop();
  assert.equal(f.calls.kills, 2);
  f.exit();
  await retry;
  await f.owner.stop();
  assert.equal(f.calls.kills, 2);
});

test('a stop before spawn waits for the actual child and prevents subsequent startup', async () => {
  const child = new EventEmitter();
  let kills = 0;
  child.kill = () => { kills++; return true; };
  const owner = createWindowsRuntimeOwner({ child });
  const closing = owner.stop();
  await assert.rejects(owner.start(), { code: 'RUNTIME_PROCESS_GONE' });
  assert.equal(kills, 0);
  child.pid = pid;
  child.emit('spawn');
  assert.equal(kills, 1);
  child.emit('exit', 1);
  await closing;
});
