'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { create, readEntries } = require('../main/conversation/oversized-pi-pages.cjs');

const id = 'ordinary', header = { id, type: 'session' };
const message = (role, content, extra = {}) => ({ type: 'message', message: { role, content, ...extra } });
async function archive(t, rows, guard = () => {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oversized-pi-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'pi-agent', 'sessions', 'workspace');
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, id + '.jsonl');
  const text = rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\r\n');
  await fs.writeFile(file, text);
  const app = { getPath: () => root };
  const open = (spelling = file) => create({ app, id, guard, session: {
    historyEntry: () => ({ ok: true, entry: { id, path: spelling } }),
  } });
  return { open, file, text, root };
}

test('a different case spelling of the same native file can open and page its history', async t => {
  const f = await archive(t, [header, message('user', 'saved')]);
  const alternate = path.join(path.dirname(f.file), path.basename(f.file).toUpperCase());
  try { await fs.stat(alternate); }
  catch (error) {
    if (error.code === 'ENOENT') return t.skip('This filesystem treats case variants as different paths');
    throw error;
  }
  const view = await f.open(alternate);
  assert.equal((await view(1)).items[0].text, 'saved');
});

test('changing a trusted profile alias to a junction at the archive root invalidates an open view', async t => {
  const f = await archive(t, [header, message('user', 'saved')]);
  const alias = path.join(f.root, 'profile-alias');
  await fs.symlink(f.root, alias, 'junction');
  const spelling = path.join(alias, path.relative(f.root, f.file));
  const view = await f.open(spelling);
  assert.equal((await view(1)).items[0].text, 'saved');
  await fs.unlink(alias);
  await fs.mkdir(alias);
  await fs.symlink(path.join(f.root, 'pi-agent'), path.join(alias, 'pi-agent'), 'junction');
  assert.equal(await fs.realpath(spelling), await fs.realpath(f.file));
  assert.throws(view.assertCurrent, { code: 'NATIVE_HISTORY_CHANGED' });
});

test('indexed windows preserve text, clocks and indexes across non-text lines and cache eviction', async t => {
  const rows = [header, message('toolResult', 'private-tool-result'), message('user', 'first', {
    timestamp: 1800000000000, submissionId: 'first-id' })];
  for (let i = 1; i < 2100; i++) rows.push(message('assistant', [{ type: 'text', text: 'answer ' + i }]));
  rows.push(message('user', [{ type: 'text', text: 'visible ask' }, { type: 'image', data: 'A'.repeat(2 * 1024 * 1024) }]));
  const { open, file, text } = await archive(t, rows);
  const view = await open();
  const first = await view(2, 2), last = await view(2);
  assert.equal(first.start, 0);
  assert.deepEqual(first.items.map(x => x.text), ['first', 'answer 1']);
  assert.equal(first.items[0].sentAt, 1800000000000);
  assert.equal(first.items[0].submissionId, 'first-id');
  const early = await view(3, 90);
  assert.equal(early.start, 87);
  assert.equal(early.userIndex, 0);
  assert.equal(early.userSubmissionId, 'first-id');
  assert.equal(last.start, 2099);
  assert.equal(last.total, 2101);
  assert.deepEqual(last.items.map(x => x.text), ['answer 2099', 'visible ask']);
  assert.equal((await view(1, 2100)).nextIsUser, true);
  assert.equal(await fs.readFile(file, 'utf8'), text);
});

test('a giant text value is marked, subsequent text rendered, private connector context filtered', async t => {
  const { open } = await archive(t, [header, message('user', 'a'.repeat(500000)),
    message('assistant', 'after'), message('user', require('../main/pi-session/connector-context.cjs').augment('hello', 'private'))]);
  const page = await (await open())(100);
  assert.match(page.items[0].text, /保留在本机原档案/);
  assert.deepEqual(page.items.slice(1).map(x => x.text), ['after', 'hello']);
});

test('owner and task metadata anywhere in the file are checked before a window exists', async t => {
  const owner = 'a'.repeat(32);
  const foreign = await archive(t, [header, message('user', 'private'), {
    type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner } }],
  evidence => { if (evidence?.historyNativeOwners?.includes(owner)) throw Error('owner changed'); });
  await assert.rejects(foreign.open, /owner changed/);
  const malformed = [
    { type: 'custom', customType: 'soduwork.task.binding', data: { taskId: 'private' } },
    { type: 'custom', customType: 'soduwork.work-entry', data: { version: 2, owner } },
    { type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner: null } },
    { type: 'custom', customType: 'unknown', data: 'x'.repeat(70000) },
    // Verify escapes even after the value exceeds the projection budget.
    '{"type":"message","message":{"role":"user","content":"' + 'a'.repeat(70000) + '\\x"}}',
  ];
  for (const entry of malformed) await assert.rejects((await archive(t, [header, message('user', 'first'), entry])).open);
});

test('reader rejects a mismatched header or a changed generation on a cached tail', async t => {
  await assert.rejects((await archive(t, [{ ...header, id: 'another' }, message('user', 'X')])).open);
  const { open, file } = await archive(t, [header, message('user', 'first')]);
  const view = await open();
  await fs.appendFile(file, '\n' + JSON.stringify(message('assistant', 'new')));
  assert.throws(view.assertCurrent, { code: 'NATIVE_HISTORY_CHANGED' });
  await assert.rejects(() => view(1), { code: 'NATIVE_HISTORY_CHANGED' });
});

test('streamed JSONL preserves byte offsets and rejects truncated authority values', async t => {
  const large = 'A'.repeat(65535);
  const { file } = await archive(t, [header, message('user', [{ type: 'image', data: large }, { type: 'text', text: '界' }]),
    { type: 'custom', customType: 'soduwork.access.policy', data: { key: large } }]);
  const fd = await fs.open(file);
  try {
    const rows = [];
    await assert.rejects(async () => { for await (const row of readEntries(fd)) rows.push(row); });
    assert.equal(rows.length, 2);
    assert.equal(rows[1].offset, Buffer.byteLength(JSON.stringify(header)) + 2);
    assert.equal(rows[1].entry.message.content[0].data, null);
    assert.equal(rows[1].entry.message.content[1].text, '界');
  } finally { await fd.close(); }
});

test('long ordinary prose is intact and cut prefixes hide incomplete model-only envelopes', async t => {
  const whole = '述'.repeat(64000), secret = 'private-material'.repeat(22000);
  const owner = 'b'.repeat(32);
  const large = await archive(t, [header, message('assistant', whole), message('user',
    'public prefix<soduwork-material-context>' + secret + '</soduwork-material-context>'),
  message('assistant', [{ type: 'image', data: 'A'.repeat(300000) },
    { type: 'image', data: 'A'.repeat(300000) }, { type: 'image', data: 'A'.repeat(300000) },
    { type: 'image', data: 'A'.repeat(300000) }, { type: 'text', text: 'visible after images' }]),
  { type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner } }]);
  const view = await large.open(), page = await view(3);
  assert.equal(page.items[0].text, whole);
  assert.match(page.items[1].text, /^public prefix/);
  assert.doesNotMatch(page.items[1].text, /private-material/);
  assert.equal(page.items[2].text, 'visible after images');
  if (view.reusableOnDisk) {
    assert.throws(() => view.rebind(row => {
      if (row?.historyNativeOwners?.includes(owner)) throw Error('foreign actor');
    }, { id, path: large.file }), /foreign actor/);
    let active = true;
    const again = view.rebind(() => { if (!active) throw Error('logged out'); }, { id, path: large.file });
    active = false;
    await assert.rejects(() => again(1), /logged out/);
    assert.equal((await view(1)).items[0].text, 'visible after images');
  }
});

test('invalid UTF-8 fails with an archive error even inside a giant string', async t => {
  const f = await archive(t, [header]);
  await fs.appendFile(f.file, Buffer.concat([Buffer.from('\n{"type":"message","message":{"role":"user","content":"'),
    Buffer.alloc(100000, 65), Buffer.from([255]), Buffer.from('"}}')]));
  await assert.rejects(f.open, { code: 'NATIVE_HISTORY_UNAVAILABLE' });
});

test('medium strings in a wide tool result do not exhaust the JSON structure budget or hide its trailing metadata', async t => {
  const blocks = Array.from({ length: 100 }, () => ({ type: 'text', text: 't'.repeat(16 * 1024) }));
  const { open, file } = await archive(t, [header, message('user', 'before'),
    message('toolResult', blocks), message('assistant', 'after')]);
  const fd = await fs.open(file);
  try {
    const roles = [];
    for await (const { entry } of readEntries(fd)) if (entry.type === 'message') roles.push(entry.message.role);
    assert.deepEqual(roles, ['user', 'toolResult', 'assistant']);
  } finally { await fd.close(); }
  assert.deepEqual((await (await open())(10)).items.map(item => item.text), ['before', 'after']);

  // The whole record is parsed, including late metadata after large display-like fields.
  const disguised = { message: { role: 'toolResult', content: blocks }, type: 'custom',
    customType: 'soduwork.work-entry', data: { version: 1, owner: 'b'.repeat(32) } };
  await assert.rejects((await archive(t, [header, message('user', 'private'), disguised])).open,
    { code: 'NATIVE_HISTORY_UNAVAILABLE' });
});

test('uncached reads verify all original bytes when the filesystem cannot distinguish same-size writes', async t => {
  const rows = [header, ...Array.from({ length: 2200 }, (_, i) => message('user', 'visible ' + i)),
    { type: 'custom', customType: 'soduwork.work-entry', data: { version: 1, owner: 'a'.repeat(32) } }];
  const f = await archive(t, rows);
  const native = require('node:fs'), lstat = native.lstatSync, open = fs.open.bind(fs);
  function coarse(stat) {
    if (typeof stat.ctimeNs === 'bigint') { stat.ctimeNs = 1000000n; stat.mtimeNs = 1000000n; }
    return stat;
  }
  t.mock.method(native, 'lstatSync', (...args) => coarse(lstat(...args)));
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args), stat = handle.stat.bind(handle);
    handle.stat = async options => coarse(await stat(options));
    return handle;
  });
  const view = await f.open();
  assert.equal(view.reusableOnDisk, false);
  assert.equal((await view(1, 75)).items[0].text, 'visible 74');
  // Only the owner at EOF changes. The requested page, inode, length and
  // simulated physical timestamps still match the successfully opened source.
  await fs.writeFile(f.file, f.text.replace('a'.repeat(32), 'b'.repeat(32)));
  assert.doesNotThrow(view.assertCurrent);
  await assert.rejects(() => view(1, 75), { code: 'NATIVE_HISTORY_CHANGED' });
});

test('wide structured tool payloads retain adjacent messages and verify their final discriminators', async t => {
  const blocks = JSON.stringify(Array.from({ length: 40000 }, () => ({ type: 'text', text: 'short search row' })));
  // The reader reaches its structural budget before seeing either discriminator.
  const tool = '{"message":{"content":' + blocks + ',"role":"toolResult"},"type":"message"}';
  const custom = '{"data":{"event":{"result":{"content":' + blocks + '},"sourceAgent":{"agentId":"qwen"}}},"type":"custom","customType":"soduwork.task.tool"}';
  const f = await archive(t, [header, message('user', 'before'), tool, custom, message('assistant', 'after')]);
  const fd = await fs.open(f.file);
  try {
    const rows = [];
    for await (const row of readEntries(fd)) rows.push(row.entry.type);
    assert.deepEqual(rows, ['session', 'message', 'message', 'custom', 'message']);
  } finally { await fd.close(); }
  const stat = await fs.stat(f.file);
  const summary = await require('../main/pi-session/archive-history').readSummary(f.file,
    { ...stat, size: require('../main/conversation/device-history-native.cjs').MAX_BYTES + 1 }, row => row);
  assert.equal(summary.firstMessage, 'before');
  assert.equal(summary.messageCount, 3);
  assert.deepEqual(summary.usedHarnesses, ['pi', 'qwen']);
  assert.deepEqual((await (await f.open())(10)).items.map(item => item.text), ['before', 'after']);

  const changedType = tool.slice(0, -1) + ',"type":"custom","customType":"soduwork.work-entry","data":{"version":1,"owner":"another"}}';
  const changedRole = tool.replace('"role":"toolResult"', '"role":"toolResult","role":"user"');
  const changedCustom = custom.slice(0, -1) + ',"customType":"soduwork.task.binding","data":{"taskId":"private"}}';
  const malformed = tool.replace('"type":"text"', '"type" "text"');
  for (const row of [changedType, changedRole, changedCustom, malformed]) {
    const bad = await archive(t, [header, message('user', 'private'), row]);
    await assert.rejects(bad.open, { code: 'NATIVE_HISTORY_UNAVAILABLE' });
  }
});
