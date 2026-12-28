'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../components/panels/panels-desk.js'),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const nodes=new Map(),handlers=new Map(),reads=[],opened=[],localReads=[],refreshes=[],followups=[],toasts=[];
  let scope='one',failRead=false;
  class Node {
    constructor(){this.innerHTML='';this.hidden=false;this.classes=new Set();this.classList={add:x=>this.classes.add(x),remove:x=>this.classes.delete(x),contains:x=>this.classes.has(x),toggle(){}};}
    addEventListener(type,fn){handlers.set(this.id+':'+type,fn);}
    setAttribute(name,value){this[name]=value;}
    querySelector(){return {addEventListener(){}};}
    querySelectorAll(){return [];}
  }
  const rows={received:[],sent:[]};
  const context={Date,URL,console,setTimeout,clearTimeout,addEventListener(){},tasks:[],notices:[],
    esc:value=>String(value??''),_nkIcon:()=>'',
    document:{addEventListener(){},querySelectorAll:()=>[],getElementById:id=>nodes.get(id),createElement:()=>new Node(),body:{appendChild(node){nodes.set(node.id,node);for(const id of ['npBody','npSub','npReadAll','npClear','npClose']){const child=new Node();child.id=id;nodes.set(id,child);}}}},
    SoduWorkAPI:{taskStorageKey:()=>scope,mateMessages:async()=>({ok:true,items:[]}),markMateMessageRead:async()=>{if(failRead)throw Error('网络已断开');}},
    MateNoticeSync:{rows:folder=>rows[folder],refresh:async folder=>{refreshes.push(folder);return {ok:true};},markRead:async id=>{reads.push(id);if(failRead)throw Error('网络已断开');rows.received.find(row=>row.serverMessageId===id).read=true;}},
    WorkspaceHost:{open:(_view,payload)=>{followups.push(payload);return true;}},
    markNoticeRead:id=>localReads.push(id),openDetailEntry:id=>opened.push(id),petSay:text=>toasts.push(text),
  };context.window=context;vm.createContext(context);vm.runInContext(source,context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../components/panels/message-follow-up.js'),'utf8'),context);
  return {context,rows,nodes,reads,localReads,opened,refreshes,followups,toasts,scope:value=>{scope=value;},failRead:value=>{failRead=value;},
    async open(){context.openNoticePanel();await settle();},
    readAll:()=>handlers.get('npReadAll:click')(),
    action(selector,attrs,notice){
      const item={getAttribute:key=>({'data-nnotice':notice.id,'data-server-message':notice.serverMessageId})[key]};
      const button={getAttribute:key=>attrs[key],setAttribute(){},closest:key=>key==='.np-copy'?new Node():null};
      return handlers.get('npBody:click')({preventDefault(){},stopPropagation(){},
        target:{closest:key=>key==='.np-row'?item:key===selector?button:null}});
    },
    click(values){const row={getAttribute:key=>values[key]||null};handlers.get('npBody:click')({target:{closest:selector=>selector==='.np-row'?row:null}});},
    followUp(key){const button={isConnected:true,disabled:false,getAttribute:()=>key,setAttribute(){},removeAttribute(){}};
      handlers.get('npBody:click')({preventDefault(){},stopPropagation(){},target:{closest:selector=>selector==='[data-notice-follow-up]'?button:null}});return button;},
    html:()=>nodes.get('npBody').innerHTML};
}
const row=()=>({id:'mate-client',serverMessageId:'server-1',messageId:'client-1',at:Date.now(),text:'收到需求',bodyText:'收到需求',kind:'task_assignment',taskId:'task-1',read:false,sentStatus:'delivered',senderName:'发送人',recipientName:'接收人'});
test('mark all is inbox-only, blocks duplicate clicks and can retry a failed batch',async()=>{
  const f=fixture(), button=()=>f.nodes.get('npReadAll');
  let finish, calls=0;
  f.context.MateNoticeSync.markAllRead=()=>{calls++;return new Promise((resolve,reject)=>{finish=reject;});};
  f.rows.received=[row()]; await f.open();
  const pending=f.readAll(); await f.readAll();
  assert.equal(calls,1); assert.equal(button().disabled,true);
  finish(Error('同步失败')); await pending;
  assert.match(f.html(),/同步失败/); assert.equal(button().disabled,false);
  f.context.MateNoticeSync.markAllRead=async()=>{f.rows.received[0].read=true;};
  await f.readAll(); assert.doesNotMatch(f.html(),/同步失败/);
  assert.match(f.html(),/收到需求/); assert.equal(button().disabled,true);
  await f.context._loadMateNoticeFolder('sent'); assert.equal(button().hidden,true);
});

test('expanding a received message reads it, collapsing and sent messages do not',async()=>{
  const f=fixture(), item={...row(),bodyText:'abc'.repeat(100)};
  f.rows.received=[item]; await f.open();
  const expand=value=>f.action('[data-notice-expand]',{'data-notice-expand':item.id,'aria-expanded':value},item);
  await expand('true'); assert.deepEqual(f.reads,[]);
  await expand('false'); assert.deepEqual(f.reads,['server-1']); assert.match(f.html(),/收起全文/);
  f.rows.sent=[{...item,read:false}]; await f.context._loadMateNoticeFolder('sent');
  await expand('false'); assert.deepEqual(f.reads,['server-1']); assert.deepEqual(f.localReads,[]);
});

test('only successful previews read a received attachment, never downloads or library saves',async()=>{
  const f=fixture(), item=row(); f.rows.received=[item]; await f.open();
  let result={ok:false,canceled:true};
  f.context.soduWorkAPI={previewAttachment:async()=>result,downloadAttachment:async()=>({ok:true})};
  Object.assign(f.context.SoduWorkAPI,{mateMessageFile:async()=>({filename:'report.txt'}),attachmentUrl:()=>'/test',
    saveMateMessageFileToLibrary:async()=>({ok:true})});
  const act=action=>f.action('[data-notice-file]',{'data-notice-file':'file','data-notice-action':action},item);
  await act('download'); await act('save'); await act('open');
  result={ok:false}; await act('open'); assert.deepEqual(f.reads,[]);
  result={ok:true}; await act('open'); await act('open'); assert.deepEqual(f.reads,['server-1']);
});

test('web preview needs a successful open in the same account before reading',async()=>{
  const f=fixture(), item=row(); f.rows.received=[item]; await f.open();
  const act=()=>f.action('[data-notice-preview]',{'data-notice-preview':'https://example.test/page'},item);
  f.context.soduWorkAPI={openExternal:async()=>({ok:false})};
  await act(); assert.deepEqual(f.reads,[]);
  let finish; f.context.soduWorkAPI.openExternal=()=>new Promise(resolve=>{finish=resolve;});
  const pending=act(); f.scope('two'); finish({ok:true}); await pending; assert.deepEqual(f.reads,[]);
  f.scope('one'); await f.open(); f.context.soduWorkAPI.openExternal=async()=>({ok:true});
  await act(); assert.deepEqual(f.reads,['server-1']);
});

test('publication notices use localized system copy and retain recipient read acknowledgements',async()=>{
  const f=fixture(), name='<img src=x onerror="bad()">';
  f.context.esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  f.context.SoduWorkI18n={t:(_key,_fallback,params)=>'Removed: '+params.name};
  f.rows.received=[{...row(),kind:'plugin_lifecycle',taskId:'',textMessage:{key:'notification.plugin_unpublished',params:{name}}}];
  await f.open();
  assert.match(f.html(),/发布状态更新/);
  assert.match(f.html(),/class="np-txt" data-user-content/);
  assert.match(f.html(),/Removed: &lt;img/);
  assert.doesNotMatch(f.html(),/<img|data-ntask=|来自/);
  f.click({'data-nnotice':'mate-client','data-server-message':'server-1'});await settle();
  assert.deepEqual(f.reads,['server-1']);assert.equal(f.rows.received[0].read,true);
  f.rows.sent=[{...f.rows.received[0],recipientName:'Recipient <script>'}];
  await f.context._loadMateNoticeFolder('sent');
  assert.match(f.html(),/Recipient &lt;script&gt;/);assert.doesNotMatch(f.html(),/<script>/);
});
test('a downloaded installer is shown as a local client update in the received folder', async () => {
  const f = fixture();
  f.rows.received = [{ id: 'client_update_ready_1.13.18', kind: 'client_update', at: Date.now(),
    read: false, text: 'SoduWork 1.13.18 安装包已下载并通过校验。' }];
  await f.open();
  assert.match(f.html(), /class="np-subject">客户端更新</);
  assert.match(f.html(), /SoduWork 1\.13\.18 安装包已下载并通过校验。/);
  f.click({ 'data-nnotice': 'client_update_ready_1.13.18' });
  assert.deepEqual(f.localReads, ['client_update_ready_1.13.18']);
});

test('notice center renders the shared store and refreshes receipt status without a parallel cache',async()=>{
  const f=fixture();f.rows.received=[row()];f.rows.sent=[{...row(),read:true}];await f.open();
  assert.match(f.html(),/收到需求/);assert.match(f.html(),/data-ntask="task-1"/);
  await f.context._loadMateNoticeFolder('sent');assert.match(f.html(),/已送达 · /);
  assert.match(f.html(),/接收人已收到你发送的消息。\n收到需求/);
  assert.doesNotMatch(f.html(),/np-delivery/);
  f.rows.sent[0].sentStatus='read';f.context._renderNoticePanel();assert.match(f.html(),/已读 · /);
  assert.match(f.html(),/接收人已读你发送的消息。/);
  assert.deepEqual(f.refreshes,['received','sent']);
});
test('library attachments expose open, download, and save actions in both folders',async()=>{
  const attachment={id:'attachment-1',name:'shared.txt',size:12};
  const f=fixture();f.rows.received=[{...row(),kind:'mate_message',attachments:[attachment]}];f.rows.sent=[{...row(),kind:'mate_message',attachments:[attachment]}];
  await f.open();
  assert.equal((f.html().match(/data-notice-action="(?:open|download|save)"/g)||[]).length,3);
  await f.context._loadMateNoticeFolder('sent');
  assert.equal((f.html().match(/data-notice-action="(?:open|download|save)"/g)||[]).length,3);
});
test('a failed remote read keeps the row unread and reports failure instead of consuming locally',async()=>{
  const f=fixture();f.rows.received=[row()];f.failRead(true);await f.open();
  f.click({'data-nnotice':'mate-client','data-server-message':'server-1'});await settle();
  assert.deepEqual(f.localReads,[]);assert.deepEqual(f.reads,['server-1']);
  assert.equal(f.rows.received[0].read,false);assert.match(f.html(),/网络已断开|未读状态|重试/);
});
test('received task links open the authoritative detail even before task list hydration',async()=>{
  const f=fixture();f.rows.received=[row()];await f.open();
  f.click({'data-nnotice':'mate-client','data-server-message':'server-1','data-ntask':'task-1'});await settle();
  assert.deepEqual(f.opened,['task-1']);assert.deepEqual(f.reads,['server-1']);
});
test('sent receipt cards never call the recipient read API or consume inbox notices',async()=>{
  const f=fixture();f.rows.sent=[{...row(),read:true}];await f.open();
  await f.context._loadMateNoticeFolder('sent');
  assert.match(f.html(),/接收人已收到你发送的消息。/);
  assert.doesNotMatch(f.html(),/data-server-message=/);
  f.click({'data-nnotice':'mate-client'});await settle();
  assert.deepEqual(f.localReads,[]);assert.deepEqual(f.reads,[]);
});

for(const [receiptStatus,label] of [['accepted','已发送'],['delivered','已送达'],['read','已读']]){
  test('发件卡片直接展示'+label+'与接收人，发送状态不冒充送达',async()=>{
    const f=fixture();f.rows.sent=[{...row(),read:true,sentStatus:receiptStatus}];await f.open();
    await f.context._loadMateNoticeFolder('sent');
    assert.match(f.html(),new RegExp(label+' · <span data-user-content>接收人</span>'));
    assert.doesNotMatch(f.html(),/送达与已读回执/);
    if(receiptStatus==='accepted')assert.doesNotMatch(f.html(),/>已送达</);
  });
}
test('sent receipt copy retains the complete original message, files, preview and send time',async()=>{
  const text='完整正文\n'+ '长消息内容'.repeat(60)+'\n末尾原文';
  const message={...row(),kind:'mate_message',taskId:'',read:true,text,bodyText:text,
    at:new Date(2026,0,2,10,15).getTime(),readAt:new Date(2026,0,3,12,30).getTime(),
    attachments:[{id:'file-1',name:'shared.txt',size:12}],website:{previewUrl:'https://example.com/preview'}};
  const f=fixture();f.rows.sent=[message];await f.open();await f.context._loadMateNoticeFolder('sent');
  assert.ok(f.html().includes('接收人已收到你发送的消息。\n'+text));
  assert.match(f.html(),/shared.txt/);assert.match(f.html(),/展开全文/);assert.match(f.html(),/查看网页预览/);
  assert.match(f.html(),/np-time">10:15</);assert.doesNotMatch(f.html(),/np-unread-dot|class="np-row[^\"]* unread/);
  assert.equal(message.bodyText,text);assert.equal((f.html().match(/<article /g)||[]).length,1);
});
test('sent assignment receipts use the requirement title and existing localized receipt descriptors',async()=>{
  const f=fixture(),text='发送人 将需求「完整需求标题」交给你';
  f.rows.sent=[{...row(),read:true,text,bodyText:text}];await f.open();
  f.context.SoduWorkI18n={t:(key,_fallback,params)=>key==='notification.receipt.delivered'
    ? params.recipient+' received your message.'+params.subject:_fallback,translateText:value=>value==='已送达'?'Delivered':value};
  await f.context._loadMateNoticeFolder('sent');
  assert.match(f.html(),/Delivered · /);assert.match(f.html(),/接收人 received your message\.\n完整需求标题/);
  assert.doesNotMatch(f.html(),/交给你/);assert.match(f.html(),/data-ntask="task-1"/);
});
test('changing accounts before a queued click cannot acknowledge the old message as the new account',async()=>{
  const f=fixture();f.rows.received=[row()];await f.open();
  f.click({'data-nnotice':'mate-client','data-server-message':'server-1'});
  f.scope('two');f.rows.received=[];f.context._renderNoticePanel();await settle();
  assert.deepEqual(f.reads,[]);assert.doesNotMatch(f.html(),/收到需求/);
});

test('follow-up opens the new conversation but failed read acknowledgement keeps the notice unread',async()=>{
  const f=fixture();f.rows.received=[{...row(),kind:'mate_message'}];f.failRead(true);await f.open();
  const button=f.followUp('mate-client');await settle();
  assert.equal(f.followups.length,1);assert.match(f.followups[0].prefill,/收到需求/);
  assert.deepEqual(f.reads,['server-1']);assert.deepEqual(f.localReads,[]);
  assert.equal(f.rows.received[0].read,false);assert.match(f.html(),/网络已断开|重试/);assert.equal(button.disabled,false);
});

test('successful follow-up consumes only the confirmed message through the shared receipt helper',async()=>{
  const f=fixture();f.rows.received=[{...row(),kind:'mate_message'}, {...row(),id:'untouched',serverMessageId:'server-2'}];await f.open();
  f.followUp('mate-client');await settle();
  assert.equal(f.followups[0].newSession,true);assert.equal(f.followups[0].send,undefined);
  assert.deepEqual(f.reads,['server-1']);assert.deepEqual(f.localReads,[]);
  assert.equal(f.rows.received[0].read,true);assert.equal(f.rows.received[1].read,false);
});

test('failed follow-up never acknowledges or locally consumes the original message',async()=>{
  const f=fixture();f.rows.received=[{...row(),kind:'mate_message'}];await f.open();
  f.context.WorkspaceHost.open=()=>false;f.followUp('mate-client');await settle();
  assert.deepEqual(f.reads,[]);assert.deepEqual(f.localReads,[]);assert.equal(f.rows.received[0].read,false);
  assert.equal(f.toasts.length,1);
});

test('account switch while follow-up opens cannot acknowledge the previous account message',async()=>{
  const f=fixture();f.rows.received=[{...row(),kind:'mate_message'}];await f.open();
  let complete;f.context.WorkspaceHost.open=()=>new Promise(resolve=>{complete=resolve;});
  f.followUp('mate-client');await settle();assert.equal(typeof complete,'function');
  f.scope('two');f.rows.received=[];f.context._renderNoticePanel();complete(true);await settle();
  assert.deepEqual(f.reads,[]);assert.deepEqual(f.localReads,[]);assert.doesNotMatch(f.html(),/收到需求/);
});

test('historical report notifications retain the entire original message as a normal notice',async()=>{
  const f=fixture();
  const text='日报已生成：完成 2 项、记录 3 条进展';
  f.rows.received.push({id:'history',kind:'notice',text,at:Date.now()});
  await f.open();
  assert.ok(f.html().includes(text));
  assert.match(f.html(),/工作通知/);
  assert.doesNotMatch(f.html(),/is-report/);
});
