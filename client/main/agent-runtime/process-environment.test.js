'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { environment } = require('./process-host');
const shell = require('../pi-session/shell-runtime');

function filtered(source) {
  const previous = process.env;
  try { process.env = source; return environment(); }
  finally { process.env = previous; }
}

for (const name of ['ProgramFiles', 'ProgramFiles(x86)', 'pRoGrAmFiLeS']) {
  test('runtime discovers an existing system Git from filtered ' + name, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-shell-env-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const programFiles = path.join(root, 'Program Files 中文');
    const bash = path.join(programFiles, 'Git', 'bin', 'bash.exe');
    fs.mkdirSync(path.dirname(bash), { recursive: true });
    fs.writeFileSync(bash, 'isolated shell probe fixture');
    const env = filtered({ [name]: programFiles, PATH: '', OPENAI_API_KEY: 'do-not-inherit',
      SODUWORK_DEVICE_SECRET: 'do-not-inherit', NODE_OPTIONS: '--require=untrusted.cjs' });
    const probed = [];
    const resolved = await shell.resolveAsync({ env, cwd: root, platform: 'win32',
      clientRoot: path.join(root, 'source'), resourceRoot: '',
      run: async (command, args, options) => {
        probed.push(command);
        assert.equal(options.env[name], programFiles);
        assert.equal(options.env.OPENAI_API_KEY, undefined);
        assert.equal(options.env.SODUWORK_DEVICE_SECRET, undefined);
        assert.equal(options.env.NODE_OPTIONS, undefined);
        assert.equal(options.windowsHide, true);
        assert.match(args[1], /command -v git/);
        return { status: 0, stdout: 'SODUWORK_SHELL_OK\n' };
      },
    });
    assert.equal(resolved.source, 'system-git');
    assert.equal(resolved.shellPath, bash);
    assert.deepEqual(probed, [bash], 'the existing shell still passes the production tool probe');
    assert.equal(env.PATH, '', 'discovery must not depend on a test-only PATH addition');
  });
}

test('runtime directory additions do not broaden credential or arbitrary environment forwarding', () => {
  const source = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows',
    OPENAI_API_KEY: 'private', ANTHROPIC_API_KEY: 'private', SODUWORK_DEVICE_SECRET: 'private',
    ProgramFilesSecret: 'private', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1',
    AWS_ACCESS_KEY_ID: 'private', CUSTOM_UNRELATED_SETTING: 'private' };
  assert.deepEqual(filtered(source), { ProgramFiles: source.ProgramFiles,
    'ProgramFiles(x86)': source['ProgramFiles(x86)'], PATH: source.PATH, SystemRoot: source.SystemRoot });
});
test('managed tool identity and Python isolation reach the real worker without forwarding injection or secrets', () => {
  const managed = { SODUWORK_RUNTIME_MANAGED: '1', SODUWORK_MANAGED_PYTHON: 'C:\\product\\python.exe',
    SODUWORK_OFFICE_PYTHON: 'C:\\product\\python.exe', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' };
  assert.deepEqual(filtered({ ...managed, PYTHONPATH: 'untrusted', NODE_OPTIONS: '--inspect', OPENAI_API_KEY: 'secret' }), managed);
  assert.deepEqual(filtered({ SODUWORK_MANAGED_PYTHON: 'untrusted', PYTHONNOUSERSITE: '1' }), {});
});

test('only the source desktop sees the native Windows shell profile', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-shell-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), userData = path.join(root, 'desktop-profile');
  const native = path.join(root, 'login profile'), oldDocs = path.join(root, 'redirected 文档');
  const app = { isPackaged: false, getAppPath: () => path.join(root, 'application/client'),
    getPath: key => key === 'userData' ? userData : path.join(native, key) };
  const known = { documents: oldDocs, downloads: path.join(home, 'downloads'), desktop: path.join(home, 'Desktop'),
    appData: path.join(home, 'AppData/Roaming') };
  const { appData, environment } = require('./process-host');
  const { _runnerEnv } = require('../runner-runtime');
  const inherited = process.env;
  t.after(() => { process.env = inherited; });
  process.env = { HOME: home, USERPROFILE: native, APPDATA: path.join(native, 'appdata'),
    LOCALAPPDATA: path.join(native, 'local'), HOMEDRIVE: 'X:', HOMEPATH: native,
    OneDriveCommercial: path.join(native, 'cloud'), CODEX_HOME: path.join(native, 'chosen-codex'),
    SODUWORK_USER_DATA: userData, SODUWORK_SOURCE_SESSION: '1',
    SODUWORK_SOURCE_WINDOWS_PATHS: JSON.stringify(known),
    SODUWORK_SOURCE_RUNNER_PYTHON: path.join(root, 'venv/Scripts/python.exe') };
  const worker = environment(app), runner = _runnerEnv(process.env, 'fixture', app);
  for (const env of [worker, runner]) {
    assert.equal(env.USERPROFILE, home);
    assert.equal(env.HOME, home);
    assert.equal(env.APPDATA, path.join(home, 'AppData/Roaming'));
    assert.equal(env.LOCALAPPDATA, path.join(home, 'AppData/Local'));
    for (const key of ['OneDriveCommercial', 'HOMEPATH', 'HOMEDRIVE', 'SODUWORK_SOURCE_WINDOWS_PATHS'])
      assert.equal(env[key], undefined);
  }
  assert.equal(runner.CODEX_HOME, process.env.CODEX_HOME);
  assert.equal(worker.CODEX_HOME, undefined);
  const skills = require('../conversation/skill-roots').roots(app);
  assert.ok(skills.includes(path.join(home, '.agents/skills')));
  assert.ok(skills.includes(path.join(process.env.CODEX_HOME, 'skills')));
  assert.ok(!skills.includes(path.join(native, '.agents/skills')));
  const { paths } = appData(app);
  for (const [key, dir] of Object.entries({ ...known, home, userData })) assert.equal(paths[key], dir);
  fs.mkdirSync(userData);
  fs.mkdirSync(home);
  await assert.rejects(require('../conversation/device-transfer-files.cjs').inventory(app, home),
    /请在独立的会话工作目录中迁移文件/);
  const cfg = require('../pi-session/environment-ipc').createConfiguration(() => app);
  const legacyRoot = path.join(oldDocs, 'SoduWork');
  assert.equal(cfg.workDir(app), legacyRoot);
  fs.mkdirSync(path.join(legacyRoot, '.soduwork'));
  fs.writeFileSync(path.join(legacyRoot, '.soduwork/context.md'), '# Legacy workspace');
  const memory = require('../conversation/local-memory');
  assert.ok(memory.list({ app }).items.some(item => item.relativePath === 'context.md'));
  assert.ok(!fs.existsSync(app.getPath('documents')));
  const selected = path.join(root, 'chosen-workspace');
  cfg._saveConf({ workDir: selected });
  assert.equal(cfg.workDir(app), selected);
  assert.ok(!memory.list({ app }).items.some(item => item.relativePath === 'context.md'));
  for (const other of [{ ...app, isPackaged: true }, { ...app, getAppPath: () => root }]) {
    assert.equal(environment(other).USERPROFILE, native);
    assert.equal(_runnerEnv(process.env, 'fixture', other).USERPROFILE, native);
    assert.equal(appData(other).paths.documents, other.getPath('documents'));
  }
});
