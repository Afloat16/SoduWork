import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createComponentHarness } from './helpers/react-harness.mjs'

test('department, role and self-registration controls stay locked during a policy save', async t => {
  const initial = { allowSelfRegistration: true, defaultOrgId: 'dept-a', defaultRoleId: 'member' }
  const writes = []
  let complete
  const page = await createComponentHarness(new URL('../src/screens/ClientAccessPolicy.jsx', import.meta.url), {
    dependencies: {
      '../api.js': { api: {
        clientAuthPolicy: async () => initial,
        orgs: async () => [{ id: 'dept-a', name: 'Team A' }, { id: 'dept-b', name: 'Team B' }],
        roleOptions: async () => [{ id: 'member', name: 'Member' }],
        saveClientAuthPolicy: body => new Promise(resolve => { writes.push(body); complete = resolve }),
      } },
      '../ui.jsx': { Icon: 'i', SelectMenu: 'select', toast() {} },
      './client-access-policy.css': {},
    },
  })
  t.after(() => page.unmount())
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
