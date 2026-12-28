'use strict';
// Production decorators and actual Chromium DOM; isolated, no model or service.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_CRASHPAD_PIPE_NAME', 'CHROME_CRASHPAD_PIPE_HANDLE']) delete env[key];
  require('node:child_process').spawn(electron, [__filename], { env, windowsHide: true, stdio: 'inherit' })
    .on('error', error => { console.error(error); process.exitCode = 1; })
    .on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow } = electron;
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
  const output = path.resolve(__dirname, '../../outputs/chat-delivery-previews');
  fs.mkdirSync(output, { recursive: true });
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-delivery-previews-')));
  const report = { ok: false, cases: [] }; let win;
  app.whenReady().then(async () => {
    win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { contextIsolation: false, nodeIntegration: false } });
    await win.loadURL('data:text/html;charset=utf-8,<textarea id="cpInput" hidden>home draft</textarea><main class="nchat"><div id="messages"></div><textarea id="nchatInput">keep this draft</textarea></main>');
    const js = async source => {
      const value = await win.webContents.executeJavaScript('(async()=>{try{return await (0,eval)(' + JSON.stringify(source) + ')}catch(error){return{fixtureError:error.stack}}})()', true);
      if (value?.fixtureError) throw Error(value.fixtureError + '\nSource: ' + source);
      return value;
    };
    const click = async selector => {
      const point = await js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
      await new Promise(resolve => setTimeout(resolve, 60));
    };
    await win.webContents.insertCSS(':root{--line:#dde2e8;--ink:#232b35;--ink-2:#303946;--ink-3:#66717f;--bg-0:#fff;--bg-1:#f6f7f9;--accent:#387eed;--font-ui:system-ui}body{font:15px system-ui;margin:20px;background:var(--bg-0);color:var(--ink)}body.dark{--line:#414a56;--ink:#e9eef5;--ink-2:#d5dde8;--ink-3:#b3bdcc;--bg-0:#1c2028;--bg-1:#242b36;--accent:#8bb8ff}.nchat{max-width:560px;margin:auto}textarea{box-sizing:border-box;width:100%;margin-top:24px}');
    await win.webContents.insertCSS(fs.readFileSync(path.resolve(__dirname, '../components/panels/panels-library.css'), 'utf8'));
    await win.webContents.insertCSS(fs.readFileSync(path.resolve(__dirname, '../components/panels/chat-deliveries.css'), 'utf8'));
    const nativeIcon = await app.getFileIcon(path.resolve(__dirname, '../desk.html'));
    await js('window.soduWorkAPI={fileTypeIcon:async()=>({ok:true,dataUrl:' + JSON.stringify(nativeIcon.toDataURL()) + '})};void 0;');
    await js(`window.currentScope='owner-a';window.currentRef='delivery-chat';window.events=[];window.notices=[];
      window.NativeChat={sessionInfo:()=>({ref:currentRef})};window.petSay=text=>notices.push(text);
      window.SoduWorkAPI={taskStorageKey:()=>currentScope,saveLibraryDelivery:async payload=>({ok:true,delivery:{id:'saved',files:[{path:'index.html',size:1}]}})};
      addEventListener('soduwork-cloud-delivery-continue',event=>events.push(event.detail));
      window.site={artifactId:'site',name:'index.html',relative:'index.html',primary:true,changedInTurn:true,at:1};
      window.shot={artifactId:'shot',name:'screenshot.png',relative:'screens/screenshot.png',primary:false,processEvidence:true,at:2};
      window.base='<article class="nmsg user" data-chat-node="message:0">Build</article>'+ '<article class="nmsg ai" data-chat-node="message:1" data-delivery-final="false"><span data-output-image-ref="screens/screenshot.png">Screenshot</span></article>'+ '<article class="nmsg ai" data-chat-node="message:2" data-delivery-final="true"><div class="ntext"><a href="index.html">Website</a></div></article>';
      window.calls=[];window.api={inspectDelivery:async(ref,ids)=>{calls.push(['inspect',ids]);return{ok:true,manifest:{files:[{path:'index.html',size:1}]}}},prepareDelivery:async(ref,ids)=>{calls.push(['prepare',ids]);return{ok:true,manifest:{files:[{path:'index.html',size:1}]}}}};
      messages.addEventListener('click',event=>{if(event.target.closest('[data-delivery-retry],[data-delivery-local]'))void ChatDeliveries.handle(event.target,api)});
      window.render=(html,files,snapshot={},previous=null)=>messages.innerHTML=ChatOutputLinks.decorate(html,files,currentRef,{status:'idle',...snapshot},previous);void 0;`);
    for (const name of ['chat-dom-patch.js', 'panels-chat-tools.js', 'library-file-icons.js', 'chat-deliveries.js', 'chat-output-links.js', 'chat-composer-bindings.js']) await js(fs.readFileSync(path.resolve(__dirname, '../components/panels', name), 'utf8'));
    const converted = await js(`(()=>{
      const svg = { artifactId: 'vector', name: '山水画.svg', relative: '山水画.svg' };
      const png = { artifactId: 'bitmap', name: '山水画.png', relative: '山水画.png', primary: true, changedInTurn: true };
      const archived = { ...png, changedInTurn: false, artifactId: 'version:png', originalArtifactId: 'bitmap',
        versionId: 'png', turnId: 'export', userMessageIndex: 2 };
      const transcript = [{role:'user',text:'Draw',submissionId:'draw'}, {role:'assistant',text:svg.name},
        {role:'user',text:'Convert to PNG',submissionId:'export'}, {role:'assistant',text:png.name}];
      const html = transcript.map((row,i)=>'<article class="nmsg '+(row.role==='user'?'user':'ai')+'" data-chat-node="message:'+i+
        '" data-output-task="" data-delivery-current="'+(i===3)+'" data-delivery-final="true"><div class="ntext">'+row.text+'</div></article>').join('');
      const ids = () => [...messages.querySelectorAll('[data-output-image]')].map(node=>node.dataset.outputImage);
      const previews = [false,true].map(localReplica=>{
        render(html,[svg,png,archived],{messages:transcript,localReplica});
        return ids();
      });
      // A task can retain older versions of the same working path in arbitrary index order.
      const old = {...archived, artifactId:'version:old', versionId:'old', turnId:'draw',userMessageIndex:0};
      render(html.replaceAll('data-output-task=""','data-output-task="task"').replace(png.name,'Done'),
        [png,archived,old].map(file=>({...file,taskId:'task'})),{messages:transcript});
      return [...previews, ids()];
    })()`);
    assert.deepEqual(converted, [['version:png'], ['version:png'], ['version:png']]);
    report.cases.push('Converting a vector to PNG shows the frozen output once in live and reopened chats');

    await js('render(base,[site,shot]);');
    assert.equal(await js('messages.querySelector("[data-delivery-continue]")'), null, 'file actions replace the retired continue shortcut');
    assert.equal(await js('messages.querySelector("[data-delivery-retry]").hidden'),false);
    assert.equal(await js('messages.querySelectorAll(".noutput-image").length'), 1);
    assert.equal(await js('messages.querySelectorAll(".ndelivery").length'), 1);
    assert.equal(await js('messages.querySelectorAll("[data-output-image=shot]").length'), 1);
    assert.equal(await js('messages.querySelector(".ndelivery").closest("article").dataset.chatNode'), 'message:2');
    await js('ChatDeliveries.hydrate(messages,{api,ref:currentRef,snapshot:{status:"idle"}});');
    await js('ChatDeliveries.handle(messages.querySelector("[data-delivery-retry]"),api)');
    assert.equal(await js('calls.every(row=>row[1].length===1&&row[1][0]==="site")'), true);
    assert.equal(await js('messages.querySelectorAll("[data-output-image=shot]").length'), 1);
    assert.equal(await js('messages.querySelector("[data-delivery-files-count]").textContent'), '1 个文件');
    assert.equal(await js(`(()=>{
      const header=messages.querySelector('.ndelivery > header'), title=header.querySelector('.ndelivery-heading button');
      return [header.parentElement,header,header.querySelector('.ndelivery-icon'),title.firstElementChild].every(el=>ChatComposerBindings.outputPreviewButton(el)===title)
        && [...header.querySelectorAll('.ndelivery-actions button')].every(el=>!ChatComposerBindings.outputPreviewButton(el));
    })()`),true,'the single-file header and icon use the title target while toolbar buttons keep their own actions');
    assert.equal(await js(`(()=>{
      const card=messages.querySelector('.ndelivery[data-preview-file]'),title=card.querySelector('[data-delivery-title]');
      const selection=getSelection(),range=document.createRange();range.selectNodeContents(title);
      selection.removeAllRanges();selection.addRange(range);
      const borderWhileSelecting=ChatComposerBindings.outputPreviewButton(card);
      selection.removeAllRanges();
      return !borderWhileSelecting && !ChatComposerBindings.outputPreviewButton(card.querySelector('.ndelivery-files'));
    })()`),true,'selecting card text and clicking nested details retain their native behavior');
    report.cases.push('Explicit evidence appears above its final delivery without entering inspect, save or file-count collections');

    await js(`window.titledSite={...site,artifactId:'titled-site',kind:'website',title:'四季花园'};
      window.websiteManifest={title:'成果包',files:[{path:'index.html',size:1},{path:'style.css',size:2}]};
      window.titleCalls=[];window.titleApi={inspectDelivery:async(ref,ids)=>{titleCalls.push(['inspect',ids]);return{ok:true,manifest:websiteManifest}},prepareDelivery:async(ref,ids)=>{titleCalls.push(['prepare',ids]);return{ok:true,manifest:websiteManifest}}};
      window.SoduWorkAPI.saveLibraryDelivery=async()=>({ok:true,delivery:{id:'saved-website',...websiteManifest}});
      render(base,[titledSite,shot]);ChatDeliveries.hydrate(messages,{api:titleApi,ref:currentRef,snapshot:{status:'idle'}});void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,0))');
    assert.equal(await js('messages.querySelector("[data-delivery-title]").textContent'), '四季花园.zip', 'a website package retains its title and archive suffix after dependency inspection');
    assert.equal(await js('ChatComposerBindings.outputPreviewButton(messages.querySelector(".ndelivery-icon"))?.dataset.openApp'), 'titled-site',
      'the inspected website icon still opens its page when the ZIP gains supporting files');
    await js('ChatDeliveries.handle(messages.querySelector("[data-delivery-retry]"),titleApi)');
    assert.equal(await js('messages.querySelector("[data-delivery-title]").textContent'), '四季花园.zip', 'a website package retains its title and archive suffix after saving');
    assert.equal(await js('titleCalls.every(row=>row[1].length===1&&row[1][0]==="titled-site")'), true);
    assert.equal(await js('messages.querySelectorAll("[data-output-image=shot]").length'), 1);
    for (const variant of ['multiple', 'archive']) {
      await js(`window.titleVariant=${JSON.stringify(variant)};
        render('<article class="nmsg ai">Done</article>',titleVariant==='multiple'?[{...titledSite,artifactId:'multi-site'}, {...site,artifactId:'other-result',name:'notes.md',relative:'notes.md',kind:'document'}]:[{...site,artifactId:'archive',name:'site.zip',relative:'site.zip',kind:'archive',title:'Website export'}]);
        ChatDeliveries.hydrate(messages,{api:titleApi,ref:currentRef,snapshot:{status:'idle'}});void 0;`);
      await js('new Promise(resolve=>setTimeout(resolve,0))');
      assert.equal(await js('messages.querySelector("[data-delivery-title]").textContent'), '成果包.zip', variant + ' retains the package title and archive suffix');
    }
    await js(`render(base,[{...site,name:'report.docx',relative:'report.docx',artifactId:'office'}]);void 0`);
    assert.equal(await js('!!ChatComposerBindings.outputPreviewButton(messages.querySelector(".ndelivery-icon"))'),false,
      'card padding must not launch an external application');
    report.cases.push('A single website keeps its explicit title through multi-file inspection/save; multiple primary outputs and archives keep package naming, evidence stays out of selections');

    await js('render(base,[site]);window.prior=messages.cloneNode(true);render(base,[site,shot],{},prior);');
    assert.equal(await js('messages.querySelectorAll(".ndelivery").length'), 1);
    assert.equal(await js('messages.querySelectorAll("[data-output-image=shot]").length'), 1);
    // Direct decoration covers a retained, already-hydrated card receiving a late preview entry.
    await js('window.card=messages.querySelector(".ndelivery");window.late=document.createElement("button");late.className="noutput-image";late.dataset.outputImage="late";late.textContent="late.png";card.parentElement.append(late);ChatDeliveries.decorate(messages,[site,shot,{artifactId:"late",name:"late.png",processEvidence:true,primary:false}],currentRef,{status:"idle"});');
    assert.equal(await js('messages.querySelector(".ndelivery")===card&&late.nextElementSibling===card'), true);
    report.cases.push('Late screenshots update existing groups, including retained hydrated cards');
    await js(`render(base,[site,shot]);window.imageReads=[];window.imageApi={artifactAction:(ref,id,mode)=>new Promise(resolve=>imageReads.push({ref,id,mode,resolve}))};
      ChatOutputLinks.hydrateImages(messages,[site,shot],{ref:currentRef,api:imageApi});
      window.loadingImage=messages.querySelector('[data-output-image=shot]');window.clonedImage=loadingImage.cloneNode(true);loadingImage.replaceWith(clonedImage);
      ChatOutputLinks.hydrateImages(messages,[site,shot],{ref:currentRef,api:imageApi});
      window.imageReply={ok:true,mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};
      imageReads[0].resolve(imageReply);imageReads[1].resolve(imageReply);void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,0))');
    assert.equal(await js("messages.querySelectorAll('[data-output-image=shot] img').length"), 1);
    assert.equal(await js("clonedImage.nextElementSibling.matches('.ndelivery')"), true);
    assert.equal(await js("imageReads.every(row=>row.ref===currentRef&&row.id==='shot'&&row.mode==='image')"), true);
    await js(`render(base,[site,shot]);ChatOutputLinks.hydrateImages(messages,[site,shot],{ref:currentRef,api:imageApi});currentScope='changed-image-owner';imageReads.at(-1).resolve(imageReply);void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,0))');
    assert.equal(await js("messages.querySelectorAll('[data-output-image=shot] img').length"), 0);
    await js("currentScope='owner-a';void 0;");
    report.cases.push('Inline images use authorized thumbnail reads, recover copied loading nodes, remain above delivery, and discard late bytes after account changes');


    await js('render(base,[shot],{delivery:{presentation:"summary"}});');
    assert.equal(await js('messages.querySelectorAll("[data-output-image=shot]").length'), 1);
    assert.equal(await js('messages.querySelectorAll("[data-delivery-retry],[data-delivery-archive],[data-delivery-local]").length'), 0);
    await js(`render('<article class="nmsg ai"><span data-output-image-ref="art.png">Art</span></article>',[{artifactId:'art',name:'art.png',relative:'art.png',primary:true,changedInTurn:true}]);`);
    assert.equal(await js('messages.querySelectorAll(".ndelivery").length'), 1);
    assert.equal(await js('messages.querySelectorAll(".noutput-image").length'), 1);
    assert.equal(await js('messages.querySelectorAll(".ndelivery-preview").length'), 0);
    report.cases.push('Summary-only evidence remains previewable; a primary image has one ordinary delivery group');

    // Opening a saved file in the library preserves the current conversation draft.
    await js(`render(base,[site,shot]);nchatInput.setSelectionRange(2,6);nchatInput.blur();
      window.savedOpens=[];window.LibraryTransfer={decorateOutputs(){}, openSavedItem:async item=>savedOpens.push(item)};void 0;`);
    assert.equal(await js('messages.querySelectorAll("[data-delivery-open]").length'), 0);
    await click('[data-delivery-retry]');
    assert.equal(await js('savedOpens.at(-1).id'),'saved');
    assert.deepEqual(await js('[nchatInput.value,nchatInput.selectionStart,nchatInput.selectionEnd]'),['keep this draft',2,6]);
    await js('window.oldOpen=messages.querySelector("[data-delivery-retry]");currentScope="owner-b";ChatDeliveries.handle(oldOpen,api);');
    assert.equal(await js('savedOpens.length'),1,'a retained card cannot open another account\'s saved delivery');
    report.cases.push('Locating a saved file in the library preserves the draft and selection; account changes reject retained cards');

    await js(`currentScope='owner-a';render(base.replace('data-delivery-final="true"','data-delivery-final="true" data-delivery-current="false"'),[{...site,changedInTurn:false},shot]);`);
    assert.equal(await js('messages.querySelectorAll("[data-delivery-open]").length'), 0);
    await click('[data-delivery-retry]');
    assert.equal(await js('savedOpens.length'),2);
    assert.equal(await js('nchatInput.value'),'keep this draft');
    report.cases.push('Historical saved deliveries open in the library without replacing the current conversation draft');

    await js(`window.localCalls=[];window.localOpens=[];
      window.WorkspaceHost={open:async(name,options)=>{localOpens.push({name,options});return true}};
      api.continueLocalDelivery=async(ref,ids)=>{localCalls.push({ref,ids});return{ok:true,files:[{path:'index.html'}]}};
      render('<article class="nmsg ai" data-output-task="cloud-task">Done</article>',[{...site,cloudTaskId:'cloud-task',remoteMaterialized:true,role:'output'}],{cloudHandoff:{taskId:'cloud-task'}});`);
    await click('[data-delivery-local]');
    assert.deepEqual(await js('localCalls.at(-1)'),{ref:'delivery-chat',ids:['site']});
    assert.equal(await js('localOpens.at(-1).name'),'create');
    assert.equal(await js('localOpens.at(-1).options.newSession'),true);
    assert.equal(await js('nchatInput.value'),'keep this draft');
    await js('window.oldLocal=messages.querySelector("[data-delivery-local]");currentRef="different-chat";ChatDeliveries.handle(oldLocal,api);');
    assert.equal(await js('localCalls.length'),1,'a changed conversation cannot continue a retained cloud delivery');
    assert.ok(await js('notices.length>0'));
    await js('currentRef="delivery-chat";currentScope="owner-b";ChatDeliveries.handle(oldLocal,api);');
    assert.equal(await js('localCalls.length'),1);
    await js('currentScope="owner-a";');
    report.cases.push('Cloud delivery continues in a new local conversation, preserves the draft and rejects changed chat/account');
    await js(`currentRef='cloud-revision';window.archiveCalls=[];
      window.localManifest={revision:'b'.repeat(64),files:[{path:'index.html',size:1},{path:'style.css',size:2}]};
      SoduWorkAPI.getTaskLibraryDeliveryStatus=async()=>({delivery:null,manifest:{revision:'a'.repeat(64),files:localManifest.files}});
      window.archiveApi={cloud:{materialize:async()=>({ok:true,artifacts:[{artifactId:'cached-site',remoteAttachmentId:'remote-page',cloudTaskId:'revision-task',relative:'index.html',name:'index.html'}]})},
        inspectDelivery:async()=>({ok:true,manifest:localManifest}),
        openLocalDelivery:async(ref,ids,options)=>{archiveCalls.push({ref,ids,options});return{ok:true}},
        openDeliveryArchive:async(ref,ids,options)=>{archiveCalls.push({ref,ids,options});return{ok:true}}};
      render('<article class="nmsg ai" data-output-task="revision-task">Done</article>',[{...site,taskId:'revision-task',attachmentId:'remote-page',cloudPending:true,role:'output'}],{cloudHandoff:{taskId:'revision-task'}});
      ChatDeliveries.hydrate(messages,{api:archiveApi,ref:currentRef,snapshot:{status:'idle'}});void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,0))');
    await js('ChatDeliveries.handle(messages.querySelector("[data-delivery-reveal]"),archiveApi)');
    await js('ChatDeliveries.handle(messages.querySelector(".ndelivery-actions [data-delivery-archive]"),archiveApi)');
    assert.deepEqual(await js('archiveCalls.map(call=>call.options)'), [
      {bundle:true,revision:'b'.repeat(64)}, {bundle:true,revision:'b'.repeat(64)},
    ], 'a remote receipt revision must not be used to validate a newly materialized local package');
    await js('delete SoduWorkAPI.getTaskLibraryDeliveryStatus;currentRef="delivery-chat";');
    report.cases.push('Cloud ZIP actions inspect the materialized local revision and reuse it for both open and reveal');
    await js(`render('<article class="nmsg user">Request</article><article class="nmsg ai" data-output-task="task-a" data-delivery-final="false"><span data-output-image-ref="a.png">A</span></article><article class="nmsg ai" data-output-task="task-a" data-delivery-final="true">A done</article><article class="nmsg ai" data-output-task="task-b" data-delivery-final="true"><span data-output-image-ref="b.png">B</span></article>',[{...shot,artifactId:'image-a',relative:'a.png',name:'a.png',taskId:'task-a'},{...shot,artifactId:'image-b',relative:'b.png',name:'b.png',taskId:'task-b'}]);`);
    assert.deepEqual(await js('Array.from(messages.querySelectorAll("[data-output-image]")).map(node=>[node.dataset.outputImage,node.closest("article").dataset.outputTask])'), [['image-a', 'task-a'], ['image-b', 'task-b']]);
    report.cases.push('Simultaneous task screenshots remain attached to their own final message and group');
    await js('render(base,[site,shot]);');
    await js('SoduWorkLibraryFileIcons.hydrate(messages);');
    for (let tries = 0; tries < 30 && !await js('!!messages.querySelector(".library-native-file-icon img:not([hidden])")?.naturalWidth'); tries++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await js('!!messages.querySelector(".library-native-file-icon img:not([hidden])")?.naturalWidth'), true);
    for (const dark of [false, true]) for (const width of [900, 360]) {
      await js('document.body.classList.toggle("dark",' + dark + ')');
      win.setContentSize(width, 700); await js('new Promise(resolve=>requestAnimationFrame(resolve))');
      assert.equal(await js('document.documentElement.scrollWidth<=innerWidth'), true);
      fs.writeFileSync(path.join(output, 'group-' + (dark ? 'dark-' : '') + width + '.png'), (await win.webContents.capturePage()).toPNG());
    }
    report.cases.push('Actual native file icons and combined delivery groups fit light/dark 900 px and 360 px widths');
    await js(fs.readFileSync(path.resolve(__dirname, '../components/panels/library-file-icons.js'), 'utf8'));
    await js(`soduWorkAPI.fileTypeIcon=async()=>({ok:false});currentRef='fallback-package';render(base,[site]);
      window.fallbackApi={inspectDelivery:async()=>({ok:true,manifest:{files:[{path:'index.html',size:1},{path:'style.css',size:1}]}})};
      ChatDeliveries.hydrate(messages,{api:fallbackApi,ref:currentRef,snapshot:{status:'idle'}});`);
    for (let tries=0;tries<40&&!await js('!!messages.querySelector("[data-native-file-icon=zip]")');tries++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(await js('(()=>{const node=messages.querySelector("[data-native-file-icon=zip]"),svg=node?.querySelector(".library-file-fallback svg");return !!svg&&svg.checkVisibility()&&node.textContent===""&&svg.getBoundingClientRect().width<=18})()'), true,
      'a delivery becoming a ZIP must retain a bounded SVG when native lookup fails');
    report.cases.push('Late ZIP package metadata retains the shared SVG fallback without extension text');
    await js(fs.readFileSync(path.resolve(__dirname, '../core/media-declaration.js'), 'utf8'));
    assert.equal(await js('typeof ChatMedia'), 'undefined', 'shared conversation rendering resolves local declarations without the desktop media player');
    await js(`window.qwenMedia = '<div class="nmd"><pre><code class="language-soduwork-media">{"type":"image","items":[{"url":"pentagon.png"}]}</code></pre></div>';
      window.qwenHtml = [0,1,2,3].map(i => i % 2 === 0 ? '<article class="nmsg user">User</article>' :
        '<article data-chat-node="message:'+i+'" data-output-task="" data-delivery-final="true" class="nmsg ai">'+qwenMedia+'</article>').join('');
      window.qwenSnapshot = {localReplica:true,messages:[{role:'user'},{role:'assistant'},{role:'user'},{role:'assistant'}]};
      window.qwenPreview = {name:'pentagon.jpg',relative:'.soduwork/evidence/shot.jpg',artifactId:'version:preview',versionId:'preview',
        originalArtifactId:'jpeg',turnId:'second',userMessageIndex:2,previewOf:'pentagon.png',at:9,primary:false,processEvidence:true};
      render(qwenHtml,[qwenPreview],qwenSnapshot);void 0`);
    assert.equal(await js('messages.querySelector("[data-chat-node=\\"message:1\\"] [data-output-image]")'), null);
    assert.equal(await js('messages.querySelector("[data-chat-node=\\"message:3\\"] [data-output-image]").dataset.outputImage'), 'version:preview');
    assert.match(await js('messages.textContent'), /执行时预览/);
    await js(`const gallery = {type:'image',items:[{url:'album/first.jpg'},{url:'album/second.jpg'}]};
      const html = '<article class="nmsg ai" data-delivery-final="true"><div class="nmd"><pre><code class="language-soduwork-media">'+
        JSON.stringify(gallery)+'</code></pre></div></article>';
      const files = gallery.items.map(({url},i) => ({relative:url,name:url.split('/').pop(),artifactId:'mobile-'+i}));
      render(html, files, {localReplica:true,messages:[{role:'user'},{role:'assistant'}]}); void 0;`);
    assert.deepEqual(await js('[...messages.querySelectorAll("[data-output-image]")].map(node=>node.dataset.outputImage)'), ['mobile-0','mobile-1']);
    assert.equal(await js('messages.querySelectorAll(".nmedia-item,img[src]").length'), 0);
    await js(`render(qwenHtml,[qwenPreview,{...qwenPreview,previewOf:undefined,relative:'pentagon.png',
      name:'pentagon.png',versionId:'original',artifactId:'version:original',originalArtifactId:'png'}],qwenSnapshot);void 0`);
    assert.equal(await js('messages.querySelector("[data-chat-node=\\"message:3\\"] [data-output-image]").dataset.outputImage'), 'version:original');
    assert.doesNotMatch(await js('messages.textContent'), /执行时预览/);
    report.cases.push('Qwen native JPEG previews stay on the declared turn and yield to an archived original');
    await js(`window.priorPage = '<article data-chat-node="message:0" data-output-task="" data-delivery-final="true" class="nmsg ai">'+qwenMedia+'</article>';
      window.paged = {localReplica:true,messages:[{role:'assistant',done:true}],history:{messageStart:3,messageIndices:[3],totalMessages:4}};
      window.earlierShot = {...qwenPreview,turnId:'first',userMessageIndex:0,artifactId:'version:first',versionId:'first'};
      render(priorPage,[earlierShot,qwenPreview],paged);void 0`);
    assert.equal(await js('messages.querySelector("[data-output-image]")'), null);
    await js('render(priorPage,[earlierShot,qwenPreview],{...paged,history:{...paged.history,leadingUserMessageIndex:2}});void 0');
    assert.equal(await js('messages.querySelector("[data-output-image]").dataset.outputImage'), 'version:preview');
    await js('render(priorPage,[earlierShot,qwenPreview],{...paged,history:{...paged.history,leadingUserMessageIndex:0}});void 0');
    assert.equal(await js('messages.querySelector("[data-output-image]").dataset.outputImage'), 'version:first');
    report.cases.push('An assistant-only page shows only the screenshot of its indexed user turn');
    const archiveRuntime = require('../main/conversation/artifact-runtime');
    const source = { artifactId: 'site', relative: 'index.html', name: 'index.html', at: 1, primary: true, changedInTurn: true };
    const reopened = { historyArtifacts: { snapshotAsync: async () => ({ items: [source] }) } };
    const archiveTurn = (turnId, versionId, userMessageIndex) => ({ turnId, userMessageIndex,
      reader: { authorize() {}, snapshot: () => ({ items: [{ ...source, versionId, versionHash: 'a'.repeat(64) }] }) } });
    archiveRuntime.bindTurnArchives(reopened, async () => [archiveTurn('pi-archive:backup', '1'.repeat(64)),
      archiveTurn('delivered', '2'.repeat(64), 2)]);
    const reopenedFiles = archiveRuntime.decorate('recovered-website', await archiveRuntime.viewSnapshotAsync(reopened), reopened);
    const recoveredCards = await js(`(()=>{
      const hash='a'.repeat(64), ref='recovered-website';
      const warning='本轮成果归档失败。请在会话生成目录中查看原文件。';
      const html='<article class="nmsg ai" data-chat-node="message:3" data-delivery-final="true" data-delivery-current="true" data-output-task=""><div class="ntext">index.html</div></article><div data-chat-node="runtime-status">'+warning+'</div>';
      const backup={...site,artifactId:'version:backup',versionId:'backup',originalArtifactId:'site',
        changedInTurn:false,turnId:'pi-archive:unassigned',versionHash:hash};
      const snapshot={status:'idle',messages:[{role:'user',submissionId:'aborted'},{role:'assistant',done:false},
        {role:'user',submissionId:'delivered'},{role:'assistant',done:true}],fileChanges:{turnId:'delivered',
        files:[{path:'index.html',after:{path:'index.html',exists:true,hash}}]}};
      function check(files,state){
        const host=document.createElement('div');
        host.innerHTML=ChatOutputLinks.decorate(html,files,ref,state);
        return [host.querySelectorAll('.ndelivery').length,host.querySelector('article .ndelivery [data-open-app]')?.dataset.openApp,
          host.querySelector('[data-chat-node="runtime-status"]')?.textContent===warning];
      }
      const result=[check([site,backup],snapshot)];
      result.push(check([site,backup,{...site,artifactId:'second',name:'extra.pdf',relative:'extra.pdf'}],snapshot));
      const page={...snapshot,history:{messageIndices:[20,21,22,23]},messages:snapshot.messages.map(m=>({...m,submissionId:undefined})),
        fileChanges:{...snapshot.fileChanges,userMessageIndex:22}};
      result.push(check([site,backup],page));
      snapshot.fileChanges.files[0].after.hash='b'.repeat(64);
      result.push(check([site,backup],snapshot));
      result.push(check(${JSON.stringify(reopenedFiles)},{...snapshot,fileChanges:undefined,localReplica:true}));
      return result;
    })()`);
    assert.deepEqual(recoveredCards, [[1,'version:backup',true],[2,'version:backup',true],[1,'version:backup',true],
      [2,'site',true],[1,'version:'+'2'.repeat(64),true]]);
    report.cases.push('A recovered website uses one frozen card, preserves real archive warnings, and keeps different revisions reachable');
    const journalCards = await js(`(()=>{
      const html=[0,1,2,3].map(i => i % 2 === 0 ? '<article class="nmsg user">Request</article>' :
        '<article class="nmsg ai" data-chat-node="message:'+i+'" data-delivery-final="true" data-output-task=""><div class="ntext">Done</div></article>').join('');
      const files=['notes.txt','site.html'].map((name,i)=>({...site,name,relative:name,originalArtifactId:'original-'+i,
        artifactId:'version:'+i,versionId:String(i),turnId:'turn:runner:'+i,userMessageIndex:2*i}));
      const snapshot={status:'idle',localReplica:true,messages:[{role:'user',submissionId:'send-a'},{role:'assistant',done:true},
        {role:'user',submissionId:'send-b'},{role:'assistant',done:true}]};
      const host=document.createElement('div');
      return [true,false].map(localReplica=>{
        host.innerHTML=ChatOutputLinks.decorate(html,files,'journal-cards',{...snapshot,localReplica});
        return [...host.querySelectorAll('.ndelivery')].map(card=>[card.parentElement.dataset.chatNode,
          card.querySelector('[data-open-app]')?.dataset.openApp,!!card.querySelector('[data-delivery-reveal]')]);
      });
    })()`);
    for (const cards of journalCards) assert.deepEqual(cards,[['message:1','version:0',true],['message:3','version:1',true]]);
    report.cases.push('Runner journal versions restore actionable cards to each originating submission');
    const patchedScope = await js(`(()=>{
      const host=document.createElement('div'), ref='scrolled-deliveries';
      const html=owner=>'<article class="nmsg ai" data-chat-node="message:1" data-delivery-final="true" data-message-owner="'+owner+'" data-output-task=""><div class="ntext">index.html</div></article>';
      const snapshot=turn=>({status:'idle',localReplica:true,messages:[{role:'user',submissionId:turn},{role:'assistant',done:true}]});
      const legacy={...site,artifactId:'version:legacy',versionId:'legacy',originalArtifactId:'site',turnId:'legacy-archive:old'};
      ChatTools.patchList(host,ChatOutputLinks.decorate(html(1),[legacy],ref,{...snapshot('first'),historyRecovery:{prefixMessageCount:2}}));
      const row=host.firstElementChild, before=[row.dataset.deliveryTurn,row.dataset.deliveryArchiveIds,row.dataset.deliveryRestored];
      const current={...legacy,artifactId:'version:second',versionId:'second',turnId:'second',userMessageIndex:0};
      ChatTools.patchList(host,ChatOutputLinks.decorate(html(3),[current],ref,snapshot('second')));
      const after=[row.dataset.deliveryTurn,row.hasAttribute('data-delivery-archive-ids'),row.hasAttribute('data-delivery-restored')];
      ChatTools.patchList(host,html(3),{preserveDeco:true});
      const sameOwner=row.dataset.deliveryTurn;
      ChatTools.patchList(host,html(5),{preserveDeco:true});
      return {reused:host.firstElementChild===row,before,after,sameOwner,nextOwnerRetained:row.hasAttribute('data-delivery-turn')};
    })()`);
    assert.deepEqual(patchedScope,{reused:true,before:['first','version:legacy','true'],after:['second',false,false],
      sameOwner:'second',nextOwnerRetained:false},'a reused message must carry only its own decorated preview scope');
    report.cases.push('Keyed history and streaming patches keep preview scope on its original turn');
    await js(fs.readFileSync(path.resolve(__dirname, '../components/panels/chat-decorate-carry.js'), 'utf8'));
    const carried = await js(`(()=>{
      const host = document.createElement('div');
      host.innerHTML = '<article data-message-owner="1" data-delivery-current="false" data-delivery-final="true"></article>';
      const reply = host.firstElementChild;
      for (const id of ['version:site', 'version:other-page']) {
        const card = document.createElement('section');
        card.className = 'ndelivery';
        card.dataset.historyFile = id;
        card.textContent = '同名网页';
        reply.append(card);
      }
      const captured = ChatDecorateCarry.capture(host);
      reply.innerHTML = '<section class="ndelivery" data-delivery="group"><button data-delivery-export-version="version:site"></button></section>';
      for (let i = 0; i < 2; i++) ChatDecorateCarry.reconcile(host, [], captured);
      return [...reply.children].map(card => card.dataset.delivery || card.dataset.historyFile);
    })()`);
    assert.deepEqual(carried, ['group', 'version:other-page']);
    report.cases.push('Rebuilding a reply keeps one card per archived webpage and preserves a separate same-title page');
    report.ok = true; fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report)); win.destroy(); app.quit();
  }).catch(error => { report.error = error.stack; fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); console.error(error); app.exit(1); });
}
