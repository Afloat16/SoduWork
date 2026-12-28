// Opt in with node e2e/dsh-cordis-plugin.cjs <installed @deepseek-ai/dsh directory>.
// Exercise DSH's own loader without starting the CLI, ACP, a model, or the desktop.
'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

assert.equal(process.argv.length, 3, 'Pass the local @deepseek-ai/dsh installation directory');
const dsh = createRequire(path.resolve(process.argv[2], 'package.json'));
const manifest = dsh('./package.json');
assert.equal(manifest.name, '@deepseek-ai/dsh');
const loader = pathToFileURL(dsh.resolve('@deepseek-ai/dsh-app-boot')).href;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-dsh-cordis-'));
try {
  fs.writeFileSync(path.join(root, 'cordis.yml'), '[]\n');
  fs.writeFileSync(path.join(root, 'cordis.patch.yml'), `- insert:
    - id: sample
      name: ./sample.mjs
      config:
        prefix: Hello
`);
  fs.writeFileSync(path.join(root, 'sample.mjs'), `
    export function apply(ctx, config) {
      const service = { greet: name => config.prefix + ' ' + name, disposed: false };
      ctx.provide('sample', service);
      ctx.effect(() => () => { service.disposed = true });
    }
  `);
  const env = { DSH_TELEMETRY_DISABLED: '1' };
  for (const key of ['HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'DSH_HOME', 'APPDATA',
    'LOCALAPPDATA', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) env[key] = root;
  for (const key of ['SYSTEMROOT', 'WINDIR', 'COMSPEC']) if (process.env[key]) env[key] = process.env[key];
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { Socket } from 'node:net';
    import { resolve } from 'node:path';
    globalThis.fetch = Socket.prototype.connect = () => { throw Error('Offline test') };
    const { boot, loadOverlayPatches } = await import(process.argv[1]);
    const patches = loadOverlayPatches('smoke', resolve('cordis.patch.yml'));
    const ctx = await boot('smoke', resolve('cordis.yml'), patches);
    const service = ctx.get('sample');
    try {
      assert.equal(service.greet('SoduWork'), 'Hello SoduWork');
      assert.equal(service.disposed, false);
    } finally {
      await ctx.fiber.dispose();
    }
    assert.equal(service.disposed, true);
  `, loader], { cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 15000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0);
  console.log('DSH %s Cordis plugin loaded, invoked and disposed', manifest.version);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
