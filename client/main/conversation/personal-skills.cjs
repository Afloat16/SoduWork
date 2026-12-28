'use strict';

// A desktop-owned catalog. Neither the index nor its immutable package directories
// are part of any Agent/Runner discovery root. The renderer never supplies a path.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { accountId, grantLifetime } = require('../device-auth-request');
const { assertNoLinks } = require('../plugin-resources');
const { replaceFileSync } = require('../verified-file-replace.cjs');
const candidate = require('../pi-session/skill-package-candidate');
const snapshot = require('./metadata-snapshot.cjs');
const { portablePath } = require('./portable-workspace');
const { createEntriesSync } = require('./zip-archive');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const maxUnpacked = 30 * 1024 * 1024;
const maxSkills = 200;
const maxFiles = 300;
const maxDepth = 32;
const maxIndex = 2 * 1024 * 1024;
const validName = name => typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
const validChecksum = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const imageTypes = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp']]);
const textType = /^\.(?:md|txt|json|ya?ml|toml|[ct]sv|xml|html|css|[cm]?js|[jt]sx?|py|sh|bash|ps1|bat|ini|cfg|sql|svg)$/i;
const writeOptions = { mode: 0o600, flag: 'wx' };
const directoryOptions = { mode: 0o700, recursive: true };

let builtinNames;
function isBuiltIn(name) {
  if (!builtinNames) {
    const names = new Set(['browser-use', 'computer-use', 'office', 'officecli', 'mcp-tools']);
    const roots = [path.resolve(__dirname, '../../../skills')];
    if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'skills'));
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
        if (dir.isDirectory() && fs.existsSync(path.join(root, dir.name, 'SKILL.md'))) names.add(dir.name);
      }
    }
    builtinNames = names;
  }
  return builtinNames.has(name);
}

function fileInfo(name, data) {
  const ext = path.extname(name).toLowerCase();
  const kind = imageTypes.has(ext) ? 'image' :
    (!ext || textType.test(ext)) && !data.includes(0) && isUtf8(data) ? 'text' : 'binary';
  return { path: name, kind, bytes: data.length, sha256: sha(data) };
}

function view(files, name, offset = 0) {
  const data = files.get(name);
  if (!data) throw Error('技能包中没有这个文件');
  const result = fileInfo(name, data);
  if (result.kind === 'text') {
    const text = new TextDecoder().decode(data);
    // Offsets count Unicode characters, so a page boundary never splits an emoji.
    const from = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
    let total = 0, start = 0, end = 0;
    for (const ch of text) {
      if (total < from) start += ch.length;
      if (total < from + 65536) end += ch.length;
      total++;
    }
    Object.assign(result, { text: text.slice(start, end), offset: Math.min(from, total),
      totalCharacters: total, nextOffset: total > from + 65536 ? from + 65536 : null });
  } else if (result.kind === 'image') {
    result.mediaType = imageTypes.get(path.extname(name).toLowerCase());
    result.base64 = data.toString('base64');
  } else result.message = '此文件不支持文本预览，可下载原文件查看。';
  return result;
}

function describe(files) {
  if (!files.has('SKILL.md')) throw Error('技能包缺少 SKILL.md');
  const listing = [...files.keys()].sort().map(name => fileInfo(name, files.get(name)));
  const checksum = candidate.checksumOf(new Map(listing.map(item => [item.path, item.sha256])));
  listing.sort((a, b) => Number(b.path === 'SKILL.md') - Number(a.path === 'SKILL.md'));
  return { listing, checksum };
}

function parse(bytes, app) {
  const parsed = candidate.read(bytes, app, { includeEntries: true });
  portablePath(parsed.name);
  const files = new Map(), prefixes = new Map();
  let unpackedBytes = 0;
  parsed.members.forEach((name, index) => {
    const parts = portablePath(name).split('/');
    if (parts.length > maxDepth || parts.some(part => Buffer.byteLength(part) > 255) ||
        name.toLowerCase() === '.ready') throw Error('技能包包含不安全的路径');
    // Reject file/directory aliases even on hosts that permit mixed-case siblings.
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? prefix + '/' + part : part;
      const key = prefix.normalize('NFC').toLowerCase();
      const existing = prefixes.get(key);
      if (existing && (existing !== prefix || prefix === name || files.has(prefix)))
        throw Error('技能包文件或目录重名');
      prefixes.set(key, prefix);
    }
    const data = parsed.entries[index].body;
    files.set(name, data);
    unpackedBytes += data.length;
  });
  const { listing, checksum } = describe(files);
  const resourceKinds = ['scripts', 'references', 'assets', 'agents'].filter(kind =>
    listing.some(item => item.path.startsWith(kind + '/')));
  const hasScripts = resourceKinds.includes('scripts') ||
    listing.some(item => /\.(?:[cm]?js|[jt]sx?|py|sh|bash|zsh|ps1|bat|cmd|exe|com|dll|so|dylib|rb|pl)$/i.test(item.path)) ||
    parsed.entries.some(item => (item.mode & 0o111) !== 0 || item.body.subarray(0, 2).toString() === '#!');
  const skill = { name: parsed.name, description: parsed.description, compatibility: parsed.compatibility || '',
    fileCount: files.size, unpackedBytes, hasScripts, resourceKinds, checksum };
  return { skill, files, listing };
}

// Reviewing another file from the same archive should not inflate the ZIP again.
// Keep at most one bounded package, never a renderer-owned mutable buffer.
let lastPackage, clearPackage;
function inspect(bytes, app, owner) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > candidate.MAX_BYTES)
    throw Error('技能包为空或超过 10MB');
  const key = owner + sha(bytes);
  if (lastPackage?.key === key && lastPackage.expires > Date.now()) return lastPackage.result;
  const result = parse(Buffer.from(bytes), app);
  lastPackage = { key, result, expires: Date.now() + 60000 };
  clearTimeout(clearPackage);
  clearPackage = setTimeout(() => { lastPackage = undefined; }, 60000);
  clearPackage.unref();
  return result;
}

// A catalog refresh can visit every installed package. Only cache a digest
// computed after the file's timestamp tick has passed. Linux can report the
// same ctime for consecutive writes even with nanosecond stats. Allow two
// seconds for coarse clocks, and keep rereading Windows files unconditionally.
const catalogDigests = new Map();
const digestQuietMs = 2000;
function runtimeDigest(root, file, remaining, cached) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > remaining) throw Error('技能包文件无效');
  if (process.platform === 'win32' || !stat.ino || Date.now() - Number(stat.ctimeMs) <= digestQuietMs) {
    catalogDigests.delete(file);
    return snapshot.digest(root, file, remaining);
  }
  const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  const old = catalogDigests.get(file);
  if (cached && old?.key === key) return old;
  const { revision, byteLength } = snapshot.digest(root, file, remaining);
  const value = { key, revision, byteLength };
  catalogDigests.set(file, value);
  if (catalogDigests.size > 2048) catalogDigests.delete(catalogDigests.keys().next().value);
  return value;
}

function record(item) {
  const { name, description, compatibility, fileCount, unpackedBytes, hasScripts, resourceKinds, checksum, enabled } = item;
  return { key: 'skill:' + name, kind: 'skill', name, description, compatibility,
    fileCount, unpackedBytes, hasScripts, resourceKinds: [...resourceKinds], checksum, enabled,
    version: checksum.slice(0, 12), source: '本机个人技能', sourceKey: 'device-personal',
    trust: 'personal', scope: 'personal', deviceOnly: true, builtIn: false, canShare: false, canDelete: true,
    available: true, installed: true, status: enabled ? 'enabled' : 'available', runtimeAvailable: true,
    downloadable: false, portable: false, permissions: ['按 SKILL.md 中声明的方法工作'] };
}

function create({ app, identity, reservedNames = [] }) {
  const uid = accountId(identity);
  if (!uid || typeof identity?.hub !== 'string' || !identity.hub.trim() ||
      typeof identity.clientId !== 'string' || !identity.clientId.trim()) throw Error('请先登录本机 SoduWork');
  const lifetime = grantLifetime(identity);
  const owner = sha(JSON.stringify([identity.hub.replace(/\/+$/, ''), identity.clientId, uid]));
  const profile = path.resolve(app.getPath('userData'));
  const root = path.join(profile, 'personal-skills', owner);
  const index = path.join(root, 'index.json');
  const reserved = new Set(reservedNames);
  const blocked = name => isBuiltIn(name) || reserved.has(name);
  const directory = item => path.join(root, item.checksum, item.name);
  function current() {
    lifetime?.throwIfAborted();
    if (path.resolve(app.getPath('userData')) !== profile) throw Error('本机账号已变化，请重新检查');
  }
  function indexSnapshot() {
    current();
    try {
      const result = snapshot.read(profile, index, { maxBytes: maxIndex });
      if (result.stat.nlink !== 1n) throw Error('技能目录不能是链接');
      return result;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }
  function items() {
    const source = indexSnapshot();
    if (!source) return [];
    const data = JSON.parse(source.bytes);
    const rows = data?.items;
    if (data?.schemaVersion !== 1 || !Array.isArray(rows) || rows.length > maxSkills ||
        rows.some(row => !validName(row?.name) || !validChecksum(row.checksum) ||
          typeof row.enabled !== 'boolean' || !Array.isArray(row.resourceKinds)) ||
        new Set(rows.map(row => row.name)).size !== rows.length) throw Error('本机技能目录已损坏');
    return rows;
  }
  function save(rows) {
    current();
    const data = JSON.stringify({ schemaVersion: 1, items: rows });
    if (rows.length > maxSkills || Buffer.byteLength(data) > maxIndex) throw Error('本机技能数量已达上限');
    assertNoLinks(profile, index);
    const tmp = index + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(tmp, data, writeOptions);
      replaceFileSync(tmp, index);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  function list(verifyName) {
    const skills = items().filter(row => !blocked(row.name)).map(record);
    // A matching index entry alone cannot prove the reviewed files still exist.
    const match = verifyName && skills.find(row => row.name === verifyName);
    if (match) {
      try { readTree(match, { verifyOnly: true }); }
      catch { match.installed = match.runtimeAvailable = false; }
    }
    return { skills, enabled: skills.filter(row => row.enabled).map(row => row.name) };
  }
  function find(name, checksum) {
    const row = items().find(item => item.name === name);
    if (!row || blocked(name) || row.checksum !== checksum) throw Error('本机技能已发生变化，请刷新后重试');
    return row;
  }

  function scanTree(row, { verifyOnly = false, cached = false } = {}) {
    const dir = directory(row);
    assertNoLinks(profile, dir);
    const files = new Map(), hashes = new Map();
    let total = 0, entries = 0;
    function walk(parent, prefix, depth) {
      if (depth > maxDepth) throw Error('技能包目录过深');
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (++entries > maxFiles * maxDepth) throw Error('技能包目录过大');
        const file = path.join(parent, entry.name);
        const name = portablePath(prefix + entry.name);
        if (entry.isDirectory()) {
          assertNoLinks(dir, file);
          walk(file, name + '/', depth + 1);
        } else {
          if (!entry.isFile() || hashes.size >= maxFiles) throw Error('技能包文件无效');
          const data = verifyOnly ? runtimeDigest(dir, file, maxUnpacked - total, cached)
            : snapshot.read(dir, file, { maxBytes: maxUnpacked - total });
          if (data.stat && data.stat.nlink !== 1n) throw Error('技能包不能包含链接');
          if (!verifyOnly) files.set(name, data.bytes);
          hashes.set(name, data.revision);
          total += data.byteLength;
        }
      }
    }
    walk(dir, '', 1);
    return { files, checksum: candidate.checksumOf(hashes) };
  }

  function readTree(row, options) {
    const { files, checksum } = scanTree(row, options);
    if (checksum !== row.checksum) throw Error('本机技能内容已改变，请重新安装');
    return files;
  }

  function runtime(names = null, { cached = names == null } = {}) {
    const selected = names == null ? null : new Set(names);
    return list().skills.filter(row => !selected || selected.has(row.name)).map(row => {
      try {
        readTree(row, { verifyOnly: true, cached });
        return { ...row, path: directory(row) };
      } catch {
        // Preserve the name to prevent an implicit fallback to a different package.
        return { ...row, path: '', installed: false, runtimeAvailable: false };
      }
    });
  }

  function discard(row) {
    try {
      readTree(row, { verifyOnly: true });
      fs.rmSync(directory(row), { recursive: true });
      fs.rmdirSync(path.dirname(directory(row)));
    } catch { /* A modified or busy directory is no longer indexed. Preserve it. */ }
  }

  function install(bytes, expectedChecksum, previousChecksum = '') {
    current();
    const { files, skill } = inspect(bytes, app, owner);
    if (skill.checksum !== expectedChecksum) throw Error('技能包已变化，请重新检查');
    if (blocked(skill.name)) throw Error('不能覆盖内置或受保护的技能');
    const rows = items();
    const old = rows.find(row => row.name === skill.name);
    if ((old?.checksum || '') !== previousChecksum) throw Error('同名技能已变化，请重新检查安装状态');
    const next = { ...skill, enabled: true };
    const target = directory(next);
    assertNoLinks(profile, target);
    fs.mkdirSync(root, directoryOptions);
    assertNoLinks(profile, root);
    let published = false, backup;
    const tmp = fs.mkdtempSync(path.join(root, '.install-'));
    const staged = path.join(tmp, skill.name);
    try {
      for (const [name, data] of files) {
        const file = path.join(staged, name);
        fs.mkdirSync(path.dirname(file), directoryOptions);
        assertNoLinks(tmp, file);
        fs.writeFileSync(file, data, writeOptions);
      }
      // Removal leaves edited packages in place. Preserve each in a fresh
      // owner-only directory, but never move a linked or unreadable tree.
      assertNoLinks(profile, target);
      const exists = fs.existsSync(target);
      if (exists && scanTree(next, { verifyOnly: true }).checksum !== next.checksum) {
        const folder = fs.mkdtempSync(path.join(root, '.backup-'));
        const copy = path.join(folder, skill.name);
        try {
          assertNoLinks(profile, target);
          assertNoLinks(profile, copy);
          fs.renameSync(target, copy);
          backup = copy;
        } catch (error) { fs.rmdirSync(folder); throw error; }
      }
      if (!exists || backup) {
        assertNoLinks(profile, target);
        const version = path.dirname(target);
        if (fs.existsSync(version)) fs.renameSync(staged, target);
        else fs.renameSync(tmp, version);
        published = true;
      }
      // Publish the complete immutable tree first. Only the atomic index update
      // below makes this version available to discovery or future conversations.
      readTree(next, { verifyOnly: true });
      save([...rows.filter(row => row !== old), next]);
    } catch (error) {
      if (published) discard(next);
      if (backup) {
        assertNoLinks(profile, backup);
        assertNoLinks(profile, target);
        if (!fs.existsSync(target)) {
          fs.mkdirSync(path.dirname(target), directoryOptions);
          fs.renameSync(backup, target);
          fs.rmdirSync(path.dirname(backup));
        }
      }
      throw error;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    if (old && old.checksum !== next.checksum) discard(old);
    return { ok: true, skill: record(next), enabled: true };
  }

  function createSkill({ name, description, instructions }) {
    if (![name, description, instructions].every(value => typeof value === 'string' && value.trim()) ||
        !validName(name.trim().toLowerCase()) || description.length > 1024 || instructions.length > 100000)
      throw Error('请检查技能名称、说明和工作方法');
    const header = ['---', 'name: ' + JSON.stringify(name.trim().toLowerCase()),
      'description: ' + JSON.stringify(description.trim()), '---', '', instructions.trim(), ''].join('\n');
    const bytes = createEntriesSync([{ name: 'SKILL.md', bytes: Buffer.from(header) }]);
    return install(bytes, inspect(bytes, app, owner).skill.checksum);
  }

  return {
    list, runtime, install, createSkill,
    revision() { return indexSnapshot()?.revision || ''; },
    preflight(bytes, filename) {
      current();
      const { skill, listing } = inspect(bytes, app, owner);
      // An existing built-in can still be reviewed. The write path enforces
      // the same restriction independently of the renderer's disabled button.
      return { ok: true, skill: { ...skill, resourceKinds: [...skill.resourceKinds],
        ...(blocked(skill.name) ? { builtIn: true } : {}),
        filename: typeof filename === 'string' ? filename.slice(0, 180) : skill.name + '.skill' },
        files: listing.map(item => ({ ...item })), checks: [
          { key: 'archive', ok: true, label: '压缩包结构安全' },
          { key: 'standard', ok: true, label: 'Agent Skill 清单有效' },
          { key: 'scripts', ok: !skill.hasScripts, label: skill.hasScripts ?
            '包含脚本；运行时仍受本次任务权限约束' : '不含可执行脚本' },
        ] };
    },
    preview(bytes, name, offset) {
      current();
      return view(inspect(bytes, app, owner).files, name, offset);
    },
    details(name) {
      const row = items().find(item => item.name === name);
      if (!row || blocked(name)) throw Error('本机未安装此技能');
      return { ...record(row), files: describe(readTree(row)).listing };
    },
    content(name, checksum, member, offset) {
      return view(readTree(find(name, checksum)), member, offset);
    },
    download(name, checksum, member = '') {
      const files = readTree(find(name, checksum));
      if (!member) return createEntriesSync([...files].map(([name, bytes]) => ({ name, bytes })));
      if (!files.has(member)) throw Error('技能包中没有这个文件');
      return files.get(member);
    },
    setEnabled(names, visibleNames) {
      const valid = values => Array.isArray(values) && values.every(validName);
      if (!valid(names) || (visibleNames !== undefined && !valid(visibleNames))) throw Error('本机技能选择无效');
      const rows = items(), enabled = new Set(names);
      // A concurrent install or a same-name managed skill can leave a package
      // outside the edited view. The view does not own those preferences.
      const visible = visibleNames === undefined ? null : new Set(visibleNames);
      const changed = row => (!visible || visible.has(row.name)) && row.enabled !== enabled.has(row.name);
      if (rows.some(changed)) save(rows.map(row => changed(row) ? { ...row, enabled: enabled.has(row.name) } : row));
      return list();
    },
    remove(name, checksum) {
      const row = find(name, checksum);
      save(items().filter(item => item.name !== name));
      discard(row);
      return { ok: true };
    },
  };
}

module.exports = { create, isBuiltIn };
