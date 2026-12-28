// Isolated browser only: no running SoduWork window, user data or backend is touched.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {CdpPage,listPages,delay} from './lib/cdp.mjs';
const client=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.resolve(process.argv[2]||path.join(os.tmpdir(),'soduwork-profile-evidence'));
fs.mkdirSync(output,{recursive:true});
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'soduwork-profile-browser-'));
const browser=process.env.CHROME_PATH || (process.platform==='darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'C:/Program Files/Google/Chrome/Application/chrome.exe');
const child=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check',
  '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,
  '--window-size=1120,780','about:blank'],{windowsHide:true,stdio:'ignore'});
// Let Node read protected Windows source files, as in the workspace theme test.
const server=http.createServer((req,res)=>{
  const file=path.resolve(client,'.'+new URL(req.url,'http://localhost').pathname);
  if(!file.startsWith(client+path.sep)||!(/\.(css|js)$/.test(file)||file===path.join(client,'tests','workspace-profile.html'))) return res.writeHead(404).end();
  const type=file.endsWith('.css')?'text/css':file.endsWith('.js')?'text/javascript':'text/html';
  fs.readFile(file,(error,data)=>error?res.writeHead(404).end():res.writeHead(200,{'Content-Type':type+';charset=utf-8'}).end(data));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let page;const checks=[];
try{
  let port;
  for(let i=0;i<80;i++){try{port=Number(fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);if(port)break;}catch{}await delay(100);}
  assert.ok(port,'isolated browser starts');
  page=await CdpPage.connect((await listPages(port))[0]);
  await page.call('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/tests/workspace-profile.html'});
  await page.waitFor(()=>document.querySelector('#wsRailMine [data-soduwork-user-initial]')?.textContent==='张' &&
    document.querySelector('.soduwork-auth-gate')?.hidden,null,10000);
  await page.call('Page.bringToFront');
  await page.call('Emulation.setFocusEmulationEnabled',{enabled:true});
  // Cover the former one-second identity polling interval before sending profile events.
  const idleWrites=await page.run(async()=>{
    const avatar=document.querySelector('#wsRailMine [data-soduwork-user-initial]');
    let writes=0;
    const observer=new MutationObserver(records=>{writes+=records.length});
    observer.observe(avatar,{childList:true,characterData:true,subtree:true});
    await new Promise(resolve=>setTimeout(resolve,1250));
    observer.disconnect();
    return writes;
  });
  assert.equal(idleWrites,0,'idle avatar must not be repainted');
  const skins=await page.run(()=>SkinRegistry.getSkins().map(s=>({id:s.id,name:s.name,theme:s.palette,skin:s.material})));
  for(const skin of skins){
    const result=await page.run(s=>{
      document.documentElement.dataset.theme=s.theme;document.documentElement.dataset.skin=s.skin;
      const avatar=document.querySelector('.ws-rail-avatar'), active=document.querySelector('#wsNav .active');
      return {initial:avatar.textContent,avatar:avatar.getBoundingClientRect().width,
        color:getComputedStyle(active).color, items:document.querySelectorAll('#wsNav button').length};
    },skin);
    assert.equal(result.initial,'张');assert.equal(result.avatar,24);assert.equal(result.items,12);
    checks.push({skin:skin.id,...result});
  }
  const identity=async user=>page.run(u=>window.dispatchEvent(new CustomEvent('soduwork-device-auth',{detail:{state:'active',user:u}})),user);
  for(const [user,initial] of [[{displayName:' Alice Example '},'A'],[{displayName:' ',username:'bob'},'B'],[{},'我'],[{displayName:'𠮷田'},'𠮷'],[{displayName:'<img src=x onerror=alert(1)>'},'<']]){
    await identity(user);
    assert.deepEqual(await page.run(()=>({text:document.querySelector('[data-soduwork-user-initial]').textContent,images:document.querySelectorAll('#wsRailMine img').length})),{text:initial,images:0});
  }
  await identity({displayName:'张三'});
  const state=await page.run(()=>{
    const status=document.querySelector('#wsHubState');
    WorkspaceShell.setConnected(false);
    const visible=status.checkVisibility() && !!status.textContent;
    WorkspaceShell.setConnected(true);
    return {visible,hidden:status.hidden};
  });
  assert.deepEqual(state,{visible:true,hidden:true});
  for(const width of [168,220,320,440]){
    await identity({displayName:'这是一个很长的同事姓名测试缩略显示'});
    const r=await page.run(w=>{
      document.documentElement.style.setProperty('--ws-side-w',w+'px');WorkspaceShell.setUpdateState({state:'ready',version:'test-only'});
      const b=document.querySelector('#wsRailMine'),a=b.querySelector('.ws-rail-avatar'),u=document.querySelector('#wsUpdate');
      // The rail intentionally expands the hit target with ::after. Measure the visible avatar.
      const button=b.getBoundingClientRect(), avatar=a.getBoundingClientRect();
      return {overflow:avatar.left<button.left || avatar.right>button.right,avatar:avatar.width,
        overlap:u.getBoundingClientRect().bottom>button.top};
    },width);
    assert.deepEqual(r,{overflow:false,avatar:24,overlap:false});
  }
  await identity({displayName:'张三'});await page.run(()=>{document.documentElement.style.removeProperty('--ws-side-w');WorkspaceShell.setUpdateState({state:'idle'});document.querySelector('#wsRailMine').focus()});
  assert.equal(await page.run(()=>document.activeElement.id),'wsRailMine');
  await page.call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',windowsVirtualKeyCode:13});
  await page.call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  assert.equal(await page.run(()=>profileCalls.filter(c=>c[0]==='account').length),1);
  await page.call('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
  await page.call('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
  assert.equal(await page.run(()=>profileCalls.filter(c=>c[0]==='account').length),2);
  const pos=await page.run(()=>{const r=document.querySelector('#wsRailMine').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}});
  const before=await page.run(()=>{const r=document.querySelector('#wsRailMine').getBoundingClientRect();return{width:r.width,height:r.height}});
  await page.call('Input.dispatchMouseEvent',{type:'mouseMoved',...pos});
  await delay(200);
  assert.deepEqual(await page.run(()=>{const r=document.querySelector('#wsRailMine').getBoundingClientRect();return{width:r.width,height:r.height}}),before);
  for(const type of ['mousePressed','mouseReleased'])await page.call('Input.dispatchMouseEvent',{type,...pos,button:'left',clickCount:1});
  assert.equal(await page.run(()=>profileCalls.filter(c=>c[0]==='account').length),3);
  await page.call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await page.run(()=>getComputedStyle(document.querySelector('#wsRailMine')).transitionDuration),'0s');
  assert.deepEqual(await page.run(()=>profileErrors),[]);
  await page.call('Input.dispatchMouseEvent',{type:'mouseMoved',x:1100,y:760});
  const shot=await page.call('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
  fs.writeFileSync(path.join(output,'profile-skins.png'),Buffer.from(shot.data,'base64'));
  const result={ok:true,skins:checks.length,checks:['identity Chinese/Latin/empty/Unicode/XSS','real connection-state transitions','168–440px with update badge','Enter, Space and pointer open personal account security','hover geometry stable','reduced motion'],skinResults:checks};
  fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{
  server.close();
  if(page){try{await page.call('Browser.close')}catch{}page.close();}
  if(child.exitCode===null)child.kill();
  // Keep the temporary isolated profile for failure diagnosis; never touch the user's profile.
}
