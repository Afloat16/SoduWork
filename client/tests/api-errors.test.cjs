const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./renderer-source.cjs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'api.js'), 'utf8');

function load(fetchImpl, seed = {}, internal = false, options = {}) {
  const locale = typeof options === "string" ? options : undefined;
  const extraWindow = typeof options === "object" ? options : {};
  const values = new Map(Object.entries(seed));
  const localStorage = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
  };
  const window = { ...extraWindow, __SODUWORK_TEST_HUB_CONFIG__: { allowSwitch: internal } };
  if (locale) {
    const catalog = require('../core/locales/' + locale + '-runtime-surfaces.js');
    window.SoduWorkLocaleMessages = { [locale]: catalog };
    window.SoduWorkI18n = { getLocale: () => locale, t: (key) => catalog[key] };
  }
  const context = {
    window, localStorage, fetch: fetchImpl, User: { id: 'u-test' },
    navigator: { platform: 'test' }, console: { log() {}, error() {} },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    FormData: class { append() {} }, WebSocket: class {}, URLSearchParams,
    setTimeout: () => 0, clearTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'api.js' });
  return window.SoduWorkAPI;
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => body || '' };
}

function inboxApi(inbox, capability, roster) {
  const requests = [];
  const api = load(async url => {
    const route = new URL(url).pathname.split('/team/')[1];
    requests.push(route);
    const data = await {inbox, capability, tasks: roster}[route];
    return data ? response(200, JSON.stringify(data)) : response(403, '{}');
  }, {}, true);
  return { api, requests };
}

test('current inbox membership is authoritative, even when empty or malformed', async () => {
  for (const members of [[], [{userId:'u', hasBox:true}], null]) {
    const { api, requests } = inboxApi({items:[{id:'t'}], members});
    const inbox = await api.getTeamInbox();
    assert.equal(JSON.stringify(inbox.members), JSON.stringify(members));
    assert.deepEqual(requests, ['inbox']);
  }
});

test('old Hub inbox only projects manager-scoped eligible assignees', async () => {
  const { api, requests } = inboxApi({items:[{id:'t'}]}, {canManage:true}, {
    canManage:true, tasks:[{id:'private'}], members:[
      {userId:'u', name:'User', hasBox:true, color:'red'},
      {userId:'disabled', name:'Other', hasBox:false},
      {userId:'invalid', hasBox:'false'},
    ],
  });
  const inbox = await api.getTeamInbox();
  assert.deepEqual(requests, ['inbox', 'capability', 'tasks']);
  assert.deepEqual(JSON.parse(JSON.stringify(inbox)), {
    items:[{id:'t'}], members:[{userId:'u', name:'User', hasBox:true}],
  });
});

test('old Hub claims survive missing permissions, revoked grants and roster failures', async () => {
  const members = [{userId:'u', hasBox:true}];
  for (const [capability, roster, authorized] of [
    [null, null, false],
    [{canManage:false}, {members}, false],
    [{canManage:'false'}, {members}, false],
    [{canManage:true}, {canManage:false, members}, true],
    [{canManage:true}, null, true],
  ]) {
    const {api, requests} = inboxApi({items:[{id:'t'}]}, capability, roster);
    const inbox = await api.getTeamInbox();
    assert.equal(inbox.items[0].id, 't');
    assert.equal(inbox.members.length, 0);
    assert.deepEqual(requests, authorized ? ['inbox', 'capability', 'tasks'] : ['inbox', 'capability']);
  }
  for (const items of [[], [{id:'t', repositoryIssue:true}]]) {
    const {api, requests} = inboxApi({items}, {canManage:true}, {members});
    await api.getTeamInbox();
    assert.deepEqual(requests, ['inbox']);
  }
});

test('switching Hubs during legacy permission and roster reads drops the whole previous inbox', async () => {
  for (const beforeRoster of [true, false]) {
    const delayed = Promise.withResolvers();
    const {api, requests} = inboxApi({items:[{id:'old'}]}, beforeRoster ? delayed.promise : {canManage:true}, delayed.promise);
    const pending = api.getTeamInbox();
    await new Promise(resolve => setImmediate(resolve));
    api.setHubEnvironment('development', 'http://localhost:9080');
    delayed.resolve({canManage:true, members:[{userId:'old', hasBox:true}]});
    assert.equal(await pending, null);
    assert.deepEqual(requests, beforeRoster ? ['inbox', 'capability'] : ['inbox', 'capability', 'tasks']);
  }
});

test('session read failures preserve Hub reachability and expose a retryable timeout', async () => {
  let mode = 'online';
  const api = load(async (_url, options) => {
    assert.equal(options.sessionRead, undefined);
    if (mode === 'network') throw new TypeError('network down');
    if (mode === 'timeout') return response(504, JSON.stringify({ detail: {
      code: 'SESSION_READ_TIMEOUT', retryable: true, message: 'Session read timed out',
    } }));
    return response(200, '[]');
  });
  await api.getProjects();
  for (const failure of ['network', 'timeout']) {
    mode = failure;
    const page = await api.aiSession('task', 42, 'run');
    assert.equal(page.ok, false);
    assert.equal(page.last, undefined);
    assert.equal(api.online, true);
    if (failure === 'timeout') {
      assert.equal(page.httpStatus, 504);
      assert.equal(page.code, 'SESSION_READ_TIMEOUT');
      assert.equal(page.retryable, true);
    }
  }
  mode = 'network';
  await api.getTasks();
  assert.equal(api.online, false);
});

test('business project lookup distinguishes a successful empty list from HTTP and malformed responses', async () => {
  assert.equal((await load(async()=>response(200,'[]')).getProjects()).length,0);
  for (const status of [403,404,500]) {
    await assert.rejects(()=>load(async()=>response(status,'{"detail":"Projects unavailable"}')).getProjects(),
      error=>error.status===status&&error.message==='Projects unavailable');
  }
  for (const body of ['null','{}','{"projects":[]}','[{"id":7,"name":"Invalid"}]']) {
    await assert.rejects(()=>load(async()=>response(200,body)).getProjects(),/项目列表/);
  }
});

test('activity reads the dedicated authenticated events endpoint and accepts an empty history', async () => {
  const calls = [];
  const api = load(async (url, options) => {calls.push({url, options}); return response(200, '{"events":[]}');});
  assert.equal((await api.getTaskEvents('task/slash')).length, 0);
  assert.match(calls[0].url, /\/tasks\/task%2Fslash\/events$/);
  assert.ok(calls[0].options.headers['X-Soduwork-Device']);
});

test('the existing activity API distinguishes read failure from an empty history', async () => {
  for (const status of [403, 404, 500]) {
    const api = load(async () => response(status, '{"detail":"Unavailable"}'));
    assert.equal(await api.getTaskEvents('task'), null);
  }
  assert.equal(await load(async () => {throw Error('Network unavailable');}).getTaskEvents('task'), null);
});

test('execution claim uses the authenticated task endpoint and returns fresh ownership', async () => {
  const requests = [];
  const api = load(async (url, options) => {
    requests.push({url,options});
    return response(200, JSON.stringify({id:'task/slash',status:'todo',readOnly:false}));
  });
  assert.equal((await api.prepareRequirementExecution('task/slash')).readOnly,false);
  assert.match(requests[0].url,/\/tasks\/task%2Fslash\/prepare-execution$/);
  assert.equal(requests[0].options.method,'POST');
  assert.deepEqual(JSON.parse(requests[0].options.body),{});
});

test('execution claim surfaces a server conflict without pretending the task is owned', async () => {
  const api = load(async () => response(409, JSON.stringify({detail:'需求已经开始执行'})));
  await assert.rejects(() => api.prepareRequirementExecution('task'),
    error => error.status === 409 && error.message === '需求已经开始执行');
});

test('业务错误保留后端可读原因和 HTTP 状态', async () => {
  const api = load(async () => response(502, JSON.stringify({ detail: '工程还没有配置 Git 地址' })));
  await assert.rejects(
    () => api.dispatchToAI('t-1', { id: 'local:pi', type: 'agent' }),
    (error) => error.message === '工程还没有配置 Git 地址' && error.status === 502,
  );
  assert.equal(api.online, true);
});

test('confirmed dispatch never retries on an endpoint that cannot verify attachments', async () => {
  const calls = [];
  const api = load(async (url, options) => {
    calls.push({url, body: JSON.parse(options.body)});
    return response(404, '{"detail":"Not Found"}');
  });
  await assert.rejects(() => api.dispatchToAI('task', {id: 'runner:r:pi', type: 'agent'},
    '', null, '', null, '', []), error => error.status === 404);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/tasks\/task\/ai-dispatch-confirmed$/);
  assert.deepEqual(calls[0].body.inputManifest, []);
});

test('结构化派活错误保留重试和诊断字段', async () => {
  const detail = {
    message: '当前没有可接这条任务的在线 Runner', code: 'AI_DISPATCH_FAILED',
    phase: 'routing', phaseName: '选择执行机', retryable: true, attemptId: 'attempt-1',
  };
  const api = load(async () => response(409, JSON.stringify({ detail })));
  await assert.rejects(
    () => api.dispatchToAI('t-structured', { id: 'runner:r1:pi', type: 'agent' }),
    (error) => error.message === detail.message
      && error.status === 409
      && error.code === detail.code
      && error.phase === detail.phase
      && error.phaseName === detail.phaseName
      && error.retryable === true
      && error.attemptId === detail.attemptId,
  );
});

test('empty and populated previews reach the Hub or desktop queue, while legacy calls omit the manifest', async () => {
  for (const native of [false, true]) {
    const bodies = [];
    const api = load(async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return response(200, '{"ok":true}');
    }, {}, false, native ? { NativeChat: { enqueueTask: async (_id, options) => {
      bodies.push(options); return {ok: true};
    } } } : {});
    for (const manifest of [undefined, [], [{id: 'file', name: 'brief.txt', size: 1, sha256: 'digest'}]]) {
      await api.dispatchToAI('task', {id: 'pi'}, '', null, '', null, '', manifest);
      assert.equal(Object.hasOwn(bodies.at(-1), 'inputManifest'), manifest !== undefined);
      assert.deepEqual(bodies.at(-1).inputManifest, manifest);
    }
  }
});

test('字段校验数组整理成人能读懂的一句话', async () => {
  const api = load(async () => response(422, JSON.stringify({
    detail: [{ msg: '任务标题不能为空' }, { msg: '请选择负责人' }],
  })));
  await assert.rejects(() => api.putTask('t-2', {}), {
    message: '任务标题不能为空；请选择负责人', status: 422,
  });
});

test('网络中断不把本地缓存冒充后台任务', async () => {
  const local = [{ id: 't-local', title: '离线任务' }];
  const api = load(async () => { throw new TypeError('network down'); }, {
    soduwork_work_tasks_v5: JSON.stringify(local),
  });
  assert.equal(JSON.stringify(await api.getTasks()), '[]');
  assert.equal(api.online, false);
});

test('任务缓存按 Hub 环境隔离，旧缓存不会冒充实时任务', async () => {
  const local = [{ id: 'legacy-task', title: '旧环境任务' }];
  const first = load(async () => { throw new TypeError('offline'); }, {
    soduwork_work_hub_url: 'HTTP://Hub-A:8989/',
    soduwork_work_tasks_v5: JSON.stringify(local),
  }, true);
  const second = load(async () => { throw new TypeError('offline'); }, {
    soduwork_work_hub_url: 'http://hub-b:8989',
  }, true);
  assert.equal(JSON.stringify(await first.getTasks()), '[]');
  assert.match(first.taskStorageKey('tasks'), /soduwork_work_tasks_v5@http%3A%2F%2Fhub-a%3A8989/);
  assert.notEqual(first.taskStorageKey('tasks'), second.taskStorageKey('tasks'));
  assert.equal(JSON.stringify(await second.getTasks()), '[]');
});

test('fresh and legacy clients always use the fixed production Hub', () => {
  const fresh = load(async () => response(200, '[]'));
  assert.equal(fresh.hubConfig().environment, 'production');
  assert.equal(fresh.hubBase(), 'https://service.soduwork.ai');
  const fixed = load(async () => response(200, '[]'), {
    soduwork_work_hub_environment_v1: 'development',
    soduwork_work_development_hub_url_v1: 'http://127.0.0.1:9080',
    soduwork_work_hub_url: 'http://untrusted-old-override:9999',
  });
  assert.equal(fixed.hubBase(), 'https://service.soduwork.ai');
  assert.equal(fixed.hubConfig().editable, false);
});

test('saved custom addresses cannot enable product environment switching', async () => {
  const api = load(async () => response(200, '[]'), { soduwork_work_hub_url: 'http://127.0.0.1:7777/' });
  assert.equal(api.hubBase(), 'https://service.soduwork.ai');
  assert.throws(() => api.setHubEnvironment('development', 'http://localhost:9080'));
  await assert.rejects(api.connectHub('production', 'https://other.example.com'));
  assert.equal(api.hubBase(), 'https://service.soduwork.ai');
});

test('定时任务断网向页面交付错误，不伪装成空清单', async () => {
  const api = load(async () => { throw new TypeError('schedule network down'); });
  await assert.rejects(() => api.listSchedules(), /schedule network down/);
  assert.equal(api.online, false);
});

test('localized task errors retain the Hub status, code and original diagnostic', async () => {
  for (const locale of ['zh-CN', 'en-US', 'ja-JP', 'ko-KR']) {
    for (const [key, send] of [
      ['hub.input.due', api => api.createAssignedTask({ title: 'fixture', due: 'invalid' })],
      ['hub.input.comment_length', api => api.addTaskComment('fixture', 'text', [])],
    ]) {
      const api = load(async () => ({
        ...response(400, JSON.stringify({ detail: 'raw diagnostic' })),
        headers: new Headers({ 'X-Error-Code': key }),
      }), {}, false, locale);
      const expected = require('../core/locales/' + locale + '-runtime-surfaces.js')[key];
      assert.ok(expected);
      await assert.rejects(send(api), error => error.message === expected &&
        error.status === 400 && error.code === key && error.detail === 'raw diagnostic');
    }
  }
});

test('approval decisions show the selected language and retain the original diagnostic', async () => {
  const code = 'hub.input.release_environment';
  for (const [locale, message] of [
    ['zh-CN', '当前任务在所选环境中没有可用的部署目标，请检查发布链配置'],
    ['en-US', 'This task has no available deployment target in the selected environment. Check the release pipeline configuration.'],
    ['ja-JP', '選択した環境には、このタスクで使用できるデプロイ先がありません。リリースパイプラインの設定を確認してください。'],
    ['ko-KR', '선택한 환경에서 이 작업에 사용할 수 있는 배포 대상이 없습니다. 릴리스 파이프라인 설정을 확인하세요.'],
  ]) {
    const api = load(async () => ({
      ...response(409, JSON.stringify({ detail: 'original Hub diagnostic' })),
      headers: new Headers({ 'X-Error-Code': code }),
    }), {}, false, locale);
    await assert.rejects(api.decideApproval('fixture', 'approve'), {
      status: 409, code, message, detail: 'original Hub diagnostic',
    });
  }
});
