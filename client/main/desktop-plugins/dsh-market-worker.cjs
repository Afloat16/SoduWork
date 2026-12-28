'use strict';

// The parent dedicates a fresh process to runtime calls. A process which
// has loaded an extension is never reused to fetch an index or manage pnpm.
const { createRpcPeer } = require('../agent-runtime/process-rpc');
const root = process.env.SODUWORK_DSH_PACKAGE, home = process.env.DSH_HOME;
delete process.env.SODUWORK_DSH_PACKAGE;
const port = process.parentPort;
let catalog, runtime, mode, closing;

async function request(action, options) {
  const native = action === 'start' || action === 'invoke';
  mode ??= native;
  if (mode !== native) throw Error('Unexpected process role');
  if (native) {
    if (action === 'invoke') return runtime.invoke(options, this.signal);
    runtime = await require('./dsh-market-runtime.cjs').launch(root, options.expected);
    return runtime.tools;
  }
  catalog ||= require('./dsh-market-catalog.cjs').catalog({ root, home });
  if (['search', 'resolve', 'refresh', 'marketPage'].includes(action)) return catalog[action](options, this.signal);
  const profile = require('./dsh-market-profile.cjs').createProfile({ root, home, signal: this.signal });
  switch (action) {
    case 'status':
      return { installed: await profile.list(), ...await catalog.header() };
    case 'install': return profile.install(options);
    case 'enable': return profile.setEnabled(options.name, options.enabled);
    case 'remove': return profile.remove(options.name);
    default: throw Error('Unknown profile operation');
  }
}

const inflight = new Set();
const peer = createRpcPeer({
  handlers: { request(...args) {
    const pending = request.apply(this, args);
    inflight.add(pending);
    const finished = () => inflight.delete(pending);
    pending.then(finished, finished);
    return pending;
  } },
  limits: { incoming: 8, bytes: 2 * 1024 * 1024 },
  send: packet => port ? port.postMessage(packet) : process.send(packet),
});
async function close() {
  if (closing) return;
  closing = true;
  peer.close();
  // Give pnpm time to stop and release the profile lock after cancellation.
  await Promise.allSettled([...inflight]);
  try { await runtime?.dispose(); } finally { process.exit(0); }
}
function receive(packet) {
  if (packet?.shutdown === true) void close();
  else if (!closing) peer.receive(packet);
}
if (port) {
  port.on('message', event => receive(event.data));
  port.on('close', close);
} else {
  process.on('message', receive);
  process.on('disconnect', close);
}
