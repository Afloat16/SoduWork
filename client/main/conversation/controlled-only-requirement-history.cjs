'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { assertNoLinks } = require('../plugin-resources');
const access = require('./history-access');
const metadata = require('./metadata-snapshot.cjs');
const partitions = require('./requirement-partitions.cjs');
const runtimeSegments = require('./runtime-segments');
const runnerHistory = require('./requirement-runner-history.cjs');
const taskOutput = require('./task-output-journal');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 10000;
const taskId = /^[\w-]{1,320}$/;
const changed = () => Object.assign(Error('需求输出记录已更新，请重新打开'), { code: 'REQUIREMENT_PREVIEW_CHANGED' });

function candidate(app, row, record) {
  if (!require('./requirement-history-preview.cjs').localRow(row) || row.nativeSessionStarted !== false ||
      row.workOnly || row.live || !(row.count > 0)) return null;
  const adapter = require('../agent-runtime/runtime-catalog').runtime(row.adapterId);
  const dispatch = /^chat:(chat-[\w-]{1,128}):([a-z][a-z0-9-]{0,39})$/.exec(row.nativeDispatchId || '');
  if (adapter?.transport !== 'runner' || dispatch?.[2] !== adapter.id ||
      require('../agent-runtime/runner-adapter').runnerRefForDispatch(row.nativeDispatchId) !== row.id) return null;
  const segments = record === undefined ? runtimeSegments.read(app, row.id, true) : record;
  // Earlier or switched native segments have their own verified history path.
  if (segments) return null;
  const ids = [...new Set([row.taskId, row.activeTaskId, ...(Array.isArray(row.taskIds) ? row.taskIds : []),
    ...(Array.isArray(row.taskBindings) ? row.taskBindings.map(binding => binding?.taskId) : [])]
    .filter(id => typeof id === 'string' && taskId.test(id)))];
  return ids.length && ids.length <= 100 ? { ref: row.id, taskIds: ids } : null;
}

function authorize(app, row, actor, record) {
  const identity = candidate(app, row, record);
  if (!identity || !actor?.readScope) return null;
  const partition = partitions.read(app, row.id);
  if (!partition || partition.logicalId !== row.id) return null;
  partitions.assertVisible(app, row.id, actor);
  access.assertReadable(app, row.id, actor, row);
  const root = app.getPath('userData');
  const native = path.join(root, 'runner', 'data', 'local-runs', identity.ref);
  assertNoLinks(root, native);
  // A local native execution can start before the history catalog is updated.
  if (fs.lstatSync(native, { throwIfNoEntry: false })) return null;
  const journal = runnerHistory.generation(root, [identity.ref])[0];
  return journal.version ? { ...identity, journal } : null;
}

function readRows(bytes, taskIds) {
  const allowed = new Set(taskIds), rows = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    if (rows.length >= MAX_ROWS) return null;
    let row;
    try { row = JSON.parse(line); } catch { return null; }
    if (row?.after === 0 && row.kind === 'plugin-selection') continue;
    // An advanced cursor or context marker indicates actual native activity.
    // Foreign task entries cannot borrow the containing journal's ownership.
    if (row?.after !== 0 || !allowed.has(row.taskId)) return null;
    const prefix = 'task:' + row.taskId + ':';
    if (row.kind === 'message' && ['user', 'assistant'].includes(row.role) && typeof row.text === 'string' &&
        (!row.taskOutputKey || typeof row.taskOutputKey === 'string' &&
          (!row.taskOutputKey.startsWith('task:') || row.taskOutputKey.startsWith(prefix)))) {
      rows.push(row);
    } else if (row.kind === 'tool' && /^tool_execution_(start|update|end)$/.test(row.event?.type) &&
        typeof row.event.toolCallId === 'string' && row.event.toolCallId.startsWith(prefix)) {
      rows.push(row);
    } else return null;
  }
  return rows.some(row => row.kind === 'message' && row.role === 'user') ? rows : null;
}

function open({ app, row, record, captured, currentActor }) {
  const identity = authorize(app, row, currentActor(captured), record);
  if (!identity) return null;
  const root = app.getPath('userData'), file = taskOutput.journalPath(app, identity.ref);
  const saved = metadata.read(root, file, { maxBytes: MAX_BYTES });
  if (saved.stat.nlink !== 1n) return null;
  const rows = readRows(saved.bytes, identity.taskIds);
  if (!rows) return null;
  function verify() {
    const latest = authorize(app, row, currentActor(captured));
    if (!latest || latest.journal.version !== identity.journal.version ||
        metadata.digest(root, file, MAX_BYTES).revision !== saved.revision) throw changed();
  }
  verify();
  // The synthetic zero cursor places journal events in the original order.
  // It is presentation data only and never establishes a native execution.
  const body = runnerHistory.project({
    digest: saved.revision,
    snapshot: { messages: [], tools: [] },
    coverage: { complete: true, sources: [{ id: identity.ref, adapterId: row.adapterId,
      messageCount: 0, revision: '0', requirementPresentation: 1 }] },
  }, root, [identity.journal], () => rows);
  if (body.snapshot.tools.some(tool => tool.state === 'running')) body.coverage.complete = false;
  verify();
  return { body, verify };
}

module.exports = { candidate, authorize, open };
