import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createComponentHarness } from './helpers/react-harness.mjs'

test('the gateway editor waits for the new revision and can recover from a failed post-save read', async t => {
  const initial = { baseUrl: 'https://model.example.test/v1', model: 'initial', revision: 'rev-1' }
  const updated = { ...initial, model: 'updated', revision: 'rev-2' }
  const reads = [], writes = [], saving = []
  const page = await createComponentHarness(new URL('../src/screens/LlmSettings.jsx', import.meta.url), {
    props: { embedded: true, onSavingChange: value => saving.push(value) },
    dependencies: {
      '../api.js': { api: {
        llmConfig: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
        saveLlmConfig: async body => { writes.push(body); return { ok: true } },
      } },
      '../ui.jsx': { ErrorState: 'error-state', Loading: 'loading', Icon: 'i', toast() {} },
    },
  })
  t.after(() => page.unmount())
  const button = () => page.nodes(node => node.type === 'button')[0]
  const fields = () => page.nodes(node => node.type === 'input')
  const changeModel = value => page.act(() => fields()[1].props.onChange({ target: { value } }))
  page.render()
  reads[0].resolve(initial)
  await page.flush()
  changeModel(updated.model)

  const first = button().props.onClick()
  await page.flush()
  assert.equal(writes[0].expectedRevision, 'rev-1')
  assert.equal(reads.length, 2)
  assert.deepEqual(saving, [true])
  assert.ok(fields().every(field => field.props.disabled))
  reads[1].reject(new Error('Configuration could not be refreshed'))
  await first
  assert.ok(button().props.disabled)
  const error = page.nodes(node => node.type === 'error-state')[0]
  assert.equal(error.props.msg, 'Configuration could not be refreshed')

  const reload = error.props.onRetry()
  assert.ok(button().props.disabled)
  reads[2].resolve(updated)
  await reload
  assert.ok(!button().props.disabled)
  changeModel('another-model')
  const second = button().props.onClick()
  await page.flush()
  assert.equal(writes[1].expectedRevision, 'rev-2')
  reads[3].resolve({ ...updated, model: 'another-model', revision: 'rev-3' })
  await second
  assert.equal(fields()[1].props.value, 'another-model')
})
