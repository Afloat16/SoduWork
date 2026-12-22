'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { accountScopeKey } = require('../device-auth-request');

const pending = new Set();

// The renderer and the model never receive a Runner job ID. A conversation
// may reconnect only to a receipt written under the same authenticated scope.
function receipt(app, identity, sessionId, runnerId, agentKey) {
  if (!app || !sessionId || !identity.session || !runnerId || !agentKey) return null;
  const key = crypto.createHash('sha256').update(JSON.stringify([
    identity.hub, identity.clientId, accountScopeKey(identity), sessionId, runnerId, agentKey,
  ])).digest('hex');
  const folder = path.join(app.getPath('userData'), 'agent-setup-jobs');
  const file = path.join(folder, key + '.json');
  function read() {
    try {
      const row = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (row?.key !== key || typeof row.jobId !== 'string' || !['install', 'update'].includes(row.action) ||
          !['current-instance', 'bound-runner', 'personal-cloud'].includes(row.scope) ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(row.jobId || '')) throw Error('Invalid setup receipt');
      return { id: 'runner|' + runnerId + '|' + row.jobId, action: row.action, scope: row.scope, restored: true };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }
  return {
    read,
    begin() {
      if (pending.has(key)) return false;
      pending.add(key);
      return true;
    },
    end() { pending.delete(key); },
    save(job) {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const data = { key, action: job.action, scope: job.scope, jobId: job.id.split('|')[2] };
      const temporary = file + '.' + crypto.randomUUID();
      try {
        fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
        // A filtered Windows profile may reject even a same-directory rename.
        // Never replace an earlier job when falling back to a copy.
        try { fs.linkSync(temporary, file); }
        catch (error) {
          if (!['EXDEV', 'EPERM', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP'].includes(error.code)) throw error;
          fs.copyFileSync(temporary, file, fs.constants.COPYFILE_EXCL);
        }
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    clear(job) {
      if (read()?.id === job.id) fs.unlinkSync(file);
    },
  };
}

module.exports = { receipt };
