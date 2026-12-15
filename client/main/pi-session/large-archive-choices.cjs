'use strict';

// Pi branch selection can refer back to any earlier entry. Keep the exact
// parent lookup off the JS heap when an oversized archive has millions of IDs.
// SQLite's empty filename creates a private temporary database deleted on close.
function create() {
  let db, insertState, setParent, getParent;
  let lastId, lastValue, lastEncoded, lastState;
  function initialize() {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync('');
    db.exec(`PRAGMA cache_size = -512;
      PRAGMA journal_mode = OFF;
      CREATE TABLE states (state INTEGER PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE parents (id TEXT PRIMARY KEY, state INTEGER NOT NULL) WITHOUT ROWID;
      BEGIN;`);
    insertState = db.prepare('INSERT INTO states(value) VALUES (?)');
    setParent = db.prepare('INSERT OR REPLACE INTO parents VALUES (?, ?)');
    getParent = db.prepare('SELECT value FROM parents JOIN states USING (state) WHERE id = ?');
  }
  return {
    get(id) {
      if (typeof id !== 'string') return undefined;
      if (id === lastId) return lastValue;
      const row = getParent?.get(id);
      return row && JSON.parse(row.value);
    },
    set(id, value) {
      if (typeof id !== 'string') return;
      if (!db) initialize();
      if (lastValue !== value) {
        const encoded = JSON.stringify(value);
        if (encoded !== lastEncoded) {
          lastState = insertState.run(encoded).lastInsertRowid;
          lastEncoded = encoded;
        }
      }
      setParent.run(id, lastState);
      lastId = id;
      lastValue = value;
    },
    close() { db?.close(); },
  };
}

module.exports = { create };
