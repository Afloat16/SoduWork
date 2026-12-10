'use strict';

// The UI execution contract reserves this exact directory for screenshots.
// Keep discovery separate from delivery and from the general hidden-file scan.
const fs = require('node:fs');
const path = require('node:path');
// The six-shot instruction is per turn. Retain a bounded conversation history
// consistent with the ordinary 60-file index so earlier previews keep working.
const MAX_IMAGES = 60, MAX_ENTRIES = 128, MAX_BYTES = 20 * 1024 * 1024;
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const realpath = fs.realpathSync.native || fs.realpathSync;

function isReserved(relative) {
  if (typeof relative !== 'string') return false;
  const normalized = path.posix.normalize(relative.replace(/\\/g, '/'));
  return /^\.soduwork\/evidence\//i.test(normalized) && EXTENSIONS.has(path.extname(normalized).toLowerCase());
}

function directory(root) {
  let target = root;
  for (const part of ['.soduwork', 'evidence']) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return '';
  }
  return target;
}

function raster(header, extension) {
  if (extension === '.png') return header.length >= 24 &&
    header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    header.toString('ascii', 12, 16) === 'IHDR' &&
    header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0 &&
    header.readUInt32BE(16) * header.readUInt32BE(20) <= 40000000;
  if (extension === '.jpg' || extension === '.jpeg') return header.length >= 4 &&
    header[0] === 255 && header[1] === 216 && header[2] === 255;
  if (extension === '.gif') return header.length >= 10 && /^(GIF87a|GIF89a)$/.test(header.toString('ascii', 0, 6)) &&
    header.readUInt16LE(6) > 0 && header.readUInt16LE(8) > 0;
  return extension === '.webp' && header.length >= 16 && header.toString('ascii', 0, 4) === 'RIFF' &&
    header.toString('ascii', 8, 12) === 'WEBP' && /^(VP8 |VP8L|VP8X)$/.test(header.toString('ascii', 12, 16));
}

function collect(cwd, options = {}) {
  if (!cwd) return [];
  let root, folder, dir;
  try {
    root = realpath(cwd); folder = directory(root);
    if (!folder) return [];
    dir = fs.opendirSync(folder);
  } catch (_) { return []; }
  const since = Math.max(0, Number(options.since) || 0), turnSince = Math.max(0, Number(options.turnSince) || 0);
  const latest = Math.min(Date.now() + 1000, Number(options.until) || Infinity), images = [];
  try {
    for (let visited = 0; visited < MAX_ENTRIES; visited++) {
      const entry = dir.readSync();
      if (!entry) break;
      const extension = path.extname(entry.name).toLowerCase();
      if (!entry.isFile() || entry.isSymbolicLink() || !EXTENSIONS.has(extension) || entry.name.startsWith('.')) continue;
      let fd;
      try {
        // Revalidate the directory and canonical file before reading any bytes.
        if (directory(root) !== folder) continue;
        const candidate = path.join(folder, entry.name), stat = fs.lstatSync(candidate);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0 || stat.size > MAX_BYTES) continue;
        const target = realpath(candidate);
        if (path.relative(folder, target) !== entry.name) continue;
        fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const current = fs.fstatSync(fd), at = Math.round(current.mtimeMs);
        if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev ||
            options.until && (current.ctimeMs < since || current.ctimeMs > latest) ||
            current.size <= 0 || current.size > MAX_BYTES || at < since || at > latest) continue;
        const bytes = Buffer.alloc(32), length = fs.readSync(fd, bytes, 0, bytes.length, 0);
        if (!raster(bytes.subarray(0, length), extension)) continue;
        // Keep the session's path spelling for stable artifact identity (a
        // Windows workspace may use an 8.3 alias); reads revalidate realpath.
        images.push({ path: path.resolve(cwd, '.soduwork', 'evidence', entry.name),
          relative: '.soduwork/evidence/' + entry.name, name: entry.name,
          size: current.size, at, changedInTurn: Boolean(turnSince && at >= turnSince),
          primary: false, processEvidence: true });
      } catch (_) { /* Deleted, unreadable or replaced screenshots stay unavailable. */ }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
  } catch (_) { /* A disappearing directory does not interrupt ordinary outputs. */ }
  finally { try { dir.closeSync(); } catch (_) {} }
  return images.sort((left, right) => right.at - left.at || left.relative.localeCompare(right.relative)).slice(0, MAX_IMAGES);
}

function recordedBrowserShots(tool) {
  if (tool?.state !== 'done' || tool.isError || !/^(shell|bash|command|exec_command)$/i.test(tool.name) ||
      typeof tool.result !== 'string' || !tool.result.includes('已截图')) return [];
  const output = /^Output:[ \t]*([\s\S]*?)^Error:[ \t]*\(none\)\r?$/m.exec(tool.result)?.[1];
  if (!output || !/^Command:[^\n]*\bbrowser\.mjs["']?\s+(?:shot|do)\b/m.test(tool.result) ||
      !/^Exit Code: 0\r?$/m.test(tool.result)) return [];
  return Array.from(output.matchAll(/^已截图[：:][ \t]*([^\r\n]+?\.png)[ \t]*\r?$/gim), match => match[1]);
}

function toolPaths(cwd, tools = [], sources) {
  const paths = new Set();
  let toolId;
  const add = (base, value) => {
    if (typeof value !== 'string' || !/\.(?:png|jpe?g|webp)$/i.test(value)) return;
    const target = path.resolve(base, value), rel = path.relative(path.resolve(cwd), target);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const key = process.platform === 'win32' ? target.toLowerCase() : target;
      paths.add(key);
      if (toolId) sources?.set(key, toolId);
    }
  };
  for (const tool of tools) {
    if (tool?.state !== 'done' || tool.isError) continue;
    toolId = tool.id;
    const args = tool.args || {};
    const workingDir = args.workdir || args.cwd;
    const base = typeof workingDir === 'string' ? path.resolve(cwd, workingDir) : cwd;
    for (const name of recordedBrowserShots(tool)) add(base, name);
    if (/screenshot|screen_capture/i.test(tool.name || ''))
      [args.path, args.filename, args.filePath, args.file_path].forEach(value => add(base, value));
    // Recognize literal browser capture destinations, never arbitrary image mentions.
    const command = String(args.command || args.cmd || args.code || '');
    for (const match of command.matchAll(/\.screenshot\s*\(\s*\{?\s*[\s\S]{0,120}?['"]?\bpath['"]?\s*[:=]\s*(['"])([^'"\r\n]+)\1/g)) add(base, match[2]);
    // CDP returns base64 bytes rather than writing a file itself. Recognize
    // literal writes of that response, not every image mentioned by a script.
    if (/Page\.captureScreenshot/.test(command)) {
      for (const match of command.matchAll(/(?:writeFile(?:Sync)?|write_bytes)\s*\(\s*(['"])([^'"\r\n]+)\1\s*,\s*(?:Buffer\.from\([^\n]{0,160}?\.data|base64\.b64decode\()/g)) add(base, match[2]);
    }
  }
  return paths;
}

function replyPreviewPaths(cwd, answer) {
  const previews = new Set();
  if (!cwd || !answer || answer.length > 256 * 1024) return previews;
  const markdown = require('../../core/markdown');
  markdown.walkTokens(markdown.lexer(answer), token => {
    if (!['image', 'link'].includes(token.type) || !token.href || /^(?:[a-z][a-z0-9+.-]*:|\/{2}|#)/i.test(token.href) ||
        !/截图|screen[ -]?(?:shot|capture)/i.test(token.text || '')) return;
    try {
      const target = path.resolve(cwd, decodeURIComponent(token.href));
      const relative = path.relative(cwd, target);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && /\.(?:png|jpe?g|webp|gif)$/i.test(target))
        previews.add(process.platform === 'win32' ? target.toLowerCase() : target);
    } catch (_) { /* Invalid URL encoding is not a file reference. */ }
  });
  return previews;
}

function capturePaths(cwd, snapshot, previews, sources) {
  // Tool positions are relative to the snapshot's visible messages. A later
  // turn can legitimately replace a browser capture with a requested image.
  const start = (snapshot.messages || []).findLastIndex(message => message?.role === 'user');
  const tools = (snapshot.tools || []).filter(tool => (tool?.after ?? 0) >= start);
  const paths = toolPaths(cwd, tools, sources);
  for (const target of previews) paths.add(process.platform === 'win32' ? target.toLowerCase() : target);
  return paths;
}

module.exports = { collect, toolPaths, replyPreviewPaths, capturePaths, isReserved, raster, recordedBrowserShots };
