'use strict';

// Export verified deliverables, not a directory snapshot. Relative dependencies
// are followed so a website/report remains usable after leaving this computer.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const runtime = require('./artifact-runtime');
const contract = require('./delivery-contract');
const zip = require('./zip-archive');
const MAX_BYTES = 64 * 1024 * 1024, MAX_FILES = 500;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const MIME = { '.md': 'text/markdown', '.markdown': 'text/markdown', '.html': 'text/html', '.htm': 'text/html',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.txt': 'text/plain',
  '.csv': 'text/csv', '.zip': 'application/zip', '.mp4': 'video/mp4',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
const BLOCKED = /(?:^|\/)(?:\.git|\.soduwork|\.soduwork-inputs|node_modules|\.venv|__pycache__|\.env(?:\.[^/]*)?|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|key|p12|pfx)$/i;
function safeRelative(value) {
  const raw = String(value || '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || raw.split('/').some(p => !p || p === '.' || p === '..' || p.endsWith('.') || p.endsWith(' ') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || /[\x00-\x1f\x7f:*?"<>|]/.test(raw) || BLOCKED.test(raw)) {
    throw Error('成果包含不适合交付的路径，请将最终文件整理到单独目录');
  }
  // Preserve filesystem spelling and embedded relative references. Unicode
  // normalization is only a collision key, never a path to read or export.
  return raw;
}
/*
 * Choose delivery titles from requirement, conversation, then entry name. Remote
 * deduplication excludes title so renaming does not duplicate content.
 */
function deliveryTitle(session, entryPath) {
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const label = clean(session?.taskTitle) || clean(session?.sessionTitle)
    || clean(path.basename(entryPath, path.extname(entryPath)));
  return label ? label + ' · 会话成果' : '会话成果';
}
/* Mirrors the hub-side bundle filename derivation so a local save and the
   library row keep the same name. */
function zipName(value) {
  return (String(value).replace(/[\\/:*?"<>|]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || '成果') + '.zip';
}
function dependencyText(bytes, name) {
  const marker = bytes.subarray(0, 2).toString('hex');
  if (marker === 'fffe' || marker === 'feff') {
    try { return new TextDecoder(marker === 'fffe' ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(bytes); }
    catch (_) { throw Error('成果文本编码无法解析：' + name); }
  }
  return bytes.toString('utf8');
}
// Keep the original file for export. Only hide HTML comments from the dependency scanners.
function htmlDependencyText(text) {
  if (!text.includes('<!--')) return text;
  const markup = /<!--|<([a-z][\w:.-]*)(?=[\s/>])/gi;
  const tagEnd = /"[^"]*"|'[^']*'|>/g;
  const commentEnd = /--!?>/g;
  const parts = [];
  let start = 0, match;
  while ((match = markup.exec(text))) {
    if (!match[1]) {
      commentEnd.lastIndex = markup.lastIndex;
      const empty = /^-?>/.exec(text.slice(markup.lastIndex, markup.lastIndex + 2));
      let end = text.length;
      if (empty) end = markup.lastIndex + empty[0].length;
      else if (commentEnd.test(text)) end = commentEnd.lastIndex;
      parts.push(text.slice(start, match.index), ' ');
      start = markup.lastIndex = end;
      continue;
    }
    // A comment opener inside an attribute or raw-text element is literal.
    tagEnd.lastIndex = markup.lastIndex;
    let token;
    do { token = tagEnd.exec(text); } while (token && token[0] !== '>');
    if (!token) break;
    markup.lastIndex = tagEnd.lastIndex;
    const tag = match[1].toLowerCase();
    if (/^(?:script|style|textarea|title|xmp|iframe|noembed|noframes)$/.test(tag)) {
      const close = new RegExp('</' + tag + '(?=[\\s/>])[^>]*>', 'ig');
      close.lastIndex = markup.lastIndex;
      if (!close.test(text)) break;
      markup.lastIndex = close.lastIndex;
    }
  }
  return parts.length ? parts.join('') + text.slice(start) : text;
}
function references(text, extension, includeExternal = false, withBases = false) {
  if (/^\.html?$/.test(extension)) text = htmlDependencyText(text);
  const result = [], documentUrls = new Set(), workers = new Set();
  const collect = pattern => { for (const m of text.matchAll(pattern)) result.push(m[1]); };
  if (/^\.(?:html?|svg)$/.test(extension)) {
    // A video can need both src and poster. Consume complete attribute values
    // so data-src and examples inside a title cannot become dependencies.
    const tags = /<(script|link|img|source|video|audio|iframe|image|use)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>/gi;
    for (const tag of text.matchAll(tags)) {
      const urls = new Map();
      const inlineSvg = extension !== '.svg' && /^(?:image|use)$/i.test(tag[1]);
      const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      for (const attribute of tag[2].matchAll(attributes)) {
        const name = attribute[1].toLowerCase();
        if (urls.has(name) || !/^(?:src|href|poster|xlink:href)$/.test(name)) continue;
        urls.set(name, attribute[2] ?? attribute[3] ?? (inlineSvg ? attribute[4] : ''));
      }
      // SVG uses xlink:href only when href is absent, even if href is empty.
      if (urls.has('href')) urls.delete('xlink:href');
      result.push(...urls.values());
    }
    collect(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+\.(?:html?|pdf|md|markdown)(?:[?#][^"']*)?)["']/gi);
    for (const m of text.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi)) {
      if (!m[1].trim().startsWith('data:')) for (const part of m[1].split(',')) result.push(part.trim().split(/\s+/)[0]);
    }
  }
  if (/^\.(?:html?|css|svg)$/.test(extension)) {
    // Tokenize strings/comments before URL functions. A quoted data URI can
    // contain SVG url(#filter), which is not another stylesheet dependency.
    const css = extension === '.css' ? [text] : [
      ...Array.from(text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi), m => m[1]),
      ...Array.from(text.matchAll(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi), m => m[2]),
    ];
    for (const value of css) result.push(...require('./stylesheet-references').references(value));
  }
  if (/^\.(?:html?|m?js)$/.test(extension)) {
    const modules = /\b(?:(?:import|export)\s+(?:[^;\n]*?\s+from\s*)?|import\s*\(\s*)["']([^"']+)["']/g;
    for (const [, url] of text.matchAll(modules)) {
      // Bare module specifiers are resolved by the import map or bundler.
      if (/^(?:\.\.?\/|\/|[a-z][\w+.-]*:)/i.test(url)) result.push(url);
    }
    for (const [, api, url] of text.matchAll(/\b(fetch|Worker)\s*\(\s*["']([^"']+)["']\s*(?=[,)])/g)) {
      if (withBases && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(url)) {
        (api === 'Worker' ? workers : documentUrls).add(url);
      } else result.push(url);
    }
  }
  if (/^\.(?:md|markdown)$/.test(extension)) {
    const markdown = require('../../core/markdown');
    markdown.walkTokens(markdown.lexer(text), token => {
      if (token.type === 'link' || token.type === 'image') result.push(token.href);
    });
  }
  return [...new Set(result)].filter(v => v && (includeExternal || !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(v)))
    .concat([...documentUrls].map(url => ({ url })), [...workers].map(url => ({ url, worker: true })));
}
// A fetch uses the active document (or worker) URL, even inside an imported script.
// Strings in older archive receipts are paths relative to the referring file.
function dependencyTarget(webRoot, requested, reference, documentDir) {
  const url = typeof reference === 'string' ? reference : reference.url;
  if (url.startsWith('/')) return path.posix.join(webRoot, url.slice(1));
  return path.posix.join(typeof reference === 'string' ? path.posix.dirname(requested) : documentDir, url);
}
async function prepare(session, ids, options = {}) {
  if (!session?.cwd || !session.sessionId) throw Error('请重新打开会话后下载成果');
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_FILES || new Set(ids).size !== ids.length) throw Error('请选择有效的交付文件');
  const state = session.snapshot?.();
  if (!options.frozen && !options.completedTurn && (session.inFlight?.() || ['running', 'streaming', 'queued'].includes(state?.status))) throw Error('文件仍在生成，请等本轮完成后下载');
  const root = await fs.realpath(require('./delivery-workspace.cjs').root(session.cwd, session.deliveryWorkspace)), entries = new Map(), caseNames = new Set();
  const manifestPath = path.join(root, '.soduwork/delivery.json');
  const frozenFiles = options.frozen && require('./frozen-file-index.cjs').index(options.frozen.files);
  // Evidence images have a reserved storage directory. Only the individually
  // selected, receipt-backed image may be exported under a public filename.
  const frozenItems = options.frozen?.items;
  const frozenName = frozenItems?.length === 1 ? frozenItems[0].relative : undefined;
  const evidenceImage = /^\.soduwork\/evidence\/([^/.][^/]*\.(?:png|jpe?g|gif|webp))$/i.exec(frozenName || '');
  const selectedName = evidenceImage ? evidenceImage[1] : frozenName;
  const statManifest = () => frozenFiles ? null : fs.stat(manifestPath).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  const manifestBefore = await statManifest();
  const indexed = frozenFiles ? null : options.snapshot || runtime.snapshot(session);
  const manifestRevision = indexed?.got?.verifiedManifestRevision;
  const verifiedFiles = new Set(indexed?.got?.verifiedManifestFiles || []);
  const turnManifest = () => contract.readTurnManifest(root, indexed.got.turnSince, indexed.got.fileChanges);
  if (options.expectedRevision !== undefined && !/^[a-f0-9]{64}$/.test(options.expectedRevision))
    throw Error('成果已更新，请重新打开发送卡');
  // Preflight establishes a content revision; sending revalidates that revision.
  // Filesystem timestamps and the renderer clock need not agree on Windows.
  const checkListedAt = options.listedAt !== undefined && options.metadataOnly !== true && !options.expectedRevision;
  if (checkListedAt && manifestBefore && Math.floor(manifestBefore.ctimeMs) > options.listedAt)
    throw Error('成果清单已更新，请重新打开发送卡');
  const verified = manifestRevision ? turnManifest() : null;
  if (manifestRevision && verified?.revision !== manifestRevision) throw Error('本轮交付清单已经变化，请刷新后重新交付');
  const declared = verified?.manifest || (frozenFiles ? null : contract.readManifest(root));
  if (declared?.invalid) throw Error(declared.reason);
  if (!frozenFiles && options.listedManifestRevision !== undefined &&
      options.listedManifestRevision !== contract.handoffManifestRevision(declared))
    throw Error('成果清单已更新，请重新打开发送卡');
  // Evidence can live in a reserved directory. Index its identity without
  // applying the stricter export-path policy to files that will not be exported.
  const evidencePath = value => String(value || '').replace(/\\/g, '/').normalize('NFC');
  const evidence = new Set((indexed?.items || []).filter(item => item.evidenceSource ||
    require('./delivery-selection').processRoles.has(item.role)).map(item => evidencePath(item.relative || path.relative(root, item.path))));
  for (const name of Array.isArray(declared?.processFiles) ? declared.processFiles : []) evidence.add(evidencePath(name));
  const external = declared?.runtime?.networkPolicy === 'online' ? declared.runtime.externalDependencies || [] : [];
  if (!Array.isArray(external) || external.length > 50 || external.some(v => typeof v !== 'string' || !v.trim() || v.length > 500)) throw Error('在线依赖清单格式不正确');
  const dependencies = new Set(external);
  let total = 0;
  const traversed = new Set();
  async function add(raw, role, webRoot = '.', documentDir = webRoot) {
    const name = safeRelative(raw), lower = name.normalize('NFC').toLowerCase();
    if (evidence.has(evidencePath(name))) throw Error('交付物引用了过程或验证文件：' + name + '，请将实际资源与验证材料分开');
    if (entries.has(name)) {
      if (role === 'primary') entries.get(name).role = role;
      return follow(name, entries.get(name).bytes, webRoot, documentDir);
    }
    if (caseNames.has(lower)) throw Error('成果中有大小写或 Unicode 冲突的文件名，请先重命名');
    if (entries.size >= MAX_FILES) throw Error('一份交付最多包含 500 个文件，请精简交付目录');
    const selectedEvidence = evidenceImage && name === selectedName;
    const receipt = frozenFiles?.get(selectedEvidence ? frozenName : name);
    if (receipt && !selectedEvidence) safeRelative(receipt.relative);
    if (frozenFiles && !receipt) throw Error('该轮成果缺少已保存的依赖：' + name);
    const fileRoot = receipt?.root || root;
    const filename = path.resolve(fileRoot, receipt?.relative || name), real = await fs.realpath(filename).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw Error('成果依赖缺失：' + name);
      throw Error('无法读取成果文件：' + name + '，请检查文件访问权限', { cause: error });
    });
    let equivalentSpelling = real.normalize('NFC') === filename.normalize('NFC');
    if (real !== filename && equivalentSpelling) {
      // APFS/HFS may return another Unicode spelling for the same name. Do
      // not mistake that for a link, but never authorize a real symlink by
      // normalizing its target (also check every containing directory).
      let current = fileRoot;
      for (const part of (receipt?.relative || name).split('/')) {
        current = path.join(current, part);
        if ((await fs.lstat(current)).isSymbolicLink()) { equivalentSpelling = false; break; }
      }
    }
    if (real !== filename && !equivalentSpelling || !(path.relative(fileRoot, real)) || path.relative(fileRoot, real).startsWith('..') || path.isAbsolute(path.relative(fileRoot, real))) throw Error('成果不支持链接到其他位置：' + name);
    let bytes, before, digest;
    if (options.listedAt !== undefined) {
      const file = await require('./metadata-snapshot.cjs').readAsync(fileRoot, real, { maxBytes: MAX_BYTES - total, singleLink: true });
      if (receipt) {
        const { same, stamp } = require('./runtime-artifacts.cjs');
        const matches = receipt.recordedStamp ? same(receipt.stamp, stamp(file.stat)) &&
          (!receipt.sha256 || file.revision === receipt.sha256) : file.revision === receipt.sha256;
        if (!matches) throw Error('该轮成果原件已变化：' + name);
      }
      if (checkListedAt && !receipt && Number(file.stat.ctimeNs / 1000000n) > options.listedAt) throw Error('成果已更新，请重新打开发送卡：' + name);
      before = { ino: Number(file.stat.ino), size: file.byteLength, mtimeMs: require('../file-stat-time.cjs').mtimeMs(file.stat) };
      bytes = file.bytes; digest = file.revision;
    } else {
      const handle = await fs.open(real, 'r');
      let after;
      try {
        before = await handle.stat();
        if (!before.isFile() || before.size + total > MAX_BYTES) throw Error('交付内容超过 64 MB 或不是普通文件');
        bytes = await handle.readFile(); after = await handle.stat();
      } finally { await handle.close(); }
      if (before.mtimeMs !== after.mtimeMs || before.size !== bytes.length || after.size !== bytes.length) throw Error('成果正在更新，请稍后重试');
      digest = hash(bytes);
      if (receipt && (digest !== receipt.sha256 || before.nlink !== 1 || after.nlink !== 1))
        throw Error('该轮成果原件已变化');
    }
    const sourcePath = path.relative(fileRoot, real).split(path.sep).join('/');
    const change = indexed?.got?.fileChanges?.files?.find(row => row.path === sourcePath &&
      ['created', 'modified', 'renamed'].includes(row.action) && row.after?.exists);
    const expected = change?.after?.hash;
    if ((verifiedFiles.has(sourcePath) || options.completedTurn && /^[a-f0-9]{64}$/.test(expected || '')) && expected !== digest)
      throw Error('本轮成果内容已经变化，请刷新后重新交付：' + name);
    total += bytes.length; if (total > MAX_BYTES) throw Error('交付内容超过 64 MB');
    const ext = path.extname(name).toLowerCase();
    entries.set(name, { name, sourcePath, bytes, role, st: before, filename: real, sha256: digest, contentType: MIME[ext] || 'application/octet-stream' }); caseNames.add(lower);
    await follow(name, bytes, webRoot, documentDir);
  }
  async function follow(name, bytes, webRoot, documentDir) {
    const ext = path.posix.extname(name).toLowerCase();
    if (/^\.html?$/.test(ext)) documentDir = path.posix.dirname(name);
    const context = JSON.stringify([name, webRoot, documentDir]);
    if (traversed.has(context)) return;
    traversed.add(context);
    if (/^\.(?:html?|css|m?js|svg|md|markdown)$/.test(ext) && bytes.length <= 4 * 1024 * 1024) {
      const text = dependencyText(bytes, name);
      if (!/^\.(?:md|markdown)$/.test(ext)) for (const ref of references(text, ext, true)) {
        if (/^(?:https?:)?\/\//i.test(ref) && dependencies.size < 50) dependencies.add(ref.slice(0, 500));
      }
      for (const ref of references(text, ext, false, true)) {
        const url = typeof ref === 'string' ? ref : ref.url;
        let token; try { token = decodeURIComponent(url.split(/[?#]/)[0]); } catch (_) { throw Error('成果依赖路径无法识别：' + name); }
        if (!token) continue;
        if (external.some(route => typeof route === 'string' && route.startsWith('/') && !route.startsWith('//') && (token === route || token.startsWith(route.replace(/\/$/, '') + '/')))) continue;
        const relative = dependencyTarget(webRoot, name, typeof ref === 'string' ? token : { url: token }, documentDir);
        await add(relative, 'supporting', webRoot, ref.worker ? path.posix.dirname(relative) : documentDir);
      }
    }
  }
  const selected = frozenFiles
    ? frozenItems.map(item => ({ item, path: path.join(root, safeRelative(selectedName || item.relative)) }))
    : ids.map(id => {
      const found = runtime.resolveSnapshot(session, id, indexed);
      if (!found.ok) throw Error(found.reason);
      return found;
    });
  for (const found of selected) {
    const relative = path.relative(root, found.path).split(path.sep).join('/');
    await add(relative, 'primary', path.posix.dirname(relative));
  }
  const members = frozenItems?.map(item => ({ path: item.relative, files: item.handoffFiles })) || declared?.deliverables || [];
  for (const spec of members) {
    if (!entries.has(spec.path || spec.entry)) continue;
    if (spec.files != null && !Array.isArray(spec.files)) throw Error('交付文件清单必须是文件路径列表');
    for (const rel of spec.files || []) {
      if (evidence.has(evidencePath(rel)) || require('./screenshot-evidence').isReserved(rel)) continue;
      const name = safeRelative(rel);
      // Explicit lists often contain globbed test output. Required references
      // were already traversed above, so dropping optional evidence is safe.
      if (evidence.has(evidencePath(name)) || contract._isProcess({ relative: name, name: path.posix.basename(name) })) continue;
      if (!entries.has(name)) await add(name, 'supporting', path.posix.dirname(spec.path || spec.entry));
    }
  }
  const rows = [...entries.values()].sort((a, b) => a.name < b.name ? -1 : 1);
  const bundle = rows.length > 1 || options.mateWebsite;
  const zipEntries = bundle && !options.metadataOnly ? zip.captureFileEntries(rows) : null;
  for (const row of rows) {
    const now = await fs.stat(row.filename);
    if (now.mtimeMs !== row.st.mtimeMs || now.size !== row.bytes.length || now.ino !== row.st.ino) throw Error('成果正在更新，请稍后重试');
  }
  const manifestStat = await statManifest();
  if (Boolean(manifestBefore) !== Boolean(manifestStat) || manifestBefore &&
      ['mtimeMs', 'ctimeMs', 'size', 'ino'].some(key => manifestBefore[key] !== manifestStat[key])) throw Error('成果清单正在更新，请稍后重试');
  if (manifestRevision && turnManifest()?.revision !== manifestRevision) throw Error('本轮交付清单已经变化，请刷新后重新交付');
  const files = rows.map(r => ({ path: r.name, size: r.bytes.length, sha256: r.sha256, contentType: r.contentType, role: r.role }));
  const entryPath = path.relative(root, selected[0].path).split(path.sep).join('/');
  const externalDependencies = [...dependencies].sort();
  const revision = hash(JSON.stringify({ entryPath, files, externalDependencies }));
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision)
    throw Error('成果已更新，请重新打开发送卡');
  const title = rows.length === 1 ? selected[0].item.title || path.basename(entryPath)
    : deliveryTitle(session, entryPath);
  const manifest = { schemaVersion: 1, source: 'local', sessionId: session.sessionId, revision, title, entryPath,
    kind: bundle ? 'bundle' : 'file', files, externalDependencies };
  // Provenance is a display label, so renaming the chat must not change the
  // immutable file revision (or create another library entry).
  const conversationTitle = String(session.sessionTitle || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 240);
  if (conversationTitle) manifest.conversationTitle = conversationTitle;
  const changes = options.snapshot?.got?.fileChanges;
  const journal = changes?.truncated ? null : changes;
  const changedInTurn = !options.turnSince || rows.some(row => Math.round(row.st.mtimeMs) >= options.turnSince ||
    journal?.files?.some(change => change.path === row.sourcePath && ['created', 'modified', 'renamed'].includes(change.action) &&
      change.after?.exists && change.after.size === row.bytes.length && Math.round(change.after.mtimeMs) === Math.round(row.st.mtimeMs))) ||
    Boolean(manifestStat && Math.round(manifestStat.mtimeMs) >= options.turnSince);
  if (options.completedTurn && !changedInTurn) return { manifest, changedInTurn: false };
  if (options.metadataOnly) {
    if (options.maxOutputBytes) {
      // The ZIP writer stores incompressible entries verbatim. Only compress during
      // preflight when even the stored form (headers, names, footer) could exceed the cap.
      const upperBound = bundle ? rows.reduce((sum, row) => sum + 76 + 2 * Buffer.byteLength(row.name), total + 22) : total;
      if (upperBound > options.maxOutputBytes && (!bundle || (await zip.createEntries(rows)).length > options.maxOutputBytes))
        throw Error('单份成果不能超过 20 MB');
    }
    return { manifest, changedInTurn };
  }
  const folder = path.posix.dirname(entryPath);
  const bundleTitle = options.mateWebsite && folder !== '.' ? path.posix.basename(folder) : title;
  const filename = bundle ? zipName(bundleTitle) : path.basename(entryPath);
  const contentType = bundle ? 'application/zip' : rows[0].contentType;
  // The immutable bytes are now captured. Background ZIP encoding must not
  // keep the next instruction waiting or run checksums on Electron's loop.
  if (options.onCaptured) {
    const version = (name, st) => st ? { path: name, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino } : { path: name, missing: true };
    options.onCaptured({ manifest, filename, contentType, changedInTurn, byteLength: total,
      fileVersions: [...rows.map(row => version(row.name, row.st)), version('.soduwork/delivery.json', manifestStat)] });
  }
  const bytes = zipEntries ? await zip.createEntries(zipEntries) : rows[0].bytes;
  return { manifest, bytes, changedInTurn, filename, contentType,
    ...(options.includeEntries ? { entries: rows.map(row => ({ name: row.name, bytes: row.bytes, contentType: row.contentType, role: row.role })) } : {}) };
}
module.exports = { prepare, references, dependencyText, dependencyTarget, safeRelative, deliveryTitle, zipName, MAX_BYTES, MAX_FILES };
