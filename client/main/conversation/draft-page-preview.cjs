'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const resources = require('../plugin-resources');
const { stamp, same } = require('./runtime-artifacts.cjs');
const sharedMedia = require('../../core/plugin-shared-media.cjs');

// Only loose, named resources have a workspace file to open in the editor.
// Embedded resources and archives remain available through installation.
function declarations(body) {
  if (!Array.isArray(body.resources) || body.resources.length > resources.MAX_FILES) return [];
  const entries = new Set((Array.isArray(body.ui?.contributions) ? body.ui.contributions : [])
    .filter(row => row?.source?.type === 'package').map(row => row.source.entry));
  const members = body.resources.flatMap(row => {
    if (!row || Object.hasOwn(row, 'content')) return [];
    try {
      const name = resources.resourcePath(row.path);
      return [{ name, entry: row.kind === 'ui' && entries.has(name) && /\.html?$/i.test(name) }];
    } catch (_) { return []; }
  });
  if (body.sharedMedia) {
    try {
      const shared = sharedMedia.normalize(body.sharedMedia);
      for (const [name, spec] of Object.entries(shared)) members.push({ name, sha256: spec.sha256, size: spec.size });
    } catch (_) { /* Invalid shared media cannot extend preview access. */ }
  }
  return members;
}

function annotate(items, drafts) {
  const members = new Map();
  for (const draft of drafts) {
    if (!draft.pluginDraft || draft.pluginSuperseded || !draft.looseResources) continue;
    for (const member of draft.looseResources) {
      const name = path.posix.join(path.posix.dirname(draft.relative), member.name);
      if (!member.sha256) members.set(name, members.has(name) ? null : { member, draft });
    }
  }
  for (const item of items) {
    const match = members.get(item.relative);
    if (!match) continue;
    const { member, draft } = match;
    Object.assign(item, { pluginRelativePath: member.name, pluginPageEntry: member.entry });
    if (member.entry && item.versionId) item.frozenAppFiles = new Map(draft.looseResources.map(row =>
      [path.posix.join(path.posix.dirname(draft.relative), row.name), row.sha256]));
  }
}

// Frozen file versions can predate app metadata. Recover only the member
// names of this turn's verified manifest, without running installation checks.
const manifests = new Map();
async function annotateFrozen(items, reader) {
  const drafts = [];
  for (const item of items) {
    if (!/(?:^|\/)(?:soduwork-plugin-draft|plugin)\.json$/i.test(item.relative) ||
        !/^[a-f0-9]{64}$/.test(item.versionHash) || !reader.verify(item.path)) continue;
    const digest = item.versionHash;
    if (!manifests.has(digest)) {
      const candidates = require('../pi-session/plugin-draft-candidates');
      let fd;
      try {
        fd = await fs.promises.open(item.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const stat = await fd.stat({ bigint: true });
        if (stat.size > BigInt(candidates.MAX_BYTES) || !reader.verify(item.path, stat)) continue;
        const bytes = Buffer.alloc(Number(stat.size));
        let read = 0;
        while (read < bytes.length) {
          const { bytesRead } = await fd.read(bytes, read, bytes.length - read, read);
          if (!bytesRead) break;
          read += bytesRead;
        }
        if (read !== bytes.length || !reader.verify(item.path, await fd.stat({ bigint: true })) ||
            candidates.hash(bytes) !== digest) continue;
        let manifest;
        try { manifest = candidates.parseJson(bytes); } catch (_) { /* Invalid draft. */ }
        const plugin = manifest && ['app', 'workflow', 'method', 'connector'].includes(manifest.template);
        const members = declarations(manifest || {});
        const info = { plugin, members, name: plugin && typeof manifest.name === 'string' ? manifest.name.slice(0, 240) : '' };
        if (manifests.size >= 64) manifests.delete(manifests.keys().next().value);
        manifests.set(digest, info);
      } catch (_) { continue; }
      finally { await fd?.close(); }
    }
    const { members, plugin, name } = manifests.get(digest);
    if (plugin || path.posix.basename(item.relative) === 'soduwork-plugin-draft.json') {
      item.matePlugin = true;
      item.pluginName ||= name;
      item.pluginDeliveryPaths = members.map(row => path.posix.join(path.posix.dirname(item.relative), row.name));
    }
    if (members?.length) {
      item.pluginRelativePath = path.posix.basename(item.relative);
      drafts.push({ relative: item.relative, pluginDraft: true, looseResources: members });
    }
  }
  annotate(items, drafts);
}

// Serve only declared files and pin each opened descriptor to its observed
// identity. An entry under ui/ may refer to a sibling assets/ directory.
function mount(found) {
  if (found.item.versionId || !found.item.pluginPageEntry) return;
  const draft = found.snapshot.items.find(row => row.pluginDraft && !row.pluginSuperseded &&
    row.looseResources?.some(member => member.entry && path.resolve(path.dirname(row.path), member.name) === found.item.path));
  if (!draft) return;
  const root = fs.realpathSync.native(path.dirname(draft.path));
  const receipts = new Map(), sources = new Map(), verified = new Map();
  for (const member of draft.looseResources) {
    const logical = path.resolve(root, member.name);
    const source = member.sha256 && found.historyArtifacts?.mediaSource?.(draft, member.name);
    const file = source?.file || logical;
    try {
      resources.assertNoLinks(source?.root || root, file);
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || (member.sha256 && Number(stat.size) !== member.size)) continue;
      // One retained generation can own the page while another owns its media.
      if (source) sources.set(logical, source);
      receipts.set(file, { root:source?.root || root, stamp:stamp(stat), sha256:member.sha256 });
    } catch (_) { /* Missing resources stay unavailable. */ }
  }
  function verify(file, opened) {
    const expected = receipts.get(file);
    if (!expected) return false;
    try {
      resources.assertNoLinks(expected.root, file);
      const stat = fs.lstatSync(file, { bigint: true });
      return stat.isFile() && stat.nlink === 1n && same(expected.stamp, stamp(stat)) && (!opened || same(expected.stamp, stamp(opened)));
    } catch (_) { return false; }
  }
  async function verifyContent(file, fd) {
    const digest = receipts.get(file)?.sha256;
    if (!digest) return true;
    if (!verified.has(file)) {
      const check = async () => {
        // The first range request authenticates the whole file with bounded memory.
        const hash = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(file, { fd, autoClose: false, start: 0 })) hash.update(chunk);
        return hash.digest('hex') === digest;
      };
      verified.set(file, check().catch(() => false));
    }
    return await verified.get(file) && verify(file, fs.fstatSync(fd, { bigint: true }));
  }
  return { root, sources, revision: draft.pluginRevision, verify, verifyContent };
}

module.exports = { declarations, annotate, annotateFrozen, mount };
