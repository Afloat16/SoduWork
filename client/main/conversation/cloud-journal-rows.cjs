'use strict';

function identity(row) {
  if (row.kind === 'tool') {
    const type = row.event?.type, callId = row.event?.toolCallId;
    return type && callId ? 'tool:' + type + ':' + callId : null;
  }
  if (row.kind !== 'message' && row.kind !== 'runtime') return null;
  const key = row.taskOutputKey;
  return typeof key === 'string' && key ? 'output:' + key : null;
}

function replacesLegacyFragment(row, previous) {
  return row.kind === 'runtime' && row.item?.kind === 'cloud-text-delta' &&
    previous.kind === 'message' && previous.role === 'assistant' && row.taskId === previous.taskId;
}

function create() {
  const projected = [], indices = new Map();

  function plan(rows) {
    const changes = new Map(), added = new Map();
    let next = projected.length, rebuild = false;
    for (const row of rows) {
      const key = identity(row);
      const index = key === null ? undefined : (added.get(key) ?? indices.get(key));
      if (index === undefined) {
        if (key !== null) added.set(key, next);
        changes.set(next++, row);
      } else if (replacesLegacyFragment(row, changes.get(index) ?? projected[index])) {
        // Keep the original event position so tools and later turns stay anchored.
        changes.set(index, row);
        rebuild ||= index < projected.length;
      }
    }

    return {
      appended: [...changes.values()], rebuild,
      commit() {
        for (const [key, index] of added) indices.set(key, index);
        for (const [index, row] of changes) projected[index] = row;
      },
    };
  }

  return {
    get rows() { return projected.values(); },
    plan,
    append(rows) {
      const { appended, rebuild, commit } = plan(rows);
      commit();
      return { appended, rebuild };
    },
  };
}

module.exports = { create };
