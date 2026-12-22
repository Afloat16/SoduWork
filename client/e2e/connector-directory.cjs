'use strict';
const {app,BrowserWindow}=require('electron'),fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const out=process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname,'../../outputs/connector-layout-20261017');
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'profile'));app.disableHardwareAcceleration();
const report={ok:false,checks:[]};let win;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const js=source=>win.webContents.executeJavaScript(source,true);
const page=(fn,...args)=>js('('+fn.toString()+')('+args.map(value=>JSON.stringify(value)).join(',')+')');
async function wait(source){
 for(let i=0;i<120;i++){if(await js(source))return;await delay(30);}
 throw Error('Timeout '+source);
}
async function click(selector){
 await page(selector=>document.querySelector(selector).scrollIntoView({block:'center'}),selector);
 const point=await page(selector=>{
  const el=document.querySelector(selector),r=el.getBoundingClientRect();
  const x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);
  return{x,y,visible:r.width>0&&r.height>0,hit:el.contains(document.elementFromPoint(x,y))};
 },selector);
 assert.ok(point.visible&&point.hit,'点击目标必须可见且没有被遮挡：'+selector+' '+JSON.stringify(point));
 win.webContents.sendInputEvent({type:'mouseMove',x:point.x,y:point.y});
 for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,button:'left',clickCount:1,x:point.x,y:point.y});
 await delay(60);
}
async function fill(selector,value){
 await page((selector,value)=>{const el=document.querySelector(selector);el.value=value;el.dispatchEvent(new Event('input',{bubbles:true}));},selector,value);
}
const count=()=>js('document.querySelectorAll("[data-connection-key]").length');
const modalClosed=()=>js('!document.querySelector("#capModalLayer")||document.querySelector("#capModalLayer").hidden');
async function shot(name){await delay(160);fs.writeFileSync(path.join(out,name+'.png'),(await win.webContents.capturePage()).toPNG());}
async function checkConnectionTags() {
 await page(async () => {
   window.tagWrites = [];
   window.newAccounts = [];
   window.SoduWorkCreation = {enabled: () => true, open: (kind, options) => newAccounts.push({kind, ...options})};
   SoduWorkAPI.updateConnectorTags = async (id, tags, originalTags, company) => {
     const row = (company?connectionData.company:connectionData.personal).find(x => x.id === id);
     if (!row || JSON.stringify(row.tags || []) !== JSON.stringify(originalTags)) return {ok:false};
     tagWrites.push({id, tags, originalTags});
     row.tags = tags;
     return {ok:true,...connectionData};
   };
   window.secondary = {ok:true,provider:'feishu',connectionId:'east',added:true,connected:true,state:'connected',removalToken:'east-revision',
     tags:['华东','订单'],account:'华东团队',registrationId:'soduwork-feishu-east'};
   connectionData.personal.push({id:secondary.registrationId,name:'feishu-east',enabled:true,tags:secondary.tags});
   Object.assign(soduWorkAPI.platformConnections, {
     uninstall: async (provider, data) => {
       if (provider !== 'feishu' || data.connectionId !== 'east' || data.removalToken !== secondary.removalToken)
         throw Error('Unexpected uninstall target');
       if (!window.uninstallAttempts++) {
         Object.assign(secondary,{ok:false,connected:false,disconnected:true,state:'error',removalToken:'east-retry'});
         return {...secondary,reason:'Fixture offline'};
       }
       secondary.added=false;
       connectionData.personal=connectionData.personal.filter(row=>row.id!==secondary.registrationId);
       return {ok:true,removed:true,provider,connectionId:'east'};
     },
     create: async () => { throw Error('Only the guide may create accounts'); },
     list: async key => ({ok:true,items:[{...nativeStates[key],connectionId:'default'},
       ...(key==='feishu'&&secondary.added?[structuredClone(secondary)]:[])]}),
     update: async (key, data) => {
       if(key!=='feishu'||data.connectionId!=='east'||data.originalTags.join(',')!=='华东,订单')return {ok:false};
       secondary.tags=data.tags;
       return structuredClone(secondary);
     },
   });
   await SoduWorkPlatformDirectory.load({force:true});
   await SoduWorkCapabilities.openConnectorDirectory();
 });
 const edit=async(key,tags)=>{
   const selector='[data-connection-key="'+key+'"]';
   await click(selector+' summary');
   await click(selector+' [data-edit-connection-tags]');
   await fill('[data-connection-tags]',tags);
   await click('[data-tags-save]');
   await wait('document.querySelector("#capModalLayer").hidden');
 };
 await fill('#capSearch','');
 await wait('document.querySelector("[data-connection-key=\\\"native:feishu:east\\\"]")');
 assert.equal(await js('document.querySelectorAll("[data-connection-key^=personal\\\\:soduwork-feishu-]").length'),0);
 // A platform list started before the edit may finish after the updated account snapshot.
 await page(()=>{
   const list = soduWorkAPI.platformConnections.list;
   soduWorkAPI.platformConnections.list = async key => {
     const previous = await list(key);
     if (key !== 'feishu') return previous;
     soduWorkAPI.platformConnections.list = list;
     return new Promise(resolve => { window.releaseOldPlatform = () => resolve(previous); });
   };
   window.oldPlatform = SoduWorkPlatformDirectory.load({force:true});
 });
 await wait('typeof window.releaseOldPlatform === "function"');
 const chips = key => page(id=>Array.from(document.querySelector(
   '[data-connection-key="'+id+'"] .connector-row-tags').children, chip=>chip.textContent), key);
 await edit('native:feishu:east','运营，华东');
 await page(async()=>{window.releaseOldPlatform(); await window.oldPlatform;});
 assert.deepEqual(await chips('native:feishu:east'),['#运营','#华东']);
 // Hold a manual refresh across the tag write and deliver the old result last.
 await page(()=>{
   const read = SoduWorkAPI.myMcpServers;
   SoduWorkAPI.myMcpServers = async () => {
     SoduWorkAPI.myMcpServers = read;
     const previous = await read();
     return new Promise(resolve => { window.releaseOldCatalog = () => resolve(previous); });
   };
 });
 await click('.connector-refresh');
 await wait('typeof window.releaseOldCatalog === "function"');
 await edit('personal:figma-1','设计, 产品, 设计');
 await page(()=>window.releaseOldCatalog());
 await wait('!document.querySelector(".connector-refresh").disabled');
 assert.deepEqual(await chips('personal:figma-1'),['#设计','#产品']);
 assert.deepEqual(await js('tagWrites'),[{id:'figma-1',tags:['设计','产品'],originalTags:[]}]);
 assert.deepEqual(await js('secondary.tags'),['运营','华东']);
 // Personal connector names can be changed from the directory without exposing credentials.
 await click('[data-connection-key="personal:figma-1"] summary');
 await click('[data-connection-key="personal:figma-1"] [data-edit-connection-name]');
 await wait('document.querySelector("[data-connection-name]")?.value === "Figma 工作账号"');
 await fill('[data-connection-name]','Figma 设计账号');
 await click('[data-name-save]');
 await wait('document.querySelector("#capModalLayer").hidden');
 assert.equal(await js('connectionData.personal.find(row=>row.id==="figma-1").name'),'Figma 设计账号');
 assert.ok(await page(() => document.querySelector('[data-connection-key="personal:figma-1"] summary')
   .getAttribute('aria-label').includes('Figma 设计账号')));
 report.checks.push('Personal connector names can be edited after connection');
 // A successful tag PATCH already includes the saved values. A failed re-read must not undo it.
 await page(()=>{
   window.restoreCatalog = SoduWorkAPI.myMcpServers;
   SoduWorkAPI.myMcpServers = async () => { throw Error('Offline after saving'); };
 });
 await edit('company:company-2','客户, 销售');
 await page(()=>{ SoduWorkAPI.myMcpServers = window.restoreCatalog; });
 assert.deepEqual(await chips('company:company-2'),['#客户','#销售']);
 report.checks.push('Saved tags survive stale and unavailable catalog reads');
 assert.deepEqual(await js('connectionData.company.find(row=>row.id==="company-2").tags'),['客户','销售']);
 await edit('personal:readonly-1','资料, 归档');
 assert.deepEqual(await js('connectionData.personal.find(row=>row.id==="readonly-1").tags'),['资料','归档']);
 await js('SoduWorkCapabilities.openConnectorDirectory()');
 await fill('#capSearch','华东');
 assert.equal(await count(),1);
 assert.equal(await js('document.querySelector("[data-connection-key]").dataset.connectionKey'),'native:feishu:east');
 await fill('#capSearch','#设计');
 assert.equal(await count(),1);
 await fill('#capSearch','');
 await js('document.querySelector("#capContent").scrollTop=0');
 await shot('multiple-accounts');
 await click('[data-connection-key="personal:figma-1"] .connector-row-tags');
 assert.equal(await js('document.querySelectorAll("[data-tags-preview] .connector-tag").length'),2);
 await shot('edit-tags');
 await click('[data-tags-preview] .connector-tag-remove');
 assert.equal(await js('document.querySelector("[data-connection-tags]").value'),'产品');
 await click('#capModalClose');
 assert.equal(await js('tagWrites.filter(entry=>entry.id==="figma-1").length'),1);
 await click('[data-platform-connect=feishu]');
 assert.equal(await js('document.querySelectorAll(".connector-account-choice").length'),2);
 await click('[data-connector-another]');
 assert.equal(await js('newAccounts.pop().provider'),'feishu');
 await click('[data-connection-key="personal:custom-1"] summary');
 await click('[data-add-connection="personal:custom-1"]');
 assert.equal(await js('newAccounts.pop().assetId'),'custom-1');
 await edit('personal:figma-1','');
 assert.deepEqual(await js('tagWrites.at(-1)'),{id:'figma-1',tags:[],originalTags:['设计','产品']});
 // Even returning to the same identity must not admit a write from the previous session.
 await page(()=>{
   const write = SoduWorkAPI.updateConnectorTags;
   SoduWorkAPI.updateConnectorTags = (id, tags) => {
     SoduWorkAPI.updateConnectorTags = write;
     return new Promise(resolve => { window.finishOldWrite = () => resolve({ok:true,personal:[{id,tags}]}); });
   };
 });
 await click('[data-connection-key="personal:figma-1"] .connector-row-tags');
 await fill('[data-connection-tags]','old-session');
 await click('[data-tags-save]');
 await wait('typeof window.finishOldWrite === "function"');
 await page(async()=>{
   window.dispatchEvent(new Event('soduwork-data-scope-changed'));
   await SoduWorkCapabilities.openConnectorDirectory();
   window.finishOldWrite();
 });
 await wait('document.querySelector("[data-connection-key=\\"personal:figma-1\\"]")');
 assert.deepEqual(await chips('personal:figma-1'),[]);
 report.checks.push('A previous session cannot change tags after a scope reset');
 await checkNativeUninstall();
 await page(async()=>{
   delete soduWorkAPI.platformConnections.uninstall;
   delete soduWorkAPI.platformConnections.list;
   delete soduWorkAPI.platformConnections.create;
   delete soduWorkAPI.platformConnections.update;
   connectionData.personal=connectionData.personal.filter(row=>row.id!==secondary.registrationId);
   SoduWorkPlatformDirectory.reset();
   await SoduWorkPlatformDirectory.load({force:true});
 });
 report.checks.push('同平台多账号独立显示和修改标签，标签可搜索及清空，飞书注册不重复显示');
}
async function checkNativeUninstall() {
 const row='[data-connection-key="native:feishu:east"]';
 await fill('#capSearch','');
 await js('window.uninstallAttempts=0');
 await wait(`document.querySelector('${row}')`);
 for(const action of ['cancel','confirm']){
   await click(row+' summary');
   assert.equal(await js(`document.querySelector('${row} [data-discard-connection]').getClientRects().length`),0);
   await click(row+' [data-uninstall-connection]');
   assert.match(await js('document.querySelector(".cap-delete-summary").innerText'),/华东团队/);
   assert.equal(await js('uninstallAttempts'),0);
   if(action==='confirm')await shot('uninstall-connector');
   await click('[data-delete-'+action+']');
 }
 await wait('!document.querySelector("[data-delete-error]").hidden');
 assert.equal(await js('uninstallAttempts'),1);
 assert.equal(await js('secondary.added'),true);
 await click('[data-delete-confirm]');
 await wait(`document.querySelector("#capModalLayer").hidden && !document.querySelector('${row}')`);
 assert.equal(await js('uninstallAttempts'),2);
 await js('SoduWorkCapabilities.openConnectorDirectory()');
 assert.equal(await js(`!!document.querySelector('${row}')`),false);
 assert.equal(await js(`!!document.querySelector('[data-connection-key="native:feishu"]')`),true);
 assert.equal(await js('connectionData.personal.some(row=>row.id===secondary.registrationId)'),false);
 report.checks.push('Native uninstall confirms the selected account, supports retry and preserves its sibling');
}
async function checkSystemCopyDeletion() {
 await page(async () => {
   const first = {id:'clock', name:'Clock', type:'stdio', templateKey:'mcp-time',
     enabled:true, builtIn:true, canEdit:false, canDelete:false};
   connectionData.personal.push(first, {...first,id:'clock-copy',name:'Clock (2)',canDelete:true});
   window.removedCopies = [];
   SoduWorkAPI.deleteMyMcpServer = async id => {
     removedCopies.push(id);
     connectionData.personal = connectionData.personal.filter(row => row.id !== id);
     return structuredClone(connectionData);
   };
   await SoduWorkCapabilities.openConnectorDirectory();
 });
 const first = '[data-connection-key="personal:clock"]';
 const copy = '[data-connection-key="personal:clock-copy"]';
 await fill('#capSearch','Clock');
 await wait('document.querySelectorAll("[data-connection-key]").length===2');
 assert.equal(await page(selector => !!document.querySelector(selector+' .danger'),first),false);
 for (const action of ['cancel','confirm']) {
   await click(copy+' summary');
   await click(copy+' .danger');
   assert.deepEqual(await js('removedCopies'),[]);
   await click('[data-delete-'+action+']');
   await wait('document.querySelector("#capModalLayer").hidden');
 }
 await wait('!connectionData.personal.some(row=>row.id==="clock-copy")');
 assert.deepEqual(await js('removedCopies'),['clock-copy']);
 assert.equal(await js('connectionData.personal.find(row=>row.id==="clock").enabled'),true);
 await fill('#capSearch','');
 report.checks.push('Only an additional system instance can be deleted, and only after confirmation');
}
async function checkCreationEntries() {
 await page(async () => {
   window.creators = [];
   Object.assign(catalog.skills[0], {scope:'personal',available:true,portable:true});
   window.SoduWorkCreation = {
     enabled: () => true,
     open: (kind, options = {}) => creators.push({ kind, ...options }),
   };
   for (const key of ['wecom', 'feishu', 'dingtalk']) {
     nativeStates[key] = {ok:true, provider:key, state:'needs_setup', connected:false, added:false};
   }
   SoduWorkPlatformDirectory.reset();
   await SoduWorkPlatformDirectory.load();
   await SoduWorkCapabilities.openConnectorDirectory();
 });
 await click('#capAddButton');
 assert.deepEqual(await js('creators.pop()'), {kind:'connector'});
 for (const key of ['wecom','feishu']) {
   await click('[data-platform-connect='+key+']');
   assert.equal(await js('nativeOpened.at(-1)'),key);
   await click('#capModalClose');
 }
 assert.equal(await js('creators.length'),0);
 await click('[data-platform-connect=dingtalk]');
 assert.deepEqual(await js('JSON.parse(JSON.stringify(creators.pop()))'),
   {kind:'connector',brief:'连接「钉钉」',provider:'dingtalk'});
 await js('closeCapabilityPanel(); SoduWorkCapabilities.openPlatform("dingtalk")');
 assert.equal(await js('nativeOpened.at(-1)'),'dingtalk');
 await click('#capModalClose');
 assert.equal(await js('document.querySelector("#capPanel").classList.contains("show")'),false);
 await js('SoduWorkCapabilities.openConnectorDirectory()');
 await click('[data-template=connector-google-drive]');
 assert.deepEqual(await js('JSON.parse(JSON.stringify(creators.pop()))'),
   {kind:'connector',brief:'连接「Google Drive」',templateKey:'connector-google-drive'});
 await js('closeCapabilityPanel(); SoduWorkCapabilities.openTemplate("connector-google-drive")');
 await wait('document.querySelector("#capMcpSave")');
 assert.equal(await js('creators.length'),0);
 await click('#capModalCancel');
 await js('SoduWorkCapabilities.openConnectorDirectory()');
 await click('[data-template=connector-figma]');
 await wait('document.querySelectorAll(".connector-account-choice").length===2');
 await click('[data-connector-another]');
 assert.equal(await js('creators.pop().templateKey'),'connector-figma');
 assert.equal(await modalClosed(),true);
 await js('SoduWorkCapabilities.openTemplate("connector-figma")');
 await click('[data-connector-another]');
 await wait('document.querySelector("#capMcpName")?.value==="Figma"');
 assert.equal(await js('creators.length'),0);
 await click('#capModalCancel');
 report.checks.push('扫码直达原生窗口，设备码和模板从对话进入，已添加的账号仍可单独管理');
 for (const kind of ['plugin','skill']) {
   await click('[data-cap-tab='+kind+'s]');
   await click('#capAddMore');
   assert.deepEqual(await js('[...document.querySelectorAll("[data-cap-add]")].map(el=>el.dataset.capAdd)'),[kind+'-import']);
   await click('#capAddButton');
   assert.deepEqual(await js('creators.pop()'),{kind});
 }
 await page(() => {
   window.preview = {kind:'text', text:'Test skill', nextOffset:null};
   SoduWorkAPI.skillDetails = async name => ({name,scope:'personal',checksum:'test-checksum',
     canDelete:true,fileCount:1,files:[{path:'SKILL.md'}]});
   SoduWorkAPI.skillContent = async () => preview;
 });
 await click('[data-skill-details]');
 await wait('document.querySelector("[data-skill-improve]")');
 await click('details:has([data-skill-improve]) summary');
 await js('preview.nextOffset = 8');
 await click('[data-skill-improve]');
 assert.equal(await js('creators.length'),0);
 await js('preview.nextOffset = null');
 await click('[data-skill-improve]');
 assert.equal(await js('creators[0].operation'),'improve');
 assert.equal(await js('creators[0].assetId'),'test-checksum');
 assert.ok(await js('creators[0].contextPrompts[0].endsWith("Test skill")'));
 report.checks.push('主按钮直接创建，导入仍可用，个人技能仅引用完整版本');
}
async function checkGeometry(width,columns){
 win.setContentSize(width,780);await delay(80);
 if(await js('document.querySelector("[data-library-expand]").getAttribute("aria-expanded")==="false"'))await click('[data-library-expand]');
 const geometry=await page(()=>{
  const mine=document.querySelector('[data-my-connections]'),common=document.querySelector('[data-connector-library]');
  const grid=el=>({columns:getComputedStyle(el).gridTemplateColumns.split(' ').length,
   fits:el.scrollWidth<=el.clientWidth+1,ownScroll:el.scrollHeight>el.clientHeight+1&&/auto|scroll/.test(getComputedStyle(el).overflowY),
   cards:[...el.children].filter(x=>!x.hidden).map(x=>{const r=x.getBoundingClientRect();return{left:r.left,right:r.right};})});
  const scrollParents=[];
  for(let el=common.parentElement;el;el=el.parentElement){
   if(el.scrollHeight>el.clientHeight+1&&/auto|scroll/.test(getComputedStyle(el).overflowY))scrollParents.push(el.id||el.className);
  }
  return{width:innerWidth,documentWidth:document.documentElement.scrollWidth,mine:grid(mine),common:grid(common),scrollParents,
   ordered:mine.getBoundingClientRect().bottom<=common.getBoundingClientRect().top,
   noSeparateSearch:!document.querySelector('[data-connector-search]')};
 });
 assert.equal(geometry.mine.columns,1,JSON.stringify(geometry));
 assert.equal(geometry.common.columns,columns,JSON.stringify(geometry));
 assert.ok(geometry.ordered&&geometry.noSeparateSearch,JSON.stringify(geometry));
 assert.ok(geometry.documentWidth<=geometry.width+1,JSON.stringify(geometry));
 for(const grid of [geometry.mine,geometry.common]){
  assert.ok(grid.fits&&!grid.ownScroll,JSON.stringify(geometry));
  assert.ok(grid.cards.every(card=>card.left>=0&&card.right<=geometry.width+1),JSON.stringify(geometry));
 }
 assert.deepEqual(geometry.scrollParents,['capContent'],'两区应共用页面滚动，不增加内嵌滚动：'+JSON.stringify(geometry));
 await page(()=>{document.querySelector('#capContent').scrollTo({top:0,behavior:'instant'});});
 await wait('document.querySelector("[data-connection-group=all]").getBoundingClientRect().top>=document.querySelector("#capContent").getBoundingClientRect().top-1');
 if(width===1180||width===390)await shot('connections-'+(width===1180?'wide':'narrow'));
 if(width===1180){
  await fill('#capSearch','客户服务');
  assert.equal(await js('document.querySelector(".connector-common-section").hidden'),true);
 }
 await click('#capAddButton');
 assert.equal(await js('document.querySelector("#capSearch").value'),'');
 assert.equal(await js('document.querySelector(".connector-common-section").hidden'),false);
 assert.equal(await modalClosed(),true,'添加连接应定位页面常用区，不另开目录弹层');
 await wait('document.querySelector("[data-connector-library]").getBoundingClientRect().top<innerHeight&&document.querySelector("#capContent").scrollTop>0');
 // Do not resize the window halfway through a smooth scroll to the library.
 await page(async()=>{
  const el=document.querySelector('#capContent');
  let position,stable=0;
  for(let i=0;i<45 && stable<3;i++){
   await new Promise(resolve=>setTimeout(resolve,30));
   stable=position===el.scrollTop?stable+1:0;
   position=el.scrollTop;
  }
 });
 const located=await page(()=>{const content=document.querySelector('#capContent');const grid=document.querySelector('[data-connector-library]').getBoundingClientRect();return{scroll:content.scrollTop,top:grid.top,bottom:grid.bottom,height:innerHeight};});
 assert.ok(located.scroll>0&&located.top<located.height&&located.bottom>0,JSON.stringify(located));
 if(width===1180||width===390)await shot('catalog-'+(width===1180?'wide':'narrow'));
 report.checks.push('列表与服务目录共用页面滚动，目录显示 '+columns+' 列：'+width+'px');
}
app.whenReady().then(async()=>{try{
 win=new BrowserWindow({show:false,width:1180,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
 await win.loadFile(path.join(__dirname,'fixtures/connector-directory.html'));
 await wait('document.querySelector("[data-cap-tab=connections]")');await click('[data-cap-tab=connections]');
 await wait('document.querySelectorAll("[data-connection-key]").length===5&&document.querySelectorAll(".connector-library-card").length===55');
 const initial=await page(()=>({titles:[...document.querySelectorAll('#myConnectorsHeading,#commonConnectorsHeading')].map(el=>el.textContent.trim()),
  initialAuth:!!document.querySelector('[data-connection-key="native:dingtalk"]'),duplicateFeishu:!!document.querySelector('[data-connection-key^="personal:soduwork-feishu-"]'),
  count:document.querySelector('[data-my-connection-count]').textContent}));
 assert.equal(initial.initialAuth,false);assert.equal(initial.duplicateFeishu,false);assert.equal(initial.count,'5');
 assert.ok(initial.titles[0].startsWith('我的连接器')&&initial.titles[1].startsWith('常用连接器'),JSON.stringify(initial));
 assert.equal(await modalClosed(),true);
 report.checks.push('页面直接展示我的连接器与常用连接器，原生和企业来源正确且飞书去重');
 assert.equal(await js('document.querySelectorAll(".connector-library-card:not([hidden])").length'),7);
 await click('[data-connection-group=disabled]');
 assert.equal(await count(),1);assert.equal(await js('document.querySelector(".connector-quick").textContent'),'启用');
 await click('[data-connection-group=all]');assert.equal(await count(),5);
 assert.equal(await js('!!document.querySelector(".connector-mine.has-check-time")'),false);
 await page(()=>{
  nativeStates.feishu.checkedAt='2026-01-14T06:00:00Z';
  Object.assign(connectionData.personal.find(row=>row.id==='custom-1'),{displayName:'客户服务',health:{connectionState:'needs_auth'}});
 });
 await click('.connector-refresh');
 await wait('document.querySelector(".connector-mine.has-check-time")&&document.querySelector("[data-connection-group=attention] span").textContent==="1"');
 await shot('connections-initial');
 await click('[data-connection-group=attention]');
 assert.equal(await count(),1);
 assert.equal(await js('document.querySelector(".connector-row-name").textContent'),'客户服务');
 assert.equal(await js('document.querySelector(".connector-quick").textContent'),'重新授权');
 await fill('#capSearch','no-matching-connector');
 assert.equal(await count(),0);
 await click('[data-connection-empty-add]');
 assert.equal(await js('document.querySelector("#capSearch").value'),'');
 assert.equal(await count(),5);
 report.checks.push('Clear filters restores all connections and clears search');
 await page(()=>{
  const sort=document.querySelector('[data-connection-order]');
  sort.value='name';sort.dispatchEvent(new Event('change'));
 });
 const names=await js('[...document.querySelectorAll(".connector-row-name")].map(el=>el.textContent)');
 assert.deepEqual(names,await js(JSON.stringify(names)+'.sort((a,b)=>a.localeCompare(b))'));
 await page(()=>{const sort=document.querySelector('[data-connection-order]');sort.value='default';sort.dispatchEvent(new Event('change'));});
 report.checks.push('常用服务默认精简展示，筛选按账号状态区分');
 await fill('#capSearch','Figma');
 assert.equal(await count(),1);assert.equal(await js('document.querySelectorAll(".connector-library-card:not([hidden])").length'),1);
 assert.equal(await js('[...document.querySelectorAll(".connector-library-card")].filter(card=>card.getClientRects().length).length'),1);
 assert.equal(await js('document.querySelector("[data-template=connector-figma] .connector-library-action").textContent'),'已添加 · 管理');
 await click('[data-template=connector-figma]');await wait('document.querySelector("#capMcpName")');
 assert.equal(await js('document.querySelector("#capMcpName").value'),'Figma 工作账号');
 await click('#capModalBody details summary');await click('#capMcpAnother');
 await wait('document.querySelector("#capMcpName").value==="Figma"');
 assert.equal(await js('document.querySelector("[data-connector-field=FIGMA_TOKEN]").value'),'');
 await click('#capModalCancel');
 assert.equal(await modalClosed(),true);
 report.checks.push('顶部统一搜索两区，已有账号直接管理且能新增第二个账号');
 await fill('#capSearch','not-a-product');
 assert.equal(await count(),0);assert.equal(await js('document.querySelector("[data-library-empty]").hidden'),false);
 assert.equal(await js('document.querySelector("[data-connections-empty]").hidden'),false);
 await fill('#capSearch','');await wait('document.querySelectorAll("[data-connection-key]").length===5');
 report.checks.push('搜索空结果分别提示，清空后两区恢复');
 await js('failSelection=true');await click('[data-company-connect="company-2"]');
 await wait('document.querySelector("[data-company-connect=\\"company-2\\"] .connector-library-action").textContent.includes("重试")');
 assert.equal(await js('selectionWrites'),1);
 await js('failSelection=false;holdSelection=true');await click('[data-company-connect="company-2"]');
 await js('document.querySelector("[data-company-connect=\\"company-2\\"]").click()');
 await wait('!!finishSelection');assert.equal(await js('selectionWrites'),2);
 await js('holdSelection=false;finishSelection()');
 await wait('document.querySelector("[data-company-connect=\\"company-2\\"] .connector-library-action").textContent==="已添加 · 管理"');
 assert.equal(await js('connectionData.enabledCompany.filter(x=>x==="CRM").length'),1);assert.equal(await count(),6);
 report.checks.push('企业添加失败可原位重试，重复点击不增加写入或重复连接');
 await js('window.beforeRow=document.querySelector("[data-connection-key=\\"personal:figma-1\\"]");window.beforeCatalog=document.querySelector("[data-template=connector-figma]")');
 await click('[data-connection-key="personal:figma-1"] summary');await click('[data-toggle-mcp="figma-1"]');
 await wait('connectionData.personal.find(x=>x.id==="figma-1").enabled');
 assert.equal(await js('beforeRow===document.querySelector("[data-connection-key=\\"personal:figma-1\\"]")&&beforeCatalog===document.querySelector("[data-template=connector-figma]")'),true);
 report.checks.push('启停仅更新原卡片状态，不重建任一目录');
 const wecom='[data-connection-key="native:wecom"]';
 assert.equal(await js('!!document.querySelector("#capRemoteSlot .im-remote-open")'),true);
 assert.equal(await js('!!document.querySelector(".im-remote")'),false);
 await click(wecom+' summary');await click('[data-wecom-chat-settings]');
 await wait('document.querySelector(".im-unavailable")?.hidden===false');
 await fill('#capSearch','');
 assert.equal(await js('document.querySelectorAll(".im-remote-open").length'),1);
 assert.equal(await js('document.querySelector(".im-remote details").open'),false);
 assert.doesNotMatch(await js('document.querySelector(".im-remote").innerText'), /IM_ENABLED|deployment\.json/);
 await shot('im-unavailable');
 await click('.im-remote details summary');
 assert.match(await js('document.querySelector(".im-remote").innerText'), /IM_ENABLED.*deployment\.json/);
 assert.equal(await js('document.querySelector(".im-remote .im-actions button:last-child").disabled'),true);
 await js('window.imAvailable=true');
 await click('.im-remote .im-actions button');
 await wait('document.querySelector(".im-unavailable").hidden&&!document.querySelector(".im-actions button:last-child").disabled');
 await click('.im-remote .im-actions button:last-child');
 await wait('document.querySelector("[data-im-body] select")?.value==="wecom"');
 assert.equal(await js('!!document.querySelector("[data-im-credential=corp_id]")'),true);
 await click('[data-im-close]');
 report.checks.push('企业微信连接状态与机器人聊天设置分别展示，刷新后更新聊天提示');
 await click('[data-connection-manage="native:wecom"]');await wait('document.querySelector("[data-native-disconnect]")');
 await click('[data-native-disconnect]');
 assert.equal(await js('document.querySelector("[data-connection-key=\\"native:wecom\\"] .connector-state").textContent'),'已断开');
 assert.equal(await count(),6);assert.equal(await js('document.querySelector("[data-platform-connect=wecom] .connector-library-action").textContent'),'已添加 · 管理');
 report.checks.push('原生账号断开后保留在我的连接器，常用卡片状态同步');
 await click('.connector-toolbar-menu summary');await click('[data-connector-import]');await wait('document.querySelector("[data-mcp-file]")');await click('#capModalClose');
 report.checks.push('连接管理菜单可直接导入配置');
 for(const [width,columns] of [[1180,3],[760,2],[390,1]])await checkGeometry(width,columns);
 win.setContentSize(1180,850);await delay(80);
 report.appearance=[];
 for(const [theme,accent] of [['azure','rgb(49, 89, 192)'],['warm','rgb(168, 91, 39)'],['minimal','rgb(55, 55, 55)'],['steady','rgb(12, 110, 86)']]){
  await page((theme,accent)=>{document.documentElement.dataset.theme=theme;document.documentElement.style.setProperty('--accent',accent);},theme,accent);
  await delay(200);
  const color=await js('getComputedStyle(document.querySelector("[data-template=connector-figma] .connector-library-action")).color');
  assert.equal(color,accent,theme);report.appearance.push({theme,color});
 }
 await js('document.documentElement.style.removeProperty("--accent")');
 report.checks.push('四种外观下已添加的连接器跟随自定义主题色');
 await click('.connector-toolbar-menu summary');
 await click('[data-connector-custom]');await wait('document.querySelector("#capMcpQuickConfig")');await click('#capModalCancel');
 report.checks.push('连接地址方式仍可直接创建');
 win.setContentSize(1180,850);await delay(80);
 await js('connectionData.personal.push({id:"readonly-1",name:"Managed storage",templateKey:"readonly-template",description:"Built-in storage",enabled:true,builtIn:true,canEdit:false});catalog.mcpTemplates.push({key:"readonly-template",name:"Managed storage",description:"Built-in storage"});openCapabilityPanel()');
 await wait('document.querySelectorAll("[data-connection-key]").length===7');
 await fill('#capSearch','Managed storage');await click('[data-template="readonly-template"]');
 await wait('document.querySelector("[data-readonly-toggle]")');assert.equal(await js('!!document.querySelector("#capMcpSave")'),false);
 await click('[data-readonly-toggle]');await wait('connectionData.personal.find(x=>x.id==="readonly-1").enabled===false');await click('#capModalClose');
 report.checks.push('系统维护的连接器可管理启停，不进入不允许保存的编辑器');
 await fill('#capSearch','Figma');await click('[data-template=connector-figma]');await wait('document.querySelector("#capMcpName")');
 await click('#capModalBody details summary');await click('#capMcpAnother');await wait('document.querySelector("#capMcpName").value==="Figma"');
 await fill('[data-connector-field=FIGMA_TOKEN]','fixture-token-not-real');
 await click('#capModalBody details summary');await fill('#capMcpName','Figma 第二账号');await click('#capMcpSave');
 await wait('document.querySelector("#capModalLayer").hidden&&document.querySelectorAll("[data-connection-key]").length===2');
 assert.deepEqual(await js('requests.slice(-3).map(x=>x.action)'),['preflight','probe','save']);
 assert.equal(await js('saved.at(-1).enabled'),true);assert.equal(await js('saved.at(-1).name'),'Figma 第二账号');
 await fill('#capSearch','');assert.equal(await count(),8);
 assert.equal(await js('document.querySelector("[data-template=connector-figma] .connector-library-action").textContent'),'已添加 · 管理');
 report.checks.push('新账号完成预检、探测与保存后同步回流两区，原有连接不被替换');
 await click('[data-template=connector-figma]');await wait('document.querySelectorAll(".connector-account-choice").length===2');
 await click('.connector-account-choice');await wait('document.querySelector("#capMcpName").value==="Figma 工作账号"');
 await click('#capModalCancel');report.checks.push('多个账号可选择管理，原有账号仍可访问');
 await checkConnectionTags();
 await checkSystemCopyDeletion();
 await checkCreationEntries();
 assert.deepEqual(await js('errors'),[]);report.ok=true;
}catch(error){
 report.error=error.stack;if(win){report.runtimeErrors=await js('errors');await shot('failure');}
}finally{
 fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));app.exit(report.ok?0:1);
}});
