import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { getLocale, setLocale } from '../src/i18n.js'
import { createComponentHarness } from './helpers/react-harness.mjs'

async function mount(t, pending, bindings) {
  const page = await createComponentHarness(new URL('../src/screens/RepoMap.jsx', import.meta.url), {
    dependencies: {
      '../api.js': { api: { repoMapPending: () => pending, repoBindings: () => bindings, integrations: () => ({ data: [] }) } },
      '../FilterControls.jsx': { FilterInput: 'input' }, './repositories.css': {},
      '../ui.jsx': { useAsync: request => request(), Icon: 'i', Confirm: 'dialog', LiveDot: 'span',
        Loading: 'loading', ErrorState: 'error-state' },
    },
  })
  t.after(() => page.unmount())
  return page
}

test('mapping and pending reads expose their own retry without hiding successful data', async t => {
  let pendingRetries = 0, bindingRetries = 0
  const pending = { data: null, error: new Error('Pending request failed'), reload: () => { pendingRetries++ } }
  const bindings = { data: { items: [{ id: 'bind-1', integrationId: 'source', externalRepo: 'org/example' }] },
    reload: () => { bindingRetries++ } }
  const page = await mount(t, pending, bindings)
  const errors = () => page.nodes(node => node.type === 'error-state')
  const contains = text => page.nodes(node => node.props.children === text).length > 0
  assert.equal(errors()[0]?.props.msg, 'Pending request failed')
  errors()[0].props.onRetry()
  assert.equal(pendingRetries, 1)
  assert.ok(contains('org/example'))
  assert.equal(page.nodes(node => node.props.className === 'empty').length, 0)

  pending.error = null
  pending.data = { items: [], repos: [], total: 0 }
  bindings.error = new Error('Mapping refresh failed')
  page.render({})
  assert.equal(errors()[0]?.props.msg, 'Mapping refresh failed')
  errors()[0].props.onRetry()
  assert.equal(bindingRetries, 1)
  assert.ok(contains('org/example'))
  assert.equal(page.nodes(node => node.props.className === 'empty').length, 1)
})

test('search misses stay distinct from an empty mapping or pending list', async t => {
  const pending = { data: { items: [{ integrationId: 'source', externalRepo: 'org/pending' }], repos: [], total: 1 } }
  const bindings = { data: { items: [{ id: 'bind-1', integrationId: 'source', externalRepo: 'org/configured' }] } }
  const page = await mount(t, pending, bindings)
  const empty = () => page.nodes(node => node.props.className === 'empty').map(node => node.props.children)
  const search = value => page.act(() => page.nodes(node => node.type === 'input')[0].props.onChange({ target: { value } }))
  search('missing')
  assert.deepEqual(empty(), ['当前筛选范围没有匹配记录', '当前筛选范围没有匹配记录'])
  search('configured')
  assert.deepEqual(empty(), ['当前筛选范围没有匹配记录'])
  assert.ok(page.nodes(node => node.props.children === 'org/configured').length)
  search('')
  assert.deepEqual(empty(), [])

  bindings.data = { items: [] }
  page.render({})
  assert.match(empty()[0], /^还没有映射/)
})

test('both mapping lists render the search miss in the selected language', async t => {
  const original = getLocale()
  t.after(() => setLocale(original))
  const pending = { data: { items: [{ integrationId: 'source', externalRepo: 'org/pending' }], repos: [], total: 1 } }
  const bindings = { data: { items: [{ id: 'bound', integrationId: 'source', externalRepo: 'org/configured' }] } }
  const page = await mount(t, pending, bindings)
  page.act(() => page.nodes(node => node.type === 'input')[0].props.onChange({ target: { value: 'missing' } }))
  for (const [locale, text] of [
    ['en-US', 'No records match the current filters.'],
    ['ja-JP', '現在の絞り込み条件に一致するレコードはありません。'],
    ['ko-KR', '현재 필터와 일치하는 항목이 없습니다.'],
  ]) {
    setLocale(locale)
    page.render({})
    const messages = page.nodes(node => node.props.className === 'empty').map(node => node.props.children)
    assert.deepEqual(messages, [text, text], locale)
  }
})
