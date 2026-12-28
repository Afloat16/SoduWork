const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../components/panels/conversation-attachments.js'), 'utf8');
function renderer() { const context = {window:{}}; vm.runInNewContext(source, context); return context.window.ConversationAttachments; }
const url = 'http://127.0.0.1:9999/api/v1/attachments/12345678?ticket=abcdefghijklmnopqrstuvwx';
function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-attachment-runtime-'));
  const app = new EventEmitter(); app.getPath = () => root;
  const state = {status:200, type:'text/html', data:Buffer.from('中文附件'), fetched:[], opened:[], windows:[], cancel:false,
    owner:'alice', identity:{hub:'http://127.0.0.1:9999',clientId:'device'},parentClosed:false};
  const parent={isDestroyed:()=>state.parentClosed};
  class Window extends EventEmitter {
    static fromWebContents() { return parent; }
    constructor(options) { super();this.options=options;this.webContents=new EventEmitter();this.webContents.session=new EventEmitter();Object.assign(this.webContents.session,{setPermissionRequestHandler:()=>{},setPermissionCheckHandler:()=>{}});this.webContents.setWindowOpenHandler=()=>{};state.windows.push(this); }
    isDestroyed() { return !!this.closed; }
    close() { this.closed=true;this.emit('closed'); }
    show() { this.shown=true; }
    async loadURL(target) { this.url=target;if(state.loadError)throw Error('synthetic load failure');await state.waitLoad?.();this.emit('ready-to-show'); }
  }
  const handlers = {};
  const modulePath=require.resolve('../main/attachment-files');delete require.cache[modulePath];
  require(modulePath).install({app,BrowserWindow:Window,identityOf:()=>state.identity,ownerOf:()=>state.owner,ipcMain:{handle:(name,fn)=>handlers[name]=fn},
    authenticatedIdentityOf:async()=>{await state.waitAuth?.();return {...state.identity,session:'current-account-session'}},
    fetchAuthenticated:async(identity,target,options)=>{state.fetched.push({target,options,identity});await state.waitFetch?.();return state.response?.() || new Response(state.data,{status:state.status,headers:{'Content-Type':state.type}})},
    net:{fetch:async(target,options)=>{state.fetched.push({target,options});await state.waitFetch?.();return state.ticketResponse?.(target) || new Response(state.data,{status:state.status,headers:{'Content-Type':state.type}})}},
    shell:{openPath:async target=>{state.opened.push(target);return state.openError||''}},
    dialog:{showSaveDialog:async()=>{await state.waitDialog?.();return{canceled:state.cancel,filePath:state.savePath||path.join(root,'saved.bin')}}}});
  const api={previewAttachment:p=>handlers['attachment-preview']({sender:{id:1}},p),downloadAttachment:p=>handlers['attachment-download']({sender:{id:1}},p),readAttachmentBinary:p=>handlers['attachment-read-binary']({sender:{id:1}},p)};
  t.after(()=>{app.emit('before-quit');assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep+'soduwork-attachment-runtime-'));fs.rmSync(root,{recursive:true,force:true})});
  return {state,root,api,open:filename=>renderer().openTaskAttachment({url,filename,contentType:state.type},{api})};
}

test('shared task preview requests images including SVG for native rasterization and keeps documents separate', async()=>{
  for(const [filename,contentType,image] of [
    ['报告.html','text/html',false],['报告.md','text/markdown',false],['文件.pdf','application/pdf',false],['资料.docx','',false],
    ['图片.JPG','',true],['图片.png','application/octet-stream',true],['download','IMAGE/PNG; charset=binary',true],
    ['伪装.png','image/svg+xml',false],['脚本.svg','text/html',false],['图.svg.exe','image/svg+xml',false],
    ['图.svg','image/svg+xml',true],['图.SVG','application/octet-stream',true],['图.svg','',true],
    ['图.svg','application/xml',true],['download','IMAGE/SVG+XML; charset=utf-8',true],
  ]){
    let payload;await renderer().openTaskAttachment({url,filename,contentType},{api:{previewAttachment:async p=>{payload=p;return{ok:true,native:true}}}});
    assert.equal(payload.inlineImage,image,filename);assert.equal(payload.url,url);
  }
});

test('SVG preview never accepts raw SVG as an image reply from the main process', async () => {
  const file = { url, filename: '图.svg', contentType: 'image/svg+xml' };
  await assert.rejects(renderer().openTaskAttachment(file, { api: {
    previewAttachment: async () => ({ ok: true, mimeType: 'image/svg+xml', data: 'PHN2Zy8+' }),
  } }), /附件不是受支持的图片/);
});

test('HTML and Office documents download once to a contained Unicode path before system handoff', async t=>{
  const h=harness(t);
  for(const filename of ['05_指标模块验证报告.html','资料.docx','表格.xlsx','演示.pptx']){
    assert.equal((await h.open(filename)).external,true);
    const target=h.state.opened.at(-1);assert.equal(path.basename(target),filename);
    assert.match(path.relative(fs.realpathSync.native(h.root), target).split(path.sep).join('/'),
      /^SoduWork\/attachment-preview\/session-[a-z\d]+\/document-[a-z\d]+\//i);
    assert.deepEqual(fs.readFileSync(target),h.state.data);
  }
  assert.equal(h.state.fetched.length,4);
});

test('reopening the same remote Office attachment preserves edits to its first copy', async t => {
  const h = harness(t), filename = '复核记录.docx';
  h.state.type = 'application/octet-stream';
  h.state.data = Buffer.from('first');
  assert.equal((await h.open(filename)).external, true);
  const first = h.state.opened.at(-1);
  fs.writeFileSync(first, 'saved');

  assert.equal((await h.open(filename)).external, true);
  const reopened = h.state.opened.at(-1);
  assert.equal(path.basename(reopened), filename);
  assert.notEqual(reopened, first);
  assert.equal(fs.readFileSync(first, 'utf8'), 'saved');
  assert.deepEqual(fs.readFileSync(reopened), h.state.data);
});

function viewerCleanup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-viewer-cleanup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function start() {
    const id = require.resolve('../main/attachment-files');
    delete require.cache[id];
    const files = require(id), app = new EventEmitter();
    app.getPath = () => root;
    let lastCopy;
    files.install({ app, ipcMain: { handle() {} }, shell: { openPath: async target => { lastCopy = target; return ''; } } });
    return { quit: () => app.emit('before-quit'), async copy(name, bytes = Buffer.from('first')) {
      const result = await files.openDocumentCopy(name, bytes.length, () => require('node:stream').Readable.from([bytes]), () => {});
      assert.equal(result.external, true);
      return lastCopy;
    } };
  }
  return { root, start };
}

test('a new session retries only unchanged copies that were locked at quit', async t => {
  const { root, start } = viewerCleanup(t);
  const prior = start(), concurrent = start();
  const unchanged = await prior.copy('unchanged.xlsx'), edited = await prior.copy('edited.docx');
  const redirected = await prior.copy('redirected.pptx'), legacy = await prior.copy('legacy.docx');
  const sibling = path.join(path.dirname(unchanged), 'new document.docx');
  fs.writeFileSync(sibling, 'saved separately');
  const activeCopy = await concurrent.copy('active.xlsx');
  const locked = new Set([unchanged, edited, redirected, legacy]);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (target, dest) => {
    if (locked.has(target)) throw Object.assign(Error('viewer holds file'), { code: 'EBUSY' });
    return rename(target, dest);
  });
  prior.quit();
  assert.equal(fs.existsSync(unchanged), true);
  locked.clear();
  const receipt = path.join(path.dirname(path.dirname(edited)), '.retry-preview-cleanup.json');
  const rows = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  delete rows.find(row => row.name === 'legacy.docx').sha256;
  fs.writeFileSync(receipt, JSON.stringify(rows));
  const original = fs.lstatSync(edited, { bigint: true });
  fs.writeFileSync(edited, 'saved');
  for (const op of ['fstatSync', 'lstatSync']) {
    const stat = fs[op];
    t.mock.method(fs, op, (...args) => {
      const current = stat(...args);
      if (current.ino === original.ino && current.dev === original.dev) {
        current.mtimeNs = original.mtimeNs; current.ctimeNs = original.ctimeNs;
      }
      return current;
    });
  }
  const external = path.join(root, 'moved');
  fs.renameSync(path.dirname(redirected), external);
  fs.symlinkSync(external, path.dirname(redirected), process.platform === 'win32' ? 'junction' : 'dir');

  const reopened = start();
  await reopened.copy('next.xlsx');
  await t.waitFor(() => assert.equal(fs.existsSync(receipt), false), { timeout: 5000 });
  assert.equal(fs.existsSync(unchanged), false);
  for (const [target, bytes] of [[edited, 'saved'], [legacy, 'first'], [sibling, 'saved separately'],
    [path.join(external, 'redirected.pptx'), 'first'], [activeCopy, 'first']]) {
    assert.equal(fs.readFileSync(target, 'utf8'), bytes);
  }
  concurrent.quit();
  reopened.quit();
});

test('a save replacing a viewer copy during retirement survives alongside a newer save', async t => {
  const { start } = viewerCleanup(t), prior = start(), target = await prior.copy('report.docx');
  const rename = fs.renameSync, dir = path.dirname(target);
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from !== target) return rename(from, to);
    const replacement = path.join(dir, 'replacement.docx');
    fs.writeFileSync(replacement, 'editor save');
    rename(replacement, target);
    rename(target, to);
    fs.writeFileSync(target, 'a newer save');
  });
  prior.quit();
  assert.equal(fs.readFileSync(target, 'utf8'), 'a newer save');
  const copies = fs.readdirSync(dir).filter(name => name !== 'report.docx');
  assert.equal(copies.length, 1);
  assert.match(copies[0], /report\.docx$/);
  assert.equal(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), 'editor save');
});

test('large viewer copies are verified on a later open without a synchronous full-file read', async t => {
  const { start } = viewerCleanup(t), prior = start();
  const target = await prior.copy('large.docx', Buffer.alloc(5 * 1024 * 1024, 83));
  const receipt = path.join(path.dirname(path.dirname(target)), '.retry-preview-cleanup.json');
  prior.quit();
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.existsSync(receipt), true);
  const reopened = start();
  await reopened.copy('next.docx');
  await t.waitFor(() => assert.equal(fs.existsSync(receipt), false), { timeout: 5000 });
  assert.equal(fs.existsSync(target), false);
  reopened.quit();
});

test('a Windows viewer that shares renames can save through its open handle after quit',
  { skip: process.platform !== 'win32' }, async t => {
    const { start } = viewerCleanup(t), prior = start();
    const editing = await prior.copy('editing.docx'), plain = await prior.copy('unchanged.docx');
    const editor = fs.openSync(editing, 'r+'), reader = fs.openSync(plain, 'r');
    try {
      prior.quit();
      assert.equal(fs.existsSync(editing), true);
      assert.equal(fs.existsSync(plain), true);
      fs.writeSync(editor, Buffer.from('saved'), 0, 5, 0);
    } finally { fs.closeSync(editor); fs.closeSync(reader); }
    const receipt = path.join(path.dirname(path.dirname(editing)), '.retry-preview-cleanup.json');
    const reopened = start();
    await reopened.copy('next.docx');
    await t.waitFor(() => assert.equal(fs.existsSync(receipt), false), { timeout: 5000 });
    assert.equal(fs.existsSync(plain), false);
    assert.equal(fs.readFileSync(editing, 'utf8'), 'saved');
    reopened.quit();
  });

test('long attachment names preserve their file type for system and Markdown previews', async t=>{
  const h=harness(t);
  const stem='a'.repeat(180);
  h.state.type='application/octet-stream';
  assert.equal((await h.open(stem+'.docx')).external,true);
  const target=h.state.opened.at(-1);
  assert.equal(path.extname(target),'.docx');
  assert.equal(path.basename(target).length,180);
  assert.deepEqual(fs.readFileSync(target),h.state.data);

  h.state.data=Buffer.from('# Long filename');
  assert.equal((await h.open(stem+'.md')).native,true);
  const html=Buffer.from(h.state.windows.at(-1).url.split(',')[1],'base64').toString();
  assert.match(html,/<h1>Long filename<\/h1>/);
});

test('multibyte attachment names fit the native filesystem before system handoff', async context => {
  const fixture = harness(context);
  fixture.state.type = 'application/octet-stream';
  for (const filename of ['报告'.repeat(50) + '.docx', '😀'.repeat(90) + '.xlsx']) {
    assert.equal((await fixture.open(filename)).external, true);
    const target = fixture.state.opened.at(-1);
    const basename = path.basename(target);
    assert.ok(Buffer.byteLength(basename, 'utf8') <= 180);
    assert.ok(basename.isWellFormed());
    assert.equal(path.extname(target), path.extname(filename));
    assert.deepEqual(fs.readFileSync(target), fixture.state.data);
  }
});

test('Markdown renders as a safe native preview while CSV, JSON and plain text stay literal', async t=>{
  const h=harness(t);
  for(const [filename,type] of [['报告.md','text/markdown'],['说明.txt','text/plain'],['数据.csv','text/csv'],['资料.json','application/json']]){
    h.state.type=type;assert.equal((await h.open(filename)).native,true);
    const w=h.state.windows.at(-1);
    if (/\.md$/i.test(filename)) {
      assert.ok(w.url.startsWith('data:text/html;charset=utf-8;base64,'));
      const html=Buffer.from(w.url.split(',')[1],'base64').toString();
      assert.match(html,/data-user-content/);assert.match(html,/仅显示|<main/);
    } else {
      assert.ok(w.url.startsWith('data:text/plain;charset=utf-8;base64,'));assert.deepEqual(Buffer.from(w.url.split(',')[1],'base64'),h.state.data);
    }
    assert.equal(w.options.webPreferences.javascript,false);assert.equal(w.options.webPreferences.sandbox,true);assert.equal(w.options.webPreferences.nodeIntegration,false);
  }
  h.state.type='text/plain; charset="windows-1252"';await h.open('latin.txt');assert.match(h.state.windows.at(-1).url,/charset=windows-1252/);
});

test('Markdown attachments preserve numeric ranges and explicit strikethrough', async t=>{
  const h = harness(t);
  h.state.type = 'text/markdown';
  h.state.data = Buffer.from('找 3~5 个用户，运行 7~14 天。~~旧建议~~');
  assert.equal((await h.open('ranges.md')).native, true);
  const html = Buffer.from(h.state.windows.at(-1).url.split(',')[1], 'base64').toString();
  assert.match(html, /<p>找 3~5 个用户，运行 7~14 天。<del>旧建议<\/del><\/p>/);
});

test('Markdown filename preview is independent of a generic server MIME and strips active content', async t=>{
  const h=harness(t);h.state.type='application/octet-stream';h.state.data=Buffer.from('# 标题\n\n<script>alert(1)</script>\n\n![远程图片](https://evil.example/x.png)');
  assert.equal((await h.open('说明.md')).native,true);
  const html=Buffer.from(h.state.windows.at(-1).url.split(',')[1],'base64').toString();
  assert.ok(html.includes('<h1>标题</h1>'));assert.doesNotMatch(html,/<script>/);assert.doesNotMatch(html,/evil\.example\/x\.png/);
});

test('shared binary uploads preview passive file types without a system handoff', async t => {
  const h = harness(t);
  h.state.data = Buffer.from('<script>alert("shared")</script>\n程序员笑话');
  for (const type of ['application/octet-stream', '']) {
    h.state.type = type;
    for (const filename of ['程序员笑话.txt', '数据.csv', '资料.json']) {
      assert.equal((await h.open(filename)).native, true);
      const w = h.state.windows.at(-1);
      assert.match(w.url, /^data:text\/plain;charset=utf-8;base64,/);
      assert.deepEqual(Buffer.from(w.url.split(',')[1], 'base64'), h.state.data);
      assert.equal(w.options.webPreferences.javascript, false);
      assert.equal(w.options.webPreferences.nodeIntegration, false);
    }
    assert.equal((await h.open('文档.pdf')).native, true);
    assert.match(h.state.windows.at(-1).url, /^data:application\/pdf;base64,/);
    for (const [filename, mime] of [['图片.PNG', 'image/png'], ['照片.jpg', 'image/jpeg'],
      ['照片.jpeg', 'image/jpeg'], ['动画.gif', 'image/gif'], ['图.webp', 'image/webp'],
      ['图.bmp', 'image/bmp'], ['图.avif', 'image/avif'], ['图.ico', 'image/x-icon']]) {
      const result = await h.api.previewAttachment({url, filename, inlineImage: true});
      assert.equal(result.ok, true, filename);
      assert.equal(result.mimeType, mime);
      assert.deepEqual(Buffer.from(result.data, 'base64'), h.state.data);
    }
  }
  assert.deepEqual(h.state.opened, []);
});

test('passive extension fallback never overrides explicit active MIME or permits executable files', async t => {
  const h = harness(t);
  for (const type of ['text/html', 'image/svg+xml', 'application/javascript']) {
    h.state.type = type;
    assert.equal((await h.api.previewAttachment({url, filename:'image.png', inlineImage:true})).ok, false);
    for (const filename of ['image.png', 'report.pdf', 'notes.txt']) {
      await assert.rejects(h.api.previewAttachment({url, filename}), /不支持直接打开/);
    }
  }
  h.state.type = 'application/octet-stream';
  for (const filename of ['script.js', 'run.cmd', 'run.ps1', 'run.sh', 'run.exe', 'image.svg', 'notes.txt.exe']) {
    await assert.rejects(h.api.previewAttachment({url, filename}), /不支持直接打开/);
  }
  assert.equal(h.state.opened.length, 0);
  assert.equal(h.state.windows.length, 0);
});

test('native preview load failure rejects instead of reporting success', async t=>{
  const h=harness(t);h.state.type='text/plain';h.state.loadError=true;
  await assert.rejects(h.open('报告.txt'),/预览窗口加载失败.*下载/);assert.equal(h.state.windows.at(-1).isDestroyed(),true);
});

test('wrong origin, missing ticket and wrong path never download or open', async t=>{
  const h=harness(t);
  for(const target of [url.replace('127.0.0.1','evil.example'),url.split('?')[0],url.replace('/attachments/','/tasks/')])await assert.rejects(h.api.previewAttachment({url:target,filename:'报告.html'}));
  assert.equal(h.state.fetched.length,0);assert.equal(h.state.opened.length,0);
});

test('HTTP authorization, missing file, server and redirect failures preserve a useful error', async t=>{
  const h=harness(t),ui=renderer();
  for(const [status,expected] of [[401,/凭证.*失效/],[403,/凭证.*失效/],[404,/不存在|权限/],[500,/HTTP 500/],[302,/跳转/]]){
    h.state.status=status;await assert.rejects(h.open('报告.html'),error=>{assert.match(ui.taskAttachmentError(new Error("Error invoking remote method 'attachment-preview': Error: "+error.message),'fallback'),expected);return true});
  }
  assert.equal(h.state.opened.length,0);
});

test('inline downloads distinguish gateway outages from lost files and authorization failures', async t => {
  const h = harness(t);
  const preview = () => h.api.previewAttachment({ url, filename: 'image.png', inlineImage: true });
  for (const status of [408, 502, 503, 504]) {
    h.state.status = status;
    const reply = await preview();
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'IMAGE_PREVIEW_TEMPORARY');
    await assert.rejects(h.api.previewAttachment({ url, filename: 'image.png' }), new RegExp('HTTP ' + status));
  }
  h.state.status = 502;
  h.state.data = Buffer.from(JSON.stringify({ detail: '当前固定版本的源文件已丢失，拒绝返回不完整压缩包' }));
  await assert.rejects(preview(), /源文件已丢失/);
  h.state.data = Buffer.from(JSON.stringify({ detail: 'Incomplete content' }));
  await assert.rejects(preview(), /HTTP 502/);
  h.state.status = 503;
  h.state.data = Buffer.from(JSON.stringify({ detail: { retryable: false } }));
  await assert.rejects(preview(), /HTTP 503/);
  h.state.status = 403;
  await assert.rejects(preview(), /凭证.*失效/);
  h.state.status = 503;
  h.state.waitFetch = () => { h.state.owner = 'different'; };
  await assert.rejects(preview(), { code: 'ATTACHMENT_CONTEXT_CHANGED' });
});

test('the artifact bridge only signals temporary file errors for inline image reads', async t => {
  const handlers = {};
  require('../main/pi-session/artifact-ipc').install({ app: {}, BrowserWindow: {},
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, session: { get: () => ({}) } });
  let code;
  t.mock.method(require('../main/conversation/artifact-runtime'), 'action', async () => {
    throw Object.assign(Error('Synthetic failure'), { code });
  });
  const read = action => handlers['pi-session-artifact-action']({}, 'chat', 'art', action);
  for (code of ['EBUSY', 'EAGAIN', 'ETIMEDOUT']) {
    assert.equal((await read('image')).code, 'IMAGE_PREVIEW_TEMPORARY');
    for (const action of ['open', 'image-full', 'read']) assert.equal((await read(action)).code, undefined);
  }
  for (code of ['EACCES', 'EPERM', 'ENOENT']) assert.equal((await read('image')).code, undefined);
  code = 'ARTIFACT_SOURCE_CHANGED';
  assert.equal((await read('image')).code, code);
});

test('downloads preserve bytes, cancellation is silent, and missing system apps do not prevent saving', async t=>{
  const h=harness(t);h.state.openError='No association';await assert.rejects(h.open('报告.html'),/系统没有可打开/);
  assert.equal((await h.api.downloadAttachment({url,filename:'报告.html'})).ok,true);assert.deepEqual(fs.readFileSync(path.join(h.root,'saved.bin')),h.state.data);
  const count=h.state.fetched.length;h.state.cancel=true;assert.deepEqual(await h.api.downloadAttachment({url,filename:'报告.html'}),{ok:false,canceled:true});assert.equal(h.state.fetched.length,count);
});

for (const existing of [true, false]) {
  test(`failed attachment writes ${existing ? 'preserve the old file' : 'leave no partial destination'}`, async t => {
    const h = harness(t), target = path.join(h.root, 'saved.bin');
    const previous = Buffer.from('original document');
    if (existing) fs.writeFileSync(target, previous);
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, bytes, options) => {
      write(file, Buffer.from(bytes).subarray(0, 3), options);
      throw Object.assign(Error('synthetic full disk'), {code: 'ENOSPC'});
    });
    await assert.rejects(h.api.downloadAttachment({url, filename:'报告.txt'}), {code: 'ENOSPC'});
    if (existing) assert.deepEqual(fs.readFileSync(target), previous);
    else assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(h.root), existing ? ['saved.bin'] : []);
  });
}

test('a refused attachment replacement preserves the destination and removes its staging file', async t => {
  const h = harness(t), target = path.join(h.root, 'saved.bin');
  fs.writeFileSync(target, 'original document');
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(Error('synthetic permission failure'), {code:'EACCES'}); });
  await assert.rejects(h.api.downloadAttachment({url, filename:'报告.txt'}), {code:'EACCES'});
  assert.equal(fs.readFileSync(target, 'utf8'), 'original document');
  assert.deepEqual(fs.readdirSync(h.root), ['saved.bin']);
});

test('attachment staging does not remove a file it could not create exclusively', async t => {
  const h = harness(t), target = path.join(h.root, 'saved.bin');
  fs.writeFileSync(target, 'original document');
  const open = fs.openSync;
  let collision;
  t.mock.method(fs, 'openSync', (file, flags, mode) => {
    if (flags !== 'wx') return open(file, flags, mode);
    collision = file;
    fs.writeFileSync(file, 'existing staging file');
    return open(file, flags, mode);
  });
  await assert.rejects(h.api.downloadAttachment({url, filename:'报告.txt'}), {code:'EEXIST'});
  assert.equal(fs.readFileSync(target, 'utf8'), 'original document');
  assert.equal(fs.readFileSync(collision, 'utf8'), 'existing staging file');
});

test('completed attachment replacements retain exact bytes, empty files and long destination names', async t => {
  const h = harness(t);
  h.state.savePath = path.join(h.root, 'a'.repeat(220) + '.txt');
  for (const bytes of [Buffer.from([0, 255, 42, 13, 10]), Buffer.alloc(0)]) {
    fs.writeFileSync(h.state.savePath, 'old contents');
    h.state.data = bytes;
    assert.deepEqual(await h.api.downloadAttachment({url, filename:'报告.txt'}), {ok:true});
    assert.deepEqual(fs.readFileSync(h.state.savePath), bytes);
    assert.deepEqual(fs.readdirSync(h.root), [path.basename(h.state.savePath)]);
  }
});

test('permission and disk failures have actionable messages without exposing local paths',()=>{
  const ui=renderer();
  for(const code of ['EPERM','EACCES','EBUSY'])assert.match(ui.taskAttachmentError(new Error(code+': open C:/private/file'),'fallback'),/目录权限|其他位置/);
  assert.match(ui.taskAttachmentError(new Error('ENOSPC: C:/private/file'),'fallback'),/磁盘空间/);
  assert.equal(ui.taskAttachmentError(new Error('private stack and path'),'fallback'),'fallback');
});

test('delivery bundles share native save and binary reads with exact Hub version routing', async t => {
  const h = harness(t), payload = {deliveryBundle:true, taskId:'task-one', artifactVersionId:'version-two', filename:'交付物.zip'};
  h.state.data = Buffer.from([80,75,3,4,0,255,42]); h.state.type = 'application/zip';
  assert.equal((await h.api.downloadAttachment(payload)).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(h.root,'saved.bin')), h.state.data);
  assert.equal(h.state.fetched[0].target,'http://127.0.0.1:9999/api/v1/tasks/task-one/artifacts.zip?artifactVersionId=version-two');
  assert.equal(h.state.fetched[0].identity.clientId,'device');
  assert.equal(h.state.fetched[0].identity.session,'current-account-session');
  const binary = await h.api.readAttachmentBinary(payload);
  assert.deepEqual(Buffer.from(binary.data,'base64'),h.state.data);
  assert.equal(binary.name,'交付物.zip');
  const count = h.state.fetched.length;
  for (const forged of [{...payload,taskId:'../other'}, {...payload,artifactVersionId:'v?redirect=1'}, {...payload,url:'https://other.test'}])
    await assert.rejects(h.api.downloadAttachment(forged),/交付/);
  h.state.cancel = true;
  assert.equal((await h.api.downloadAttachment(payload)).canceled,true);
  assert.equal(h.state.fetched.length,count);
});

test('serialized task attachments keep their own route despite task and artifact metadata', async t => {
  const h = harness(t);
  for (const filename of ['autumn.txt', '元旦新年贺词.txt', '作品.zip']) {
    const file = {id:'12345678',taskId:'assigned-task',artifactVersionId:'v1',role:'output',
      filename,contentType:'application/octet-stream',size:h.state.data.length,url};
    h.state.fetched.length = 0;
    assert.equal((await h.api.downloadAttachment(file)).ok, true);
    assert.deepEqual(fs.readFileSync(path.join(h.root,'saved.bin')), h.state.data);
    const binary = await h.api.readAttachmentBinary(file);
    assert.deepEqual(Buffer.from(binary.data,'base64'), h.state.data);
    assert.equal(h.state.fetched.length, 2);
    for (const request of h.state.fetched) {
      assert.equal(request.target, url);
      assert.equal(request.identity, undefined, 'ordinary signed URLs must not receive account credentials');
    }
    await assert.rejects(h.api.downloadAttachment({...file,url:url.replace('127.0.0.1','external.invalid')}));
    await assert.rejects(h.api.downloadAttachment({...file,url:''}));
    assert.equal(h.state.fetched.length, 2);
  }
});

test('native save resolves legacy attachment IDs with the current account after picking a path', async t => {
  const h = harness(t);
  const attachmentId = 'f107e0de-42d1-4925-bcd4-029de473df0d';
  const signed = url.replace('12345678', attachmentId);
  const access = signed.split('?')[0] + '/access';
  h.state.response = () => Response.json({ attachmentId, url: signed });
  const link = { attachmentId, filename: 'legacy.md' };
  for (const payload of [link, { ...link, url: '' }, { ...link, url: null }]) {
    h.state.fetched.length = 0;
    assert.deepEqual(await h.api.downloadAttachment(payload), { ok: true });
    assert.deepEqual(fs.readFileSync(path.join(h.root, 'saved.bin')), h.state.data);
    assert.deepEqual(h.state.fetched.map(request => request.target), [access, signed]);
    assert.equal(h.state.fetched[0].options.method, 'POST');
    assert.equal(h.state.fetched[0].identity.session, 'current-account-session');
    assert.equal(h.state.fetched[1].identity, undefined);
  }
  h.state.fetched.length = 0;
  h.state.cancel = true;
  assert.deepEqual(await h.api.downloadAttachment(link), { ok: false, canceled: true });
  assert.equal(h.state.fetched.length, 0);
});

test('ID-only saves preserve the destination on denial and leave other URL routes unchanged', async t => {
  const h = harness(t);
  const link = { attachmentId: '2891d663-4916-44c5-9860-f8df54a0f702', filename: 'legacy.txt' };
  const destination = path.join(h.root, 'saved.bin');
  fs.writeFileSync(destination, 'previous bytes');
  h.state.response = () => new Response(null, { status: 404 });
  await assert.rejects(h.api.downloadAttachment(link), /附件不存在或你没有查看权限/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'previous bytes');
  assert.equal(h.state.fetched.length, 1);
  h.state.fetched.length = 0;
  await assert.rejects(h.api.downloadAttachment({ ...link, attachmentId: 'not-a-uuid' }));
  await assert.rejects(h.api.downloadAttachment({ ...link, url: ' ' }));
  await assert.rejects(h.api.downloadAttachment({ ...link, url: url.replace('127.0.0.1', 'external.invalid') }));
  await assert.rejects(h.api.readAttachmentBinary(link));
  assert.equal(h.state.fetched.length, 0);
});

test('expired attachment tickets renew through the signed account for previews, downloads and library reads', async t => {
  const h = harness(t), refreshed = url.replace('abcdefghijklmnopqrstuvwx', 'renewedabcdefghijklmnopq');
  h.state.type = 'text/markdown';
  h.state.ticketResponse = target => new Response(target.includes('renewed') ? h.state.data : 'expired', {
    status: target.includes('renewed') ? 200 : 401, headers: {'Content-Type': h.state.type},
  });
  h.state.response = () => Response.json({ok:true,attachmentId:'12345678',url:refreshed});
  for (const action of [() => h.open('说明.md'), () => h.api.downloadAttachment({url,filename:'说明.md'}),
    () => h.api.readAttachmentBinary({url,filename:'说明.md'})]) {
    h.state.fetched.length = 0;
    assert.equal((await action()).ok, true);
    assert.equal(h.state.fetched.length, 3);
    const renewal = h.state.fetched[1];
    assert.equal(renewal.target, 'http://127.0.0.1:9999/api/v1/attachments/12345678/access');
    assert.equal(renewal.options.method, 'POST');
    assert.equal(renewal.identity.session, 'current-account-session');
  }
  assert.deepEqual(fs.readFileSync(path.join(h.root,'saved.bin')),h.state.data);
});

test('attachment renewal cannot change the attachment or leak a result across accounts', async t => {
  const h = harness(t);
  h.state.ticketResponse = () => new Response('expired', {status:401});
  for (const target of [url.replace('127.0.0.1','external.invalid'),url.replace('12345678','87654321')]) {
    h.state.response = () => Response.json({ok:true,attachmentId:'12345678',url:target});
    await assert.rejects(h.open('说明.md'), /不属于|不匹配/);
  }
  h.state.waitAuth = () => {h.state.owner = 'bob';};
  await assert.rejects(h.api.downloadAttachment({taskId:'task-1',filename:'作品.zip'}), /已切换/);
  assert.equal(fs.existsSync(path.join(h.root,'saved.bin')), false);
});

test('bundle writes reject account changes during the authenticated download', async t => {
  const h = harness(t);
  h.state.waitFetch = async () => { h.state.owner = 'bob'; };
  await assert.rejects(h.api.downloadAttachment({taskId:'task',artifactVersionId:'v1',filename:'file.zip'}),/已取消/);
  assert.equal(fs.existsSync(path.join(h.root,'saved.bin')),false);
});

test('native bundle downloads stream beyond the IPC binary limit and verify all bytes', async t => {
  const h = harness(t), crypto = require('node:crypto');
  const chunk = Buffer.alloc(1024 * 1024, 42), hash = crypto.createHash('sha256');
  for (let i = 0; i < 65; i++) hash.update(chunk);
  const expected = hash.digest('hex');
  let count = 0;
  h.state.response = () => new Response(new ReadableStream({pull(controller) {
    if (count++ < 65) controller.enqueue(chunk); else controller.close();
  }}), {headers:{'X-Artifact-SHA256':expected}});
  assert.equal((await h.api.downloadAttachment({taskId:'task',artifactVersionId:'v2',filename:'large.zip'})).ok,true);
  const saved = path.join(h.root,'saved.bin');
  assert.equal(fs.statSync(saved).size,65 * chunk.length);
  const actual = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(saved)) actual.update(bytes);
  assert.equal(actual.digest('hex'),expected);
  assert.deepEqual(fs.readdirSync(h.root),['saved.bin']);
});

test('failed or invalid bundle streams preserve the destination and remove partial files', async t => {
  for (const failure of ['digest','empty','network','account','size']) {
    const h = harness(t), saved = path.join(h.root,'saved.bin');
    fs.writeFileSync(saved,'existing delivery');
    let reads = 0;
    h.state.response = () => new Response(new ReadableStream({pull(controller) {
      if (failure === 'empty') return controller.close();
      if (reads++ === 0) return controller.enqueue(Buffer.from('partial ZIP'));
      if (failure === 'network') return controller.error(new Error('connection interrupted'));
      if (failure === 'account') h.state.owner = 'bob';
      controller.close();
    }}), {headers: failure === 'size' ? {'Content-Length':String(2 ** 31 + 1)} :
      failure === 'digest' ? {'X-Artifact-SHA256':'0'.repeat(64)} : {}});
    await assert.rejects(h.api.downloadAttachment({taskId:'task',artifactVersionId:'v2',filename:'file.zip'}),
      /校验失败|connection interrupted|已取消|下载上限/,failure);
    assert.equal(fs.readFileSync(saved,'utf8'),'existing delivery',failure);
    assert.deepEqual(fs.readdirSync(h.root),['saved.bin'],failure);
  }
});

test('missing stored objects explain recovery while other 404 bodies stay private', async t=>{
  const h=harness(t);h.state.status=404;h.state.type='application/json';
  h.state.data=Buffer.from(JSON.stringify({detail:'附件文件已丢失'}));
  await assert.rejects(h.api.readAttachmentBinary({url,filename:'output.md'}),/源文件已丢失.*原执行电脑/);
  for(const data of ['<html>private proxy error</html>',JSON.stringify({detail:'附件不存在'}),'x'.repeat(17000)]){
    h.state.data=Buffer.from(data);
    await assert.rejects(h.api.readAttachmentBinary({url,filename:'output.md'}),/^Error: 附件不存在或你没有查看权限$/);
  }
});

test('missing bundle sources report recovery and never create a phantom downloaded file', async t => {
  const h=harness(t);h.state.status=502;h.state.type='application/json';
  h.state.data=Buffer.from(JSON.stringify({detail:'当前固定版本的源文件已丢失，拒绝返回不完整压缩包'}));
  await assert.rejects(h.api.downloadAttachment({taskId:'task',artifactVersionId:'v2',filename:'作品.zip'}),/源文件已丢失.*原执行电脑/);
  assert.deepEqual(fs.readdirSync(h.root),[]);
});

test('task vectors use isolated PNGs, preserve the download, and recheck the account after decoding', async t => {
  const h = harness(t);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="3"/></svg>');
  const png = { mimeType: 'image/png', data: 'iVBORw0KGgo=', sourceSha256: 'fixture' };
  h.state.data = svg;
  let changeOwner = false;
  const render = t.mock.method(require('../main/svg-preview.cjs'), 'renderSvg', async bytes => {
    assert.deepEqual(bytes, svg);
    if (changeOwner) h.state.owner = 'another-account';
    return png;
  });
  for (const type of ['image/svg+xml; charset=utf-8', 'application/octet-stream', 'text/plain', 'application/xml', '']) {
    h.state.type = type;
    const result = await h.api.previewAttachment({ url, filename: '绘图.SVG', inlineImage: true });
    assert.deepEqual(result, { ok: true, ...png });
  }
  h.state.type = 'image/svg+xml';
  assert.deepEqual(await h.api.previewAttachment({ url, filename: 'vector', inlineImage: true }), { ok: true, ...png });
  assert.equal((await h.api.previewAttachment({ url, filename: 'vector.svg' })).native, true);
  assert.equal(h.state.windows[0].url, 'data:image/png;base64,' + png.data);
  assert.equal((await h.api.downloadAttachment({ url, filename: 'vector.svg' })).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(h.root, 'saved.bin')), svg);
  assert.equal(render.mock.callCount(), 7);
  changeOwner = true;
  await assert.rejects(h.api.previewAttachment({ url, filename: 'vector.svg', inlineImage: true }),
    { code: 'ATTACHMENT_CONTEXT_CHANGED' });
  assert.equal(h.state.opened.length, 0);
});

test('active SVG or executable attachments cannot use the passive-image path or launch via the OS', async t=>{
  const h=harness(t);h.state.type='image/svg+xml';
  assert.equal((await h.api.previewAttachment({url,filename:'fake.png',inlineImage:true})).ok,false);
  for(const filename of ['script.svg','program.exe','script.cmd'])await assert.rejects(h.open(filename),/不支持直接打开/);
  assert.equal(h.state.opened.length,0);assert.equal((await h.api.downloadAttachment({url,filename:'script.svg'})).ok,true);
});

test('图片预览读取迟到时遵守宿主有效性，不再创建旧弹层', async()=>{
  let current=true,resolve;
  const pending=renderer().openTaskAttachment({url,filename:'图片.png',contentType:'image/png'},
    {isCurrent:()=>current,api:{previewAttachment:()=>new Promise(done=>{resolve=done})}});
  current=false;resolve({ok:true,mimeType:'image/png',data:'cG5n'});
  const result=await pending;assert.equal(result.ok,false);assert.equal(result.canceled,true);
});

test('附件读取期间账号、Hub、设备或父窗口变化都阻止打开旧内容', async t=>{
  for(const mutation of [s=>s.owner='bob',s=>s.identity.hub='http://different.invalid',s=>s.identity.clientId='new-device',s=>s.parentClosed=true]){
    const h=harness(t);let release;h.state.waitFetch=()=>new Promise(done=>{release=done});
    const pending=h.open('报告.html');await new Promise(done=>setImmediate(done));mutation(h.state);release();
    await assert.rejects(pending,/账号|服务|窗口|设备/);assert.equal(h.state.opened.length,0);assert.equal(h.state.windows.length,0);
  }
});

test('保存对话框和文件下载等待后重新核对账号，拒绝写入旧附件', async t=>{
  for(const wait of ['waitDialog','waitFetch']){
    const h=harness(t);let release;h.state[wait]=()=>new Promise(done=>{release=done});
    const pending=h.api.downloadAttachment({url,filename:'报告.html'});await new Promise(done=>setImmediate(done));h.state.owner='bob';release();
    await assert.rejects(pending,/账号|服务/);assert.equal(fs.existsSync(path.join(h.root,'saved.bin')),false);
    if(wait==='waitDialog')assert.equal(h.state.fetched.length,0);
  }
});

test('原生预览加载期间切换账号，不显示新建的旧附件窗口', async t=>{
  const h=harness(t);h.state.type='text/plain';let release;h.state.waitLoad=()=>new Promise(done=>{release=done});
  const pending=h.open('说明.txt');await new Promise(done=>setImmediate(done));h.state.owner='bob';release();
  await assert.rejects(pending,/账号|服务/);assert.equal(h.state.windows[0].isDestroyed(),true);assert.notEqual(h.state.windows[0].shown,true);
});

test('已失效宿主不发起附件读取', async()=>{
  let called=false;
  const result=await renderer().openTaskAttachment({url,filename:'图片.png'},
    {isCurrent:()=>false,api:{previewAttachment:async()=>{called=true;return{ok:true}}}});
  assert.equal(result.canceled,true);assert.equal(called,false);
});

test('图片、文本和附件原件读取迟到时都不得把旧账号数据交给渲染进程', async t=>{
  for(const [method,payload] of [['previewAttachment',{inlineImage:true}],['previewAttachment',{inlineText:true}],['readAttachmentBinary',{}]]){
    const h=harness(t);h.state.type=payload.inlineImage?'image/png':'text/markdown';let release;
    h.state.waitFetch=()=>new Promise(done=>{release=done});
    const pending=h.api[method]({url,filename:payload.inlineImage?'图片.png':'说明.md',...payload});
    await new Promise(done=>setImmediate(done));h.state.owner='bob';release();
    await assert.rejects(pending,/账号|服务/);assert.equal(h.state.opened.length,0);assert.equal(h.state.windows.length,0);
  }
});

test('local conversation cards open the recorded PDF and a separate Office copy without contacting Hub', async t => {
  const h = harness(t);
  const cwd = path.join(h.root, 'temp', 'chat'), dir = path.join(cwd, '.soduwork-inputs');
  fs.mkdirSync(dir, { recursive: true });
  const sender = { id: 41, mainFrame: {} }, event = { sender, senderFrame: sender.mainFrame };
  const contract = require('../main/pi-session/attachment-contract');
  const files = ['report.pdf', 'report.docx', 'private.txt', 'unnamed.exe'];
  const token = name => contract.previewRef('.soduwork-inputs/' + name);
  for (const name of files) fs.writeFileSync(path.join(dir, name), 'Fixture bytes for ' + name);
  fs.mkdirSync(path.join(dir, 'folder'));
  fs.writeFileSync(path.join(cwd, 'workspace.txt'), 'Unrelated workspace content');
  const attachments = [files[0], files[1], files[3], 'folder'].map(name => ({ name, previewRef: token(name) }));
  attachments.push({ name: 'workspace.txt', previewRef: contract.previewRef('workspace.txt') });
  const handle = { cwd, attachedWindow: { webContents: sender }, snapshot: () => ({ messages: [{ role: 'user', attachments }] }) };
  const sessions = new Map([['chat', handle]]), handlers = new Map(), revealed = [];
  require('../main/pi-session/artifact-ipc').install({ app: {}, workDir: () => h.root, BrowserWindow: {},
    revealInput: target => revealed.push(target), ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, session: sessions });
  const invoke = (ref, origin = event) => handlers.get('pi-session-open-input-attachment')(origin, 'chat', ref);
  const open = (name, origin) => invoke(token(name), origin);
  const pdf = await open('report.pdf');
  assert.equal(pdf.native, true, pdf.reason);
  assert.match(h.state.windows[0].url, /^data:application\/pdf;base64,/);
  assert.deepEqual(Buffer.from(h.state.windows[0].url.split(',')[1], 'base64'), fs.readFileSync(path.join(dir, 'report.pdf')));
  const office = await open('report.docx');
  assert.equal(office.external, true, office.reason);
  assert.equal(path.basename(h.state.opened[0]), 'report.docx');
  const source = path.join(dir, 'report.docx');
  assert.notEqual(h.state.opened[0], source);
  assert.deepEqual(fs.readFileSync(h.state.opened[0]), fs.readFileSync(source));
  fs.writeFileSync(h.state.opened[0], 'edited copy');
  assert.equal(fs.readFileSync(source, 'utf8'), 'Fixture bytes for report.docx');
  assert.equal((await open('private.txt')).ok, false);
  assert.equal((await open('unnamed.exe')).revealed, true);
  assert.deepEqual(revealed, [fs.realpathSync.native(path.join(dir, 'unnamed.exe'))]);
  assert.equal((await invoke(contract.previewRef('workspace.txt'))).ok, false);
  assert.equal((await open('folder')).ok, false);
  assert.equal(revealed.length, 1);
  assert.equal((await open('report.docx', { ...event, senderFrame: {} })).ok, false);
  sessions.clear();
  assert.equal((await open('report.docx')).ok, false);
  assert.equal(h.state.opened.length, 1);
  assert.equal(h.state.fetched.length, 0);
});

test('a PDF above the inline preview limit streams to a private copy for the system viewer', async t => {
  const h = harness(t), viewer = require('../main/attachment-files');
  const source = path.join(h.root, 'large.pdf'), bytes = viewer.MAX_ATTACHMENT_BYTES + 1;
  fs.writeFileSync(source, '%PDF-1.7');
  fs.truncateSync(source, bytes);
  const file = await fs.promises.open(source, 'r');
  try {
    const result = await viewer.previewLocalDocument({ sender: { id: 1 } }, path.basename(source), file, await file.stat(), () => {});
    assert.equal(result.external, true);
    assert.equal(h.state.windows.length, 0);
    assert.notEqual(h.state.opened[0], source);
    assert.equal(fs.statSync(h.state.opened[0]).size, bytes);
  } finally { await file.close(); }
});

test('a late history open and destroyed parent cannot close another conversation PDF', async t => {
  const h = harness(t), viewer = require('../main/attachment-files');
  const source = path.join(h.root, 'fixture.pdf');
  fs.writeFileSync(source, '%PDF-1.7');
  function parent(id) {
    const win = new EventEmitter(), sender = { id };
    win.isDestroyed = () => !!win.closed;
    Object.defineProperty(win, 'webContents', { get() {
      if (win.closed) throw TypeError('Object has been destroyed');
      return sender;
    } });
    return win;
  }
  const owner = parent(41), second = parent(42), slowA = { ref: 'A' }, fastB = { ref: 'B' }, other = { ref: 'C' };
  const sourceIpc = fs.readFileSync(require.resolve('../main/pi-session/ipc'), 'utf8');
  const ipc = vm.createContext({ _publicationQueue: { flush() {} }, _uiWindow: { reset() {} },
    _scheduleRelease() {}, _clearRelease() {}, require(name) { assert.equal(name, '../attachment-files'); return viewer; } });
  vm.runInContext(sourceIpc.slice(sourceIpc.indexOf('function _unwatchOwner('), sourceIpc.indexOf('function _openReply(')), ipc);
  async function show(parent, handle, signal) {
    const file = await fs.promises.open(source, 'r');
    try {
      await viewer.previewLocalDocument({ sender: parent.webContents }, 'fixture.pdf', file, await file.stat(),
        () => {}, { owner: handle, signal });
      return h.state.windows.at(-1);
    } finally { await file.close(); }
  }
  let finish;
  const late = new Promise(resolve => { finish = resolve; }).then(() => ipc._attach(slowA, owner));
  ipc._attach(fastB, owner);
  const b = await show(owner, fastB);
  ipc._attach(other, second);
  const c = await show(second, other);
  finish(); await late;
  assert.equal(b.isDestroyed(), false, 'A historical request that returns late cannot close the current PDF');
  ipc._detach(slowA);
  assert.equal(b.isDestroyed(), false, 'Releasing the stale request has no effect on B');
  owner.closed = true;
  assert.doesNotThrow(() => owner.emit('closed'), 'Release must not access destroyed parent webContents');
  assert.equal(b.isDestroyed(), true, 'The document follows its owning conversation');
  assert.equal(c.isDestroyed(), false, 'A different parent window is independent');
  const login = new AbortController();
  const d = await show(second, other, login.signal);
  login.abort();
  assert.equal(d.isDestroyed(), true, 'Account invalidation closes an already visible document');
});

test('signing back into the same account never revives pending input reads or OS handoffs', async t => {
  const h = harness(t), handlers = new Map(), revealed = [];
  const app = { getPath: () => h.root }, ipcMain = { handle: (key, fn) => handlers.set(key, fn) };
  const auth = require('../main/device-auth'), hub = 'https://attachment-epoch.fixture.invalid';
  auth.install({ app, ipcMain, safeStorage: require('./helpers/device-safe-storage-fixture.cjs').createSafeStorage() });
  t.mock.method(global, 'fetch', async (url, options) => {
    const id = JSON.parse(options.body || '{}').device;
    if (url.endsWith('/client-auth/logout')) return new Response('{}');
    const now = Math.floor(Date.now() / 1000);
    const claims = Buffer.from(JSON.stringify({ typ: 'device', cid: id, uid: 'fixture-owner', iat: now, exp: now + 300 }));
    return new Response(JSON.stringify({ authState: 'active', expiresIn: 300,
      session: claims.toString('base64url') + '.' + 'a'.repeat(64), user: { id: 'fixture-owner' } }));
  });
  const login = () => auth.login(app, { hub, account: 'fixture-owner', password: 'fixture-only' });
  assert.equal((await login()).ok, true);
  const sender = { id: 17, mainFrame: {} }, event = { sender, senderFrame: sender.mainFrame };
  const cwd = path.join(h.root, 'temp', 'chat'), staging = path.join(cwd, '.soduwork-inputs');
  fs.mkdirSync(staging, { recursive: true });
  const names = ['input.docx', 'input.pdf', 'input.zip', 'input.png'];
  const token = name => require('../main/pi-session/attachment-contract').previewRef('.soduwork-inputs/' + name);
  const items = names.map(name => ({ name, previewRef: token(name) }));
  for (const name of names) fs.writeFileSync(path.join(staging, name), name);
  const handle = { cwd, usageIdentity: auth.identity(app), attachedWindow: { webContents: sender },
    snapshot: () => ({ messages: [{ role: 'user', attachments: items }] }) };
  require('../main/pi-session/artifact-ipc').install({ app, ipcMain, BrowserWindow: {}, workDir: () => h.root,
    session: { get: () => handle }, revealInput: file => revealed.push(file) });
  async function reauthenticate() {
    const before = auth.lifetimeSignal(handle.usageIdentity);
    assert.equal((await auth.logout(app)).ok, true);
    assert.equal((await login()).ok, true);
    assert.equal(before.aborted, true);
    assert.equal(auth.lifetimeSignal(handle.usageIdentity).aborted, false);
  }
  let duringCopy = false;
  const attachments = require('../main/pi-session/attachments'), open = attachments.openInput, read = attachments.readImage;
  t.mock.method(attachments, 'openInput', async (...args) => {
    const input = await open(...args);
    if (!duringCopy) await reauthenticate();
    return input;
  });
  t.mock.method(attachments, 'readImage', async (...args) => {
    const image = await read(...args);
    await reauthenticate();
    return image;
  });
  const realStat = fs.promises.lstat;
  const previewRoot = path.join(fs.realpathSync.native(h.root), 'SoduWork', 'attachment-preview') + path.sep;
  t.mock.method(fs.promises, 'lstat', async (file, ...options) => {
    const result = await realStat(file, ...options);
    if (duringCopy && file.startsWith(previewRoot) && path.basename(file) === 'input.docx')
      await reauthenticate();
    return result;
  });
  const doc = handlers.get('pi-session-open-input-attachment');
  for (const name of names.slice(0, 3)) {
    const result = await doc(event, 'chat', token(name));
    assert.equal(result.ok, false, name);
    assert.match(result.reason, /账号|服务/);
  }
  for (const key of ['pi-session-attachment-image', 'pi-session-copy-attachment-image']) {
    const result = await handlers.get(key)(event, 'chat', token('input.png'));
    assert.equal(result.ok, false, key);
    assert.match(result.reason, /账号|服务/);
    assert.equal(result.data, undefined);
  }
  duringCopy = true;
  const lateOffice = await doc(event, 'chat', token('input.docx'));
  assert.equal(lateOffice.ok, false, 'Sign-out after streaming must still cancel the system handoff');
  assert.match(lateOffice.reason, /账号|服务/);
  assert.equal(h.state.windows.length, 0);
  assert.deepEqual(h.state.opened, []);
  assert.deepEqual(revealed, []);
  for (const name of names) assert.equal(fs.readFileSync(path.join(staging, name), 'utf8'), name);
});
