'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { create } = require('../main/conversation/local-fork-store.cjs');

function setup(t) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'local-fork-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = () => {
    const store = create(root);
    stores.push(store);
    return store;
  };
  const store = open();
  const source = { parent: 'old', through: 1, turns: [['one', 'two']], directory: null };
  const token = require('node:crypto').randomUUID();
  const draft = store.confirm('alice', token, source);
  return { store, open, source, token, draft, root };
}

test('committed draft survives restart and confirmation replay without sharing it with Bob', t => {
  const { store, open, token, draft, source } = setup(t);
  const saved = store.edit('alice', draft.id, draft.version, 'unfinished');
  assert.throws(() => store.edit('alice', draft.id, draft.version, 'late'));
  const another = open();
  assert.equal(another.confirm('alice', token, source).id, draft.id);
  assert.deepEqual(another.get('alice', draft.id), saved);
  const [recent] = another.list('alice');
  assert.equal(recent.version, saved.version);
  assert.ok(recent.updated > 0);
  assert.doesNotMatch(JSON.stringify(recent), /unfinished/);
  assert.deepEqual(another.list('bob'), []);
  assert.throws(() => another.get('bob', draft.id));
  assert.throws(() => another.confirm('bob', token, source));
  assert.throws(() => another.confirm('alice', token, { ...source, through: 3 }));
});

test('only one first-send intent can own a draft or bind a session', t => {
  const { store, open, draft } = setup(t);
  const other = open();
  store.reserve('alice', draft.id, 'first');
  assert.throws(() => other.reserve('alice', draft.id, 'second'));
  assert.throws(() => other.remove('alice', draft.id));
  store.bind('alice', draft.id, 'first', 'new');
  assert.throws(() => other.bind('alice', draft.id, 'first', 'another'));
  assert.deepEqual(other.list('alice'), []);
  assert.equal(other.child('alice', 'new').id, draft.id);
  assert.throws(() => other.child('bob', 'new'));
  assert.equal(other.child('alice', 'old'), null);
});

test('only discarding the owning failed intent frees an unbound draft', t => {
  const { store, draft } = setup(t);
  store.reserve('alice', draft.id, 'first');
  store.release('alice', draft.id, 'another');
  assert.deepEqual(store.list('alice'), []);
  store.release('alice', draft.id, 'first');
  assert.equal(store.list('alice')[0].id, draft.id);
});

test('a branch has an independent summary, ignores duplicate notifications and honors erasure', t => {
  const { store, draft } = setup(t);
  store.reserve('alice', draft.id, 'first');
  store.bind('alice', draft.id, 'first', 'B');
  const work = { goal: 'new question', result: 'done' };
  assert.equal(store.summarize('alice', 'old', work), false);
  assert.equal(store.summarize('alice', 'B', work), true);
  assert.equal(store.summarize('alice', 'B', work), false);
  assert.equal(store.summarize('alice', 'B', { ...work, result: 'v2' }), true);
  assert.deepEqual(store.summaries('bob'), []);
  assert.equal(store.summaries('alice').length, 1);
  assert.equal(store.summaries('alice')[0].result, 'v2');
  store.forget('alice', 'B');
  assert.equal(store.summarize('alice', 'B', work), false);
  assert.deepEqual(store.summaries('alice'), []);
  store.erase('B');
  assert.throws(() => store.child('alice', 'B'));
});

test('ordinary learning retains 50 summaries and manual notes during independent branch churn', t => {
  const { store, open, source, root } = setup(t);
  const { reconcile } = require('../main/conversation/personal-learning');
  const write = (file, content) => fs.writeFileSync(file, content);
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const snapshot = () => [read('personal.md'), read('.personal-learning.json')];
  write(path.join(root, 'personal.md'), '# Personal notes\nAlways verify the source.\n');
  const update = index => reconcile({ root, write, key: 'original-' + index, digest: {
    completed: true, fields: { goal: 'Request ' + index, outcomes: 'Result ' + index } } });
  const count = () => (read('personal.md').match(/<!-- soduwork-work-memory:/g) || []).length;
  for (let n = 0; n < 49; n++) update(n);
  assert.equal(count(), 49);
  update(49);
  assert.equal(count(), 50);
  const original = snapshot();
  const branches = process.env.SODUWORK_FORK_STRESS === '1' ? 1000 : 60;
  for (let n = 1; n <= branches; n++) {
    const child = 'child-' + n;
    const draft = store.confirm('alice', child, source);
    store.reserve('alice', draft.id, child);
    store.bind('alice', draft.id, child, child);
    store.summarize('alice', child, { goal: 'Independent ' + n, result: 'Finished ' + n });
    if (n === 1 || n === 60 || n === branches) assert.deepEqual(snapshot(), original);
  }
  const restored = open();
  assert.equal(restored.summaries('alice', branches - 20).length, 20);
  assert.deepEqual(restored.summaries('bob'), []);
  reconcile({ root, write, backfill: true });
  assert.equal(read('personal.md'), original[0]);
  update(50);
  assert.equal(count(), 50);
  assert.match(read('personal.md'), /Always verify the source/);
  assert.match(read('personal.md'), /Request 50\b/);
  assert.doesNotMatch(read('personal.md'), /Independent/);
});

test('forgetting drafts wipes their text and blocks late create and edit', t => {
  const { store, draft, source, token } = setup(t);
  store.remove('alice', draft.id);
  assert.throws(() => store.confirm('alice', token, source));
  assert.throws(() => store.edit('alice', draft.id, draft.version, 'unfinished'));
  assert.deepEqual(store.list('alice'), []);
});

test('clearing summaries also blocks late callbacks from old drafts but keeps new sources and other owners', t => {
  const { store, open, draft, source } = setup(t);
  const other = open(), work = { goal: 'draft', result: 'finished' };
  function bind(owner, item, id) {
    store.reserve(owner, item.id, id);
    store.bind(owner, item.id, id, id);
    return store.summarize(owner, id, work);
  }
  const add = owner => store.confirm(owner, require('node:crypto').randomUUID(), source);
  const pending = add('alice');
  assert.ok(bind('alice', draft, 'saved'));
  assert.ok(bind('bob', add('bob'), 'independent'));
  other.forgetAll('alice');
  assert.equal(store.summarize('alice', 'saved', work), false);
  assert.equal(bind('alice', pending, 'late'), false);
  assert.equal(store.summaries('alice').length, 0);
  assert.equal(store.summaries('bob').length, 1);
  assert.ok(bind('alice', add('alice'), 'new'));
  assert.equal(store.summaries('alice')[0].child, 'new');
});

test('a note must originate from the exact reviewed version and a valid stored checksum', t => {
  const { store, root, draft } = setup(t);
  store.reserve('alice', draft.id, 'one');
  store.bind('alice', draft.id, 'one', 'B');
  t.mock.method(Date, 'now', () => 1);
  const submit = result => store.summarize('alice', 'B', { goal: 'case', result });
  submit('first');
  const version = store.summaries('alice')[0].updated;
  submit('second');
  assert.throws(() => store.note('alice', 'B', version));
  const current = store.summaries('alice')[0].updated;
  assert.match(store.note('alice', 'B', current), /second/);
  const db = new (require('node:sqlite').DatabaseSync)(path.join(root, 'local-chat-forks.sqlite'));
  db.exec("UPDATE fork_summaries SET content='{}'");
  db.close();
  assert.throws(() => store.note('alice', 'B', current));
  assert.throws(() => store.summaries('alice'));
});

test('fork names increment across siblings, descendants and windows without touching unrelated titles', t => {
  const {store,open,source} = setup(t);
  const other = open();
  const title = '汇总未完成的 Issue 和 PR 工作';
  const from = { ...source, baseTitle: title, root: 'work' };
  const second = store.confirm('alice','second',from);
  assert.equal(second.title, title+' (2)');
  assert.equal(other.confirm('alice','second',from).title,second.title);
  assert.equal(other.confirm('alice','third',{...from,parent:'child'}).title,title+' (3)');
  assert.equal(store.confirm('alice','fourth',from).title,title+' (4)');
  assert.equal(other.confirm('bob','other',from).title,title+' (2)');
  assert.equal(other.confirm('alice','separate',{...from,root:'other'}).title,title+' (2)');
  assert.equal(other.confirm('alice','renamed',{...from,baseTitle:'Plan (2026)'}).title,'Plan (2026) (2)');
  const long = store.confirm('alice','long',{...from,baseTitle:'🎨'.repeat(120)});
  assert.equal(Array.from(long.title).length,120);
  assert.ok(long.title.endsWith(' (2)'));
  store.edit('alice',second.id,0,'unfinished');
  assert.equal(other.list('alice').find(r=>r.id===second.id).forkTitle,second.title);
  assert.throws(()=>other.confirm('alice','second',{...from,baseTitle:'different'}));
});

for (const order of [['B','C'], ['C','B']]) {
  test('independent snapshots survive three-level deletion in order ' + order.join(', '), t => {
    const {store,open,source} = setup(t);
    const owner = 'alice';
    function child(id, parent, turns) {
      const row = store.confirm(owner, 'token-'+id, {
        ...source, parent, turns, root: 'A', baseTitle: 'History',
      });
      store.reserve(owner,row.id,id);
      store.bind(owner,row.id,id,id);
      return row;
    }
    const b = child('B','A',[['original question','original answer']]);
    const c = child('C','B',[...b.turns, ['second question','second answer']]);
    assert.equal(b.title,'History (2)');
    assert.equal(c.title,'History (3)');
    const [first,second] = order;
    store.erase(first);
    const restarted = open();
    assert.throws(()=>restarted.child(owner,first));
    assert.deepEqual(restarted.child(owner,second).turns,second==='C'?c.turns:b.turns);
    restarted.erase('A');
    assert.deepEqual(restarted.child(owner,second).turns,second==='C'?c.turns:b.turns);
    restarted.erase(second);
    assert.throws(()=>store.child(owner,second));
    assert.deepEqual(store.list(owner).filter(row=>row.forkTitle),[]);
  });
}
