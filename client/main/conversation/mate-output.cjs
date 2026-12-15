'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runtime = require('./artifact-runtime');
const versions = require('./runtime-artifacts.cjs');
const drafts = require('../pi-session/plugin-draft-candidates');
const limit = 20 * 1024 * 1024;

function payload(name, bytes, at, checkOnly = false) {
  if (bytes.length > limit) throw Error('单份成果不能超过 20 MB');
  if (checkOnly) return { ok: true, size: bytes.length };
  return { ok: true, name, size: bytes.length, at, data: bytes.toString('base64') };
}

async function fileBytes(session, found, listedAt) {
  const { item, historyArtifacts: reader } = found;
  if (found.stat.size > limit) throw Error('单份成果不能超过 20 MB');
  const root = reader ? path.dirname(found.path) :
    await fs.promises.realpath(require('./delivery-workspace.cjs').root(session.cwd, session.deliveryWorkspace));
  const file = await require('./metadata-snapshot.cjs').readAsync(root, found.path, { maxBytes: limit, singleLink: Boolean(reader) });
  if (reader && !reader.verify(found.path, file.stat) ||
      item.historicalVersion && !versions.same(item.historicalVersion, versions.stamp(file.stat)) ||
      item.versionHash && file.revision !== item.versionHash ||
      !reader && Number(file.stat.ctimeNs / 1000000n) > listedAt) throw Error('成果文件已改变，请重新选择成果');
  return file.bytes;
}

async function plugin(session, found, app, listedAt, checkOnly) {
  const { item, historyArtifacts: reader } = found;
  const identityOf = require('../device-auth').identity;
  let draft;
  if (reader) {
    const original = { ...item, artifactId: item.originalArtifactId || item.artifactId };
    const profile = app.getPath('userData');
    let loaded;
    if (item.versionId) {
      // The manifest and an unchanged dependency may live in different
      // archive generations. Resolve both from the selected turn's receipts.
      const files = reader.packageFiles(item);
      const entry = files.find(file => path.join(file.root, file.relative) === found.path && file.sha256 === item.versionHash);
      if (!entry) throw Error('插件成果已改变');
      loaded = await require('../app-resource-cache.cjs').request({ action: 'read-history-package', root: entry.root,
        relative: entry.relative, profile, frozenFiles: files, receipts: files.map(file => [file.relative, file.stamp]),
        mediaOrigins: files.map(file => [file.relative, file]), skillRuntimeEntry: require('./skill-frontmatter').runtimeEntry(undefined, true) });
    } else loaded = await reader.readPlugin(original, profile);
    if (!loaded || item.pluginRevision && loaded.revision !== item.pluginRevision ||
        item.versionHash && loaded.digest !== item.versionHash) throw Error('插件成果已改变');
    draft = loaded.kind === 'skill' ? loaded : { body: require('../jiyong-edit-source.cjs').historicalBody(app,
      loaded.body, loaded.editBaseline, drafts.ARCHIVE.test(item.relative)) };
  } else {
    draft = await require('../pi-session/plugin-draft').readSessionAsync(session, item.artifactId, app, identityOf, item.pluginRevision);
    if (!draft.ok) throw Error(draft.reason);
    if (draft.source?.relative && draft.source.relative !== item.relative) throw Error('成果已更新，请重新打开发送卡');
  }
  if (draft.kind === 'skill') return payload(draft.skillPackage.name, Buffer.from(draft.skillPackage.base64, 'base64'), item.at, checkOnly);
  // Keep signatures and the original archive encoding when the output was
  // already packaged. Source authorization still applies before releasing it.
  const originalBytes = drafts.ARCHIVE.test(item.relative) ? () => fileBytes(session, found, listedAt) : undefined;
  const exported = await require('../personal-plugins').archiveDraftForSharing(app, draft.body, limit, originalBytes);
  return payload(exported.name, exported.bytes, item.at, checkOnly);
}

async function prepare(session, id, expected, app) {
  if (typeof id !== 'string' || !id || !Number.isSafeInteger(expected?.listedAt) || !Number.isFinite(expected.at))
    throw Error('请重新选择成果');
  const found = await runtime.resolveView(session, id);
  if (!found.ok) throw Error(found.reason);
  const { item, historyArtifacts: reader } = found;
  await reader?.authorize();
  if (Number(item.at || 0) !== expected.at || expected.pluginRevision && item.pluginRevision !== expected.pluginRevision)
    throw Error('成果已更新，请重新打开发送卡');
  if (item.handoffIssue) throw Error(item.handoffIssue);
  const checkOnly = expected.checkOnly === true;
  const isPlugin = (item.pluginDraft || item.matePlugin || item.name === drafts.DRAFT_NAME || drafts.ARCHIVE.test(item.relative)) && !drafts.SKILL_ARCHIVE.test(item.relative);
  const isPackage = !isPlugin && (item.kind === 'website' || item.handoffFiles?.length || /\.(?:md|markdown)$/i.test(item.relative));
  if (expected.packageRevision !== undefined && !isPackage) throw Error('成果已更新，请重新打开发送卡');
  // Check the displayed group even when the new selection resolves to a plain file.
  if (expected.handoffFiles !== undefined && JSON.stringify(expected.handoffFiles) !== JSON.stringify(item.handoffFiles || []))
    throw Error('成果清单已更新，请重新打开发送卡');
  let result;
  if (isPlugin) {
    result = await plugin(session, found, app, expected.listedAt, checkOnly);
  } else if (isPackage) {
    const website = item.kind === 'website';
    const options = { mateWebsite: website, listedAt: expected.listedAt, metadataOnly: checkOnly,
      listedManifestRevision: expected.listedManifestRevision, expectedRevision: expected.packageRevision,
      maxOutputBytes: limit };
    if (reader && !item.versionId) {
      const files = reader.packageFiles?.(item) || [];
      const entry = files.find(row => path.join(row.root, row.relative) === found.path);
      if (!entry) throw Error('缺少成果的历史文件记录');
      options.mateRoot = entry.root;
      options.mateSource = { items: [{ relative: item.relative, title: item.title, handoffFiles: item.handoffFiles }], files };
    } else if (!reader && item.historical) {
      const root = await fs.promises.realpath(require('./delivery-workspace.cjs').root(session.cwd, session.deliveryWorkspace));
      if (!item.historicalVersion || path.resolve(root, item.relative) !== found.path) throw Error('缺少成果的历史文件记录');
      options.mateRoot = root;
      options.mateSource = { items: [{ relative: item.relative, title: item.title, handoffFiles: item.handoffFiles }], files: [{ root, relative: item.relative, stamp: item.historicalVersion, recordedStamp: true }] };
    }
    const packaged = await require('./delivery-package-worker').prepare(session, [id], options);
    if (expected.packageRevision && expected.packageRevision !== packaged.manifest.revision)
      throw Error('成果已更新，请重新打开发送卡');
    if (checkOnly) result = { ok: true, packageRevision: packaged.manifest.revision };
    else {
      result = payload(packaged.filename, packaged.bytes, item.at);
      if (website) Object.assign(result, { website: true, preview: { status: 'zip_only', entry: packaged.manifest.entryPath } });
    }
  } else result = payload(path.basename(item.relative || found.path), await fileBytes(session, found, expected.listedAt), item.at, checkOnly);
  await reader?.authorize();
  return result;
}

module.exports = { prepare };
