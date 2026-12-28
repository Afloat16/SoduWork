'use strict';

const path = require('node:path').posix;
const drafts = require('../pi-session/plugin-draft-candidates');
const resources = require('../plugin-resources');
const { readRecorded } = require('./metadata-snapshot.cjs');
const BASELINE = /^jiyong-development\/[^/]+\/baseline\.json$/;

function candidate(relative) {
  const name = path.basename(relative).toLowerCase();
  return drafts.ARCHIVE.test(name) || name === drafts.DRAFT_NAME || name === 'plugin.json';
}

function resource(relative) {
  if (relative.startsWith('shared-media/') || relative.includes('/shared-media/')) {
    const name = relative.slice(relative.lastIndexOf('shared-media/'));
    try { require('../../core/plugin-shared-media.cjs').normalize({ [name]:{ size:0, sha256:'0'.repeat(64) } }); return true; }
    catch { return false; }
  }
  const match = /(?:^|\/)((?:templates|examples|assets|scripts|references|ui)\/.+)$/.exec(relative);
  if (!match) return false;
  try { resources.resourcePath(match[1]); return true; } catch (_) { return false; }
}

async function load(root, relative, receipts, skillRuntimeEntry, profile, mediaOrigins, frozenFiles) {
  const frozen = frozenFiles && require('./frozen-file-index.cjs').index(frozenFiles);
  const dependencies = new Set([relative]), signatures = [];
  function verified(name, limit) {
    const record = frozen?.get(name);
    const stamp = frozen ? record?.stamp : receipts.get(name);
    if (!stamp) throw Error('缺少插件文件：' + name);
    dependencies.add(name);
    const file = readRecorded(record?.root || root, record?.relative || name, stamp, limit);
    if (record && file.revision !== record.sha256) throw Error('插件文件已改变：' + name);
    return file;
  }
  const disk = require('node:path'), fs = require('node:fs');
  const versions = require('./runtime-artifacts.cjs');
  const media = require('../personal-plugin-shared-media.cjs');
  function recordedFile(name) {
    const base = mediaOrigins?.get(name)?.root || root;
    const file = disk.join(base, name);
    resources.assertNoLinks(base, file);
    const stat = fs.lstatSync(file, { bigint:true });
    if (!stat.isFile() || stat.nlink !== 1n || !versions.same(receipts.get(name), versions.stamp(stat)))
      throw Error('共享媒体缺少该会话版本的文件记录');
    dependencies.add(name);
    return file;
  }
  const archive = drafts.ARCHIVE.test(relative);
  const large = archive && Number(receipts.get(relative)?.[2]) > require('../plugin-package-limits.cjs').MAX_PACKAGE_BYTES;
  const manifest = large ? {} : verified(relative, drafts.MAX_BYTES);
  let body;
  if (archive && (large || require('../plugin-package-reader.cjs').hasSharedMedia(manifest.bytes))) {
    const file = recordedFile(relative);
    const size = fs.statSync(file).size;
    if (size > require('../../core/plugin-shared-media.cjs').MAX_BYTES) throw Error('插件包超过 512 MiB');
    if (!manifest.revision) manifest.revision = media.digest(file, size);
    body = (await require('../personal-media-archive.cjs').read(file, profile, manifest.revision)).body;
    recordedFile(relative);
  } else {
    body = archive ? require('../plugin-package-reader.cjs').readPersonalArchive(manifest.bytes)
      : drafts.parseJson(manifest.bytes.toString('utf8'));
  }
  signatures.push(manifest.revision);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('插件草稿格式无效');
  if (path.basename(relative).toLowerCase() === 'plugin.json' &&
      (!['method', 'connector', 'workflow', 'app'].includes(body.template) ||
       !['name', 'description', 'instructions'].every(key => typeof body[key] === 'string' && body[key].trim()))) return null;
  const looseResources = archive ? [] : require('./draft-page-preview.cjs').declarations(body);
  if (body.resources != null) {
    if (!Array.isArray(body.resources) || body.resources.length > resources.MAX_FILES) throw Error('插件资源数量超过限制');
    let remaining = resources.MAX_BYTES;
    const rows = body.resources.map(row => {
      const name = resources.resourcePath(row?.path);
      if (Object.hasOwn(row, 'content')) return row;
      const file = verified(path.join(path.dirname(relative), name), Math.min(remaining, resources.MAX_FILE_BYTES));
      remaining -= file.bytes.length;
      signatures.push([name, file.revision]);
      return { ...row, encoding: 'base64', content: file.bytes.toString('base64') };
    });
    body = { ...body, resources: resources.normalize(rows) };
  }
  if (body.sharedMedia && !archive) {
    const index = require('../../core/plugin-shared-media.cjs').normalize(body.sharedMedia);
    const origins = new Map();
    for (const name of Object.keys(index)) {
      const member = path.join(path.dirname(relative), name);
      recordedFile(member);
      const origin = mediaOrigins?.get(member);
      if (origin) origins.set(name, { root:origin.root, file:disk.join(origin.root, member) });
    }
    media.collect(body, root, disk.dirname(disk.join(root, relative)), profile, origins, { verifyContents: Boolean(profile) });
    for (const [name, row] of Object.entries(index)) {
      recordedFile(path.join(path.dirname(relative), name));
      signatures.push([name, row.sha256]);
    }
  }
  let editBaseline;
  if (body.template === 'app') {
    const editDir = /^(jiyong-development\/[^/]+)\//.exec(relative)?.[1];
    const paths = editDir ? [editDir + '/baseline.json'] : [...receipts.keys()].filter(name => BASELINE.test(name));
    for (const name of paths) {
      const value = drafts.parseJson(verified(name, 1024 * 1024).bytes.toString('utf8'));
      if (value?.key === body.key) {
        if (editBaseline) throw Error('此会话有多个同名即用修改基线');
        editBaseline = value;
      }
    }
    if (editDir && !editBaseline) throw Error('即用修改基线无法核验');
  }
  const skills = require('../pi-session/skill-package-candidate');
  const skill = skills.fromLegacy(body, { skillRuntimeEntry }, archive ? manifest.bytes : undefined);
  let checksum;
  if (!skill) {
    const preview = require('../personal-plugins').preflight(body);
    const failed = preview.checks?.find(row => row.ok === false);
    if (!preview.ok || failed) throw Error(failed?.label || '插件静态检查未通过');
    checksum = preview.checksum;
  }
  return { body, looseResources, ...(skill ? skills.result(skill) : { checksum }), editBaseline, dependencies: [...dependencies],
    revision: drafts.revisionOf(signatures), digest: manifest.revision, skillName: skill?.name };
}

async function inspect(root, files, receipts, skillRuntimeEntry, mediaOrigins) {
  const cards = [];
  const { isAuthored, assertCreatorDraft } = require('./runtime-artifacts.cjs');
  for (const { relative, stamp, pendingPluginCheck } of files) {
    let loaded, diagnostic, authoring;
    try {
      loaded = await load(root, relative, receipts, skillRuntimeEntry, undefined, mediaOrigins);
      if (!loaded) continue;
      // Compare the revision computed from the recorded package and all
      // dependencies. A changed resource creates a different revision.
      if (isAuthored(pendingPluginCheck) && pendingPluginCheck.revision === loaded.revision) {
        authoring = pendingPluginCheck.authoring;
        assertCreatorDraft(authoring, loaded);
      }
    } catch (error) {
      if (!loaded && path.basename(relative).toLowerCase() === 'plugin.json') continue;
      diagnostic = require('../pi-session/plugin-generation-gate.cjs').diagnostic({ relative }, error);
    }
    const revision = loaded?.revision || drafts.revisionOf(stamp);
    const dependencies = loaded?.dependencies || [];
    const revisionAt = dependencies.reduce((at, name) =>
      Math.max(at, Number(receipts.get(name)[3]) / 1e6), Number(stamp[3]) / 1e6);
    cards.push({ relative, pluginDraft: true, pluginPackage: drafts.ARCHIVE.test(relative), skillPackage: Boolean(loaded?.skillName),
      pluginKey: loaded?.skillName || loaded?.body.key || '', pluginName: loaded?.skillName || loaded?.body.name || '',
      pluginVersion: loaded?.body.version || '', pluginRevision: revision, pluginManifestDigest: loaded?.digest,
      dependencies, looseResources: loaded?.looseResources, pluginDeliveryPaths: (loaded?.body.resources || []).map(row => path.join(path.dirname(relative), row.path)),
      pluginRevisionAt: Math.round(revisionAt), pluginValidation: { state: diagnostic ? 'invalid' : 'ready',
        revision, relative, attempt: 0, ...(authoring ? { authoring } : {}),
        ...(!diagnostic && loaded?.checksum ? { checksum: loaded.checksum } : {}),
        ...(diagnostic ? { diagnostic } : {}) } });
  }
  return cards;
}

module.exports = { candidate, resource, inspect, load, BASELINE };
