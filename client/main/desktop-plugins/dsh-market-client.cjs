'use strict';

// Fetch just the published browser panel, never the package manager or
// backend. The digest is from the npm release of dshmarket (MIT).
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const VERSION = '1.89.1';
const PANEL_BYTES = 1672935;
const DIGEST = 'eea6621bf1255e39fbf725bb055a4ee47dd369ba2f4396393b3d78f878497816';
const verified = bytes => bytes.length === PANEL_BYTES && createHash('sha256').update(bytes).digest('hex') === DIGEST;

async function panel(dir, signal, download) {
  const file = path.join(dir, 'dshmarket-' + VERSION + '.js');
  const info = await fs.lstat(file).catch(() => null);
  if (info?.isFile() && info.size === PANEL_BYTES) {
    const cached = await fs.readFile(file, { signal }).catch(() => null);
    if (cached && verified(cached)) return cached.toString('utf8');
  }
  signal.throwIfAborted();
  const source = 'dshmarket@' + VERSION + '/client/client.js';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  for (const base of ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/']) {
    const bytes = await download(base + source, deadline).catch(() => null);
    deadline.throwIfAborted();
    if (!bytes || !verified(bytes)) continue;
    const temp = file + '.' + randomUUID();
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(temp, bytes, { mode: 0o600, flag: 'wx', signal });
      await fs.rename(temp, file);
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return bytes.toString('utf8');
  }
  throw Error('DSH market client unavailable');
}

// All filenames are fixed and relative to the trusted DSH installation.
// Never read code from the current profile, the index, or a renderer path.
async function clientScripts(root, userData, signal, download = require('./dsh-market-source.cjs').download) {
  const modules = path.join(root, 'node_modules', '@deepseek-ai');
  const scripts = await Promise.all([
    ...['client.rolldown-runtime', 'client.react', 'client.react-dom', 'client.react-dom-client',
      'client.react-jsx-runtime', 'client.react-virtual', 'client'].map(name => 'ui-react/lib/' + name),
    'ui-primitives/lib/client',
  ].map(async name => {
    const file = path.join(modules, 'dsh-client-' + name + '.js');
    if (path.relative(file, await fs.realpath(file))) throw Error('Unexpected client path');
    return fs.readFile(file, { signal, encoding: 'utf8' });
  }));
  scripts.push(await panel(path.join(userData, 'dsh-extensions', 'ui'), signal, download));
  return scripts;
}

module.exports = { clientScripts };
