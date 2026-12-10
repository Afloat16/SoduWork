'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const {buildSharedAutomation,scripts,styles}=require('./build-shared-automation.cjs');
const mobile=path.resolve(__dirname,'..'),client=path.resolve(mobile,'../client');

test('mobile moves the real schedule fields and preserves advanced choices across plugin rerenders',async()=>{
  const {JSDOM}=require('jsdom');
  const dom=new JSDOM('<main id="nchatScroll"><div id="mobileWorkCards"></div></main>',{
    url:'https://mobile.test',runScripts:'outside-only',pretendToBeVisual:true,
  });
  const win=dom.window,doc=win.document;
  try{
    win.HTMLElement.prototype.scrollIntoView=function(){};
    const methods=[{key:'audit',name:'Review',version:'1',inputs:[{key:'source',label:'Source',type:'text'}]}];
    win.soduWorkAPI=win.SoduWorkAPI={
      taskStorageKey:()=>'isolated-account',
      taskExecutionOptions:async()=>({substrates:[{key:'pc',name:'Computer'}],repos:[]}),
      parseTaskText:async()=>({title:'Review',note:'Confirm progress'}),
    };
    win._schmLoad=async()=>methods;
    win.eval(fs.readFileSync(path.join(mobile,'shared-conversation','automation-form.js'),'utf8'));
    for(const name of scripts) win.eval(fs.readFileSync(path.join(client,'components','panels',name),'utf8'));
    await win.WorkAutomationSheet.open({text:'每天9点汇总工作',host:doc.querySelector('#mobileWorkCards')});
    const form=()=>doc.querySelector('form.waz-mobile');
    const sections = Array.from(form().querySelector('.waz-fields').children).filter(node => node.matches('.waz-section'));
    assert.deepEqual(sections.slice(0,3).map(node => ['job','timing','execution'].find(kind =>
      node.classList.contains('waz-mobile-' + kind))), ['job','timing','execution']);
    assert(form().elements.every.isConnected);
    assert(form().querySelector('.waz-mobile-advanced').contains(form().elements.retryLimit));
    const more=form().querySelector('details');
    more.open=true;
    await new Promise(resolve=>setTimeout(resolve,5));
    form().elements.retryLimit.value='3';
    const method=form().elements.personalPluginKey;
    method.value='audit';
    method.dispatchEvent(new win.Event('change',{bubbles:true}));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert(form().querySelector('details').open);
    assert(form().querySelector('[data-waz-method-input="source"]'));
    assert.equal(form().elements.retryLimit.value,'3');
    assert.equal(form().querySelectorAll('[name=clockHour]').length,1);
    assert.equal(form().querySelectorAll('[name=enabled]').length,1);
  }finally{win.close();}
});


test('empty automation seats surface the directory reasons in both the field and the readiness summary', async () => {
  const {JSDOM} = require('jsdom');
  const dom = new JSDOM('<main id="conversation"></main>', {url:'https://mobile.test',runScripts:'outside-only',pretendToBeVisual:true});
  const win = dom.window, doc = win.document;
  try {
    win.HTMLElement.prototype.scrollIntoView = function () {};
    const reason = '电脑 · 测试电脑未接入 Agent\n云端 · 尚未接入个人云端执行机';
    const computerOnly = '当前可选工作电脑，暂无可用的云端执行机。';
    let ready = false;
    win.soduWorkAPI = win.SoduWorkAPI = {
      taskStorageKey: () => 'isolated-availability',
      taskExecutionOptions: async () => ready
        ? {substrates:[{key:'runner:mine:pi',name:'测试电脑',available:true}],availability:{agentReason:computerOnly}}
        : {substrates:[],availability:{agentReason:reason}},
      parseTaskText: async () => ({title:'定时核验',note:'回复测试结果'}),
    };
    win.eval(fs.readFileSync(path.join(mobile,'shared-conversation','automation-form.js'),'utf8'));
    for (const name of scripts) win.eval(fs.readFileSync(path.join(client,'components','panels',name),'utf8'));
    await win.WorkAutomationSheet.open({text:'每天9点汇总工作',host:doc.querySelector('main')});
    await new Promise(resolve=>setTimeout(resolve,0));
    const field = () => doc.querySelector('[name=assigneeId]').closest('.waz-field');
    assert.equal(field().querySelector('small').textContent,reason);
    assert.equal(doc.querySelector('#wazProbe small').textContent,reason);
    assert.equal(doc.querySelector('[data-waz-save]').disabled,true);
    ready = true;
    field().querySelector('[data-waz-reload-agents]').click();
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(doc.querySelector('[data-waz-save]').disabled,false);
    assert.equal(field().querySelector('small').textContent,computerOnly);
    assert.notEqual(doc.querySelector('#wazProbe small').textContent,computerOnly);
    assert.ok(!doc.querySelector('form.waz-form').textContent.includes(reason));
  } finally { win.close(); }
});

test('automation build reuses desktop source bytes and has no Electron API',()=>{
  const target=path.join(mobile,'build/automation-contract-test');
  buildSharedAutomation(target);
  const manifest=JSON.parse(fs.readFileSync(path.join(target,'sources.json')));
  for(const name of [...scripts,...styles]) {
    const pc=fs.readFileSync(path.join(client,'components/panels',name));
    assert.deepEqual(fs.readFileSync(path.join(target,'pc',name)),pc);
    assert.equal(manifest.sources.find(r=>r.path.endsWith('/'+name)).sha256,crypto.createHash('sha256').update(pc).digest('hex'));
  }
  const html=fs.readFileSync(path.join(target,'index.html'),'utf8');
  assert.ok(html.includes('href="action-theme.css"'));
  assert.deepEqual(fs.readFileSync(path.join(target,'action-theme.css')),fs.readFileSync(path.join(mobile,'shared-conversation/action-theme.css')));
  assert.ok(html.includes('work-automation-sheet.js'));
  for (const name of ['form-select.js','form-select.css']) {
    assert.ok(html.includes(name));
    assert.deepEqual(fs.readFileSync(path.join(target,name)),fs.readFileSync(path.join(mobile,'shared-conversation',name)));
  }
  assert.ok(!html.includes('preload.js'));
  assert.ok(!html.includes('desk-boot.js'));
  assert.throws(()=>buildSharedAutomation(path.resolve(mobile,'../client')),/Output must stay/);
});

test('mobile reuses PC rhythm and binding interpretation without custom parser',()=>{
  const context={addEventListener(){},Intl,Date,Map,Set,console};
  const window=context.window=context;vm.createContext(context);
  for(const name of scripts)
    vm.runInContext(fs.readFileSync(path.join(client,'components/panels',name),'utf8'),context);
  const catalogs={seed:{},agents:[{id:'runner:mine:pi',name:'Pi',available:true}],repos:[],methods:[]};
  const draft=window.WorkAutomationSheet.draft({title:'每日摘要',note:'整理昨日工作'},'每天上午9点整理工作',
    {enabled:false},catalogs);
  assert.equal(draft.every,'daily');assert.equal(draft.atHour,9);assert.equal(draft.atMinute,0);
  assert.equal(draft.assigneeId,'runner:mine:pi');assert.equal(draft.enabled,false);
  const refined=window.WorkAutomationSheet.draft({title:'每日摘要',note:'整理昨日工作'},'改成每周五下午3点',draft,catalogs);
  assert.equal(refined.every,'weekly');assert.equal(refined.weekday,5);assert.equal(refined.atHour,15);
  assert.equal(refined.assigneeId,draft.assigneeId);
  assert.equal(window.WorkAutomationSheet.bodyOf(refined,catalogs).enabled,false);
});

test('automation bridge rejects wrong source, origin and channel',async()=>{
  const listeners={},posted=[],appearance=[];
  const parent={postMessage:(body,origin)=>posted.push({body,origin})};
  const window={parent,addEventListener:(name,fn)=>listeners[name]=fn,dispatchEvent:e=>appearance.push(e.detail)};
  vm.runInNewContext(fs.readFileSync(path.join(mobile,'shared-automation/bridge.js'),'utf8'),
    {window,location:{origin:'http://10.1.2.3:18893',hash:'#channel=unique'},URLSearchParams,Map,Promise,setTimeout,clearTimeout,CustomEvent});
  const pending=window.MobileAutomationBridge.call('models');
  const id=posted[0].body.id;let settled=false;pending.then(()=>settled=true);
  const data={channel:'unique',type:'soduwork-automation-host',id,result:{ok:true}};
  listeners.message({origin:'https://foreign',source:parent,data});
  listeners.message({origin:'http://10.1.2.3:18893',source:{},data});
  listeners.message({origin:'http://10.1.2.3:18893',source:parent,data:{...data,channel:'wrong'}});
  await Promise.resolve();assert.equal(settled,false);
  listeners.message({origin:'http://10.1.2.3:18893',source:parent,data});
  assert.deepEqual(await pending,{ok:true});
  assert.equal(posted[0].origin,'http://10.1.2.3:18893');
  const change={channel:'unique',type:'soduwork-automation-host',event:'appearance',dark:true,accent:'green'};
  listeners.message({origin:'https://foreign',source:parent,data:change});
  listeners.message({origin:posted[0].origin,source:{},data:change});
  listeners.message({origin:posted[0].origin,source:parent,data:{...change,channel:'wrong'}});
  assert.deepEqual(appearance,[]);
  listeners.message({origin:posted[0].origin,source:parent,data:change});
  assert.deepEqual(appearance,[change]);
});

test('requirement automation drafts preserve PC provenance, scope and replay identity', async () => {
  const { JSDOM } = require('jsdom');
  const shell = '<main><section id="intro"></section><section id="conversation"></section>' +
    '<p id="notice"></p></main><form id="composer"><textarea id="instruction"></textarea>' +
    '<select id="model"><option value="">Default</option></select><button id="send"></button></form>';
  const mount = async (version, priorStorage) => {
    const dom = new JSDOM(shell, { url: 'https://mobile.test', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window;
    try {
      for (const [key, value] of priorStorage) win.sessionStorage.setItem(key, value);
      win.HTMLElement.prototype.scrollIntoView = function () {};
      const source = { id: 'requirement-a', title: 'Quarterly review', requirementVersion: version };
      const writes = [];
      win.MobileAutomationBridge = {
        async call(method, payload) {
          if (method === 'ready') return {
            identity: 'account-a', requirementSeed: {
              cardId: crypto.randomUUID(), sourceRequirement: source, proposal: {
                title: source.title, note: 'Review the numbers', acceptance: ['Include totals'], enabled: false,
              },
            },
          };
          if (method === 'models') return { usable: [] };
          if (method === 'executionOptions') return { substrates: [{ key: 'pc', name: 'Computer' }], repos: [] };
          if (method === 'preflight') { writes.push([method,payload]); return { state:'ready' }; }
          if (method === 'create') { writes.push([method,payload]); return { id:'schedule-a',enabled:false }; }
          if (method === 'update') { writes.push([method,payload]); return { id:payload.id, ...payload.changes }; }
          if (method === 'parse') return {};
          throw Error('Unexpected bridge request: ' + method);
        },
      };
      for (const file of scripts) {
        win.eval(fs.readFileSync(path.join(client, 'components/panels', file), 'utf8'));
      }
      win.eval(fs.readFileSync(path.join(mobile, 'shared-automation/entry.js'), 'utf8'));
      for (let i = 0; i < 50 && !win.WorkAutomationSheet.capture()?.proposal; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const card = win.WorkAutomationSheet.capture();
      assert.equal(card?.proposal?.title, source.title, win.document.querySelector('#notice').textContent);
      assert.equal(card.proposal.enabled, false);
      assert.deepEqual(Array.from(card.proposal.acceptance), ['Include totals']);
      assert.ok(card.cardId);
      const storageKey = 'soduwork-mobile-automation:account-a:requirement:requirement-a:' + version;
      assert.ok(win.sessionStorage.getItem(storageKey));
      const storage = [[storageKey, win.sessionStorage.getItem(storageKey)]];
      for (const [field, choice] of [['every', 'daily'], ['clockHour', '09'], ['clockMinute', '00']]) {
        const select = win.document.querySelector('[name=' + field + ']');
        const option = [...select.options].find(item => item.value === choice || (item.value && Number(item.value) === Number(choice)));
        assert.ok(option, field);
        select.value = option.value;
        select.dispatchEvent(new win.Event('change', {bubbles:true}));
      }
      const submit = win.document.querySelector('[data-waz-save]');
      assert.equal(submit.textContent, '保存草稿');
      submit.click();
      for (let i=0; i<60 && !writes.some(([name])=>name==='create'); i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(writes.some(([name])=>name==='preflight'), win.document.querySelector('#wazError')?.textContent || win.document.querySelector('#wazProbe')?.textContent);
      const request = writes.find(([name])=>name==='create')?.[1];
      assert.ok(request, win.document.querySelector('#wazError')?.textContent);
      assert.equal(request.sourceRequirement.id, source.id);
      assert.equal(request.sourceRequirement.requirementVersion, version);
      assert.equal(request.creationRequestId, card.cardId);
      assert.equal(request.enabled, false);
      const edit = win.document.querySelector('[data-waz-edit]');
      if (edit) {
        edit.click();
        const title = win.document.querySelector('[name=title]');
        title.value = 'Updated quarterly review';
        title.dispatchEvent(new win.Event('input', {bubbles:true}));
        win.document.querySelector('[data-waz-save]').click();
        for (let i=0; i<60 && !writes.some(([name])=>name==='update'); i++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      } else {
        await win.SoduWorkAPI.updateSchedule('schedule-a', {title:'Updated quarterly review'});
      }
      const edited = writes.find(([name])=>name==='update')?.[1];
      assert.ok(edited, win.document.querySelector('#wazError')?.textContent);
      assert.equal(edited.id, 'schedule-a');
      assert.deepEqual(Object.keys(edited.changes), ['title']);
      assert.equal(edited.changes.title, 'Updated quarterly review');
      return { cardId: card.cardId, storage };
    } finally {
      win.close();
    }
  };
  const first = await mount(4, []);
  assert.equal((await mount(4, first.storage)).cardId, first.cardId);
  assert.notEqual((await mount(5, first.storage)).cardId, first.cardId);
});
