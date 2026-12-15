import assert from 'node:assert/strict'
import test from 'node:test'
import { createComponentHarness } from './helpers/react-harness.mjs'
import * as appearance from '../src/client-appearance.js'

test('execution network opens employee devices on every visit, regardless of the previous tab', async (t) => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const saved = new Map([['soduwork-execution-tab', 'runners']])
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, String(value)),
  } })
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'sessionStorage', previousStorage)
    else delete globalThis.sessionStorage
  })
  const mount = () => createComponentHarness(new URL('../src/screens/Clients.jsx', import.meta.url), {
    dependencies: {
      '../client-appearance.js': appearance,
      '../api.js': { api: {}, can: () => true },
      '../FilterControls.jsx': { FilterInput: 'FilterInput', FilterSelect: 'FilterSelect' },
      '../ListPager.jsx': 'ListPager',
      '../ui.jsx': { Icon: 'Icon' },
      './RunnerBoard.jsx': 'RunnerBoard',
      './ClientAccessPolicy.jsx': 'ClientAccessPolicy',
      './MailSettings.jsx': 'MailSettings',
      './client-updates.css': {}, './execution-network.css': {},
    },
  })
  const tabs = page => page.nodes(node => node.props.role === 'tab')
  for (const alternate of [1, 2]) {
    const page = await mount()
    t.after(() => page.unmount())
    assert.equal(tabs(page)[0].props['aria-selected'], true, 'the first tab is selected on entry')
    page.act(() => tabs(page)[alternate].props.onClick())
    assert.equal(tabs(page)[alternate].props['aria-selected'], true, 'manual tab switching still works')
    page.render({})
    assert.equal(tabs(page)[alternate].props['aria-selected'], true, 'normal rerenders keep the current tab')
    page.unmount()

    // Simulate a fresh visit/refresh, including values left by an older version.
    saved.set('soduwork-execution-tab', alternate === 1 ? 'runners' : 'access')
    const reopened = await mount()
    t.after(() => reopened.unmount())
    assert.equal(tabs(reopened)[0].props['aria-selected'], true, 'reopening returns to employee devices')
    reopened.unmount()
  }
})

test('runner installation OS dropdown selects the matching generated command', async (t) => {
  const page = await createComponentHarness(new URL('../src/screens/RunnerBoard.jsx', import.meta.url), {
    exportName: 'EnrollPanel', privateExports: ['EnrollPanel'],
    props: { organizations: [{ id: 'fixture-org', name: 'Fixture organization' }], onClose() {} },
    dependencies: {
      '../api.js': { api: { enrollRunner: async () => ({ runnerId: 'fixture-runner', key: 'fixture-key', commands: { windows: 'windows-fixture-command', linux: 'linux-fixture-command' }, tags: [] }) } },
      '../ui.jsx': { Icon: 'Icon', SelectMenu: 'SelectMenu', toast() {} },
      '../FilterControls.jsx': { FilterInput: 'FilterInput', FilterSelect: 'FilterSelect' },
      '../ListPager.jsx': 'ListPager', './runner-board.css': {},
      './CloudRunnerManagement.jsx': 'CloudRunnerManagement',
    },
  })
  t.after(() => page.unmount())
  await page.nodes(node => node.type === 'button' && node.props.className === 'btn btn-primary')[0].props.onClick()
  await page.flush()
  const command = () => page.nodes(node => node.type === 'code').map(node => node.props.children)
  assert.ok(command().includes('windows-fixture-command'))
  const osSelect = () => page.nodes(node => node.type === 'SelectMenu' && ['windows', 'linux'].includes(node.props.value))[0]
  page.act(() => osSelect().props.onChange({ target: { value: 'linux' } }))
  assert.ok(command().includes('linux-fixture-command'))
  page.act(() => osSelect().props.onChange({ target: { value: 'windows' } }))
  assert.ok(command().includes('windows-fixture-command'))
})

test('employee device sort and export use the same filtered inventory across pages', async (t) => {
  const requests = []
  const downloads = []
  const api = {
    async clientsPage(query) {
      requests.push(query)
      if (query.sortBy === 'owner') throw new Error('Inventory unavailable')
      const id = query.sortBy ? 'from-another-page' : 'initial-device'
      return { items: [{ id }], total: 30, counts: { all: 30 } }
    },
    async exportClients(filters) { downloads.push(filters) },
  }
  const page = await createComponentHarness(new URL('../src/screens/Clients.jsx', import.meta.url), {
    exportName: 'DeviceFleet', privateExports: ['DeviceFleet'],
    dependencies: {
      '../client-appearance.js': appearance,
      '../api.js': { api, can: () => true },
      '../FilterControls.jsx': { FilterInput: 'FilterInput', FilterSelect: 'FilterSelect' },
      '../ListPager.jsx': 'ListPager',
      '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', toast() {}, Confirm: 'Confirm', SelectMenu: 'SelectMenu' },
      './RunnerBoard.jsx': 'RunnerBoard', './ClientAccessPolicy.jsx': 'ClientAccessPolicy',
      './MailSettings.jsx': 'MailSettings', './client-updates.css': {}, './execution-network.css': {},
    },
  })
  t.after(() => page.unmount())
  await page.flush()

  const columns = () => page.nodes(node => node.type === 'th')
  const headers = () => page.nodes(node => node.type === 'button' && /en-th-sort/.test(node.props.className))
  assert.equal(headers().length, 6)
  assert.ok(columns().every(th => th.props['aria-sort'] === undefined))

  const stateFilter = page.nodes(node => node.type === 'FilterSelect')[0]
  page.act(() => stateFilter.props.onChange({ target: { value: 'offline' } }))
  const pager = page.nodes(node => node.type?.name === 'Pager')[0]
  page.act(() => pager.props.onChange(2))
  await page.flush()
  assert.equal(requests.at(-1).page, 2)

  page.act(() => headers()[5].props.onClick())
  await page.flush()
  const filters = { state: 'offline', form: 'all', q: '', sortBy: 'lastSeen', sortDir: 'desc' }
  assert.deepEqual(requests.at(-1), { ...filters, page: 1, pageSize: 25 })
  assert.equal(columns()[5].props['aria-sort'], 'descending')
  assert.ok(page.nodes(node => node.props.title === 'from-another-page').length)

  const exportButton = page.nodes(node => node.type === 'button' && /en-export-btn/.test(node.props.className))[0]
  assert.equal(exportButton.props.disabled, false)
  await exportButton.props.onClick()
  assert.deepEqual(downloads, [filters])

  assert.ok(page.nodes(node => node.type === 'option' && node.props.value === 'history').length)
  page.act(() => stateFilter.props.onChange({ target: { value: 'history' } }))
  await page.flush()
  assert.deepEqual(requests.at(-1), { ...filters, state: 'history', page: 1, pageSize: 25 })
  await page.nodes(node => node.type === 'button' && /en-export-btn/.test(node.props.className))[0].props.onClick()
  assert.deepEqual(downloads.at(-1), { ...filters, state: 'history' })

  page.act(() => headers()[5].props.onClick())
  await page.flush()
  assert.equal(columns()[5].props['aria-sort'], 'ascending')
  assert.equal(requests.at(-1).sortDir, 'asc')
  page.act(() => headers()[0].props.onClick())
  await page.flush()
  assert.equal(columns()[5].props['aria-sort'], undefined)
  assert.equal(columns()[0].props['aria-sort'], 'ascending')
  assert.equal(requests.at(-1).sortBy, 'name')

  page.act(() => headers()[1].props.onClick())
  await page.flush()
  assert.equal(columns()[0].props['aria-sort'], 'ascending', 'a failed refresh keeps the displayed order')
  assert.equal(columns()[1].props['aria-sort'], undefined)
  assert.ok(page.nodes(node => node.props.role === 'alert').length)
  assert.ok(page.nodes(node => /en-export-btn/.test(node.props.className))[0].props.disabled)
})
