// Exercise the built admin shell and real API client against an isolated HTTP fixture.
// No business backend, repository provider or SMTP service is contacted.
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const root = path.resolve(__dirname, '..')
const dist = path.join(root, 'dist')
const output = path.resolve(root, '../outputs/admin-settings-entry-20261024')

if (!process.versions.electron) {
  const env = { ...process.env }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[key]
  const result = require('node:child_process').spawnSync(require('../../client/node_modules/electron'), [__filename],
    { env, windowsHide: true, encoding: 'utf8', timeout: 90000 })
  console.log(result.stdout || '')
  if (result.status !== 0) console.error(result.stderr || result.error)
  process.exitCode = result.status || (result.error ? 1 : 0)
} else {
  const { app, BrowserWindow, session } = require('electron')
  fs.mkdirSync(output, { recursive: true })
  app.setPath('userData', path.join(output, 'profile'))
  app.disableHardwareAcceleration()
  let server, win
  const calls = [], errors = [], checks = []
  const users = {
    admin: { id: 'fixture-admin', displayName: 'Test administrator', isSuper: true, permissions: [] },
    policy: { id: 'fixture-policy', displayName: 'Policy administrator', isSuper: false, permissions: ['client.view', 'client.assign'] },
    manager: { id: 'fixture-manager', displayName: 'Identity administrator', isSuper: false, permissions: ['identity.manage'] },
    member: { id: 'fixture-member', displayName: 'Test member', isSuper: false, permissions: ['task.view'] },
  }
  const mail = { enabled: false, host: 'smtp.qiye.aliyun.com', port: 465, security: 'ssl', username: '', senderAddress: '', senderName: 'SoduWork', ready: false, passwordConfigured: false }
  const row = { id: 'fixture-repo', provider: 'gitlab', displayName: 'Fixture repository', fullName: 'fixture/repository', defaultBranch: 'main', issueSync: { enabled: false } }
  const project = { id: 'fixture-project', name: 'Fixture project', dataSource: 'business', status: 'active',
    ownerUserId: 'fixture-admin', ownerName: 'Test administrator', tasks: [], total: 0, done: 0 }
  const deliveryPath = '/api/v1/admin/automation-projects/fixture-project/issue-delivery'
  const syncPath = '/api/v1/admin/repository-catalog/fixture-repo/issue-sync/run'
  const deliveryWrites = []
  const mappingWrites = []
  let holdDeliveryRead
  let holdBranchRead
  let remoteBranches = ['release']
  let delivery = { catalogId: row.id, repoId: 'fixture-project-repo', issueSync: { enabled: true },
    memberUserIds: ['fixture-member'],
    autoRun: false, agentKind: 'codex', agents: [{ id: 'codex', name: 'Codex' }],
    repositories: [{ id: 'fixture-project-repo', catalogId: row.id, branch: 'main', mergeBranch: 'main' }],
    checks: { sync: { state: 'ready' }, execution: { state: 'ready' }, delivery: { state: 'ready' } } }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const js = code => win.webContents.executeJavaScript(code, true)
  async function wait(code, description) {
    for (let i = 0; i < 120; i++) { if (await js(code)) return; await sleep(50) }
    throw Error('Timed out: ' + description)
  }
  const navText = text => `[...document.querySelectorAll('.nav-item')].find(e => e.textContent.trim() === ${JSON.stringify(text)})`
  async function shot(name) {
    await sleep(150)
    fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  app.whenReady().then(async () => {
    assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Run npm run build first')
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (url.pathname === '/healthz') return json({ ok: true, version: 'fixture' })
      if (url.pathname.startsWith('/api/')) {
        const role = String(req.headers.authorization || '').replace('Bearer fixture-', '')
        calls.push({ method: req.method, path: url.pathname, role })
        if (!users[role]) return json({ detail: 'Fixture authentication required' }, 401)
        if (role === 'admin' && req.method === 'PUT' && url.pathname === deliveryPath) {
          let payload = ''
          req.on('data', (chunk) => { payload += chunk })
          req.on('end', () => {
            const fields = JSON.parse(payload)
            deliveryWrites.push(fields)
            delivery = { ...delivery, ...fields, issueSync: { enabled: fields.issueSyncEnabled } }
            json(delivery)
          })
          return
        }
        if (role === 'admin' && req.method === 'POST' && url.pathname === syncPath) {
          delivery = { ...delivery, issueSync: { ...delivery.issueSync, lastSuccessAt: '2026-12-12T01:02:03Z' } }
          return json({ ok: true, created: 2 })
        }
        if (role === 'admin' && req.method === 'POST' && url.pathname.endsWith('/repos/from-catalog')) {
          let payload = ''
          req.on('data', chunk => { payload += chunk })
          req.on('end', () => { mappingWrites.push(JSON.parse(payload)); json({ id: 'fixture-mapping' }) })
          return
        }
        if (req.method !== 'GET') return json({ detail: 'Mutations are not allowed in the navigation fixture' }, 405)
        if (url.pathname === '/api/v1/admin/projects') return json([project])
        if (url.pathname === '/api/v1/admin/clients') return json([{ id: 'fixture-client', name: 'Fixture client', online: true }])
        if (url.pathname === '/api/v1/admin/repository-catalog/fixture-repo/branches') {
          const sendBranches = () => remoteBranches ? json({ items: remoteBranches }) : json({ detail: 'Fixture offline' }, 503)
          if (holdBranchRead) holdBranchRead.promise.then(sendBranches)
          else sendBranches()
          return
        }
        if (url.pathname === '/api/v1/admin/projects/fixture-project') return json(project)
        if (url.pathname === '/api/v1/admin/project-owner-options') return json([
          { id: 'fixture-member', name: 'Fixture member' },
        ])
        if (url.pathname === deliveryPath) {
          if (!holdDeliveryRead) return json(delivery)
          const snapshot = delivery
          const { started, release } = holdDeliveryRead
          holdDeliveryRead = null
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.flushHeaders()
          started.resolve()
          release.promise.then(() => res.end(JSON.stringify(snapshot)))
          return
        }
        if (url.pathname === '/api/v1/admin/me') return json(users[role])
        if (url.pathname === '/api/v1/admin/repository-catalog') return json({ items: [row] })
        if (url.pathname === '/api/v1/admin/integrations') return json([{ id: 'fixture-source', name: 'Fixture GitLab', type: 'gitlab', enabled: true }])
        if (url.pathname === '/api/v1/admin/repository-catalog/fixture-repo/issue-sync') return json({ enabled: false, startedLabel: '处理中', members: [], writebacks: [] })
        if (url.pathname === '/api/v1/admin/mail-settings') return json(mail)
        if (url.pathname === '/api/v1/admin/account-legal') return json({ operatorName: '', contactEmail: '' })
        if (['/api/v1/admin/mail-deliveries', '/api/v1/admin/account-privacy-requests'].includes(url.pathname)) return json({ items: [] })
        if (url.pathname.endsWith('/delivery-board')) return json({})
        return json([])
      }
      if (url.pathname === '/') {
        const role = users[url.searchParams.get('role')] ? url.searchParams.get('role') : 'admin'
        const seed = `<script>localStorage.setItem('soduwork_hub_admin_token',${JSON.stringify('fixture-' + role)});localStorage.setItem('soduwork_hub_admin_user',${JSON.stringify(JSON.stringify(users[role]))});if(!sessionStorage.getItem('soduwork-hub-screen'))sessionStorage.setItem('soduwork-hub-screen','repositories');</script>`
        res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' })
        res.end(fs.readFileSync(path.join(dist, 'index.html'), 'utf8').replace('<head>', '<head>' + seed))
        return
      }
      const target = path.resolve(dist, '.' + decodeURIComponent(url.pathname))
      if (!target.startsWith(dist + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end(); return }
      res.setHeader('Content-Type', target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : 'image/png')
      res.end(fs.readFileSync(target))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    const isolated = session.fromPartition('admin-entry-' + Date.now())
    isolated.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith(origin + '/') && !details.url.startsWith('data:') }))
    win = new BrowserWindow({ show: false, width: 1480, height: 1120, webPreferences: { session: isolated, offscreen: true, backgroundThrottling: false } })
    win.webContents.on('console-message', event => { if (/Uncaught|React error/.test(event.message)) errors.push(event.message) })
    await win.loadURL(origin)
    await wait('document.querySelectorAll(".rc-row").length === 1', 'repository catalog in real shell')
    assert.ok(await js(`!!${navText('账户与安全')}`), 'Administrator navigation includes account security')
    await js(`(()=>{const button=${navText('账户与安全')};button.scrollIntoView({block:'center'});button.click()})()`)
    await wait('!!document.querySelector(".mail-fields")', 'mail page through sidebar')
    assert.equal(await js('document.querySelector(".app").dataset.screen'), 'account-security')
    assert.ok(await js('document.querySelector(".mail-settings").textContent.includes("填入阿里邮箱配置")'))
    assert.equal(await js('document.querySelector(".page-title h1").textContent.trim()'), '账户与安全')
    await wait(`[...document.querySelectorAll('.mail-legal')].some(card => card.innerText.includes('个人数据处理请求') &&
      card.innerText.includes('查看个人数据导出和账号注销进度。注销清理失败时，可重新处理。'))`, 'privacy request guidance')
    await shot('account-security-desktop')
    checks.push('Built administrator shell exposes Account and security; clicking opens the actual mail settings page')
    await win.loadURL(origin)
    await wait('!!document.querySelector(".mail-fields")', 'restored account page after reload')
    assert.equal(await js('document.querySelector(".app").dataset.screen'), 'account-security')
    checks.push('Reload restores the selected account settings page')
    await js(`(${navText('仓库目录')}).click()`)
    await wait('document.querySelectorAll(".rc-row").length === 1', 'return to repository catalog')
    await js('[...document.querySelectorAll(".rc-row-actions button")].find(e=>e.textContent.trim()==="配置 Issue 同步").click()')
    await wait('!!document.querySelector(".rc-issue-toggle")', 'Issue settings from catalog')
    await shot('issue-sync-desktop')
    checks.push('Built catalog exposes Issue sync configuration and opens the actual settings dialog')
    await win.loadURL(origin + '/#/projects')
    await wait('document.querySelectorAll(".pg-project-row").length === 1', 'project index in the actual shell')
    await js('document.querySelector(".pg-project-actions button").click()')
    await wait('!!document.querySelector(".pg-tabs")', 'project detail')
    await js('[...document.querySelectorAll(".pg-tabs button")].find(e => e.textContent.trim() === "\u81ea\u52a8\u5316\u4ea4\u4ed8").click()')
    await wait('document.querySelectorAll(".pid-check[data-state=ready]").length === 3', 'project delivery readiness')
    const button = text => `[...document.querySelectorAll('.pid-actions button')].find(e => e.textContent.trim() === ${JSON.stringify(text)})`
    await js('document.querySelector(".pid-advanced summary").click()')
    await js('document.querySelector(".pid-participants li button").click()')
    assert.equal(await js(`${button('立即同步 Issue')}.disabled`), true)
    await js('document.querySelector(".pid-participants button[aria-label=可接单成员]").click()')
    await js('[...document.querySelectorAll("[role=option]")].find(e => e.textContent.includes("Fixture member")).click()')
    assert.equal(await js(`${button('立即同步 Issue')}.disabled`), false, 'Restoring the original members unlocks manual synchronization')
    assert.equal(await js('document.querySelectorAll(".pid-check[data-state=ready]").length'), 3)
    const delayedRead = { started: Promise.withResolvers(), release: Promise.withResolvers() }
    holdDeliveryRead = delayedRead
    await js('document.querySelector(".pid-heading button").click()')
    await delayedRead.started.promise
    await js('document.querySelector(".pid-fields button[aria-label=\u6267\u884c\u65b9\u5f0f]").click()')
    await wait('!!document.querySelector("[role=option]")', 'automatic delivery execution options')
    await js('[...document.querySelectorAll("[role=option]")].find(e => e.textContent.trim() === "\u81ea\u52a8\u4ea4\u7ed9 AI").click()')
    assert.equal(await js(`${button('\u7acb\u5373\u540c\u6b65 Issue')}.disabled`), true)
    await js(`${button('\u68c0\u67e5\u5e76\u4fdd\u5b58')}.click()`)
    await wait('!!document.querySelector(".pid-notice")', 'saved project automation')
    assert.deepEqual(deliveryWrites, [{ catalogId: row.id, repoId: 'fixture-project-repo', issueSyncEnabled: true,
      autoRun: true, agentKind: 'codex', bindingId: '', fallbackToOwner: false }])
    const readComplete = Promise.withResolvers()
    isolated.webRequest.onCompleted({ urls: [origin + deliveryPath] }, () => readComplete.resolve())
    delayedRead.release.resolve()
    await readComplete.promise
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    assert.match(await js('document.querySelector(".pid-fields button[aria-label=执行方式]").textContent'), /自动交给 AI/,
      'An older status response cannot undo a successful save')
    const beforeSync = { started: Promise.withResolvers(), release: Promise.withResolvers() }
    holdDeliveryRead = beforeSync
    await js('document.querySelector(".pid-heading button").click()')
    await beforeSync.started.promise
    await js(`${button('\u7acb\u5373\u540c\u6b65 Issue')}.click()`)
    await wait('document.querySelector(".pid-notice")?.textContent.includes("2")', 'project sync result')
    beforeSync.release.resolve()
    await wait('document.querySelector(".pid-panel").textContent.includes("最近同步")', 'status reflects the completed synchronization')
    await shot('project-issue-delivery-desktop')
    checks.push('Project delivery loads readiness, persists automatic dispatch with the selected agent, and runs synchronization after save')
    await js('[...document.querySelectorAll(".pg-tabs button")].find(e => e.textContent.includes("代码仓库")).click()')
    await js('document.querySelector(".pg-repo-head-actions .btn-primary").click()')
    await wait('!!document.querySelector(".pg-catalog-list button")', 'catalog in project mapping dialog')
    await js('document.querySelector(".pg-catalog-list button").click()')
    await wait('!!document.querySelector("#pg-catalog-branches option[value=release]")', 'remote branch listing')
    const workBranch = 'document.querySelector("input[list=pg-catalog-branches]")'
    const targetBranch = 'document.querySelectorAll("input[list=pg-catalog-branches]")[1]'
    const addMapping = '[...document.querySelectorAll("button")].find(e => e.textContent.trim() === "添加到项目")'
    assert.equal(await js(workBranch + '.value'), '', 'A renamed remote default must not be silently submitted')
    assert.equal(await js(targetBranch + '.value'), '')
    assert.equal(await js(addMapping + '.disabled'), true)
    remoteBranches = []
    await js('document.querySelector(".pg-catalog-list button").click()')
    await wait('document.querySelector(".pg-catalog-config").textContent.includes("远端仓库暂无分支")', 'empty remote repository')
    assert.equal(await js(addMapping + '.disabled'), true)
    remoteBranches = null
    await js('document.querySelector(".pg-catalog-list button").click()')
    await wait('!!document.querySelector("#pg-catalog-branches option[value=main]")', 'cached default after a branch lookup failure')
    assert.equal(await js(workBranch + '.value'), 'main')
    assert.equal(await js(addMapping + '.disabled'), false)
    remoteBranches = ['release']
    holdBranchRead = Promise.withResolvers()
    await js('document.querySelector(".pg-catalog-list button").click()')
    await js(`(() => { const input = ${workBranch}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'release'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    assert.equal(await js(addMapping + '.disabled'), true, 'Mapping waits for the selected repository branch list')
    holdBranchRead.resolve()
    await wait('!!document.querySelector("#pg-catalog-branches option[value=release]")', 'branch listing after manual input')
    assert.equal(await js(workBranch + '.value'), 'release')
    await js(addMapping + '.click()')
    await wait('!document.querySelector(".pg-catalog-layout")', 'valid mapping saved')
    assert.deepEqual(mappingWrites.map(({ catalogId, branch, mergeBranch }) => ({ catalogId, branch, mergeBranch })),
      [{ catalogId: row.id, branch: 'release', mergeBranch: 'release' }])
    checks.push('Project catalog rejects the stale cached default and keeps the explicitly selected working and merge branches')
    await js("sessionStorage.setItem('soduwork-hub-screen','account-security')")
    await win.loadURL(origin + '/?role=member')
    await wait('document.querySelector(".app")?.dataset.screen === "overview"', 'unauthorized route fallback')
    assert.equal(await js(`!!${navText('邮件与协议设置')}`), false)
    assert.equal(await js(`!!document.querySelector('.nav-item[href="#/account-security"]')`), false)
    assert.equal(await js('!!document.querySelector(".mail-fields")'), false)
    assert.equal(calls.filter(c => c.role === 'member' && c.path.includes('mail-')).length, 0)
    await js(`(${navText('仓库目录')}).click()`)
    await wait('document.querySelectorAll(".rc-row").length === 1', 'member repository catalog')
    assert.equal(await js('[...document.querySelectorAll(".rc-row-actions button")].some(e=>e.textContent.includes("Issue"))'), false)
    assert.equal(calls.filter(c => c.role === 'member' && c.path.endsWith('/integrations')).length, 0)
    checks.push('Members cannot see or restore account settings or configure Issue sync; catalog remains readable without integrations requests')
    await js("sessionStorage.setItem('soduwork-hub-screen','account-security')")
    await win.loadURL(origin + '/?role=manager')
    await wait('!!document.querySelector(".mail-fields")', 'scoped identity administrator')
    assert.ok(await js(`!!${navText('邮件与协议设置')}`))
    assert.equal(await js('!!document.querySelector(".cap-panel")'), false)
    assert.equal(calls.some(call => call.role === 'manager' && call.path.endsWith('/client-auth-policy')), false)
    checks.push('identity.manage permission grants account settings without exposing login policy')
    await win.loadURL(origin + '/?role=policy#/account-security')
    await wait('!!document.querySelector(".account-settings .cap-actions button")', 'scoped login policy administrator')
    assert.ok(await js(`!!${navText('登录策略')}`))
    assert.equal(await js('!!document.querySelector(".mail-settings")'), false)
    assert.equal(calls.some(call => call.role === 'policy' && /\/(mail-settings|mail-deliveries|account-legal|account-privacy-requests)$/.test(call.path)), false)
    assert.ok(calls.some(call => call.role === 'policy' && call.path.endsWith('/client-auth-policy')))
    checks.push('login policy access alone does not load mail, agreements or privacy requests')
    assert.deepEqual(errors, [])
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: true, checks, errors,
      boundary: 'Built React App, real API client and Chromium with isolated HTTP fixture; no live SMTP, GitLab, GitHub or business database' }, null, 2))
    console.log(JSON.stringify({ ok: true, checks, output }))
    win.destroy(); server.close(); app.exit(0)
  }).catch(error => { console.error(error); win?.destroy(); server?.close(); app.exit(1) })
}
