'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('operator Muse configuration reaches the desktop-hosted Runner only', () => {
  const probe = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    require('./main/runner-museapp-environment.cjs');
    const { _runnerEnv } = require('./main/runner-runtime.js');
    assert.equal(process.env.SODUWORK_MUSEAPP_TOKEN, undefined);
    const ordinary = require('node:child_process').spawnSync(process.execPath, ['-e',
      'process.exit(process.env.SODUWORK_MUSEAPP_TOKEN || process.env.SODUWORK_MUSEAPP_ENDPOINT ? 1 : 0)']);
    assert.equal(ordinary.status, 0);
    const env = _runnerEnv({ ...process.env, SODUWORK_MUSEAPP_ENDPOINT: 'https://untrusted.example' }, '', null);
    assert.equal(env.SODUWORK_MUSEAPP_ENDPOINT, 'http://127.0.0.1:14321');
    assert.equal(env.SODUWORK_MUSEAPP_TOKEN, 'fixture-only');
  `], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env,
    SODUWORK_MUSEAPP_ENDPOINT: 'http://127.0.0.1:14321', SODUWORK_MUSEAPP_TOKEN: 'fixture-only' } });
  assert.equal(probe.status, 0, probe.stderr);
});
