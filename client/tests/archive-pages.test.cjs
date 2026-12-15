'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create } = require('../main/conversation/native-transcript-pages.cjs');
function fixture(t, records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.jsonl');
  fs.writeFileSync(file, records.join('\n'));
  const read = create();
  return (options = {}, guard) => read(file, options, guard);
}
const row = content => JSON.stringify({ type: 'message', message: { role: 'user', content } });

test('keep valid archive messages around null records and blocks', async t => {
  const read = fixture(t, ['null', row([null, { type: 'text', text: 'kept' }])]);
  const page = await read();
  assert.equal(page.items[0].text, 'kept');
  assert.equal(page.items[0].hasNonTextContent, true);
});

test('preserve the first message in UTF-8 BOM archives', async t => {
  const read = fixture(t, ['\ufeff' + row('first'), row('second')]);
  assert.equal((await read({ limit: 1 })).items[0].text, 'first');
  assert.equal((await read({ offset: 1 })).items[0].text, 'second');
});

test('enforce the archive line limit before joining the last fragment', async t => {
  const read = fixture(t, [' '.repeat(8 * 1024 * 1024) + row('oversize'), row('next')]);
  await assert.rejects(read(), /单行过大/);
});

test('checkpoint skipped messages during direct page jumps', async t => {
  const read = fixture(t, Array.from({ length: 600 }, (_, i) => row(String(i))));
  await read({ offset: 500, limit: 1 });
  const starts = [], open = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    starts.push(options.start);
    return open(file, options);
  });
  assert.equal((await read({ offset: 260, limit: 1 })).items[0].text, '260');
  assert.ok(starts[0] > 0);
});

test('check cancellation across archive metadata reads', async t => {
  const read = fixture(t, [row('text')]);
  let calls = 0;
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async file => { calls++; return stat(file); });
  await assert.rejects(read({}, () => { if (calls === 2) throw Error('cancelled'); }), /cancelled/);
  calls = 0;
  await assert.rejects(read({}, () => { throw Error('stopped'); }), /stopped/);
  assert.equal(calls, 1);
});
