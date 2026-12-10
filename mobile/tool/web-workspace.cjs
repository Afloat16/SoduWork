'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { createWebDevServer } = require('./web-dev-server.cjs');
const mobile = path.resolve(__dirname, '..');

function parseOptions(args) {
  const options = { mode: args.shift() || 'help', port: 18890 };
  if (!['help', 'setup', 'start', 'dev'].includes(options.mode)) throw Error('使用 setup、start 或 dev。');
  while (args.length) {
    const key = args.shift();
    if (!['--port', '--flutter-root', '--cached-toolchain'].includes(key) || !args.length) {
      throw Error('未知参数或缺少参数值：' + key);
    }
    const value = args.shift();
    if (key === '--port') options.port = Number(value);
    else options[key === '--flutter-root' ? 'flutterRoot' : 'cachedToolchain'] = path.resolve(value);
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw Error('端口必须为 1024–65535。');
  if (options.cachedToolchain && options.flutterRoot) throw Error('不能同时指定两种 Flutter 工具链。');
  if (options.cachedToolchain && (process.platform !== 'win32' || options.mode === 'setup')) {
    throw Error('缓存模式仅用于 Windows 已准备好的 Web 工具链，不安装或下载依赖。');
  }
  return options;
}

function run(command, args, { env = process.env, capture = false, cwd = mobile } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true,
      stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'] });
    let output = '';
    if (capture) child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', error => reject(Error('无法启动 ' + command + '：' + error.message)));
    child.on('exit', code => code === 0 ? resolve(output) : reject(Error(command + ' 执行失败，退出码 ' + code)));
  });
}

function flutterCommand(options, args) {
  const root = options.flutterRoot || process.env.FLUTTER_ROOT;
  const executable = root ? path.join(root, 'bin', process.platform === 'win32' ? 'flutter.bat' : 'flutter') : 'flutter';
  if (process.platform !== 'win32') return { command: executable, args, env: process.env };
  // Pass paths and arguments as data, never interpolate them into shell code.
  return { command: 'powershell.exe', args: ['-NoProfile', '-Command',
    '$ErrorActionPreference = "Stop"; $a = ConvertFrom-Json -InputObject $env:SODUWORK_WEB_ARGS; & $env:SODUWORK_WEB_FLUTTER @a; exit $LASTEXITCODE'],
  env: { ...process.env, SODUWORK_WEB_FLUTTER: executable, SODUWORK_WEB_ARGS: JSON.stringify(args) } };
}

function checkToolchainSafety(options, exists = fs.existsSync, env = process.env) {
  if (options.cachedToolchain) return;
  const roots = [options.flutterRoot, env.FLUTTER_ROOT].filter(Boolean);
  const markers = roots.flatMap(root => [path.join(root, 'runtime.blocked.json'),
    path.resolve(root, '../runtime.blocked.json')]);
  if (env.ProgramFiles) markers.push(path.join(env.ProgramFiles, 'SoduWorkMobile/runtime.blocked.json'));
  if (markers.some(file => exists(file))) {
    throw Error('本机存在 runtime.blocked.json 安全暂停标记。请勿运行 setup 或普通 Flutter 启动；仅使用已批准的 --cached-toolchain Web 缓存模式。');
  }
}

async function runFlutter(options, args, execute = run) {
  const invocation = flutterCommand(options, args);
  return execute(invocation.command, invocation.args, { env: invocation.env });
}

async function prepareNodeDependencies(execute = run) {
  const args = ['ci', '--no-audit', '--no-fund'];
  if (process.platform !== 'win32') return execute('npm', args);
  // Use cmd.exe for the Windows command shim. Passing a JSON-decoded array
  // through PowerShell can collapse all npm arguments into one argument on
  // some PowerShell/npm combinations (npm then reports `ci --no-audit ...`
  // as an unknown command); spawning npm.cmd directly is rejected with EINVAL
  // by Node on some Windows installations.
  return execute('cmd.exe', ['/d', '/c', 'npm.cmd', ...args]);
}

async function buildCandidate(options, execute = run) {
  if (options.cachedToolchain) {
    await execute('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'web.ps1'), '-Mode', 'build', '-Connected', '-ToolchainRoot', options.cachedToolchain]);
  } else {
    await prepareNodeDependencies(execute);
    await runFlutter(options, ['pub', 'get', '--enforce-lockfile'], execute);
    await runFlutter(options, ['build', 'web', '--no-pub', options.mode === 'dev' ? '--debug' : '--release',
      '--no-web-resources-cdn', '--pwa-strategy=none', '--base-href=/mobile-preview/',
      '--target=lib/web_dev_main.dart', '--dart-define=SODUWORK_SHARED_CONVERSATION=true'], execute);
  }
  for (const file of ['build-shared-conversation.cjs', 'build-shared-automation.cjs']) {
    await execute(process.execPath, [path.join(__dirname, file)]);
  }
  const output = await execute(process.execPath, [path.join(__dirname, 'stage-web-preview.cjs'), '--web-dev'], { capture: true });
  const candidate = JSON.parse(output);
  const root = path.resolve(candidate.candidateRoot);
  if (!root.startsWith(path.join(mobile, 'build', 'web-preview') + path.sep) ||
      candidate.entryTarget !== 'lib/web_dev_main.dart' || !candidate.candidateId) throw Error('构建候选信息无效。');
  return { ...candidate, publicRoot: path.join(root, 'public') };
}

async function checkPort(port) {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', () => reject(Error('端口 ' + port + ' 已被占用。请关闭原启动窗口，或使用 --port 指定其他端口；不会停止其他进程。')));
    probe.listen(port, '127.0.0.1', resolve);
  });
  await new Promise(resolve => probe.close(resolve));
}

async function serve(candidate, port) {
  const upstreamOrigin = process.env.SODUWORK_WEB_UPSTREAM || require('../../client/main/default-hub.cjs').bundledDefaultHub();
  const upstreamUrl = new URL(upstreamOrigin);
  const agent = upstreamUrl.protocol === 'http:'
    ? new http.Agent({ keepAlive: true })
    : new https.Agent({ keepAlive: true });
  const server = createWebDevServer({ publicRoot: candidate.publicRoot, agent,
    upstreamOrigin, previewCandidate: candidate.candidateId });
  server.once('close', () => agent.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  console.log('\n打开 http://127.0.0.1:' + server.address().port + '/mobile-preview/');
  console.log('API Hub：' + upstreamUrl.origin);
  console.log('源码 ' + candidate.sourceCommit + ' / 构建 ' + candidate.candidateId);
  return server;
}

async function main(options) {
  if (options.mode === 'help') {
    console.log('首次准备：node mobile/tool/web-workspace.cjs setup\n查看效果：node mobile/tool/web-workspace.cjs start\n修改调试：node mobile/tool/web-workspace.cjs dev\n可选：--flutter-root SDK目录 --port 18890\n说明：mobile/README.zh-CN.md');
    return;
  }
  if (Number(process.versions.node.split('.')[0]) < 20) throw Error('需要 Node.js 20 或更新版本。');
  checkToolchainSafety(options);
  if (!fs.existsSync(path.resolve(mobile, '../client/desk.html'))) throw Error('请拉取完整仓库；共享界面构建需要只读引用 client 源码。');
  if (options.mode === 'setup') {
    await runFlutter(options, ['--version']);
    await prepareNodeDependencies();
    await runFlutter(options, ['precache', '--web']);
    await runFlutter(options, ['pub', 'get', '--enforce-lockfile']);
    console.log('Web 依赖已准备，可执行 start 或 dev。');
    return;
  }
  await checkPort(options.port);
  let candidate = await buildCandidate(options);
  let server = await serve(candidate, options.port);
  if (options.mode === 'start') return;
  console.log('修改源码后输入 r 并回车重新构建，再刷新浏览器。输入 q 退出。此模式不是 Flutter 热重载。');
  if (options.cachedToolchain) console.log('安全缓存模式使用 release 构建，不执行工具链安装或原生工具发现。');
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  let rebuilding = false;
  input.on('line', async line => {
    if (rebuilding) { console.log('正在构建，请等待完成。'); return; }
    if (line.trim() === 'q') { input.close(); server.close(); return; }
    if (line.trim() !== 'r') return;
    rebuilding = true;
    try {
      const next = await buildCandidate(options);
      await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
      server = await serve(next, options.port);
      candidate = next;
      console.log('构建已更新，请刷新页面；未发送内容请先保存。');
    } catch (error) {
      console.error(error.message);
      if (!server.listening) {
        try { server = await serve(candidate, options.port); }
        catch (restartError) {
          console.error('恢复服务失败：' + restartError.message);
          input.close(); process.exitCode = 1; return;
        }
      }
      console.error('新构建未启用，保留上次成功的页面。');
    } finally { rebuilding = false; }
  });
}

if (require.main === module) {
  Promise.resolve().then(() => main(parseOptions(process.argv.slice(2)))).catch(error => {
    console.error(error.message + '\n请参阅 mobile/README.zh-CN.md。'); process.exitCode = 1;
  });
}
module.exports = { parseOptions, flutterCommand, checkToolchainSafety, buildCandidate, checkPort, serve };
