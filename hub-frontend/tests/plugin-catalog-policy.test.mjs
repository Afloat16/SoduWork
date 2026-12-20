import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import * as cover from '../src/screens/plugin-cover.js'
import { createComponentHarness } from './helpers/react-harness.mjs'
import { translateText as tx } from '../src/i18n.js'

const clone = (value) => structuredClone(value)
const categories = [{ key: 'general', name: 'General', description: '', sort: 10, enabled: true, usageCount: 1 }]
const initialPolicy = { category: 'general', installation: 'available', authentication: 'on_use', featured: false, coverUrl: '', sort: 0 }
const textOf = (node) => Array.isArray(node) ? node.map(textOf).join('')
  : React.isValidElement(node) ? textOf(node.props.children)
    : typeof node === 'string' || typeof node === 'number' ? String(node) : ''

async function policyFixture(t, save, policy = initialPolicy) {
  const calls = [], notices = [], changes = []
  const api = {
    pluginCategories: async () => ({ items: clone(categories) }),
    async updatePluginCatalogPolicy(id, body) {
      calls.push({ id, body: clone(body) })
      return save ? save(body) : { ...policy, ...clone(body) }
    },
  }
  const page = await createComponentHarness(new URL('../src/screens/PluginCatalogPolicy.jsx', import.meta.url), {
    exportName: 'PluginCatalogPolicy',
    props: { pluginId: 'catalog-plugin', value: clone(policy), canManage: true,
      capabilities: { mcpServers: ['connector'] }, onChanged: (value) => changes.push(clone(value)) },
    dependencies: { '../api.js': { api },
      '../ui.jsx': { Icon: 'Icon', SelectMenu: 'SelectMenu', toast: (value) => notices.push(value) },
      './PluginCoverPreview.jsx': { PluginCoverEditor: 'PluginCoverEditor' },
      './plugin-cover.js': cover,
      './plugin-catalog-policy.css': {} },
  })
  t.after(() => page.unmount())
  page.render(); await page.flush()
  const installation = () => page.nodes((node) => node.type === 'SelectMenu' &&
    ['available', 'installed_by_default', 'not_available'].includes(node.props.value))[0]
  const submit = () => page.nodes((node) => node.props.className === 'plugin-catalog-save')[0]
  return { page, calls, notices, changes, installation, submit }
}

test('unlisting changes only catalog policy and returns the saved policy to its owner', async (t) => {
  const f = await policyFixture(t)
  assert.equal(f.submit().props.disabled, true)
  f.page.act(() => f.installation().props.onChange({ target: { value: 'not_available' } }))
  const text = textOf(f.page.render())
  assert.ok(text.includes(tx('下架只影响员工目录')))
  assert.ok(text.includes(tx('已配置的需求绑定、历史运行和版本记录不会被删除。')))
  await f.submit().props.onClick(); await f.page.flush()
  const saved = { ...initialPolicy, installation: 'not_available' }
  const { coverUrl, featured, ...patch } = saved
  assert.deepEqual(f.calls, [{ id: 'catalog-plugin', body: patch }])
  assert.deepEqual(f.changes, [saved])
  assert.deepEqual(f.notices, [tx('插件已从员工目录下架；已有需求绑定没有改变')])
  f.page.render({ pluginId: 'catalog-plugin', value: saved, canManage: true,
    capabilities: { mcpServers: ['connector'] }, onChanged: (value) => f.changes.push(value) })
  assert.equal(f.submit().props.disabled, true)
})

test('a rejected catalog save keeps the chosen draft and does not report a saved policy', async (t) => {
  const f = await policyFixture(t, async () => { throw Error('Catalog update rejected') })
  f.page.act(() => f.installation().props.onChange({ target: { value: 'installed_by_default' } }))
  await f.submit().props.onClick(); await f.page.flush()
  assert.equal(f.installation().props.value, 'installed_by_default')
  assert.equal(f.submit().props.disabled, false)
  assert.deepEqual(f.changes, [])
  assert.match(f.notices[0], /Catalog update rejected/)
})

test('a failed legacy preview does not block unrelated installation changes or resubmit the link', async t => {
  const policy = { ...initialPolicy, featured: true, coverUrl: 'https://assets.example/expired.png' }
  const f = await policyFixture(t, null, policy)
  const editor = () => f.page.nodes(node => node.type === 'PluginCoverEditor')[0]
  const failure = { ...cover.initialCover(policy), status: 'error', error: 'Expired' }
  f.page.act(() => editor().props.setCover(failure))
  f.page.act(() => f.installation().props.onChange({ target: { value: 'not_available' } }))
  assert.equal(f.submit().props.disabled, false)
  f.page.act(() => editor().props.setCover({ ...failure, dirty: true }))
  assert.equal(f.submit().props.disabled, true)
  f.page.act(() => editor().props.onReset())
  assert.equal(f.submit().props.disabled, false)
  f.page.act(() => editor().props.setCover(failure))
  await f.submit().props.onClick(); await f.page.flush()
  const { featured, coverUrl, ...fields } = policy
  assert.deepEqual(f.calls[0].body, { ...fields, installation: 'not_available' })
  assert.equal(f.changes[0].featured, true)
  assert.equal(f.changes[0].coverUrl, policy.coverUrl)
})

test('disabling a legacy recommendation does not fetch or clear its artwork', async t => {
  const policy = { ...initialPolicy, featured: true, coverUrl: 'https://assets.example/expired.png' }
  const f = await policyFixture(t, null, policy)
  f.page.act(() => f.page.nodes(node => node.props.role === 'switch')[0].props.onClick())
  assert.equal(f.submit().props.disabled, false)
  await f.submit().props.onClick(); await f.page.flush()
  assert.equal(f.calls[0].body.featured, false)
  assert.equal('coverUrl' in f.calls[0].body, false)
})

test('changing publication preserves an uploaded snapshot and other recommendation placements', async (t) => {
  const policy = { ...initialPolicy, coverImage: 'data:image/webp;base64,dGVzdA==', sidebarRecommended: true }
  const f = await policyFixture(t, null, policy)
  f.page.act(() => f.installation().props.onChange({ target: { value: 'installed_by_default' } }))
  await f.submit().props.onClick(); await f.page.flush()
  const { body } = f.calls[0]
  assert.equal('coverImage' in body || 'coverUrl' in body || 'coverUpload' in body, false)
  assert.equal('sidebarRecommended' in body, false)
  assert.equal(f.changes[0].coverImage, policy.coverImage)
})

test('market placement needs validated artwork and preserves the source on unrelated edits', async (t) => {
  const f = await policyFixture(t)
  const toggle = () => f.page.nodes(node => node.props.role === 'switch')[0]
  const edit = state => f.page.act(() => f.page.nodes(node => node.type === 'PluginCoverEditor')[0].props.setCover(state))
  f.page.act(() => toggle().props.onClick())
  assert.equal(f.submit().props.disabled, true)
  edit({ status: 'error', dirty: true })
  assert.equal(f.submit().props.disabled, true)
  edit({ status: 'ready', dirty: true, upload: 'data:image/png;base64,dGVzdA==' })
  assert.equal(f.submit().props.disabled, false)
  await f.submit().props.onClick(); await f.page.flush()
  assert.equal(f.calls[0].body.coverUpload, 'data:image/png;base64,dGVzdA==')
  assert.equal('coverUrl' in f.calls[0].body, false)
})

test('only canonical or approved, enabled versions can supply recommendation metadata', () => {
  const approved = { trustState: 'approved', enabled: true, manifest: { template: 'app', coverUrl: 'https://assets.example/approved.png' } }
  const pending = { trustState: 'quarantined', enabled: true, manifest: { coverUrl: 'https://assets.example/pending.png' } }
  const plugin = { latestVersion: pending, versions: [pending, { ...pending, trustState: 'revoked' }, { ...pending, trustState: 'approved', enabled: false }, approved] }
  assert.deepEqual(cover.recommendationTarget(plugin), { isApp: true, manifestCover: approved.manifest.coverUrl })
  assert.deepEqual(cover.recommendationTarget({ ...plugin, recommendationKind: 'plugin', recommendationCoverUrl: '' }),
    { isApp: false, manifestCover: '' })
  assert.deepEqual(cover.recommendationTarget({ latestVersion: pending }), { isApp: false, manifestCover: undefined })
})

test('manifest links never override uploaded artwork and clearing a cover is explicit', () => {
  const image = 'data:image/webp;base64,dGVzdA=='
  const link = 'https://assets.example/cover.png'
  const saved = cover.initialCover({ coverImage: image }, link)
  assert.equal(saved.url, '')
  assert.deepEqual(cover.coverPatch(saved), {})
  const legacy = cover.initialCover({}, link)
  assert.equal(cover.canSaveCover(legacy, true), false)
  assert.equal(cover.canSaveCover(legacy, false), true)
  assert.deepEqual(cover.coverPatch({ ...legacy, status: 'ready', validated: true }), { coverUrl: link })
  const validated = { ...legacy, status: 'ready', validated: true, coverDigest: 'current' }
  assert.deepEqual(cover.coverPatch(validated), { coverUrl: link, coverDigest: 'current' })
  assert.deepEqual(cover.coverPatch({ ...validated, upload: image }), { coverUpload: image })
  assert.deepEqual(cover.coverPatch({ ...validated, url: '' }), { coverUrl: '' })
  assert.deepEqual(cover.coverPatch({ ...legacy, dirty: true, coverDigest: 'stale' }), { coverUrl: link })
  assert.deepEqual(cover.coverPatch({ dirty: true, url: '' }), { coverUrl: '' })
})

async function categoryFixture(t, save) {
  const calls = [], changes = []
  const api = {
    pluginCategories: async () => ({ items: clone(categories) }),
    async updatePluginCategories(items) {
      calls.push(clone(items))
      return save ? save(items) : { items: clone(items) }
    },
  }
  const page = await createComponentHarness(new URL('../src/screens/PluginCategoryManager.jsx', import.meta.url), {
    props: { onClose() {}, onSaved: (items) => changes.push(clone(items)) },
    dependencies: { '../api.js': { api }, '../ui.jsx': { Icon: 'Icon', Modal: 'Modal' },
      './plugin-category-manager.css': {} },
  })
  t.after(() => page.unmount())
  page.render(); await page.flush()
  const name = () => page.nodes((node) => node.type === 'input' && node.props['aria-label'] === tx('分类名称'))[0]
  const submit = () => React.Children.toArray(page.nodes((node) => node.type === 'Modal')[0].props.foot.props.children)
    .find((node) => node.props.className === 'btn btn-primary')
  return { page, calls, changes, name, submit }
}

test('category save forwards normalized categories, announces synchronization and resets the draft baseline', async (t) => {
  const f = await categoryFixture(t)
  assert.equal(f.submit().props.disabled, true)
  f.page.act(() => f.name().props.onChange({ target: { value: '  Employee tools  ' } }))
  await f.submit().props.onClick(); await f.page.flush()
  const saved = [{ key: 'general', name: 'Employee tools', description: '', sort: 10, enabled: true }]
  assert.deepEqual(f.calls, [saved])
  assert.deepEqual(f.changes, [saved])
  assert.equal(f.name().props.value, 'Employee tools')
  assert.equal(f.submit().props.disabled, true)
  const status = f.page.nodes((node) => node.props.role === 'status')[0]
  assert.ok(textOf(status).includes(tx('分类已保存，客户端目录会自动同步。')))
})

test('a rejected category save keeps the draft and allows retry without a success callback', async (t) => {
  const f = await categoryFixture(t, async () => { throw Error('Categories update rejected') })
  f.page.act(() => f.name().props.onChange({ target: { value: 'Unsaved name' } }))
  await f.submit().props.onClick(); await f.page.flush()
  assert.equal(f.name().props.value, 'Unsaved name')
  assert.equal(f.submit().props.disabled, false)
  assert.deepEqual(f.changes, [])
  assert.ok(textOf(f.page.nodes((node) => node.props.role === 'alert')[0]).includes('Categories update rejected'))
  assert.equal(f.page.nodes((node) => node.props.role === 'status').length, 0)
})
