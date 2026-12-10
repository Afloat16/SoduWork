'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { unpack } = require('../ci/accept-macos.cjs');
const { read, fingerprint } = require('../ci/release-artifacts.cjs');

async function main() {
  const r = await read('release-evidence/publication.json');
  assert.equal(r.sha, process.env.PACKAGE_SOURCE_COMMIT || process.env.GITHUB_SHA);
  assert.equal(r.runId, process.env.GITHUB_RUN_ID);
  assert.equal(r.target, 'stage');
  assert.equal(r.origin, new URL(process.env.SODUWORK_DEFAULT_HUB_URL).origin);
  assert.equal(r.baseline.version, r.previous);
  const next = r.releases.find(row => row.name === 'SoduWork-' + r.version + '-mac-arm64.dmg');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'soduwork-stage-upgrade-'));
  try {
    for (const [row, mode] of [[r.baseline, 'write'], [next, 'read']]) {
      assert.match(row.id, /^[a-f0-9-]{36}$/i);
      const res = await fetch(r.origin + '/api/v1/download/client/releases/' + row.id,
        { redirect: 'error', signal: AbortSignal.timeout(15 * 60000) });
      assert.ok(res.ok);
      const file = path.join(root, mode + '.dmg');
      await pipeline(res.body, createWriteStream(file));
      assert.deepEqual(await fingerprint(file), { sha256: row.sha256, size: row.size });
      const install = path.join(root, 'installed');
      const app = await unpack(file, 'dmg', install);
      await exec(process.execPath, [require.resolve('../ci/installed-client-smoke.cjs'), app.binary,
        install, path.join(root, 'soduwork-acceptance-profile-stage'), path.join(root, mode + '.json'),
        row.version, mode], { timeout: 240000 });
      await fs.rm(app.app, { recursive: true });
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
