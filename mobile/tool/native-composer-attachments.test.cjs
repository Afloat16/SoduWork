'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHarness} = require('./native-composer-harness.cjs');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=';
const files = [
  {name:'材料.txt',type:'text/plain',data:Buffer.from('保留的文本内容').toString('base64')},
  {name:'测试.png',type:'image/png',data:png},
];

for (const removedIndex of [0, 1]) {
  test(`native attachment removal preserves the other file and submission (${removedIndex})`, async t => {
    const f = await createHarness(t, {respond(method) {
      if (method === 'send') return {ok:true,taskId:'attachments-task'};
    }});
    await f.command({action:'files',files});
    await f.until(() => f.latest().chips.length === 2);
    const chips = f.latest().chips;
    assert.deepEqual(chips.map(x => x.kind), ['chip','chip']);
    assert.deepEqual(chips.map(x => x.title), files.map(x => x.name));
    assert.deepEqual(chips.map(x => x.icon), ['file','photo']);
    for (const chip of chips) {
      assert.equal(chip.attachment, true);
      assert.equal(chip.children.length, 1, 'one removal control per file');
      assert.equal(chip.children[0].label, '移除 ' + chip.title);
      assert.equal(chip.children[0].icon, 'remove');
      assert.ok(!chip.title.includes('×'));
    }
    await f.command({action:'edit',edit:1,text:'附件草稿保留',start:6,end:6});
    const removeId = chips[removedIndex].children[0].id;
    await f.command({action:'click',id:removeId});
    await f.until(() => f.latest().chips.length === 1);
    const kept = files[1 - removedIndex];
    assert.equal(f.latest().chips[0].title, kept.name);
    assert.equal(f.latest().text, '附件草稿保留');
    assert.equal(f.doc.querySelectorAll('[data-catt-remove]').length, 1);
    // A late/double tap must not reuse an old index to delete the surviving file.
    await f.command({action:'click',id:removeId});
    assert.equal(f.latest().chips.length, 1);
    assert.equal(f.latest().chips[0].title, kept.name);
    await f.command({action:'click',id:f.latest().toolbar.find(x => x.slot === 'send').id});
    await f.until(() => f.calls.some(x => x.method === 'send'));
    const sent = f.calls.filter(x => x.method === 'send');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].args.files.map(x => x.name), [kept.name]);
    assert.equal(sent[0].args.files[0].data, kept.data);
    assert.deepEqual(f.errors, []);
  });
}

test('attachment preview and remove stay separate actions', async t => {
  const f = await createHarness(t);
  await f.command({action:'files',files});
  await f.until(() => f.latest().chips.length === 2);
  const chip = f.latest().chips.find(x => x.title === '测试.png');
  assert.equal(chip.editable, true);
  assert.notEqual(chip.id, chip.children[0].id);
  await f.command({action:'click',id:chip.id});
  await f.until(() => f.doc.querySelector('[data-catt-preview-close]'));
  assert.equal(f.doc.querySelectorAll('[data-catt-remove]').length, 2);
  f.doc.querySelector('[data-catt-preview-close]').click();
  assert.equal(f.latest().chips.length, 2);
  assert.ok(!f.calls.some(x => ['send','say'].includes(x.method)));
});

test('attachment actions survive hydration and index shifts without matching names', async t => {
  const f = await createHarness(t, {respond(method) {
    if (method === 'send') return {ok:true,taskId:'same-name-attachments'};
  }});
  let release;
  const hydration = new Promise(resolve => {release = resolve;});
  const read = f.w.Blob.prototype.arrayBuffer;
  f.w.Blob.prototype.arrayBuffer = async function () {await hydration;return read.call(this);};
  const sameName = ['first','second-longer','third-longest-content'].map(value =>
    ({name:'same.txt',type:'text/plain',data:Buffer.from(value).toString('base64')}));
  await f.command({action:'files',files:sameName});
  await f.until(() => f.latest().chips.length === 3);
  const ids = f.latest().chips.map(chip => chip.children[0].id);
  assert.equal(new Set(ids).size, 3);
  const originalButton = f.doc.querySelector('[data-catt-remove]');
  release();
  await f.until(() => !originalButton.isConnected);
  await f.command({action:'click',id:ids[0]});
  await f.until(() => f.latest().chips.length === 2);
  await f.command({action:'click',id:ids[0]});
  assert.equal(f.doc.querySelectorAll('[data-catt-remove]').length, 2);
  // The third file now has a different array index; its original action stays valid.
  await f.command({action:'click',id:ids[2]});
  await f.until(() => f.latest().chips.length === 1);
  await f.command({action:'edit',edit:1,text:'只发第二个',start:5,end:5});
  await f.command({action:'click',id:f.latest().toolbar.find(x => x.slot === 'send').id});
  await f.until(() => f.calls.some(x => x.method === 'send'));
  const sent = f.calls.find(x => x.method === 'send').args.files;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data, sameName[1].data);
  assert.deepEqual(f.errors, []);
});
