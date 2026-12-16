import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { createComponentHarness } from './helpers/react-harness.mjs'

// This executes ModelRuntime's real handlers and polling effect in the logical
// hook host. It does not claim browser keyboard, focus, layout, or CSS coverage.
async function mountRuntime(t) {
  const requests = [], timers = new Map()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: false } })
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else delete globalThis.document
  })
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const timer = {}
    timers.set(timer, { callback, delay })
    return timer
  })
  t.mock.method(globalThis, 'clearInterval', (timer) => timers.delete(timer))
  const props = {
    providers: [], models: [],
    catalogActions: React.createElement('button', { 'data-catalog-action': true }, '接一个服务'),
  }
  const dependencies = {
    '../api.js': { api: { modelRuntime() {
      let resolve, reject
      const promise = new Promise((yes, no) => { resolve = yes; reject = no })
      requests.push({ resolve, reject })
      return promise
    } } },
    '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', SelectMenu: 'SelectMenu', toast: () => {} },
    './model-runtime.css': {},
  }
  const harness = await createComponentHarness(new URL('../src/screens/ModelRuntime.jsx', import.meta.url), { dependencies, props })
  t.after(() => {
    harness.unmount()
    assert.equal(timers.size, 0, 'the polling effect must release its timer')
  })
  harness.render()
  return { ...harness, requests, timers, props, poll() {
    assert.equal(timers.size, 1, 'rerenders must not create duplicate polling timers')
    const timer = [...timers.values()][0]
    assert.equal(timer.delay, 5000)
    return timer.callback()
  } }
}

const runtimeData = (running = 2, groups = [{ provider: 'service-1', model: 'model-1', running, queued: 1 }]) => ({
  running, queued: 1, policy: { globalConcurrent: 16, queueSize: 8 },
  lastHour: { waitMs: 30, started: 3 }, groups,
})
const byClass = (page, name) => page.nodes((node) => node.props.className?.split(/\s+/).includes(name))[0]
function textOf(value) {
  if (Array.isArray(value)) return value.map(textOf).join('')
  if (React.isValidElement(value)) return textOf(value.props.children)
  return value == null || typeof value === 'boolean' ? '' : String(value)
}
function contains(value, target) {
  if (value === target) return true
  if (Array.isArray(value)) return value.some((child) => contains(child, target))
  return React.isValidElement(value) && contains(value.props.children, target)
}
function assertDisclosure(page, expanded, expectedId) {
  const button = byClass(page, 'model-runtime-services-head')
  const body = byClass(page, 'model-runtime-services-body')
  assert.equal(button.type, 'button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props['aria-expanded'], expanded)
  assert.equal(body.props.hidden, !expanded)
  assert.ok(body.props.id)
  assert.equal(button.props['aria-controls'], body.props.id)
  if (expectedId) assert.equal(body.props.id, expectedId, 'the controlled region ID must survive rerenders')
  assert.equal(textOf(byClass(page, 'model-runtime-services-toggle')), expanded ? '收起' : '展开')
  return body.props.id
}
const toggle = (page) => page.act(() => byClass(page, 'model-runtime-services-head').props.onClick())

test('overview starts compact while catalog actions and truthful live counts remain visible', async t => {
  const page = await mountRuntime(t)
  page.render({ ...page.props, catalogCounts: { providers: 11, models: 1 }, catalogSummary: React.createElement('section', null, '目录配置') })
  const button = () => byClass(page, 'model-runtime-overview-toggle')
  const body = () => byClass(page, 'model-runtime-overview-body')
  assert.equal(button().props['aria-expanded'], false)
  assert.equal(body().props.hidden, true)
  assert.equal(button().props['aria-controls'], body().props.id)
  assert.equal(contains(body(), byClass(page, 'model-runtime-actions')), false)
  assert.equal(contains(body(), byClass(page, 'model-runtime-quick-stats')), false)
  assert.match(textOf(byClass(page, 'model-runtime-quick-stats')), /服务总数11模型总数1正在生成—排队等待—/)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  assert.match(textOf(byClass(page, 'model-runtime-quick-stats')), /正在生成2排队等待1/)
  page.act(() => button().props.onClick())
  const id = body().props.id
  assert.equal(body().props.hidden, false)
  assert.equal(button().props['aria-expanded'], true)
  const polling = page.poll()
  page.requests[1].resolve(runtimeData(7))
  await polling; await page.flush()
  assert.equal(body().props.id, id)
  assert.equal(body().props.hidden, false)
  assert.match(textOf(byClass(page, 'model-runtime-quick-stats')), /正在生成7/)
  page.act(() => button().props.onClick())
  assert.equal(body().props.hidden, true)
  assert.equal(capacityButton(page).props.disabled, false)
})

test('collapsed overview keeps failures and retry visible without hiding stale-data warnings', async t => {
  const page = await mountRuntime(t)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  const polling = page.poll()
  page.requests[1].reject(new Error('fixture refresh failed'))
  await polling; await page.flush()
  const body = byClass(page, 'model-runtime-overview-body')
  assert.equal(body.props.hidden, true)
  const alert = byClass(page, 'model-runtime-state')
  assert.equal(contains(body, alert), false)
  assert.match(textOf(alert), /刷新失败/)
  assert.match(textOf(byClass(page, 'model-runtime-quick-stats')), /正在生成2/)
  retry(page)
  page.requests[2].resolve(runtimeData(3))
  await page.flush()
  assert.equal(byClass(page, 'model-runtime-state'), undefined)
  assert.equal(byClass(page, 'model-runtime-overview-body').props.hidden, true)
})

function descendants(value, predicate) {
  if (Array.isArray(value)) return value.flatMap(child => descendants(child, predicate))
  if (!React.isValidElement(value)) return []
  return [...(predicate(value) ? [value] : []), ...descendants(value.props.children, predicate)]
}
function cardValues(page, className) {
  return page.nodes(node => node.props.className?.split(/\s+/).includes(className)).map(card => {
    const strong = descendants(card, node => node.type === 'strong')[0]
    const children = strong.props.children
    return String(Array.isArray(children) ? children[0] : children)
  })
}
function capacityButton(page) {
  return page.nodes(node => node.type === 'button' && textOf(node) === '并发与等待')[0]
}
function retry(page) {
  const button = descendants(byClass(page, 'model-runtime-state'), node => node.type === 'button')[0]
  page.act(() => button.props.onClick())
}


test('runtime details start collapsed and the real click handler toggles aria and hidden together', async (t) => {
  const page = await mountRuntime(t)
  const id = assertDisclosure(page, false)
  assert.equal(page.requests.length, 1)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  assertDisclosure(page, false, id)
  assert.equal(textOf(byClass(page, 'model-runtime-services-count')), '1 组')
  toggle(page)
  assertDisclosure(page, true, id)
  toggle(page)
  assertDisclosure(page, false, id)
})

test('catalog props and real polling responses preserve the current disclosure state', async (t) => {
  const page = await mountRuntime(t)
  toggle(page)
  const id = assertDisclosure(page, true)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  assertDisclosure(page, true, id)
  page.render({ ...page.props, providers: [{ id: 'service-1' }], models: [{ id: 'model-1' }] })
  assertDisclosure(page, true, id)
  assert.equal(page.requests.length, 1, 'a props refresh must not restart the mount request')
  const polling = page.poll()
  assert.equal(page.requests.length, 2)
  page.requests[1].resolve(runtimeData(5))
  await polling
  await page.flush()
  assertDisclosure(page, true, id)
  assert.equal(cardValues(page, 'model-load-card')[0], '5')
  assert.ok(textOf(byClass(page, 'model-runtime-live')).includes('全站并发上限 16'))
  toggle(page)
  const nextPolling = page.poll()
  page.requests[2].resolve(runtimeData(0, []))
  await nextPolling
  await page.flush()
  assertDisclosure(page, false, id)
  assert.equal(textOf(byClass(page, 'model-runtime-services-count')), '0 组')
})

test('metrics, catalog actions and concurrency settings stay outside the disclosure region', async (t) => {
  const page = await mountRuntime(t)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  for (const expanded of [false, true, false]) {
    assertDisclosure(page, expanded)
    const body = byClass(page, 'model-runtime-services-body')
    const facts = byClass(page, 'model-runtime-live')
    const recent = byClass(page, 'model-runtime-recent')
    const actions = byClass(page, 'model-runtime-actions')
    const catalogAction = page.nodes((node) => node.props['data-catalog-action'])[0]
    const capacityButton = page.nodes((node) => node.type === 'button' && textOf(node) === '并发与等待')[0]
    for (const node of [facts, recent, actions, catalogAction, capacityButton]) {
      assert.ok(node)
      assert.equal(contains(body, node), false, 'collapsing details must not hide the summary or actions')
    }
    assert.ok(contains(actions, catalogAction))
    assert.ok(contains(actions, capacityButton))
    assert.equal(capacityButton.props.disabled, false)
    assert.equal(cardValues(page, 'model-load-card')[0], '2')
    assert.ok(textOf(facts).includes('全站并发上限 16'))
    toggle(page)
  }
})


test('runtime loading and initial errors do not masquerade as measured zeroes; retry is guarded', async (t) => {
  const page = await mountRuntime(t)
  assert.deepEqual(cardValues(page, 'model-load-card'), ['—', '—'])
  assert.deepEqual(cardValues(page, 'model-runtime-stat'), ['—', '—', '—', '—'])
  assert.equal(capacityButton(page).props.disabled, true)
  page.requests[0].reject(new Error('fixture unavailable'))
  await page.flush()
  const alert = byClass(page, 'model-runtime-state')
  assert.equal(alert.props.role, 'alert')
  assert.ok(textOf(alert).includes('运行状态暂不可用'))
  assert.ok(textOf(alert).includes('fixture unavailable'))
  assert.deepEqual(cardValues(page, 'model-runtime-stat'), ['—', '—', '—', '—'])
  retry(page); retry(page)
  assert.equal(page.requests.length, 2, 'repeat retries share the original in-flight guard')
  page.requests[1].resolve(runtimeData())
  await page.flush()
  assert.equal(byClass(page, 'model-runtime-state'), undefined)
  assert.equal(capacityButton(page).props.disabled, false)
})

test('refresh failures keep clearly marked prior values and retry updates them without closing details', async (t) => {
  const page = await mountRuntime(t)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  toggle(page)
  const id = assertDisclosure(page, true)
  const polling = page.poll()
  page.requests[1].reject(new Error('fixture refresh failed'))
  await polling; await page.flush()
  assertDisclosure(page, true, id)
  assert.deepEqual(cardValues(page, 'model-load-card'), ['2', '1'])
  const alert = byClass(page, 'model-runtime-state')
  assert.ok(textOf(alert).includes('刷新失败，以下显示上次成功读取的数据。'))
  assert.match(textOf(byClass(page, 'model-runtime-services-body')), /service-1 \/ model-1/)
  assert.equal(capacityButton(page).props.disabled, true, 'stale policy cannot open for editing')
  retry(page)
  await page.poll()
  assert.equal(page.requests.length, 3, 'polling and retry cannot race')
  page.requests[2].resolve(runtimeData(7))
  await page.flush()
  assert.equal(byClass(page, 'model-runtime-state'), undefined)
  assert.equal(cardValues(page, 'model-load-card')[0], '7')
  assertDisclosure(page, true, id)
})

test('concurrency settings distinguish a blank queue from zero and locate invalid overrides before saving', async t => {
  const saves = []
  const policy = {
    globalConcurrent: 16, providerConcurrent: 8, keyConcurrent: 4, modelConcurrent: 4, userConcurrent: 2,
    queueSize: 20, userQueueSize: 4, queueTimeout: 30, requestTimeout: 600, readTimeout: 120, connectTimeout: 10,
    providers: {}, models: { one: 1 },
  }
  const page = await createComponentHarness(new URL('../src/screens/ModelRuntime.jsx', import.meta.url), {
    privateExports: ['CapacityForm'], exportName: 'CapacityForm',
    props: {
      initial: { policy, revision: 4 }, providers: [{ id: 'service', name: 'Service' }],
      models: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }], onClose() {}, onSaved() {},
    },
    dependencies: {
      '../api.js': { api: { saveModelRuntime: async payload => saves.push(payload) } },
      '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', SelectMenu: 'SelectMenu', toast() {} },
      './model-runtime.css': {},
    },
  })
  t.after(() => page.unmount())
  const field = label => page.nodes(node => node.type === 'input' &&
    (node.props['aria-label'] === label || node.props.name === label))[0]
  const change = (node, value) => page.act(() => node.props.onChange({ target: { value } }))
  const save = async () => {
    const foot = page.nodes(node => node.type === 'Modal')[0].props.foot
    page.act(page.nodes(node => node.type === 'button' && node.props.children === '保存', foot)[0].props.onClick)
    await page.flush()
  }
  const queue = () => page.nodes(node => node.type === 'input' && node.props.min === 0)[0]
  change(queue(), '')
  assert.equal(queue().props.value, '')
  await save()
  assert.equal(saves.length, 0)
  assert.equal(queue().props['aria-invalid'], true)
  change(queue(), '0')
  change(field('服务并发上限'), '4097')
  await save()
  assert.equal(saves.length, 0)
  assert.equal(field('服务并发上限').props['aria-invalid'], true)
  change(field('服务并发上限'), '4')
  change(field('模型并发上限'), '2.5')
  change(page.nodes(node => node.type === 'SelectMenu')[1], 'two')
  await save()
  assert.equal(saves.length, 0)
  assert.equal(page.nodes(node => node.type === 'SelectMenu')[1].props.value, 'one')
  assert.equal(field('模型并发上限').props['aria-invalid'], true)
  change(field('模型并发上限'), '')
  await save()
  assert.deepEqual(saves, [{ policy: { ...policy, queueSize: 0, providers: { service: 4 }, models: {} }, expectedRevision: 4 }])
})

test('load limits and hourly outcomes have independent numbers; absent wait samples are unavailable', async (t) => {
  const page = await mountRuntime(t)
  page.requests[0].resolve({ ...runtimeData(21), policy: { globalConcurrent: 256, queueSize: 128 },
    lastHour: { started: 5, waitMs: 760, timeout: 17, queueTimeout: 6, rateLimited: 3 } })
  await page.flush()
  assert.equal(byClass(page, 'model-runtime-live').props['aria-label'], '实时负载')
  assert.equal(byClass(page, 'model-runtime-recent').props['aria-label'], '近一小时请求情况')
  assert.deepEqual(cardValues(page, 'model-load-card'), ['21', '1'])
  assert.deepEqual(cardValues(page, 'model-runtime-stat'), ['152', '17', '6', '3'])
  assert.ok(textOf(byClass(page, 'model-runtime-live')).includes('全站并发上限 256'))
  assert.ok(textOf(byClass(page, 'model-runtime-live')).includes('全站排队上限 128'))
  const polling = page.poll()
  page.requests[1].resolve({ ...runtimeData(0, []), queued: 0, policy: { globalConcurrent: 16, queueSize: 0 }, lastHour: { started: 0, waitMs: 0 } })
  await polling; await page.flush()
  assert.deepEqual(cardValues(page, 'model-runtime-stat'), ['—', '0', '0', '0'])
  assert.ok(textOf(byClass(page, 'model-runtime-live')).includes('未启用排队'))
  assert.equal(page.nodes(node => node.type === 'progress').length, 1, 'disabled queue does not produce a zero-capacity progress meter')
})

test('runtime polling pauses in hidden documents and late retries cannot update an unmounted view', async (t) => {
  const page = await mountRuntime(t)
  page.requests[0].resolve(runtimeData())
  await page.flush()
  document.hidden = true
  await page.poll()
  assert.equal(page.requests.length, 1)
  document.hidden = false
  const polling = page.poll()
  page.requests[1].reject(new Error('fixture retry'))
  await polling; await page.flush()
  retry(page)
  assert.equal(page.requests.length, 3)
  page.unmount()
  page.requests[2].resolve(runtimeData(9))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.timers.size, 0)
})
