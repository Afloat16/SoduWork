'use strict';

// A validated body can be larger than all its visible pages. Bound this
// main-process cache separately; store private copies without live handles.
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_ENTRIES = 6;
const TTL = 5 * 60 * 1000;

function create() {
  const entries = new Map(), privateMessages = new WeakSet();
  let bytes = 0, timer, epoch;
  function remove(key) {
    const entry = entries.get(key);
    if (entry) { entries.delete(key); bytes -= entry.bytes; }
  }
  function clear() { clearTimeout(timer); timer = undefined; entries.clear(); bytes = 0; epoch = undefined; }
  function schedule() {
    clearTimeout(timer);
    const first = entries.values().next().value;
    if (!first) return;
    timer = setTimeout(() => {
      for (const [key, entry] of entries) {
        if (entry.expires > Date.now()) break;
        remove(key);
      }
      schedule();
    }, Math.max(1, first.expires - Date.now()));
    timer.unref();
  }
  function select(scope) {
    if (epoch !== scope) { clear(); epoch = scope; }
  }
  function put(key, entry) {
    remove(key); entry.expires = Date.now() + TTL;
    entries.set(key, entry); bytes += entry.bytes;
    while (entries.size > MAX_ENTRIES || bytes > MAX_BYTES) remove(entries.keys().next().value);
    schedule();
  }
  return {
    select, clear,
    discard(key, entry) { if (entries.get(key) === entry) remove(key); },
    accepts: size => size > 0 && size <= MAX_BYTES,
    owns: messages => privateMessages.has(messages),
    get(key, scope, generation) {
      const entry = entries.get(key);
      if (!entry) return;
      if (epoch !== scope || entry.expires <= Date.now() || entry.generation !== generation) { remove(key); return; }
      put(key, entry);
      return entry;
    },
    set(key, scope, generation, size, sourceStamp, body) {
      if (epoch !== scope || size <= 0 || size > MAX_BYTES) return;
      if (body.snapshot) privateMessages.add(body.snapshot.messages);
      put(key, { generation, bytes: size, sourceStamp, body });
    },
  };
}

module.exports = { create };
