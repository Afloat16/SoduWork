'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertNoLinks } = require('../plugin-resources');
const { connectionScope } = require('../platform-connections/runtime.cjs');

const locked = '本机连接器安全存储不可用，请解锁系统密钥库后重试';
const changed = '连接已变化，请刷新后重试';

function vault({ app, safeStorage, identityOf }) {
  const root = app.getPath('userData');
  function filename(owner) {
    if (!/^[0-9a-f]{32}$/.test(owner)) throw Error(locked);
    const target = path.join(root, 'platform-connections', 'personal', owner + '.bin');
    assertNoLinks(root, target);
    return target;
  }

  function available() {
    if (!safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text')
      throw Error(locked);
  }

  function read(owner) {
    const file = filename(owner);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { generation: '', entries: [], operations: [], grants: {} };
    available();
    try {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) throw Error();
      const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (envelope.version !== 1) throw Error();
      const bytes = name => Buffer.from(envelope[name], 'base64');
      const key = Buffer.from(safeStorage.decryptString(bytes('key')), 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes('iv'));
      decipher.setAAD(Buffer.from('personal-v1:' + owner));
      decipher.setAuthTag(bytes('tag'));
      const state = JSON.parse(Buffer.concat([decipher.update(bytes('data')), decipher.final()]));
      if (!state.generation || !Array.isArray(state.entries) || !Array.isArray(state.operations)) throw Error();
      return state;
    } catch { throw Error(locked); }
  }

  async function guard(owner) {
    if (connectionScope(await identityOf(app)) !== owner) throw Error('登录账号已切换，请重新打开连接器');
  }

  async function save(owner, state, validate) {
    await guard(owner);
    if (state.generation !== read(owner).generation) throw Error(changed);
    validate?.();
    write(owner, state);
  }

  async function update(owner, mutate) {
    await guard(owner);
    // Token rotation cannot be replayed. Read and modify the latest account
    // snapshot synchronously so independent rotations preserve each other.
    const state = read(owner);
    mutate(state);
    write(owner, state);
  }

  function write(owner, state) {
    available();
    const file = filename(owner);
    const temp = file + '.' + crypto.randomUUID() + '.next';
    const generation = crypto.randomUUID();
    try {
      const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from('personal-v1:' + owner));
      const bytes = Buffer.concat([cipher.update(JSON.stringify({ ...state, generation })), cipher.final()]);
      const payload = JSON.stringify({ version: 1, iv: iv.toString('base64'), data: bytes.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'), key: safeStorage.encryptString(key.toString('base64')).toString('base64') });
      if (payload.length > 64 * 1024 * 1024) throw Error();
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      assertNoLinks(root, file);
      fs.writeFileSync(temp, payload, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, file);
      state.generation = generation;
    } catch {
      try { fs.unlinkSync(temp); } catch { /* No staged ciphertext. */ }
      throw Error(locked);
    }
  }
  return { read, save, update, guard };
}

module.exports = { vault, changed };
