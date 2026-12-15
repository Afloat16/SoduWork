'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const { directoryIdentity } = require('../conversation/directory-identity.cjs');

function database(app, write, operation) {
  const profile = app.getPath('userData'), root = path.join(profile, 'conversation-access');
  const file = path.join(root, 'grants.sqlite');
  // Never copy these grants to history, device transfers or a cloud handoff.
  assertNoLinks(profile, file);
  if (!write && !fs.existsSync(file)) return [];
  if (write) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS grants (scope TEXT, fingerprint TEXT, PRIMARY KEY(scope, fingerprint))');
    db.exec('CREATE TABLE IF NOT EXISTS grant_views (scope TEXT, fingerprint TEXT, action TEXT, revision INTEGER, label TEXT, PRIMARY KEY(scope, fingerprint))');
    if (!db.prepare("SELECT 1 FROM pragma_table_info('grant_views') WHERE name='label'").get())
      db.exec('ALTER TABLE grant_views ADD COLUMN label TEXT');
    db.exec('CREATE TABLE IF NOT EXISTS conversations (scope TEXT PRIMARY KEY, chat TEXT NOT NULL)');
    return operation(db);
  } finally { db.close(); }
}

const chatKey = id => createHash('sha256').update(id).digest('hex');
function forget(app, id) {
  database(app, false, db => {
    db.exec('BEGIN IMMEDIATE');
    const chat = chatKey(id);
    for (const table of ['grants', 'grant_views']) {
      db.prepare('DELETE FROM ' + table + ' WHERE scope IN (SELECT scope FROM conversations WHERE chat=?)').run(chat);
    }
    db.prepare('DELETE FROM conversations WHERE chat=?').run(chat);
    db.exec('COMMIT');
  });
}
function create(app, identity, conversationId, cwd, adapter = 'pi') {
  if (!conversationId || !app?.getPath) return null;
  let owner, directory;
  try {
    owner = connectionScope(identity);
    directory = directoryIdentity(cwd);
  } catch { return null; }
  if (!directory) return null;
  const view = require('./grant-view.cjs');
  const scope = createHash('sha256').update(JSON.stringify([owner, conversationId, adapter, directory])).digest('hex');
  const { hub, clientId } = identity;
  let admittedToken = identity.session;
  const runtime = require('../agent-runtime/process-context').current();
  const lifetime = (runtime?.grantLifetime || require('../device-auth-request').grantLifetime)(identity);
  function ownerCurrent() {
    if (lifetime?.aborted || identity.hub !== hub || identity.clientId !== clientId) return false;
    // The opening token already proved this local owner. Its clock expiry
    // cannot change that owner, but a replacement credential must prove it.
    if (identity.session === admittedToken) return true;
    try {
      if (connectionScope(identity) !== owner) return false;
      admittedToken = identity.session;
      return true;
    } catch { return false; }
  }
  function assertCurrent() {
    if (!ownerCurrent()) throw Object.assign(Error('当前登录身份已变化，请重新打开会话'), {code:'GRANT_OWNER_CHANGED'});
    try { if (directoryIdentity(cwd) === directory) return; } catch { /* Cannot verify the original directory. */ }
    throw Object.assign(Error('原工作目录已变化，请重新定位工作目录'), {code:'GRANT_WORKSPACE_CHANGED'});
  }
  function current() {
    try { assertCurrent(); return true; } catch { return false; }
  }
  return {
    current, ownerCurrent, assertCurrent,
    load() {
      return database(app, false, db => db.prepare('SELECT fingerprint FROM grants WHERE scope=?')
        .all(scope).map(row => row.fingerprint));
    },
    list() {
      return database(app, false, db => db.prepare(
        'SELECT g.fingerprint AS key, v.action, v.revision, v.label FROM grants g LEFT JOIN grant_views v USING(scope,fingerprint) WHERE g.scope=?'
      ).all(scope).map(row => view.descriptor(row.key, row)));
    },
    remove(key) {
      if (!current() || !view.valid(key)) throw Error('授权范围已变化');
      database(app, true, db => {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('DELETE FROM grants WHERE scope=? AND fingerprint=?').run(scope, key);
        db.prepare('DELETE FROM grant_views WHERE scope=? AND fingerprint=?').run(scope, key);
        db.exec('COMMIT');
      });
    },
    remember(key, detail) {
      assertCurrent();
      if (!view.valid(key)) throw Error('授权标识无效');
      const row = view.descriptor(key, detail);
      database(app, true, db => {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('INSERT OR IGNORE INTO conversations VALUES(?,?)').run(scope, chatKey(conversationId));
        db.prepare('INSERT OR IGNORE INTO grants VALUES(?,?)').run(scope, key);
        db.prepare('INSERT OR REPLACE INTO grant_views (scope,fingerprint,action,revision,label) VALUES(?,?,?,?,?)').run(scope, key, row.action, row.revision, row.label);
        db.exec('COMMIT');
      });
    },
  };
}
module.exports = { create, forget };
