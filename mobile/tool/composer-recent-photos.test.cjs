'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {IDBFactory} = require('fake-indexeddb');
const {createHarness} = require('./native-composer-harness.cjs');

const bytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5WqR8AAAAASUVORK5CYII=';
const png = {name:'照片.png',type:'image/png',data:bytes};
// The integration fixture has no pixel decoder. Only the pixel conversion is
// supplied here; the picker, attachment controller, persistence and bridge run.
function pixels(w) {
  w.Image = class {
    naturalWidth = 1;
    naturalHeight = 1;
    async decode() {}
  };
  w.HTMLCanvasElement.prototype.getContext = () => ({drawImage() {}});
  w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,'+bytes;
}
function photos(f) {
  return [...f.views].reverse().find(view => view.recentPhotos)?.recentPhotos || [];
}

test('recent photos replay the original bytes across refresh and are scoped to the signed-in device', async t => {
  const indexedDB = new IDBFactory();
  async function boot(identity) {
    const f = await createHarness(t,{indexedDB,respond(method) {
      if (method === 'ready') return {scope:identity,identity,taskId:'',nativeComposer:true,locale:'zh-CN'};
    }});
    pixels(f.w);
    return f;
  }
  const first = await boot('tenant-a:owner:phone');
  await first.command({action:'files',files:[png,{name:'记录.txt',type:'text/plain',data:'YQ=='}]});
  await first.until(() => photos(first).length === 1);
  assert.equal(photos(first)[0].label,png.name);
  await first.command({action:'edit',text:'图片说明',edit:1,start:4,end:4});
  assert.equal(first.latest().recentPhotos,undefined,'typing must not retransmit the picture');
  assert.ok(first.latest().recentPhotoSet.includes(photos(first)[0].id));
  const chip = first.latest().chips.find(row => row.title === png.name);
  await first.command({action:'click',id:chip.children.find(row => row.icon === 'remove').id});
  await first.until(() => !first.latest().chips.some(row => row.title === png.name));
  await first.w.SoduWorkMobileDrafts.flush();
  await first.close();
  const second = await boot('tenant-a:owner:phone');
  await second.until(() => photos(second).length === 1);
  const recent = photos(second)[0];
  await second.command({action:'quick',id:recent.id});
  await second.until(() => second.latest().chips.some(row => row.title === png.name));
  const files = second.w.SoduWorkNativeComposer.acceptedFiles(second.doc.querySelector('.work-composer'));
  const restored = files.find(file => file.name === png.name);
  assert.equal(Buffer.from(await restored.arrayBuffer()).toString('base64'),bytes);
  assert.equal(second.latest().text,'图片说明');
  assert.ok(!second.calls.some(call => call.method === 'send'));
  second.w.SoduWorkRecentPhotos.remember([restored]);
  await second.until(() => photos(second).length === 1 && photos(second)[0].id !== recent.id);
  const latestId = photos(second)[0].id;
  await second.close();
  const reopened = await boot('tenant-a:owner:phone');
  await reopened.until(() => photos(reopened).length === 1);
  assert.equal(photos(reopened)[0].id,latestId,'reselecting the same photo updates the durable entry');
  const other = await boot('tenant-a:different:phone');
  assert.deepEqual(photos(other),[]);
  await other.command({action:'quick',id:recent.id});
  assert.ok(!other.latest().chips.some(row => row.title === png.name));
});

test('a browser without usable IndexedDB can reuse accepted photos until the account changes', async t => {
  const f = await createHarness(t);
  pixels(f.w);
  Object.defineProperty(f.w,'indexedDB',{configurable:true,value:{open(){throw Error('Storage disabled');}}});
  // Use a fresh module to avoid the fixture's already-open database connection.
  f.w.eval(require('node:fs').readFileSync(require('node:path').join(__dirname,'../shared-conversation/recent-photos.js'),'utf8'));
  const restricted = f.w.SoduWorkRecentPhotos;
  await restricted.initialize('test-owner:device');
  restricted.remember([new f.w.File([Buffer.from(bytes,'base64')],png.name,{type:png.type})]);
  await f.until(() => restricted.list().length === 1);
  const id = restricted.list()[0].id;
  assert.equal(Buffer.from(await (await restricted.file(id)).arrayBuffer()).toString('base64'),bytes);
  await restricted.initialize('different-owner:device');
  assert.equal(await restricted.file(id),null);
  assert.equal(restricted.list().length,0);
});
