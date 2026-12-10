'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const {JSDOM} = require('jsdom');
const script = fs.readFileSync(path.join(__dirname,'../shared-conversation/composer-actions.js'),'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const body = '<main id="cpChat"><div class="nchat"><div class="work-composer nbox"><div id="nchatAtts"></div>' +
    '<textarea id="nchatInput"></textarea><div class="wc-toolbar"><div class="wc-tools">' +
    '<span class="wc-chat-more"><button id="nchatMore"><svg></svg></button><div id="nchatMorePop" hidden><button id="nchatAbility" disabled></button></div></span>' +
    '<span class="mobile-execution-location"><button class="mobile-execution-location-button"><span class="mobile-location-label">我的电脑</span></button></span></div>' +
    '<div class="wc-actions"><button id="nchatRuntime"><b id="nchatRuntimeName">Pi</b></button><div id="nchatModel"><button class="nmodel-button"><span>model-a</span></button><div class="nmodel-pop" hidden></div></div>' +
    '<button id="nchatSend">发送</button></div></div></div></div></main>';
  const dom = new JSDOM(body,{runScripts:'outside-only'}), w = dom.window, doc = w.document;
  const activations = [], notices = [], buttons = [
    {group:'requirement',groupLabel:'需求',slot:'list',id:'requirements',label:'需求'},
    {group:'automation',groupLabel:'自动化',slot:'list',id:'schedules',label:'自动化'},
    {group:'plugin',groupLabel:'插件',slot:'list',id:'plugins',label:'插件'},
  ];
  let canAttach = true;
  const photos = [];
  w.SoduWorkComposerQuickActions = {forRoot(root) {assert.equal(root,doc.querySelector('.work-composer'));return {
    list:() => buttons,
    attachments:() => canAttach ? ['camera','photo','file'].map((slot,i) => ({id:slot,slot,label:['相机','图片','文件'][i]})) : [],
    recentPhotos:() => photos,
    async activate(id) {activations.push(id);if(id==='plugins') throw Error('权限已变化');},
  };}};
  w.petSay = notice => notices.push(notice);
  w.eval(script);w.SoduWorkWebComposerActions.start();
  t.after(() => {w.dispatchEvent(new w.Event('pagehide'));dom.window.close();});
  return {w,doc,activations,notices,buttons,photos,setCanAttach(value){canAttach=value;},q:selector => doc.querySelector(selector)};
}

test('the empty plus, composed text, attachment-only draft and stop share the current PC send control',async t => {
  const {w,q,activations} = fixture(t);
  const input = q('#nchatInput'), send = q('#nchatSend'), primary = q('.mobile-attach-primary'), extra = q('.mobile-attach-secondary');
  let sends = 0;send.addEventListener('click',() => sends++);
  assert.equal(primary.hidden,false);assert.equal(extra.hidden,true);
  primary.click();const menu=q('.mobile-action-menu');
  assert.deepEqual(Array.from(menu.querySelectorAll('button')).map(x=>x.textContent),['相机','图片','文件']);
  menu.querySelector('[data-action-id=camera]').click();await tick();assert.deepEqual(activations,['camera']);
  input.value='保留原稿';input.dispatchEvent(new w.Event('input'));await tick();
  assert.equal(primary.hidden,true);assert.equal(extra.hidden,false);
  extra.click();menu.querySelector('[data-action-id=file]').click();await tick();
  assert.equal(input.value,'保留原稿');assert.deepEqual(activations,['camera','file']);
  input.value='';input.dispatchEvent(new w.Event('input'));
  const file=w.document.createElement('article');file.className='catt-item';q('#nchatAtts').append(file);await tick();
  assert.equal(primary.hidden,true);assert.equal(extra.hidden,false);
  file.remove();await tick();assert.equal(primary.hidden,false);
  send.classList.add('stop');await tick();assert.equal(primary.hidden,true);
  send.click();assert.equal(sends,1);
});

test('each business chip opens its existing catalog on the first click and honors updated permissions',async t => {
  const {w,doc,q,buttons,activations,notices} = fixture(t);
  const rail=q('.mobile-action-rail');
  const labels=()=>Array.from(rail.querySelectorAll('button'),item=>item.textContent);
  assert.deepEqual(labels(),['工作配置','需求','自动化','插件']);
  let outside=0;
  doc.addEventListener('click',()=>outside++);
  for (const group of ['requirement','automation','plugin']) {
    q('[data-quick-group='+group+']').click();await tick();
  }
  assert.deepEqual(activations,['requirements','schedules','plugins']);
  assert.deepEqual(notices,['权限已变化']);
  assert.equal(q('.mobile-action-menu').hidden,true);assert.equal(outside,0);
  buttons[0].disabled=true;
  buttons.push({group:'goal',slot:'direct',id:'project-goal',label:'设定目标'});
  w.dispatchEvent(new w.Event('soduwork:composer-selection'));await tick();
  assert.equal(q('[data-quick-group=requirement]').disabled,true);
  assert.deepEqual(labels(),['工作配置','需求','自动化','插件','设定目标']);
  q('[data-quick-group=goal]').click();await tick();assert.equal(activations.at(-1),'project-goal');
});

test('work settings retain the original picker nodes, current values and read-only controls',async t => {
  const {w,q} = fixture(t); const input=q('#nchatInput'), model=q('.nmodel-button');
  const picker=q('.nmodel-pop');
  let count=0;model.addEventListener('click',()=>{count++;picker.hidden=!picker.hidden;});
  const setting=q('.mobile-config-trigger');assert.equal(setting.textContent,'工作配置');assert.equal(setting.getAttribute('aria-label'),'工作配置');
  setting.click();const panel=q('.mobile-config-menu');assert.equal(panel.hidden,false);
  panel.querySelector('#nchatModel > button').click();assert.equal(count,1);
  await tick();assert.equal(panel.classList.contains('mobile-config-detail'),true);
  q('.mobile-config-back').click();await tick();
  assert.equal(picker.hidden,true);assert.equal(panel.hidden,false);assert.equal(count,2);
  model.firstElementChild.textContent='model-b';await tick();assert.equal(panel.querySelector('#nchatModel').parentElement.querySelector('.mobile-config-value').textContent,'model-b');
  assert.equal(setting.getAttribute('aria-label'),'工作配置');assert.equal(setting.title,'');
  model.disabled=true;await tick();q('#nchatModel').parentElement.click();assert.equal(count,2);
  assert.equal(q('#nchatInput'),input);assert.equal(q('#nchatMore').tabIndex,-1);
  w.document.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(panel.hidden,true);
});

test('the empty camera shortcut and recent photo rail use the current attachment authority',async t => {
  const {w,q,activations,photos,setCanAttach} = fixture(t);
  const camera=q('.mobile-camera-shortcut'), plus=q('.mobile-attach-primary'), input=q('#nchatInput');
  assert.equal(camera.hidden,false);camera.click();assert.deepEqual(activations,['camera']);
  plus.click();
  assert.equal(q('.mobile-attachment-recent').hidden,true);
  const thumbnail='data:image/png;base64,QUJD';
  photos.push({id:'recent-1',label:'project.png',thumbnail});
  w.dispatchEvent(new w.Event('soduwork:recent-photos'));await tick();
  const photo=q('.mobile-recent-photo');
  assert.equal(q('.mobile-attachment-recent').hidden,false);
  assert.equal(photo.getAttribute('aria-label'),'project.png');
  assert.equal(photo.querySelector('img').getAttribute('src'),thumbnail);
  photo.click();assert.deepEqual(activations,['camera','recent-1']);
  assert.equal(q('.mobile-attachment-menu').hidden,true);
  input.value='草稿';input.dispatchEvent(new w.Event('input'));await tick();assert.equal(camera.hidden,true);
  input.value='';input.dispatchEvent(new w.Event('input'));await tick();assert.equal(camera.hidden,false);
  setCanAttach(false);w.dispatchEvent(new w.Event('soduwork:composer-selection'));await tick();assert.equal(camera.hidden,true);
  camera.click();assert.deepEqual(activations,['camera','recent-1']);
});
