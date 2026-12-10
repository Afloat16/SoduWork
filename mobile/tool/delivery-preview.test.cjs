'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {spawn} = require('node:child_process');
const preview = require('../shared-conversation/delivery-preview.js');
const file = (name, text) => ({path: name, data: Buffer.from(text).toString('base64')});

test('delivery catalog rejects traversal, encoded traversal, absolute and duplicate file names', () => {
  for (const name of ['../index.html', '/index.html', 'C:/index.html', 'a\\b.html', 'a/./b.html',
    'a//b.html', '%2e%2e/index.html', 'index.html?x', 'a\0b']) {
    assert.throws(() => preview.catalog([file(name, 'x')]), /路径/);
  }
  assert.throws(() => preview.catalog([file('index.html', ''), file('index.html', '')]), /重复/);
  assert.throws(() => preview.catalog([{path: 'a.html', data: '!abc'}]), /编码/);
  assert.throws(() => preview.catalog([{path: 'a.html', data: 'a'.repeat(33 * 1024 * 1024)}]), /较大/);
});

test('relative resources resolve within the authenticated package only', () => {
  assert.equal(preview.resolvePath('../styles.css?cache=1', 'site/index.html'), 'styles.css');
  assert.equal(preview.resolvePath('./图片.png', 'site/index.html'), 'site/图片.png');
  assert.equal(preview.resolvePath('#chapter', 'index.html'), '');
  for (const ref of ['../../private.key', '%2e%2e/private.key', '%2fsecret', '//host/a', '/etc/passwd',
    'file:///secret', 'https://host/a', 'javascript:alert(1)', 'blob:fake', '%5c..%5csecret', '%252e%252e/a']) {
    assert.throws(() => preview.resolvePath(ref, 'index.html'));
  }
});

test('active content has an opaque origin and no authenticated network capabilities', () => {
  assert.equal(preview.SANDBOX, 'allow-scripts');
  for (const policy of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'",
    "worker-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"]) {
    assert.ok(preview.CSP.includes(policy), policy);
  }
  assert.ok(!preview.CSP.includes("'self'"));
});

// Run the actual browser parser and sandbox when Chrome is installed. A separate
// temporary profile keeps user sessions untouched; no account or model is used.
const chrome = process.env.SODUWORK_CHROME_PATH ||
  (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function stopBrowser(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  // Kill only the process tree launched above, never other Chrome sessions.
  if (process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide:true, stdio:'ignore'});
      const timer = setTimeout(() => { killer.kill(); resolve(); }, 2000);
      const finish = () => { clearTimeout(timer); resolve(); };
      killer.once('exit', finish); killer.once('error', finish);
    });
  } else child.kill('SIGKILL');
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const timer = setTimeout(finish, 1000);
      function finish() { clearTimeout(timer); child.removeListener('exit', finish); resolve(); }
      child.once('exit', finish);
    });
  }
}

async function browserResult(dir) {
  const profile = path.join(dir, 'profile');
  // Chromium's inherited CDP pipe avoids loopback readiness/interception races.
  // It connects only to the process started here and opens no debugging port.
  const child = spawn(chrome, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--remote-debugging-pipe',
    '--user-data-dir=' + profile, 'about:blank'], {windowsHide:true, stdio:['ignore','ignore','pipe','pipe','pipe']});
  let id = 0, sessionId, browserLog='', buffer='';
  child.stderr.on('data', chunk => {browserLog=(browserLog+chunk.toString()).slice(-2000);});
  const pending = new Map(), input = child.stdio[3], output = child.stdio[4];
  const rejectPending = error => {
    for (const row of pending.values()) { clearTimeout(row.timer); row.reject(error); }
    pending.clear();
  };
  child.on('error', rejectPending);
  child.on('exit', code => rejectPending(Error('Test Chrome exited: ' + code + '; ' + browserLog)));
  input.on('error', rejectPending); output.on('error', rejectPending);
  output.on('end', () => rejectPending(Error('Chrome debugger pipe closed; ' + browserLog)));
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 4 * 1024 * 1024) { rejectPending(Error('Chrome debugger response is too large')); return; }
    let end;
    while ((end=buffer.indexOf('\0')) >= 0) {
      const text=buffer.slice(0,end); buffer=buffer.slice(end+1);
      if (!text) continue;
      let message;
      try { message = JSON.parse(text); }
      catch (_) { rejectPending(Error('Chrome debugger returned invalid JSON')); return; }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params?.exceptionDetails;
        browserLog = (browserLog + '\n' + (details?.exception?.description || details?.text || '')).slice(-4000);
      }
      const row=pending.get(message.id);
      if (!row) continue;
      pending.delete(message.id); clearTimeout(row.timer);
      message.error ? row.reject(Error(message.error.message)) : row.resolve(message.result);
    }
  });
  const call=(method,params={},browserCommand=false,timeout=2000)=>new Promise((resolve,reject)=>{
      if (input.destroyed || child.exitCode !== null || child.signalCode !== null) { reject(Error('Chrome debugger is not connected')); return; }
      const serial=++id;
      const timer=setTimeout(()=>{pending.delete(serial);reject(Error('Chrome debugger timed out: ' + method + '; ' + browserLog));},timeout);
      pending.set(serial,{resolve,reject,timer});
      input.write(JSON.stringify({id:serial,method,params,...(!browserCommand && sessionId ? {sessionId} : {})}) + '\0', error => {
        if (error) { pending.delete(serial);clearTimeout(timer);reject(error); }
      });
    });
  try {
    // Readiness means a protocol reply, not merely a file/port being present.
    await call('Browser.getVersion',{},true,10000);
    const created=await call('Target.createTarget',{url:'about:blank'},true);
    const attached=await call('Target.attachToTarget',{targetId:created.targetId,flatten:true},true);
    sessionId=attached.sessionId;
    await call('Runtime.enable');
    await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await call('Page.navigate',{url:pathToFileURL(path.join(dir,'test.html')).href});
    const resultDeadline=Date.now()+8000;
    while(Date.now()<resultDeadline) {
      const result=await call('Runtime.evaluate',{expression:"document.querySelector('#result')?.textContent",returnByValue:true});
      const value=result.result?.value;
      if(value && value!=='pending') {
        const report = JSON.parse(value);
        return report.ok ? report : { ...report, browserLog };
      }
      await sleep(100);
    }
    throw Error('Browser verification did not finish after the real iframe layout wait');
  } finally {
    // Let Chrome flush and close its profile before the forced-stop fallback.
    // Killing it immediately can leave child processes holding SQLite files.
    const exited = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const finish = () => { clearTimeout(timer); child.removeListener('exit', finish); resolve(); };
      const timer = setTimeout(finish, 2000);
      child.once('exit', finish);
    });
    try { await call('Browser.close', {}, true); }
    catch (_) { /* Closing the debugger pipe can precede the close reply. */ }
    await exited;
    rejectPending(Error('Browser test finished'));
    await stopBrowser(child);
    input.destroy(); output.destroy(); child.stderr.destroy();
  }
}
test('conversation iframe submits governed plugin forms without navigating',
  {skip: !chrome || !fs.existsSync(chrome), timeout: 40000}, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-plugin-form-test-'));
    try {
      const host = fs.readFileSync(path.resolve(__dirname, '../lib/ui/shared_conversation_web.dart'), 'utf8');
      const sandbox = host.match(/frame\.setAttribute\(\s*'sandbox',\s*'([^']+)'/)[1];
      const scripts = ['plugin-ui-host.js', 'plugin-input-sheet.js'].map(name =>
        fs.readFileSync(path.resolve(__dirname, '../../client/components/panels', name), 'utf8'));
      const scenario = async function () {
        const check = (ok, message) => { if (!ok) throw Error(message); };
        try {
          let applied = 0, received;
          PluginInputSheet.open({
            plugin: {pluginId: 'form-test', name: 'Text test', inputs: [
              {key: 'text', type: 'textarea', label: 'Text', required: true},
            ]}, host: document.body,
            onApply(_prompt, values) { applied++; received = values.text; },
          });
          const form = document.querySelector('form');
          const submit = form.querySelector('[type=submit]');
          submit.click();
          check(applied === 0, 'empty required input must not apply');
          check(!form.querySelector('.pis-error').hidden, 'empty input must show validation');
          form.elements.text.value = 'First; second; third.';
          form.elements.text.dispatchEvent(new Event('input', {bubbles: true}));
          submit.click();
          await new Promise(resolve => setTimeout(resolve, 30));
          check(applied === 1 && received === 'First; second; third.', 'filled form must apply once');
          check(!document.querySelector('form'), 'accepted sheet must close');
          check(location.href === 'about:srcdoc', 'submission must not navigate');
          parent.postMessage({ok: true}, '*');
        } catch (error) { parent.postMessage({ok: false, error: error.message}, '*'); }
      };
      const page = '<!doctype html><meta charset="utf-8"><body><script>' +
        scripts.join('\n') + '\n(' + scenario.toString() + ')();</script>';
      fs.writeFileSync(path.join(dir, 'test.html'), '<pre id="result">pending</pre><iframe sandbox="' + sandbox + '"></iframe><script>onmessage=e=>{if(e.source===document.querySelector("iframe").contentWindow)document.getElementById("result").textContent=JSON.stringify(e.data)};document.querySelector("iframe").srcdoc=atob("' + Buffer.from(page).toString('base64') + '");</script>');
      const result = await browserResult(dir);
      assert.equal(result.ok, true, JSON.stringify(result));
    } finally {
      fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
    }
  });

test('browser builds three-file websites, rejects incomplete bundles, and isolates executing scripts',
  {skip: !chrome || !fs.existsSync(chrome), timeout: 40000}, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-preview-test-'));
    try {
      fs.copyFileSync(path.resolve(__dirname, '../shared-conversation/delivery-preview.js'), path.join(dir, 'preview.js'));
      const browserTest = async function () {
        const output = document.querySelector('#result'), results = [];
        const check = (ok, message) => { if (!ok) throw Error(message); results.push(message); };
        const encoded = (path, text) => ({path, data: btoa(unescape(encodeURIComponent(text)))});
        const pack = [encoded('index.html', '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><button id="run">运行</button><a id="models-link" href="#%E8%BD%A6%E5%9E%8B">车型</a><a id="named-link" href="#legacy-models">更多</a><a id="top-link" href="#">顶部</a><div style="height:1600px"></div><section id="车型">车型详情</section><div style="height:1000px"></div><a name="legacy-models">历史车型</a><div style="height:1000px"></div><script src="script.js"></script></body></html>'),
          encoded('styles.css', '#run{color:rgb(12,34,56)}'), encoded('script.js', `
            addEventListener('error',event=>parent.postMessage({testDelivery:true,error:event.message},'*'));
            addEventListener('DOMContentLoaded',function verifyVisible(){
            if(!innerHeight || !document.getElementById('车型').offsetHeight){requestAnimationFrame(verifyVisible);return}
            document.querySelector('#run').onclick=()=>{document.querySelector('#run').textContent='已运行'};
            document.querySelector('#run').click();
            let menuClosed=false,anchorPrevented=false;document.querySelector('#models-link').onclick=(event)=>{menuClosed=true;anchorPrevented=event.defaultPrevented};
            document.querySelector('#models-link').click();
            const anchorScrolled=scrollY>1000 && Math.abs(document.getElementById('车型').getBoundingClientRect().top)<2;
            document.querySelector('#named-link').click();
            const namedScrolled=scrollY>2000;
            document.querySelector('#top-link').click();
            const topScrolled=scrollY===0;
            let denied=false;try{parent.document.body.dataset.leaked='yes'}catch(e){denied=true}
            fetch('https://example.invalid/should-not-connect').then(()=>false,()=>true).then(blocked=>{
              setTimeout(()=>{
              parent.postMessage({testDelivery:true,text:document.querySelector('#run').textContent,
                color:getComputedStyle(document.querySelector('#run')).color,denied,blocked,
                anchorScrolled,namedScrolled,topScrolled,menuClosed,anchorPrevented,location:location.href},'*');
              },60);
            });
            });`)];
        try {
          const build = module.exports.build;
          check(typeof build === 'function', 'preview module loaded: ' + JSON.stringify(window.scriptErrors || []));
          const html = build({entryPath: 'index.html', files: pack});
          check(html.includes('data:text/javascript;base64,'), 'external JS mapped to authenticated bytes');
          const parsed = new DOMParser().parseFromString(html, 'text/html');
          check(parsed.head.querySelector('meta[http-equiv]').content.includes("connect-src 'none'"), 'CSP precedes source content');
          check(!parsed.querySelector('script[src="script.js"]'), 'relative scripts cannot reach parent origin');
          const externalFont = build({entryPath:'index.html',files:[encoded('index.html',
            '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="stylesheet" href="https://fonts.googleapis.com/css"><p>内容保留</p>')]});
          check(!externalFont.includes('fonts.googleapis.com') && externalFont.includes('内容保留'), 'external fonts disabled without hiding complete local content');
          const image = build({entryPath:'site/index.html',files:[encoded('site/index.html','<link rel="stylesheet" href="../styles/site.css"><img src="../image.png">'),
            encoded('styles/site.css','body{background:url(../image.png)}'),encoded('image.png','test image bytes')]});
          check((image.match(/data:image\/png;base64,/g)||[]).length===2, 'HTML and CSS resources resolve relative to their own file');
          const svgSource = `<svg xmlns="http://www.w3.org/2000/svg" width="260" height="260"><defs><filter id="noise"><feTurbulence baseFrequency=".8"/></filter></defs><rect width="260" height="260" filter="url(#noise)"/></svg>`;
          const svgUrl = 'data:image/svg+xml,' + encodeURIComponent(svgSource);
          const svgPage = build({entryPath:'index.html',files:[encoded('index.html', `<style>body{background:url("${svgUrl}")}</style><img src="data:image/svg+xml;base64,${btoa(svgSource)}">`)]});
          const svgDoc = new DOMParser().parseFromString(svgPage,'text/html');
          const svgImage = svgDoc.querySelector('img');
          check((svgPage.match(/data:image\/svg\+xml;base64,/g)||[]).length===2, 'inline CSS SVG and base64 SVG normalize as images');
          const decodedSvg = atob(svgImage.src.split(',')[1]);
          check(decodedSvg.includes('feTurbulence') && decodedSvg.includes('url(#noise)'), 'SVG filter artwork is retained');
          const imageProbe = new Image(); imageProbe.src = svgImage.src; await imageProbe.decode();
          check(imageProbe.naturalWidth===260, 'browser can decode the normalized SVG image');
          const activeSvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script><foreignObject><p>active</p></foreignObject><image href="https://example.invalid/leak"/><rect fill="url(https://example.invalid/leak)"/></svg>';
          const cleanedSvg = build({entryPath:'index.html',files:[encoded('index.html','<img src="data:image/svg+xml;base64,'+btoa(activeSvg)+'">')]});
          const cleanedSource = atob(new DOMParser().parseFromString(cleanedSvg,'text/html').querySelector('img').src.split(',')[1]);
          check(!/script|foreignObject|onload|example.invalid/.test(cleanedSource), 'SVG does not retain executable or external references');
          for (const sample of [
            {entryPath:'index.html',files:pack.slice(0, 2)},
            {entryPath:'index.html',files:[encoded('index.html','<img src="../private.png">')]},
            {entryPath:'index.html',files:[encoded('index.html','<img src="missing.png">')]},
            {entryPath:'index.html',files:[encoded('index.html','<iframe src="https://example.invalid"></iframe>')]},
            {entryPath:'index.html',files:[encoded('index.html','<script type="module">import "./missing.js"</script>')]},
          ]) {
            let failed=false; try { build(sample); } catch (_) { failed=true; }
            check(failed, 'unsupported or missing dependency fails before execution');
          }
          const report = new Promise(resolve => addEventListener('message', function receive(event) {
            if (event.data?.testDelivery) { removeEventListener('message', receive); resolve(event.data); }
          }));
          const opened = SoduWorkMobileDeliveryPreview.open({title:'三文件成果',entryPath:'index.html',files:pack,onDownload:async()=>{}});
          check(opened.ok, 'valid package opens');
          const frame=document.querySelector('iframe');
          check(frame.getBoundingClientRect().height > 200, 'browser lays out the mobile preview before interaction');
          check(frame.getAttribute('sandbox')==='allow-scripts', 'sandbox excludes parent origin, navigation and forms');
          check(frame.hasAttribute('credentialless'), 'credentialless iframe requested');
          const data = await report;
          check(!data.error, data.error || 'preview script completed without errors');
          check(data.text==='已运行', 'packaged script interaction executed');
          check(data.color==='rgb(12, 34, 56)', 'packaged stylesheet applied');
          check(data.denied && !document.body.dataset.leaked, 'child cannot read or mutate parent document');
          check(data.blocked, 'network fetch blocked by CSP');
          check(data.anchorScrolled && data.namedScrolled && data.topScrolled, 'decoded id, named anchor and empty hash scroll within the delivery: ' + JSON.stringify(data));
          check(data.menuClosed, 'anchor handling preserves page click handlers');
          check(data.anchorPrevented && data.location==='about:srcdoc' && document.querySelector('iframe')===frame, 'fragment clicks never replace the preview with the host page');
          check(document.querySelector('[role=dialog]').getBoundingClientRect().width <= innerWidth, 'mobile preview fits viewport');
          SoduWorkMobileDeliveryPreview.close();
          check(!document.querySelector('iframe'), 'close destroys executing preview');
          const missing = SoduWorkMobileDeliveryPreview.open({entryPath:'index.html',files:pack.slice(0,2)});
          check(!missing.ok && !document.querySelector('iframe'), 'incomplete package never renders partial success');
          check(document.querySelector('[role=status]').textContent.includes('无法完整预览'), 'incomplete package has clear download fallback');
          SoduWorkMobileDeliveryPreview.close();
          output.textContent=JSON.stringify({ok:true,checks:results.length});
        } catch (error) { output.textContent=JSON.stringify({ok:false,error:error.message,results}); }
      };
      fs.writeFileSync(path.join(dir, 'test.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><pre id="result">pending</pre><script>var module={exports:{}},scriptErrors=[];addEventListener("error",e=>scriptErrors.push(e.message||e.target?.src),true);</script><script src="preview.js"></script><script>(' + browserTest.toString().replace(/<\/script/gi, '<\\/script') + ')();</script>');
      const report = await browserResult(dir);
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.ok(report.checks >= 18);
    } finally {
      // This path comes directly from mkdtemp inside os.tmpdir; never a user path.
      await fs.promises.rm(dir, {recursive:true,force:true,maxRetries:10,retryDelay:200});
    }
  });

test('standalone file preview runs a game inside the packaged mobile frame', {skip: !chrome || !fs.existsSync(chrome), timeout: 40000}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-file-preview-'));
  try {
    const renderer = fs.readFileSync(path.resolve(__dirname, '../assets/shared-conversation/delivery-preview.js'), 'utf8');
    const template = fs.readFileSync(path.resolve(__dirname, '../assets/document-frame.html'), 'utf8');
    const game = '<button id="play">Play</button><script>document.getElementById("play").onclick=()=>top.postMessage({played:true},"*");document.getElementById("play").click()</script>';
    const payload = JSON.stringify({entryPath:'index.html',files:[file('index.html',game)]});
    const page = template.replace('/* FILE */', () => payload).replace('/* RENDERER */', () => renderer.replace(/<\/script/gi,'<\\/script'));
    fs.writeFileSync(path.join(dir,'test.html'), '<pre id="result">pending</pre><iframe sandbox="allow-scripts"></iframe><script>onmessage=e=>{if(e.origin==="null" && e.data.played)document.getElementById("result").textContent=JSON.stringify({ok:true})};document.querySelector("iframe").srcdoc=atob("' + Buffer.from(page).toString('base64') + '");</script>');
    assert.equal((await browserResult(dir)).ok,true);
  } finally {
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
