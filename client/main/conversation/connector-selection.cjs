'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { assertNoLinks } = require('../plugin-resources');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const results = require('./connector-results.cjs');
const digest = parts => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// A lease can outlive the turn that created it. Selection ownership must
// also cover connectors without a list/detail result binding.
const active = new Map();

// A receipt can narrow a new selection, never authorize it. Bind the digest
// to the stable session and Hub revision, not a transient worker or grant.
function selection(app, identity, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return;
  const key = digest([connectionScope(identity), identity.hub, sessionId]);
  const root = app.getPath('userData');
  const file = path.join(root, 'connector-selections', key);
  let turn;
  function revoke() {
    const previous = active.get(file);
    active.delete(file);
    previous?.abort();
  }
  function fingerprint(directory, row, platforms) {
    if (directory?.conversationReads !== 1 || !row?.id) return;
    if (platforms.includes(row)) {
      if (!row.connected || !row.connectionId || !row.lifecycle) return;
      return digest([key, 'native', row.provider, row.connectionId, row.name, row.tags, row.lifecycle]);
    }
    if (!row.readRevision || !directory.company.includes(row) && !directory.personal.includes(row)) return;
    const source = directory.company.includes(row) ? 'company' : 'personal';
    return digest([key, source, row.id, row.name, row.templateKey, row.readRevision]);
  }
  function read(directory, platforms = []) {
    try {
      assertNoLinks(root, file);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size !== 64) return;
      const hash = fs.readFileSync(file, 'utf8');
      const hits = [...directory.company, ...directory.personal, ...platforms]
        .filter(row => fingerprint(directory, row, platforms) === hash);
      // A stale selection must not silently switch a follow-up to a default account.
      if (hits.length === 1) return hits[0];
    } catch { /* A missing receipt requires a new selection. */ }
  }
  return {
    claim() {
      revoke();
      turn = new AbortController();
      active.set(file, turn);
      return turn.signal;
    },
    release() {
      if (turn && active.get(file) === turn) revoke();
    },
    results(directory, row, choice, text, followUp) {
      return results.begin(file, fingerprint(directory, row, []), choice, text, followUp);
    },
    remember(directory, row, platforms = []) {
      if (turn?.signal.aborted) return false;
      // Setup can also complete before the resolver claims its tool lease.
      if (!turn) revoke();
      try {
        assertNoLinks(root, file);
        const hash = fingerprint(directory, row, platforms);
        results.select(file, hash);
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
    read,
  };
}

// Only accept completion from the attached desktop creator. Ignore any
// caller-supplied metadata and obtain the record from the current Hub.
function handler({ app, session, identityOf, catalog, permitted }) {
  return async (event, ref, id) => {
    const handle = session.get(ref), sessionId = handle?.sessionId;
    const owns = () => sessionId && handle.sessionId === sessionId && !handle.detached && !handle.taskRef && !handle.taskIds?.length &&
      !handle.appPluginId && event?.sender && handle.attachedWindow?.webContents === event.sender &&
      session.get(ref) === handle && require('../access-control/preferences').isTrusted(event) &&
      handle.snapshot?.().activePlugins?.includes(require('../../core/creator-registry').connector);
    let receipt;
    try {
      if (!owns() || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,36}$/.test(id)) return { ok: false };
      const identity = await identityOf(app);
      receipt = selection(app, identity, sessionId);
      if (!owns() || !receipt) return { ok: false };
      const signal = receipt.claim();
      receipt.remember(null);
      const directory = await catalog(identity, global.fetch, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
      const current = await identityOf(app);
      if (!owns() || current.hub !== identity.hub ||
          connectionScope(current) !== connectionScope(identity)) return { ok: false };
      const rows = [...directory.company, ...directory.personal].filter(row => row.id === id);
      return { ok: rows.length === 1 && permitted(directory).includes(rows[0]) &&
        receipt.remember(directory, rows[0]) === true };
    } catch { return { ok: false }; }
    finally { receipt?.release(); }
  };
}

module.exports = { selection, handler };
