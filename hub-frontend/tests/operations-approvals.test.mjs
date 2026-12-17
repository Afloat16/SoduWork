import test from 'node:test'
import assert from 'node:assert/strict'
import { createComponentHarness } from './helpers/react-harness.mjs'
import { setLocale } from '../src/i18n.js'

test('operations opens the correct runner tab when authorized and the approval queue via a button', async t => {
  const queue = 'approval-queue'
  const navigation = []
  let mayViewClients = false
  const host = await createComponentHarness(new URL('../src/screens/OperationsCenter.jsx', import.meta.url), {
    dependencies: {
      '../api.js': { api: {}, can: permission => mayViewClients && permission === 'client.view' },
      '../ui.jsx': { Icon: 'svg', navTo: (...args) => navigation.push(args), useAsync: () => ({ data: { work: { pendingApprovals: 2 }, hub: {} } }) },
      './operations-center.css': {},
      './operations-copy.js': { operationsText: value => value },
      './OperationsApprovalQueue.jsx': { default: queue, __esModule: true },
      './OperationsFailures.jsx': { default: 'failure-list', __esModule: true },
    },
  })
  t.after(host.unmount)
  const runners = () => host.nodes(node => node.type === 'button' && node.props.className === 'btn btn-ghost xs')
  assert.equal(runners().length, 0)
  mayViewClients = true
  host.render({})
  host.act(runners()[0].props.onClick)
  assert.deepEqual(navigation, [['clients', { tab: 'runners' }]])
  const trigger = host.nodes(node => node.type === 'button' && node.props['aria-haspopup'] === 'dialog')[0]
  assert.ok(trigger, 'waiting approvals should be an actionable metric')
  assert.equal(host.nodes(node => node.type === queue).length, 0)
  host.act(trigger.props.onClick)
  const dialog = host.nodes(node => node.type === queue)[0]
  assert.ok(dialog)
  host.act(dialog.props.onClose)
  assert.equal(host.nodes(node => node.type === queue).length, 0)
})

const queueFile = new URL('../src/screens/OperationsApprovalQueue.jsx', import.meta.url)
function queueHost(name, props, api, extras = {}) {
  return createComponentHarness(queueFile, { exportName: name, privateExports: [name], props, dependencies: {
    '../api.js': { api, can: () => true },
    '../ui.jsx': { Modal: 'dialog', useAsync: read => ({ data: read() }) },
    '../ListPager.jsx': 'pager', './OperationsFailures.jsx': {},
    ...extras,
  } })
}

test('the queue identifies the waiting reviewers, overdue requests and permitted actions', async t => {
  setLocale('zh-CN')
  const row = { id: 'gate', taskTitle: 'Release notes', action: 'deploy', canViewDetails: true,
    createdAt: Date.now() - 120_000, dueAt: Date.now() - 60_000, overdue: true, assignees: [{ userId: 'u', userName: 'Casey' }],
    canDecide: false, canWithdraw: true, canTransfer: true }
  const monitorOnly = { id: 'masked', action: 'review', canViewDetails: false, assignees: [] }
  const selected = []
  const host = await queueHost('ApprovalPage', { page: 2, setPage() {}, formatAge: () => '2 分钟',
    select: (...args) => selected.push(args) }, { operationsApprovals(limit, offset) {
    assert.deepEqual([limit, offset], [20, 20]); return { items: [row, monitorOnly], total: 22 }
  } })
  t.after(host.unmount)
  const [item, masked] = host.nodes(node => node.type === 'li')
  const text = host.nodes(node => typeof node.props.children === 'string', item).map(node => node.props.children)
  assert.ok(text.includes('Release notes') && text.includes('待处理人：Casey'))
  assert.ok(host.nodes(node => node.props.className === 'ops-approval-overdue', item).length)
  const actions = host.nodes(node => node.type === 'button', item)
  assert.deepEqual(actions.map(button => button.props.children), ['查看需求', '转交', '撤回'])
  actions[1].props.onClick()
  assert.deepEqual(selected, [[row, 'transfer']])
  assert.equal(host.nodes(node => node.type === 'button', masked).length, 0)
})

test('a transfer submits only after choosing both the reviewer and a reason', async t => {
  const requests = []
  let saved = false
  const host = await queueHost('ApprovalEditor', {
    row: { id: 'gate', action: 'deploy', assignees: [{ userId: 'other', canTransfer: false }, { userId: 'old', canTransfer: true }] }, action: 'transfer',
    onSaved: () => { saved = true }, onConflict: assert.fail, onClose() {},
  }, { updateOperationsApproval: (...args) => { requests.push(args) } })
  t.after(host.unmount)
  const confirm = () => host.render().props.foot.props.children[1].props
  assert.deepEqual(host.nodes(node => node.type === 'option').map(node => node.props.value), ['old'])
  assert.equal(confirm().disabled, true)
  host.act(() => host.nodes(node => node.type === 'textarea')[0].props.onChange({ target: { value: '  Next shift  ' } }))
  assert.equal(confirm().disabled, true)
  host.act(() => host.nodes(node => node.props.fromUserId === 'old')[0].props.onChange('new'))
  assert.deepEqual(host.render().props.draft, ['  Next shift  ', 'old', 'new'], 'closing the editor protects the pending transfer')
  assert.equal(confirm().disabled, false)
  await confirm().onClick()
  assert.deepEqual(requests, [['gate', 'transfer', { fromUserId: 'old', toUserId: 'new', note: 'Next shift' }]])
  assert.equal(saved, true)
})

test('a temporary approval failure keeps the note, but a resolved gate returns to the refreshed queue', async t => {
  let refreshes = 0
  const queue = await queueHost('OperationsApprovalQueue', {
    onClose() {}, onChanged() { refreshes++ }, formatAge() {},
  }, {})
  t.after(queue.unmount)
  const page = () => queue.nodes(node => node.type.name === 'ApprovalPage')[0]
  const editor = () => queue.nodes(node => node.type.name === 'ApprovalEditor')[0]
  const firstPage = page().key
  queue.act(() => page().props.select({ id: 'gate', taskTitle: 'Issue fix', action: 'merge' }, 'reject'))
  let failure = Object.assign(new Error('Service unavailable'), { status: 503 })
  const dialog = await queueHost('ApprovalEditor', editor().props, { updateOperationsApproval: async () => { throw failure } })
  t.after(dialog.unmount)
  const note = () => dialog.nodes(node => node.type === 'textarea')[0].props
  const submit = () => dialog.render().props.foot.props.children[1].props.onClick()
  dialog.act(() => note().onChange({ target: { value: 'Needs a second check' } }))
  await submit()
  assert.equal(dialog.nodes(node => node.props.role === 'alert')[0].props.children, 'Service unavailable')
  assert.equal(note().value, 'Needs a second check')
  assert.ok(editor())
  assert.equal(refreshes, 0)
  failure = Object.assign(new Error('Another reviewer resolved the gate'), { status: 409 })
  await submit()
  assert.equal(Boolean(editor()), false, 'a stale approval must no longer accept decisions')
  assert.equal(queue.nodes(node => node.props.role === 'status')[0].props.children, failure.message)
  assert.notEqual(page().key, firstPage)
  assert.equal(refreshes, 1)
})

test('deployment and workflow totals include successful runs reported as succeeded', async t => {
  const host = await createComponentHarness(new URL('../src/screens/OperationsCenter.jsx', import.meta.url), {
    privateExports: ['WorkRow'], exportName: 'WorkRow',
    dependencies: {
      '../api.js': {}, '../ui.jsx': {}, './operations-center.css': {}, './operations-copy.js': {},
      './OperationsApprovalQueue.jsx': {}, './OperationsFailures.jsx': {},
    },
    props: { label: 'Deployment', data: { succeeded: 7, running: 2, failed: 1 }, active: ['running'] },
  })
  t.after(host.unmount)
  host.render()
  const widths = host.nodes(node => node.type === 'i' && node.props.style).map(node => node.props.style.width)
  assert.deepEqual(widths, ['20%', '70%', '10%'])
})
