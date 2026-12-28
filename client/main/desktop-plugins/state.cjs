'use strict';

// Desktop preferences only. Code, capabilities and credentials come from elsewhere.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { replaceFileSync } = require('../verified-file-replace.cjs');
const CONFIG_BYTES = 64 * 1024;
const FILE_BYTES = 1024 * 1024;
const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const plain = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && !Array.isArray(value);

function validateId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || reserved.has(id)) {
    throw Error('Invalid desktop plugin id');
  }
  return id;
}

// Check before serialization. JSON.stringify alone drops fields, runs toJSON
// and can expand a small graph of shared objects into a very large string.
function cloneConfig(config) {
  if (!plain(config)) throw Error('Desktop plugin config must be an object');
  let nodes = 0, chars = 0;
  function copy(value, depth) {
    if (++nodes > 4096 || depth > 12 || chars > CONFIG_BYTES) throw Error('Desktop plugin config exceeds limits');
    if (typeof value === 'string') {
      chars += value.length;
      if (chars > CONFIG_BYTES) throw Error('Desktop plugin config exceeds limits');
      return value;
    }
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
    const array = Array.isArray(value);
    if (!array && !plain(value)) throw Error('Desktop plugin config must contain JSON data');
    const result = array ? [] : {};
    if (array && value.length > 4096) throw Error('Desktop plugin config exceeds limits');
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === 'length') continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || reserved.has(key) || !field.enumerable || !Object.hasOwn(field, 'value') ||
          (array && key !== String(result.length))) throw Error('Invalid desktop plugin config field');
      chars += key.length;
      result[key] = copy(field.value, depth + 1);
    }
    if (array && result.length !== value.length) throw Error('Sparse array in desktop plugin config');
    return result;
  }
  const result = copy(config, 0);
  if (Buffer.byteLength(JSON.stringify(result)) > CONFIG_BYTES) throw Error('Desktop plugin config exceeds limits');
  return result;
}

function entry(value) {
  if (!plain(value) || Reflect.ownKeys(value).length !== 2) throw Error('Invalid desktop plugin state');
  const enabled = Object.getOwnPropertyDescriptor(value, 'enabled')?.value;
  if (typeof enabled !== 'boolean') throw Error('Invalid desktop plugin state');
  return { enabled, config: cloneConfig(Object.getOwnPropertyDescriptor(value, 'config')?.value) };
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > FILE_BYTES) throw Error('Invalid desktop plugin state file');
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
}

function write(file, content) {
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    replaceFileSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* renamed or never staged */ }
  }
}

function createPluginStore(file) {
  if (file !== undefined && !path.isAbsolute(file)) throw Error('Desktop plugin state path must be absolute');
  let rows = new Map(), warning = '', original;
  try {
    if (file) original = read(file);
    if (original !== undefined) {
      const doc = JSON.parse(original);
      if (doc?.schemaVersion !== 1 || !plain(doc.plugins) || Object.keys(doc).length !== 2) throw Error();
      rows = new Map(Object.entries(doc.plugins).map(([id, value]) => [validateId(id), entry(value)]));
    }
  } catch {
    warning = 'Desktop plugin preferences are unreadable or unsupported. The original file is preserved.';
  }

  function commit(id, next) {
    if (warning) throw Error(warning);
    validateId(id);
    if (isDeepStrictEqual(rows.get(id), next)) return false;
    const draft = new Map(rows);
    if (next) draft.set(id, next);
    else draft.delete(id);
    const content = JSON.stringify({ schemaVersion: 1, plugins: Object.fromEntries(draft) });
    if (Buffer.byteLength(content) > FILE_BYTES) throw Error('Desktop plugin preferences exceed size limit');
    if (file) {
      // Do not clobber preferences edited or upgraded after startup.
      if (read(file) !== original) throw Error('Desktop plugin preferences changed on disk');
      write(file, content);
      original = content;
    }
    rows = draft;
    return true;
  }
  return {
    warning,
    get: id => structuredClone(rows.get(validateId(id))),
    set: (id, value) => commit(id, entry(value)),
    remove: id => commit(id, undefined),
  };
}

module.exports = { createPluginStore, cloneConfig, validateId };
