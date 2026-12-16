'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const catalog = require('../main/agent-runtime/runtime-catalog');
const { createRunnerRuntimeAdapter, getRunnerSessionDetails, runnerRefForDispatch } = require('../main/agent-runtime/runner-adapter');
const taskDelivery = require('../main/pi-session/task-delivery.cjs');
const artifacts = require('../main/conversation/artifact-runtime');

// Exercise native settlement and the chat's artifact index for each Runner adapter.
// Only the model transport is substituted. Both the workspace journal and files are real.
test('Runner settlement retains backdated linked files in the chat artifact index', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-deliveries-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const runtimeSpec of catalog.runnerRuntimes()) {
    await t.test(runtimeSpec.id, async () => {
      const cwd = path.join(root, runtimeSpec.id);
      fs.mkdirSync(cwd);
      const files = { 'meeting.md': '# Meeting\n', '报名表.csv': 'name,status\nGuest,confirmed\n' };
      const earlyTimestamp = new Date('2020-01-01T00:00:00Z');
      const oldFile = path.join(cwd, 'previous.csv');
      fs.writeFileSync(oldFile, 'previous turn\n');
      fs.utimesSync(oldFile, earlyTimestamp, earlyTimestamp);
      const app = { getPath: () => root };
      let runnerRef;
      const runnerRuntime = { async rpc(op) {
        if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected(runtimeSpec.id);
        if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: false, nativeDefaultAvailable: true, models: [] } };
        if (op === 'job.dispatch') {
          for (const [name, text] of Object.entries(files)) {
            const target = path.join(cwd, name);
            fs.writeFileSync(target, text);
            // Reproduce a filesystem clock behind the session clock without a timing race.
            fs.utimesSync(target, earlyTimestamp, earlyTimestamp);
          }
          fs.writeFileSync(path.join(cwd, 'format.js'), '// Format the exports.\n');
          return { ok: true, data: { ok: true, ref: runnerRef } };
        }
        if (op === 'job.session') return { ok: true, data: { ok: true, status: 'done', round: 1,
          items: [{ seq: 1, kind: 'say', text: '已交付 [会议纪要](meeting.md) 和 [报名表](报名表.csv)。参见[旧表](previous.csv)。' }] } };
        if (op === 'job.stop') return { ok: true, data: { ok: true } };
        throw Error('Unexpected Runner RPC ' + op);
      } };
      const adapter = createRunnerRuntimeAdapter({ app, runtimeSpec, runnerRuntime,
        modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'synthetic', baseUrl: 'http://model.invalid' } }) } });
      const session = await adapter.createSession({ native: { runner: { openOptions: { app, cwd, ref: 'delivery-' + runtimeSpec.id,
        ...require('./fixture/runner-access.cjs').interactiveGrant(runtimeSpec.id, cwd) } } } });
      const handle = getRunnerSessionDetails(session).handle;
      runnerRef = handle.sessionId;
      try {
        const result = await session.send({ text: '请交付会议纪要和报名表。' }).completion;
        assert.equal(result.ok, true, result.reason);
        const index = await artifacts.snapshotAsync(handle);
        const delivered = index.items.filter(item => item.primary);
        assert.deepEqual(delivered.map(item => item.relative).sort(), Object.keys(files).sort());
        for (const item of delivered) {
          const opened = await artifacts.resolveAsync(handle, item.artifactId);
          assert.equal(fs.readFileSync(opened.path, 'utf8'), files[item.relative]);
        }
        const synchronous = handle.outputSnapshot().files.filter(item => item.changedInTurn);
        assert.deepEqual(synchronous.map(item => item.relative).filter(name => name !== 'format.js').sort(),
          Object.keys(files).sort());

        const replaced = '报名表.csv';
        const target = path.join(cwd, replaced);
        fs.writeFileSync(target, files[replaced].replace('Guest', 'Other'));
        fs.utimesSync(target, earlyTimestamp, earlyTimestamp);
        for (const scan of [handle.outputSnapshot(), await handle.outputSnapshotAsync()]) {
          assert.ok(scan.files.some(item => item.relative === 'meeting.md'));
          assert.ok(!scan.files.some(item => item.relative === replaced));
        }
      } finally { await session.dispose(); }
    });
  }
});

test('Runner settlement keeps mixed final file references together in the chat artifact index', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-deliveries-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const runtimeSpec of catalog.runnerRuntimes()) {
    await t.test(runtimeSpec.id, async () => {
      const cwd = path.join(root, runtimeSpec.id);
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(cwd, 'previous.pdf'), 'An earlier document');
      fs.utimesSync(path.join(cwd, 'previous.pdf'), new Date(0), new Date(0));
      const files = { 'meeting.md': '# Meeting\n', '报名表.csv': 'name,status\nGuest,confirmed\n' };
      // Use a fixed timestamp to reproduce a workspace clock behind the session.
      const oldTime = new Date('2020-01-01T00:00:00Z');
      const writeOld = (name, text) => {
        const target = path.join(cwd, name);
        fs.writeFileSync(target, text);
        fs.utimesSync(target, oldTime, oldTime);
      };
      writeOld('old.md', 'Existing workspace file');
      const app = { getPath: () => root };
      let duringFollowUp;
      const runnerRuntime = { async rpc(op, payload) {
        if (op === 'runtime.detect') return require('./fixture/runner-access.cjs').runnerDetected(runtimeSpec.id);
        if (op === 'runtime.models') return { ok: true, data: { ok: true, catalogAvailable: false, nativeDefaultAvailable: true, models: [] } };
        if (op === 'job.dispatch') {
          for (const [name, text] of Object.entries(files)) writeOld(name, text);
          writeOld('format.js', '// Format the exports.\n');
          return { ok: true, data: { ok: true, ref: runnerRefForDispatch(payload.dispatchId) } };
        }
        if (op === 'job.comment') {
          const { handle } = getRunnerSessionDetails(session);
          duringFollowUp = [handle.outputSnapshot(), await handle.outputSnapshotAsync()];
          return { ok: true, data: { ok: true, state: 'running' } };
        }
        if (op === 'job.session') return { ok: true, data: { ok: true, status: 'done', round: 1,
          items: [{ seq: 1, kind: 'say', text: '已交付 [会议纪要](meeting.md) 和 `报名表.csv`。此前文件 [旧资料](old.md)。' }] } };
        if (op === 'job.stop') return { ok: true, data: { ok: true } };
        throw Error('Unexpected Runner RPC ' + op);
      } };
      const adapter = createRunnerRuntimeAdapter({ app, runtimeSpec, runnerRuntime,
        modelConfig: { fetchModel: async () => ({ ok: true, model: { id: 'fixture', key: 'synthetic', baseUrl: 'http://model.invalid' } }) } });
      const session = await adapter.createSession({ native: { runner: { openOptions: { app, cwd, ref: 'delivery-' + runtimeSpec.id,
        ...require('./fixture/runner-access.cjs').interactiveGrant(runtimeSpec.id, cwd) } } } });
      try {
        const submissionId = runtimeSpec.id === 'qwen' ? '' : 'accepted-' + runtimeSpec.id;
        const result = await session.send({ text: '请交付会议纪要和报名表。', options: { submissionId } }).completion;
        assert.equal(result.ok, true, result.reason);
        const handle = getRunnerSessionDetails(session).handle;
        for (const scan of [handle.outputSnapshot(), await handle.outputSnapshotAsync()]) {
          assert.ok(!scan.files.some(file => file.relative === 'previous.pdf'));
          for (const name of Object.keys(files)) assert.ok(scan.files.some(file => file.relative === name && file.changedInTurn), name);
        }
        const index = await artifacts.snapshotAsync(handle);
        assert.equal(index.delivery.source, 'conversation', 'the journal must bind both final references to the submitted turn');
        assert.equal(index.delivery.warnings.length, 1, 'the earlier linked file is outside this turn');
        const delivered = index.items.filter(item => item.primary);
        assert.deepEqual(delivered.map(item => item.relative).sort(), Object.keys(files).sort());
        for (const item of delivered) {
          const opened = await artifacts.resolveAsync(handle, item.artifactId);
          assert.equal(fs.readFileSync(opened.path, 'utf8'), files[item.relative]);
        }
        if (submissionId) assert.equal(handle.fileChanges.turnId, submissionId);
        writeOld('format.js', '// Format the imports.\n');
        const captured = await taskDelivery.capture(handle, 'completed');
        assert.deepEqual(captured.files.map(file => file.name).sort(), Object.keys(files).sort());
        for (const changed of Object.keys(files)) {
          writeOld(changed, 'x'.repeat(Buffer.byteLength(files[changed])));
          const remaining = Object.keys(files).filter(name => name !== changed);
          for (const scan of [handle.outputSnapshot(), await handle.outputSnapshotAsync()]) {
            assert.deepEqual(scan.files.filter(item => Object.hasOwn(files, item.relative)).map(item => item.relative), remaining);
          }
          // History preview and strict capture can request the same in-flight scan.
          const capture = () => assert.rejects(taskDelivery.capture(handle, 'completed'), /内容已经变化/);
          const preview = () => artifacts.snapshotAsync(handle);
          const pair = changed === 'meeting.md' ? [capture(), preview()] : [preview(), capture()];
          const results = await Promise.all(pair);
          for (const snapshot of [artifacts.snapshot(handle), results[changed === 'meeting.md' ? 1 : 0]]) {
            assert.deepEqual(snapshot.items.filter(item => item.primary).map(item => item.relative), remaining);
            assert.equal(snapshot.items.some(item => item.relative === changed), false);
          }
          writeOld(changed, files[changed]);
        }
        for (const [name, content] of Object.entries(files)) writeOld(name, 'z'.repeat(Buffer.byteLength(content)));
        for (const snapshot of [artifacts.snapshot(handle), await artifacts.snapshotAsync(handle)]) {
          assert.deepEqual(snapshot.items.filter(item => Object.hasOwn(files, item.relative)), []);
        }
        for (const [name, content] of Object.entries(files)) writeOld(name, content);
        assert.equal((await session.send('谢谢').completion).ok, true);
        for (const scan of duringFollowUp) {
          assert.ok(!scan.files.some(file => Object.hasOwn(files, file.relative)),
            'a new turn must not extend its scan with the previous journal');
        }
      } finally { await session.dispose(); }
    });
  }
});
