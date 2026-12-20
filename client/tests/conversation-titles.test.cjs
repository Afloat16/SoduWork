'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const modulePath = require.resolve('../main/conversation/titles');
const titles = require(modulePath);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soduwork-title-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, app: { getPath: () => root } };
}
test('renames persist across process cache reload without changing task or transcript metadata', t => {
  const { app } = fixture(t);
  const row = { id: 'pi-1', title: 'original', taskTitle: 'Keep task', taskId: 't1', at: 50 };
  const saved = titles.save(app, row.id, '  周报  复核 📝  ');
  assert.equal(saved.title, '周报 复核 📝');
  const originalModule = require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  delete require.cache[modulePath];
  const decorated = require(modulePath).decorate(app, row);
  assert.equal(decorated.title, saved.title);
  assert.equal(decorated.customTitle, saved.title);
  assert.equal(decorated.at, 50);
  assert.equal(decorated.taskTitle, 'Keep task');
  assert.equal(row.title, 'original');
});
test('labels are independent of adapter and cannot escape their metadata directory', t => {
  const { app, root } = fixture(t);
  for (const id of ['pi/1', 'codex:1', 'opencode/2', '../../escape']) titles.save(app, id, id);
  const files = fs.readdirSync(path.join(root, 'conversation-titles'));
  assert.equal(files.length, 4);
  assert.ok(files.every(file => /^[a-f0-9]{64}\.json$/.test(file)));
  assert.deepEqual(fs.readdirSync(root), ['conversation-titles']);
});
test('title validation rejects blank, invalid types and overlong values, but accepts 120 Unicode characters', () => {
  for (const value of ['', ' \n ', null, {}, 'a'.repeat(121)]) assert.throws(() => titles.normalize(value));
  assert.equal(titles.normalize('📝'.repeat(120)), '📝'.repeat(120));
});
test('renaming twice creates a newer revision and leaves no temporary files', t => {
  const { app, root } = fixture(t);
  const a = titles.save(app, 'same', 'A'), b = titles.save(app, 'same', 'B');
  assert.ok(b.titleUpdatedAt > a.titleUpdatedAt);
  assert.equal(titles.decorate(app, { id: 'same', title: 'automatic' }).title, 'B');
  assert.equal(fs.readdirSync(path.join(root, 'conversation-titles')).length, 1);
});
test('profiles are isolated and automatic titles remain unchanged when there is no override', t => {
  const a = fixture(t), b = fixture(t), row = { id: 'same', title: 'Original' };
  titles.save(a.app, row.id, 'Mine');
  assert.equal(titles.decorate(b.app, row), row);
  assert.equal(titles.decorate(a.app, row).title, 'Mine');
});
test('failed persistence cannot return success or poison the in-memory title', t => {
  const { app, root } = fixture(t);
  const original = titles.save(app, 'test', 'Original');
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Error('simulated disk failure'); };
  try { assert.throws(() => titles.save(app, 'test', 'Not saved'), /disk failure/); }
  finally { fs.renameSync = rename; }
  assert.equal(titles.decorate(app, { id: 'test' }).title, original.title);
  assert.equal(fs.readdirSync(path.join(root, 'conversation-titles')).length, 1);
});

function firstTurnFixture(t, options = {}) {
  const { app } = fixture(t), calls = [], applied = [];
  const now = Math.floor(Date.now() / 1000);
  const identity = { hub: 'http://127.0.0.1:9', clientId: 'synthetic',
    session: Buffer.from(JSON.stringify({ typ: 'device', uid: 'owner', cid: 'synthetic',
      iat: now, exp: now + 600 })).toString('base64url') + '.' + 'a'.repeat(64) };
  const handle = { sessionId: 'fixture', adapterId: 'pi',
    snapshot: () => ({ modelSelection: { model: { id: 'selected-model' } } }),
    applyGeneratedTitle: title => applied.push(title) };
  const service = require('../main/conversation/first-turn-title').create({ app,
    identityOf: async () => identity, authorizeAI: async () => {}, isCurrent: () => true,
    resolveModel: async (_identity, name) => ({ ok: true, model: { id: name, baseUrl: identity.hub } }),
    fetchImpl: async (_url, request) => {
      calls.push(JSON.parse(request.body));
      await options.beforeReply?.();
      if (options.httpStatus) return new Response(null, { status: options.httpStatus });
      return Response.json(options.completion?.(calls.at(-1)) ?? {
        choices: [{ message: {content: '整理用量记录'}, finish_reason: 'stop' }],
      });
    }, ...options });
  service.enroll(handle);
  return { app, identity, handle, calls, applied, send: (text, completion = Promise.resolve({ ok: true })) =>
    service.accepted(handle, service.prepare(handle, text), completion) };
}

test('first send saves its preview immediately and waits for completion before starting title generation', async t => {
  let finish, authorizations = 0;
  const completion = new Promise(resolve => { finish = resolve; });
  const f = firstTurnFixture(t, { authorizeAI: async () => { authorizations++; } });
  const input = '分析这份用量报告。'.repeat(8);
  // The first-send service detaches the handle until the composer receives the admission.
  f.handle.detached = true;
  const pending = f.send(input, completion);
  assert.deepEqual(f.applied, [input.slice(0, 40)]);
  f.handle.detached = false;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(authorizations, 0);
  assert.equal(f.calls.length, 0);
  finish({ ok: true });
  await pending;
  assert.equal(f.calls.length, 1);
  assert.equal(f.applied.at(-1), '整理用量记录');
});

test('optional title generation yields to failed, cancelled, waiting or still busy conversations', async t => {
  for (const action of ['failed', 'rejected', 'cancelled', 'paused', 'busy', 'detached', 'rename', 'replaced']) {
    const f = firstTurnFixture(t);
    const result = { ok: action !== 'failed', cancelled: action === 'cancelled', paused: action === 'paused' };
    const completion = action === 'rejected' ? Promise.reject(Error('process exited')) : Promise.resolve(result);
    const pending = f.send('请求'.repeat(50), completion);
    f.handle.inFlight = () => action === 'busy';
    f.handle.detached = action === 'detached';
    if (action === 'rename') titles.save(f.app, 'fixture', '手动名称');
    if (action === 'replaced') f.handle.sessionId = 'different';
    await pending;
    assert.equal(f.calls.length, 0, action);
    assert.deepEqual(f.applied, ['请求'.repeat(20)], action);
    assert.equal(titles.read(f.app, 'fixture').title, action === 'rename' ? '手动名称' : f.applied[0]);
  }
});

test('a follow-up admitted during title authorization keeps priority over a title request', async t => {
  let busy = false;
  const f = firstTurnFixture(t, { authorizeAI: async () => { busy = true; } });
  f.handle.inFlight = () => busy;
  await f.send('分析示例。'.repeat(12));
  assert.equal(busy, true);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.applied, ['分析示例。'.repeat(8)]);
});

test('one bounded title request uses the selected model and only visible first-turn text', async t => {
  const f = firstTurnFixture(t);
  const text = '😀'.repeat(520);
  await f.send(require('../main/pi-session/connector-context.cjs').augment(text, 'private connector guide'));
  await f.send(text);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].model, 'selected-model');
  assert.equal(f.calls[0].messages[1].content, '😀'.repeat(512));
  assert.equal(f.calls[0].max_tokens, 512);
  assert.deepEqual(f.applied, ['😀'.repeat(40), '整理用量记录']);
  assert.equal(titles.decorate(f.app, { id: 'fixture' }).title, '整理用量记录');
  titles.save(f.app, 'fixture', '个人名称');
  assert.equal(titles.decorate(f.app, { id: 'fixture' }).title, '个人名称');
});

test('records a device-funded title as a direct call with a known purpose', async t => {
  const id = 'local:model-' + 'f'.repeat(32);
  const f = firstTurnFixture(t, {
    resolveModel: async identity => ({ok:true, localOnly:true,
      model:{id, localOnly:true, wireModelId:'fixture', baseUrl:identity.hub}}),
    completion: () => ({choices:[{message:{content:'整理记录'}}], usage:{total_tokens:271}}),
  });
  f.handle.snapshot = () => ({modelSelection:{model:{id}}});
  await f.send('整理这些示例记录并生成一份摘要。'.repeat(4));
  const accountScope = require('../main/conversation/runtime-segments').scope(f.identity);
  const report = require('../main/agent-runtime/local-usage.cjs').createLocalUsage(f.app)
    .read({...f.identity, accountScope}, 7);
  assert.equal(report.summary.tokens, 271);
  assert.equal(report.recent[0].agent, 'app-ai');
  assert.equal(report.recent[0].title, '生成对话标题');
});

test('short first messages and account-owned agents get a local title without timestamps or model calls', async t => {
  for (const [agent, text, description] of [['pi', '修复登录', '修复登录'], ['codex', '😀'.repeat(80), '😀'.repeat(40)]]) {
    const f = firstTurnFixture(t);
    f.handle.adapterId = agent;
    await f.send(text);
    await f.send('long follow-up '.repeat(20));
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.applied, [description]);
  }
});

test('Codex Harness omits an invented model date and persists the title subject', async t => {
  const f = firstTurnFixture(t, {
    completion: () => ({ choices: [{ message: { content: '2024-05-21 08:30｜画一只小羊羔' }, finish_reason: 'stop' }] }),
  });
  f.handle.adapterId = 'codex-harness';
  await f.send('请调用 clock__curr_time 获取当前 UTC 时间，转换为北京时间，按 YYYY-MM-DD HH:mm｜画一只小羊羔 生成标题。');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.applied, ['画一只小羊羔']);
  const originalModule = require.cache[modulePath];
  t.after(() => { require.cache[modulePath] = originalModule; });
  delete require.cache[modulePath];
  const restored = require(modulePath).decorate(f.app, { id: 'fixture', title: '旧的预览' });
  assert.equal(restored.title, '画一只小羊羔');
});

test('model titles discard date prefixes with dash separators and retain dates in the subject', async t => {
  const cases = [
    ['2024-05-21 08:30 — 画一只小羊羔', '画一只小羊羔'],
    ['2024-05-21 08:30–画一只小羊羔', '画一只小羊羔'],
    ['2024-05-21 08:30 - 画一只小羊羔', '画一只小羊羔'],
    ['2024-05-21 08:30 会议议程', '2024-05-21 08:30 会议议程'],
    ['回顾 2024-05-21 08:30 — 会议纪要', '回顾 2024-05-21 08:30 — 会议纪要'],
    ['2024-05-21 08:30 — 会议纪要', '2024-05-21 08:30 — 会议纪要', '请为 2024-05-21 08:30 举办的项目会议整理纪要，包含完整议程、出席人员、决策和下一步行动。'],
  ];
  for (const [content, expected, input] of cases) {
    const f = firstTurnFixture(t, {
      completion: () => ({ choices: [{ message: { content } }] }) });
    await f.send(input || '这是用于验证会话标题提炼和日期保留的详细示例。'.repeat(3));
    assert.equal(f.calls.length, 1);
    assert.equal(titles.read(f.app, f.handle.sessionId).title, expected);
  }
});

test('automatic model titles unwrap complete summaries before validating their length', async t => {
  const topic = '登录页面Web测试用例设计提示词';
  const cases = [
    [`<summary>${topic}</summary>`, topic],
    [`<SUMMARY>\n${'测'.repeat(36)}\n</SUMMARY>`, '测'.repeat(36)],
    ['<summary>2024-05-21 08:30｜登录页面测试</summary>', '登录页面测试'],
    ['<summary>如何使用 <details> 标签</summary>', '如何使用 <details> 标签'],
    [`<details open><summary>${topic}</summary>补充说明</details>`, topic],
  ];
  for (const [content, expected] of cases) {
    const f = firstTurnFixture(t, {
      completion: () => ({ choices: [{ message: { content } }] }),
    });
    await f.send('请根据登录页面需求设计覆盖正常流程、异常流程和权限控制的Web测试用例。'.repeat(3));
    assert.equal(f.applied.at(-1), expected);
    assert.equal(titles.read(f.app, f.handle.sessionId).generatedTitle, expected);
  }
});

test('fallback titles unwrap complete prompt summaries before truncating without changing model input', async t => {
  const topic = '登录页面Web测试用例设计提示词';
  const cases = [
    [`<summary>${topic}</summary>`, topic],
    [`<summary>${'测试'.repeat(300)}</summary>`, '测试'.repeat(20)],
    [`<details>\n<summary>${topic}</summary>\n${'原始提示词正文。\n'.repeat(100)}</details>`, topic],
    [`<details open><summary>${topic}</summary>${'补充要求。'.repeat(120)}</details>`, topic],
    ['<details><summary>甲</summary><summary>乙</summary></details>', null],
    ['<details><summary>甲</summary><details>嵌套正文</details></details>', null],
    ['<details><summary> </summary>正文</details>', null],
  ];
  for (const [input, expected] of cases) {
    const f = firstTurnFixture(t, { httpStatus: 503 });
    await f.send(input);
    const title = expected ?? Array.from(input).slice(0, 40).join('');
    assert.deepEqual(f.applied, [title]);
    assert.equal(titles.read(f.app, f.handle.sessionId).title, title);
    if (f.calls.length) assert.equal(f.calls[0].messages[1].content,
      Array.from(input.replace(/\s+/g, ' ').trim()).slice(0, 512).join(''));
  }
});

test('automatic titles preserve literal tag mentions and incomplete wrappers', async t => {
  for (const topic of ['研究 <summary> 标签', '<summary> 标签用法', '解释 <details> 与 <summary> 的区别']) {
    const local = firstTurnFixture(t);
    await local.send(topic);
    assert.deepEqual(local.applied, [topic]);
    const model = firstTurnFixture(t, {
      completion: () => ({ choices: [{ message: { content: topic } }] }),
    });
    await model.send('请解释HTML折叠元素的语义、可访问性要求，以及它们在网页中的正确用法。'.repeat(3));
    assert.equal(model.applied.at(-1), topic);
  }
});

test('empty, overlong and ambiguous model summaries keep the original fallback', async t => {
  const input = '请根据登录页面需求设计覆盖正常流程、异常流程和权限控制的Web测试用例。'.repeat(3);
  for (const content of ['<summary> </summary>', `<summary>${'测'.repeat(37)}</summary>`,
    '<summary>甲</summary><summary>乙</summary>', '<summary><summary>主题</summary></summary>']) {
    const f = firstTurnFixture(t, {
      completion: () => ({ choices: [{ message: { content } }] }),
    });
    await f.send(input);
    assert.deepEqual(f.applied, [Array.from(input).slice(0, 40).join('')]);
  }
});

test('automatic summary cleanup never changes an explicit name or overwrites a pending manual rename', async t => {
  const name = '<summary>用户保留的名称</summary>';
  const existing = firstTurnFixture(t);
  titles.save(existing.app, existing.handle.sessionId, name);
  await existing.send('请根据登录页面需求设计完整的Web测试用例。'.repeat(4));
  assert.equal(existing.calls.length, 0);
  assert.equal(titles.decorate(existing.app, { id: existing.handle.sessionId }).title, name);

  const pending = firstTurnFixture(t, {
    beforeReply: () => titles.save(pending.app, pending.handle.sessionId, name),
    completion: () => ({ choices: [{ message: { content: '<summary>登录页面测试</summary>' } }] }),
  });
  await pending.send('请根据登录页面需求设计完整的Web测试用例。'.repeat(4));
  assert.equal(pending.applied.length, 1);
  assert.equal(titles.read(pending.app, pending.handle.sessionId).title, name);
});

test('explicit title examples survive a 503 without using a format placeholder as the subject', async t => {
  const cases = [
    ['请调用 clock__curr_time 获取当前 UTC 时间，转换为北京时间，按 YYYY-MM-DD HH:mm｜画一只小羊羔 生成标题。', '画一只小羊羔'],
    ['请调用 clock__curr_time 获取当前 UTC 时间，转换为北京时间，按「YYYY-MM-DD HH:mm｜画一只小羊羔」生成标题。', '画一只小羊羔'],
    ['请按「YYYY-MM-DD HH:mm｜具体描述」生成标题，为这个项目整理一份周报。', null],
    ['写一份详细的项目周报，包含本周进展、负责人和下一步计划。请按「YYYY-MM-DD HH:mm｜<描述>」生成标题。', null],
  ];
  for (const [input, expected] of cases) {
    const f = firstTurnFixture(t, { httpStatus: 503 });
    f.handle.adapterId = 'codex-harness';
    await f.send(input);
    assert.equal(f.calls.length, 1);
    const fallback = expected || Array.from(input).slice(0, 40).join('').trimEnd();
    assert.deepEqual(f.applied, [fallback]);
    assert.equal(titles.read(f.app, f.handle.sessionId).title, f.applied[0]);
  }
});

test('a provider can use the first 64 completion tokens for reasoning and still return a visible title', async t => {
  const f = firstTurnFixture(t, { completion: body => {
    const fits = body.max_tokens >= 72;
    return { choices: [{ message: { content: fits ? '苏州周末慢游' : '' }, finish_reason: fits ? 'stop' : 'length' }],
      usage: { completion_tokens: fits ? 72 : 64, completion_tokens_details: { reasoning_tokens: 64 } } };
  } });
  await f.send('规划一次适合长辈的苏州双日游。'.repeat(4));
  assert.equal(f.calls.length, 1);
  assert.equal(f.applied.at(-1), '苏州周末慢游');
});

test('exhausting the reasoning budget saves a preview without a timestamp or a second model call', async t => {
  const f = firstTurnFixture(t, { completion: () => ({
    choices: [{ message: { content: '', reasoning_content: 'internal' }, finish_reason: 'length' }],
  }) });
  const text = '规划一个周末的博物馆参观路线。'.repeat(4);
  await f.send(text);
  await f.send('换成室内活动。'.repeat(10));
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.applied, [text.slice(0, 40)]);
});

test('an unavailable selection cannot use another model to generate a title', async t => {
  const f = firstTurnFixture(t, { resolveModel: async () => ({ ok: true,
    model: { id: 'account-default', baseUrl: 'http://127.0.0.1:9' } }) });
  await f.send('请求'.repeat(50));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.applied, ['请求'.repeat(20)]);
});

test('an unreadable or already populated snapshot does not start a title request', async t => {
  for (const snapshot of [() => { throw Error('closed'); }, () => ({
    modelSelection: { model: { id: 'selected-model' } }, messages: [{ role: 'user' }],
  })]) {
    const f = firstTurnFixture(t);
    f.handle.snapshot = snapshot;
    await f.send('请求'.repeat(50));
    assert.equal(f.calls.length, 0);
  }
});

test('the initial title survives closing while a late model result respects closing and manual renames', async t => {
  for (const action of ['rename', 'close']) {
    let current = true, release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const f = firstTurnFixture(t, { isCurrent: () => current, beforeReply: () =>
      new Promise(resolve => { release = resolve; started(); }) });
    const pending = f.send('请求'.repeat(50));
    await ready;
    const initial = '请求'.repeat(20);
    assert.equal(titles.decorate(f.app, { id: 'fixture' }).title, initial);
    if (action === 'rename') titles.save(f.app, 'fixture', '手动名称');
    else current = false;
    release();
    await pending;
    assert.deepEqual(f.applied, [initial]);
    assert.equal(titles.decorate(f.app, { id: 'fixture' }).title, action === 'rename' ? '手动名称' : initial);
  }
});
