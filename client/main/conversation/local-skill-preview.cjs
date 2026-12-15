'use strict';

const path = require('node:path');
const { isTrusted } = require('../access-control/preferences');
const { grantLifetime } = require('../device-auth-request');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const { home } = require('../source-windows-profile.cjs');
const { fetchPolicy } = require('./capabilities');
const snapshot = require('./metadata-snapshot.cjs');
const frontmatter = require('./skill-frontmatter');
const skillRoots = require('./skill-roots');

const UNAVAILABLE = 'LOCAL_SKILL_UNAVAILABLE';
const TOO_LARGE = 'LOCAL_SKILL_TOO_LARGE';
const CHANGED = 'LOCAL_SKILL_CHANGED';
const HEADER_BYTES = 64 * 1024 + 16;

function failure(code = UNAVAILABLE) {
  return { ok: false, code };
}

function rootKey(directory) {
  const fullPath = path.resolve(directory);
  return process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
}

function locations(app, options) {
  const profile = app.getPath('userData');
  const homeDirectory = options?.home || home(app);
  const codexDirectory = path.resolve((options?.env || process.env).CODEX_HOME ||
    path.join(homeDirectory, '.codex'));
  const codex = path.join(codexDirectory, 'skills');
  // Match the source keys reported by the Runner. A custom CODEX_HOME outside
  // the usual .codex directory can be reported with generic local provenance.
  const codexSource = rootKey(codex).split(path.sep).slice(-2).join('/') === '.codex/skills'
    ? 'codex' : 'local';
  const checkout = path.resolve(__dirname, '../../..');
  const candidates = [
    [path.join(checkout, 'skills'), checkout, 'builtin'],
    [path.join(profile, 'runner', 'data', 'skills'), profile, 'soduwork'],
    [path.join(profile, 'skills'), profile, 'soduwork'],
    [path.join(homeDirectory, '.pi', 'agent', 'skills'), homeDirectory, 'pi'],
    [path.join(homeDirectory, '.agents', 'skills'), homeDirectory, 'agents'],
    [codex, path.dirname(codexDirectory), codexSource],
    [path.join(homeDirectory, '.claude', 'skills'), homeDirectory, 'claude'],
  ];
  if (app.isPackaged) candidates.unshift([path.join(process.resourcesPath, 'skills'), process.resourcesPath, 'builtin']);
  const byPath = new Map();
  for (const [root, anchor, sourceKey] of candidates) {
    if (!byPath.has(rootKey(root))) byPath.set(rootKey(root), { root, anchor, sourceKey });
  }
  return skillRoots.roots(app, options).map(root => byPath.get(rootKey(root))).filter(Boolean);
}

function headerOf(bytes) {
  // Latin-1 keeps byte offsets intact even if the bounded read ends inside
  // a multi-byte character in the Markdown body.
  const header = bytes.toString('latin1').match(/^(?:\xef\xbb\xbf)?---(?:\r\n|\n|\r)[\s\S]*?(?:\r\n|\n|\r)---(?:\r\n|\n|\r|$)/);
  return header && bytes.subarray(0, header[0].length);
}

function matches(metadata, row) {
  return metadata.name.trim() === row.name && metadata.description === row.description &&
    (metadata.compatibility || '') === (row.compatibility || '');
}

async function findPreview(app, options, roots, row) {
  let candidate, changed = false;
  for (const directory of await skillRoots.discoverAsync(app, options)) {
    const location = roots.find(({ root }) => {
      const relative = path.relative(root, directory);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (location?.sourceKey !== row.sourceKey) continue;
    const file = path.join(directory, 'SKILL.md');
    try {
      const checked = await snapshot.readAsync(location.anchor, file,
        { maxBytes: HEADER_BYTES, prefix: true, maxFileBytes: Infinity, singleLink: true });
      const header = headerOf(checked.bytes);
      if (!header) continue;
      const metadata = frontmatter.parse(header, undefined, app, { fallbackName: path.basename(directory) });
      if (metadata.name.trim() !== row.name) continue;
      if (!matches(metadata, row)) {
        changed = true;
        continue;
      }
      // The Runner publishes provenance rather than file paths. Never guess
      // between two equally plausible folders for the reported skill.
      if (candidate) return failure();
      candidate = { file, anchor: location.anchor, checked };
    } catch (_) { /* Invalid or inaccessible candidates cannot grant a preview. */ }
  }
  return candidate || failure(changed ? CHANGED : UNAVAILABLE);
}

async function readPreview(candidate, row, app) {
  try {
    const { anchor, file, checked } = candidate;
    const current = await snapshot.readAsync(anchor, file, { singleLink: true });
    if (current.stat.dev !== checked.stat.dev || current.stat.ino !== checked.stat.ino ||
        current.stat.size !== checked.stat.size || current.stat.mtimeNs !== checked.stat.mtimeNs ||
        current.stat.ctimeNs !== checked.stat.ctimeNs ||
        !current.bytes.subarray(0, checked.bytes.length).equals(checked.bytes)) return failure(CHANGED);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(current.bytes);
    const metadata = frontmatter.parse(text, undefined, app, { fallbackName: path.basename(path.dirname(file)) });
    if (text.includes('\0') || !matches(metadata, row)) return failure(CHANGED);
    return { ok: true, text };
  } catch (error) {
    if (error?.code === 'CONVERSATION_METADATA_TOO_LARGE') return failure(TOO_LARGE);
    if (error?.code === 'CONVERSATION_METADATA_CHANGED' || error?.code === 'ENOENT') return failure(CHANGED);
    return failure();
  }
}

function create({ app, identityOf, loadPolicy = fetchPolicy, skillOptions }) {
  return async (event, name, sourceKey) => {
    if (!isTrusted(event) || typeof name !== 'string' || !name.trim() || name.length > 64 ||
        typeof sourceKey !== 'string') return failure();
    try {
      const page = event.sender.getURL();
      const profile = app.getPath('userData');
      const roots = locations(app, skillOptions);
      if (!roots.some(root => root.sourceKey === sourceKey)) return failure();
      const rootConfiguration = JSON.stringify(roots);
      const identity = await identityOf(app);
      const scope = connectionScope(identity);
      const lifetime = grantLifetime(identity);
      function assertCurrent() {
        lifetime?.throwIfAborted();
        if (!isTrusted(event) || event.sender.getURL() !== page || app.getPath('userData') !== profile ||
            JSON.stringify(locations(app, skillOptions)) !== rootConfiguration) throw Error('Local skill preview changed');
      }
      async function assertIdentity() {
        const current = await identityOf(app);
        assertCurrent();
        if (connectionScope(current) !== scope || current.hub !== identity.hub) throw Error('Local skill account changed');
      }
      assertCurrent();
      const policy = await loadPolicy(identity, undefined, undefined, true, app);
      assertCurrent();
      if (!policy?.ok || policy.revoked?.includes(name)) return failure();
      const row = policy.skills?.find(item => item.name === name);
      // A versioned package needs its own package identity. Native files do
      // not carry the package checksum and cannot stand in for that version.
      if (!row || row.scope !== 'local' || row.localOnly !== true || row.sourceKey !== sourceKey ||
          row.downloadable || row.checksum || row.version) return failure();
      const candidate = await findPreview(app, skillOptions, roots, row);
      await assertIdentity();
      if (candidate.ok === false) return candidate;
      const preview = await readPreview(candidate, row, app);
      await assertIdentity();
      return preview;
    } catch (_) {
      return failure();
    }
  };
}

module.exports = { create };
