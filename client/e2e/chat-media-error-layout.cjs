'use strict';
// Real Chromium layout and image decoding with production media modules.
// The fixture has an isolated profile and never reads user files or calls a model.
const electron = require('electron');
if (typeof electron === 'string') {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const child = require('node:child_process').spawn(electron, [__filename, ...process.argv.slice(2)], { env, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 45000);
  child.on('exit', code => { clearTimeout(timer); process.exitCode = code ?? 1; });
} else {
  const { app, BrowserWindow, nativeImage } = electron;
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const assert = require('node:assert/strict');
  const { pathToFileURL } = require('node:url');
  const client = path.resolve(__dirname, '..');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-media-layout-'));
  const output = path.resolve(process.argv[2] || path.join(scratch, 'evidence'));
  app.setPath('userData', path.join(scratch, 'profile'));
  const report = { ok: false, cases: [], isolatedProfile: true, realModel: false };
  let win;
  const run = source => win.webContents.executeJavaScript(source, true);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(source) {
    for (let i = 0; i < 100; i++) { if (await run(source)) return; await delay(30); }
    throw Error('Timeout: ' + source);
  }
  async function metrics() {
    return run(`(() => {
      const figure = list.querySelector('.nmedia-item'), frame = figure.querySelector('.nmedia-frame');
      const retry = figure.querySelector('.nmedia-retry'), status = figure.querySelector('.nmedia-status');
      const rect = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
      return { state: figure.dataset.mediaState, card: rect(figure.parentElement), frame: rect(frame),
        retry: rect(retry), nowrap: getComputedStyle(retry).whiteSpace, status: status.textContent,
        overflow: list.scrollWidth > list.clientWidth, image: rect(figure.querySelector('img')) };
    })()`);
  }
  app.whenReady().then(async () => {
    fs.mkdirSync(output, { recursive: true });
    const html = path.join(scratch, 'fixture.html');
    fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><style>body{margin:20px}#list{width:600px}</style><div id="nchatScroll"><div id="list"></div></div><div data-history-status></div>');
    win = new BrowserWindow({ show: false, width: 960, height: 720, webPreferences: {
      offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    await win.loadFile(html);
    for (const file of ['theme/variables.css', 'theme/box-theme.css', 'theme/buttons.css',
      'components/panels/panels-chat.css', 'components/panels/chat-media.css']) {
      await run(`new Promise((resolve, reject) => { const link = document.createElement('link'); link.rel = 'stylesheet';
        link.href = ${JSON.stringify(pathToFileURL(path.join(client, file)).href)};
        link.onload = resolve; link.onerror = () => reject(Error('Stylesheet failed')); document.head.append(link); })`);
    }
    await run(fs.readFileSync(path.join(client, 'core/media-declaration.js'), 'utf8') + '\nvoid 0;');
    for (const file of ['chat-media.js', 'chat-output-links.js', 'chat-dom-patch.js']) {
      await run(fs.readFileSync(path.join(client, 'components/panels', file), 'utf8') + '\nvoid 0;');
    }
    const png = (width, height) => nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, 255), { width, height }).toPNG().toString('base64');
    await run(`window.list = document.getElementById('list'); window.calls = 0;
      window.api = { artifactAction: () => { calls++; return new Promise(resolve => window.finishPreview = resolve); } };
      window.paint = () => {
        window.finishPreview = null;
        const files = [{ artifactId: 'image-id', name: 'goldfish.png', relative: 'goldfish.png', at: 1, primary: true }];
        list.innerHTML = ChatOutputLinks.decorate('<div class="nmsg ai" data-delivery-final="true"><div class="ntext">goldfish.png</div></div>', files, 'layout-chat');
        ChatOutputLinks.hydrateImages(list, files, { ref: 'layout-chat', api });
      }; void 0;`);
    for (const file of ['vendor/markdown/purify.min.js', 'vendor/markdown/marked.umd.js', 'core/markdown.js', 'components/panels/chat-markdown.js']) {
      await run(fs.readFileSync(path.join(client, file), 'utf8') + '\nvoid 0;');
    }
    await run(`window.ctx = {_ref:'descent-chat',esc:s=>String(s)}; window.md = ChatMarkdown.create(ctx,()=>{}); void 0;`);
    async function check(name, body) { await body(); report.cases.push(name); console.log('PASS ' + name); }
    await check('ordinary chat history reads the visible images, then the scrolled destination without loading intermediate rows', async () => {
      await run(`(() => {
        const history = document.createElement('section');
        history.style.cssText = 'height:240px;overflow:auto';
        list.replaceChildren(history);
        const files = Array.from({ length: 24 }, (_, index) => {
          const artifactId = 'inline-' + index, name = artifactId + '.png';
          const row = document.createElement('div');
          row.className = 'nmsg ai'; row.style.height = '200px';
          row.dataset.outputImage = artifactId; row.dataset.outputScope = 'long-chat';
          row.append(ChatMedia.card(document, 'image', name)); history.append(row);
          return { artifactId, name };
        });
        window.inlineReads = [];
        const options = { ref: 'long-chat', api: { artifactAction: async (_, id) => {
          inlineReads.push(id);
          return { ok:true, mimeType:'image/png', data:${JSON.stringify(png(48, 32))} };
        } } };
        ChatOutputLinks.hydrateImages(history, files, options);
        ChatOutputLinks.hydrateImages(history, files, options);
      })()`);
      await until('list.querySelector("img").naturalWidth === 48');
      assert.deepEqual(await run('inlineReads'), ['inline-0', 'inline-1']);
      await run('list.firstChild.scrollTop = list.firstChild.scrollHeight; void 0;');
      await until('list.firstChild.lastChild.querySelector("img").naturalWidth === 48');
      assert.deepEqual(await run('inlineReads'), ['inline-0', 'inline-1', 'inline-22', 'inline-23']);
      await run('ChatOutputLinks.resetDecorateCache(); list.replaceChildren(); void 0;');
    });
    await check('mistyped media fences recover only complete, unambiguous turn-owned local screenshots', async () => {
      const paths = ['descent-hero', 'descent-midnight', 'descent-final'].map(name => '.soduwork/evidence/' + name + '.png');
      const items = paths.map(url => ({ url }));
      const source = (data = { items }, marker = '.soduwork-media', language = 'gallery') =>
        [marker, '```' + language, JSON.stringify(data), '```'].join('\n');
      const files = paths.map((relative, i) => ({ artifactId: 'descent-' + i, name: relative.split('/').pop(),
        relative, processEvidence: true, primary: false, changedInTurn: true, turnId: 'descent-turn' }));
      const draw = (text, inventory = files, options = {}) => run(`(() => {
        const request = ${JSON.stringify(options.request || '做个炫酷网页并展示验证截图')};
        const user = document.createElement('div'); user.className = 'nmsg user'; user.textContent = request;
        const snapshot = { localReplica: ${options.history === true},
          messages: [{role:'user',submissionId:'descent-turn'},{role:'assistant',done:true}] };
        window.recoverySnapshot=snapshot;
        const body = '<div class="nmsg ai" data-chat-node="message:1" data-delivery-final="${options.final !== false}"><div class="ntext">' +
          md.rich(${JSON.stringify(text)}) + '</div></div>';
        window.recoveryFiles = ${JSON.stringify(inventory)};
        list.innerHTML = ChatOutputLinks.decorate(user.outerHTML + body, recoveryFiles, 'descent-chat', snapshot);
        return { images: [...list.querySelectorAll('[data-output-image]')].map(node => node.dataset.outputImage),
          code: list.querySelectorAll('pre > code').length, text: list.querySelector('.nmsg.ai').textContent };
      })()`);
      const original = source();
      for (const text of [original, source({type:'gallery',items}), source({items}, 'soduwork-media')]) {
        const result = await draw('网页已做好。\n\n' + text + '\n\n已验证三个水层。');
        assert.deepEqual(result.images, files.map(file => file.artifactId));
        assert.equal(result.code, 0);
        assert(!/soduwork-media|"items"/.test(result.text));
        assert(result.text.includes('已验证三个水层'));
      }
      assert.deepEqual((await draw(original, files, {request:'写代码做网页，截图用PNG格式'})).images,
        files.map(file => file.artifactId), 'ordinary code work and image format requests still show their screenshots');
      await run(`ChatOutputLinks.hydrateImages(list, recoveryFiles, {ref:'descent-chat',
        api:{artifactAction:async()=>({ok:true,mimeType:'image/png',data:${JSON.stringify(png(1200, 400))}})}});void 0;`);
      await until('list.querySelectorAll("[data-output-image] img").length === 3 && [...list.querySelectorAll("[data-output-image] img")].every(img => img.naturalWidth === 1200)');
      fs.writeFileSync(path.join(output, 'mistyped-gallery.png'), (await win.webContents.capturePage()).toPNG());
      const frozen = files.map((file, i) => ({...file,changedInTurn:false,versionId:'frozen-descent-'+i,userMessageIndex:0}));
      assert.deepEqual((await draw(original, frozen, {history:true})).images, files.map(file => file.artifactId));
      const shot = {...files[0],artifactId:'workflow-shot',relative:'.soduwork/evidence/preview-test.png'};
      const page = {artifactId:'workflow-page',kind:'website',relative:'index.html',name:'index.html',changedInTurn:true,turnId:'descent-turn'};
      const declaration = source({items:[{url:shot.relative}]});
      const delivered = '已生成[预览测试网页](index.html)。\n\n' + declaration;
      const request = [
        '请在同一轮中完成一次“网页预览和图片展示”的复现测试，严格按顺序执行：', '',
        '1. 用 write 工具创建 index.html，只写 HTML 开始标签、head、标题和样式，暂时不写 body。页面标题为“双场景复现测试”，样式设置红色大字、居中显示。',
        '2. 通过终端执行 sleep 15。等待期间保持文件内容不变。',
        '3. 用终端追加 body 和结束标签，正文显示“预览测试成功”。这一步使用追加方式，保留第一步写入的内容。',
        '4. 读取完整文件，确认正文已经写入。',
        '5. 用浏览器打开工作目录中完整的 index.html，实际截图，保存到 .soduwork/evidence/preview-test.png。',
        '6. 确认截图文件真实存在后，交付网页入口及截图。', '',
        '最终回复严格使用下面的内容。为测试格式兼容性，请保留 .soduwork-media 开头的点、gallery 围栏和 JSON 字段，不补充 type，不加外层代码框：', '', delivered,
      ].join('\n');
      for (const history of [false,true]) {
        const inventory = [shot,page].map((file,i)=>history ? {...file,changedInTurn:false,versionId:'workflow-version-'+i,userMessageIndex:0} : file);
        for (const text of [delivered,'![验证截图](' + shot.relative + ')\n\n' + delivered]) {
          const result = await draw(text,inventory,{request,history});
          assert.deepEqual(result.images,[shot.artifactId]);
          assert.equal(result.code,0);
          assert(!/soduwork-media|"items"/.test(result.text));
        }
      }
      const namedPage = {...page,relative:'预览 页面.html'};
      const namedReply = '已生成[预览测试网页](<预览 页面.html>)。\n\n'+declaration;
      assert.deepEqual((await draw(namedReply,[shot,namedPage],{request})).images,[shot.artifactId],
        'URI-encoded webpage links still identify their verified file');
      assert.deepEqual((await draw(delivered,[shot,page],{request:'Build a website and take screenshots.\nFinal response: output raw JSON using soduwork-media.'})).images,[shot.artifactId]);
      const protectedCases = [
        [delivered,[shot]], [declaration,[shot,page]], [delivered,[page]],
        [delivered,[shot,page,{...shot,artifactId:'duplicate-shot'}]],
        [delivered,[{...shot,turnId:'another-turn'},page]],
        [delivered,[shot,{...page,turnId:'another-turn'}]],
        [delivered,[shot,{...page,changedInTurn:false}]],
        [delivered,[shot,page],{request,final:false}],
        [delivered,[shot,page],{request:request+'\n不要渲染，给我看原文。'}],
        [delivered,[shot,page],{request:'制作网页并截图。不要渲染，给我看原文。'}],
        [delivered,[shot,page],{request:'请原样展示这个 soduwork-media JSON 示例'}],
        [delivered,[shot,page],{request:'请解释下面这段代码：\n```text\n创建网页并截图\n```'}],
        ['已生成[网页](https://example.test/index.html)。\n\n'+declaration,[shot,page]],
        ['示例：\n\n'+declaration,[shot,page]],
      ];
      for (const [text,inventory,options] of protectedCases) {
        const result = await draw(text,inventory,{request,...options});
        assert.equal(result.images.length,0,JSON.stringify({text,inventory,options}));
        assert.equal(result.code,1);
        assert(result.text.includes('"items"'));
      }
      const mixed = await draw(delivered+'\n\n示例：\n\n'+declaration,[shot,page],{request});
      assert.deepEqual(mixed.images,[shot.artifactId]);
      assert.equal(mixed.code,1,'a separate example keeps its literal code');
      const frozenWorkflow = [shot,page].map((file,i)=>({...file,artifactId:'version:workflow-'+i,
        originalArtifactId:file.artifactId,changedInTurn:false,versionId:'workflow-'+i,userMessageIndex:0}));
      for (const ambiguous of [false,true]) {
        const inventory=ambiguous ? [...frozenWorkflow,{...frozenWorkflow[1],artifactId:'version:another-page',relative:'another.html',versionId:'another-page'}] : frozenWorkflow;
        await draw(delivered,inventory,{request:'请原样展示这个 soduwork-media JSON 示例',history:true});
        const transitioned=await run(`(() => {
          list.querySelector('.nmsg.user').textContent=${JSON.stringify(request)};
          list.querySelector('.nmd [data-open-app]').dataset.openApp='workflow-page';
          list.innerHTML=ChatOutputLinks.decorate(list.innerHTML,recoveryFiles,'descent-chat',recoverySnapshot);
          return {images:list.querySelectorAll('[data-output-image]').length,code:list.querySelectorAll('pre > code').length};
        })()`);
        assert.equal(transitioned.images,ambiguous ? 0 : 1);
        assert.equal(transitioned.code,ambiguous ? 1 : 0);
      }
      await draw(delivered,[shot,page],{request});
      const existingImage=await run('list.querySelector("[data-output-image]").outerHTML');
      await draw(delivered,[shot,page],{request:'请原样展示这个 soduwork-media JSON 示例'});
      const retained=await run(`(() => {
        list.querySelector('.nmsg.user').textContent=${JSON.stringify(request)};
        list.querySelector('.nmsg.ai').insertAdjacentHTML('beforeend',${JSON.stringify(existingImage)});
        list.innerHTML=ChatOutputLinks.decorate(list.innerHTML,recoveryFiles,'descent-chat',recoverySnapshot);
        return {images:list.querySelectorAll('[data-output-image]').length,code:list.querySelectorAll('pre > code').length,
          protocol:list.querySelector('.nmsg.ai').textContent.includes('soduwork-media')};
      })()`);
      assert.deepEqual(retained,{images:1,code:0,protocol:false},'existing image cards also consume their matching protocol block');
      const cases = [
        [original, []], [original, files.slice(1)], [original, [...files,{...files[0],artifactId:'duplicate'}]],
        [original, files.map(file => ({...file,turnId:'another-turn'}))],
        [original, files.map(file => ({...file,changedInTurn:false}))],
        [original, files, {request:'请原样展示这个 soduwork-media JSON 示例'}],
        [original, files, {request:'请解释下面这段代码'}],
        ['示例：\n\n' + original, files],
        [source({items}, 'another-protocol'), files], [source({items}, '.soduwork-media', 'json'), files],
        [source({type:'image',items}), files], [source({items,extra:true}), files],
        [source({items:[{url:'../descent-hero.png'}]}), files],
        [source({items:[{url:'/private/descent-hero.png'}]}), files],
        [source({items:[{url:'https://media.example.test/wide'}]}), files],
        ['````markdown\n' + original + '\n````', files],
        [original.split('\n').map(line => '> ' + line).join('\n'), files],
      ];
      for (const [text, inventory, options] of cases) {
        const result = await draw(text, inventory, options);
        assert.equal(result.images.length, 0, JSON.stringify({text,inventory,options}));
        assert.equal(result.code, 1, text);
        assert(result.text.includes('"items"'), text);
      }
      assert.deepEqual((await draw(['```soduwork-media', JSON.stringify({type:'gallery',items}), '```'].join('\n'))).images, files.map(file => file.artifactId),
        'standard explicit declarations keep the existing screenshot path');
    });
    for (const width of [600, 260, 120]) {
      await run(`list.style.width = '${width}px'; paint(); void 0;`);
      await until('typeof finishPreview === "function"');
      const loading = await metrics();
      assert.equal(loading.state, 'loading');
      assert.equal(loading.card.w, Math.min(160, width), JSON.stringify(loading));
      assert.equal(loading.frame.h, 160); assert.equal(loading.overflow, false);
      await run('finishPreview({ ok: false, reason: "Synthetic preview failure" }); void 0;');
      await until('list.querySelector(".nmedia-item").dataset.mediaState === "error"');
      const failed = await metrics();
      assert.equal(failed.card.w, loading.card.w, JSON.stringify(failed));
      assert.equal(failed.nowrap, 'nowrap'); assert(failed.retry.h < 40, JSON.stringify(failed));
      assert(failed.retry.x >= failed.frame.x && failed.retry.x + failed.retry.w <= failed.frame.x + failed.frame.w);
      assert.equal(failed.status, '媒体加载失败'); assert.equal(failed.overflow, false);
      await delay(100);
      fs.writeFileSync(path.join(output, 'failed-' + width + '.png'), (await win.webContents.capturePage()).toPNG());
      const calls = await run('calls');
      await run('list.querySelector(".nmedia-retry").click(); void 0;');
      await until('calls === ' + (calls + 1));
      assert.equal((await metrics()).state, 'loading');
      await run(`finishPreview({ ok: true, mimeType: 'image/png', data: ${JSON.stringify(png(48, 32))} }); void 0;`);
      await until('list.querySelector(".nmedia-item").dataset.mediaState === "ready"');
      const ready = await metrics();
      assert.deepEqual([ready.card.w, ready.card.h], [48, 32]);
      assert.deepEqual([ready.image.w, ready.image.h], [48, 32]);
      assert.equal(ready.retry.w, 0); assert.equal(ready.overflow, false);
      report.cases.push({ width, loading, failed, ready });
    }
    await check('transient output previews recover on the same card without flashing a retry button', async () => {
      await run('paint(); window.originalCard = list.querySelector(".nmedia-item"); void 0;');
      await until('typeof finishPreview === "function"');
      const calls = await run('calls');
      await run('finishPreview({ ok: false, code: "IMAGE_PREVIEW_TEMPORARY" }); void 0;');
      assert.equal((await metrics()).state, 'loading');
      await until('calls === ' + (calls + 1));
      await run(`finishPreview({ ok: true, mimeType: 'image/png', data: ${JSON.stringify(png(48, 32))} }); void 0;`);
      await until('originalCard.dataset.mediaState === "ready"');
      assert.equal(await run('originalCard === list.querySelector(".nmedia-item")'), true);
      assert.equal((await metrics()).retry.w, 0);
    });
    for (const [width, height] of [[1200, 400], [400, 1200]]) {
      await run('list.style.width = "600px"; finishPreview = null; paint(); void 0;');
      await until('typeof finishPreview === "function"');
      await run(`finishPreview({ ok: true, mimeType: 'image/png', data: ${JSON.stringify(png(width, height))} }); void 0;`);
      await until('list.querySelector(".nmedia-item").dataset.mediaState === "ready"');
      const ready = await metrics();
      assert(ready.image.w <= 360 && ready.image.h <= 280, JSON.stringify(ready));
      assert(Math.abs(ready.image.w / ready.image.h - width / height) < 0.01);
      assert(Math.abs(ready.frame.w - ready.image.w) < 1 && Math.abs(ready.frame.h - ready.image.h) < 1);
      report.cases.push({ natural: [width, height], ready });
    }
    await run(`list.style.width = '260px'; list.innerHTML = '<div class="nmedia-group nmedia-grid"></div>';
      window.SoduWorkI18n = { translateText: text => text === '重新加载' ? 'Reload image' : text };
      for (let i = 0; i < 3; i++) {
        const card = ChatMedia.card(document, 'image', 'image-' + i);
        list.firstChild.append(card); ChatMedia.load(card, () => '');
      } void 0;`);
    await until('list.querySelectorAll("[data-media-state=error]").length === 3');
    const gallery = await run(`[...list.querySelectorAll('.nmedia-frame')].map(frame => {
      const r = frame.getBoundingClientRect(), b = frame.querySelector('button').getBoundingClientRect();
      return { w: r.width, h: r.height, buttonHeight: b.height, inside: b.x >= r.x && b.right <= r.right };
    })`);
    assert(gallery.every(frame => Math.abs(frame.w - frame.h) < 1 && frame.inside && frame.buttonHeight < 40));
    assert(gallery.every(frame => Math.abs(frame.w - gallery[0].w) < 1));
    assert.equal(await run('list.scrollWidth > list.clientWidth'), false);
    report.cases.push({ narrowGallery: gallery });
    await run(fs.readFileSync(path.join(client, 'components/panels/chat-deliveries.js'), 'utf8') + '\nvoid 0;');
    const staged = await run(`(() => {
      const root = '.soduwork-drafts/20a6cb86-e678-4633-8a27-916226538839/';
      const name = '春天的短文.txt', path = root + '写作/' + name;
      const archive = '原稿.tar.gz';
      const reply = '<p>已完成：' + path + '，备份 ' + root + archive + '。</p>' +
        '<p><a href="' + encodeURI(path) + '">阅读正文</a> <code>' + path.replace('20a6', '30a6') + '</code></p>' +
        '<pre><code>' + path + '</code></pre>';
      const html = ChatOutputLinks.presentDeliveryPaths(reply);
      list.innerHTML = '<div class="nmsg ai" data-output-task=""><div class="ntext">' + html + '</div></div>';
      const files = [{ artifactId: 'draft', name, relative: '写作/' + name, deliveryRelativePath: path },
        { artifactId: 'backup', name: archive, relative: archive, deliveryRelativePath: root + archive }];
      const before = list.querySelector('p').textContent;
      const edge = document.createElement('div');
      edge.innerHTML = ChatOutputLinks.presentDeliveryPaths('<p>已存到 ' + root + '，文件见 ' + path +
        '和其他文件。' + root + 'README 和 ' + path + '。</p><code>cat ' + path + '</code>');
      const retainsCommand = edge.querySelector('code').textContent === 'cat ' + path;
      const prose = edge.querySelector('p').textContent;
      ChatOutputLinks.linkify(list, files);
      const partial = document.createElement('p');
      partial.innerHTML = ChatOutputLinks.presentDeliveryPaths('<code>' + root.slice(0, -4) + '</code>', true);
      return { before, retainsCommand, prose, buttons: [...list.querySelectorAll('button')].map(b => [b.textContent, b.dataset.openApp]),
        foreign: list.querySelector('p code').textContent, example: list.querySelector('pre').textContent === path,
        loading: partial.textContent };
    })()`);
    assert.deepEqual(staged, { before: '已完成：春天的短文.txt，备份 原稿.tar.gz。', retainsCommand: true,
      prose: '已存到 成果目录，文件见 春天的短文.txt和其他文件。README 和 春天的短文.txt。',
      buttons: [['春天的短文.txt', 'draft'], ['原稿.tar.gz', 'backup'], ['阅读正文', 'draft']],
      foreign: '春天的短文.txt', example: true, loading: '…' });
    await run(`window.SoduWorkI18n = undefined;
      window.historyFiles = [
        { artifactId: 'final', name: 'index.html', relative: 'index.html', primary: true },
        { artifactId: 'unmentioned', name: 'notes.pdf', relative: 'exports/notes.pdf', primary: true },
        ...['shots/menu.png', 'shots/fight.png', 'other/lost.png', 'old/ko.png', 'old/ko.png'].map((relative, i) =>
          ({ artifactId: 's' + i, relative, name: relative.split('/').pop(), primary: false, processEvidence: true }))
      ];
      window.paintHistory = (files, urls, historyImagesLoading = false, messages = []) => {
        const md = '<div class="nmd"><p>Open <code>index.html</code></p><pre><code class="language-soduwork-media">' +
          JSON.stringify({ type: 'gallery', items: urls.map(url => ({ url })) }) + '</code></pre></div>';
        list.innerHTML = ChatOutputLinks.decorate('<div class="nmsg ai" data-chat-node="message:1" data-output-task="" data-delivery-final="true">' +
          ChatMedia.prepare(md, 'history') + '</div>', files, 'history', { localReplica: true, status: 'idle', historyImagesLoading, messages });
      };
      window.historyReads = [];
      paintHistory(historyFiles, ['shots/menu.png', './shots/fight.png', 'shots/lost.png', 'old/ko.png']);
      ChatMedia.hydrate(list);
      ChatOutputLinks.hydrateImages(list, historyFiles, { ref: 'history', api: { artifactAction: async (...args) => {
        historyReads.push(args);
        return { ok: true, mimeType: 'image/png', data: ${JSON.stringify(png(48, 32))} };
      } } });
    `);
    assert.deepEqual(await run(`[...list.querySelectorAll('.nmd [data-output-image]')].map(n => n.dataset.outputImage)`), ['s0', 's1']);
    await until('list.querySelectorAll(".nmd img").length === 2 && [...list.querySelectorAll(".nmd img")].every(n => n.naturalWidth === 48)');
    assert.deepEqual(await run('historyReads'), [['history', 's0', 'image'], ['history', 's1', 'image']]);
    assert.equal(await run('list.querySelector(".ndelivery [data-open-app]").dataset.openApp'), 'final');
    assert.deepEqual(await run(`[...list.querySelectorAll(':scope > .ndelivery [data-open-app]')].map(n => n.dataset.openApp)`), ['unmentioned']);
    assert.equal(await run('list.querySelectorAll("[data-delivery-retry],[data-delivery-reveal],[data-delivery-archive]").length'), 0);
    assert.deepEqual(await run(`[...list.querySelectorAll('.nmd [role="status"]')].map(n => n.textContent).filter(Boolean)`),
      ['当前会话的成果索引中未找到此媒体 · shots/lost.png', '当前会话的成果索引中未找到此媒体 · old/ko.png']);
    await run(`paintHistory([], ['shots/lost.png'], true); void 0;`);
    assert.equal(await run('list.querySelector(".nmd [role=status]").textContent'), '');
    assert.equal(await run('list.querySelector(".nmd [role=status]").getAttribute("aria-label")'), '正在读取图片…');
    const loadingMedia = await run('list.querySelector("[data-chat-media]").dataset.chatMedia');
    await run(`paintHistory([], ['shots/lost.png']); void 0;`);
    assert.notEqual(await run('list.querySelector("[data-chat-media]").dataset.chatMedia'), loadingMedia);
    assert.equal(await run('list.querySelector(".nmd [role=status]").textContent'), '当前会话的成果索引中未找到此媒体 · shots/lost.png');
    assert.equal(await run('list.querySelectorAll("button,img,a").length'), 0);
    await run(`
      list.style.width = '720px';
      window.shots = ['tour','follow','agv','free'].map((label, i) => ({
        artifactId: 'shot' + i, relative: '.soduwork/evidence/factory-' + label + '.png',
        name: label + '.png', primary: false, processEvidence: true
      }));
      window.urls = shots.map(shot => shot.relative);
      window.boxes = () => [...list.querySelectorAll('.noutput-gallery .nmedia-frame')].map(node => {
        const {x,y,width,height} = node.getBoundingClientRect(); return [x,y,width,height];
      });
      paintHistory([], urls, true);
      void 0;
    `);
    const waiting = await run('boxes()');
    assert.equal(waiting.length, 4);
    assert(waiting.every(([,y,w,h]) => y === waiting[0][1] && w === 160 && h === 160), JSON.stringify(waiting));
    assert.equal(await run('list.textContent.includes(".soduwork") || !!list.querySelector("img, [data-output-image]")'), false);
    await run(`list.style.width = '320px'; void 0;`);
    const narrow = await run('boxes()');
    assert(narrow[0][1] === narrow[1][1] && narrow[1][1] < narrow[2][1] && narrow[2][1] === narrow[3][1], JSON.stringify(narrow));
    assert.equal(await run('list.scrollWidth > list.clientWidth'), false);
    await run(`list.style.width = '720px';
      window.switchSkin = theme => {
        const doc = document.documentElement;
        doc.dataset.theme = theme; doc.dataset.skin = 'box'; doc.dataset.character = 'box';
        document.body.style.background = 'var(--bg-0)';
      };
      switchSkin('vivid'); void 0;`);
    const capture = async name => {
      await delay(100);
      const png = await win.webContents.capturePage({ x: 0, y: 0, width: 710, height: 266 });
      fs.writeFileSync(path.join(output, name + '.png'), png.toPNG());
    };
    await capture('gallery-index');
    await run(`window.pendingShots = {};
      paintHistory(shots, urls);
      ChatOutputLinks.hydrateImages(list, shots, { ref: 'history', api: {
        artifactAction: (ref, id, mode) => new Promise(resolve => pendingShots[id] = { resolve, mode })
      }});
      void 0;`);
    await until('Object.keys(pendingShots).length === 4');
    assert.deepEqual(await run('boxes()'), waiting);
    assert.equal(await run('Object.values(pendingShots).every(p => p.mode === "image")'), true);
    await run(`pendingShots.shot2.resolve({ok:true, mimeType:'image/png', data:${JSON.stringify(png(280,180))}});
      pendingShots.shot1.resolve({ok:false}); void 0;`);
    await until('list.querySelectorAll("[data-media-state=ready]").length === 1 && list.querySelectorAll("[data-media-state=error]").length === 1');
    assert.deepEqual(await run('boxes()'), waiting);
    const debuggerClient = win.webContents.debugger;
    debuggerClient.attach();
    await debuggerClient.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await run('list.querySelector("[data-output-image=shot1]").focus(); void 0;');
    for (const type of ['keyDown', 'keyUp'])
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await until('document.activeElement.matches(".nmedia-retry:focus-visible")');
    const skins = await run(`['minimal','warm','ruby','azure','jade','signature','vivid','minimal'].map(theme => {
      switchSkin(theme);
      const frame = list.querySelector('[data-media-state=loading] .nmedia-frame');
      const retry = list.querySelector('.nmedia-retry:not([hidden])');
      return [getComputedStyle(frame).background, getComputedStyle(frame,'::before').maskImage,
        retry === document.activeElement, getComputedStyle(retry).outlineStyle];
    })`);
    assert.equal(skins.at(-1)[0], skins[0][0]);
    assert.notEqual(skins[0][0], skins[6][0]);
    assert(skins.every(([,mask,focused,outline]) => mask !== 'none' && focused && outline !== 'none'), JSON.stringify(skins));
    await capture('gallery-partial');
    await run('delete pendingShots.shot1');
    await enter();
    await until('!!pendingShots.shot1 && list.querySelectorAll("[data-media-state=loading]").length === 3');
    await run(`Object.values(pendingShots).forEach(p => p.resolve({ok:true, mimeType:'image/png', data:${JSON.stringify(png(90,50))}})); void 0;`);
    await until('list.querySelectorAll("[data-media-state=ready]").length === 4');
    assert.deepEqual(await run('boxes()'), waiting);
    report.cases.push({ gallery: 'index, individual loads, retry and decoded images retain the same bounds; two columns in a narrow pane' });
    await run(`paintHistory(historyFiles, ['index.html', 'absent/index.html']); void 0;`);
    assert.equal(await run('list.querySelectorAll(".noutput-gallery [data-open-app]").length'), 0, 'a live same-name page cannot stand in for historical bytes');
    await run(`paintHistory([{ ...historyFiles[0], versionId: 'frozen', turnId: 'source', userMessageIndex: 0 }],
      ['index.html', 'absent/index.html'], false, [{ role: 'user', submissionId: 'source' }, { role: 'assistant' }]); void 0;`);
    assert.deepEqual(await run(`Array.from(list.querySelectorAll('.noutput-gallery [data-open-app]'), node => node.dataset.openApp)`), ['final']);
    assert.equal(await run('list.querySelector(".noutput-gallery [role=status]").textContent'), '当前会话的成果索引中未找到此媒体 · absent/index.html');
    await run(`paintHistory(historyFiles, ['shots/menu.png', '../shots/fight.png']); void 0;`);
    assert.equal(await run('!list.textContent.includes("../shots") && !list.querySelector("img")'), true);
    assert.equal(await run('list.querySelector("[data-media-diagnostic=invalid]").textContent'), '媒体声明格式无效');
    const mediaOwnership = await run(`(() => {
      const paths = ['report-a.png', 'C:/sample/report-b.png'];
      const declaration = '<div class="nmd"><pre><code class="language-soduwork-media">' +
        JSON.stringify({type:'image',items:paths.map(url=>({url}))}) + '</code></pre></div>';
      const files = paths.map((path,i)=>({artifactId:'live-'+i,name:path.split('/').pop(),relative:path.split('/').pop(),path,primary:false}));
      const messages = [{role:'user',submissionId:'T1'},{role:'assistant'},{role:'user',submissionId:'T2'},{role:'assistant'}];
      const render = (ref,rows,inventory,history={},flag) => {
        const html = rows.map((row,i)=>row.role==='user'?'<article class="nmsg user"></article>':
          '<article class="nmsg ai" data-chat-node="message:'+i+'" data-delivery-final="true" data-output-task="" '+
          (flag===undefined?'':'data-delivery-current="'+flag+'"')+'>'+ChatMedia.prepare(declaration,ref)+'</article>').join('');
        list.innerHTML = ChatOutputLinks.decorate(html,inventory,ref,{localReplica:true,status:'idle',messages:rows,history});
        return [...list.querySelectorAll('.nmsg.ai')].map(message=>
          [...message.querySelectorAll('.noutput-gallery [data-output-image]')].map(node=>node.dataset.outputImage));
      };
      return [
        render('chat-a',messages,files.map(file=>({...file,turnId:'T2'}))),
        render('chat-b',messages,files),
        render('chat-a',messages,files.map(file=>({...file,turnId:'unrelated'}))),
        render('legacy',[{role:'assistant'}],files),
        render('page',[{role:'assistant'}],files,{messageStart:20,messageEnd:21,totalMessages:24,truncated:true},true),
      ];
    })()`);
    assert.deepEqual(mediaOwnership, [[[], ['live-0', 'live-1']], [[], ['live-0', 'live-1']], [[], []], [['live-0', 'live-1']], [[]]]);
    report.cases.push({ historyGallery: 'two decoded screenshots, two unavailable entries, one message output and one session output' });
    async function deliveryGroups(messages, files, history = {}, historyRecovery) {
      return run(`(() => {
        const messages = ${JSON.stringify(messages)}, supplied = ${JSON.stringify(history)};
        const html = messages.map((message, index) => message.role === 'user'
          ? '<div class="nmsg user" data-chat-node="message:' + index + '">Create a report.</div>'
          : '<div class="nmsg ai" data-delivery-final="true" data-chat-node="message:' + index + '"><div class="ntext">' +
            (message.mentions ? '<code>' + message.mentions + '</code>' : 'Delivered.') + '</div>' +
            (message.installCard ? '<div class="nplugin-draft"><button data-install-plugin-draft="fixture">Install</button></div>' : '') + '</div>').join('');
        const snapshot = { messages, status: 'idle', localReplica: true, execution: { readOnly: true }, historyRecovery: ${JSON.stringify(historyRecovery)},
          history: { totalMessages: messages.length, messageStart: 0, truncated: false, ...supplied } };
        list.innerHTML = ChatOutputLinks.decorate(html, ${JSON.stringify(files)}, 'delivery-groups', snapshot);
        return { groups: [...list.querySelectorAll('.ndelivery')].map(card => ({
          owner: card.closest('.nmsg')?.dataset.chatNode || 'session',
          ids: [...new Set([...card.querySelectorAll('[data-open-app]')].map(link => link.dataset.openApp))].sort(),
        })), installOwners: [...list.querySelectorAll('[data-install-plugin-draft]')].map(button => button.closest('.nmsg')?.dataset.chatNode) };
      })()`);
    }
    const primary = (id, at) => ({ artifactId: id, name: id + '.txt', relative: id + '.txt', primary: true, at });
    const group = (owner, ...ids) => ({ owner, ids: ids.sort() });
    const user = { role: 'user' }, reply = { role: 'assistant', done: true };
    const oneTurn = [user, { ...reply, mentions: 'named.txt' }];
    const pair = [primary('named', 350), primary('extra', 330)];
    assert.deepEqual((await deliveryGroups(oneTurn, [...pair,
      { ...primary('support', 340), primary: false }, { ...primary('evidence', 345), processEvidence: true }])).groups,
      [group('message:1', 'named', 'extra')]);
    const bounded = [{ ...user, sentAt: 100 }, { ...reply, completedAt: 190, mentions: 'named.txt' },
      { ...user, sentAt: 300 }, { ...reply, completedAt: 400 }];
    assert.deepEqual((await deliveryGroups(bounded, [...pair, primary('early', 120), primary('between', 250)])).groups,
      [group('message:1', 'early', 'named'), group('message:3', 'extra'), group('session', 'between')]);
    const undated = [...oneTurn, user, reply];
    assert.deepEqual((await deliveryGroups(undated, pair)).groups, [group('message:1', 'named'), group('session', 'extra')]);
    assert.deepEqual((await deliveryGroups(oneTurn, pair, {}, { mode: 'device-history', incomplete: true })).groups,
      [group('message:1', 'named'), group('session', 'extra')]);
    const page = { totalMessages: 6, truncated: true, messageStart: 4, messageIndices: [4, 5] };
    assert.deepEqual((await deliveryGroups(oneTurn, pair, page)).groups, [group('message:1', 'named'), group('session', 'extra')]);
    assert.deepEqual(await deliveryGroups([user, { ...oneTurn[1], installCard: true }], pair, page),
      { groups: [group('session', 'named', 'extra')], installOwners: ['message:1'] });
    report.cases.push({ historyDeliveries: 'single turn, bounded turns, undated turns, incomplete archive, paginated history and legacy installation card' });
    for (const file of ['panels-library.css', 'chat-deliveries.css']) {
      await win.webContents.insertCSS(fs.readFileSync(path.join(client, 'components/panels', file), 'utf8'));
    }
    const nativeIcon = await app.getFileIcon(path.join(client, 'desk.html'));
    await run('window.soduWorkAPI = { fileTypeIcon: async () => ({ ok: true, dataUrl: ' + JSON.stringify(nativeIcon.toDataURL()) + ' }) }; void 0;');
    await run(fs.readFileSync(path.join(client, 'components/panels/library-file-icons.js'), 'utf8') + '\nvoid 0;');
    await run(fs.readFileSync(path.join(client, 'components/panels/chat-composer-bindings.js'), 'utf8') + '\nvoid 0;');
    await run(`(() => {
      const messages = [{ role: 'user', submissionId: 'first' }, { role: 'assistant', done: true }];
      const ref = 'pi-history-card';
      const live = { artifactId: 'original', primary: true, changedInTurn: true, name: 'index.html',
        relative: 'index.html', kind: 'website', title: '我的简易网页', size: 128 };
      const frozen = { ...live, artifactId: 'version:frozen', versionId: 'frozen', originalArtifactId: 'original',
        userMessageIndex: 0, turnId: 'first', changedInTurn: false };
      const notes = { ...frozen, artifactId: 'version:notes', versionId: 'notes', originalArtifactId: 'original-notes',
        name: 'notes.pdf', relative: 'notes.pdf', kind: 'document', title: 'Notes' };
      const calls = [];
      const result = { ok: true, manifest: { revision: 'frozen-rev', files: [{ path: 'index.html' }] } };
      const bundle = { ok: true, manifest: { revision: 'bundle-rev', files: [{ path: 'index.html' }, { path: 'notes.pdf' }] } };
      const api = {
        inspectDelivery: async (ref, ids) => { calls.push(['inspect', ref, ids]); return ids.length > 1 ? bundle : result; },
        openLocalDelivery: async (ref, ids, options) => { calls.push(['reveal', ref, ids, options]); return { ok: true }; },
        openDeliveryArchive: async (ref, ids, options) => { calls.push(['archive', ref, ids, options]); return { ok: true }; },
        saveDelivery: async (ref, ids) => { calls.push(['export', ref, ids]); return { ok: true }; },
        prepareDelivery: async (ref, ids) => { calls.push(['prepare', ref, ids]); return result; },
      };
      window.SoduWorkAPI = { saveLibraryDelivery: async payload => {
        calls.push(['save', payload.manifest.revision]); return { ok: true, delivery: { id: 'saved', files: payload.manifest.files } };
      } };
      // Use the same delegated click binding as the conversation, with observable host commands.
      const controls = document.createElement('div');
      controls.hidden = true;
      controls.innerHTML = '<textarea id="nchatInput"></textarea><button id="nchatSend"></button><div id="nchatQueue"></div><div id="nchatTaskSuggest"></div>';
      document.body.append(controls);
      list.id = 'nchatList'; list.style.width = '560px';
      const context = { _ref: ref, _api: () => api, _paintBar() {} };
      ChatComposerBindings.create(context)._bind(document.body);
      window.ChatWorkbench = { openOutput(id, { source }) { calls.push(['preview', id, source.closest('.nmsg')?.dataset.chatNode || 'session']); } };
      const passive = { messages, localReplica: true, execution: { readOnly: true } };
      const incomplete = { ...passive, history: { truncated: true } };
      const prior = { ...frozen, artifactId: 'version:prior', versionId: 'prior', userMessageIndex: undefined, turnId: 'pi-archive:prior' };
      const loose = { ...live, artifactId: 'loose', name: 'old.html', relative: 'old.html' };
      const cases = {
        active: [[live, frozen], { messages }], away: [[], { messages: [] }],
        reopened: [[live, frozen], passive], legacy: [[live], passive], multiple: [[frozen, notes], passive],
        independent: [[prior, { ...prior, artifactId: 'version:other', versionId: 'other', turnId: 'pi-archive:other' }], incomplete],
        unassigned: [[prior], incomplete], unversioned: [[loose], incomplete], inferred: [[prior], passive],
        resumed: [[frozen, { ...live, changedInTurn: false }], {
          messages: [...messages, { role: 'user', submissionId: 'second' }, { role: 'assistant', done: true }],
        }],
      };
      function describe() {
        return [...list.querySelectorAll('.ndelivery')].map(card => ({
          owner: card.closest('.nmsg')?.dataset.chatNode || 'session', title: card.querySelector('[data-delivery-title]')?.textContent,
          icon: !!card.querySelector('.ndelivery-icon'), preview: card.querySelector('header [data-open-app]')?.dataset.openApp,
          actions: [...card.querySelectorAll('.ndelivery-actions button')].filter(b => b.checkVisibility()).map(b => b.title),
          list: !!card.querySelector('.ndelivery-files')?.checkVisibility(),
          exports: [...card.querySelectorAll('[data-delivery-export-version]')].filter(b => b.checkVisibility()).map(b => b.dataset.deliveryExportVersion),
        }));
      }
      window.deliveryFixture = { calls, describe, render(name) {
        const [files, snapshot] = cases[name];
        context._ref = name === 'away' ? 'other-chat' : ref;
        const html = snapshot.messages.map((message, i) => message.role === 'user'
          ? '<div class="nmsg user" data-chat-node="message:' + i + '"></div>'
          : '<div class="nmsg ai" data-output-task="" data-delivery-final="true" data-chat-node="message:' + i +
            '" data-delivery-current="' + (i === snapshot.messages.length - 1) + '"><div class="ntext">' +
            (i === 1 ? '<code>index.html</code>' : 'Done') + '</div></div>').join('');
        list.innerHTML = ChatOutputLinks.decorate(html, files, context._ref, { status: 'idle', ...snapshot });
        SoduWorkLibraryFileIcons.hydrate(list);
        return describe();
      } };
    })()`);
    async function clickDelivery(selector) {
      const point = await run(`(() => {
        const button = list.querySelector(${JSON.stringify(selector)});
        if (!button?.checkVisibility() || button.disabled) throw Error('Delivery button unavailable: ' + ${JSON.stringify(selector)});
        button.scrollIntoView({ block: 'nearest' });
        const bounds = button.getBoundingClientRect();
        const x = Math.round(bounds.x + bounds.width / 2), y = Math.round(bounds.y + bounds.height / 2);
        if (!button.contains(document.elementFromPoint(x, y))) throw Error('Delivery button occluded: ' + ${JSON.stringify(selector)});
        return { x, y };
      })()`);
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    }
    const card = { owner: 'message:1', title: '我的简易网页', icon: true, preview: 'version:frozen',
      actions: ['打开所在位置', '保存到资料库'], list: false, exports: [] };
    for (const view of ['active', 'away', 'reopened', 'resumed', 'legacy']) {
      const cards = await run('deliveryFixture.render(' + JSON.stringify(view) + ')');
      assert.deepEqual(cards, view === 'away' ? [] : [{ ...card, ...(view === 'legacy' ? { preview: 'original', actions: [] } : {}) }], view);
      if (view === 'active' || view === 'reopened') {
        await until('!!list.querySelector(".ndelivery-icon img:not([hidden])")?.naturalWidth');
        const bounds = await run(`(() => { const r = list.querySelector('.ndelivery').getBoundingClientRect();
          return { x: Math.floor(r.x) - 2, y: Math.floor(r.y) - 2, width: Math.ceil(r.width) + 4, height: Math.ceil(r.height) + 4 }; })()`);
        await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        fs.writeFileSync(path.join(output, 'single-' + view + '.png'), (await win.webContents.capturePage(bounds)).toPNG());
        await clickDelivery('.ndelivery-heading button');
        await until('deliveryFixture.calls.filter(item => item[0] === "preview").length === ' + (view === 'active' ? 1 : 2));
      }
    }
    await run('deliveryFixture.render("reopened")');
    await clickDelivery('[data-delivery-reveal]');
    await until('deliveryFixture.calls.some(item => item[0] === "reveal")');
    await clickDelivery('[data-delivery-retry]');
    await until('deliveryFixture.calls.some(item => item[0] === "save")');
    assert.equal((await run('deliveryFixture.describe()'))[0].list, false, 'inspection or saving may not reintroduce a single-file list');
    await run('deliveryFixture.render("away")');
    const bundles = await run('deliveryFixture.render("multiple")');
    assert.equal(bundles.length, 1, 'a reopened multi-file turn has one package card');
    const [multiple] = bundles;
    assert.equal(multiple.title, '成果包.zip');
    assert.ok(multiple.actions.includes('打开压缩包'));
    assert.equal(multiple.list, true);
    assert.deepEqual(multiple.exports, []);
    for (const width of [560, 260]) {
      await run(`list.style.width = '${width}px'`);
      const rows = await run(`[...list.querySelectorAll('.ndelivery-files li')].map(row => {
        const file = row.querySelector('[data-open-app]');
        return [file.dataset.openApp, file.checkVisibility(), row.querySelectorAll('button').length,
          file.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1];
      })`);
      assert.deepEqual(rows, [['version:frozen', true, 1, true], ['version:notes', true, 1, true]],
        'package members have only the preview action at width ' + width);
    }
    await run("list.style.width = '560px'");
    await clickDelivery('.ndelivery-actions [data-delivery-archive]');
    await until('deliveryFixture.calls.some(item => item[0] === "archive")');
    for (const id of ['version:frozen', 'version:notes']) {
      await clickDelivery('.ndelivery-files [data-open-app="' + id + '"]');
      await until('deliveryFixture.calls.at(-1)[1] === ' + JSON.stringify(id));
    }
    assert.deepEqual(await run('deliveryFixture.calls'), [
      ['preview', 'version:frozen', 'message:1'], ['preview', 'version:frozen', 'message:1'],
      ['inspect', 'pi-history-card', ['version:frozen']],
      ['reveal', 'pi-history-card', ['version:frozen'], { bundle: false, revision: 'frozen-rev' }],
      ['prepare', 'pi-history-card', ['version:frozen']], ['save', 'frozen-rev'],
      ['inspect', 'pi-history-card', ['version:frozen', 'version:notes']],
      ['archive', 'pi-history-card', ['version:frozen', 'version:notes'], { bundle: true, revision: 'bundle-rev' }],
      ['preview', 'version:frozen', 'message:1'], ['preview', 'version:notes', 'message:1'],
    ]);
    for (const [view, owner, id] of [
      ['inferred', 'message:1', 'version:prior'], ['unassigned', 'session', 'version:prior'], ['unversioned', 'session', 'loose'],
    ]) {
      const expected = { ...card, owner, preview: id, actions: view === 'unversioned' ? [] : card.actions };
      assert.deepEqual(await run('deliveryFixture.render(' + JSON.stringify(view) + ')'), [expected], view);
      await clickDelivery('.ndelivery-heading button');
      await until('deliveryFixture.calls.at(-1)[0] === "preview" && deliveryFixture.calls.at(-1)[1] === ' + JSON.stringify(id) +
        ' && deliveryFixture.calls.at(-1)[2] === ' + JSON.stringify(owner));
    }
    const independent = await run('deliveryFixture.render("independent")');
    assert.deepEqual(independent.map(row => [row.owner,row.preview,row.list,row.exports]), [
      ['session','version:prior',false,['version:prior']], ['session','version:other',false,['version:other']],
    ]);
    const beforeExport = await run('deliveryFixture.calls.length');
    await clickDelivery('[data-delivery-export-version="version:other"]');
    await until('deliveryFixture.calls.length > ' + beforeExport);
    assert.deepEqual(await run('deliveryFixture.calls.at(-1)'), ['export','pi-history-card',['version:other']]);
    report.cases.push({ switchedChatDelivery: 'single files retain independent actions, while package members open their own archived previews without export buttons' });
    await run(`window.keyboardBundle = suffix => {
      const ref = 'pi-history-card', turn = 'keyboard-' + suffix;
      const files = ['draft/readme.md', 'summary.txt', 'notes.txt', 'final/readme.md'].map((relative, i) => ({
        artifactId: 'version:' + turn + i, name: relative.split('/').pop(), relative, primary: true,
        versionId: turn + i, userMessageIndex: 0, turnId: turn, size: 17,
      }));
      const snapshot = { status: 'idle', messages: [{ role: 'user', submissionId: turn }, { role: 'assistant', done: true }] };
      const manifest = { files: files.map(f => ({ path: f.relative, size: f.size })) };
      manifest.files.unshift({ path: 'support.css', size: 1 });
      list.innerHTML = ChatOutputLinks.decorate('<div class="nmsg user" data-chat-node="message:0"></div>' +
        '<div class="nmsg ai" data-chat-node="message:1" data-delivery-final="true" data-output-task=""></div>', files, ref, snapshot);
      const api = { inspectDelivery: () => new Promise(resolve => window.finishInspection = () => resolve({ ok: true, manifest })) };
      window.finishInspection = null;
      window.hydrateBundle = () => ChatDeliveries.hydrate(list, { api, ref, snapshot });
      hydrateBundle();
      return files.at(-1).artifactId;
    }; void 0;`);
    const exact = await run('keyboardBundle("preview")');
    await until('typeof finishInspection === "function"');
    async function enter() {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' });
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    }
    assert.equal(await run('list.querySelectorAll(".ndelivery-package summary").length'), 1);
    await run(`list.querySelector('.ndelivery-files [data-open-app="' + ${JSON.stringify(exact)} + '"]').focus(); finishInspection(); void 0;`);
    await until('list.querySelectorAll(".ndelivery-files li").length === 5');
    assert.equal(await run('document.activeElement.dataset.openApp'), exact, 'updated manifest preserves the focused version');
    assert.equal(await run('list.querySelectorAll(".ndelivery-files [data-delivery-export-version],.ndelivery-files details").length'), 0);
    assert.equal(await run('(() => { const button = document.activeElement; hydrateBundle(); return button === document.activeElement; })()'),
      true, 'an identical manifest preserves the actual button');
    await enter();
    await until('deliveryFixture.calls.at(-1)[0] === "preview" && deliveryFixture.calls.at(-1)[1] === ' + JSON.stringify(exact));
    await run(`keyboardBundle('closed'); list.querySelector('[data-delivery-count]').focus(); void 0;`);
    await until('typeof finishInspection === "function"');
    await enter();
    await until('!list.querySelector(".ndelivery-files").open');
    await run('finishInspection(); void 0;');
    await until('list.querySelectorAll(".ndelivery-files li").length === 5');
    assert.equal(await run('!list.querySelector(".ndelivery-files").open && document.activeElement === list.querySelector("[data-delivery-count]")'),
      true, 'inspection must not reopen a collapsed package or steal focus');
    await enter();
    await until('[...list.querySelectorAll(".ndelivery-files li")].every(row => row.checkVisibility())');
    await run('keyboardBundle("switch"); void 0;');
    await until('typeof finishInspection === "function"');
    await run(`list.querySelector('[data-delivery-count]').focus();
      deliveryFixture.render('away'); list.tabIndex = -1; list.focus(); finishInspection(); void 0;`);
    await run('new Promise(resolve => requestAnimationFrame(resolve))');
    assert.equal(await run('document.activeElement === list && !list.querySelector(".ndelivery")'), true, 'late history cannot take focus');
    debuggerClient.detach();
    report.cases.push({ packageKeyboard: 'keyboard expansion, focus and exact member preview survive inspection; leaving the conversation cancels restoration' });
    const recovered = await run(`(() => {
      const ordinary = { artifactId: 'current-index', name: 'index.html', relative: 'index.html', size: 99,
        kind: 'website', title: 'New website', primary: true };
      const old = { ...ordinary, artifactId: 'version:old', originalArtifactId: ordinary.artifactId, versionId: 'old',
        title: 'Original website', changedInTurn: false, archivedReadOnly: true };
      function render(files, prefixMessageCount, extraOld = false) {
        const turn = id => [{ role: 'user', submissionId: id }, { role: 'assistant', done: true }];
        const messages = [...turn('old'), ...(extraOld ? turn('another-old') : []), ...turn('new')];
        const html = messages.map((m, i) => m.role === 'user' ? '<div class="nmsg user"></div>' :
          '<div class="nmsg ai" data-output-task="" data-chat-node="message:' + i + '" data-delivery-final="true" data-delivery-current="' +
          (i === messages.length - 1) + '"><div class="ntext nmd"><a href="index.html">Open page</a> <code>index.html</code></div></div>').join('');
        const snap = { status: 'idle', messages, historyRecovery: { mode: 'device-history', prefixMessageCount } };
        list.innerHTML = ChatOutputLinks.decorate(html, files, 'restored', snap);
        ChatOutputLinks.linkify(list, files, 'second pass', false, snap);
        return { replies: [...list.querySelectorAll('.nmsg.ai')].map(m => ({
          title: m.querySelector('.ndelivery-heading [data-open-app]')?.dataset.openApp || null,
          link: m.querySelector('.nmd button')?.dataset.openApp || null,
          scoped: ChatOutputLinks.scoped(m, files).map(f => f.artifactId),
        })), session: list.querySelector(':scope > .ndelivery [data-open-app]')?.dataset.openApp || null };
      }
      const inferred = { ...old, turnId: 'pi-archive:legacy' };
      const known = { ...old, turnId: 'pi-history:legacy', userMessageIndex: 0 };
      return { known: render([known, ordinary], 2), inferred: render([inferred, ordinary], 2),
        emptyWorkspace: render([inferred], 2), noOriginal: render([ordinary], 2), ambiguous: render([inferred, ordinary], 4, true) };
    })()`);
    const oldReply = { title: 'version:old', link: 'version:old', scoped: ['version:old'] };
    const unavailable = { title: null, link: null, scoped: [] };
    assert.deepEqual(recovered.known.replies[0], oldReply);
    assert.deepEqual(recovered.inferred.replies[0], oldReply);
    assert.deepEqual(recovered.emptyWorkspace.replies[0], oldReply);
    assert.deepEqual(recovered.noOriginal.replies[0], unavailable);
    assert.deepEqual(recovered.ambiguous.replies.slice(0, 2), [unavailable, unavailable]);
    assert.equal(recovered.ambiguous.session, 'version:old');
    for (const result of [recovered.known, recovered.inferred, recovered.noOriginal, recovered.ambiguous])
      assert.equal(result.replies.at(-1).link, 'current-index');
    report.cases.push({ restoredWorkspace: 'card and Markdown resolve to the original in an empty or same-name workspace; ambiguous files stay at session scope' });
    report.ok = true;
  }).catch(error => { report.error = error.stack || String(error); }).finally(() => {
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    if (win) win.destroy(); app.exit(report.ok ? 0 : 1);
  });
}
