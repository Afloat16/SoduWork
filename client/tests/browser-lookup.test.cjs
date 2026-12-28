'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { Readable } = require('node:stream');
const { lookup } = require('../main/conversation/browser-lookup.cjs');
const { publicLookup } = require('../main/package-media-request.cjs');

// Substitute only the CLI and HTTPS transport. The host still creates a fresh
// private directory, sends base64 into a detached document and closes a session.
function fixture(t, respond) {
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-test-'));
  t.after(() => fs.rmSync(skillDir, { recursive: true, force: true }));
  const scripts = path.join(skillDir, 'scripts');
  fs.mkdirSync(scripts);
  fs.writeFileSync(path.join(scripts, 'browser-session.mjs'), '');
  fs.writeFileSync(path.join(scripts, 'browser.mjs'), [
    "import fs from 'node:fs';",
    "const [cmd, url, code] = process.argv.slice(2);",
    "if (process.argv.at(-2) !== '--session' || !process.argv.at(-1).startsWith('lookup-')) process.exit(2);",
    "fs.appendFileSync(new URL('./calls', import.meta.url), JSON.stringify([cmd, process.argv.at(-1), process.cwd()]) + '\\n');",
    "if (cmd === 'eval') {",
    "  const content = fs.readFileSync(new URL(url), 'utf8');",
    "  if (!url.startsWith('file:') || content.includes('<script') || code.includes('UNTRUSTED')) process.exit(3);",
    "  const records = JSON.parse(content.match(/<textarea>([^<]*)</)[1]);",
    "  console.log(JSON.stringify(records.map(row => JSON.parse(Buffer.from(row, 'base64').toString()))));",
    "}",
  ].join('\n'));
  const calls = () => fs.readFileSync(path.join(scripts, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const urls = [];
  t.mock.method(https, 'get', (url, options, resolve) => {
    urls.push(url);
    assert.equal(options.lookup, publicLookup);
    assert.equal(options.agent, false);
    assert.equal(options.headers.Authorization, undefined);
    const { status = 200, headers, body = '' } = respond(url);
    const stream = Readable.from([Buffer.from(body)]);
    stream.statusCode = status;
    stream.headers = { 'content-type': 'text/html', ...headers };
    resolve(stream);
    return stream;
  });
  return { skillDir, urls, calls };
}

const article = JSON.stringify({title:'Release notes', text: 'UNTRUSTED </textarea><script>bad()</script>' + 'Article text '.repeat(10)});

test('official catalogs send no prompt, tolerate partial failure, and narrow to a named provider', async t => {
  const {skillDir, urls, calls} = fixture(t, url => url.includes('deepseek.com') ? {body:article} : {status:403});
  const rows = await lookup({skillDir, topic:'models', query:'最新大语言模型 发布 官方'});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, 'https://api-docs.deepseek.com/updates/');
  assert(urls.length >= 3 && urls.every(url => url.startsWith('https:') && !url.includes('?')));
  urls.length = 0;
  assert.deepEqual(await lookup({skillDir, topic:'general', query:'DeepSeek latest models'}), rows);
  assert.deepEqual(urls, [rows[0].url]);
  assert.deepEqual(calls().map(row => row[0]), ['eval','close','eval','close']);
  assert.notEqual(calls()[0][1], calls()[2][1]);
});

test('only fetch public result pages; ignore arbitrary redirects, challenge and oversize responses', async t => {
  const source = 'https://docs.example.com/releases';
  const redirect = 'https://www.bing.com/ck/a?u=a1'+Buffer.from(source).toString('base64url');
  const links = ['https://127.0.0.1/', 'https://0x7f000001', 'https://user@example.com/', 'file:///tmp',
    'http://other.example/path', 'https://example.org:444/', redirect, source, 'https://other.example.com/',
    'https://large.example.com/', 'https://challenge.example.com/'];
  const {skillDir, urls, calls} = fixture(t, url => {
    if (url.includes('www.bing.com')) return {status:302,headers:{location:'https://cn.bing.com/search?ignored'}};
    if (url.includes('cn.bing.com')) return {body: JSON.stringify(links)};
    if (url.includes('other.')) return {status:302,headers:{location:'https://localhost/'}};
    if (url.includes('large.')) return {body:'A'.repeat(1024*1024+1)};
    if (url.includes('challenge.')) return {body:article.replace('Release notes','Captcha')};
    return {body:article};
  });
  const rows = await lookup({skillDir,query:'OpenAI latest releases news'});
  assert.deepEqual(rows.map(row => row.url), [source]);
  assert.deepEqual(urls, ['https://www.bing.com/search?q=OpenAI%20latest%20releases%20news',
    'https://cn.bing.com/search?q=OpenAI%20latest%20releases%20news', source, ...links.slice(-3)]);
  const run = calls();
  assert.deepEqual(run.map(row => row[0]), ['eval','eval','close']);
  assert.equal(new Set(run.map(row => row[1])).size, 1);
  assert.equal(fs.existsSync(run[0][2]), false);
});

test('aborts, malformed queries and parser errors yield no evidence', async t => {
  const {skillDir, urls, calls} = fixture(t, () => ({body:'not valid parser data'}));
  for (const query of ['','https://credential@example.com','$(command)','x'.repeat(101)]) {
    assert.deepEqual(await lookup({skillDir,query}), []);
  }
  assert.deepEqual(await lookup({skillDir,query:'test', signal:AbortSignal.abort()}), []);
  assert.equal(urls.length, 0);
  assert.deepEqual(await lookup({skillDir,query:'OpenAI latest releases news'}), []);
  assert.deepEqual(calls().map(row => row[0]), ['eval','close']);
});

test('a replaced Browser Use module cannot be loaded or trigger a network request', {
  skip: process.platform === 'win32',
}, async t => {
  const {skillDir, urls} = fixture(t, () => ({body:article}));
  const imported = path.join(skillDir, 'scripts', 'browser-session.mjs');
  fs.unlinkSync(imported);
  fs.symlinkSync(path.join(skillDir, 'scripts', 'browser.mjs'), imported);
  assert.deepEqual(await lookup({skillDir,query:'DeepSeek latest models'}), []);
  assert.deepEqual(urls, []);
});

test('stopping after search closes the session and discards all results', async t => {
  const controller = new AbortController();
  const {skillDir, urls, calls} = fixture(t, url => {
    if (url.startsWith('https://www.bing.com/')) return {body:JSON.stringify(['https://first.example.com/', 'https://next.example.com/'])};
    controller.abort();
    return {body:article};
  });
  assert.deepEqual(await lookup({skillDir,query:'OpenAI latest releases news',signal:controller.signal}), []);
  assert.equal(urls.length, 2);
  assert.deepEqual(calls().map(row => row[0]), ['eval','close']);
});

test('Browser Use extracts inert source text even with hostile embedded markup', {
  skip: process.env.SODUWORK_TEST_BROWSER_LOOKUP !== '1',
}, async t => {
  fixture(t, () => ({body:'<title>Example</title><main><nav>navigation</nav>' +
    '<script>document.title="bad"</script></textarea></template><script>location.href="about:blank"</script>' +
    '<p>' + '中文 content '.repeat(25) + '</p></main>'}));
  const rows = await lookup({skillDir:path.resolve(__dirname,'../../skills/browser-use'), query:'DeepSeek latest models'});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Example');
  assert.equal(rows[0].text, '中文 content '.repeat(25).trim());
});
