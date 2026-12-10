'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const {createWebDevServer} = require('./web-dev-server.cjs');
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));

test('offline local Hub gives a readable JSON error and recovers without reloading the gateway', async () => {
  const upstream = http.createServer((_request, response) => {
    response.writeHead(200, {'Content-Type': 'application/json'});
    response.end(JSON.stringify({ready: true}));
  });
  await listen(upstream);
  const port = upstream.address().port;
  await close(upstream);
  const server = createWebDevServer({publicRoot: path.join(__dirname, '../web'),
    upstreamOrigin: 'http://127.0.0.1:' + port});
  await listen(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(base + '/api/v1/client-auth/login', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
    });
    assert.equal(response.status, 502);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.detail.code, 'HUB_UNAVAILABLE');
    assert.match(body.detail.message, /本机测试后台暂时不可用/);
    assert.match(body.detail.message, /无需重设密码/);
    await listen(upstream, port);
    const recovered = await fetch(base + '/readyz');
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), {ready: true});
  } finally {
    await close(server);
    if (upstream.listening) await close(upstream);
  }
});
