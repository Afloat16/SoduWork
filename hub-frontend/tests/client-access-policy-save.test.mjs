import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createComponentHarness } from './helpers/react-harness.mjs'

async function mountPolicy(t, clientAuthPolicy, saveClientAuthPolicy) {
  const page = await createComponentHarness(new URL('../src/screens/ClientAccessPolicy.jsx', import.meta.url), {
    dependencies: {
      '../api.js': { api: {
        clientAuthPolicy,
        orgs: async () => [{ id: 'dept-a', name: 'Team A' }, { id: 'dept-b', name: 'Team B' }],
        roleOptions: async () => [{ id: 'member', name: 'Member' }],
        saveClientAuthPolicy,
      } },
      '../ui.jsx': { Icon: 'i', SelectMenu: 'select', toast() {} },
      './client-access-policy.css': {},
    },
  })
  t.after(() => page.unmount())
  return page
}

test('login summaries reflect the loaded policy, draft and saved response without another switch', async t => {
  const policy = { allowSelfRegistration: false, defaultOrgId: 'dept-a', defaultRoleId: 'member' }
  const writes = []
  let reads = 0
  const page = await mountPolicy(t, async () => {
    if (++reads === 1) throw Error('Unavailable')
    return policy
  }, async body => {
    writes.push(body)
    if (writes.length === 1) throw Error('Save failed')
    return policy
  })
  const summary = () => page.nodes(n => n.props.className?.split(' ').includes('cap-login-summary'))
  const button = label => page.nodes(n => n.type === 'button' && n.props.children.includes?.(label))[0]
  const check = enabled => {
    assert.equal(summary().length, 1)
    const rows = page.nodes(n => n.type === 'article', summary())
    assert.deepEqual(rows.map(row => page.nodes(n => n.type === 'small' || n.type === 'b', row).map(n => n.props.children)), [
      ['首次使用', enabled ? '允许自助注册' : '仅已有账号'],
      ['登录保持', '可信设备自动续登'],
    ])
    const markup = renderToStaticMarkup(page.render())
    assert.equal(markup.match(/role="switch"/g)?.length, 1)
    assert.ok(markup.includes('aria-checked="' + enabled + '"'))
  }

  page.render()
  assert.equal(summary().length, 0, 'loading must not imply registration is enabled')
  await page.flush()
  assert.equal(summary().length, 0, 'load failure must not show default policy values')
  await button('重试').props.onClick()
  check(false)
  const toggle = page.nodes(n => n.type.name === 'Switch')[0]
  page.act(() => toggle.props.onChange(true))
  check(true)
  assert.deepEqual(writes, [])
  await button('保存策略').props.onClick()
  check(true)
  await button('保存策略').props.onClick()
  check(false)
  const expected = { ...policy, allowSelfRegistration: true }
  assert.deepEqual(writes, [expected, expected])
})

test('department, role and self-registration controls stay locked during a policy save', async t => {
  const initial = { allowSelfRegistration: true, defaultOrgId: 'dept-a', defaultRoleId: 'member' }
  const writes = []
  let complete
  const page = await mountPolicy(t, async () => initial, body => new Promise(resolve => { writes.push(body); complete = resolve }))
  const selects = () => page.nodes(node => node.type === 'select')
  const submit = () => page.nodes(node => node.type === 'button' && node.props.children.includes?.('保存策略'))[0]
  page.render()
  await page.flush()
  page.act(() => selects()[0].props.onChange({ target: { value: 'dept-b' } }))
  const save = submit().props.onClick()

  assert.deepEqual(writes, [{ ...initial, defaultOrgId: 'dept-b' }])
  assert.ok(selects().every(node => node.props.disabled))
  assert.match(renderToStaticMarkup(page.render()), /<button[^>]+role="switch"[^>]+disabled=""/)
  complete(writes[0])
  await save

  assert.ok(selects().every(node => !node.props.disabled))
  assert.match(renderToStaticMarkup(page.render()), /<button[^>]+role="switch"/)
  assert.doesNotMatch(renderToStaticMarkup(page.render()), /<button[^>]+role="switch"[^>]+disabled=""/)
  assert.equal(selects()[0].props.value, 'dept-b')
})
