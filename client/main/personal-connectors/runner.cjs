'use strict';
const { spawn } = require('node:child_process');
const runtime = require('../runner-runtime');
const limit = 12 * 1024 * 1024;

function run(app, request, signal) {
  signal?.throwIfAborted();
  const spec = runtime.connectorRuntime(app);
  if (!spec.bin) throw Error('未找到本机 Runner，请检查安装');
  const env = runtime._runnerEnv(process.env, '', app);
  env.SODUWORK_DATA_ROOT = require('node:path').join(app.getPath('userData'), 'platform-connections', 'runtime');
  for (const key of Object.keys(env)) {
    if (/^(?:PYTHONPATH|PYTHONHOME|PYTHONINSPECT|NODE_OPTIONS|SODUWORK_DEVICE_SECRET|SODUWORK_MCP_.*)$/i.test(key))
      delete env[key];
  }
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload) > limit) throw Error('本机连接配置超过大小限制');
  return new Promise((resolve, reject) => {
    // This private child is never registered with a Hub. No parameters, model
    // output or driver diagnostics are copied to command lines or Runner logs.
    const child = spawn(spec.bin, [...spec.args, '--personal-connector'], {
      env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks = [];
    let size = 0;
    const stop = () => {
      child.kill();
      reject(Error('本机连接器已停止，操作结果待核对'));
    };
    const timer = setTimeout(stop, request.action === 'call' ? 300000 : 145000);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {});
    child.stdout.on('data', data => {
      size += data.length;
      if (size > limit) return stop();
      chunks.push(data);
    });
    child.once('error', () => { cleanup(); reject(Error('本机 Runner 无法启动，请检查安装')); });
    child.once('close', code => {
      cleanup();
      try {
        if (code || signal?.aborted) throw Error();
        const result = JSON.parse(Buffer.concat(chunks));
        if (result.ok !== true) throw Error();
        resolve(result.value);
      } catch { reject(Error('本机连接器无法完成操作，请核对目标、配置与权限')); }
    });
    child.stdin.end(payload);
  });
}

module.exports = { run };
