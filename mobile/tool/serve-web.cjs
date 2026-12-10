'use strict';

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { createStaticHandler, latestCandidate } = require('./web-static.cjs');
const port = Number(process.argv[2] || 18889);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid port');
const viewMode = process.argv[3] || 'preview';
if (!['preview', 'app'].includes(viewMode)) throw Error('Invalid view mode');
const candidate = latestCandidate(path.resolve(__dirname, '../build/web-preview'),
  viewMode === 'preview' ? 'lib/preview_main.dart' : 'lib/main.dart');
const metadata = JSON.parse(fs.readFileSync(path.join(candidate.publicRoot, '../candidate.json'), 'utf8'));
const server = http.createServer(createStaticHandler(candidate.publicRoot));
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({
  url: 'http://127.0.0.1:' + port + '/mobile-preview/', candidate: candidate.name,
  entryTarget: metadata.entryTarget || 'lib/main.dart', mode: metadata.hub,
})));
