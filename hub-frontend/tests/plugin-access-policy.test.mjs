import assert from 'node:assert/strict'
import test from 'node:test'
import { createComponentHarness } from './helpers/react-harness.mjs'

const source = new URL('../src/screens/PluginAccessPolicy.jsx', import.meta.url)
const clone = value => structuredClone(value)
const rule = (mode, userIds = [], orgUnitIds = []) => ({ mode, userIds, orgUnitIds })
async function fixture(t, initial) {
  let saved = initial || { use: rule('inherit'), edit: rule('inherit'), updatedAt: 0 }
  const calls = [], pages = []
  const api = {
    pluginAccessPolicy: async () => clone(saved),
    pluginAccessCandidates: async () => ({ items: [{ id: 'employee', name: 'Employee' }], orgUnits: [] }),
    async updatePluginAccessPolicy(id, body) {
      calls.push({ id, body: clone(body) })
      assert.equal(body.expectedUpdatedAt, saved.updatedAt)
      saved = { use: clone(body.use), edit: clone(body.edit), updatedAt: saved.updatedAt + 1 }
      return clone(saved)
    },
  }
  t.after(() => pages.forEach(page => page.unmount()))
  async function open() {
    const page = await createComponentHarness(source, { props: { pluginId: 'plugin' }, dependencies: {
      '../api.js': { api }, '../ui.jsx': { Icon() {}, SelectMenu() {}, toast() {} },
      './plugin-access-policy.css': {},
    } })
    pages.push(page); page.render(); await page.flush(); return page
  }
  return { api, calls, open }
}
const access = (page, kind) => page.nodes(node => node.props.kind === kind)[0]
const saveButton = page => page.nodes(node => node.type === 'button' && node.props.className === 'btn btn-primary')[0]

test('admin grants use and edit independently and reopening reads the saved policy', async t => {
  const f = await fixture(t), page = await f.open()
  access(page, 'use').props.onChange(rule('organization'))
  page.act(() => access(page, 'edit').props.onChange(rule('users', ['employee'])))
  await page.flush()
  await saveButton(page).props.onClick(); await page.flush()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0], { id: 'plugin', body: {
    use: rule('organization'), edit: rule('users', ['employee']), expectedUpdatedAt: 0,
  } })
  assert.equal(saveButton(page).props.disabled, true)
  const reopened = await f.open()
  assert.equal(access(reopened, 'use').props.value.mode, 'organization')
  assert.deepEqual(access(reopened, 'edit').props.value.userIds, ['employee'])
  assert.equal(saveButton(reopened).props.disabled, true)
})

test('admin revokes both rights and the saved response survives reopening', async t => {
  const f = await fixture(t, { use: rule('organization'), edit: rule('organization'), updatedAt: 7 })
  const page = await f.open()
  for (const kind of ['use', 'edit']) access(page, kind).props.onChange(rule('none'))
  await saveButton(page).props.onClick(); await page.flush()
  assert.equal(f.calls[0].body.expectedUpdatedAt, 7)
  const reopened = await f.open()
  for (const kind of ['use', 'edit']) assert.equal(access(reopened, kind).props.value.mode, 'none')
})

test('a rejected admin save keeps the draft and exposes the error', async t => {
  const f = await fixture(t), page = await f.open()
  f.api.updatePluginAccessPolicy = async () => { throw Error('Concurrent update; reload required') }
  access(page, 'use').props.onChange(rule('none'))
  await saveButton(page).props.onClick(); await page.flush()
  assert.equal(access(page, 'use').props.value.mode, 'none')
  assert.equal(saveButton(page).props.disabled, false)
  const alert = page.nodes(node => node.props.role === 'alert')[0]
  assert.match(alert.props.children[0].props.children, /Concurrent update/)
})

test('a failed directory request preserves both drafts and allows retry or a non-targeted policy', async t => {
  const f = await fixture(t)
  const load = f.api.pluginAccessCandidates
  f.api.pluginAccessCandidates = async () => { throw Error('Unavailable') }
  const page = await f.open()
  access(page, 'edit').props.onChange(rule('none'))
  page.act(() => access(page, 'use').props.onChange(rule('users', ['employee'])))
  await page.flush()
  assert.equal(saveButton(page).props.disabled, true)
  assert.equal(access(page, 'use').props.choice, null)
  const alert = page.nodes(node => node.props.role === 'alert')[0]
  f.api.pluginAccessCandidates = load
  page.act(() => page.nodes(node => node.type === 'button', alert)[0].props.onClick())
  await page.flush()
  assert.equal(saveButton(page).props.disabled, false)
  assert.deepEqual(access(page, 'use').props.choice.selected, ['employee'])
  assert.deepEqual(access(page, 'edit').props.value, rule('none'))
  page.act(() => access(page, 'use').props.onChange(rule('users', ['employee', 'unavailable'])))
  assert.deepEqual(access(page, 'use').props.choice.unavailable, ['unavailable'])
  assert.equal(saveButton(page).props.disabled, true)
  page.act(() => access(page, 'use').props.onChange(rule('organization', ['employee', 'unavailable'])))
  assert.equal(saveButton(page).props.disabled, false)
  await saveButton(page).props.onClick()
  assert.deepEqual(f.calls[0].body, { use: rule('organization'), edit: rule('none'), expectedUpdatedAt: 0 })
})

test('directory failures do not prevent a switch to company access, inheritance or denial', async t => {
  const f = await fixture(t, { use: rule('users', ['employee']), edit: rule('org_units', [], ['group']), updatedAt: 4 })
  f.api.pluginAccessCandidates = async () => { throw Error('Unavailable') }
  const page = await f.open()
  await page.flush()
  assert.equal(page.nodes(node => node.props.role === 'alert').length, 1)
  access(page, 'use').props.onChange(rule('organization'))
  assert.equal(saveButton(page).props.disabled, false)
  await saveButton(page).props.onClick()
  assert.deepEqual(f.calls[0].body, {
    use: rule('organization'), edit: rule('org_units', [], ['group']), expectedUpdatedAt: 4,
  })
  for (const mode of ['organization', 'none', 'inherit']) {
    for (const kind of ['use', 'edit']) access(page, kind).props.onChange(rule(mode))
    assert.equal(saveButton(page).props.disabled, false)
    await saveButton(page).props.onClick()
    assert.deepEqual(f.calls.at(-1).body.use, rule(mode))
    assert.deepEqual(f.calls.at(-1).body.edit, rule(mode))
  }
})

test('a departed editor does not block revocation of the separate use permission', async t => {
  const saved = rule('users', ['departed'])
  const f = await fixture(t, { use: rule('organization'), edit: saved, updatedAt: 3 })
  const page = await f.open()
  await page.flush()
  assert.deepEqual(access(page, 'edit').props.choice.unavailable, ['departed'])
  access(page, 'use').props.onChange(rule('none'))
  assert.equal(saveButton(page).props.disabled, false)
  await saveButton(page).props.onClick()
  assert.deepEqual(f.calls[0].body, { use: rule('none'), edit: saved, expectedUpdatedAt: 3 })
})

test('a late save cannot replace the policy or directory of another plugin', async t => {
  const f = await fixture(t)
  const page = await f.open()
  let resolve
  f.api.updatePluginAccessPolicy = () => new Promise(done => { resolve = done })
  access(page, 'use').props.onChange(rule('organization'))
  const completion = saveButton(page).props.onClick()
  f.api.pluginAccessPolicy = async () => ({ use: rule('users', ['other']), edit: rule('none'), updatedAt: 7 })
  f.api.pluginAccessCandidates = async id => ({ items: [{ id: 'other', name: id }], orgUnits: [] })
  page.render({ pluginId: 'other-plugin' })
  await page.flush(); await page.flush()
  resolve({ use: rule('organization'), edit: rule('inherit'), updatedAt: 1 })
  await completion
  assert.deepEqual(access(page, 'use').props.value, rule('users', ['other']))
  assert.equal(access(page, 'use').props.choice.rows[0].name, 'other-plugin')
  assert.deepEqual(access(page, 'edit').props.value, rule('none'))
  assert.equal(saveButton(page).props.disabled, true)
})
