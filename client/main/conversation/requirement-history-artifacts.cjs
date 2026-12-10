'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { mtimeMs } = require('../file-stat-time.cjs');
const { read } = require('./metadata-snapshot.cjs');
const contract = require('./delivery-contract');
const versions = require('./runtime-artifacts.cjs');
const { epoch } = require('./message-time');
const archives = require('./device-history-artifacts.cjs');

// Only the local immutable archive, an authenticated business receipt, or a
// completed browser capture in a desktop-allocated scratch directory can
// identify an old output. Never enumerate the project on history open.
function project(body, { profile, row, journals, workRoot, receipts }) {
  if (!body || body.imported) return null;
  const stored = body.localArtifactHistory;
  const cwd = row.deliveryWorkspaceKey ? require('./delivery-workspace.cjs').resolve(row.cwd, row.deliveryWorkspaceKey).draftRoot : row.cwd;
  let root;
  try { root = fs.realpathSync.native(cwd); }
  catch { return stored || null; }
  const history = stored || row.retained || { version: 1, root, items: [] };
  if (history.root !== root) return stored || null;
  const items = new Map(history.items.map(entry => [entry.metadata.relative, entry]));
  const resources = new Map((history.resources || []).map(entry => [entry.metadata.relative, entry]));
  const taskIds = new Set(row.taskIds);
  for (const [taskId, files] of Object.entries(receipts?.tasks || {})) {
    if (!taskIds.has(taskId)) continue;
    for (const file of files) {
      const name = file.filename, kind = contract._kindOf(name);
      if (items.has(name) || resources.has(name) || !archives.eligible(name) ||
          (!kind && !/\.(?:css|m?js|woff2?|ttf|ico|wasm)$/i.test(name)) ||
          !/^[a-f0-9]{64}$/i.test(file.sha256) ||
          !Number.isSafeInteger(file.size) || file.size < 1) continue;
      const stat = archives.stable(root, name);
      if (!stat || Number(stat.size) !== file.size) continue;
      // File contents are authenticated on first use. Opening a requirement
      // that delivered a large website must not hash all its files on click.
      const item = entry(name, stat, { turnId: file.evidenceMeta.identifier }, file.category === 'primary');
      item.receiptHash = file.sha256.toLowerCase();
      (kind ? items : resources).set(name, item);
    }
  }
  function entry(name, stat, source, primary, screenshot = false) {
    const kind = contract._kindOf(name);
    return { stamp: versions.stamp(stat), source: { sessionId: row.id, ...source }, metadata: {
      artifactId: contract._artifactId(kind, name), kind, relative: name, name: path.basename(name), title: path.basename(name),
      size: Number(stat.size), at: Math.round(mtimeMs(stat)), primary, preview: ['website', 'image', 'video', 'pdf'].includes(kind),
      ...(screenshot ? { processEvidence: true, evidenceSource: 'requirement-browser-capture' } : {}) } };
  }
  const result = () => ({ ...history, items: [...items.values()], resources: [...resources.values()] });
  if (!workRoot || row.deliveryWorkspaceKey) return result();
  try {
    if (!archives.isScratchDirectory(workRoot, cwd, root, path.basename(root))) return result();
  } catch { return result(); }

  const sources = (body.coverage?.sources || []).filter(s => s.adapterId !== 'pi' && /^[\w-]+$/.test(s.id));
  const shots = require('./screenshot-evidence').recordedBrowserShots;
  if (!sources.length || !body.snapshot.tools.some(tool => shots(tool).some(name => !items.has(name) || items.get(name).receiptHash))) return result();
  const { messages, tools } = require('./requirement-runner-history.cjs').project(body, profile, journals).snapshot;
  const runs = new Map();
  for (const source of sources) {
    try {
      const file = path.join(profile, 'runner', 'data', 'local-runs', source.id, 'meta.json');
      const meta = JSON.parse(read(profile, file, { maxBytes: 1024 * 1024 }).bytes);
      if ((meta.ws === cwd || archives.matchesJournalRoot(root, meta.ws)) && meta.ref === source.id && ['done', 'failed', 'stopped', 'interrupted'].includes(meta.state))
        runs.set(source.id, { start: archives.epoch(meta.firstStarted || meta.started), end: archives.epoch(meta.ended) });
    } catch { /* Missing legacy execution receipts cannot identify an output. */ }
  }
  const anchors = [], nextUsers = new Map();
  let userIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'user') { nextUsers.set(userIndex, epoch(messages[i].sentAt)); userIndex = i; }
    anchors.push(userIndex);
  }
  for (const tool of tools) {
    const names = shots(tool);
    if (!names.length) continue;
    const source = (tool.id || '').split(':')[0], run = runs.get(source);
    const index = anchors[tool.after], user = messages[index];
    if (!run?.start || !run.end || !user || !epoch(user.sentAt)) continue;
    for (const name of names) {
      if (items.has(name) && !items.get(name).receiptHash) continue;
      const stat = archives.stable(root, name);
      const from = Math.max(run.start, epoch(user.sentAt)), next = messages[tool.after + 1];
      const until = Math.min(run.end, nextUsers.get(index) || run.end, epoch(next?.completedAt || next?.sentAt) || run.end);
      if (!stat || !archives.during(stat, { start: from, end: until }) || !archives.raster(root, name, stat)) continue;
      const item = entry(name, stat, { turnId: user.submissionId || user.id, userMessageIndex: index, evidenceToolId: tool.id }, false, true);
      if (items.get(name)?.receiptHash) item.receiptHash = items.get(name).receiptHash;
      items.set(name, item);
    }
  }
  return result();
}

module.exports = { project };
