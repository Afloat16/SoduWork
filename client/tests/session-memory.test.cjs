'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const importer = require('../main/conversation/codex-import');
const memory = require('../main/conversation/session-memory');
const { openReply } = require('../main/pi-session/open-reply');
const { identity } = require('./helpers/platform-session-fixture.cjs');
const message = (role, content, channel) => ({type:'response_item',payload:{type:'message',role,channel,
  content:[{type:'input_text',text:content}]}});
const rollout = rows => rows.map(row => JSON.stringify(row)).join('\n');

test('Codex rollout imports visible messages, deduplicates mirrors and excludes reasoning/arguments', () => {
  const value = importer.parse(rollout([
    {type:'session_meta',payload:{id:'session-one',cwd:'C:/secret/source'}},
    message('system','SYSTEM-NOT-IMPORTED'), message('developer','DEV-NOT-IMPORTED'),
    message('user','修复导入'),
    {type:'event_msg',payload:{type:'user_message',message:'修复导入'}},
    message('assistant','HIDDEN-THOUGHT','analysis'),
    {type:'event_msg',payload:{type:'agent_reasoning',text:'HIDDEN-THOUGHT'}},
    {type:'response_item',payload:{type:'function_call',name:'exec',call_id:'call1',arguments:'DO-NOT-RUN'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:'call1',output:'TOOL-EVIDENCE'}},
    message('assistant','决定：使用统一入口\n下一步：补齐测试','final'),
    {type:'event_msg',payload:{type:'agent_message',message:'决定：使用统一入口\n下一步：补齐测试'}},
    {type:'event_msg',payload:{type:'user_message',message:'还要验证恢复'}},
  ]), 'rollout.jsonl');
  assert.equal(value.sourceSessionId,'session-one');
  assert.deepEqual(value.events.map(e=>e.role), ['user','tool','tool','assistant','user']);
  assert.equal(value.fields.goal,'还要验证恢复');
  assert.equal(value.fields.pending,'下一步：补齐测试');
  assert.equal(value.fields.decisions,'决定：使用统一入口');
  assert.doesNotMatch(JSON.stringify(value), /HIDDEN-THOUGHT|SYSTEM-NOT|DEV-NOT|DO-NOT-RUN|secret\/source/);
  assert.deepEqual(value.events.filter(e=>e.role==='tool').map(e=>e.callId), ['call1','call1']);
});
const completed = (type, text, turn_id, id, phase) => ({ type: 'event_msg', payload: {
  type: 'item_completed', turn_id, item: { type, id, phase,
    content: [{ type: type === 'UserMessage' ? 'text' : 'Text', text }] } } });
const parseRollout = rows => importer.parse(rollout(rows), 'rollout.jsonl');

test('Codex completed items supply visible messages and missing follow-up answers', () => {
  const user = completed('UserMessage', '核对清单', 't1', 'u1');
  const answer = completed('AgentMessage', '第三项缺附件', 't1', 'a1');
  const first = parseRollout([user, answer]);
  assert.equal(first.title, '核对清单');
  assert.equal(first.fields.summary, '第三项缺附件');
  const mixed = parseRollout([message('user', '核对清单'), message('assistant', '第三项缺附件'),
    { type: 'event_msg', payload: { type: 'user_message', message: '请再检查一次' } },
    completed('AgentMessage', '附件已补齐', 't2', 'a2')]);
  assert.equal(mixed.fields.goal, '请再检查一次');
  assert.equal(mixed.fields.summary, '附件已补齐');
  assert.equal(mixed.events.length, 4);
});

test('Codex mirrors match within a turn, keeping repeated requests and distinct messages', () => {
  const start = turn_id => ({ type: 'event_msg', payload: { type: 'task_started', turn_id } });
  const reply = completed('AgentMessage', '完成', 't1', 'a1');
  const draft = parseRollout([start('t1'), completed('UserMessage', '检查', 't1', 'u1'),
    message('user', '检查'), { type: 'event_msg', payload: { type: 'user_message', message: '检查' } },
    completed('UserMessage', '也检查附件', 't1'), reply, reply, message('assistant', '完成'),
    start('t2'), completed('UserMessage', '检查', 't2'), completed('AgentMessage', '完成', 't2')]);
  assert.deepEqual(draft.events.map(e => e.text), ['检查', '也检查附件', '完成', '检查', '完成']);
  const noIds = parseRollout([message('user', '检查'), completed('UserMessage', '检查'),
    completed('AgentMessage', '完成'), completed('UserMessage', '检查')]);
  assert.deepEqual(noIds.events.map(e => e.text), ['检查', '完成', '检查']);
});

test('Codex keeps the rich image mirror and does not promote a tool notification to the answer', () => {
  const rich = message('user', '检查截图');
  rich.payload.content.push({ type: 'input_text', text: '<image name="sample">' },
    { type: 'input_image', image_url: 'private-image' }, { type: 'input_text', text: '</image>' });
  const draft = parseRollout([rich, completed('UserMessage', '检查截图', 't1', 'u'),
    { type: 'response_item', payload: { type: 'function_call', name: 'notify', call_id: 'notice' } },
    completed('AgentMessage', '进度通知', 't1', 'notice'), completed('AgentMessage', '已核对', 't1', 'a')]);
  assert.deepEqual(draft.events.map(e => e.role), ['user', 'tool', 'assistant']);
  assert.equal(draft.stats.attachmentCount, 1);
  assert.equal(draft.fields.summary, '已核对');
  assert.doesNotMatch(JSON.stringify(draft), /private-image|进度通知/);
});

test('Codex draft fields skip injected context without changing evidence or ordinary requests', () => {
  const header = '# AGENTS.md instructions for demo\n\n<INSTRUCTIONS>\n示例\n</INSTRUCTIONS>';
  const env = '<environment_context>\n目录\n</environment_context>';
  const request = '检查 AGENTS.md 中的规范';
  const draft = parseRollout([message('user', header), message('user', env + '\n' + request)]);
  assert.equal(draft.title, request);
  assert.equal(draft.fields.goal, request);
  assert.equal(draft.events[0].text, header);
  assert.equal(parseRollout([message('user', header), message('assistant', '完成')]).title, 'Codex 导入会话');
  assert.equal(parseRollout([message('user', '# Files mentioned by the user:\nreport\n## My request:\n检查清单')]).title, '检查清单');
});

test('Codex warns for unreadable replies but ignores hidden items and redacts new messages', () => {
  const hidden = [completed('Reasoning', 'hidden'), completed('AgentMessage', 'hidden', 't1', 'a', 'analysis')];
  const old = message('assistant', '旧结果');
  assert.deepEqual(parseRollout([old, ...hidden]).warnings, []);
  const missing = completed('AgentMessage', '', 't2');
  const draft = parseRollout([old, ...hidden, completed('UserMessage', 'api_key=private-value'), missing]);
  assert.match(draft.warnings.join(''), /消息.*摘要/);
  assert.doesNotMatch(JSON.stringify(draft), /hidden|private-value/);
  assert.throws(() => parseRollout([missing, ...hidden]), /没有可导入/);
});

test('JSON and Markdown exports keep text only, including fenced headings', () => {
  const json = importer.parse(JSON.stringify({sessionId:'export',messages:[
    {role:'user',content:'目标'}, {role:'assistant',content:[{type:'output_text',text:'完成'},
    {type:'input_image',image_url:'https://private.invalid/image?token=secret'}]}]}),'chat.json');
  assert.equal(json.events.length,2);assert.match(json.events[1].text,/附件引用/);
  assert.equal(json.sourceMeta.format,'json'); assert.equal(json.sourceMeta.attachmentCount,1);
  assert.equal(json.sourceMeta.importerVersion,'3');
  assert.deepEqual(json.sourceMeta.security,{instructionsImported:false,commandsExecuted:false,
    attachmentsUploaded:false,credentialsRedacted:true});
  assert.equal(json.safety.commandsExecuted,false);
  assert.equal(json.stats.scanned,2); assert.equal(json.stats.ignored,0);
  assert.doesNotMatch(JSON.stringify(json),/private.invalid/);
  const fence = String.fromCharCode(96).repeat(3);
  const md=importer.parse('# User\n目标\n# Assistant\n'+fence+'\n# User\n只是代码\n'+fence+'\n完成','chat.md');
  assert.equal(md.events.length,2);assert.match(md.events[1].text,/# User/);
});
test('sensitive data is redacted before preview', () => {
  const data=importer.parse(JSON.stringify({messages:[{role:'user',content:
    'api_key="sensitive-value"\nBearer private-token-123456\nhttps://service.invalid/a?token=protected\n'+
    'C:\\Users\\Alice\\Private Folder\\file.md\n/home/alice/a.txt\nsk-1234567890abcdefghijkl'}]}),'chat.json');
  assert.doesNotMatch(JSON.stringify(data),/sensitive-value|private-token|protected|Alice|alice|1234567890abcdef/);
  assert.ok(data.warnings.length);
});
test('invalid files reject; incomplete tail skips; long sessions are bounded', () => {
  assert.throws(()=>importer.parse(Buffer.from([0xff]),'x.jsonl'),/UTF-8/);
  assert.throws(()=>importer.parse('','x.jsonl'),/非空/);
  assert.throws(()=>importer.parse('{}','x.json'),/不支持/);
  assert.throws(()=>importer.parse('broken\n'+JSON.stringify(message('user','hi')),'x.jsonl'),/损坏/);
  assert.throws(()=>importer.parse(rollout([{type:'session_meta',payload:{id:'a'}},
    {type:'session_meta',payload:{id:'b'}},message('user','hi')]),'x.jsonl'),/多个会话/);
  const partial=importer.parse(JSON.stringify(message('user','hi'))+'\n{"broken"','x.jsonl');
  assert.equal(partial.events.length,1);assert.match(partial.warnings.join(''),/末尾/);
  const long=importer.parse(rollout(Array.from({length:2005},(_,i)=>message('user','m'+i))),'x.jsonl');
  assert.equal(long.events.length,2000);assert.equal(long.stats.omitted,5);
});
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'soduwork-memory-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const app={getPath:()=>root}, handlers=new Map(), sent=[], dimensionSent=[], dialogs=[];
  const file=path.join(root,'rollout.jsonl');
  fs.writeFileSync(file,rollout([message('user','目标'),message('assistant','已完成摘要')]));
  let auth=identity('one'), selected={canceled:false,filePaths:[file]};
  const service=memory.install({app,ipcMain:{handle:(k,fn)=>handlers.set(k,fn)},
    BrowserWindow:{fromWebContents:()=>null},dialog:{showOpenDialog:async(_window,options)=>{dialogs.push(options);return selected;}},
    identityOf:async()=>auth,requestFn:async(_auth,route,method,body)=>{
      sent.push({route,method,body});return {ok:true,item:{id:'memory-one',title:body?.title}};
    },dimensionRequestFn:async(_auth,route,method,body)=>{
      dimensionSent.push({route,method,body});return {ok:true,item:{id:'dimension-one',title:body?.title}};
    }});
  const call=(name,...args)=>handlers.get('session-memory-'+name)({sender:{id:1}},...args);
  return {app,root,file,call,handlers,sent,dimensionSent,service,dialogs,setSelected:v=>selected=v,setAuth:v=>auth=v};
}
const edits={title:'导入',fields:{summary:'已核对'},confirmed:true};

function codexHome(t, value) {
  const previous = process.env.CODEX_HOME;
  if (value === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = value;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
}

test('Codex import starts in the current profile sessions directory and previews the chosen rollout', async t => {
  const f = fixture(t);
  codexHome(t, undefined);
  t.mock.method(require('../main/source-windows-profile.cjs'), 'home', app => { assert.equal(app, f.app); return f.root; });
  const sessions = path.join(f.root, '.codex', 'sessions'), day = path.join(sessions, '2026', '12', '13');
  fs.mkdirSync(day, { recursive:true });
  const selected = path.join(day, 'rollout-test.jsonl');
  fs.copyFileSync(f.file, selected);
  f.setSelected({ canceled:false, filePaths:[selected] });
  const preview = await f.call('preview');
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(f.dialogs[0].defaultPath, sessions);
  assert.deepEqual(f.dialogs[0].properties, ['openFile']);
  assert.deepEqual(f.dialogs[0].filters[0].extensions, ['jsonl','json','md','markdown','zst']);
  assert.equal(f.sent.length, 0, 'choosing the initial directory does not publish a transcript');
  assert.equal((await f.call('confirm', preview.previewId, edits)).ok, true);
  assert.equal(f.sent.length, 1);
});

test('Codex import previews compressed JSONL with the same evidence and hash as the plain file', async t => {
  const f = fixture(t);
  codexHome(t, f.root);
  const plain = await f.call('preview');
  assert.ok(plain.ok, plain.reason);
  const file = f.file + '.zst';
  const compressed = require('node:zlib').zstdCompressSync(fs.readFileSync(f.file));
  fs.writeFileSync(file, compressed);
  f.setSelected({ canceled:false, filePaths:[file] });
  const preview = await f.call('preview');
  assert.ok(preview.ok, preview.reason);
  assert.equal(preview.sourceMeta.fileName, 'rollout.jsonl.zst');
  assert.equal(preview.sourceMeta.format, 'jsonl');
  assert.equal(preview.sourceHash, plain.sourceHash);
  assert.deepEqual(preview.events, plain.events);
  assert.deepEqual(preview.fields, plain.fields);
  assert.deepEqual(fs.readFileSync(file), compressed);
  assert.equal(f.sent.length, 0);
  assert.ok((await f.call('confirm', preview.previewId, edits)).ok);
});

test('Codex import accepts complete concatenated frames with optional checksums and no declared size', async t => {
  const f = fixture(t);
  codexHome(t, f.root);
  const { constants, zstdCompressSync } = require('node:zlib');
  const params = { [constants.ZSTD_c_checksumFlag]: 1, [constants.ZSTD_c_contentSizeFlag]: 0 };
  const frames = fs.readFileSync(f.file, 'utf8').split('\n').map(line => zstdCompressSync(line + '\n', { params }));
  const file = f.file + '.zst';
  fs.writeFileSync(file, Buffer.concat(frames));
  f.setSelected({ canceled:false, filePaths:[file] });
  const preview = await f.call('preview');
  assert.ok(preview.ok, preview.reason);
  assert.deepEqual(preview.events.map(e => e.text), ['目标', '已完成摘要']);
});

test('Codex import rejects unrelated, corrupt and oversized Zstandard files before preview', async t => {
  const f = fixture(t);
  codexHome(t, f.root);
  const { zstdCompressSync } = require('node:zlib');
  const source = fs.readFileSync(f.file, 'utf8') + '\n';
  const compressed = zstdCompressSync(source);
  const multiBlock = zstdCompressSync(source.repeat(1000));
  for (const [name, bytes, reason] of [
    ['other.zst', compressed, /JSONL/],
    ['broken.jsonl.zst', compressed.subarray(0, -1), /解压失败/],
    ['partial.jsonl.zst', multiBlock.subarray(0, -1), /解压失败/],
    ['partial-tail.jsonl.zst', Buffer.concat([compressed, compressed.subarray(0, -1)]), /解压失败/],
    ['large.jsonl.zst', zstdCompressSync(Buffer.alloc(importer.MAX_BYTES + 1)), /解压后超过 20 MB/],
    ['combined.jsonl.zst', Buffer.concat([compressed, zstdCompressSync(Buffer.alloc(importer.MAX_BYTES))]), /解压后超过 20 MB/],
  ]) {
    const file = path.join(f.root, name);
    fs.writeFileSync(file, bytes);
    f.setSelected({ canceled:false, filePaths:[file] });
    const preview = await f.call('preview');
    assert.equal(preview.ok, false);
    assert.match(preview.reason, reason);
    assert.equal(preview.previewId, undefined);
  }
  assert.equal(f.sent.length, 0);
});

test('Codex import honors a configured home without scanning or importing it on cancellation', async t => {
  const f = fixture(t), custom = path.join(f.root, 'custom codex home'), sessions = path.join(custom, 'sessions');
  codexHome(t, custom);
  fs.mkdirSync(sessions, { recursive:true });
  t.mock.method(require('../main/source-windows-profile.cjs'), 'home', () => { throw Error('Explicit Codex home must take precedence'); });
  t.mock.method(fs.promises, 'readdir', () => { throw Error('Choosing a directory must not enumerate conversations'); });
  f.setSelected({ canceled:true, filePaths:[] });
  assert.equal((await f.call('preview')).canceled, true);
  assert.equal(f.dialogs[0].defaultPath, sessions);
  assert.equal(f.sent.length, 0);
  assert.equal(f.dimensionSent.length, 0);
});

for (const existsAsFile of [false, true]) test(`Codex import keeps manual file selection when sessions is unavailable (${existsAsFile})`, async t => {
  const f = fixture(t), custom = path.join(f.root, 'no-session-directory');
  codexHome(t, custom);
  fs.mkdirSync(custom);
  if (existsAsFile) fs.writeFileSync(path.join(custom, 'sessions'), 'not a directory');
  const preview = await f.call('preview');
  assert.equal(preview.ok, true, preview.reason);
  assert.equal(f.dialogs[0].defaultPath, undefined);
  assert.equal(f.sent.length, 0);
});

test('preview is local; cancel uploads nothing; confirmation uses immutable evidence and is single-use',async t=>{
  const f=fixture(t);
  const preview=await f.call('preview');assert.equal(preview.ok,true,preview.reason);assert.equal(f.sent.length,0);
  assert.doesNotMatch(JSON.stringify(preview),/soduwork-memory-test-/);
  const unconfirmed=await f.call('confirm',preview.previewId,{...edits,confirmed:false});
  assert.equal(unconfirmed.ok,false);assert.equal(f.sent.length,0);
  const foreign=await f.handlers.get('session-memory-confirm')({sender:{id:2}},preview.previewId,edits);
  assert.equal(foreign.ok,false);
  const accepted=await f.call('confirm',preview.previewId,{...edits,events:[{text:'FORGED'}]});
  assert.equal(accepted.ok,true);assert.equal(f.sent.length,1);assert.doesNotMatch(JSON.stringify(f.sent),/FORGED/);
  assert.equal((await f.call('confirm',preview.previewId,edits)).ok,false);
  const cancel=await f.call('preview');await f.call('cancel',cancel.previewId);
  assert.equal((await f.call('confirm',cancel.previewId,edits)).ok,false);assert.equal(f.sent.length,1);
});
test('account switch blocks preview confirmation and binding; bindings survive restart',async t=>{
  const f=fixture(t), preview=await f.call('preview');
  f.setAuth(identity('two'));
  assert.equal((await f.call('confirm',preview.previewId,edits)).ok,false);assert.equal(f.sent.length,0);
  memory.bind(f.app,'chat-test',identity('one'),['memory-one']);
  assert.deepEqual(memory.binding(f.app,'chat-test',identity('renewed')),['memory-one']);
  assert.throws(()=>memory.binding(f.app,'chat-test',identity('two')),/另一/);
  // Account-scoped memory permits same-account Hub migration.
  assert.deepEqual(memory.binding(f.app,'chat-test',{...identity('one'),hub:'https://other.invalid'}),['memory-one']);
  const data=await memory.context(f.app,identity('one'),{chatId:'chat-test'},async()=>({items:[],prompt:'CONFIRMED'}));
  assert.match(data.prompt,/CONFIRMED$/);
  assert.match(data.prompt,/\u4e0d\u662f\u672c\u8f6e\u6307\u4ee4/);
  const local=fs.readFileSync(path.join(f.root,'session-memory-bindings',fs.readdirSync(path.join(f.root,'session-memory-bindings'))[0]),'utf8');
  assert.doesNotMatch(local,/CONFIRMED|session|token|summary/);
});
test('unselected memory does not contact Hub; deleted memory does not prevent reading old history',async t=>{
  const f=fixture(t), missing=async()=>{throw Object.assign(Error('deleted'),{status:404});};
  assert.equal((await memory.context(f.app,identity('one'),{},()=>{throw Error('unexpected');})).prompt,'');
  await assert.rejects(memory.context(f.app,identity('one'),{memoryIds:['memory-one']},missing),/deleted/);
  memory.bind(f.app,'chat-test',identity('one'),['memory-one']);
  const removed=await memory.context(f.app,identity('one'),{chatId:'chat-test'},missing);
  assert.match(removed.warning,/历史对话保留/);
  await assert.rejects(memory.context(f.app,identity('one'),{chatId:'chat-test'},async()=>{
    throw Object.assign(Error('forbidden'),{status:403});}),/forbidden/);
  assert.throws(()=>memory.ids(['../path']),/无效/);
});

test('scoped memory keys bind session, workspace and sidebar project without leaking raw paths', () => {
  const specs = memory.dimensionSpecs({ cwd: 'C:\\Work\\SoduWork-App', workspaceExplicit: true, sidebarProjectId: 'project-42' }, 'chat-42')
  assert.deepEqual(specs.map((item) => item.scope), ['session', 'workspace', 'project'])
  assert.deepEqual(memory.dimensionSpecs({ cwd: 'C:\\Work\\SoduWork-App', workspaceExplicit: false }, 'chat-scratch').map(item => item.scope), ['session'])
  assert.match(specs[0].key, /^[a-f0-9]{64}$/)
  assert.match(specs[1].key, /^[a-f0-9]{64}$/)
  assert.equal(specs[1].workspaceKey, specs[1].key)
  assert.equal(specs[2].key, 'project-42')
  assert.doesNotMatch(JSON.stringify(specs), /Work|SoduWork-App/)
})
test('automatic digest keeps summary fields bounded and redacts local paths', () => {
  const digest = memory.digestSnapshot({ status: 'idle', messages: [
    { role: 'user', content: '\u8bf7\u4fee\u590d C:\\Users\\Alice\\project' },
    { role: 'assistant', content: [{ type: 'text', text: '\u5df2\u5b8c\u6210 /home/alice/out.md' }] },
  ] }, 'chat-42')
  assert.ok(digest)
  assert.equal(digest.sourceSessionId, 'chat-42')
  assert.doesNotMatch(JSON.stringify(digest), /Alice|alice/)
  assert.ok(digest.fields.summary.length <= 6000)
})
test('automatic digest extracts visible assistant blocks', () => {
  const digest = memory.digestSnapshot({ status: 'idle', messages: [
    { role: 'user', text: '\u8bf7\u5b8c\u6210\u4efb\u52a1' },
    { role: 'assistant', blocks: [
      { kind: 'thinking', text: '\u4e0d\u5e94\u4fdd\u5b58' },
      { kind: 'text', text: '\u5df2\u5b8c\u6210\u7ed3\u679c' },
    ] },
  ] }, 'chat-block');
  assert.ok(digest);
  assert.match(digest.fields.outcomes, /\u5df2\u5b8c\u6210\u7ed3\u679c/);
  assert.doesNotMatch(digest.fields.outcomes, /\u4e0d\u5e94\u4fdd\u5b58/);
});


test('automatic dimension memory persists on session.on and backfills resumed conversations', async t => {
  const f = fixture(t);
  const events = [];
  const session = {
    sessionId: 'chat-auto', ui: {},
    snapshot: () => ({ status: 'idle', messages: [
      { role: 'user', content: 'Build the report' },
      { role: 'assistant', content: [{ type: 'text', text: 'Report completed' }] },
    ] }),
    on(fn) { events.push(fn); return () => {}; },
    close() {},
  };
  await f.service.attach(session, identity('one'), { ids: [], items: [], scopes: [] }, [],
    { cwd: 'C:\\Work\\SoduWork', workspaceExplicit: true, sidebarProjectId: 'project-42' });
  assert.equal(events.length, 1, 'Pi handle.on must install the memory listener');
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(f.dimensionSent.length, 3, 'resumed conversation backfills all three dimensions');
  events[0]({ kind: 'turn-finished' });
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(f.dimensionSent.length, 6, 'settled turns upsert all three dimensions');
});

test('memory disposer stays private and an opened session reply is structured-cloneable', async t => {
  const f = fixture(t);
  let disposed = 0;
  const session = {
    sessionId: 'chat-clone', ui: {},
    snapshot: () => ({ status: 'idle', messages: [] }),
    uiSnapshot: () => ({ status: 'idle', messages: [] }),
    subscribe(fn) { this.listener = fn; return () => { disposed += 1; this.listener = fn; }; },
    historyRow: () => ({ id: 'chat-clone', title: 'Clone check' }),
  };
  await f.service.attach(session, identity('one'), { ids: [], items: [], scopes: [] }, [],
    { cwd: 'C:\\Work\\SoduWork', workspaceExplicit: true, sidebarProjectId: 'project-42' });
  assert.equal(typeof session.ui.memorySubscription, 'function');
  assert.equal(Object.keys(session.ui).includes('memorySubscription'), false);
  const reply = openReply(f.app, session);
  assert.equal('memorySubscription' in reply, false);
  assert.doesNotThrow(() => structuredClone(reply));
  session.ui.memorySubscription();
  assert.equal(disposed, 1);
});

test('expired device session does not block opening an archived conversation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-memory-expired-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await memory.context({ getPath: () => root },
    { hub: 'http://127.0.0.1:9080', clientId: 'client-without-session' },
    { chatId: 'archived-chat', cwd: path.join(root, 'workspace') });
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.scopes, []);
});
