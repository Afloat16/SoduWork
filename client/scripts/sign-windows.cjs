'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { version } = require('../package.json');
const client = path.resolve(__dirname, '..');
const setup = `dist/SoduWork-${version}-Setup`;
const productFiles = new Set([
  'dist/win-unpacked/SoduWork.exe',
  'dist/win-unpacked/resources/runner/soduwork-runner.exe',
  '.runtime/installer/SoduWorkLauncher.exe',
  setup + '.__uninstaller.exe',
  setup + '.exe',
].map(file => path.resolve(client, file).toLowerCase()));

module.exports = function sign({ path: file }) {
  // Preserve upstream signatures on the bundled Node, Python and Git runtimes.
  if (!productFiles.has(path.resolve(file).toLowerCase())) return;
  const result = spawnSync(process.env.SODUWORK_WINDOWS_SIGNTOOL, [
    'sign', '--cert-code', process.env.SSLTRUS_CERT_CODE, '--file', file,
    '--override', '--sha1=false', '--sha2=true', '--timestamp-rfc3161=http://timestamp.acs.microsoft.com',
  ], { stdio: 'inherit', env: { ...process.env,
    ACCESS_KEY: process.env.SSLTRUS_ACCESS_KEY, ACCESS_SECRET: process.env.SSLTRUS_ACCESS_SECRET,
  } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`sslTrus signing failed for ${file} (exit ${result.status}, signal ${result.signal})`);
  // NSIS removes the uninstaller immediately after embedding it in Setup.
  if (file.endsWith('.__uninstaller.exe')) {
    require('node:child_process').execFileSync('pwsh', ['-NoProfile', '-File',
      path.resolve(client, '../tools/github/verify-windows-signatures.ps1'), file], { stdio: 'inherit' });
  }
};
