'use strict';

// Development only: a fixed-upstream, loopback-only same-origin gateway.
// No credential persistence, body logging, cookie forwarding or redirects.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { createStaticHandler, latestCandidate } = require('./web-static.cjs');

// Keep the formal Hub as the default, while allowing an explicitly selected
// loopback Hub for local end-to-end development.
const UPSTREAM = process.env.SODUWORK_WEB_UPSTREAM || require('../../client/main/default-hub.cjs').bundledDefaultHub();
const MAX_BODY = 100 * 1024 * 1024;

function apiAllowed(pathname, method) {
  // Only the mobile library's account-scoped routes; no storage administration.
  if (['/api/v1/library', '/api/v1/library/storage/status', '/api/v1/library/share-members'].includes(pathname)) return method === 'GET';
  if (['/api/v1/library/items', '/api/v1/library/items/upload', '/api/v1/library/folders', '/api/v1/library/share-local', '/api/v1/library/items/batch-share', '/api/v1/library/items/batch-delete'].includes(pathname)) return method === 'POST';
  if (pathname === '/api/v1/library/trash') return method === 'DELETE';
  if (/^\/api\/v1\/library\/(?:items|folders)\/[A-Za-z0-9-]{1,100}$/.test(pathname)) return method === 'PATCH' || method === 'DELETE';
  if (/^\/api\/v1\/library\/items\/[A-Za-z0-9-]{1,100}\/(?:content|download|archive(?:\/file)?)$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/library\/items\/[A-Za-z0-9-]{1,100}\/(?:restore|share)$/.test(pathname)) return method === 'POST';
  if (/^\/api\/v1\/library\/items\/[A-Za-z0-9-]{1,100}\/purge$/.test(pathname)) return method === 'DELETE';
  if (pathname === '/api/v1/desktop-capabilities/targets') return method === 'GET';
  if (/^\/api\/v1\/desktop-capabilities\/[A-Za-z0-9_-]{1,160}\/requests$/.test(pathname)) return method === 'POST';
  // Sidebar projects use account authorization at the fixed upstream Hub.
  if (pathname === '/api/v1/conversation-projects') return method === 'GET';
  if (/^\/api\/v1\/conversation-projects\/project-[\w-]{1,110}$/.test(pathname)) return method === 'PUT';
  // Phone admission and receipt reads only. Source-PC polling/claims remain
  // direct device-authenticated calls, never exposed through the preview.
  if (/^\/api\/v1\/personal-conversation-relay\/targets\/[A-Za-z0-9_-]{1,180}$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/personal-conversation-relay\/requests\/[A-Za-z0-9_-]{1,80}$/.test(pathname)) return method === 'GET' || method === 'POST';
  if (/^\/api\/v1\/personal-conversation-relay\/requests\/[A-Za-z0-9_-]{1,80}\/resolve$/.test(pathname)) return method === 'POST';
  if (pathname.startsWith('/api/v1/client-auth/')) {
    const route = pathname.slice('/api/v1/client-auth/'.length);
    if (route === 'me') return method === 'GET' || method === 'PATCH';
    if (['policy', 'me/privacy', 'me/legal-status', 'me/devices'].includes(route)) return method === 'GET';
    if (/^me\/devices\/[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/.test(route)) return method === 'DELETE';
    if (/^email-challenges\/[A-Za-z0-9-]{1,100}$/.test(route)) return method === 'GET';
    return method === 'POST' && ['login', 'logout', 'login/password', 'login/email-code',
      'email-challenges', 'register', 'password/reset', 'me/legal-response',
      'me/email-challenges', 'me/verification', 'me/deletion'].includes(route);
  }
  if (pathname === '/api/v1/memories') return method === 'GET' || method === 'POST';
  if (/^\/api\/v1\/memories\/[A-Za-z0-9-]{1,80}$/.test(pathname)) return ['GET', 'PUT', 'DELETE'].includes(method);
  if (/^\/api\/v1\/memories\/[A-Za-z0-9-]{1,80}\/(?:archive|restore)$/.test(pathname)) return method === 'POST';
  if (/^\/api\/v1\/mobile-work\/[A-Za-z0-9-]{1,80}$/.test(pathname)) return method === 'GET' || method === 'POST';
  if (pathname === '/api/v1/my-models' || pathname === '/api/v1/capabilities' || pathname === '/api/v1/plugins/applicable') return method === 'GET';
  // Forward only the phone's skill-management contracts; the Hub still owns
  // device authentication, package validation and per-skill access checks.
  if (pathname === '/api/v1/skills') return method === 'GET' || method === 'PUT';
  if (['/api/v1/skills/refresh', '/api/v1/skills/create', '/api/v1/skills/preflight', '/api/v1/skills/import'].includes(pathname)) return method === 'POST';
  if (/^\/api\/v1\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:details|content|download)$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pathname) && !['runtime', 'preflight', 'refresh', 'create', 'import'].includes(pathname.split('/').pop())) return method === 'DELETE';
  // The adjacent connector tab uses the same scoped capability service.
  if (pathname === '/api/v1/mcp-servers') return method === 'GET';
  if (pathname === '/api/v1/mcp-servers/selection') return method === 'PATCH';
  if (['/api/v1/mcp-servers/preflight', '/api/v1/mcp-servers/upsert', '/api/v1/mcp-servers/probe'].includes(pathname)) return method === 'POST';
  if (/^\/api\/v1\/mcp-servers\/company\/[A-Za-z0-9_.-]{1,128}\/probe$/.test(pathname)) return method === 'POST';
  if (/^\/api\/v1\/mcp-servers\/[A-Za-z0-9_-]{1,128}$/.test(pathname) && !['export', 'import', 'submissions'].includes(pathname.split('/').pop())) return method === 'DELETE';
  // Explicit client plugin contracts; publishing/admin routes remain closed.
  if (['/api/v1/plugins/catalog', '/api/v1/plugins/automation-options'].includes(pathname)) return method === 'GET';
  if (['/api/v1/plugins/drafts/preflight', '/api/v1/plugins/drafts', '/api/v1/plugins/preflight', '/api/v1/plugins/submissions'].includes(pathname)) return method === 'POST';
  if (/^\/api\/v1\/plugins\/[A-Za-z0-9-]{1,80}\/installation$/.test(pathname)) return method === 'PUT';
  if (/^\/api\/v1\/plugins\/[A-Za-z0-9-]{1,80}\/installation\/probe$/.test(pathname)) return method === 'POST';
  if (/^\/api\/v1\/plugin-runs\/[A-Za-z0-9-]{1,80}$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/plugin-runs\/[A-Za-z0-9-]{1,80}\/cancel$/.test(pathname)) return method === 'POST';
  if (/^\/api\/v1\/team\/mates\/[A-Za-z0-9-]{1,80}\/message$/.test(pathname)) return method === 'POST';
  if (pathname === '/api/v1/remote-screen/sources') return method === 'GET';
  if (pathname === '/api/v1/remote-screen/requests') return method === 'POST';
  if (/^\/api\/v1\/remote-screen\/requests\/[A-Za-z0-9-]{1,80}$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/remote-screen\/requests\/[A-Za-z0-9-]{1,80}\/(?:ticket|stop)$/.test(pathname)) return method === 'POST';
  if (/^\/api\/v1\/team\/message-files\/[A-Za-z0-9-]{1,80}$/.test(pathname)) return method === 'GET';
  if (pathname === '/api/v1/team/message-draft') return method === 'POST';
  if (pathname === '/api/v1/team/messages') return method === 'GET';
  if (/^\/api\/v1\/team\/messages\/[A-Za-z0-9-]{1,80}\/read$/.test(pathname)) return method === 'POST';
  if (pathname === '/api/v1/conversation-handoffs/targets') return method === 'GET';
  if (/^\/api\/v1\/conversation-handoffs\/m[a-f0-9]{32}$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/conversation-handoffs\/schedule-[a-f0-9]{64}$/.test(pathname)) return method === 'GET';
  if (/^\/api\/v1\/conversation-handoffs\/automation-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(pathname)) return method === 'GET';
  if (pathname === '/api/v1/task-execution-options') return method === 'POST';
  if (pathname === '/api/v1/automation-conversations/inbox') return method === 'POST';
  if (/^\/api\/v1\/automation-conversations\/[A-Za-z0-9-]{1,80}\/(?:claim|state)$/.test(pathname)) return method === 'POST';
  if (pathname === '/api/v1/cloud-conversations') return method === 'GET';
  if (pathname === '/api/v1/repos') return method === 'GET';
  if (pathname === '/api/v1/cloud-environments') return method === 'GET';
  if (pathname === '/api/v1/ai-proxy/config') return method === 'GET';
  if (pathname === '/api/v1/ai-proxy/v1/chat/completions') return method === 'POST';
  return pathname === '/readyz' || /^\/api\/v1\/(?:clients\/enroll$|approvals(?:\/|$)|reports(?:\/|$)|team\/mates$|tasks(?:\/|$)|account-conversations(?:\/|$)|ai-agents$|cloud-conversations\/|attachments\/|deliveries\/|schedules(?:\/|$)|brief(?:\/|$)|personal-brief(?:\/|$))/.test(pathname);
}

function createWebDevServer({ publicRoot, upstreamOrigin = UPSTREAM, agent, tls, maxBody = MAX_BODY, previewCandidate, allowedHostnames = ['127.0.0.1'], isolatedLocalHub = false }) {
  const upstream = new URL(upstreamOrigin);
  if (isolatedLocalHub && (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1')) {
    throw Error('Isolated local registration requires a loopback Hub');
  }
  if (!Array.isArray(allowedHostnames) || !allowedHostnames.length || allowedHostnames.some(host => {
    if (host === '127.0.0.1') return false;
    if (net.isIP(host) !== 4) return true;
    const [a, b] = host.split('.').map(Number);
    return !(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  })) throw Error('Only explicit loopback or private IPv4 hosts are allowed');
  if (allowedHostnames.some(host => host !== '127.0.0.1') &&
      (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1')) {
    throw Error('LAN preview requires an isolated loopback upstream');
  }
  const validOrigin = (request, requireOrigin = false, allowNavigation = false) => {
    const host = request.headers.host;
    return allowedHostnames.some(name => host === name + ':' + server.address().port) &&
      ((!requireOrigin && !request.headers.origin) || request.headers.origin === (request.socket.encrypted ? 'https://' : 'http://') + host) &&
      (request.headers['sec-fetch-site'] !== 'cross-site' || allowNavigation);
  };
  const staticHandler = createStaticHandler(publicRoot);
  const upstreamFailure = (response, code, message) => {
    response.writeHead(502, {'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    response.end(JSON.stringify({detail: {code, message}}));
  };
  const server = tls ? https.createServer(tls) : http.createServer();
  server.on('request', (request, response) => {
    const host = request.headers.host;
    // A top-level link from another app may carry cross-site fetch metadata.
    // Only the public preview entry may navigate; API and iframe requests keep
    // the original same-origin guard, including all credentialed operations.
    const previewNavigation = request.method === 'GET' &&
      /^\/mobile-preview\/(?:index\.html)?(?:\?.*)?$/.test(request.url) &&
      request.headers['sec-fetch-mode'] === 'navigate' &&
      request.headers['sec-fetch-dest'] === 'document' &&
      request.headers['sec-fetch-user'] === '?1';
    if (!validOrigin(request, false, previewNavigation)) {
      response.writeHead(403).end(); return;
    }
    let url;
    try { url = new URL(request.url, 'http://' + host); }
    catch { response.writeHead(400).end(); return; }
    let decodedPath;
    try { decodedPath = decodeURIComponent(url.pathname); } catch { response.writeHead(400).end(); return; }
    if (decodedPath.includes('\\') || decodedPath.includes('\0') || decodedPath.split('/').includes('..')) {
      response.writeHead(403).end(); return;
    }
    if (url.pathname === '/__mobile_local__/preview-version' && previewCandidate) {
      if (request.method !== 'GET') { response.writeHead(405).end(); return; }
      response.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
      response.end(JSON.stringify({buildId: previewCandidate})); return;
    }
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/readyz') {
      staticHandler(request, response); return;
    }
    const localRegistration = (upstream.origin === 'http://127.0.0.1:18892' || isolatedLocalHub) && (
      (url.pathname === '/api/v1/mobile-local/execution' && request.method === 'POST') ||
      (['/api/v1/mobile-local/plugin-inspections', '/api/v1/mobile-local/automation-status'].includes(url.pathname) && request.method === 'GET'));

    if ((!apiAllowed(url.pathname, request.method) && !localRegistration) || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
      response.writeHead(403).end(); return;
    }
    const declared = Number(request.headers['content-length'] || 0);
    if (!Number.isFinite(declared) || declared > maxBody) { response.writeHead(413).end(); return; }
    const headers = {};
    for (const key of ['content-type', 'content-length', 'accept', 'authorization', 'x-device-key']) {
      if (request.headers[key]) headers[key] = request.headers[key];
    }
    const modelCompletion = url.pathname === '/api/v1/ai-proxy/v1/chat/completions';
    const modelConfig = url.pathname === '/api/v1/ai-proxy/config';
    const authAllowed = modelCompletion
      ? /^Bearer\s+\S+$/.test(headers.authorization || '')
      : (!headers.authorization || /^Device\s+\S+$/.test(headers.authorization));
    if (!authAllowed || (modelConfig && !/^Device\s+\S+$/.test(headers.authorization || ''))) {
      response.writeHead(403).end(); return;
    }
    const transport = upstream.protocol === 'https:' ? https : http;
    const outgoing = transport.request({ protocol: upstream.protocol, hostname: upstream.hostname,
      port: upstream.port || undefined, path: url.pathname + url.search,
      method: request.method, headers, agent, timeout: 90000 }, incoming => {
      if (incoming.statusCode >= 300 && incoming.statusCode < 400) {
        incoming.resume(); upstreamFailure(response, 'HUB_REDIRECT_REJECTED', '服务地址返回了意外跳转，请检查服务配置。'); return;
      }
      const forwarded = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      for (const key of ['content-type', 'content-length', 'content-disposition', 'x-artifact-version']) {
        if (incoming.headers[key]) forwarded[key] = incoming.headers[key];
      }
      response.writeHead(incoming.statusCode || 502, forwarded);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    });
    let bytes = 0;
    request.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBody) {
        if (!response.headersSent) response.writeHead(413).end();
        outgoing.destroy();
      }
    });
    request.on('aborted', () => outgoing.destroy());
    outgoing.on('timeout', () => outgoing.destroy());
    outgoing.on('error', () => {
      if (!response.headersSent) upstreamFailure(response, 'HUB_UNAVAILABLE', upstream.hostname === '127.0.0.1' ? '本机测试后台暂时不可用，请启动本机测试服务后重试；无需重设密码。' : '暂时无法连接企业服务，请稍后重试。');
      else response.destroy();
    });
    response.on('close', () => { if (!response.writableFinished) outgoing.destroy(); });
    request.pipe(outgoing);
  });
  // Transparent protocol tunnels: the Hub authenticates the short ticket or
  // device session in the first WS frame. This gateway never reads frames,
  // keeps credentials or captures pixels.
  server.on('upgrade', (request, socket, head) => {
    const reject = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    let target;
    try { target = new URL(request.url, 'http://' + request.headers.host); } catch (_) { reject(); return; }
    const media = target.pathname === '/api/v1/remote-screen/media' && request.url === target.pathname;
    const realtime = target.pathname === '/api/v1/ws' &&
      [...target.searchParams.keys()].every(key => key === 'device') &&
      target.searchParams.getAll('device').length <= 1;
    if (!validOrigin(request, true) ||
        request.method !== 'GET' || (!media && !realtime) ||
        request.headers['sec-websocket-version'] !== '13' ||
        !/^[A-Za-z0-9+/]{22}==$/.test(request.headers['sec-websocket-key'] || '')) {
      reject(); return;
    }
    const transport = upstream.protocol === 'https:' ? https : http;
    const outgoing = transport.request({ protocol: upstream.protocol, hostname: upstream.hostname,
      port: upstream.port || undefined, path: target.pathname + target.search, method:'GET', agent,
      headers: {Connection:'Upgrade', Upgrade:'websocket', Origin:upstream.origin,
        'Sec-WebSocket-Version':'13', 'Sec-WebSocket-Key':request.headers['sec-websocket-key']},
      timeout:10000,
    });
    let peer;
    const lifetime = setTimeout(() => { socket.destroy(); peer?.destroy(); }, 360000);
    lifetime.unref();
    socket.on('error', () => { outgoing.destroy(); peer?.destroy(); });
    socket.on('close', () => { clearTimeout(lifetime); outgoing.destroy(); peer?.destroy(); });
    outgoing.on('error', () => socket.destroy());
    outgoing.on('timeout', () => { outgoing.destroy(); socket.destroy(); });
    outgoing.on('response', incoming => { incoming.resume(); socket.destroy(); });
    outgoing.on('upgrade', (incoming, upstreamSocket, upstreamHead) => {
      peer = upstreamSocket;
      const accept = incoming.headers['sec-websocket-accept'];
      if (incoming.statusCode !== 101 || typeof accept !== 'string' || !/^[A-Za-z0-9+/]{27}=$/.test(accept)) {
        peer.destroy(); socket.destroy(); return;
      }
      outgoing.setTimeout(0);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      if(head.length) peer.write(head);
      if(upstreamHead.length) socket.write(upstreamHead);
      peer.on('error', () => socket.destroy());
      peer.on('close', () => socket.destroy());
      socket.pipe(peer).pipe(socket);
    });
    outgoing.end();
  });
  return server;
}

if (require.main === module) {
  const port = Number(process.argv[2] || 18890);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid port');
  // This Hub is directly reachable from Node on the company network.
  // Keep normal TLS verification; do not change the machine's proxy settings.
  const agent = new https.Agent({ keepAlive: true });
  const candidate = latestCandidate(path.resolve(__dirname, '../build/web-preview'), 'lib/web_dev_main.dart');
  const server = createWebDevServer({ publicRoot: candidate.publicRoot, agent });
  server.on('error', () => { console.error('Cannot start local Hub gateway'); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({
    url: 'http://127.0.0.1:' + port + '/mobile-preview/', upstream: UPSTREAM, candidate: candidate.name,
    notice: 'REAL HUB. Login and writes affect this account on the existing production service.',
  })));
}

module.exports = { createWebDevServer, apiAllowed };
