'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWebDevServer } = require('./web-dev-server.cjs');
const { createHash, randomBytes } = require('node:crypto');

test('signed-in devices only expose listing and the individual revocation route', () => {
  const { apiAllowed } = require('./web-dev-server.cjs');
  assert.equal(apiAllowed('/api/v1/client-auth/me', 'PATCH'), true);
  assert.equal(apiAllowed('/api/v1/client-auth/me', 'DELETE'), false);
  const list = '/api/v1/client-auth/me/devices';
  assert.equal(apiAllowed(list, 'GET'), true);
  assert.equal(apiAllowed(list, 'DELETE'), false);
  assert.equal(apiAllowed(list + '/qa-device_1', 'DELETE'), true);
  assert.equal(apiAllowed(list + '/pc:win.test_1', 'DELETE'), true);
  assert.equal(apiAllowed(list + '/..', 'DELETE'), false);
  assert.equal(apiAllowed(list + '/qa%2Fdevice', 'DELETE'), false);
  assert.equal(apiAllowed(list + '/qa-device_1', 'POST'), false);
  assert.equal(apiAllowed(list + '/qa-device_1/extra', 'DELETE'), false);
});

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));

test('library gateway exposes the exact mobile contracts without storage administration or foreign methods', () => {
  const { apiAllowed } = require('./web-dev-server.cjs');
  const allowed = [
    ['/api/v1/library', 'GET'], ['/api/v1/library/storage/status', 'GET'], ['/api/v1/library/share-members', 'GET'],
    ['/api/v1/library/folders', 'POST'], ['/api/v1/library/items', 'POST'], ['/api/v1/library/items/upload', 'POST'],
    ['/api/v1/library/share-local', 'POST'], ['/api/v1/library/items/batch-share', 'POST'], ['/api/v1/library/items/batch-delete', 'POST'], ['/api/v1/library/trash', 'DELETE'],
    ['/api/v1/library/folders/folder-1', 'PATCH'], ['/api/v1/library/folders/folder-1', 'DELETE'],
    ['/api/v1/library/items/file-1', 'PATCH'], ['/api/v1/library/items/file-1', 'DELETE'],
    ...['content', 'download', 'archive', 'archive/file'].map(action => ['/api/v1/library/items/file-1/' + action, 'GET']),
    ...['restore', 'share'].map(action => ['/api/v1/library/items/file-1/' + action, 'POST']),
    ['/api/v1/library/items/file-1/purge', 'DELETE'],
  ];
  for (const [route, method] of allowed) assert.equal(apiAllowed(route, method), true, `${method} ${route}`);
  for (const [route, method] of [['/api/v1/library/storage/config', 'PUT'], ['/api/v1/library/storage/status', 'POST'],
    ['/api/v1/library/items/file-1/download', 'POST'], ['/api/v1/library/items/../download', 'GET'],
    ['/api/v1/library/items/file%2Fother/content', 'GET'], ['/api/v1/library/folders/folder-1/share', 'POST']]) {
    assert.equal(apiAllowed(route, method), false, `${method} ${route}`);
  }
});

test('account cloud directory is a read-only route and preserves account authorization', async () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  assert.equal(apiAllowed('/api/v1/cloud-conversations', 'GET'), true);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'])
    assert.equal(apiAllowed('/api/v1/cloud-conversations', method), false);
  const upstream = http.createServer((request, response) => {
    assert.equal(request.url, '/api/v1/cloud-conversations?limit=100&cursor=page2');
    response.writeHead(request.headers.authorization === 'Device allowed' ? 200 : 403,
      {'Content-Type': 'application/json'}).end(JSON.stringify({chats: [], hasMore: false}));
  });
  await listen(upstream);
  const server = createWebDevServer({publicRoot: os.tmpdir(), upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port});
  await listen(server);
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/cloud-conversations?limit=100&cursor=page2';
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await fetch(url, {headers: {Authorization: 'Device allowed'}})).status, 200);
  } finally { await close(server); await close(upstream); }
});

test('selected desktop capability gateway only allows explicit read and request routes', () => {
  const { apiAllowed } = require('./web-dev-server.cjs');
  assert.equal(apiAllowed('/api/v1/desktop-capabilities/targets', 'GET'), true);
  assert.equal(apiAllowed('/api/v1/desktop-capabilities/pc-1/requests', 'POST'), true);
  for (const method of ['PUT', 'DELETE', 'PATCH', 'GET']) assert.equal(apiAllowed('/api/v1/desktop-capabilities/pc-1/requests', method), false);
  assert.equal(apiAllowed('/api/v1/desktop-capabilities/targets', 'POST'), false);
  assert.equal(apiAllowed('/api/v1/desktop-capabilities/pc-1/shell', 'POST'), false);
  assert.equal(apiAllowed('/api/v1/desktop-capabilities/../requests', 'POST'), false);
});

test('capability gateway retains Hub authentication and permission failures', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-capability-gateway-'));
  const upstream = http.createServer((request, response) => {
    const status = !request.headers.authorization ? 401 : request.headers.authorization === 'Device denied' ? 403 : 200;
    response.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(
      status === 200 ? {skills: [{name: 'report-skill'}]} : {detail: 'Hub access denied'}));
  });
  await listen(upstream);
  const server = createWebDevServer({publicRoot: directory, upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port});
  await listen(server);
  try {
    const route = 'http://127.0.0.1:' + server.address().port + '/api/v1/capabilities';
    for (const [authorization, expected] of [['', 401], ['Device denied', 403], ['Device allowed', 200]]) {
      const response = await fetch(route, {headers: authorization ? {Authorization: authorization} : {}});
      assert.equal(response.status, expected);
      assert.deepEqual(await response.json(), expected === 200 ? {skills: [{name: 'report-skill'}]} : {detail: 'Hub access denied'});
    }
  } finally {
    await close(server);
    await close(upstream);
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('sidebar project gateway forwards only list and revision-checked edits', async () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  const route = '/api/v1/conversation-projects';
  assert.equal(apiAllowed(route, 'GET'), true);
  assert.equal(apiAllowed(route + '/project-one', 'PUT'), true);
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal(apiAllowed(route, method), false);
  for (const method of ['GET', 'POST', 'DELETE']) assert.equal(apiAllowed(route + '/project-one', method), false);
  assert.equal(apiAllowed(route + '/project-one/admin', 'PUT'), false);
  assert.equal(apiAllowed(route + '/invalid', 'PUT'), false);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-project-gateway-'));
  const calls = [];
  const upstream = http.createServer((request, response) => {
    let body = '';
    request.on('data', bytes => { body += bytes; });
    request.on('end', () => {
      calls.push({url: request.url, method: request.method, auth: request.headers.authorization, body});
      response.writeHead(200, {'Content-Type': 'application/json'}).end('{"items":[]}');
    });
  });
  await listen(upstream);
  const server = createWebDevServer({publicRoot: directory,
    upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port});
  await listen(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const headers = {Authorization: 'Device project-fixture', Origin: base, 'Content-Type': 'application/json'};
    assert.equal((await fetch(base + route, {headers})).status, 200);
    const body = JSON.stringify({name: 'Project', revision: 1, chatIds: ['account:one']});
    assert.equal((await fetch(base + route + '/project-one', {method: 'PUT', headers, body})).status, 200);
    assert.deepEqual(calls, [
      {url: route, method: 'GET', auth: headers.Authorization, body: ''},
      {url: route + '/project-one', method: 'PUT', auth: headers.Authorization, body},
    ]);
  } finally {
    await close(server);
    await close(upstream);
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('personal relay preview allows only phone admission and receipt routes', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  const prefix = '/api/v1/personal-conversation-relay/';
  assert.equal(apiAllowed(prefix + 'targets/account-one', 'GET'), true);
  assert.equal(apiAllowed(prefix + 'requests/request_1', 'GET'), true);
  assert.equal(apiAllowed(prefix + 'requests/request_1', 'POST'), true);
  assert.equal(apiAllowed(prefix + 'requests/request_1/resolve', 'POST'), true);
  for (const route of ['poll', 'claims/receipt', 'acks/receipt', 'targets/account-one/admin']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) assert.equal(apiAllowed(prefix + route, method), false);
  }
  assert.equal(apiAllowed(prefix + 'requests/request_1', 'DELETE'), false);
  assert.equal(apiAllowed(prefix + 'targets/account-one', 'POST'), false);
});

test('screen media tunnel is fixed-path, origin-bound and forwards no credentials', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-media-gateway-'));
  const sockets = new Set();
  const calls = [];
  const upstream = http.createServer();
  upstream.on('upgrade', (request, socket, head) => {
    sockets.add(socket);
    calls.push({url: request.url, headers: request.headers});
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    if (head.length) socket.write(head);
    socket.on('data', chunk => socket.write(chunk));
    socket.on('error', () => {});
  });
  await listen(upstream);
  const server = createWebDevServer({publicRoot: directory,
    upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port});
  await listen(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  const open = (route, origin = base) => new Promise((resolve, reject) => {
    const request = http.request(base + route, {headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', Origin: origin,
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      Authorization: 'Device fixture-do-not-forward', Cookie: 'fixture-do-not-forward=1',
    }});
    request.on('upgrade', (response, socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      resolve({status: response.statusCode, socket});
    });
    request.on('response', response => { response.resume(); resolve({status: response.statusCode}); });
    request.on('error', reject);
    request.end();
  });
  try {
    for (const [route, origin] of [
      ['/api/v1/remote-screen/media?ticket=forbidden', base],
      ['/api/v1/tasks/media', base],
      ['/api/v1/ws?device=fixture-device&secret=forbidden', base],
      ['/api/v1/remote-screen/media', 'https://other.example'],
    ]) assert.equal((await open(route, origin)).status, 403);
    assert.equal(calls.length, 0);
    const connected = await open('/api/v1/remote-screen/media');
    assert.equal(connected.status, 101);
    assert.equal(calls[0].url, '/api/v1/remote-screen/media');
    assert.equal(calls[0].headers.authorization, undefined);
    assert.equal(calls[0].headers.cookie, undefined);
    assert.equal(calls[0].headers.origin, 'http://127.0.0.1:' + upstream.address().port);
    const binary = Buffer.from([0x82, 0x03, 0x01, 0x02, 0xff]);
    const echoed = new Promise(resolve => connected.socket.once('data', resolve));
    connected.socket.write(binary);
    assert.deepEqual(await echoed, binary);
    connected.socket.destroy();
    const realtime = await open('/api/v1/ws?device=fixture-device');
    assert.equal(realtime.status, 101);
    assert.equal(calls[1].url, '/api/v1/ws?device=fixture-device');
    assert.equal(calls[1].headers.authorization, undefined);
    assert.equal(calls[1].headers.cookie, undefined);
    assert.equal(calls[1].headers.origin, 'http://127.0.0.1:' + upstream.address().port);
    realtime.socket.destroy();
  } finally {
    for (const socket of sockets) socket.destroy();
    await close(server);
    await close(upstream);
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('local gateway preserves device auth while isolating the fixed upstream', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-web-dev-'));
  fs.mkdirSync(path.join(directory, 'mobile-preview'));
  fs.writeFileSync(path.join(directory, 'mobile-preview/index.html'), '<h1>fixture</h1>');
  const calls = [];
  const upstream = http.createServer((request, response) => {
    const body = [];
    request.on('data', bytes => body.push(bytes));
    request.on('end', () => {
      calls.push({ url: request.url, headers: request.headers, body: Buffer.concat(body).toString() });
      if (request.url.includes('redirect')) {
        response.writeHead(302, { Location: 'https://other.example', 'Set-Cookie': 'fixture=private' }).end();
      } else if (request.url.includes('download')) {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="fixture.bin"',
          'X-Artifact-Version': 'fixed-version' }).end(Buffer.from([0, 1, 255]));
      } else {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'fixture=private' })
          .end('{"ok":true}');
      }
    });
  });
  await listen(upstream);
  const server = createWebDevServer({ publicRoot: directory,
    upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port, maxBody: 128 });
  await listen(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    await t.test('serves static resources without reaching any API', async () => {
      const response = await fetch(base + '/mobile-preview/');
      assert.equal(response.status, 200);
      assert.equal(await response.text(), '<h1>fixture</h1>');
      assert.equal(calls.length, 0);
    });
    await t.test('allows user navigation to preview but rejects cross-site API and embedded loads', async () => {
      const navigation = (url, options = {}) => new Promise((resolve,reject) => {
        const request = http.request(url, options, response => {
          let body = ''; response.on('data', bytes => {body += bytes;});
          response.on('end', () => resolve({status:response.statusCode, text:async()=>body}));
        }); request.on('error', reject); request.end();
      });
      const headers = {'sec-fetch-site':'cross-site', 'sec-fetch-mode':'navigate',
        'sec-fetch-dest':'document', 'sec-fetch-user':'?1'};
      const entry = await navigation(base + '/mobile-preview/', {headers});
      assert.equal(entry.status, 200);
      assert.equal(await entry.text(), '<h1>fixture</h1>');
      for (const route of ['/api/v1/client-auth/login','/api/v1/tasks','/readyz',
        '/mobile-preview/shared-conversation/index.html']) {
        assert.equal((await navigation(base + route, {headers})).status, 403);
      }
      for (const bad of [
        {...headers, 'sec-fetch-dest':'iframe'},
        {...headers, 'sec-fetch-user':'?0'},
        {...headers, origin:'https://other.example'},
        {...headers, host:'other.example'},
      ]) assert.equal((await navigation(base + '/mobile-preview/', {headers:bad})).status, 403);
      assert.equal((await navigation(base + '/mobile-preview/', {method:'POST',headers})).status,403);
      assert.equal(calls.length, 0);
    });
    await t.test('streams login body and forwards only device headers', async () => {
      const response = await fetch(base + '/api/v1/client-auth/login', {
        method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json',
          'X-Device-Key': 'fixture-key', Cookie: 'do-not-forward=1' }, body: '{"fixture":true}',
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(calls.at(-1).body, '{"fixture":true}');
      assert.equal(calls.at(-1).headers['x-device-key'], 'fixture-key');
      assert.equal(calls.at(-1).headers.origin, undefined);
      assert.equal(calls.at(-1).headers.cookie, undefined);
    });
    await t.test('rejects cross-origin requests before forwarding', async () => {
      const before = calls.length;
      assert.equal((await fetch(base + '/api/v1/tasks', { headers: { Origin: 'https://other.example' } })).status, 403);
      assert.equal(calls.length, before);
    });
    await t.test('rejects admin routes and encoded traversal', async () => {
      const before = calls.length;
      assert.equal((await fetch(base + '/api/v1/admin/users')).status, 403);
      assert.equal((await fetch(base + '/api/v1/tasks/%2e%2e%2fadmin')).status, 403);
      assert.equal(calls.length, before);
    });
    await t.test('does not forward unrelated bearer credentials', async () => {
      const before = calls.length;
      assert.equal((await fetch(base + '/api/v1/tasks', { headers: { Authorization: 'Bearer fixture' } })).status, 403);
      assert.equal(calls.length, before);
    });
    await t.test('keeps binary downloads and device authorization intact', async () => {
      const response = await fetch(base + '/api/v1/attachments/download', {
        headers: { Authorization: 'Device fixture-token' },
      });
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0, 1, 255]));
      assert.match(response.headers.get('content-disposition'), /fixture.bin/);
      assert.equal(response.headers.get('x-artifact-version'), 'fixed-version');
      assert.equal(calls.at(-1).headers.authorization, 'Device fixture-token');
    });
    await t.test('blocks upstream redirects rather than forwarding secrets elsewhere', async () => {
      const response = await fetch(base + '/api/v1/tasks/redirect');
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('location'), null);
    });
    await t.test('bounds request size before uploading', async () => {
      const before = calls.length;
      const response = await fetch(base + '/api/v1/tasks', { method: 'POST', body: 'x'.repeat(129) });
      assert.equal(response.status, 413);
      assert.equal(calls.length, before);
    });
    await t.test('mobile approval and team-read endpoints remain available', async () => {
      for (const route of ['/api/v1/approvals', '/api/v1/reports?scope=mine', '/api/v1/team/mates']) {
        assert.equal((await fetch(base + route)).status, 200);
      }
    });
    await t.test('isolates model proxy ticket routes and environment reads', async () => {
      assert.equal((await fetch(base + '/api/v1/ai-proxy/config?model=fixture&agent=pi', {
        headers: { Authorization: 'Device fixture-session' },
      })).status, 200);
      assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
      assert.equal((await fetch(base + '/api/v1/ai-proxy/v1/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer fixture-short-ticket' }, body: '{}',
      })).status, 200);
      assert.equal(calls.at(-1).headers.authorization, 'Bearer fixture-short-ticket');
      assert.equal((await fetch(base + '/api/v1/cloud-environments')).status, 200);
      const before = calls.length;
      const denied = [
        ['/api/v1/ai-proxy/config', 'GET', 'Bearer fixture'],
        ['/api/v1/ai-proxy/config', 'GET', ''],
        ['/api/v1/ai-proxy/config', 'POST', 'Device fixture'],
        ['/api/v1/ai-proxy/v1/chat/completions', 'GET', 'Bearer fixture'],
        ['/api/v1/ai-proxy/v1/chat/completions', 'POST', 'Device fixture'],
        ['/api/v1/ai-proxy/v1/chat/completions', 'POST', ''],
        ['/api/v1/ai-proxy/v1/models', 'GET', 'Bearer fixture'],
        ['/api/v1/cloud-environments', 'POST', 'Device fixture'],
        ['/api/v1/cloud-environments/fixture/credentials', 'POST', 'Device fixture'],
      ];
      for (const [route, method, authorization] of denied) {
        assert.equal((await fetch(base + route, { method,
          headers: authorization ? { Authorization: authorization } : {},
        })).status, 403, method + ' ' + route);
      }
      assert.equal(calls.length, before);
    });
    await t.test('allows private inbox reads and explicit read receipts only', async () => {
      assert.equal((await fetch(base + '/api/v1/team/messages?folder=received')).status, 200);
      assert.equal((await fetch(base + '/api/v1/team/messages/fixture-id/read', {method:'POST'})).status, 200);
      assert.equal((await fetch(base + '/api/v1/team/message-files/fixture-file', {headers: {Authorization: 'Device fixture-session'}})).status, 200);
      assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
      const before = calls.length;
      for (const [route,method] of [
        ['/api/v1/team/message-files/fixture-file', 'POST'],
        ['/api/v1/team/message-files/fixture-file', 'DELETE'],
        ['/api/v1/team/message-files/fixture-file/extra', 'GET'],
        ['/api/v1/team/message-files/fixture%2fother', 'GET'],
        ['/api/v1/team/messages', 'POST'], ['/api/v1/team/messages/fixture-id/read', 'GET'],
        ['/api/v1/team/messages/fixture-id/delivered','POST'], ['/api/v1/team/messages/fixture-id','DELETE'],
      ]) assert.equal((await fetch(base + route, {method})).status, 403);
      assert.equal(calls.length,before);
    });
    await t.test('allows exact mobile model, skill and workflow catalog reads only', async () => {
      const routes = ['/api/v1/my-models', '/api/v1/capabilities', '/api/v1/skills', '/api/v1/plugins/applicable?projectId=fixture', '/api/v1/plugins/catalog', '/api/v1/plugins/automation-options'];
      for (const route of routes) {
        const response = await fetch(base + route, {
          headers: {Authorization: 'Device fixture-session'},
        });
        assert.equal(response.status, 200, route);
        assert.equal(calls.at(-1).url, route);
        assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
      }
      const before = calls.length;
      for (const route of routes) {
        assert.equal((await fetch(base + route, {
          headers: {Authorization: 'Bearer fixture-not-a-device'},
        })).status, 403, 'Bearer ' + route);
        for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
          if (route === '/api/v1/skills' && method === 'PUT') continue; // Selection is covered by the management contract below.
          assert.equal((await fetch(base + route, {method})).status, 403, method + ' ' + route);
        }
      }
      for (const route of ['/api/v1/my-models/fixture', '/api/v1/my-models-admin',
        '/api/v1/skills/runtime', '/api/v1/skills/', '/api/v1/runners/fixture', '/api/v1/runners/', '/api/v1/plugins/applicable/fixture',
        '/api/v1/plugins/catalog/extra', '/api/v1/plugins/conversation-grant']) {
        assert.equal((await fetch(base + route)).status, 403, route);
      }
      assert.equal(calls.length, before);
    });
    await t.test('forwards phone skill management with exact methods and preserves authorization', async () => {
      const routes = [
        ['/api/v1/skills', 'PUT'], ['/api/v1/skills/refresh', 'POST'],
        ['/api/v1/skills/create', 'POST'], ['/api/v1/skills/preflight', 'POST'],
        ['/api/v1/skills/import', 'POST'], ['/api/v1/skills/report-skill/details', 'GET'],
        ['/api/v1/skills/report-skill/content?path=SKILL.md&checksum=abc&offset=0', 'GET'],
        ['/api/v1/skills/report-skill/download?checksum=abc', 'GET'],
        ['/api/v1/skills/report-skill', 'DELETE'],
        ['/api/v1/mcp-servers', 'GET'], ['/api/v1/mcp-servers/selection', 'PATCH'],
        ['/api/v1/mcp-servers/preflight', 'POST'], ['/api/v1/mcp-servers/upsert', 'POST'],
        ['/api/v1/mcp-servers/probe', 'POST'], ['/api/v1/mcp-servers/company/fixture-connector/probe', 'POST'],
        ['/api/v1/mcp-servers/personal-connector', 'DELETE'],
      ];
      for (const [route, method] of routes) {
        const body = method === 'GET' ? undefined : JSON.stringify({enabled: ['report-skill'], checksum: 'abc'});
        const response = await fetch(base + route, {method, headers: {Authorization: 'Device fixture-session', 'Content-Type': 'application/json'}, body});
        assert.equal(response.status, 200, method + ' ' + route);
        assert.equal(calls.at(-1).url, route);
        assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
        if (body) assert.equal(calls.at(-1).body, body);
        const before = calls.length;
        assert.equal((await fetch(base + route, {method, headers: {Authorization: 'Bearer invalid'}})).status, 403);
        assert.equal(calls.length, before);
      }
      const before = calls.length;
      for (const [route, method] of [
        ['/api/v1/skills/runtime', 'POST'], ['/api/v1/skills/runtime', 'DELETE'],
        ['/api/v1/admin/capabilities/skills', 'GET'], ['/api/v1/skills/report-skill/share', 'POST'],
        ['/api/v1/skills/report-skill/details', 'PUT'], ['/api/v1/skills/refresh', 'DELETE'],
        ['/api/v1/skills/report%2fother/content', 'GET'], ['/api/v1/skills/report-skill/content/extra', 'GET'],
        ['/api/v1/capabilities', 'PUT'],
        ['/api/v1/mcp-servers', 'PUT'], ['/api/v1/mcp-servers/selection', 'DELETE'],
        ['/api/v1/mcp-servers/import', 'POST'], ['/api/v1/mcp-servers/personal-connector/share', 'POST'],
        ['/api/v1/mcp-servers/company/fixture-connector/probe', 'GET'],
        ['/api/v1/mcp-servers/personal%2fother', 'DELETE'],
      ]) assert.equal((await fetch(base + route, {method})).status, 403, method + ' ' + route);
      assert.equal(calls.length, before);
    });
    await t.test('forwards plugin draft preview and save without opening publish or admin routes', async () => {
      for (const route of ['/api/v1/plugins/drafts/preflight', '/api/v1/plugins/drafts', '/api/v1/plugins/preflight', '/api/v1/plugins/submissions', '/api/v1/plugins/plugin-1/installation/probe', '/api/v1/plugin-runs/run-1/cancel']) {
        const body = JSON.stringify({name: 'fixture'});
        assert.equal((await fetch(base + route, {method: 'POST', headers: {Authorization: 'Device fixture-session', 'Content-Type': 'application/json'}, body})).status, 200);
        assert.equal(calls.at(-1).url, route);
        assert.equal(calls.at(-1).body, body);
        for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) assert.equal((await fetch(base + route, {method})).status, 403);
      }
      const installRoute = '/api/v1/plugins/plugin-1/installation';
      assert.equal((await fetch(base + installRoute, {method: 'PUT', headers: {Authorization: 'Device fixture-session', 'Content-Type': 'application/json'}, body: JSON.stringify({enabled: true, expectedVersionId: 'v1', config: {mode: 'daily'}})})).status, 200);
      assert.equal(JSON.parse(calls.at(-1).body).expectedVersionId, 'v1');
      for (const method of ['GET', 'POST', 'DELETE', 'PATCH']) assert.equal((await fetch(base + installRoute, {method})).status, 403);
      assert.equal((await fetch(base + '/api/v1/plugin-runs/run-1')).status, 200);
      const before = calls.length;
      for (const route of ['/api/v1/plugins/personal-publish', '/api/v1/plugins/submissions/admin', '/api/v1/plugins/drafts/admin', '/api/v1/plugin-runs/run-1/other']) {
        assert.equal((await fetch(base + route, {method: 'POST'})).status, 403);
      }
      assert.equal(calls.length, before);
    });
    await t.test('forwards teammate drafts while preserving method and origin boundaries', async () => {
      const route = '/api/v1/team/message-draft';
      const body = JSON.stringify({messages: [], outputs: [], topic: '', state: '', omittedMessages: 0});
      const response = await fetch(base + route, {method: 'POST',
        headers: {Origin: base, Authorization: 'Device fixture-session', 'Content-Type': 'application/json'}, body});
      assert.equal(response.status, 200);
      assert.equal(calls.at(-1).url, route);
      assert.equal(calls.at(-1).body, body);
      assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
      const before = calls.length;
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal((await fetch(base + route, {method})).status, 403, method);
      }
      for (const denied of [route + '/extra', '/api/v1/team/message-drafts']) {
        assert.equal((await fetch(base + denied, {method: 'POST'})).status, 403, denied);
      }
      assert.equal((await fetch(base + route, {method: 'POST',
        headers: {Authorization: 'Bearer fixture-not-a-device'}})).status, 403);
      assert.equal((await fetch(base + route, {method: 'POST',
        headers: {Origin: 'https://foreign.example'}})).status, 403);
      assert.equal(calls.length, before);
    });
    await t.test('forwards explicit teammate messages without opening teammate mutations', async () => {
      const route = '/api/v1/team/mates/person-123/message';
      const body = JSON.stringify({text: 'fixture', messageId: 'fixed-message-123'});
      const response = await fetch(base + route, {method: 'POST',
        headers: {Origin: base, Authorization: 'Device fixture-session', 'Content-Type': 'application/json'}, body});
      assert.equal(response.status, 200);
      assert.equal(calls.at(-1).url, route);
      assert.equal(calls.at(-1).body, body);
      assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
      const before = calls.length;
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal((await fetch(base + route, {method})).status, 403, method);
      }
      for (const denied of ['/api/v1/team/mates/person-123/message/extra',
        '/api/v1/team/mates/person-123/messages', '/api/v1/team/mates/person-123',
        '/api/v1/team/mates//message', '/api/v1/team/mates/person%2fother/message']) {
        assert.equal((await fetch(base + denied, {method: 'POST'})).status, 403, denied);
      }
      assert.equal((await fetch(base + route, {method: 'POST',
        headers: {Authorization: 'Bearer fixture-not-a-device'}})).status, 403);
      assert.equal((await fetch(base + route, {method: 'POST',
        headers: {Origin: 'https://foreign.example'}})).status, 403);
      assert.equal(calls.length, before);
    });
    for (const receiptId of ['schedule-' + 'a'.repeat(64), 'm' + 'a'.repeat(32)]) {
      await t.test(receiptId + ' receipts forward only exact authenticated read routes', async () => {
        const route = '/api/v1/conversation-handoffs/' + receiptId;
        const response = await fetch(base + route, {
          headers: {Origin: base, Authorization: 'Device fixture-session'},
        });
        assert.equal(response.status, 200);
        assert.equal(calls.at(-1).url, route);
        assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
        const before = calls.length;
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
          assert.equal((await fetch(base + route, {method})).status, 403);
        }
        for (const denied of [route + '/commit', route + '/abort', route + 'a', route.slice(0, -1),
          route.replace(receiptId, receiptId.startsWith('schedule-') ? receiptId.replace('schedule-', 'schedule:') : receiptId.toUpperCase()),
          route + '%2fextra']) {
          assert.equal((await fetch(base + denied)).status, 403);
        }
        assert.equal((await fetch(base + route, {
          headers: {Authorization: 'Bearer fixture-not-a-device'},
        })).status, 403);
        assert.equal((await fetch(base + route, {
          headers: {Origin: 'https://foreign.example'},
        })).status, 403);
        assert.equal(calls.length, before);
      });
    }
    await t.test('isolates mobile workflow submission and receipt lookup by path and method', async () => {
      const route = '/api/v1/mobile-work/request-123';
      for (const method of ['GET', 'POST']) {
        const response = await fetch(base + route, {method,
          headers: {Authorization: 'Device fixture-session', 'Content-Type': 'application/json'},
          ...(method === 'POST' ? {body: '{"bindingId":"fixture","inputs":{},"instruction":"fixture"}'} : {}),
        });
        assert.equal(response.status, 200, method);
        assert.equal(calls.at(-1).url, route);
        assert.equal(calls.at(-1).headers.authorization, 'Device fixture-session');
      }
      const before = calls.length;
      for (const method of ['HEAD', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal((await fetch(base + route, {method})).status, 403, method);
      }
      for (const denied of ['/api/v1/mobile-work', '/api/v1/mobile-work/',
        '/api/v1/mobile-work/request-123/extra', '/api/v1/mobile-work/request_123',
        '/api/v1/mobile-work/' + 'a'.repeat(81), '/api/v1/mobile-work/request%2fadmin']) {
        for (const method of ['GET', 'POST']) {
          assert.equal((await fetch(base + denied, {method})).status, 403, method + ' ' + denied);
        }
      }
      assert.equal((await fetch(base + route, {method: 'POST',
        headers: {Authorization: 'Bearer fixture-not-a-device'}})).status, 403);
      assert.equal((await fetch(base + route, {method: 'POST',
        headers: {Origin: 'https://foreign.example'}})).status, 403);
      assert.equal(calls.length, before);
    });
    await t.test('rejects DNS-rebinding hosts', async () => {
      const status = await new Promise((resolve, reject) => {
        const request = http.get(base + '/api/v1/tasks', { headers: { Host: 'other.example' } }, response => {
          response.resume(); response.on('end', () => resolve(response.statusCode));
        });
        request.on('error', reject);
      });
      assert.equal(status, 403);
    });
  } finally {
    await close(server);
    await close(upstream);
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'soduwork-web-dev-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

test('memory gateway allows bounded owner routes without exposing organization administration', () => {
  const { apiAllowed } = require('./web-dev-server.cjs');
  for (const method of ['GET','POST']) assert.equal(apiAllowed('/api/v1/memories',method),true);
  for (const method of ['GET','PUT','DELETE']) assert.equal(apiAllowed('/api/v1/memories/fixture-one',method),true);
  assert.equal(apiAllowed('/api/v1/memories/fixture-one/archive','POST'),true);
  assert.equal(apiAllowed('/api/v1/memories/fixture-one/restore','POST'),true);
  assert.equal(apiAllowed('/api/v1/admin/org-memory','GET'),false);
  assert.equal(apiAllowed('/api/v1/memories/fixture-one/other','POST'),false);
  assert.equal(apiAllowed('/api/v1/memories/fixture-one/archive','DELETE'),false);
});

test('personal execution targets allow only the exact read route', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  assert.equal(apiAllowed('/api/v1/conversation-handoffs/targets', 'GET'), true);
  for (const method of ['POST', 'DELETE', 'PATCH']) assert.equal(apiAllowed('/api/v1/conversation-handoffs/targets', method), false);
  for (const route of ['/api/v1/conversation-handoffs', '/api/v1/conversation-handoffs/targets-admin', '/api/v1/conversation-handoffs/other']) assert.equal(apiAllowed(route, 'GET'), false);
});

test('engineering catalog stays read-only and does not expose administration', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  assert.equal(apiAllowed('/api/v1/repos','GET'),true);
  for(const method of ['POST','PUT','DELETE','PATCH']) assert.equal(apiAllowed('/api/v1/repos',method),false);
  assert.equal(apiAllowed('/api/v1/admin/projects','GET'),false);
});

test('local preview version is read-only and bound to the same origin', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-preview-version-'));
  const server = createWebDevServer({publicRoot:directory, upstreamOrigin:'http://127.0.0.1:1', previewCandidate:'20261026T101529086Z-aabbcc'});
  await listen(server);
  const base='http://127.0.0.1:'+server.address().port;
  try {
    const response=await fetch(base+'/__mobile_local__/preview-version');
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.deepEqual(await response.json(),{buildId:'20261026T101529086Z-aabbcc'});
    assert.equal((await fetch(base+'/__mobile_local__/preview-version',{method:'POST'})).status,405);
    assert.equal((await fetch(base+'/__mobile_local__/preview-version',{headers:{Origin:'https://other.invalid'}})).status,403);
  } finally {await close(server);fs.rmSync(directory,{recursive:true,force:true});}
});

test('execution options only permits the existing POST catalog endpoint', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  assert.equal(apiAllowed('/api/v1/task-execution-options', 'POST'), true);
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal(apiAllowed('/api/v1/task-execution-options', method), false);
  assert.equal(apiAllowed('/api/v1/task-execution-options/admin', 'POST'), false);
});

test('LAN preview only accepts explicit hosts and same-origin HTTP and WebSocket traffic', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-lan-gateway-'));
  const calls = [];
  const sockets = new Set();
  const upstream = http.createServer((request, response) => {
    calls.push({kind: 'http', url: request.url, headers: request.headers});
    response.writeHead(200, {'Content-Type':'application/json'}).end('{"ok":true}');
  });
  upstream.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    calls.push({kind: 'ws', url: request.url, headers: request.headers});
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  await listen(upstream);
  const server = createWebDevServer({publicRoot:directory,
    upstreamOrigin:'http://127.0.0.1:' + upstream.address().port,
    allowedHostnames:['127.0.0.1','192.168.50.10']});
  await listen(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  const lanHost = '192.168.50.10:' + server.address().port;
  const lanOrigin = 'http://' + lanHost;
  const requestStatus = (headers, route = '/api/v1/tasks', websocket = false) => new Promise((resolve, reject) => {
    const request = http.request(base + route, {headers:{
      ...(websocket ? {Connection:'Upgrade', Upgrade:'websocket',
        'Sec-WebSocket-Version':'13','Sec-WebSocket-Key':randomBytes(16).toString('base64')} : {}),
      ...headers,
    }});
    request.on('response', response => {response.resume(); response.on('end', () => resolve(response.statusCode));});
    request.on('upgrade', (response, socket) => {
      sockets.add(socket); socket.on('error', () => {}); resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
  try {
    assert.equal(await requestStatus({Host:lanHost, Origin:lanOrigin, Authorization:'Device local-fixture'}), 200);
    assert.equal(calls.at(-1).headers.authorization, 'Device local-fixture');
    assert.equal(await requestStatus({Host:lanHost}), 200);
    assert.equal(await requestStatus({Host:'127.0.0.1:' + server.address().port, Origin:base}), 200);
    const beforeDenied = calls.length;
    for (const headers of [
      {Host:'192.168.50.11:' + server.address().port},
      {Host:'evil.example:' + server.address().port},
      {Host:'0.0.0.0:' + server.address().port},
      {Host:'192.168.50.10:1', Origin:'http://192.168.50.10:1'},
      {Host:lanHost, Origin:base},
      {Host:lanHost, Origin:'https://' + lanHost},
      {Host:lanHost, Origin:'http://evil.example'},
      {Host:lanHost, Origin:lanOrigin, 'Sec-Fetch-Site':'cross-site'},
    ]) assert.equal(await requestStatus(headers), 403, JSON.stringify(headers));
    assert.equal(await requestStatus({Host:lanHost, Origin:lanOrigin}, '/api/v1/admin/users'), 403);
    assert.equal(await requestStatus({Host:lanHost, Origin:lanOrigin}, '/__mobile_local__/status'), 404);
    assert.equal(calls.length, beforeDenied);
    const media = '/api/v1/remote-screen/media';
    for (const headers of [
      {Host:lanHost},
      {Host:'192.168.50.11:' + server.address().port, Origin:lanOrigin},
      {Host:lanHost, Origin:base},
      {Host:lanHost, Origin:'https://' + lanHost},
      {Host:lanHost, Origin:lanOrigin, 'Sec-Fetch-Site':'cross-site'},
    ]) assert.equal(await requestStatus(headers, media, true), 403, JSON.stringify(headers));
    assert.equal(calls.length, beforeDenied);
    assert.equal(await requestStatus({Host:lanHost, Origin:lanOrigin,
      Authorization:'Device do-not-forward', Cookie:'fixture=private'}, media, true), 101);
    assert.equal(calls.at(-1).kind, 'ws');
    assert.equal(calls.at(-1).headers.origin, 'http://127.0.0.1:' + upstream.address().port);
    assert.equal(calls.at(-1).headers.authorization, undefined);
    assert.equal(calls.at(-1).headers.cookie, undefined);
  } finally {
    for (const socket of sockets) socket.destroy();
    await close(server);
    await close(upstream);
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep + 'soduwork-lan-gateway-'));
    fs.rmSync(directory, {recursive:true, force:true});
  }
});

test('LAN configuration refuses public or wildcard hosts and any nonlocal upstream', () => {
  const options = {publicRoot:os.tmpdir(), upstreamOrigin:'http://127.0.0.1:18892'};
  for (const allowedHostnames of [[], ['*'], ['0.0.0.0'], ['8.8.8.8'], ['localhost'],
    ['192.168.50.10:18893'], ['192.168.50.10.evil.example'], ['127.0.0.1','8.8.8.8'], '192.168.50.10']) {
    assert.throws(() => createWebDevServer({...options, allowedHostnames}), /explicit loopback or private IPv4/);
  }
  for (const upstreamOrigin of ['https://service.soduwork.ai', 'http://192.168.50.1:18892',
    'http://127.0.0.1.evil.example:18892', 'https://127.0.0.1:18892']) {
    assert.throws(() => createWebDevServer({...options, upstreamOrigin,
      allowedHostnames:['127.0.0.1','192.168.50.10']}), /isolated loopback upstream/);
  }
});


test('development executor enrollment is never part of the production proxy allowlist', async () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  for (const method of ['GET','POST','PUT','DELETE']) {
    assert.equal(apiAllowed('/api/v1/mobile-local/execution',method),false);
    assert.equal(apiAllowed('/api/v1/mobile-local/plugin-inspections',method),false);
    assert.equal(apiAllowed('/api/v1/mobile-local/automation-status',method),false);
  }
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-registration-gateway-'));
  const server=createWebDevServer({publicRoot:directory});
  await listen(server);
  try {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/mobile-local/execution',
      {method:'POST',headers:{Authorization:'Device fixture'},body:'{}'});
    assert.equal(response.status,403);
    const inspection = await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/mobile-local/plugin-inspections',
      {headers:{Authorization:'Device fixture'}});
    assert.equal(inspection.status,403);
    const automation = await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/mobile-local/automation-status',
      {headers:{Authorization:'Device fixture'}});
    assert.equal(automation.status,403);
  } finally {await close(server);fs.rmSync(directory,{recursive:true,force:true});}
});


test('email authentication forwards only exact device-authenticated PC routes', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  for (const route of ['policy', 'me', 'me/privacy', 'me/legal-status', 'email-challenges/0123-abcd']) {
    assert.equal(apiAllowed('/api/v1/client-auth/' + route, 'GET'), true);
    assert.equal(apiAllowed('/api/v1/client-auth/' + route, 'DELETE'), false);
    assert.equal(apiAllowed('/api/v1/client-auth/' + route, 'POST'), false);
  }
  for (const route of ['login', 'logout', 'login/password', 'login/email-code', 'email-challenges', 'register', 'password/reset',
    'me/legal-response', 'me/email-challenges', 'me/verification', 'me/deletion']) {
    assert.equal(apiAllowed('/api/v1/client-auth/' + route, 'POST'), true);
    assert.equal(apiAllowed('/api/v1/client-auth/' + route, 'GET'), false);
  }
  for (const route of ['login/admin', 'policy/override', 'register/admin', 'email-challenges/abc/delete', 'password/reset/extra',
    'me/admin', 'me/privacy/extra', 'me/deletion/extra']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) assert.equal(apiAllowed('/api/v1/client-auth/' + route, method), false);
  }
});

test('automation consumption exposes only authenticated business protocol paths and methods', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  for (const route of ['inbox', 'run-1/claim', 'run-1/state']) {
    assert.equal(apiAllowed('/api/v1/automation-conversations/'+route, 'POST'), true);
    for (const method of ['GET','PUT','DELETE']) assert.equal(apiAllowed('/api/v1/automation-conversations/'+route, method), false);
  }
  for (const route of ['admin', 'run-1/delete', '../claim', 'run-1/claim/extra']) {
    assert.equal(apiAllowed('/api/v1/automation-conversations/'+route, 'POST'), false);
  }
});

test('automation results permit only a read of the canonical run receipt', () => {
  const {apiAllowed} = require('./web-dev-server.cjs');
  const route = '/api/v1/conversation-handoffs/automation-d2e8f9dd-2ad3-479a-b5e5-14e3133e709c';
  assert.equal(apiAllowed(route, 'GET'), true);
  for (const method of ['POST','PUT','PATCH','DELETE']) assert.equal(apiAllowed(route, method), false);
  for (const suffix of ['', '../other', 'other', 'd2e8f9dd-2ad3-479a-b5e5-14e3133e709c/admin']) {
    assert.equal(apiAllowed('/api/v1/conversation-handoffs/automation-'+suffix, 'GET'), false);
  }
});
