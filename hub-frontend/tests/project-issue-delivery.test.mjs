import assert from 'node:assert/strict'
import test from 'node:test'
import { createComponentHarness } from './helpers/react-harness.mjs'
import { setLocale } from '../src/i18n.js'

const source = new URL('../src/screens/ProjectIssueDelivery.jsx', import.meta.url)
const settings = {
  catalogId: 'fixture-repository',
  repoId: 'project-repository',
  issueSync: { enabled: true },
  autoRun: true,
  agentKind: 'codex',
  checks: { sync: { state: 'ready' } },
}

const button = (page, text) => page.nodes((node) => node.type === 'button' && node.props.children === text)[0]

test('repository search hides obsolete choices during loading and after failure, preserving the selected branch', async t => {
  setLocale('zh-CN')
  const changes = []
  const page = await createComponentHarness(source, {
    exportName: 'RepositoryPicker', privateExports: ['RepositoryPicker'],
    props: { draft: settings, settings, onChange: next => changes.push(next) },
    dependencies: {
      '../api.js': { api: { async repositoryCatalog(_, keyword) {
        if (keyword === 'error') throw new Error('Catalog offline')
        return { items: [{ id: settings.catalogId, name: 'Current' }, { id: 'other', name: 'Other' }] }
      } } },
      '../ui.jsx': { SelectMenu: 'select' }, './project-issue-delivery.css': {},
    },
  })
  t.after(page.unmount)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const select = () => page.nodes(node => node.type === 'select')[0].props
  const options = () => page.nodes(node => node.type === 'option').map(node => node.props.value)
  page.render()
  t.mock.timers.tick(1)
  await page.flush()
  assert.deepEqual(options(), ['', settings.catalogId, 'other'])
  page.act(() => page.nodes(node => node.type === 'input')[0].props.onChange({ target: { value: 'error' } }))
  assert.equal(select().disabled, true)
  assert.deepEqual(options(), ['', settings.catalogId])
  t.mock.timers.tick(250)
  await page.flush()
  assert.ok(page.nodes(node => node.props.role === 'alert').length)
  assert.deepEqual(options(), ['', settings.catalogId])
  select().onChange({ target: { value: 'other' } })
  select().onChange({ target: { value: settings.catalogId } })
  assert.deepEqual(changes, [], 'neither the stale entry nor the current one may reset the branch or enable sync')
})

test('external project mapping keeps the unsaved choice and surfaces a failed write for retry', async t => {
  setLocale('zh-CN')
  const calls = []
  const page = await createComponentHarness(new URL('../src/screens/Projects.jsx', import.meta.url), {
    exportName: 'AiProjectLink', privateExports: ['AiProjectLink'],
    props: { onSaved: async value => { calls.push(value); if (calls.length === 1) throw new Error('Save unavailable') } },
    dependencies: {
      '../api.js': { can: () => true }, '../BusinessRecords.jsx': {}, '../FilterControls.jsx': {},
      '../ui.jsx': { Icon: 'svg', SelectMenu: 'select', toast() {}, useAsync: () => ({ data: { projects: [{ id: 'ext', name: 'External' }] } }) },
      './DevFlowCfg.jsx': {}, './Skills.jsx': {}, './ProjectIssueDelivery.jsx': {}, './repository-catalog-search.js': {},
      './requirement-governance.js': { REQUIREMENT_LABELS: {} }, './project-governance.css': {}, './project-detail.css': {},
    },
  })
  t.after(page.unmount)
  const select = () => page.nodes(node => node.type === 'select')[0].props
  assert.equal(button(page, '保存').props.disabled, true)
  page.act(() => select().onChange({ target: { value: 'ext' } }))
  await button(page, '保存').props.onClick()
  assert.equal(select().value, 'ext')
  assert.equal(page.nodes(node => node.props.role === 'alert')[0].props.children, 'Save unavailable')
  await button(page, '保存').props.onClick()
  assert.deepEqual(calls, ['ext', 'ext'])
  assert.equal(page.nodes(node => node.props.role === 'alert').length, 0)
})

test('project delivery serializes settings and manual synchronization through the same form', async (t) => {
  setLocale('zh-CN')
  const calls = []
  const pendingSave = Promise.withResolvers()
  const page = await createComponentHarness(source, {
    props: { project: { id: 'fixture-project', status: 'active' } },
    dependencies: {
      '../api.js': {
        can: () => true,
        api: {
          async projectIssueDelivery() { return settings },
          saveProjectIssueDelivery(id, body) {
            calls.push(['save', id, body])
            return pendingSave.promise
          },
          async runRepositoryIssueSync(id) {
            calls.push(['sync', id])
            return { ok: true, created: 2 }
          },
        },
      },
      '../ui.jsx': {
        ErrorState: () => null,
        Loading: () => null,
      },
      './project-issue-delivery.css': {},
    },
  })
  t.after(() => page.unmount())

  page.render()
  await page.flush()
  const save = button(page, '检查并保存').props.onClick
  const sync = button(page, '立即同步 Issue').props.onClick
  const saving = save()
  const duplicateSave = save()
  const overlappingSync = sync()
  try {
    assert.deepEqual(calls, [['save', 'fixture-project', {
      catalogId: 'fixture-repository',
      repoId: 'project-repository',
      issueSyncEnabled: true,
      autoRun: true,
      agentKind: 'codex',
      bindingId: '',
      fallbackToOwner: false,
    }]])
  } finally {
    pendingSave.resolve(settings)
    await Promise.all([saving, duplicateSave, overlappingSync])
  }
  await sync()
  assert.deepEqual(calls[1], ['sync', 'fixture-repository'])
  assert.match(JSON.stringify(page.render()), /本次已同步 2 条新需求/)
})

test('project delivery chart includes items awaiting review and excludes closed items from progress', async t => {
  setLocale('zh-CN')
  const tasks = [
    { status: 'done' }, { status: 'done', archivedAt: 100 }, { status: 'cancel' },
    { status: 'doing', requirementStage: 'reviewing' }, { status: 'doing' },
    { status: 'todo', requirementStage: 'intake' }, { status: 'todo', requirementStage: 'ready' },
  ].map((task, id) => ({ ...task, id }))
  const page = await createComponentHarness(new URL('../src/screens/Projects.jsx', import.meta.url), {
    exportName: 'ProjectOverview', privateExports: ['ProjectOverview'],
    props: { project: { tasks }, repos: [], owners: [] },
    dependencies: {
      './repository-catalog-search.js': {}, '../api.js': {}, '../BusinessRecords.jsx': {},
      '../FilterControls.jsx': {}, '../ui.jsx': { Icon: 'Icon' }, './DevFlowCfg.jsx': {},
      './Skills.jsx': {}, './ProjectIssueDelivery.jsx': {}, './project-governance.css': {},
      './project-detail.css': {},
      './requirement-governance.js': await import('../src/screens/requirement-governance.js'),
    },
  })
  t.after(page.unmount)
  page.render()
  const segmentTotals = () => Object.fromEntries(page.nodes(node => node.type === 'span' && node.props['data-phase'])
    .map(node => [node.props['data-phase'], node.props.style.flexGrow]))
  const progress = () => page.nodes(node => node.props.role === 'progressbar')[0].props['aria-valuenow']
  assert.equal(progress(), 20)
  assert.deepEqual(segmentTotals(), { delivered: 1, reviewing: 1, delivering: 1, ready: 1, preparing: 1 })
  page.render({ project: { tasks: [] }, repos: [], owners: [] })
  assert.equal(progress(), 0)
  assert.deepEqual(segmentTotals(), {})
})
