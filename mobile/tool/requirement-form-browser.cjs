'use strict';

// Browser-only layout and controller integration. The host below uses isolated in-memory fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');
const {buildSharedConversation} = require('./build-shared-conversation.cjs');
const {chromium} = require(process.env.SODUWORK_TEST_PLAYWRIGHT || 'playwright');
const origin = 'https://form-fixture.invalid';
const channel = 'fixture-requirement-form-0123456789';

function installHost(nonce) {
  window.fixtureWrites = [];
  window.SoduWorkNativeBridge = {postMessage(raw) {
    const message = JSON.parse(raw);
    const {method,args} = message;
    let result = {ok:true,items:[],usable:[]};
    if (method === 'ready') result = {scope:'fixture:owner',identity:'fixture:owner:device',taskId:'',title:'测试会话',nativeComposer:false,locale:'zh-CN',executionMode:'cloud'};
    if (method === 'catalog') result = {models:{usable:[]},targets:{targets:[]}};
    if (method === 'poll') result = {ok:true,status:'idle',items:[],canSend:true};
    if (method === 'mates') result = {ok:true,mates:[{id:'fixture-mate',name:'资料协作负责人',hasBox:true,deviceCount:1}]};
    if (method === 'workForm') {
      if (args.operation === 'parseRequirement') result = {title:'起草交付记录',note:'整理资料',checklist:['核对三项材料']};
      if (args.operation === 'createRequirement') {
        window.fixtureWrites.push(args);
        const task = {...args.body,id:args.body.id || args.body.taskId,assigneeName:'资料协作负责人'};
        result = {ok:true,task,targetName:'资料协作负责人'};
      }
      if (args.operation === 'uploadRequirementAttachment') {
        window.fixtureWrites.push(args);result={ok:true,id:'isolated-material',filename:args.file.name};
      }
    }
    queueMicrotask(() => window.soduWorkNativeReceive(JSON.stringify({channel:nonce,type:'soduwork-conversation-host',id:message.id,result})));
  }};
}

async function checkViewport(browser, assets, width) {
  const context = await browser.newContext({viewport:{width,height:780},isMobile:true,hasTouch:true,deviceScaleFactor:1});
  try {
    const errors = [],unexpected = [];
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror',e => errors.push(e.message));
    await page.route('**/*',async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {unexpected.push(url.origin);return route.abort();}
      const file = path.resolve(assets,'.'+decodeURIComponent(url.pathname));
      if (!file.startsWith(assets + path.sep)) return route.abort();
      try { await route.fulfill({path:file}); } catch { await route.fulfill({status:404,body:''}); }
    });
    await page.addInitScript(installHost,channel);
    await page.goto(origin+'/index.html');
    await page.evaluate(nonce=>window.soduWorkNativeActivate(nonce),channel);
    await page.waitForFunction(()=>document.documentElement.dataset.conversationReady==='true');
    await page.evaluate(()=>window.SoduWorkMobileWorkCards.open(
      {id:'work.requirement.create',text:'起草一份进展记录'},
      {files:[new File(['original file bytes'],'验收材料.txt',{type:'text/plain'})]}
    ));
    const find=selector=>page.locator(selector);
    const title=find('textarea#cpTitle');
    await title.waitFor();
    const titleHelp=find('#cpTitleLimit');
    if (await titleHelp.count()) {
      assert.equal(await title.getAttribute('aria-describedby'),'cpTitleLimit');
      const group=await title.evaluate(field=>{
        const root=field.closest('.wes-sheet');
        const help=root.querySelector('#cpTitleLimit');
        const firstLabel=root.querySelector('label[for=cpTitle]');
        const nextLabel=root.querySelector('label[for=cpNote]');
        const visibility=root.querySelector('#cpVisibilityHint');
        return {
          corner:getComputedStyle(firstLabel).borderTopLeftRadius,
          sameCard:getComputedStyle(help).backgroundColor===getComputedStyle(field).backgroundColor,
          titleGap:help.getBoundingClientRect().top-field.getBoundingClientRect().bottom,
          noteGap:nextLabel.getBoundingClientRect().top-help.getBoundingClientRect().bottom,
          visibilityPadding:parseFloat(getComputedStyle(visibility).paddingLeft)
        };
      });
      assert.equal(group.corner,'14px');
      assert.ok(group.sameCard);
      assert.ok(Math.abs(group.titleGap)<1 && Math.abs(group.noteGap)<1);
      assert.ok(group.visibilityPadding>=12);
      const normalHelpColor=await titleHelp.evaluate(node=>getComputedStyle(node).color);
      await title.fill('测'.repeat(201));
      assert.equal(await title.getAttribute('aria-invalid'),'true');
      assert.ok(await titleHelp.isVisible());
      assert.notEqual(await titleHelp.evaluate(node=>getComputedStyle(node).color),normalHelpColor);
      assert.deepEqual(await page.evaluate(()=>window.fixtureWrites),[]);
    }
    const longTitle='核对本周项目资料和交付进度'.repeat(6);
    await title.fill(longTitle+'\n完结');
    const expectedTitle=longTitle+' 完结';
    assert.equal(await title.inputValue(),expectedTitle);
    const geometry=await title.evaluate(t=>({h:t.clientHeight,content:t.scrollHeight,width:innerWidth,host:t.closest('.wes-sheet').scrollWidth,visible:t.closest('.wes-sheet').clientWidth}));
    assert.equal(geometry.width,width);assert.ok(geometry.h>50 && geometry.content<=geometry.h+1,JSON.stringify(geometry));
    assert.ok(geometry.host<=geometry.visible+1,JSON.stringify(geometry));
    await title.press('Enter');assert.ok(await find('#cpNote').evaluate(n=>n===document.activeElement));
    await find('#cpNote').fill('产出最终记录，附上原始验收材料。');
    await find('#cpDue').fill('2026-12-15');
    const details=find('details.mobile-requirement-more');
    assert.equal(await details.evaluate(n=>n.open),false);
    await find('[data-selbtn="who"]').click();
    await find('[data-selsearch]').fill('协作');await find('[data-selv="who|mate:fixture-mate"]').click();
    assert.equal(await title.inputValue(),expectedTitle);
    assert.equal(await find('#cpDue').inputValue(),'2026-12-15');
    assert.match(await find('#wesAttachTray').innerText(),/验收材料/);
    await details.locator('summary').click();
    await find('[data-selbtn="prio"]').click();
    const priority=find('[data-selv^="prio|"]').first();const priorityKey=(await priority.getAttribute('data-selv')).split('|')[1];
    await priority.click();assert.equal(await details.evaluate(n=>n.open),true);
    await find('#cpKind').scrollIntoViewIfNeeded();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    await find('#cpKind').tap();
    const kOpt=find('.mobile-form-options [role=option]').nth(1);await kOpt.click();
    const kind=await find('#cpKind').inputValue();
    await find('#cpVisibility').tap();
    const vOpt=find('.mobile-form-options [role=option]').last();await vOpt.click();
    const visibility=await find('#cpVisibility').inputValue();
    await find('#cpTagsInput').fill('试运行');await find('#cpTagsInput').press('Enter');
    await details.locator('summary').click();
    await find('#cpCreate').click();
    await page.waitForFunction(()=>window.fixtureWrites.some(x=>x.operation==='uploadRequirementAttachment'));
    const writes=await page.evaluate(()=>window.fixtureWrites);
    const [creation]=writes.filter(r=>r.operation==='createRequirement');
    assert.equal(writes.filter(r=>r.operation==='createRequirement').length,1);const body=creation.body;
    assert.equal(body.title,expectedTitle);assert.equal(body.assigneeUserId,'fixture-mate');assert.equal(body.priority,priorityKey);
    assert.equal(body.kind,kind);assert.equal(body.visibility,visibility);assert.deepEqual(body.tags,['试运行']);
    assert.ok(await page.evaluate(due=>new Date(due).getDate()===15&&new Date(due).getMonth()===11&&new Date(due).getFullYear()===2026,body.due));
    assert.match(body.note,/最终记录/);assert.deepEqual(body.acceptanceCriteria,['核对三项材料']);
    const [attachment]=writes.filter(r=>r.operation==='uploadRequirementAttachment');
    assert.equal(attachment.file.name,'验收材料.txt');assert.equal(Buffer.from(attachment.file.data,'base64').toString(),'original file bytes');
    assert.equal(attachment.id,body.id||body.taskId);assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
    console.log('PASS',width,'px. Title, assignee, due, advanced fields, original bytes and one matching save.');
  } finally {await context.close();}
}

(async()=>{
  const assets=path.resolve(process.env.SODUWORK_TEST_SHARED_DIR || path.join(__dirname,'../build','requirement-browser-'+process.pid));
  if (!process.env.SODUWORK_TEST_SHARED_DIR) await buildSharedConversation(assets);
  const browser=await chromium.launch({headless:true,executablePath:process.env.SODUWORK_TEST_CHROME || undefined});
  try {for(const width of [320,390])await checkViewport(browser,assets,width);}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
