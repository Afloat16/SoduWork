import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { createComponentHarness } from './helpers/react-harness.mjs'
import * as capabilityCatalogModel from '../src/screens/capability-catalog-model.js'
import skillMessages from '../../client/core/locales/builtin-skills.js'

// Exercise the real JSX and handlers. These checks cover the viewport-owner
// contract and accessibility, not computed CSS or physical monitor switching.
const screen = new URL('../src/screens/Skills.jsx', import.meta.url)
const textOf = (value) => Array.isArray(value) ? value.map(textOf).join('')
  : React.isValidElement(value) ? textOf(value.props.children)
    : value == null || typeof value === 'boolean' ? '' : String(value)
const descendants = (value, predicate) => {
  if (Array.isArray(value)) return value.flatMap((item) => descendants(item, predicate))
  if (!React.isValidElement(value)) return []
  return [...(predicate(value) ? [value] : []), ...descendants(value.props.children, predicate)]
}
const byText = (page, text) => page.nodes((node) => node.type === 'button' && textOf(node) === text)[0]
const hasClass = (node, name) => String(node.props.className || '').split(/\s+/).includes(name)
const skillView = (page) => page.nodes((node) => node.type?.name === 'SkillCatalog')[0]
const buttonsIn = (page, name) => descendants(page.nodes(node => hasClass(node, name))[0], node => node.type === 'button')
const policyMetric = page => {
  const [label, value] = buttonsIn(page, 'cap-admin-access')[1].props.children
  return { label: textOf(label), value: value.props.children }
}
const policyWarnings = (page) => page.nodes((node) => hasClass(node, 'cap-admin-policy-warning'))
const catalog = {
  cfg: { allowed: ['company-skill'], policyVersion: 7 },
  skills: [{ name: 'company-skill', description: '公司能力', scope: 'company', portable: true },
    { name: 'local-skill', description: '个人本机能力', source: 'Codex', portable: false }],
  personalSubmissions: [{ key: 'personal', ownerClientId: 'client-a', name: '个人工作方法', description: '个人用途说明' }],
  mcpTemplates: [], summary: { skills: 2, personalSubmissions: 1 },
}
async function mount(t, options = {}) {
  const { catalog: fixture = catalog, concurrentPolicy, importedCatalog, failed, sameVersion = false, ...harnessOptions } = options
  const viewportRef = () => {}
  const saved = []
  const lifecycle = { reloads: 0 }
  let loadedCatalog = structuredClone(fixture)
  let persistedCatalog = loadedCatalog
  const page = await createComponentHarness(screen, {
    ...harnessOptions,
    dependencies: {
      '../api.js': { api: { capabilityCatalog: () => loadedCatalog,
        preflightCapabilitySkill: async file => ({ skill: { name: file.name } }),
        importCapabilitySkill: async () => {
          persistedCatalog = importedCatalog
          if (failed) throw new Error('Import failed')
          return { sameVersion }
        },
        previewCapabilityPolicy: async (value) => ({
          added: value.allowed.filter((name) => !loadedCatalog.cfg.allowed.includes(name)),
          removed: loadedCatalog.cfg.allowed.filter((name) => !value.allowed.includes(name)),
          affectedClients: 2, affectedDepartments: 1,
        }),
        saveCapabilityPolicy: async (value) => {
          if (concurrentPolicy && value.policyRevision !== concurrentPolicy.policyRevision) {
            persistedCatalog = { ...loadedCatalog, cfg: concurrentPolicy }
            throw Object.assign(new Error('Policy changed'), { status: 409 })
          }
          saved.push(structuredClone(value))
          persistedCatalog = { ...loadedCatalog, cfg: structuredClone(value) }
        } }, can: () => true },
      '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', Loading: 'Loading', ErrorState: 'ErrorState', toast: () => {},
        useAsync: (read) => ({ data: read(), reload() {
          lifecycle.reloads += 1
          loadedCatalog = persistedCatalog
          return true
        }, loading: false, error: null }) },
      '../FilterControls.jsx': { FilterInput: 'FilterInput' },
      '../viewport-height.js': { useViewportHeight: () => viewportRef },
      './McpServers.jsx': 'McpServers', './SkillSharing.jsx': 'SkillSharing', './capability-center.css': {},
      './capability-catalog-model.js': capabilityCatalogModel,
    },
  })
  t.after(() => page.unmount())
  page.render()
  return { page, viewportRef, saved, lifecycle }
}

test('the active capability body has one viewport owner and keeps its toolbar outside that budget', async (t) => {
  const { page, viewportRef } = await mount(t)
  const owners = () => page.nodes((node) => node.ref === viewportRef)
  assert.equal(owners().length, 1, 'Skill and personal lists must share one measured parent')
  const owner = owners()[0]
  assert.equal(descendants(owner, (node) => node.type?.name === 'SkillCatalog').length, 1)
  assert.equal(descendants(owner, (node) => textOf(node) === '保存开放策略').length, 0)
  page.act(() => buttonsIn(page, 'cap-admin-tabs')[1].props.onClick())
  assert.equal(owners().length, 1)
  assert.equal(descendants(owners()[0], (node) => node.type?.name === 'McpArea').length, 1)
})

test('catalog sections expose independent named scroll regions without measuring their own remaining page height', async (t) => {
  const { page, viewportRef } = await mount(t, {
    privateExports: ['SkillCatalog'], exportName: 'SkillCatalog',
    props: { rows: catalog.skills, allowed: new Set(catalog.cfg.allowed), legacy: catalog,
      submissions: catalog.personalSubmissions, onToggle() {} },
  })
  assert.equal(page.nodes((node) => node.ref === viewportRef).length, 0,
    'a child list must not use its sibling height as viewport tail')
  const regions = page.nodes((node) => node.props.role === 'region')
  assert.deepEqual(regions.map((node) => node.props['aria-label']), ['能力列表，可滚动', '员工个人 Skill 列表，可滚动'])
  for (const region of regions) assert.equal(Number(region.props.tabIndex), 0)
  assert.equal(descendants(regions[0], node => hasClass(node, 'cap-admin-switch')).length, 2)
  assert.match(textOf(regions[1]), /个人工作方法/)
})

test('switching capability tabs preserves an unsaved policy and saves the existing configuration fields', async (t) => {
  const { page, saved } = await mount(t)
  const skillView = () => page.nodes((node) => node.type?.name === 'SkillCatalog')[0]
  page.act(() => skillView().props.onToggle('local-skill'))
  page.act(() => buttonsIn(page, 'cap-admin-tabs')[1].props.onClick())
  page.act(() => buttonsIn(page, 'cap-admin-tabs')[0].props.onClick())
  assert.deepEqual([...skillView().props.allowed], ['company-skill', 'local-skill'])
  await byText(page, '保存开放策略').props.onClick()
  await page.flush()
  const review = () => page.nodes((node) => node.type?.name === 'PolicyPreview')[0]
  assert.deepEqual(review().props.impact.added, ['local-skill'])
  assert.deepEqual(saved, [], 'opening the preview must not write')
  page.act(review().props.onClose)
  assert.equal(review(), undefined)
  assert.deepEqual(saved, [], 'cancelling the preview must not write')
  await byText(page, '保存开放策略').props.onClick()
  await page.flush()
  await review().props.onSave()
  await page.flush()
  assert.deepEqual(saved, [{ allowed: ['company-skill', 'local-skill'], policyVersion: 7 }])
})

test('import refresh rebases unsaved toggles on the latest catalog after success or failure', async (t) => {
  for (const failed of [false, true]) {
    const pkg = { name: 'imported' }
    const refreshed = {
      ...catalog, cfg: { allowed: ['company-skill', 'other-admin'], policyVersion: 8 },
      skills: [...catalog.skills, { name: 'other-admin' }, ...(failed ? [] : [pkg])],
    }
    const { page, saved } = await mount(t, { importedCatalog: refreshed, failed })
    page.act(() => skillView(page).props.onToggle('company-skill'))
    page.act(() => skillView(page).props.onToggle('local-skill'))
    const preview = await pick(page, pkg.name)
    await preview.props.onImport()
    await page.flush()
    const current = skillView(page).props
    assert.deepEqual([...current.allowed].sort(), ['local-skill', 'other-admin'])
    assert.equal(current.rows.some(row => row.name === pkg.name), !failed)
    assert.equal(byText(page, '保存开放策略').props.disabled, false)
    assert.equal(page.nodes(n => hasClass(n, 'cap-admin-dirty')).length, 1)
    const retry = page.nodes(n => n.type?.name === 'ImportPreview')[0]
    if (failed) {
      assert.equal(retry.props.value.items[0].importError, 'Import failed')
      page.act(retry.props.onClose)
    } else assert.equal(retry, undefined)
    assert.deepEqual(saved, [])
    await byText(page, '保存开放策略').props.onClick()
    await page.flush()
    const review = page.nodes(n => n.type?.name === 'PolicyPreview')[0]
    assert.deepEqual(review.props.impact.added, ['local-skill'])
    assert.deepEqual(review.props.impact.removed, ['company-skill'])
    await review.props.onSave()
    assert.equal(saved[0].policyVersion, 8)
    assert.deepEqual(saved[0].allowed.sort(), ['local-skill', 'other-admin'])
  }
})

test('only a successful version change invalidates a pending enable for the imported Skill', async (t) => {
  const disabled = { ...catalog, cfg: { allowed: [] } }
  for (const options of [{ sameVersion: true }, { failed: true }, { sameVersion: false }]) {
    const { page, saved } = await mount(t, { ...options, catalog: disabled, importedCatalog: structuredClone(disabled) })
    page.act(() => skillView(page).props.onToggle('company-skill'))
    const preview = await pick(page, 'company-skill')
    await preview.props.onImport()
    await page.flush()
    const retained = Boolean(options.failed || options.sameVersion)
    assert.equal(skillView(page).props.allowed.has('company-skill'), retained)
    assert.equal(Boolean(byText(page, '保存开放策略')), retained)
    assert.deepEqual(saved, [])
  }
})

async function pick(page, name) {
  await page.nodes(n => n.props.type === 'file')[0].props.onChange({ target: { files: [{ name }] } })
  await page.flush()
  return page.nodes(n => n.type?.name === 'ImportPreview')[0]
}

test('a stale confirmation preserves both administrators’ independent changes for a fresh preview', async (t) => {
  const concurrentPolicy = { ...catalog.cfg, allowed: [], policyRevision: 'new-revision' }
  const { page, saved } = await mount(t, { concurrentPolicy })
  page.act(() => skillView(page).props.onToggle('local-skill'))
  const review = () => page.nodes((node) => node.type?.name === 'PolicyPreview')[0]
  await byText(page, '保存开放策略').props.onClick()
  await page.flush()
  await review().props.onSave()
  await page.flush()
  assert.equal(review(), undefined)
  assert.deepEqual(saved, [], 'a stale confirmation must not write or retry automatically')
  assert.deepEqual([...skillView(page).props.allowed], ['local-skill'])
  await byText(page, '保存开放策略').props.onClick()
  await page.flush()
  assert.deepEqual(review().props.impact.added, ['local-skill'])
  assert.deepEqual(review().props.impact.removed, [])
  await review().props.onSave()
  assert.deepEqual(saved, [{ ...concurrentPolicy, allowed: ['local-skill'] }])
})

test('empty search results keep personal submissions reachable in their own scroll region', async (t) => {
  const { page } = await mount(t, {
    privateExports: ['SkillCatalog'], exportName: 'SkillCatalog',
    props: { rows: [], allowed: new Set(), legacy: catalog,
      submissions: catalog.personalSubmissions, onToggle() {} },
  })
  assert.ok(page.nodes((node) => textOf(node) === '没有匹配的 Skill').length)
  const personal = page.nodes((node) => node.props.role === 'region')[0]
  assert.equal(personal.props['aria-label'], '员工个人 Skill 列表，可滚动')
  assert.match(textOf(personal), /个人工作方法/)
})

test('the open count uses unique matching names across the full catalog, independent of search', async (t) => {
  const { page, saved } = await mount(t, { catalog: {
    ...catalog, cfg: { ...catalog.cfg, allowed: ['company-skill', 'company-skill', 'local-skill', 'officecli', 'officecli'] },
  } })
  assert.equal(policyMetric(page).value, 2)
  assert.equal(policyMetric(page).label, '已开放')
  assert.equal(byText(page, '保存开放策略'), undefined,
    'duplicate stored names must not mark an otherwise unchanged policy as dirty')
  assert.equal(policyWarnings(page).length, 1)
  assert.match(textOf(policyWarnings(page)[0]), /有 1 个开放项未匹配到当前目录/)
  assert.match(textOf(policyWarnings(page)[0]), /officecli/)

  const search = page.nodes((node) => node.type === 'FilterInput')[0]
  page.act(() => search.props.onChange({ target: { value: 'company-skill' } }))
  assert.deepEqual(skillView(page).props.rows.map((item) => item.name), ['company-skill'])
  assert.equal(policyMetric(page).value, 2, 'search must not change the global policy count')
  assert.equal(policyMetric(page).label, '已开放')
  assert.match(textOf(policyWarnings(page)[0]), /有 1 个开放项未匹配到当前目录/,
    'filtered-out valid skills must not become unmatched policy entries')
  assert.deepEqual(saved, [])
})

test('access filters use the live draft without changing hidden Skill permissions', async t => {
  const { page, saved } = await mount(t)
  const names = () => skillView(page).props.rows.map(item => item.name)
  page.act(() => buttonsIn(page, 'cap-admin-access')[2].props.onClick())
  assert.deepEqual(names(), ['local-skill'])
  page.act(() => skillView(page).props.onToggle('local-skill'))
  assert.deepEqual(names(), [])
  page.act(() => buttonsIn(page, 'cap-admin-access')[1].props.onClick())
  assert.deepEqual(names(), ['company-skill', 'local-skill'])
  page.act(() => byText(page, '放弃改动').props.onClick())
  assert.deepEqual(names(), ['company-skill'])
  assert.deepEqual(saved, [])
})

test('the open count follows draft switches and distinguishes unsaved changes from the saved policy', async (t) => {
  const { page, saved } = await mount(t)
  assert.equal(policyMetric(page).value, 1)
  assert.equal(policyMetric(page).label, '已开放')
  page.act(() => skillView(page).props.onToggle('local-skill'))
  assert.equal(policyMetric(page).value, 2)
  assert.equal(policyMetric(page).label, '待保存开放数')
  assert.equal(byText(page, '保存开放策略').props.disabled, false)
  page.act(() => skillView(page).props.onToggle('local-skill'))
  assert.equal(policyMetric(page).value, 1)
  assert.equal(policyMetric(page).label, '已开放')
  assert.equal(byText(page, '保存开放策略'), undefined)
  assert.deepEqual(saved, [])
})

test('removing unmatched entries only stages a policy change until save, preserves configuration, and reloads', async (t) => {
  const config = { allowed: ['company-skill', 'officecli'], policyVersion: 7,
    roots: ['D:/company-skills'], byRepo: { 'repo-a': ['company-skill'] },
    futurePolicy: { inherited: true } }
  const { page, saved, lifecycle } = await mount(t, { catalog: { ...catalog, cfg: config } })
  assert.equal(policyMetric(page).value, 1)
  assert.equal(policyWarnings(page).length, 1)
  assert.deepEqual(saved, [])
  assert.equal(lifecycle.reloads, 0)

  page.act(() => byText(page, '移除未匹配项').props.onClick())
  assert.deepEqual([...skillView(page).props.allowed], ['company-skill'])
  assert.deepEqual(saved, [], 'cleanup must not write policy before the administrator saves')
  assert.equal(lifecycle.reloads, 0)
  assert.equal(policyWarnings(page).length, 0)
  assert.equal(policyMetric(page).value, 1)
  assert.equal(policyMetric(page).label, '待保存开放数')
  assert.equal(byText(page, '保存开放策略').props.disabled, false)
  assert.deepEqual(config.allowed, ['company-skill', 'officecli'], 'editing must not mutate the loaded configuration')

  await byText(page, '保存开放策略').props.onClick()
  await page.flush()
  const review = page.nodes((node) => node.type?.name === 'PolicyPreview')[0]
  assert.deepEqual(review.props.impact.removed, ['officecli'])
  assert.deepEqual(saved, [])
  await review.props.onSave()
  await page.flush()
  assert.deepEqual(saved, [{ ...config, allowed: ['company-skill'] }])
  assert.equal(lifecycle.reloads, 1)
  assert.equal(policyMetric(page).label, '已开放')
  assert.equal(policyMetric(page).value, 1)
  assert.equal(byText(page, '保存开放策略'), undefined)
  assert.equal(policyWarnings(page).length, 0)
})

test('same-named personal submissions retain each owner and expose distinct source-device labels', async (t) => {
  const owners = ['client-owner-alpha123456', 'client-owner-beta654321', 'client-owner-gamma789012']
  const submissions = owners.map((ownerClientId) => ({ key: 'presales-style', ownerClientId,
    name: 'presales-style', description: '相同名称与说明，来自不同设备' }))
  submissions.push({ key: 'legacy', name: 'legacy-skill', description: '缺失来源信息' })
  const { page } = await mount(t, {
    privateExports: ['SkillCatalog'], exportName: 'SkillCatalog',
    props: { rows: catalog.skills, allowed: new Set(catalog.cfg.allowed), legacy: catalog,
      submissions, onToggle() {} },
  })
  assert.equal(page.nodes((node) => node.type === 'b' && textOf(node) === 'presales-style').length, 3,
    'same-named personal submissions are independent records, not duplicate rows to discard')
  const origins = page.nodes((node) => hasClass(node, 'cap-admin-submit-origin'))
  assert.equal(origins.length, 4)
  const knownOrigins = origins.slice(0, 3)
  for (const [index, origin] of knownOrigins.entries()) {
    assert.match(textOf(origin), /提交设备：SoduWork ·/)
    assert.match(String(origin.props.title), new RegExp(owners[index]))
  }
  assert.equal(new Set(knownOrigins.map(textOf)).size, 3,
    'the visible labels must distinguish the three source devices')
  assert.match(textOf(origins[3]), /来源设备未知/)
  assert.equal(origins[3].props.title, '来源设备未知')
})

test('discarding cleanup and switch changes restores the saved policy without writing it', async (t) => {
  const { page, saved, lifecycle } = await mount(t, { catalog: {
    ...catalog, cfg: { ...catalog.cfg, allowed: ['company-skill', 'officecli'] },
  } })
  page.act(() => byText(page, '移除未匹配项').props.onClick())
  page.act(() => skillView(page).props.onToggle('local-skill'))
  assert.deepEqual([...skillView(page).props.allowed], ['company-skill', 'local-skill'])
  assert.equal(policyMetric(page).label, '待保存开放数')
  assert.equal(policyWarnings(page).length, 0)

  page.act(() => byText(page, '放弃改动').props.onClick())
  assert.deepEqual([...skillView(page).props.allowed], ['company-skill', 'officecli'])
  assert.equal(policyMetric(page).value, 1)
  assert.equal(policyMetric(page).label, '已开放')
  assert.equal(policyWarnings(page).length, 1)
  assert.match(textOf(policyWarnings(page)[0]), /officecli/)
  assert.equal(byText(page, '保存开放策略'), undefined)
  assert.equal(byText(page, '放弃改动'), undefined)
  assert.deepEqual(saved, [])
  assert.equal(lifecycle.reloads, 0)
})

test('catalog descriptions follow the UI locale and keep original text independent of the access switch', async (t) => {
  // The desktop locale script exposes its browser registry globally and exports the same packs in Node.
  const original = 'Design enterprise agent products and interactive prototypes.'
  const name = 'agent-product-design'
  const builtin = { name, builtIn: true, sourceKey: 'builtin', description: original }
  const custom = { ...builtin, name: 'browser-use', sourceKey: 'company', description: 'Private browser workflow.' }
  const locked = { ...builtin, name: 'office', policyLocked: true }
  const toggles = []
  const { page } = await mount(t, {
    privateExports: ['SkillCatalog'], exportName: 'SkillCatalog',
    props: { rows: [builtin, custom, locked], legacy: catalog, submissions: [], allowed: new Set(['office']),
      onToggle: name => toggles.push(name) },
  })
  const [card, imported, baseline] = page.nodes(node => hasClass(node, 'cap-skill-row'))
  const translated = skillMessages['zh-CN']['builtin.skill.' + name + '.description']
  assert.equal(textOf(descendants(card, node => hasClass(node, 'cap-skill-description'))[0]), translated)
  const reveal = descendants(card, node => hasClass(node, 'cap-skill-reveal'))[0]
  assert.equal(reveal.props.title, '查看原文')
  assert.equal(reveal.props['aria-expanded'], false)
  page.act(reveal.props.onClick)
  assert.match(textOf(page.nodes(node => hasClass(node, 'cap-skill-details'))[0]), /原文.*Design enterprise agent products/)
  assert.equal(page.nodes(node => hasClass(node, 'cap-skill-reveal'))[0].props['aria-expanded'], true)
  assert.equal(card.props.onClick, undefined)
  assert.deepEqual(toggles, [])
  descendants(card, node => node.type === 'button')[0].props.onClick()
  assert.deepEqual(toggles, [name])
  assert.match(textOf(imported), /Private browser workflow/)
  assert.equal(descendants(imported, node => hasClass(node, 'cap-skill-reveal'))[0].props.title, '查看详情')
  assert.equal(descendants(baseline, node => node.type === 'button')[0].props.disabled, true)

  const { page: searchPage } = await mount(t, { catalog: { ...catalog, skills: [builtin, custom] } })
  const search = searchPage.nodes(node => node.type === 'FilterInput')[0]
  for (const query of [translated, original]) {
    searchPage.act(() => search.props.onChange({ target: { value: query } }))
    assert.deepEqual(skillView(searchPage).props.rows.map(item => item.name), [name])
  }
})

test('a mixed import preview distinguishes same-content access from a paused update', async (t) => {
  const { page } = await mount(t, {
    privateExports: ['ImportPreview'], exportName: 'ImportPreview',
    props: {
      value: { items: [
        { skill: { name: 'unchanged' }, sameVersion: true, willPause: false },
        { skill: { name: 'updated' }, sameVersion: false, willPause: true },
        { skill: { name: 'new' }, sameVersion: false, willPause: false },
      ] },
      existing: new Set(['unchanged', 'updated']),
    },
  })
  const summary = textOf(page.nodes(node => node.type === 'p')[0])
  assert.match(summary, /相同版本保持原开放状态/)
  assert.match(summary, /新建或更新的 Skill 需由管理员开放/)
  assert.doesNotMatch(summary, /仍保持未开放/)
  const rows = page.nodes(node => hasClass(node, 'cap-skill-import-row')).map(textOf)
  assert.match(rows[0], /内容与当前版本一致/)
  assert.doesNotMatch(rows[0], /暂停开放/)
  assert.match(rows[1], /更新后暂停开放/)
  assert.doesNotMatch(rows[2], /暂停开放|内容与当前版本一致/)
})
