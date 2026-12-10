// Keep npm's platform-specific glob expansion and shard only this test process.
const { spawnSync } = require('node:child_process');

const { SODUWORK_TEST_SHARD: shard, ...env } = process.env;
const args = ['--test', '--test-concurrency=1', '--test-timeout=120000'];
if (shard) args.push('--test-shard=' + shard);
const result = spawnSync(process.execPath, [...args, ...process.argv.slice(2)], { env, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
