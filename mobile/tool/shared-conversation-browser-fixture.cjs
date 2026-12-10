'use strict';
// Isolated visual acceptance fixture: no account, Hub or model calls.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '../build/shared-conversation-contract');
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>共享对话验收 · 本机样例</title>
<style>body{margin:0;background:#eee;font:14px sans-serif}header{padding:8px;text-align:center}iframe{display:block;width:100%;height:calc(100dvh - 34px);border:0}output{position:fixed;top:0;left:0;background:#fff}</style>
<header>本机样例 · 不连接真实账号</header><iframe title="SoduWork 对话" src="/shared/index.html#channel=fixture"></iframe><output id="actions"></output>
<script>
const frame=document.querySelector('iframe');let selected='model-a';
const noExecutor=new URLSearchParams(location.search).has('no-executor');
const demoWorkflow=new URLSearchParams(location.search).has('workflow');let started=false;
const plugin={pluginId:'fixture-plugin',bindingId:'fixture-binding',version:'1.0',name:'报告流程',runnable:true,capabilities:{hasWorkflow:true},workflow:[{key:'summary',name:'生成报告'}],inputs:[{key:'topic',label:'报告主题',type:'text',required:true}]};
const run={id:'fixture-run',taskId:'fixture-task',state:'succeeded',name:'报告流程',input:{instruction:'生成工作报告'},output:{summary:'报告已生成'},nodes:[{id:'node-1',key:'prepare',name:'准备材料',type:'script',state:'succeeded',output:{files:1}},{id:'node-2',key:'summary',name:'生成报告',type:'ai',state:'succeeded',executor:{ref:'node-ref'}}]};
const rows=[{id:'report',taskId:'fixture-task',filename:'report.txt',role:'output',size:12,createdAt:1000,contentType:'text/plain'},{id:'proof',filename:'proof.txt',role:'evidence',size:4}];
const delivery={id:'delivery-fixture',filename:'report.txt',title:'工作成果',files:[{path:'report.txt',size:12}]};
window.addEventListener('message',async event=>{
 if(event.source!==frame.contentWindow||event.origin!==location.origin||event.data.channel!=='fixture'||event.data.type!=='soduwork-conversation')return;
 const {id,method,args}=event.data;let result;
 try{
 if(method==='ready')result={scope:'fixture',taskId:demoWorkflow||noExecutor?'':'fixture-task',title:'成果验收'};
 else if(method==='workflowPoll')result=started?{ok:true,workflow:true,taskId:'fixture-task',runId:run.id,run,sessions:[{key:'node-2:node-ref',nodeId:'node-2',ref:'node-ref',page:{ok:true,last:1,status:'done',engine:'opencode',items:[{seq:1,kind:'say',text:'报告已经完成，请查看 report.txt。'}]}}]}:{ok:true,workflow:false,taskId:args.taskId};
 else if(method==='workflowStart'){started=true;document.querySelector('output').textContent='工作流已受理';result={ok:true,workflow:true,phase:'started',requestId:args.requestId,taskId:'fixture-task',runId:run.id,run};}
 else if(method==='plugins')result={items:[plugin]};
 else if(method==='catalog')result={targets:{summary:'尚未配置云端执行机',targets:noExecutor?[]:[{type:'agent',remote:true,online:true,runnerId:'fixture-runner',agentId:'opencode',name:'OpenCode',modelMode:'managed',modelPick:true}]},models:{usable:[{name:'model-a',label:'模型 A'},{name:'model-b',label:'模型 B'}]}};
 else if(method==='poll')result={ok:true,runnerId:'fixture-runner',engine:'opencode',model:selected,status:'done',last:2,items:[{seq:1,kind:'user',text:'整理工作进展并生成报告',at:'2026-10-26T01:00:00Z'},{seq:2,kind:'say',text:'已整理好工作报告，请查看 report.txt。',at:'2026-10-26T01:01:00Z'}]};
 else if(method==='artifacts')result=rows;
 else if(method==='delivery'||method==='syncDelivery')result={ok:true,state:'synced',delivery};
 else if(method==='artifactAction'||method==='openDelivery'){document.querySelector('output').textContent='已打开成果';result={ok:true};}
 else if(method==='say'){selected=args.executionSelection?.modelName||selected;document.querySelector('output').textContent='已接收：'+selected;result={ok:true,acceptedSelection:args.executionSelection};}
 else if(method==='mates')result={mates:[{id:'fixture-mate',name:'验收同事',org:'样例团队',hasBox:true,canReceive:true}]};
 else if(method==='draftMate')result={ok:true,text:'您好，工作报告已整理完成。',source:'model'};
 else if(method==='sendMate'){document.querySelector('output').textContent='样例通知已保存';result={ok:true,messageId:'receipt',status:'accepted'};}
 else result={ok:true};
 frame.contentWindow.postMessage({channel:'fixture',type:'soduwork-conversation-host',id,result},location.origin);
 }catch(error){frame.contentWindow.postMessage({channel:'fixture',type:'soduwork-conversation-host',id,error:{message:error.message}},location.origin);}
});
</script>`;
const server=http.createServer((req,res)=>{
 const pathname=new URL(req.url,'http://fixture').pathname;
 if(pathname==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(new URL(req.url,'http://fixture').searchParams.has('mobile') ? html.replace('<style>', '<style>body{max-width:390px!important;margin:0 auto!important}') : html);}
 const file=path.resolve(root, '.'+decodeURIComponent(pathname.slice('/shared'.length)));
 if(!pathname.startsWith('/shared/')||!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);return res.end();}
 const types={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.json':'application/json'};
 res.setHeader('Content-Type',types[path.extname(file)]||'application/octet-stream');res.setHeader('Cache-Control','no-store');res.end(fs.readFileSync(file));
});
server.listen(18898,'127.0.0.1',()=>console.log('isolated fixture http://127.0.0.1:18898'));
