'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { assertNoLinks } = require('../plugin-resources');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const routing = require('./connector-routing.cjs');
const digest = parts => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A receipt can narrow a new selection, never authorize it. Bind the digest
// to the stable session and Hub revision, not a transient worker or grant.
function selection(app, identity, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return;
  const key = digest([connectionScope(identity), identity.hub, sessionId]);
  const root = app.getPath('userData');
  const file = path.join(root, 'connector-selections', key);
  function fingerprint(directory, row) {
    if (directory?.conversationReads !== 1 || !row?.id || !row.readRevision || !routing.isDatabase(row)) return;
    const source = directory.company.includes(row) ? 'company' : 'personal';
    return digest([key, source, row.id, row.name, row.templateKey, row.readRevision]);
  }
  return {
    remember(directory, row) {
      try {
        assertNoLinks(root, file);
        const hash = fingerprint(directory, row);
        if (!hash) return fs.rmSync(file, { force: true });
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = file + '.' + crypto.randomUUID();
        try {
          fs.writeFileSync(temp, hash, { mode: 0o600, flag: 'wx' });
          fs.renameSync(temp, file);
        } finally { fs.rmSync(temp, { force: true }); }
        return true;
      } catch { return false; }
    },
    read(directory) {
      try {
        assertNoLinks(root, file);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size !== 64) return;
        const hash = fs.readFileSync(file, 'utf8');
        const hits = [...directory.company, ...directory.personal].filter(row => fingerprint(directory, row) === hash);
        if (hits.length === 1) return hits[0];
      } catch { /* A missing receipt requires a new selection. */ }
    },
  };
}

// Only accept completion from the attached desktop creator. Ignore any
// caller-supplied metadata and obtain the record from the current Hub.
function handler({ app, session, identityOf, catalog, permitted }) {
  return async (event, ref, id) => {
    const handle = session.get(ref);
    const owns = () => handle?.sessionId && !handle.detached && !handle.taskRef && !handle.taskIds?.length &&
      !handle.appPluginId && event?.sender && handle.attachedWindow?.webContents === event.sender &&
      session.get(ref) === handle && require('../access-control/preferences').isTrusted(event) &&
      handle.snapshot?.().activePlugins?.includes(require('../../core/creator-registry').connector);
    try {
      if (!owns() || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,36}$/.test(id)) return { ok: false };
      const identity = await identityOf(app);
      const sessionId = handle.sessionId;
      const receipt = selection(app, identity, sessionId);
      if (!owns()) return { ok: false };
      receipt.remember(null);
      const directory = await catalog(identity, global.fetch, AbortSignal.timeout(3000));
      const current = await identityOf(app);
      if (!owns() || handle.sessionId !== sessionId || current.hub !== identity.hub ||
          connectionScope(current) !== connectionScope(identity)) return { ok: false };
      const rows = [...directory.company, ...directory.personal].filter(row => row.id === id);
      return { ok: rows.length === 1 && permitted(directory).includes(rows[0]) &&
        receipt.remember(directory, rows[0]) === true };
    } catch { return { ok: false }; }
  };
}

module.exports = { selection, handler };
