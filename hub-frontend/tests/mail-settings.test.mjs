import assert from 'node:assert/strict'
import test from 'node:test'
import { createComponentHarness } from './helpers/react-harness.mjs'
import { setLocale } from '../src/i18n.js'

async function fixture(overrides = {}) {
  setLocale('zh-CN')
  const calls = [], notices = []
  const settings = { enabled: true, host: 'smtp.126.com', port: 465, security: 'ssl', username: 'sender@126.com', senderAddress: '', senderName: 'SoduWork', ready: true, passwordConfigured: true }
  const page = await createComponentHarness(new URL('../src/screens/MailSettings.jsx', import.meta.url), { dependencies: {
    '../api.js': { api: {
      mailSettings: async () => settings,
      accountPrivacyRequests: async () => ({ items: [] }),
      retryAccountPrivacyRequest: async id => { calls.push(['retry', id]); return { ok: true } },
      accountLegal: async () => ({ operatorName: '', contactEmail: '' }),
      mailDeliveries: async () => ({ items: [] }),
      saveMailSettings: async body => { calls.push(['save', body]); return settings },
      testMailSettings: async recipient => { calls.push(['test', recipient]); return { queued: true } },
      saveAccountLegal: async body => { calls.push(['legal', body]); return body },
      ...overrides,
    } },
    '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', SelectMenu: 'SelectMenu', toast: message => notices.push(message) },
    './mail-settings.css': {},
  } })
  page.render(); await page.flush()
  const button = text => page.nodes(node => node.type === 'button' && node.props.children === text)[0]
  const submit = id => page.act(() => page.nodes(node => node.props.id === id)[0].props.onSubmit({ preventDefault() {} }))
  return { ...page, calls, notices, button, submit }
}

test('saved authorization stays write-only and blank preserves it on save', async () => {
  const page = await fixture()
  assert.equal(page.nodes(node => node.type === 'input' && node.props.type === 'password')[0].props.value, '')
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls[0][1].password, '')
  assert.equal('passwordConfigured' in page.calls[0][1], false)
  assert.equal('ready' in page.calls[0][1], false)
  assert.equal('currentPassword' in page.calls[0][1], false)
  page.unmount()
})

test('administrator confirmation can be cancelled and retried without losing the SMTP draft', async () => {
  const attempts = []
  const page = await fixture({ saveMailSettings: async body => {
    attempts.push(body)
    if (!body.currentPassword) throw Object.assign(Error('required'), { status: 403, code: 'MAIL_REAUTH_REQUIRED' })
    if (body.currentPassword === 'incorrect fixture') throw Object.assign(Error('failed'), { status: 403, code: 'MAIL_REAUTH_FAILED' })
    if (attempts.length === 4) throw Error('Temporary save error')
    return { host: body.host, ready: true, securityAlert: { status: 'sent' } }
  } })
  const prompt = () => page.nodes(node => node.type === 'Modal')[0]
  const proof = async value => {
    const input = { value, focus() {} }
    page.act(() => page.nodes(node => node.props.id === 'mail-reauth')[0].props.onSubmit({
      preventDefault() {}, currentTarget: { elements: { currentPassword: input } },
    }))
    assert.equal(input.value, '')
    await page.flush()
  }
  page.act(() => page.button('填入阿里邮箱配置').props.onClick())
  const smtp = page.nodes(node => node.props.autoComplete === 'new-password')[0]
  page.act(() => smtp.props.onChange({ target: { value: 'smtp fixture' } }))
  page.submit('mail-transport'); await page.flush()
  assert.ok(prompt())
  assert.equal(attempts[0].currentPassword, undefined)
  page.act(() => prompt().props.onClose())
  assert.equal(prompt(), undefined)
  assert.equal(attempts.length, 1)
  page.submit('mail-transport'); await page.flush()
  await proof('incorrect fixture')
  assert.equal(page.nodes(node => node.props.id === 'mail-reauth-error')[0].props.children, '管理员登录密码有误，请重新输入。')
  await proof('administrator fixture')
  assert.equal(page.nodes(node => node.props.id === 'mail-reauth-error')[0].props.children, 'Temporary save error')
  assert.deepEqual(page.notices, [])
  await proof('administrator fixture')
  assert.equal(prompt(), undefined)
  assert.equal(attempts.at(-1).host, 'smtp.qiye.aliyun.com')
  assert.equal(attempts.at(-1).password, 'smtp fixture')
  assert.equal(attempts.at(-1).currentPassword, 'administrator fixture')
  assert.deepEqual(page.notices, ['邮件配置已保存'])
  assert.equal(page.nodes(node => node.props.role === 'alert').length, 0)
  page.unmount()
})

for (const status of ['unconfigured', 'failed']) test('saved mail settings explain security alert status ' + status, async () => {
  const page = await fixture({ saveMailSettings: async body => ({ ...body, securityAlert: { status } }) })
  page.submit('mail-transport'); await page.flush()
  const alert = page.nodes(node => node.props.role === 'alert')[0].props.children
  assert.match(alert, /邮件配置已保存/)
  assert.match(alert, /系统集成 → 告警通道/)
  assert.equal(page.notices.length, 1)
  page.unmount()
})

test('a permission denial does not prompt for an administrator password', async () => {
  const page = await fixture({ saveMailSettings: async () => { throw Object.assign(Error('Forbidden'), { status: 403 }) } })
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.nodes(node => node.type === 'Modal').length, 0)
  assert.equal(page.nodes(node => node.props.role === 'alert')[0].props.children, 'Forbidden')
  assert.deepEqual(page.notices, [])
  page.unmount()
})

test('test mail uses the explicitly entered recipient and reports queued rather than received', async () => {
  const page = await fixture()
  assert.equal(page.nodes(n => n.props.placeholder === '输入接收测试邮件的地址')[0].props.required, true)
  const input = page.nodes(node => node.type === 'input' && node.props.placeholder === '输入接收测试邮件的地址')[0]
  page.act(() => input.props.onChange({ target: { value: 'receiver@example.com' } }))
  page.submit('mail-test'); await page.flush()
  assert.deepEqual(page.calls, [['test', 'receiver@example.com']])
  assert.ok(page.notices.some(text => text.includes('已排队')))
  page.unmount()
})

test('disabled or unconfigured service cannot pretend to send test mail', async () => {
  const page = await fixture({ mailSettings: async () => ({ ready: false }) })
  const input = page.nodes(node => node.type === 'input' && node.props.placeholder === '输入接收测试邮件的地址')[0]
  page.act(() => input.props.onChange({ target: { value: 'receiver@example.com' } }))
  assert.equal(page.button('发送测试邮件').props.disabled, true)
  assert.equal(page.calls.length, 0)
  page.unmount()
})

test('126 preset only changes transport and retains operator input', async () => {
  const page = await fixture()
  const password = page.nodes(node => node.type === 'input' && node.props.type === 'password')[0]
  page.act(() => password.props.onChange({ target: { value: 'typed-authorization' } }))
  page.act(() => page.button('填入 126 邮箱配置').props.onClick())
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls[0][1].host, 'smtp.126.com')
  assert.equal(page.calls[0][1].port, 465)
  assert.equal(page.calls[0][1].password, 'typed-authorization')
  assert.equal(page.calls[0][1].username, 'sender@126.com')
  page.unmount()
})

test('operator fields start empty and cannot save fictitious defaults', async () => {
  const page = await fixture()
  assert.equal(page.nodes(node => node.type === 'input' && node.props.maxLength === '120')[0].props.required, true)
  const operator = page.nodes(node => node.type === 'input' && node.props.maxLength === '120')[0]
  assert.ok(operator, 'operator input must enforce the API limit of 120 characters')
  page.act(() => operator.props.onChange({ target: { value: '测试运营主体' } }))
  const inputs = page.nodes(node => node.type === 'input' && node.props.type === 'email')
  page.act(() => inputs.at(-1).props.onChange({ target: { value: 'privacy@example.com' } }))
  page.submit('mail-legal'); await page.flush()
  assert.deepEqual(page.calls, [['legal', { operatorName: '测试运营主体', contactEmail: 'privacy@example.com' }]])
  page.unmount()
})

test('legacy operator settings honor the server edit capability', async () => {
  const page = await fixture({ accountLegal: async () => ({ operatorName: 'Published operator', contactEmail: 'privacy@example.test', canEdit: false }) })
  assert.equal(page.button('保存运营信息').props.disabled, true)
  assert.equal(page.nodes(node => node.type === 'input' && node.props.maxLength === '120')[0].props.disabled, true)
  page.submit('mail-legal'); await page.flush()
  assert.deepEqual(page.calls, [])
  page.unmount()
})

test('unmount while initial settings load is pending cannot update a closed screen', async () => {
  let resolve
  const page = await fixture({ mailSettings: () => new Promise(yes => { resolve = yes }) })
  page.unmount(); resolve({ ready: false }); await new Promise(yes => setImmediate(yes))
})

test('failed deletion can retry while export and completed requests cannot', async () => {
  const page = await fixture({ accountPrivacyRequests: async () => ({ items: [
    { id: 'delete-failed', kind: 'deletion', status: 'failed' },
    { id: 'export-failed', kind: 'export', status: 'failed' },
    { id: 'delete-done', kind: 'deletion', status: 'completed' },
  ] }) })
  assert.equal(page.nodes(node => node.type === 'button' && node.props.children === '重新处理').length, 1)
  page.act(() => page.button('重新处理').props.onClick()); await page.flush()
  assert.deepEqual(page.calls, [['retry', 'delete-failed']]); page.unmount()
})

test('successful empty privacy read shows the empty state', async () => {
  const page = await fixture()
  assert.equal(page.nodes(node => node.props.children === '\u6682\u65e0\u4e2a\u4eba\u6570\u636e\u5904\u7406\u8bf7\u6c42').length, 1)
  page.unmount()
})
test('privacy read failure hides the empty state while keeping refresh available', async () => {
  const page = await fixture({ accountPrivacyRequests: async () => { throw Error('temporary privacy read failure') } })
  const empty = '\u6682\u65e0\u4e2a\u4eba\u6570\u636e\u5904\u7406\u8bf7\u6c42'
  assert.equal(page.nodes(node => node.props.children === empty).length, 0)
  assert.equal(page.nodes(node => node.props.role === 'alert' && node.props.children === 'temporary privacy read failure').length, 1)
  assert.equal(page.button('\u5237\u65b0\u5904\u7406\u72b6\u6001').props.disabled, false)
  page.unmount()
})

test('privacy refresh 403 clears protected records and retry controls', async () => {
  let reads = 0
  const page = await fixture({ accountPrivacyRequests: async () => {
    if (++reads === 1) return { items: [{ id: 'delete-failed', kind: 'deletion', status: 'failed' }] }
    throw Object.assign(Error('Denied'), { status: 403 })
  } })
  assert.equal(page.button('\u91cd\u65b0\u5904\u7406').props.children, '\u91cd\u65b0\u5904\u7406')
  page.act(() => page.button('\u5237\u65b0\u5904\u7406\u72b6\u6001').props.onClick()); await page.flush()
  assert.equal(page.nodes(node => node.props.children === '\u8d26\u53f7\u6ce8\u9500').length, 0)
  assert.equal(page.nodes(node => node.props.children === '\u91cd\u65b0\u5904\u7406').length, 0)
  assert.equal(page.nodes(node => node.props.role === 'alert' && node.props.children === 'Denied').length, 1)
  page.unmount()
})

test('accepted privacy retry hides stale failure when the follow-up read fails', async () => {
  let reads = 0
  const calls = []
  const page = await fixture({
    accountPrivacyRequests: async () => {
      if (++reads === 1) return { items: [{ id: 'delete-failed', kind: 'deletion', status: 'failed' }] }
      throw Error('read after retry failed')
    },
    retryAccountPrivacyRequest: async id => { calls.push(id); return { id, status: 'queued' } },
  })
  page.act(() => page.button('\u91cd\u65b0\u5904\u7406').props.onClick()); await page.flush()
  assert.deepEqual(calls, ['delete-failed'])
  assert.equal(page.nodes(node => node.props.children === '\u8d26\u53f7\u6ce8\u9500').length, 0)
  assert.equal(page.nodes(node => node.props.children === '\u91cd\u65b0\u5904\u7406').length, 0)
  assert.equal(page.nodes(node => node.props.role === 'alert' && node.props.children === 'read after retry failed').length, 1)
  page.unmount()
})
test('403 from super-only privacy jobs hides that area and does not block SMTP setup', async () => {
  const page = await fixture({ accountPrivacyRequests: async () => { throw Object.assign(Error('Denied'), { status: 403 }) } })
  assert.equal(page.nodes(node => node.type === 'button' && node.props.children === '刷新处理状态').length, 0)
  assert.ok(page.button('保存配置')); page.unmount()
})

for (const dependency of ['accountLegal', 'mailDeliveries']) test(dependency + ' failure preserves loaded SMTP configuration', async () => {
  const page = await fixture({ [dependency]: async () => { throw Error('temporary auxiliary read failure') } })
  const sender = page.nodes(node => node.type === 'input' && node.props.placeholder === 'name@example.com')[0]
  assert.equal(sender.props.value, 'sender@126.com')
  assert.equal(page.button('保存配置').props.disabled, false)
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls[0][1].username, 'sender@126.com')
  assert.equal(page.calls[0][1].enabled, true)
  assert.equal(page.calls[0][1].password, '')
  page.unmount()
})

test('pending delivery history does not block loading or saving SMTP settings', async () => {
  let resolveHistory
  const page = await fixture({ mailDeliveries: () => new Promise(resolve => { resolveHistory = resolve }) })
  assert.equal(page.button('保存配置').props.disabled, false)
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls[0][1].username, 'sender@126.com')
  page.unmount(); resolveHistory({ items: [] }); await new Promise(resolve => setImmediate(resolve))
})

test('failed SMTP settings read blocks mutation until an explicit successful retry', async () => {
  let attempts = 0
  const page = await fixture({ mailSettings: async () => {
    if (++attempts === 1) throw Error('temporary SMTP settings read failure')
    return { enabled: true, username: 'recovered@126.com', ready: true, passwordConfigured: true }
  } })
  assert.equal(page.button('保存配置').props.disabled, true)
  assert.equal(page.button('填入 126 邮箱配置').props.disabled, true)
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls.length, 0, 'the handler also rejects saving unknown server configuration')
  page.act(() => page.button('重试').props.onClick()); await page.flush()
  assert.equal(page.button('保存配置').props.disabled, false)
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls[0][1].username, 'recovered@126.com')
  assert.equal(page.calls[0][1].enabled, true)
  page.unmount()
})

test('successful test submission remains acknowledged when refreshing its history fails', async () => {
  let historyReads = 0
  const page = await fixture({ mailDeliveries: async () => {
    if (++historyReads > 1) throw Error('history temporarily unavailable')
    return { items: [] }
  } })
  const input = page.nodes(node => node.type === 'input' && node.props.placeholder === '输入接收测试邮件的地址')[0]
  page.act(() => input.props.onChange({ target: { value: 'receiver@example.com' } }))
  page.submit('mail-test'); await page.flush()
  assert.deepEqual(page.calls, [['test', 'receiver@example.com']])
  assert.ok(page.notices.some(text => text.includes('已排队')))
  assert.equal(page.nodes(node => node.props.role === 'alert' && node.props.children === 'history temporarily unavailable').length, 1)
  page.unmount()
})

test('pending operator information stays read-only while SMTP is editable', async () => {
  let resolveLegal
  const page = await fixture({ accountLegal: () => new Promise(resolve => { resolveLegal = resolve }) })
  const input = () => page.nodes(node => node.type === 'input' && node.props.maxLength === '120')[0]
  assert.equal(input().props.disabled, true)
  assert.equal(page.button('保存配置').props.disabled, false)
  resolveLegal({ operatorName: 'Loaded operator', contactEmail: 'operator@example.test' }); await page.flush()
  assert.equal(input().props.value, 'Loaded operator')
  assert.equal(input().props.disabled, false)
  page.unmount()
})

test('late initial history cannot replace a newer explicit refresh', async () => {
  let resolveInitial, reads = 0
  const page = await fixture({ mailDeliveries: () => ++reads === 1 ? new Promise(resolve => { resolveInitial = resolve })
    : Promise.resolve({ items: [{ id: 'new', recipient: 'new@example.test', state: 'sent' }] }) })
  page.act(() => page.button('刷新').props.onClick()); await page.flush()
  resolveInitial({ items: [{ id: 'old', recipient: 'old@example.test', state: 'failed' }] }); await page.flush()
  assert.equal(page.nodes(node => node.type === 'b' && node.props.children === 'new@example.test').length, 1)
  assert.equal(page.nodes(node => node.type === 'b' && node.props.children === 'old@example.test').length, 0)
  page.unmount()
})


test('Ali enterprise preset preserves the sender and authorization while changing only transport', async () => {
  const page = await fixture()
  const password = page.nodes(node => node.type === 'input' && node.props.type === 'password')[0]
  page.act(() => password.props.onChange({ target: { value: 'typed-authorization' } }))
  assert.ok(page.button('填入阿里邮箱配置'))
  page.act(() => page.button('填入阿里邮箱配置').props.onClick())
  page.submit('mail-transport'); await page.flush()
  assert.equal(page.calls[0][1].host, 'smtp.qiye.aliyun.com')
  assert.equal(page.calls[0][1].port, 465)
  assert.equal(page.calls[0][1].security, 'ssl')
  assert.equal(page.calls[0][1].username, 'sender@126.com')
  assert.equal(page.calls[0][1].password, 'typed-authorization')
  page.unmount()
})
