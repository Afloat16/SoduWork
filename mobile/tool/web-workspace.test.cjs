'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { parseOptions, flutterCommand, checkToolchainSafety, buildCandidate, checkPort, serve } = require('./web-workspace.cjs');
const mobile = path.resolve(__dirname, '..');

test('reject invalid ports and conflicting or incomplete toolchain options', () => {
  for (const args of [['start', '--port', '0'], ['start', '--port', 'NaN'], ['dev', '--flutter-root'],
    ['start', '--flutter-root', 'a', '--cached-toolchain', 'b'], ['unknown']]) {
    assert.throws(() => parseOptions(args));
  }
  assert.equal(parseOptions(['dev', '--port', '18901']).port, 18901);
});

test('Flutter paths and arguments are passed as data, including spaces and shell characters', () => {
  const root = path.resolve('SDK with spaces & symbols');
  const command = flutterCommand({ flutterRoot: root }, ['pub', 'get', '--enforce-lockfile']);
  if (process.platform === 'win32') {
    assert.equal(command.env.SODUWORK_WEB_FLUTTER, path.join(root, 'bin/flutter.bat'));
    assert.deepEqual(JSON.parse(command.env.SODUWORK_WEB_ARGS), ['pub', 'get', '--enforce-lockfile']);
    assert.ok(!command.args.join(' ').includes(root));
  } else {
    assert.equal(command.command, path.join(root, 'bin/flutter'));
  }
});

test('fresh build resolves locked dependencies, enables the shared UI, and stages both shared modules', async () => {
  const calls = [];
  const candidateRoot = path.join(mobile, 'build/web-preview/test-candidate');
  const result = await buildCandidate({ mode: 'dev' }, async (command, args, options) => {
    calls.push({ command, args, options });
    if (options?.capture) return JSON.stringify({ candidateRoot, candidateId: 'test-candidate', entryTarget: 'lib/web_dev_main.dart' });
  });
  assert.equal(calls[0].command, process.platform === 'win32' ? 'cmd.exe' : 'npm');
  assert.deepEqual(calls[0].args,
    process.platform === 'win32'
      ? ['/d', '/c', 'npm.cmd', 'ci', '--no-audit', '--no-fund']
      : ['ci', '--no-audit', '--no-fund']);
  const flutterArgs = calls.slice(1, 3).map(call => process.platform === 'win32' ? JSON.parse(call.options.env.SODUWORK_WEB_ARGS) : call.args);
  assert.deepEqual(flutterArgs[0], ['pub', 'get', '--enforce-lockfile']);
  for (const flag of ['--debug', '--target=lib/web_dev_main.dart', '--dart-define=SODUWORK_SHARED_CONVERSATION=true', '--base-href=/mobile-preview/']) {
    assert.ok(flutterArgs[1].includes(flag), flag);
  }
  assert.deepEqual(calls.slice(3).map(call => path.basename(call.args[0])),
    ['build-shared-conversation.cjs', 'build-shared-automation.cjs', 'stage-web-preview.cjs']);
  assert.equal(result.publicRoot, path.join(candidateRoot, 'public'));
});

test('a failed Flutter build never stages stale build files', async () => {
  let count = 0;
  await assert.rejects(buildCandidate({ mode: 'start' }, async () => {
    count++;
    if (count === 3) throw Error('Compilation failed');
  }), /Compilation failed/);
  assert.equal(count, 3);
});

test('a machine safety marker blocks normal Flutter bootstrap but not the explicit cached Web path', () => {
  const sdk = path.resolve('test-sdk/flutter');
  const blocked = path.resolve(sdk, '../runtime.blocked.json');
  assert.throws(() => checkToolchainSafety({ flutterRoot: sdk }, file => file === blocked, {}), /安全暂停/);
  assert.doesNotThrow(() => checkToolchainSafety({ flutterRoot: sdk }, () => false, {}));
  assert.doesNotThrow(() => checkToolchainSafety({ cachedToolchain: 'test-sdk' }, () => true, {}));
});

test('gateway serves the exact candidate and reports an occupied port without killing its owner', async () => {
  const parent = path.join(mobile, '.local-dev');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'web-onboarding-test-'));
  fs.mkdirSync(path.join(root, 'mobile-preview'));
  fs.writeFileSync(path.join(root, 'mobile-preview/index.html'), '<h1>fresh candidate</h1>');
  const server = await serve({ publicRoot: root, candidateId: 'test-build', sourceCommit: 'test-source' }, 0);
  const port = server.address().port;
  const get = target => new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: target }, response => {
      let body = ''; response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    }).on('error', reject);
  });
  try {
    assert.deepEqual(await get('/mobile-preview/'), { status: 200, body: '<h1>fresh candidate</h1>' });
    assert.equal(JSON.parse((await get('/__mobile_local__/preview-version')).body).buildId, 'test-build');
    await assert.rejects(checkPort(port), /已被占用/);
    assert.equal((await get('/mobile-preview/')).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (!root.startsWith(parent + path.sep)) throw Error('Invalid cleanup path');
    fs.rmSync(root, { recursive: true, force: true });
  }
});
