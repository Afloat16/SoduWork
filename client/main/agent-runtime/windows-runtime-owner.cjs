'use strict';

const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');

function failure(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

// Construct immediately after utilityProcess.fork, before its spawn/exit events.
// The worker cannot initialize tools until its kernel Job acknowledges ownership.
function createWindowsRuntimeOwner({ child, getCreationTime, attachJob, identityTimeoutMs = 2000, exitTimeoutMs = 5000 }) {
  let exited = false, stopping = false, startup = null, cleanup = null, job = null;
  child.once('exit', () => { exited = true; });
  const hasExited = () => exited || child.exitCode != null || child.signalCode != null;
  const unavailable = () => failure('RUNTIME_PROCESS_GONE', '执行服务启动已中止，请重新打开会话');

  function assertLive(pid) {
    if (stopping || hasExited() || child.pid !== pid) throw unavailable();
  }
  async function readCreationTime(pid) {
    const deadline = performance.now() + identityTimeoutMs;
    const identityError = cause => failure('RUNTIME_PROCESS_IDENTITY_UNAVAILABLE',
      '未能确认 Windows 执行进程的身份，请重新打开会话', cause);
    for (;;) {
      assertLive(pid);
      let metric;
      try { metric = await getCreationTime(pid); }
      catch (cause) { throw identityError(cause); }
      if (metric !== undefined) {
        // Electron's epoch milliseconds can be fractional. The Job helper
        // compares GetProcessTimes rounded down to a whole millisecond.
        const created = typeof metric === 'number' ? Math.floor(metric) : NaN;
        if (!Number.isSafeInteger(created) || created <= 0) throw identityError();
        return created;
      }
      // Chromium can publish the Utility metric shortly after its spawn event.
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw identityError();
      await delay(Math.min(25, remaining));
    }
  }

  async function establish() {
    const pid = child.pid;
    if (hasExited() || !Number.isInteger(pid) || pid <= 1) throw unavailable();
    const created = await readCreationTime(pid);
    assertLive(pid);
    try {
      const assigned = await attachJob(pid, created);
      if (typeof assigned?.stop !== 'function') throw Error('Missing Windows Job acknowledgement');
      job = assigned;
    } catch (cause) {
      throw failure('RUNTIME_PROCESS_JOB_UNAVAILABLE', '未能建立 Windows 执行进程的保护，请重新打开会话', cause);
    }
    assertLive(pid);
    return { rootFound: true, tracked: 1 };
  }

  function start() {
    if (stopping) return Promise.reject(unavailable());
    if (!startup) startup = establish();
    return startup;
  }

  async function stopUnassignedChild() {
    if (hasExited()) return;
    // Only the uninitialized child from this fork can exist here. kill() on
    // its Electron handle targets that child. Its return value does not prove exit.
    let timer, onExit, onSpawn;
    try {
      await new Promise((resolve, reject) => {
        onExit = resolve;
        let killError;
        onSpawn = () => {
          try { child.kill(); } catch (error) { killError = error; }
        };
        child.once('exit', onExit);
        timer = setTimeout(() => reject(failure('RUNTIME_CLEANUP_TIMEOUT',
          '尚未确认 Windows 执行进程已经退出，请稍后再试', killError)), exitTimeoutMs);
        if (child.pid) onSpawn();
        else child.once('spawn', onSpawn);
      });
    } finally {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      child.removeListener('spawn', onSpawn);
    }
  }

  async function release() {
    if (startup) await startup.catch(() => {});
    if (!job) return stopUnassignedChild();
    // A root exit does not prove that tool descendants have left their Job.
    try { await job.stop(); }
    catch (cause) {
      throw failure('RUNTIME_JOB_CLEANUP_FAILED', '尚未确认 Windows 执行进程及其子进程已经全部退出', cause);
    }
  }

  function stop() {
    stopping = true;
    if (!cleanup) {
      cleanup = release();
      cleanup.catch(() => { cleanup = null; });
    }
    return cleanup;
  }

  return { start, stop };
}

module.exports = { createWindowsRuntimeOwner };
