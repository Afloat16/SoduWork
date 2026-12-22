'use strict';

const fs = require('node:fs');
const path = require('node:path');

function canonical(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\x00-\x1f]/.test(file) || path.resolve(file) === '/')
    throw Error('Invalid private connector path');
  let current = path.resolve(file);
  const suffix = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...suffix); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      suffix.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
}

function privatePaths(app, env = process.env) {
  const paths = JSON.parse(env.SODUWORK_PRIVATE_PATHS || '[]');
  if (!Array.isArray(paths)) throw Error('Invalid private connector paths');
  const profile = app.getPath('userData');
  for (const name of ['device-auth.json', 'runner/config.json', 'platform-connections',
    'connector-selections', 'cloud-computer-credentials.json', 'device-peer-identities.json']) paths.push(path.join(profile, name));
  return [...new Set(paths.map(canonical))];
}

function fork(app, entry, env) {
  // Apply the policy before loading the SDK. Shell commands and nested agents
  // inherit it regardless of the workspace permission selected in the UI.
  const filters = privatePaths(app).map(file => '(subpath ' + JSON.stringify(file) + ')');
  const grants = canonical(path.join(app.getPath('userData'), 'pi-agent', 'mcp', 'grants'));
  const profile = '(version 1)(allow default)(deny process-info* (target others))' +
    '(deny file-read-data (literal ' + JSON.stringify(grants) + '))' +
    '(deny file-read* file-write* ' + filters.join(' ') + ')';
  return require('node:child_process').fork(entry, [], {
    execPath: '/usr/bin/sandbox-exec', execArgv: ['-p', profile, process.execPath],
    env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
    serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

module.exports = { privatePaths, fork };
