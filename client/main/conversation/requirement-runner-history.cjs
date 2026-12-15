'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const taskOutput = require('./task-output-journal');
const files = require('./metadata-snapshot.cjs');
const { assertNoLinks } = require('../plugin-resources');
const { epoch } = require('./message-time');
const { streamKey } = require('../agent-runtime/runner-messages');
const { canonicalJson } = require('./device-history-native.cjs');

const MAX_BYTES = 128 * 1024 * 1024;
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
const changed = () => Object.assign(Error('需求输出记录已更新，请重新打开'), { code: 'REQUIREMENT_PREVIEW_CHANGED' });
const taskPath = (root, ref) => taskOutput.journalPath({ getPath: () => root }, ref);

// Only the owner's verified local runtime manifest supplies these refs. Stat a
// sidecar per Runner, including absent sidecars, without opening its journal.
function generation(root, refs) {
  return refs.map(ref => {
    const file = taskPath(root, ref);
    try {
      assertNoLinks(root, file);
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) throw Error('需求输出记录无法读取');
      return { ref, version: stamp(stat) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { ref, version: '' };
    }
  });
}

function readRows(root, ref, version) {
  const { bytes, stat } = files.read(root, taskPath(root, ref), { maxBytes: MAX_BYTES });
  if (stat.nlink !== 1n || stamp(stat) !== version) throw changed();
  const rows = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // Match interrupted-line recovery on Runner resume.
    if (!Number.isSafeInteger(row?.after) || row.after < 0) continue;
    if (row.kind === 'message' && ['user', 'assistant'].includes(row.role) ||
        row.kind === 'tool' && /^tool_execution_(start|update|end)$/.test(row.event?.type)) rows.push(row);
  }
  return rows;
}

// These are presentation facts from immutable native events. Cache only small
// indexes, never raw journal bytes or chat text. Eviction simply revalidates a
// journal when an older replica needs it again.
const factCache = new Map();
let cachedRows = 0;
function legacyFacts(root, source) {
  if (!source.journalDigest || !/^[\w-]+$/.test(source.id)) return null;
  const file = path.join(root, 'runner', 'data', 'local-runs', source.id, 'events.jsonl');
  let bytes, version;
  const key = JSON.stringify([file, source.revision, source.journalDigest]);
  try {
    assertNoLinks(root, file);
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.nlink !== 1n || !stat.isFile()) return null;
    version = stamp(stat);
    if (factCache.get(key)?.version === version) return factCache.get(key).facts;
    ({ bytes } = files.read(root, file, { maxBytes: MAX_BYTES }));
  } catch { return null; }
  const hash = crypto.createHash('sha256');
  const facts = { starts: new Map(), tools: new Map(), statusOnly: new Set(), plugins: new Map() }, pending = new Map();
  let retainedText = 0;
  let last = 0;
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { return null; }
    if (event.seq !== last + 1) return null;
    hash.update(canonicalJson(event)).update('\n');
    if (['thinking', 'text', 'say'].includes(event.kind)) {
      const id = source.id + ':' + streamKey(event);
      if (!facts.starts.has(id)) { facts.starts.set(id, event.seq); retainedText += id.length; }
    } else if (event.kind === 'step' && event.tool === 'Plan') facts.statusOnly.add(event.seq);
    else if (event.kind === 'user') {
      pending.clear();
      if (event.plugins?.length) {
        const badges = require('./plugin-badges').publicBadges(event.plugins);
        facts.plugins.set(event.seq, badges);
        retainedText += JSON.stringify(badges).length;
      }
    }
    else if (event.kind === 'do' || event.kind === 'out') {
      const call = event.callId && JSON.stringify([event.round || event._round || 1, event.seg || 1, event.callId]);
      const at = epoch(event.at);
      if (event.kind === 'do') {
        const tool = { toolKind: String(event.toolKind || '').slice(0, 40), startedAt: at, lastProgressAt: at };
        facts.tools.set(event.seq, tool);
        if (call) pending.set(call, tool);
      } else {
        let tool = pending.get(call);
        if (!tool) {
          tool = { startedAt: at, standaloneOutput: true };
          facts.tools.set(event.seq, tool);
        }
        tool.endedAt = at; tool.lastProgressAt = at;
        pending.delete(call);
      }
    }
    if (++last === Number(source.revision)) break;
  }
  if (last !== Number(source.revision) || hash.digest('hex') !== source.journalDigest) return null;
  const count = facts.starts.size + facts.tools.size + facts.statusOnly.size + facts.plugins.size + Math.ceil(retainedText / 64) + 1;
  if (count <= 2048) {
    cachedRows -= factCache.get(key)?.count || 0;
    factCache.set(key, { facts, version, count }); cachedRows += count;
    while (cachedRows > 8192 || factCache.size > 32) {
      const oldest = factCache.keys().next().value;
      cachedRows -= factCache.get(oldest).count; factCache.delete(oldest);
    }
  }
  return facts;
}

function project(body, root, journals, readJournal = readRows) {
  if (!body || body.imported || !journals?.length) return body;
  const { messages, tools } = body.snapshot;
  const sources = body.coverage?.sources || [], versions = new Map(journals.map(({ ref, version }) => [ref, version]));
  const buckets = new Map(), toolAt = new Map(), seenKeys = new Set(messages.map(m => m.taskOutputKey).filter(Boolean));
  const nativeMessages = new Map(), sourceStarts = new Map(), hidden = new Set(), legacyBySource = new Map();
  const sourceIndices = new Map(sources.map((source, i) => [source.id, i]));
  const segment = id => typeof id === 'string' && id.slice(0, id.indexOf(':'));
  for (const [i, m] of messages.entries()) {
    const ref = segment(m.id);
    if (versions.has(ref)) {
      if (m.nativeStatusOnly) hidden.add(i);
      if (!nativeMessages.has(ref)) nativeMessages.set(ref, []);
      nativeMessages.get(ref).push({ m, i });
    }
    if (sourceIndices.has(ref) && !sourceStarts.has(ref)) sourceStarts.set(ref, i);
  }
  // Message counts in new verified snapshots also locate empty Runner segments
  // between Pi segments, whose archive messages carry no Runner prefix.
  let tail = messages.length;
  const ends = new Map();
  for (let i = sources.length - 1; i >= 0; i--) {
    const source = sources[i];
    ends.set(source.id, tail);
    if (Number.isSafeInteger(source.messageCount)) tail -= source.messageCount;
    else if (sourceStarts.has(source.id)) tail = sourceStarts.get(source.id);
  }
  let incomplete = false, ordinal = 0;
  function bucket(position) {
    if (!buckets.has(position)) buckets.set(position, []);
    return buckets.get(position);
  }
  for (const [sourceIndex, source] of sources.entries()) {
    if (source.adapterId === 'pi' || !versions.has(source.id)) continue;
    const prefix = source.id + ':', native = nativeMessages.get(source.id) || [];
    // Only old, checksum-verified replicas lack the native presentation metadata.
    const legacy = source.requirementPresentation !== 1 && legacyFacts(root, source);
    if (legacy) {
      legacyBySource.set(source.id, legacy);
      for (const { m, i } of native) if (legacy.statusOnly.has(Number(m.id.slice(prefix.length)))) hidden.add(i);
    }
    const version = versions.get(source.id);
    if (!version) continue;
    const rows = readJournal(root, source.id, version);
    if (!rows.length) continue;
    const end = native.length ? native.at(-1).i + 1 : ends.get(source.id);
    const start = native[0]?.i ?? end;
    function sequence(message) {
      if (Number.isSafeInteger(message.nativeSequence)) return message.nativeSequence;
      const suffix = message.id.slice(prefix.length);
      if (/^\d+$/.test(suffix)) return Number(suffix);
      return legacy?.starts?.get(message.id);
    }
    let offset = 0, last = -1;
    for (const row of rows) {
      if (row.after < last || row.after > Number(source.revision)) { incomplete = true; continue; }
      last = row.after;
      if (row.taskOutputKey && seenKeys.has(row.taskOutputKey)) continue;
      if (row.taskOutputKey && row.kind === 'message') seenKeys.add(row.taskOutputKey);
      let position = start;
      if (row.after === Number(source.revision)) position = end;
      else if (row.after > 0) {
        while (offset < native.length && sequence(native[offset].m) <= row.after) offset++;
        if (offset < native.length && sequence(native[offset].m) == null) { incomplete = true; continue; }
        position = native[offset]?.i ?? end;
      }
      bucket(position).push({ row, source: sourceIndex, seq: row.after, ordinal: ordinal++ });
    }
  }
  if (!buckets.size && !hidden.size && !legacyBySource.size && !tools.some(tool => tool.nativeStandaloneOutput)) return incomplete ? { ...body, taskOutputIncomplete: true } : body;
  const nativeTools = new Map();
  for (const tool of tools) {
    const ref = segment(tool.id);
    if (versions.has(ref) && tool.id.startsWith(ref + ':' + ref + ':')) {
      const seq = Number(tool.id.slice(2 * (ref.length + 1)));
      if (Number.isSafeInteger(seq)) toolAt.set(tool, { source: sourceIndices.get(ref), seq });
    }
    const at = Math.min(messages.length, Math.max(0, Number(tool.after || 0) + 1));
    if (!nativeTools.has(at)) nativeTools.set(at, []);
    nativeTools.get(at).push(tool);
  }
  const state = { messages: [], tools: [] }, controlled = new Map();
  function appendControl({ row, source, ordinal }) {
    if (row.kind === 'message') {
      state.messages.push({ ...taskOutput.message(row), id: 'task-record:' + sources[source].id + ':' + ordinal });
      return;
    }
    // Task and native tool IDs occupy separate namespaces; an update must
    // never adopt a native tool with a coincidentally equal call ID.
    if (!controlled.has(source)) controlled.set(source, { messages: state.messages, tools: [] });
    const track = controlled.get(source), count = track.tools.length;
    const { tool } = require('../pi-session/event-stream').apply(track, row.event);
    if (!tool) return;
    const at = epoch(row.event.at) || epoch(row.at);
    if (track.tools.length > count) {
      tool.startedAt = at;
      state.tools.push(tool);
    }
    tool.updatedAt = at;
    if (row.event.type === 'tool_execution_end') tool.endedAt = at;
  }
  const indexMap = [];
  for (let i = 0; i <= messages.length; i++) {
    const controls = buckets.get(i) || [], originals = nativeTools.get(i) || [];
    let pointer = 0;
    for (const tool of originals) {
      const native = toolAt.get(tool);
      while (native && pointer < controls.length && (controls[pointer].source < native.source ||
             controls[pointer].source === native.source && controls[pointer].seq < native.seq))
        appendControl(controls[pointer++]);
      const facts = native && legacyBySource.get(sources[native.source]?.id)?.tools.get(native.seq);
      const restored = { ...tool, ...facts, after: Math.max(0, state.messages.length - 1) };
      if (restored.standaloneOutput || restored.nativeStandaloneOutput) {
        delete restored.callId; delete restored.standaloneOutput; delete restored.nativeStandaloneOutput;
      }
      state.tools.push(restored);
    }
    while (pointer < controls.length) appendControl(controls[pointer++]);
    if (i < messages.length) {
      indexMap[i] = state.messages.length;
      if (hidden.has(i)) continue;
      let row = messages[i];
      const ref = segment(row.id), legacy = legacyBySource.get(ref);
      if (legacy) {
        const suffix = row.id.slice(ref.length + 1);
        if (row.role === 'user') row = { ...row, plugins: legacy.plugins.get(Number(suffix)) || [], sentAt: epoch(row.sentAt) };
        if (row.role === 'assistant' && legacy.starts.has(row.id))
          row = { ...row, completedAt: epoch(row.completedAt), blocks: row.blocks.map(block => ({ ...block, done: row.done })) };
      }
      state.messages.push(row);
    }
  }
  const turnMetrics = body.snapshot.turnMetrics?.map(row => ({ ...row,
    fromMessage: indexMap[row.fromMessage], toMessage: indexMap[row.toMessage] }));
  return { ...body, taskOutputIncomplete: incomplete,
    snapshot: { ...body.snapshot, ...state, ...(turnMetrics ? { turnMetrics } : {}) } };
}
module.exports = { generation, project };
