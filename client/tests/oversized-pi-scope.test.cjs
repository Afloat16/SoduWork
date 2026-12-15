'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { create } = require('../main/conversation/oversized-pi-pages.cjs');
const quality = require('../main/conversation/goal-quality');

const message = (role, content) => ({ type: 'message', message: { role, content } });
const custom = (customType, data) => ({ type: 'custom', customType, data });
const scope = scope => custom('soduwork.message.scope', { scope, schemaVersion: 1 });
const final = () => custom('soduwork.goal.final', { structured: { summary: 'Delivery' }, rendered: 'Published result', at: 1870000000000 });

async function preview(t, rows) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oversized-goal-history-')), id = 'goal-session';
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'pi-agent', 'sessions');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  await fs.writeFile(file, [{ type: 'session', id }, ...rows].map(row => JSON.stringify(row)).join('\n'));
  return create({ app: { getPath: () => root }, session: { historyEntry: () => ({ ok: true, entry: { id, path: file } }) }, id, guard() {} });
}

test('sparse page replay retains goal scope and publishes only the validated delivery', async t => {
  const rows = Array.from({ length: 64 }, (_, i) => message('user', 'Before ' + i));
  rows.push(scope('goal-execution'), message('user', 'Original request'),
    message('assistant', 'Private execution'), scope('goal-review'), message('assistant', 'Private review'),
    custom('soduwork.goal.final', { rendered: 'Unvalidated final' }), scope('goal-final'), final(),
    scope('normal'), message('user', 'Follow up'), message('assistant', 'Normal reply'));
  for (let i = 0; i < 2050; i++) rows.push(message('assistant', 'After ' + i));
  const read = await preview(t, rows);
  const page = await read(4, 68);
  assert.equal(page.total, 2118);
  assert.deepEqual(page.items.map(item => item.text), ['Original request', 'Published result', 'Follow up', 'Normal reply']);
  assert.equal(page.items[1].completedAt, 1870000000000);
});

test('a legacy internal goal and the last pre-audit draft do not expose assistant work', async t => {
  const legacy = await preview(t, [custom('soduwork.goal', { intent: 'goal', goal: 'Build a website' }),
    message('user', 'Build a website'), message('assistant', 'Internal work'), final(), message('user', 'Thanks'),
    message('assistant', 'You are welcome')]);
  assert.deepEqual((await legacy(10)).items.map(item => item.text), ['Build a website', 'Published result', 'Thanks', 'You are welcome']);
  const audit = await preview(t, [message('user', 'Request'), message('assistant', 'Preliminary answer'),
    scope('goal-review'), message('assistant', 'Internal review'), final()]);
  assert.deepEqual((await audit(10)).items.map(item => item.text), ['Request', 'Published result']);
});

test('legacy internal prompts set the scope of the following response and normal follow-ups clear it', async t => {
  const read = await preview(t, [message('user', 'Request'), message('user', quality.IMPLEMENT_MARKER + 'x'.repeat(310000)),
    message('assistant', 'Private implementation'), message('user', quality.normalPrompt('Visible follow-up')),
    message('user', '<soduwork-internal-loop-cycle>' + 'z'.repeat(310000) + '</soduwork-internal-loop-cycle>'),
    message('assistant', 'Private cycle response'), message('user', quality.normalPrompt('Another follow-up')),
    message('assistant', 'Visible response')]);
  assert.deepEqual((await read(10)).items.map(item => item.text), ['Request', 'Visible follow-up', 'Another follow-up', 'Visible response']);
});

test('a clipped ordinary follow-up keeps its own prose, including literal tag names, and hides its model wrapper', async t => {
  const text = 'Please review our <soduwork-example> XML tag. ' + 'x'.repeat(300000);
  const read = await preview(t, [message('user', quality.normalPrompt(text))]);
  const shown = (await read(1)).items[0].text;
  assert.ok(shown.startsWith(text.slice(0, 1000)));
  assert.match(shown, /保留在本机原档案/);
  assert.doesNotMatch(shown, /soduwork-normal-followup|soduwork-user-message|此前的目标模式/);
});
