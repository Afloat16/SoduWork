import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import http from 'node:http'
import { once } from 'node:events'
import { getLocale, serverMessage, setLocale } from '../src/i18n.js'
import { transform } from 'esbuild'

async function fixture(t) {
  const requests = [], events = []
  const storage = new Map([['soduwork_hub_admin_token', 'synthetic-release-token'],
    ['soduwork_hub_admin_user', JSON.stringify({ id: 'fixture-publisher' })]])
  let reply = { status: 200, body: { notes: [{ version: '2.0.0', channel: 'stable', locales: {} }] } }
  let hold = false
  const held = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body })
      if (hold) { held.push(res); return }
      res.writeHead(reply.status, { 'Content-Type': 'application/json', 'X-Request-ID': 'fixture-release-notes', ...reply.headers })
      res.end(JSON.stringify(reply.body))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = 'http://127.0.0.1:' + server.address().port
  // Execute the actual API exports. Only browser globals and relative URL
  // resolution are supplied; requests use real fetch against loopback HTTP.
  const source = await fs.readFile(new URL('../src/api.js', import.meta.url), 'utf8')
  const { code } = await transform(source, { format: 'cjs', loader: 'js' })
  const module = { exports: {} }
  const browser = { setTimeout, clearTimeout, dispatchEvent: event => events.push(event.type) }
  const localStorage = { getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
  new Function('require', 'module', 'exports', 'window', 'localStorage', 'fetch', code)(
    () => ({ translateText: text => text, serverMessage }), module, module.exports, browser, localStorage,
    (url, options) => fetch(new URL(url, origin), options))
  return { api: module.exports.api, exports: module.exports, storage, requests, events,
    respond: (status, body, headers = {}) => { reply = { status, body, headers } },
    hold: () => { hold = true },
    waitHeld: async () => {
      for (let i = 0; i < 100; i++) {
        if (held.length) return
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw Error('HTTP request did not reach the fixture')
    },
    release: (status, body) => {
      hold = false
      for (const res of held.splice(0)) {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
    } }
}

const authenticatedOperations = {
  json: api => api.orgs(),
  upload: api => api.importPlugin(new Blob(['synthetic package'])),
  form: api => api.uploadClientRelease(new Blob(['synthetic installer']), { channel: 'beta' }),
  download: api => api.downloadClientRelease('synthetic-release', 'fixture.bin'),
}

test('mail reauthentication exposes the structured 403 code and preserves the active login', async t => {
  const f = await fixture(t)
  for (const code of ['MAIL_REAUTH_REQUIRED', 'MAIL_REAUTH_FAILED']) {
    f.respond(403, { detail: { code, message: 'Confirmation required' } })
    await assert.rejects(f.api.saveMailSettings({}), error =>
      error.status === 403 && error.code === code && error.message === 'Confirmation required')
  }
  assert.deepEqual(f.events, [])
  assert.ok(f.exports.getToken())
})

test('creating a GitHub actor binding posts the selected source and enrolled device', async t => {
  const f = await fixture(t)
  const body = { integration_id: 'github-source', external_actor: 'example-user', client_id: 'desktop-device' }
  f.respond(200, { id: 'new-binding' })
  assert.deepEqual(await f.api.createBinding(body), { id: 'new-binding' })
  assert.equal(f.requests[0].method, 'POST')
  assert.equal(f.requests[0].path, '/api/v1/admin/bindings')
  assert.deepEqual(JSON.parse(f.requests[0].body), body)
})

test('project Issue delivery checks and saves the selected repository and opt-in policy', async t => {
  const f = await fixture(t)
  const checks = { sync: { state: 'ready' }, execution: { state: 'pending' }, delivery: { state: 'ready' } }
  const body = { catalogId: 'catalog-1', repoId: 'repo-1', issueSyncEnabled: true,
    autoRun: false, agentKind: '', bindingId: '', fallbackToOwner: false }
  f.respond(200, { projectId: 'project/1', checks, ...body })
  assert.deepEqual((await f.api.projectIssueDelivery('project/1')).checks, checks)
  assert.equal((await f.api.saveProjectIssueDelivery('project/1', body)).autoRun, false)
  assert.deepEqual(f.requests.map(({ method, path }) => [method, path]), [
    ['GET', '/api/v1/admin/automation-projects/project%2F1/issue-delivery'],
    ['PUT', '/api/v1/admin/automation-projects/project%2F1/issue-delivery'],
  ])
  assert.deepEqual(JSON.parse(f.requests[1].body), body)
})

test('client release upload sends one installer and channel without a signing manifest', async t => {
  const f = await fixture(t)
  f.respond(200, { ok: true, created: true })
  await f.api.uploadClientRelease(new Blob(['synthetic installer']), { channel: 'beta' })
  assert.equal(f.requests[0].path, '/api/v1/admin/client-releases/upload')
  assert.match(f.requests[0].body, /name="installer"/)
  assert.match(f.requests[0].body, /name="channel"\r\n\r\nbeta/)
  assert.doesNotMatch(f.requests[0].body, /name="bundle"/)
})

test('promotion policy validation identifies the requires field in every admin locale', async t => {
  const f = await fixture(t)
  const previous = getLocale()
  t.after(() => setLocale(previous))
  const code = 'hub.input.promotion_requires'
  f.respond(400, { detail: 'requires 必须是环境标识数组' }, { 'X-Error-Code': code })
  for (const [locale, message] of [
    ['zh-CN', 'requires 必须是环境标识数组'],
    ['en-US', 'requires must be an array of environment keys.'],
    ['ja-JP', 'requires には環境キーの配列を指定してください。'],
    ['ko-KR', 'requires에는 환경 키 배열을 지정해야 합니다.'],
  ]) {
    setLocale(locale)
    await assert.rejects(f.api.me(), { status: 400, code, message })
  }
})

test('release environment conflict is displayed in each selected language', async t => {
  const f = await fixture(t)
  const previous = getLocale()
  t.after(() => setLocale(previous))
  const code = 'hub.input.release_environment'
  f.respond(409, { detail: 'original Hub diagnostic' }, { 'X-Error-Code': code })
  for (const [locale, message] of [
    ['zh-CN', '当前任务在所选环境中没有可用的部署目标，请检查发布链配置'],
    ['en-US', 'This task has no available deployment target in the selected environment. Check the release pipeline configuration.'],
    ['ja-JP', '選択した環境には、このタスクで使用できるデプロイ先がありません。リリースパイプラインの設定を確認してください。'],
    ['ko-KR', '선택한 환경에서 이 작업에 사용할 수 있는 배포 대상이 없습니다. 릴리스 파이프라인 설정을 확인하세요.'],
  ]) {
    setLocale(locale)
    await assert.rejects(f.api.me(), { status: 409, code, message })
  }
})

test('invalid model configuration is rejected in each selected language', async t => {
  const f = await fixture(t)
  const previous = getLocale()
  t.after(() => setLocale(previous))
  const code = 'model.config.invalid-object'
  f.respond(400, { detail: '模型配置必须是 JSON 对象' }, { 'X-Error-Code': code })
  for (const [locale, message] of [
    ['zh-CN', '模型配置必须是 JSON 对象'],
    ['en-US', 'Model configuration must be a JSON object.'],
    ['ja-JP', 'モデル設定は JSON オブジェクトで指定してください。'],
    ['ko-KR', '모델 설정은 JSON 객체여야 합니다.'],
  ]) {
    setLocale(locale)
    await assert.rejects(f.api.saveModelDef({ providerId: 'fixture', name: 'model', config: [] }),
      { status: 400, code, message })
  }
  assert.ok(f.requests.every(request => request.method === 'PUT' && request.path === '/api/v1/admin/model-defs'))
})

test('client release upload sends one installer and channel without a signing manifest', async t => {
  const f = await fixture(t)
  f.respond(200, { ok: true, created: true })
  await f.api.uploadClientRelease(new Blob(['synthetic installer']), { channel: 'beta' })
  assert.equal(f.requests[0].path, '/api/v1/admin/client-releases/upload')
  assert.match(f.requests[0].body, /name="installer"/)
  assert.match(f.requests[0].body, /name="channel"\r\n\r\nbeta/)
  assert.doesNotMatch(f.requests[0].body, /name="bundle"/)
})

for (const [kind, operation] of Object.entries(authenticatedOperations)) {
  test(`${kind}: a previous session's 401 preserves the new session`, async t => {
    const f = await fixture(t)
    f.hold()
    const pending = operation(f.api)
    const rejection = assert.rejects(pending, error => error.code === 'AUTH_CONTEXT_CHANGED')
    await f.waitHeld()
    f.exports.setToken('new-synthetic-session')
    f.exports.setUser({ id: 'new-account' })
    f.release(401, { detail: 'old session expired' })
    await rejection
    assert.equal(f.exports.getToken(), 'new-synthetic-session')
    assert.deepEqual(f.exports.getUser(), { id: 'new-account' })
    assert.deepEqual(f.events, [])
  })

  test(`${kind}: a current-session 401 still clears authentication`, async t => {
    const f = await fixture(t)
    f.respond(401, { detail: 'current session expired' })
    await assert.rejects(operation(f.api))
    assert.equal(f.exports.getToken(), '')
    assert.equal(f.exports.getUser(), null)
    assert.deepEqual(f.events, ['soduwork-hub-unauth'])
  })

  test(`${kind}: a previous session's success is discarded`, async t => {
    const f = await fixture(t)
    f.hold()
    const rejection = assert.rejects(operation(f.api), error => error.code === 'AUTH_CONTEXT_CHANGED')
    await f.waitHeld()
    f.exports.setToken('new-synthetic-session')
    f.exports.setUser({ id: 'new-account' })
    f.release(200, { privateOldAccountData: 'must not reach the new view' })
    await rejection
    assert.equal(f.exports.getToken(), 'new-synthetic-session')
    assert.deepEqual(f.events, [])
  })
}

test('sign-out and re-sign-in fence requests even when the token string is reused', async t => {
  const f = await fixture(t)
  f.hold()
  const rejection = assert.rejects(f.api.me(), error => error.code === 'AUTH_CONTEXT_CHANGED')
  await f.waitHeld()
  f.exports.setToken('')
  f.exports.setToken('synthetic-release-token')
  f.exports.setUser({ id: 'renewed-account' })
  f.release(401, {})
  await rejection
  assert.equal(f.exports.getToken(), 'synthetic-release-token')
  assert.deepEqual(f.events, [])
})

test('real release-notes API export sends an authenticated read-only HTTP request', async t => {
  const { api, requests } = await fixture(t)
  assert.equal(typeof api.clientReleaseNotes, 'function', 'the release screen requires this real API export')
  const response = await api.clientReleaseNotes()
  assert.deepEqual(response, { notes: [{ version: '2.0.0', channel: 'stable', locales: {} }] })
  assert.deepEqual(requests, [{ method: 'GET', path: '/api/v1/admin/client-release-notes',
    authorization: 'Bearer synthetic-release-token', body: '' }])
})

test('release-note HTTP errors retain status and expiry clears authentication', async t => {
  const { api, respond, requests, storage, events } = await fixture(t)
  for (const status of [404, 403, 503]) {
    respond(status, { detail: 'fixture failure ' + status })
    await assert.rejects(api.clientReleaseNotes(), error =>
      error.status === status && error.requestId === 'fixture-release-notes'
      && error.message === 'fixture failure ' + status)
    assert.equal(storage.get('soduwork_hub_admin_token'), 'synthetic-release-token')
  }
  respond(401, { detail: 'expired fixture session' })
  await assert.rejects(api.clientReleaseNotes(), error => Boolean(error.message))
  assert.equal(storage.has('soduwork_hub_admin_token'), false)
  assert.equal(storage.has('soduwork_hub_admin_user'), false)
  assert.deepEqual(events, ['soduwork-hub-unauth'])
  assert.equal(requests.length, 4)
  assert.ok(requests.every(row => row.method === 'GET' && row.path === '/api/v1/admin/client-release-notes'))
})

test('quota reads preserve pagination, search encoding and member identity over real HTTP', async t => {
  const { api, requests } = await fixture(t)
  await api.quotaPlans()
  await api.quotaMembers({ q: 'fixture +/&?', limit: 50, offset: 0 })
  await api.quotaMember('fixture member+?')
  assert.equal(requests[0].path, '/api/v1/admin/quotas')
  const members = new URL(requests[1].path, 'http://fixture.invalid')
  assert.equal(members.pathname, '/api/v1/admin/quotas/members')
  assert.deepEqual(Object.fromEntries(members.searchParams), { q: 'fixture +/&?', limit: '50', offset: '0' })
  assert.equal(requests[2].path, '/api/v1/admin/quotas/members/fixture%20member%2B%3F')
  assert.ok(requests.every(row => row.method === 'GET' && row.body === ''
    && row.authorization === 'Bearer synthetic-release-token'))
})

test('quota writes retain revision, zero and unlimited values without changing the payload', async t => {
  const { api, requests } = await fixture(t)
  const config = { revision: 7, defaultLimit: null, plans: [
    { id: 'standard', name: 'Fixture plan', totalLimit: 0, models: [], restrictModels: false },
  ] }
  const assignment = { revision: 2, mode: 'custom', custom: { totalLimit: 0, models: [], restrictModels: false } }
  await api.saveQuotaPlans(config)
  await api.assignQuota('fixture member+?', assignment)
  assert.deepEqual(requests.map(row => [row.method, row.path, JSON.parse(row.body)]), [
    ['PUT', '/api/v1/admin/quotas', config],
    ['PUT', '/api/v1/admin/quotas/members/fixture%20member%2B%3F', assignment],
  ])
  assert.ok(requests.every(row => row.authorization === 'Bearer synthetic-release-token'))
})

test('quota revision conflicts reach the editor with their actual HTTP status', async t => {
  const { api, respond } = await fixture(t)
  respond(409, { detail: 'fixture quota revision conflict' })
  await assert.rejects(api.assignQuota('fixture-member', { revision: 1, mode: 'inherit' }),
    error => error.status === 409 && error.message === 'fixture quota revision conflict')
})

test('department and role deletion errors use the selected locale and preserve unknown diagnostics', async t => {
  const f = await fixture(t)
  const previous = getLocale()
  t.after(() => setLocale(previous))
  const cases = [
    [f.api.deleteOrg, 'org.delete.has_positions', '该部门下还有职业画像，请先转移或删除这些职业画像。', 'Move or delete the professional profiles in this department before deleting it.'],
    [f.api.deleteOrg, 'org.delete.has_scenarios', '该部门下还有工作场景，请先转移或删除这些工作场景。', 'Move or delete the work scenarios in this department before deleting it.'],
    [f.api.deleteOrg, 'org.delete.has_children', '该部门下还有子部门，请先删除或移动子部门后再删除该部门', 'This department still has subdepartments. Move or delete them before deleting this department.'],
    [f.api.deleteRole, 'role.delete.in_use', '仍有用户在用该角色', 'This role is still assigned to users.'],
  ]
  for (const [remove, code, detail, english] of cases) {
    f.respond(400, { detail }, { 'X-Error-Code': code })
    for (const [locale, expected] of [['zh-CN', detail], ['en-US', english]]) {
      setLocale(locale)
      await assert.rejects(remove('fixture'), error =>
        error.status === 400 && error.code === code && error.message === expected)
    }
  }
  f.respond(400, { detail: 'Diagnostic from a newer Hub' }, { 'X-Error-Code': 'future.unknown' })
  await assert.rejects(f.api.deleteOrg('fixture'), { message: 'Diagnostic from a newer Hub' })
})

test('Hub input errors use each selected language and preserve unknown validation details', async t => {
  const f = await fixture(t)
  const previous = getLocale()
  t.after(() => setLocale(previous))
  for (const [locale, hostname, minimum] of [
    ['zh-CN', '主机名必须是字符串', 'days 不能小于 1'],
    ['en-US', 'The hostname must be text.', 'days must be at least 1.'],
    ['ja-JP', 'ホスト名を文字列で指定してください。', 'days には 1 以上の値を指定してください。'],
    ['ko-KR', '호스트 이름은 문자열이어야 합니다.', 'days 값은 1 이상이어야 합니다.'],
  ]) {
    setLocale(locale)
    f.respond(422, { detail: 'fixture' }, { 'X-Error-Code': 'hub.input.host_type' })
    await assert.rejects(f.api.me(), { message: hostname })
    f.respond(422, { detail: [
      { type: 'greater_than_equal', loc: ['query', 'days'], ctx: { ge: 1 }, msg: 'out of range' },
      { type: 'other', msg: 'original diagnostic' },
    ] })
    await assert.rejects(f.api.me(), { message: minimum + '；original diagnostic' })
  }
})
