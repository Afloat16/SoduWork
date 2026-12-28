'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const { create } = require('../e2e/fixtures/resumed-pi.cjs');
const policy = require('../main/access-control/policy');
const browser = require('../main/conversation/browser-lookup.cjs');
const native = require('../main/conversation/provider-search.cjs');
const catalog = require('../main/conversation/available-chat-models.cjs');
const clock = require('../main/conversation/turn-clock.cjs');
const sources = require('../main/conversation/fresh-sources.cjs');
const locale = require('../main/native-locale.cjs');
const question = '目前最新的模型有哪些';
const guide = path.resolve(__dirname, '../../skills/browser-use');
const source = {title:'Releases',url:'https://example.org/releases',text:'Release X-21 is available. Unrelated internal fixture marker.'};

async function open(t, {mode='full', tools=false, skill=guide, enabled=true, nativeSearch=false} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-pi-'));
  const old = locale.getLocale();
  locale.setLocale('zh-CN');
  if (skill === 'hub') {
    skill = path.join(root,'skill-cache','a'.repeat(64),'skills','browser-use');
    fs.mkdirSync(skill,{recursive:true});
    fs.copyFileSync(path.join(guide,'SKILL.md'),path.join(skill,'SKILL.md'));
  }
  const f = await create(root, {modelOptions:{contextWindow:8192, maxOutputTokens:1024, capabilityProfile:{
    toolCalling:{state:tools?'supported':'unsupported'},
    ...(nativeSearch ? {webSearch:{state:'supported',format:'zhipu'}} : {})}}});
  t.after(async () => {locale.setLocale(old); await f.close(); fs.rmSync(root,{recursive:true,force:true});});
  const h = await f.open({resumePath:'', noExtensions:false, skillDirs:skill?[skill]:[],
    capabilityIds:enabled?['browser']:[], accessPolicy:policy.create(mode,f.cwd)});
  const submit = async text => {
    const result = await h.submit(text,[]).completion;
    assert.equal(result.ok,true,result.reason);
    return JSON.stringify(h.snapshot().messages.at(-1));
  };
  return {f,h,submit};
}

test('Pi uses the current device calendar on every new turn without archiving a clock', async t => {
  const now = clock.now;
  let day = 30;
  t.mock.method(clock,'now',()=>now(new Date(2032,11,day,23,45,0)));
  const {f,submit} = await open(t);
  t.mock.method(browser,'lookup',async()=>assert.fail('unexpected public lookup'));
  await submit('今天几号');
  day = 32;
  await submit('什么是大语言模型？');
  assert.match(f.requests[0].messages[0].content,/2032-12-30T23:45:00[+-]\d\d:\d\d/);
  assert.match(f.requests[1].messages[0].content,/2033-01-01T23:45:00/);
  assert.doesNotMatch(JSON.stringify(f.requests[1]), /2032-12-30/);
  assert.equal(f.requests[1].messages[0].content.split('<soduwork-current-time>').length,2);
  assert.doesNotMatch(archive(f),/soduwork-current-time/);
});

function archive(f) {
  return fs.readdirSync(f.agentDir,{recursive:true}).filter(n=>n.endsWith('.jsonl'))
    .map(n=>fs.readFileSync(path.join(f.agentDir,n),'utf8')).join('\n');
}

for (const tools of [false,true]) test('checked sources, original history and no stale list with toolCalling=' + tools,async t=>{
  const {f,submit} = await open(t,{tools});
  const lookup=t.mock.method(browser,'lookup',async request=>{
    assert.equal(request.topic,'models');
    assert.equal(request.skillDir,guide);
    assert.ok(!request.signal.aborted);
    return [source];
  });
  f.reply(()=>({text:'1|Release X-21 is available.\n1|FAKE\n5|UNKNOWN\n截至 2025 年初，最新模型是 OLD-1'}));
  const first = await submit(question);
  assert.match(first,/Release X-21 is available/);
  assert.match(first,/example.org\/releases/);
  assert.doesNotMatch(first,/OLD-1|FAKE|UNKNOWN|fixture marker/);
  assert.deepEqual(f.requests[0].messages.map(m=>m.role),['system','user']);
  assert.equal(f.requests[0].tools,undefined);
  assert.match(JSON.stringify(f.requests[0]),/fixture marker/);
  assert.doesNotMatch(archive(f),/OLD-1|fixture marker|soduwork-current-time/);
  assert.match(archive(f),new RegExp(question));
  f.reply(()=>({text:'ordinary'}));
  await submit('把“最新模型”翻译成英文');
  assert.equal(Boolean(f.requests[1].tools?.length),tools);
  assert.doesNotMatch(JSON.stringify(f.requests[1]),/fixture marker/);
  assert.equal(lookup.mock.callCount(),1);
});

test('offline, absent evidence, model fabrications and model-requested tool calls fail closed',async t=>{
  const {f,submit} = await open(t,{tools:true});
  const lookup=t.mock.method(browser,'lookup',async()=>[]);
  assert.match(await submit('不要联网，'+question),/按要求未联网/);
  assert.equal(lookup.mock.callCount(),0);
  assert.match(await submit(question),/无法确认/);
  assert.equal(f.requests.length,0);
  lookup.mock.mockImplementation(async()=>[source]);
  f.reply(()=>({text:'截至 2025 年初，最新的是 OLD-1'}));
  const fallback=await submit(question);
  assert.match(fallback,/无法确认/);
  assert.doesNotMatch(fallback,/OLD-1/);
  f.reply(()=>({tool:'web_search',args:{query:'must not run'}}));
  assert.match(await submit(question),/无法确认/);
  assert.equal(fs.existsSync(f.executed),false);
  assert.doesNotMatch(archive(f),/OLD-1|must not run/);
});

test('browser authorization requires full access, an active grant and the bundled directory',async t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'personal-browser-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const skill=path.join(root,'browser-use');
  fs.mkdirSync(skill);fs.copyFileSync(path.join(guide,'SKILL.md'),path.join(skill,'SKILL.md'));
  const lookup=t.mock.method(browser,'lookup',async()=>[source]);
  for(const opts of [{mode:'readonly'},{mode:'standard'},{enabled:false},{skill:null},{skill}]){
    await t.test(JSON.stringify(Object.keys(opts))+' '+String(opts.mode||opts.enabled||!!opts.skill),async t=>{
      const {f,submit}=await open(t,opts);
      assert.match(await submit(question),/无法确认/);
      assert.equal(f.requests.length,0);
    });
  }
  assert.equal(lookup.mock.callCount(),0);
});

test('native evidence avoids a second search and missing evidence falls back to Browser Use',async t=>{
  const {f,submit}=await open(t,{nativeSearch:true});
  const fallback=t.mock.method(browser,'lookup',async()=>[source]);
  const upstream=t.mock.method(native,'lookup',async ({onUsage})=>{
    onUsage({usage:{input:1,output:2,totalTokens:3}});
    return [source];
  });
  f.reply(()=>({text:'1|Release X-21 is available.'}));
  const response = await submit(question);
  assert.match(response,/Release X-21/);
  assert.equal(JSON.parse(response).usage.totalTokens,31);
  assert.equal(fallback.mock.callCount(),0);
  upstream.mock.mockImplementation(async()=>[]);
  await submit(question);
  assert.equal(fallback.mock.callCount(),1);
  assert.equal(upstream.mock.callCount(),2);
});

test('a pinned Hub guide never supplies executable code and access changes stop the active lookup', {timeout:10000},async t=>{
  const {f,h}=await open(t,{skill:'hub'});
  const started=Promise.withResolvers();
  t.mock.method(browser,'lookup',({signal,skillDir})=>new Promise(resolve=>{
    started.resolve(skillDir);
    signal.addEventListener('abort',()=>resolve([source]),{once:true});
  }));
  const work=h.submit(question,[]).completion;
  assert.equal(await started.promise,guide);
  const before=h.snapshot().accessPolicy;
  const change=await h.setAccessPolicy(policy.next('readonly',f.cwd,before,before.revision),before.revision);
  assert.ok(change.ok, change.reason);
  await work;
  assert.equal(f.requests.length,0);
  assert.doesNotMatch(archive(f),/fixture marker|example.org/);
});

test('account catalog stays off public search and away from inference',async t=>{
  const {f,submit}=await open(t);
  const lookup=t.mock.method(browser,'lookup',async()=>[]);
  t.mock.method(catalog,'list',async()=>({names:['Managed model'],partial:true,localCount:2}));
  const response=await submit('我在 SoduWork 里能用哪些模型？');
  assert.match(response,/Managed model/);
  assert.match(response,/未能完整刷新/);
  assert.equal(f.requests.length,0);
  assert.equal(lookup.mock.callCount(),0);
});

test('cancel interrupts an in-flight lookup and cannot deliver its late result', {timeout:10000},async t=>{
  const {f,h}=await open(t,{nativeSearch:true});
  t.mock.method(native,'lookup',async ({onUsage})=>{
    onUsage({usage:{input:1,output:2,totalTokens:3}});
    return [];
  });
  const started=Promise.withResolvers();
  t.mock.method(browser,'lookup',({signal})=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>resolve([source]),{once:true});
    started.resolve();
  }));
  const work=h.submit(question,[]).completion;
  await started.promise;
  h.cancel();
  const result=await work;
  assert.ok(result.cancelled||result.manualStop);
  assert.equal(f.requests.length,0);
  assert.doesNotMatch(JSON.stringify(h.snapshot()),/example.org|fixture marker/);
  // The UI hides a canceled empty assistant. Its archived usage still belongs
  // to the actual native search that completed before cancellation.
  assert.match(archive(f),/"totalTokens":3/);
});

test('bounded sources and quote binding reject unsupported records, links and document instructions',()=>{
  const rows=sources.sources([source, source, {...source,url:'file:///bad'}, {...source,url:'https://localhost/a'}]);
  assert.equal(rows.length,1);
  assert.equal(sources.extraction({contextWindow:1024},question,'now',rows),null);
  const output=sources.format(rows,'1|Fabrication\n2|Release X-21','2030-01-01',{unverified:'unknown'});
  assert.match(output,/unknown/);
  assert.doesNotMatch(output,/Fabrication|Release X-21/);
});

test('an extraction on a small model budgets UTF-8 evidence and rejects unseen or mixed-source text',()=>{
  const articles=[{...source,text:'更新版本“示例”'.repeat(180)+'Hidden product'}, {...source,text:'Another product'}];
  const {input,visible}=sources.extraction({contextWindow:4096,maxTokens:1024},question,'now',articles);
  const wire=JSON.stringify(input.messages);
  assert.ok(Buffer.byteLength(wire)<4096-1024);
  assert.doesNotMatch(wire,/Hidden product/);
  const text=sources.format(visible,'1|Hidden product\n1|Another product','2030-01-01',{unverified:'unknown'});
  assert.match(text,/unknown/);
  assert.doesNotMatch(text,/product/);
});
