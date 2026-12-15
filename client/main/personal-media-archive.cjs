'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const contract = require('../core/plugin-shared-media.cjs');
const media = require('./personal-plugin-shared-media.cjs');
const limits = require('./plugin-package-limits.cjs');
function run(action, target, argument, input) {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'plugin-media', 'personal_media_archive.py');
  const bundled = packaged && fs.existsSync(packaged);
  const script = bundled ? packaged : path.join(__dirname, 'personal_media_archive.py');
  const executable = bundled ? path.join(process.resourcesPath, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
    : (process.env.SODUWORK_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'));
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['-I', '-B', script, action, target, argument], {
      timeout: 110000, windowsHide: true, maxBuffer: 512 * 1024, encoding: 'utf8',
    }, (error, out, err) => {
      if (error && err.trim().endsWith('ValueError: PACKAGE_REVISION_CHANGED')) {
        return reject(Object.assign(Error('插件包已更新，请重新检查'), { code: 'EAGAIN' }));
      }
      if (error) return reject(Error('插件媒体处理失败：' + (err.trim().split('\n').at(-1) || error.code)));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}
async function read(source, profile, expected) {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'soduwork-import-'));
  try {
    const result = await run('unpack', source, folder, expected);
    const index = contract.normalize(result);
    const small = path.join(folder, 'ordinary.zip');
    if ((await fs.promises.stat(small)).size > limits.MAX_PACKAGE_BYTES) throw Error('普通插件内容超过 10 MiB');
    const body = require('./plugin-package-reader.cjs').readPersonalArchive(await fs.promises.readFile(small), index);
    require('./personal-plugins').build(body);
    for (const [name, row] of Object.entries(index)) {
      const target = path.join(folder, name);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.rename(path.join(folder, String(result[name].part)), target);
    }
    if (profile) media.collect(body, folder, folder, profile, undefined, { verifyContents: Boolean(expected) });
    return { kind: 'draft', name: path.basename(source), body };
  } finally { await fs.promises.rm(folder, { recursive: true, force: true }); }
}
async function write(app, destination, draft, ordinary, sign) {
  await media.prime(app, draft);
  const files = media.files(app, draft);
  const plan = Object.fromEntries(Object.entries(files).map(([name, source]) => [name, { ...draft.sharedMedia[name], source }]));
  if (ordinary.length > limits.MAX_PACKAGE_BYTES) throw Error('普通插件内容超过 10 MiB');
  const folder = await fs.promises.mkdtemp(path.join(path.dirname(destination), '.soduwork-export-'));
  const temp = path.join(folder, 'export.zip');
  try {
    await fs.promises.writeFile(temp, ordinary, { flag: 'wx', mode: 0o600 });
    const digest = await run('append', temp, sign ? 'sign' : 'unsigned', plan);
    if (sign) await run('signature', temp, '', await sign(digest));
    await fs.promises.rename(temp, destination);
  } finally { await fs.promises.rm(folder, { recursive: true, force: true }); }
}
module.exports = { read, write };
