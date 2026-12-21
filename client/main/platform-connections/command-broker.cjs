'use strict';

// Official CLIs need their private account directories. Only the host chooses
// the executable, working directory, account, environment and command family.
const runtime = require('./runtime.cjs');
const proxy = require('../pi-session/app-mcp-proxy.cjs');
const grants = require('../agent-runtime/process-grants');
const operations = new Set(('help schema meta metadata api-list message messages msg im chat chats group contact contacts ' +
  'user users department org directory calendar event schedule meeting mail drive disk file doc docs document sheet ' +
  'sheets spreadsheet table bitable base wiki knowledge todo task tasks approval workflow attendance robot bot ' +
  'oa project search customer externalcontact wedoc wedrive smartdocs smartsheet checkin conference').split(' '));
const reserved = /^(?:auth|login|logout|init|config|configure|credentials?|account|whoami|me|self|profile|env|token|debug|verbose|trace|exec|shell|plugin|install|upgrade|update-cli)$/i;
const privateKey = /^(?:accessToken|refreshToken|idToken|appSecret|clientSecret|password|secret|privateKey|apiKey|cookie|setCookie|authorization|credentials|token|configDir|account)$/i;

function checkArgs(args) {
  if (!Array.isArray(args) || !args.length || args.length > 96 ||
      !args.every(arg => typeof arg === 'string' && arg.length <= 16384) ||
      !(operations.has(args[0]) || args.length === 1 && args[0] === '--help')) throw Error('Unsupported platform operation');
  for (const arg of args) {
    const key = arg.split('=', 1)[0].replace(/^[+-]+/, '').replace(/[-_]/g, '');
    if (reserved.test(key) || privateKey.test(key) ||
        /^-(?:v+|D|c|o|f)$/.test(arg) ||
        /^--/.test(arg) && /(?:endpoint|url|host|proxy|domain|server|header|config|path|file|outputdir|log|credential|debug|token|secret|password|auth|profile|tenant|trace|key|certificate|insecure)/i.test(key) ||
        /[\x00-\x1f]|(?:^|[=:"'\s])(?:@|\/|~|\.{1,2}\/|[A-Za-z]:[\\/])|file:|https?:\/\//i.test(arg))
      throw Error('Unsupported platform argument');
  }
  return args;
}

function checkOutput(text, scope) {
  if (text.length >= 1024 * 1024 || text.includes(scope) || /platform-connections|(?:bearer|basic)\s+\S+|-----BEGIN .*PRIVATE KEY/i.test(text))
    throw Error('Private platform output');
  function inspect(value, depth) {
    if (depth > 40) throw Error('Invalid output');
    if (typeof value === 'string') {
      if (value.includes(scope) || /platform-connections|(?:bearer|basic)\s+\S+/i.test(value)) throw Error('Private output');
      if (/^\s*[{[]/.test(value)) inspect(JSON.parse(value), depth + 1);
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (privateKey.test(key.replace(/[-_]/g, ''))) throw Error('Private platform field');
        inspect(item, depth + 1);
      }
    }
  }
  if (/(?:password|secret|authorization|cookie|token|api[-_]?key)\s*[:=]/i.test(text)) throw Error('Private platform output');
  inspect(text, 0);
  return text;
}

async function issue({ app, key, scope, authorize, register, active }) {
  const grant = require('../pi-session/plugin-grant');
  const bridge = grant._bridgePath(app);
  const connection = {
    url: 'http://127.0.0.1/mcp', authorize, readCurrent: () => connection,
    async invoke(body, signal) {
      const reply = result => ({ jsonrpc: '2.0', id: body.id, result });
      if (body.method === 'initialize') return reply({ protocolVersion: '2025-11-25',
        capabilities: { tools: {} }, serverInfo: { name: key, version: '1' } });
      if (body.method === 'notifications/initialized') return null;
      if (body.method !== 'tools/call' || body.params?.name !== 'run') throw Error('Invalid request');
      const args = checkArgs(body.params.arguments?.args);
      await authorize();
      signal.throwIfAborted();
      const job = await runtime.launch(app, key, scope, args);
      const cancel = () => job.cancel?.();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (signal.aborted) cancel();
        const result = await job.completion;
        signal.throwIfAborted();
        await authorize();
        if (result.code !== 0) throw Error('Platform command failed');
        return reply({ content: [{ type: 'text', text: checkOutput(result.output, scope) }] });
      } finally { signal.removeEventListener('abort', cancel); }
    },
  };
  const lease = await proxy.create(connection);
  let file, timer;
  const cleanup = () => {
    if (!active.delete(cleanup)) return;
    clearTimeout(timer);
    lease.cleanup();
    grant.removeConfig(app, file);
  };
  active.add(cleanup);
  try {
    await authorize();
    file = grant.writeServers(app, key, { [key]: { type: 'http', appLease: true,
      url: lease.url, headers: { Authorization: 'Bearer ' + lease.token } } });
    timer = setTimeout(cleanup, 30 * 60 * 1000);
    timer.unref();
    register?.({ cleanup, token: lease.token });
    return JSON.stringify([runtime.node(), bridge, '--config', file, 'call', key, 'run']);
  } catch (error) { cleanup(); throw error; }
}

// Collect native leases alongside an optional Hub grant. Late resolutions
// after cancellation must not leave an account capability alive.
async function during(resolve, plugin = false) {
  let closed = false;
  const leases = [];
  const close = () => { closed = true; for (const item of leases) item.cleanup(); };
  try {
    const value = await resolve(item => { if (closed) item.cleanup(); else leases.push(item); });
    closed = true;
    if (!leases.length) return value;
    const base = plugin ? value.grant : value;
    if (base?.cancelled || base?.conflict) { close(); return value; }
    const rules = [...(base?.[grants.REDACTIONS] || []), ...leases.map(({ token }) => ({ value: token }))];
    const grant = grants.attach({ servers: [], ...base, platformLease: true,
      cleanup() { try { close(); } finally { base?.cleanup?.(); } },
      redact(text) { return grants.redact(base?.redact ? base.redact(text) : text, rules); },
    }, rules);
    return plugin ? { ...value, grant } : grant;
  } catch (error) { close(); throw error; }
}

module.exports = { issue, during };
