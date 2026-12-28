'use strict';

const { createHash } = require('node:crypto');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = () => Error('Device history checksum mismatch');
// Valid legacy records start with a JSON object. Never interpret a user tool's
// own fields as a reference, or follow a reference into a different replica.
const PREFIX = 'SWI1:';
const schema = `CREATE TABLE IF NOT EXISTS history_image(
  replica TEXT NOT NULL REFERENCES device_history(replica) ON DELETE CASCADE,
  sha TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(replica,sha));`;

function create(db) {
  const insert = db.prepare(`INSERT INTO history_image VALUES(?,?,?)
    ON CONFLICT(replica,sha) DO UPDATE SET bytes=excluded.bytes WHERE history_image.bytes<>excluded.bytes`);
  const list = db.prepare('SELECT sha FROM history_image WHERE replica=?');
  const remove = db.prepare('DELETE FROM history_image WHERE replica=? AND sha=?');
  const read = db.prepare('SELECT bytes FROM history_image WHERE replica=? AND sha=?');
  const save = db.prepare(`INSERT INTO device_history VALUES(?,?,?,?) ON CONFLICT(replica)
    DO UPDATE SET data=excluded.data,digest=excluded.digest,updated=excluded.updated
    WHERE device_history.digest<>excluded.digest`);
  const get = db.prepare('SELECT * FROM device_history WHERE replica=?');

  // Called inside the snapshot transaction. Keep the original portable digest,
  // including image data, for transfer, revision checks and continuation.
  function write(id, value, data, digest) {
    const refs = [], images = new Map(), tools = value.snapshot.tools.slice();
    for (const [i, tool] of tools.entries()) {
      if (!Array.isArray(tool?.readImages)) continue;
      for (const [j, image] of tool.readImages.entries()) {
        const text = image?.data;
        if (typeof text !== 'string' || text.length < 4096 || text.length % 4) continue;
        const bytes = Buffer.from(text, 'base64');
        if (bytes.toString('base64') !== text) continue;
        const key = sha(bytes);
        if (tools[i] === tool) tools[i] = { ...tool, readImages: tool.readImages.slice() };
        tools[i].readImages[j] = { ...image, data: null };
        refs.push([i, j, key]);
        images.set(key, bytes);
      }
    }
    if (refs.length) {
      const json = JSON.stringify([refs, { ...value, snapshot: { ...value.snapshot, tools } }]);
      data = PREFIX + sha(digest + json) + json;
    }
    if (!save.run(id, data, digest, Date.now()).changes) return;
    const old = new Set(list.all(id).map(row => row.sha));
    for (const [key, bytes] of images) insert.run(id, key, bytes);
    for (const key of old) if (!images.has(key)) remove.run(id, key);
  }

  // A window needs the number of images. A detail request needs only that
  // tool's bytes. A normal read reconstructs and verifies the original record.
  function load(id, { summary = false, toolId, preview = false } = {}) {
    const saved = get.get(id);
    if (!saved) return null;
    const { digest, data, updated: savedAt } = saved;
    let body;
    if (data.startsWith(PREFIX)) {
      const json = data.slice(PREFIX.length + 64);
      if (sha(digest + json) !== data.slice(PREFIX.length, PREFIX.length + 64)) throw invalid();
      const [refs, value] = JSON.parse(json);
      body = value;
      // A preview can never be used as a continuation/export source. Leave
      // ambiguous tool ids, shared/imported records and non-Pi replays intact.
      if (preview && !value.imported && !value.historyProtection && !value.requirementOrdinarySeed &&
          value.coverage?.complete && value.coverage.sources?.length === 1 &&
          value.coverage.sources[0].adapterId === 'pi' && value.coverage.sources[0].id === id) {
        const tools = value.snapshot.tools, indices = new Set(refs.map(([i]) => i));
        const ids = tools.map(tool => String(tool?.id ?? ''));
        if (new Set(ids).size === ids.length && [...indices].every(i => ids[i] && ids[i].length <= 4096)) {
          for (const i of indices) {
            const tool = tools[i];
            tool.readImageCount = tool.readImages.length;
            delete tool.readImages;
            tool.detailsDeferred = true;
            tool.detailVersion = digest;
          }
          return { ...value, digest, savedAt, deferredHistoryImages: true };
        }
      }
      const loaded = new Map();
      for (const [i, j, key] of refs) {
        const tool = value.snapshot.tools[i];
        if (summary || (toolId !== undefined && String(tool.id) !== String(toolId))) continue;
        if (!loaded.has(key)) {
          const bytes = read.get(id, key)?.bytes;
          if (!bytes || sha(bytes) !== key) throw invalid();
          loaded.set(key, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'));
        }
        tool.readImages[j].data = loaded.get(key);
      }
      if (!summary && toolId === undefined && sha(JSON.stringify(value)) !== digest) throw invalid();
    } else {
      if (sha(data) !== digest) throw invalid();
      body = JSON.parse(data);
    }
    return { ...body, digest, savedAt };
  }
  return { write, load };
}

module.exports = { schema, create };
