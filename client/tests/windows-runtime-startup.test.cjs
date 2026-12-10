'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('Windows Electron runtime starts and stops when CIM process queries are unavailable',
  { skip: process.platform !== 'win32' }, t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-cim-unavailable-'));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }));
    const env = { ...process.env };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE',
      'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];

    const fixture = path.join(__dirname, 'fixtures', 'windows-runtime-startup.cjs');
    const output = execFileSync(require('electron'), [fixture, '--user-data-dir=' + profile], {
      env, cwd: profile, windowsHide: true, timeout: 40000, encoding: 'utf8',
    });
    assert.match(output, /Windows runtime started and stopped/);
  });
