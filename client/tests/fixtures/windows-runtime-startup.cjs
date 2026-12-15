'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { app } = require('electron');

// Simulate an unavailable CIM provider at the OS command boundary. Leave
// utilityProcess.fork, Electron process metrics, and Windows Job execution real.
const execFile = cp.execFile;
let cimQueries = 0;
cp.execFile = function (file, args, ...rest) {
  if (Array.isArray(args) && args.some(arg => /Get-CimInstance\s+Win32_Process/i.test(arg))) {
    cimQueries++;
    return execFile(file, ['-NoProfile', '-NonInteractive', '-Command', "throw 'Fixture: CIM unavailable'"], ...rest);
  }
  return execFile(file, args, ...rest);
};

async function exerciseHost(options) {
  const { createProcessHost } = require('../../main/agent-runtime/process-host');
  const host = createProcessHost(app, options);
  let pid;
  try {
    assert.equal(await host.call('health'), true);
    const runtime = host.diagnostics();
    pid = runtime.pid;
    assert.equal(runtime.transport, 'utilityProcess');
    assert.equal(runtime.initialized, true);
    assert.ok(app.getAppMetrics().some(metric => metric.pid === pid && metric.type === 'Utility'));
  } catch (error) {
    await host.stop().catch(() => {});
    throw error;
  }
  await host.stop();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(host.maintenanceWorkloads(), []);
  assert.equal(cimQueries, 0, 'ordinary runtime start and stop must not wait for CIM');
}

async function exercise() {
  await exerciseHost();
  const { attach } = require('../../main/agent-runtime/windows-process-job.cjs');
  const events = [];
  await exerciseHost({
    treeFactory() {
      return {
        start() { events.push('guard-start'); return { rootFound: true }; },
        stop() { events.push('guard-stop'); },
      };
    },
    async jobFactory(pid, created) {
      const job = await attach(pid, created);
      events.push('job-ready');
      return { async stop() {
        await job.stop();
        events.push('job-stopped');
      } };
    },
  });
  assert.deepEqual(events, ['job-ready', 'guard-start', 'job-stopped', 'guard-stop']);
  console.log('Windows runtime started and stopped');
}

app.disableHardwareAcceleration();
app.whenReady().then(exercise).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
