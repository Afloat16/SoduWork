'use strict';

const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const generation = require('../main/conversation/chat-image-generation.cjs');
const image = { providerId: 'shared', name: 'configured-generator' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgMvoAAAF2AS0I82MqAAAAAElFTkSuQmCC', 'base64');
function tmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-chat-image-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('only compatible, available image generators in the selected account are eligible', () => {
  assert.deepEqual(generation.managedRoute([{ ...image, providerKind: 'anthropic' },
    { ...image, name: 'other', providerKind: 'openai-compat', available: false }, { ...image, providerKind: 'openai-compat' }]), image);
  assert.equal(generation.route({ localOnly: true, imageGeneration: image }), null);
  assert.equal(generation.route({ imageGeneration: { ...image, name: 'local:model-' + 'a'.repeat(32) } }), null);
  assert.equal(generation.route({}), null);
});

const stockReply = '技能确认：需要使用视觉设计技能来创作一只小猫插画。我将设计一只具有专业水准的可爱小猫插画，注重毛皮质感、神态表情和温馨氛围。\n\n' +
  '现在让我为你创作一幅专业品质的小猫插画：\n\n' +
  '{"type":"image","items":[{"url":"https://images.unsplash.com/photo-1514888286974-6c03e2f1c64a?w=800&h=600&fit=crop"}]}';
const answer = content => ({ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content } });

test('original drawing requests distinguish the subject from software, instructions and references', () => {
  const { requested } = require('../main/pi-session/drawing-delivery.cjs');
  for (const text of ['画一个小猫', '帮我画小猫', '生成一张程序员写代码的插画', 'Please draw a poster about teaching code.'])
    assert.equal(requested(text), true, text);
  for (const text of ['如何画一个小猫', '设计一个图书管理系统', '制作一个图片压缩工具', 'Generate an image viewer.',
    'Draw inspiration from this artwork and show me an existing reference photo.', 'Draw an ASCII cat.'])
    assert.equal(requested(text), false, text);
});

test('the requested deliverable distinguishes a drawing in a page from a standalone image', () => {
  const { target } = require('../main/pi-session/drawing-delivery.cjs');
  for (const request of ['画一张住宅户型图', '绘制一个户型平面图', '画一朵花，html格式', '画一朵花，输出为 花.htm',
    '画一朵花，做成一个网页', '绘制一朵花，HTML 内嵌 SVG', '生成一张海报，HTML 格式', '画一只猫，用 HTML + CSS 实现',
    '画一朵花，参考 flower.png，输出 HTML', '画一朵花，HTML 格式，不要 PNG', 'Draw a flower in HTML with inline SVG.',
    '画一朵花，参考上传的 PNG 文件生成一个 HTML 页面', '画一朵花，HTML 格式，PNG 作为参考',
    '画一朵花，HTML 格式，使用内联 SVG', 'Draw a flower as a standalone HTML file with SVG.',
    '画一朵花，用 HTML 和 SVG 做成一个网页', 'Draw a flower using HTML and SVG in a single HTML file.',
    '画一朵花，HTML 格式，不要生成 PNG', '画一朵花，不要图片，只要html', '画一朵花 html', 'Draw a flower using HTML, CSS and SVG.',
    'Draw a flower in HTML.', 'Draw a flower as a single HTML file.', 'Draw a flower as a web page.', 'Draw a cat as HTML, not PNG.'])
    assert.equal(target(request), 'html', request);
  for (const request of ['画一张住宅户型图，PNG格式', '画一朵花，不要 HTML 格式', '画一朵花，参考 flower.html', '画一张关于 HTML 的海报',
    '画一朵花，用 HTML 画布，导出 PNG', '画一朵花，SVG格式', '画一朵花，HTML 作为参考',
    '画一朵花，参考原来的 HTML 文件导出 SVG', 'Draw a flower in HTML and export SVG.',
    'Draw a flower based on an HTML file.', 'Draw a poster about HTML.', 'Draw in HTML and export as a PNG.'])
    assert.equal(target(request), 'image', request);
  for (const request of ['画一朵花，HTML 和 PNG 各一份', '画一朵花，分别输出 SVG 和 HTML', 'Draw a flower, export both HTML and PNG.'])
    assert.equal(target(request), 'both', request);
  for (const request of ['画一张海报，导出为 PDF', 'Draw a chart as a PPTX file.', '画一朵花，只要 HTML 代码', 'Draw inline SVG.'])
    assert.equal(target(request), '', request);
});

test('asking for feedback about a presented drawing cannot waive evidence of delivery', () => {
  const { needsFile } = require('../main/pi-session/drawing-delivery.cjs');
  const required = text => needsFile({ lastStopReason: 'stop', messages: [
    { role: 'assistant', blocks: [{ kind: 'text', text }] },
  ] }, 0);
  assert.equal(required('这是你要的小猫图。[打开成品](cat.png) 你喜欢吗？'), true);
  assert.equal(required('Here is your illustration. Would you like another style?'), true);
  assert.equal(required('当前处于只读模式，无法写入文件，请切换为默认权限后再发送“继续”。'), false);
  assert.equal(required('你希望参考这张图片吗？\n' + stockReply.split('\n').at(-1)), false);
  assert.equal(required('我无法生成图片，这是一张参考图：![示例](https://example.test/cat.png)'), false);
});

test('ordinary Pi drawings reject a stock image response after one correction; reference requests can use it', async t => {
  const root = tmp(t);
  const opened = await require('./fixture/pi-skill-model.cjs').open(t, root, {}, { respond: () => answer(stockReply) });
  fs.writeFileSync(path.join(root, 'work', 'cat.png'), png);
  const result = await opened.session.submit('画一个小猫').completion;
  assert.equal(result.ok, false);
  assert.equal(result.snapshot.status, 'incomplete');
  assert.match(result.reason, /本地图片/);
  assert.equal(opened.received.length, 2);
  assert.equal(opened.session.snapshot().messages.filter(row => row.role === 'user').length, 1);
  assert.equal((await opened.session.submit('给我找一张小猫照片作为参考').completion).ok, true);
  assert.equal(opened.received.length, 3);
});

test('a corrected Pi submission can deliver a local drawing without an image provider', async t => {
  const root = tmp(t);
  let requests = 0;
  const opened = await require('./fixture/pi-skill-model.cjs').open(t, root, {}, { respond() {
    if (++requests === 1) return answer(stockReply);
    if (requests === 2) return { index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant', tool_calls: [
      { index: 0, id: 'drawing', type: 'function', function: { name: 'write', arguments: JSON.stringify({
        path: 'cat.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><path d="M1 1l3 2h4l3-2v7H1Z"/></svg>',
      }) } },
    ] } };
    return answer('[cat.svg](cat.svg)');
  } });
  const result = await opened.session.submit('画一个小猫').completion;
  assert.equal(result.ok, true, result.reason);
  assert.equal(requests, 3);
  assert.ok(fs.existsSync(path.join(root, 'work', 'cat.svg')));
  assert.equal(opened.session.snapshot().messages.filter(row => row.role === 'user').length, 1);
});

test('ordinary Pi chat persists one provider PNG when the model retries the same brief with a new tool-call ID', async t => {
  const root = tmp(t), requests = [], declarations = [];
  const hub = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url.endsWith('/images')) {
      let body = ''; for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: true, artifact: { kind: 'image', filename: 'fixture.png',
        url: '/api/v1/attachments/image-12345678?ticket=fixture', mimeType: 'image/png', attachmentId: 'image-12345678', size: png.length } }));
    }
    if (req.url === '/api/v1/attachments/image-12345678?ticket=fixture') { res.setHeader('Content-Type', 'image/png'); return res.end(png); }
    res.setHeader('Content-Type', 'application/json'); res.end('{"items":[]}');
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(async () => { hub.closeAllConnections(); await new Promise(resolve => hub.close(resolve)); });
  const opened = await require('./fixture/pi-skill-model.cjs').open(t, root, {
    skillDirs: [], identity: { hub: 'http://127.0.0.1:' + hub.address().port, clientId: 'fixture', session: 'ticket' },
  }, { model: { imageGeneration: image }, respond(body) {
    const present = body.tools?.some(row => row.function?.name === 'generate_image');
    declarations.push(Boolean(present));
    if (present && declarations.length <= 2) return { index: 0, finish_reason: 'tool_calls',
      delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'image-fixture-' + declarations.length, type: 'function',
        function: { name: 'generate_image', arguments: '{"prompt":"a landscape"}' } }] } };
  } });
  const first = await opened.session.submit('生成一张山水图片').completion;
  assert.equal(first.ok, true, first.reason);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, image.name); assert.equal(requests[0].providerId, image.providerId);
  assert.ok(fs.existsSync(path.join(root, 'work', 'outputs', 'fixture.png')), JSON.stringify(opened.session.snapshot().tools));
  assert.deepEqual(fs.readFileSync(path.join(root, 'work', 'outputs', 'fixture.png')), png);
  const snapshot = opened.session.snapshot();
  assert.deepEqual(snapshot.tools.filter(row => row.name === 'generate_image').map(row => row.id || row.toolCallId),
    ['image-fixture-1', 'image-fixture-2']);
  assert.equal(snapshot.messages.filter(row => row.role === 'user').length, 1);
  assert.equal(snapshot.messages.filter(row => row.role === 'assistant' && row.stopReason === 'stop').length, 1);
  delete opened.model.imageGeneration;
  assert.equal((await opened.session.submit('请继续使用现有工具').completion).ok, true);
  assert.equal(declarations.at(-1), false);
  assert.equal(requests.length, 1);
});

test('read-only Pi does not advertise image generation', async t => {
  const declarations = [];
  const opened = await require('./fixture/pi-skill-model.cjs').open(t, tmp(t), { readOnly: true }, {
    model: { imageGeneration: image }, respond(body) { declarations.push(body.tools?.map(row => row.function.name) || []); },
  });
  assert.equal((await opened.session.submit('请查看此图').completion).ok, true);
  assert.equal(declarations.length, 1);
  assert.ok(!declarations[0].includes('generate_image'));
});

test('a private chat selects its device image model, reuses a completed call, and never sends it to the Hub', async t => {
  const root = tmp(t), app = { getPath: () => root }, store = require('../main/local-model-store.cjs');
  store.configure({ app, safeStorage: { isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  const provider = { id: 'personal', authMode: 'none', baseUrl: 'http://127.0.0.1:31415/v1' };
  const chat = { providerId: provider.id, name: 'private-chat', modality: 'chat' };
  const image = { providerId: provider.id, name: 'private-image', modality: 'image' };
  const other = { ...provider, id: 'unrelated', baseUrl: 'http://127.0.0.1:31416/v1' };
  const decoy = { ...image, providerId: other.id };
  const catalog = store.save({ providers: [other, provider], models: [decoy, chat] });
  const model = require('../main/pi-session/model-config');
  const privateChat = async () => {
    const loaded = await model.fetchSelection(null, catalog.usable[0].name, 8000,
      () => { throw Error('The Hub must never receive a private model request'); }, false, 'pi', { app });
    assert.equal(loaded.ok, true, loaded.reason);
    return loaded.model;
  };
  assert.equal(generation.route(await privateChat()), null);
  store.save({ models: [decoy, chat, image, { ...image, name: 'another-compatible-generator' }] });
  assert.equal(generation.route(await privateChat()), null);
  store.save({ models: [decoy, chat, image] });
  const selected = generation.route(await privateChat());
  assert.match(selected.name, /^local:model-[0-9a-f]{32}$/);
  const calls = [], receipts = [];
  const options = { selected, localChatRef: (await privateChat()).modelRef, handle: { sessionId: 'local-fixture', cwd: root },
    identity: { hub: 'https://hub.invalid', session: 'never-send' }, text: 'A landscape', generationId: 'same-call',
    signal: new AbortController().signal, onLocalUsage: receipt => receipts.push(receipt), fetchImpl: async (url, args) => {
      calls.push(url); assert.equal(JSON.parse(args.body).model, 'private-image');
      assert.ok(args.headers['Idempotency-Key']);
      return Response.json({ data: [{ b64_json: png.toString('base64') }], usage: { total_tokens: 19 } });
    } };
  const [file, concurrent] = await Promise.all([generation.generate(options), generation.generate(options)]);
  assert.equal(concurrent.path, file.path);
  assert.deepEqual(fs.readFileSync(file.path), png);
  assert.equal((await generation.generate(options)).relative, file.relative);
  assert.deepEqual(calls, [provider.baseUrl + '/images/generations']);
  assert.equal(receipts.length, 1); assert.equal(receipts[0].localOnly, true);
  store.save({ models: [chat, image, { ...image, name: 'newly-added-generator' }] });
  await assert.rejects(generation.generate(options), /本地图片生成未完成/);
  store.save({ models: [chat] });
  await assert.rejects(generation.generate(options), /本地图片生成未完成/);
  assert.equal(calls.length, 1);
});

test('managed chat configuration forwards only the first compatible authorized generator identity', async () => {
  const config = require('../main/pi-session/model-config');
  const response = await config.fetchSelection({ hub: 'https://hub.test', clientId: 'c', session: 'test' }, 'chat', 8000,
    async () => Response.json({ ok: true, key: 'chat-fixture', model: 'chat', mediaModels: { image: [
      { ...image, name: 'unsupported-route', providerKind: 'anthropic' },
      { ...image, providerKind: 'openai-compat', privateField: 'unnecessary' },
    ] } }));
  assert.deepEqual(generation.route(response.model), image);
  assert.deepEqual(response.model.imageGeneration, image);
});

test('an installed native generator keeps its SDK registration and active state', () => {
  const tools = require('../main/pi-session/image-generation-tool.cjs');
  const extension = { tools: new Map([['generate_image', { description: 'Installed native provider' }]]) };
  const resources = { resourceLoader: { getExtensions: () => ({ extensions: [extension] }) } };
  const ctx = { piSession: { getToolDefinition: () => extension.tools.get('generate_image'),
    setActiveToolsByName() { assert.fail('A native extension owns its own loadout'); } } };
  assert.deepEqual(tools.definitions(ctx, resources), []);
  tools.prepare(ctx, false, 'empty')();
});

test('running Pi tools lose their authorization on revision, model and owner changes', async t => {
  const tools = require('../main/pi-session/image-generation-tool.cjs');
  const ctx = { opts: { readOnly: true }, accessPolicy: { mode: 'standard', revision: 1 },
    prep: { model: { id: 'chat', imageGeneration: image } }, handle: { on(fn) { this.changed = fn; return () => {}; } } };
  const [tool] = tools.definitions(ctx);
  let active = [], called, started;
  ctx.piSession = { getToolDefinition: () => tool, getActiveToolNames: () => active,
    setActiveToolsByName(names) { active = names; } };
  t.mock.method(generation, 'generate', async ({ signal }) => {
    called(signal);
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  for (const change of [() => ctx.accessPolicy.revision++, () => { ctx.prep.model.id = 'switched'; },
    () => { ctx.handle.deliveryOwner = 'another owner'; }]) {
    started = new Promise(resolve => { called = resolve; });
    const release = tools.prepare(ctx, true, 'one-turn');
    assert.ok(active.includes('generate_image'));
    const running = tool.execute('same-id', { prompt: 'A landscape' });
    const signal = await started;
    assert.equal(signal.aborted, false);
    change();
    ctx.handle.changed();
    assert.equal(signal.aborted, true);
    await assert.rejects(running, { name: 'AbortError' });
    await assert.rejects(tool.execute('another', { prompt: 'A landscape' }), /没有可用/);
    release();
  }
});

test('different Pi tool-call IDs for the same brief share one generation within a turn', async t => {
  const tools = require('../main/pi-session/image-generation-tool.cjs');
  const calls = [], artifacts = [], account = new AbortController();
  t.mock.method(generation, 'accountLifetime', () => account.signal);
  const ctx = { opts: {}, prep: { model: { id: 'chat', imageGeneration: image } },
    handle: { on: () => () => {} }, _emit: event => artifacts.push(event.mediaArtifact) };
  const [tool] = tools.definitions(ctx);
  let active = [];
  ctx.piSession = { getToolDefinition: () => tool, getActiveToolNames: () => active,
    setActiveToolsByName(names) { active = names; } };
  t.mock.method(generation, 'generate', async ({ text, generationId }) => {
    calls.push({ text, generationId });
    await new Promise(resolve => setImmediate(resolve));
    return { relative: 'outputs/' + generationId + '.png' };
  });
  const first = tools.prepare(ctx, true, 'turn1');
  const reply = (id, prompt) => tool.execute(id, { prompt });
  const [one, again, other] = await Promise.all([reply('a', ' An avatar '), reply('b', 'An avatar'), reply('c', 'A landscape')]);
  assert.deepEqual(again, one);
  assert.notDeepEqual(other, one);
  assert.deepEqual(await reply('d', 'An avatar'), one);
  assert.deepEqual(calls.map(row => row.text), ['An avatar', 'A landscape']);
  assert.equal(artifacts.length, 2);
  first();
  const second = tools.prepare(ctx, true, 'turn2');
  assert.notDeepEqual(await reply('a', 'An avatar'), one);
  assert.equal(calls.length, 3);
  account.abort();
  await assert.rejects(reply('f', 'An avatar'), { name: 'AbortError' });
  assert.equal(artifacts.length, 3);
  second();
});
