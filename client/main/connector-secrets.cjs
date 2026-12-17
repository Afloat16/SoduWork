'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { marker } = require('../core/connector-secret-file');
const { isTrusted } = require('./access-control/preferences');
const { connectionScope } = require('./platform-connections/runtime.cjs');

const INVALID = '凭据文件已失效，或当前账号、窗口已变化，请重新打开。';
const MAX_BYTES = 64 * 1024;
const ttl = 15 * 60 * 1000;
const denied = reason => ({ ok: false, reason });

// Use a local text editor, never a shell command, URL or file association
// provided by an imported template, plugin or renderer.
function openEditor(file) {
  let command, args = [file];
  if (process.platform === 'darwin') {
    command = '/usr/bin/open';
    args = ['-a', '/System/Applications/TextEdit.app', file];
  } else if (process.platform === 'win32') {
    command = path.join(process.env.SystemRoot, 'System32', 'notepad.exe');
  } else {
    command = ['gnome-text-editor', 'gedit', 'mousepad', 'kate', 'xed', 'pluma']
      .map(name => '/usr/bin/' + name).find(name => fs.existsSync(name));
    if (!command) throw Error();
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', shell: false });
    child.once('error', reject);
    if (process.platform === 'darwin') child.once('exit', code => code === 0 ? resolve() : reject(Error()));
    else child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function directory(root) {
  let created = false;
  try { fs.mkdirSync(root, { mode: 0o700 }); created = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(root) !== root) throw Error();
  if (process.platform === 'win32') {
    if (created) {
      const tools = path.join(process.env.SystemRoot, 'System32');
      const info = execFileSync(path.join(tools, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
      const sid = info.toString().match(/S-1-\d+(?:-\d+)+/i)?.[0];
      if (!sid) throw Error();
      execFileSync(path.join(tools, 'icacls.exe'), [root, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
        { windowsHide: true, stdio: 'ignore' });
    }
  } else if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error();
  return stat;
}

function fieldsOf(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 64) throw Error();
  const seen = new Set();
  return raw.map(field => {
    const key = field?.key;
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(key) ||
        Object.hasOwn(Object.prototype, key) || key === 'prototype' || seen.has(key)) throw Error();
    seen.add(key);
    const label = String(field.label || key).replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').slice(0, 100);
    return { key, label, required: field.required !== false };
  });
}

function template(row, locale) {
  const packs = require('../core/locales/builtin-ui');
  const t = text => Object.hasOwn(packs, locale) && packs[locale][text] || text;
  return [row.header, t('# 仅在每个等号右边填写一行内容。保存并关闭文件，再回到 SoduWork 继续。'),
    t('# 不要另存、上传、分享或粘贴到对话。读取成功、取消或 15 分钟后将删除此临时文件。'), '',
    ...row.fields.flatMap(field => ['# ' + field.label + (field.required ? '' : t('（可选）')), field.key + '=', '']),
  ].join(os.EOL);
}

function verifyDirectory(row) {
  const stat = fs.lstatSync(row.dir);
  if (stat.dev !== row.dev || stat.ino !== row.ino || !stat.isDirectory() || stat.isSymbolicLink() ||
      fs.realpathSync(row.dir) !== row.dir ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))) throw Error();
}

// Text editors may replace the file on save. Bind the directory and the
// random header, verify the open descriptor, and reject links and stale reads.
function linesOf(row) {
  verifyDirectory(row);
  const stat = fs.lstatSync(row.file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_BYTES ||
      (process.platform !== 'win32' && stat.uid !== process.getuid())) throw Error();
  const fd = fs.openSync(row.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const bytes = Buffer.alloc(stat.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const latest = fs.fstatSync(fd);
    if (latest.dev !== stat.dev || latest.ino !== stat.ino || latest.nlink !== 1 ||
        latest.mtimeMs !== stat.mtimeMs || latest.size !== stat.size || count !== stat.size) throw Error();
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)).split(/\r?\n/);
    if (lines.shift() !== row.header) throw Error();
    return lines;
  } finally { fs.closeSync(fd); }
}

function parse(row, lines) {
  const fields = new Map(row.fields.map(field => [field.key, field]));
  const values = {};
  for (const line of lines) {
    if (!line.trim() || line.startsWith('#')) continue;
    const at = line.indexOf('='), key = line.slice(0, at).trim(), value = line.slice(at + 1).trim();
    if (at < 1 || !fields.delete(key) || /[\x00-\x1f\x7f]/.test(value))
      return denied('请保留原有字段名，每项只填写一行，保存后重试。');
    if (value) values[key] = value;
  }
  if (row.fields.some(field => field.required && !Object.hasOwn(values, field.key)) || !Object.keys(values).length)
    return denied('必填项还没有填完，请填写并保存文件后重试。');
  return { ok: true, values };
}

function install({ app, ipcMain, identityOf, isAppComposer, editor = openEditor, temp = os.tmpdir(), now = Date.now }) {
  const records = new Map();
  const profile = crypto.createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 24);
  const rootOf = () => path.join(fs.realpathSync(temp), 'soduwork-connector-secrets-' + profile);
  // Startup cleanup is limited to private transaction directories in this
  // profile. A second invocation must leave another live instance alone.
  try {
    const root = rootOf();
    if (fs.existsSync(root)) {
      directory(root);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const other = /^entry-(\d+)-[\da-f]{32}$/.exec(entry.name);
        if (!other || !entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (Number(other[1]) !== process.pid) {
          try { process.kill(Number(other[1]), 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
        }
        fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      }
    }
  } catch { /* A broken temporary directory must not block desktop startup. */ }

  function dispose(row) {
    if (records.get(row.id) !== row) return;
    verifyDirectory(row);
    fs.rmSync(row.dir, { recursive: true, force: true });
    clearTimeout(row.timer);
    records.delete(row.id);
    row.sender.removeListener('destroyed', row.cleanup);
    row.sender.removeListener('render-process-gone', row.cleanup);
    row.sender.removeListener('did-start-navigation', row.navigate);
  }
  const trusted = event => isTrusted(event) && new URL(event.sender.getURL()).pathname.endsWith('/desk.html') &&
    !isAppComposer(event.sender);
  async function handle(action, event, arg) {
    if (!trusted(event)) return denied(INVALID);
    const identity = await identityOf(app);
    const owner = connectionScope(identity) + require('./device-auth').historyEpoch(identity);
    if (!trusted(event)) return denied(INVALID);
    const sender = event.sender;
    if (action === 'open') {
      const fields = fieldsOf(arg?.fields);
      if (records.size >= 16) return denied('请先完成或取消已打开的凭据填写。');
      const root = rootOf();
      directory(root);
      const id = crypto.randomUUID();
      const dir = path.join(root, 'entry-' + process.pid + '-' + crypto.randomBytes(16).toString('hex'));
      const { dev, ino } = directory(dir);
      const row = { id, sender, owner, fields, dir, dev, ino, expires: now() + ttl,
        header: marker + ' ' + crypto.randomUUID(), file: path.join(dir, 'soduwork-connector-secret.txt') };
      records.set(id, row);
      row.cleanup = () => { try { dispose(row); } catch { /* Retry on shutdown and next launch. */ } };
      row.navigate = (_event, _url, sameDocument, mainFrame) => { if (!sameDocument && mainFrame) row.cleanup(); };
      sender.once('destroyed', row.cleanup);
      sender.once('render-process-gone', row.cleanup);
      sender.on('did-start-navigation', row.navigate);
      row.timer = setTimeout(row.cleanup, ttl);
      row.timer.unref();
      try {
        fs.writeFileSync(row.file, template(row, arg.locale), { flag: 'wx', mode: 0o600 });
        await editor(row.file);
        if (!trusted(event) || !records.has(id)) { row.cleanup(); return denied(INVALID); }
        return { ok: true, id };
      } catch {
        row.cleanup();
        return denied('无法打开本机纯文本编辑器，请检查系统设置后重试。');
      }
    }
    const row = records.get(arg);
    if (!row || row.sender !== sender || row.owner !== owner) return denied(INVALID);
    if (now() >= row.expires) { row.cleanup(); return denied(INVALID); }
    if (action === 'cancel') { dispose(row); return { ok: true }; }
    const lines = linesOf(row);
    if (action === 'reopen') { await editor(row.file); return { ok: true }; }
    const result = parse(row, lines);
    if (result.ok) dispose(row);
    return result;
  }
  for (const action of ['open', 'read', 'cancel', 'reopen']) {
    ipcMain.handle('connector-secrets-' + action, async (event, arg) => {
      try { return await handle(action, event, arg); }
      catch { return denied(INVALID); }
    });
  }
  app.on('will-quit', () => { for (const row of records.values()) row.cleanup(); });
}

module.exports = { install };
