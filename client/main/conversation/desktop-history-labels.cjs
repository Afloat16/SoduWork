'use strict';

// Presentation only. Never restore a grant, resolve an account's model
// preference or start discovery while opening an on-device transcript.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readAsync } = require('./metadata-snapshot.cjs');
const { isLocalHistoryRow } = require('./local-history-store.cjs');
const piArchive = require('../pi-session/archive-history');
const { assertNoLinks } = require('../plugin-resources');
const { MODES, SCHEMA } = require('../access-control/policy');
const { OPAQUE_REFERENCE } = require('../pi-session/local-model-runtime-privacy.cjs');

const MAX_BYTES = 256 * 1024;
const FIRST_PAINT_MS = 25;
const LABEL_TIMEOUT_MS = 3000;
const piBadges = new Map();
const text = value => typeof value === 'string' && value.length <= 512 && !/[\u0000-\u001f]/.test(value) ? value.trim() : '';
const fileName = id => createHash('sha256').update(id).digest('hex') + '.json';

async function smallFile(root, file) {
  assertNoLinks(root, file);
  const stat = await fs.lstat(file);
  if (stat.isFile() && stat.nlink === 1 && stat.size <= MAX_BYTES) return stat;
}

async function json(root, file) {
  try {
    const { bytes } = await readAsync(root, file, { maxBytes: MAX_BYTES, singleLink: true });
    return JSON.parse(bytes);
  } catch { return null; }
}

// Compare historical modes without resolving workspace paths (which may be
// offline shares). Only execution restores and validates the actual policies.
async function modeOf(policy, pending, cwd) {
  const chosen = pending?.revision > policy?.revision ? pending : policy;
  if (chosen?.schema === SCHEMA && MODES.has(chosen.mode) &&
      Number.isSafeInteger(chosen.revision) && chosen.revision > 0 && path.isAbsolute(cwd || '') &&
      path.isAbsolute(chosen.workspaceRoot || '')) {
    // Runner metadata may preserve an 8.3 Windows spelling while the saved
    // policy stores the native canonical spelling. The label is presentation
    // only, so canonicalize both existing paths before comparing them.
    if (!path.relative(chosen.workspaceRoot, cwd)) return chosen.mode;
    try {
      const [workspaceRoot, actualCwd] = await Promise.all([fs.realpath(chosen.workspaceRoot), fs.realpath(cwd)]);
      if (!path.relative(workspaceRoot, actualCwd)) return chosen.mode;
    } catch { /* An offline workspace keeps its conservative unlabeled state. */ }
  }
}

async function piLabels(root, row, id) {
  if (!path.isAbsolute(row.path || '') || !row.path.endsWith('.jsonl')) return {};
  const file = path.resolve(row.path);
  if (!file.startsWith(path.join(root, 'pi-agent', 'sessions') + path.sep)) return {};
  const stat = await smallFile(root, file);
  if (!stat) return {};
  // Reuse Pi's branch-aware reader for this one known path only. Looking up
  // an absent path by ID via historyEntry would trigger directory discovery.
  const key = JSON.stringify([file, id, row.cwd, stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs]);
  const cached = piBadges.get(key);
  if (cached && Date.now() < cached.retryAt) return cached.reading;
  // Coalesce repeated opens, including a second click after the soft deadline.
  // Retain labels only, never the archive object or its access policies.
  // A read that never settles must not poison every subsequent reopen.
  const entry = { retryAt: Date.now() + LABEL_TIMEOUT_MS };
  entry.reading = projectPi(root, file, stat, row, id).then(labels => {
    entry.retryAt = Infinity;
    return labels;
  }, () => {
    if (piBadges.get(key) === entry) piBadges.delete(key);
    return {};
  });
  piBadges.set(key, entry);
  if (piBadges.size > 16) piBadges.delete(piBadges.keys().next().value);
  return entry.reading;
}

async function projectPi(root, file, stat, row, id) {
  const summary = await piArchive.readSummary(file, stat, value => value, id);
  if (summary?.id !== id) return {};
  const after = await smallFile(root, file);
  if (!after || ['dev', 'ino', 'size', 'ctimeMs', 'mtimeMs'].some(key => stat[key] !== after[key])) return {};
  const cwd = row.cwd === root ? await fs.realpath(root) : row.cwd || summary.cwd;
  const [branch, last] = await Promise.all([
    modeOf(summary.accessPolicy, summary.pendingAccessPolicy, cwd),
    modeOf(summary.lastAccessPolicy, summary.lastPendingAccessPolicy, cwd),
  ]);
  // A later restriction on another branch must also be reflected in the badge.
  const modes = ['readonly', 'standard', 'full'];
  const previewAccessMode = modes[Math.min(modes.indexOf(branch), modes.indexOf(last))];
  return { modelName: summary.modelName, modelProviderId: summary.modelProviderId, previewAccessMode };
}

async function runnerLabels(root, row, id) {
  if (!/^[\w-]{1,128}$/.test(id)) return {};
  // The per-session choice is static, credential-free metadata. Do not call
  // preference.readSelection here: canonicalizing a legacy alias can write.
  const [choice, meta] = await Promise.all([
    json(root, path.join(root, 'conversation-models', fileName(id))),
    json(root, path.join(root, 'runner', 'data', 'local-runs', id, 'meta.json')),
  ]);
  const local = meta?.ref === id && meta.cli === row.adapterId && meta.eventDestination === 'local' &&
    meta.taskId?.startsWith('chat-') && !meta.detached && meta.ws === row.cwd;
  return { modelName: choice?.name, modelProviderId: choice?.providerId,
    previewAccessMode: local ? await modeOf(meta.accessPolicy, meta.nextAccessPolicy, row.cwd) : undefined };
}

async function archiveLabels(root, row) {
  const switched = row.runtimeConversationId === row.id;
  const record = switched && await json(root, path.join(root, 'conversation-runtime-segments', fileName(row.id)));
  if (switched && (record?.id !== row.id || record.active?.adapterId !== row.adapterId ||
      !text(record.active.sessionId) || record.deviceShared)) return {};
  const id = switched ? record.active.sessionId : row.id;
  const labels = !row.adapterId || row.adapterId === 'pi' ? { ...await piLabels(root, row, id) } : await runnerLabels(root, row, id);
  if (switched && record.accessPolicy) labels.previewAccessMode = await modeOf(record.accessPolicy, null, row.cwd);
  if (switched && record.active.modelName) {
    labels.modelName = record.active.modelName;
    labels.modelProviderId = record.active.modelProviderId;
  }
  return labels;
}

function labels(row, indexed, mode, archive = {}) {
  const previewAccessMode = mode || archive.previewAccessMode;
  const result = previewAccessMode ? { previewAccessMode } : {};
  const choice = text(indexed.modelName) ? indexed : archive;
  const name = text(choice.modelName);
  if (!name || name.startsWith('local:') && !OPAQUE_REFERENCE.test(name)) return result;
  let label = text(choice.modelLabel) || (name === row.modelName && text(row.modelLabel)) || name;
  if (OPAQUE_REFERENCE.test(name) && label === name) label = '本地模型';
  const providerId = text(choice.modelProviderId);
  result.modelSelection = { name, ...(providerId ? { providerId } : {}), model: { id: name, label } };
  return result;
}

async function readLabels(app, row, page = {}, onPending) {
  if (!isLocalHistoryRow(row) || !text(row.id)) return {};
  const root = path.resolve(app.getPath('userData'));
  const indexed = text(page.modelName) ? page : row;
  const mode = MODES.has(page.previewAccessMode) ? page.previewAccessMode : undefined;
  const basic = labels(row, indexed, mode);
  let timer, expired = false;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => { expired = true; resolve(basic); }, LABEL_TIMEOUT_MS);
  });
  const enrich = async () => {
    const archive = mode && basic.modelSelection ? {} : await archiveLabels(root, row).catch(() => ({}));
    const result = labels(row, indexed, mode, archive);
    const model = result.modelSelection?.model;
    if (!expired && model && OPAQUE_REFERENCE.test(model.id)) {
      // historyModel reads the presentation label from the profile's device
      // catalog, without migration, model resolution or a Hub request.
      try {
        if (await smallFile(root, path.join(root, 'local-models.secure.json')) && !expired &&
            path.resolve(app.getPath('userData')) === root) {
          const info = require('../local-model-store.cjs').historyModel(model.id, model.label);
          model.label = text(info?.label) || model.label;
          if (info?.missing) Object.assign(model, { unavailable: true, missing: true });
        }
      } catch { /* An unavailable local catalog never prevents reading. */ }
    }
    return result;
  };
  const complete = Promise.race([enrich().catch(() => basic), deadline]).finally(() => clearTimeout(timer));
  if (!onPending) return complete;
  // A slow disk may miss the first paint. Keep this exact read for the
  // mounted page so it can update without a second click or a second scan.
  let paintTimer;
  try {
    const first = await Promise.race([complete, new Promise(resolve => {
      paintTimer = setTimeout(resolve, FIRST_PAINT_MS);
    })]);
    if (first) return first;
    onPending(complete);
    return basic;
  } finally { clearTimeout(paintTimer); }
}

module.exports = { readLabels };
