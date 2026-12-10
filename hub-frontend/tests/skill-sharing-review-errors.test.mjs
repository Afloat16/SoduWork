import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createComponentHarness } from './helpers/react-harness.mjs'

test('a failed review stays visible as the reviewer browses the package', async t => {
  const item = { id: 'submission', name: 'Fixture skill', status: 'pending', checksum: 'fixture-content-hash' }
  const files = [{ path: 'SKILL.md' }, { path: 'notes.md' }]
  let reviewAttempts = 0, completed = 0
  const page = await createComponentHarness(new URL('../src/screens/SkillSharing.jsx', import.meta.url), {
    exportName: 'ReviewDialog', privateExports: ['ReviewDialog'],
    props: { item, onClose() {}, onReviewed: () => { completed++ } },
    dependencies: {
      '../api.js': { api: {
        skillSubmissionContent: async (_id, _checksum, path) => ({ kind: 'text', text: path }),
        reviewSkillSubmission: async () => {
          if (++reviewAttempts === 1) throw new Error('Publication could not be saved')
          return { allowed: true }
        },
      } },
      '../ui.jsx': { useAsync: () => ({ data: { submission: item, fileCount: files.length, files } }),
        Modal: 'dialog', Icon: 'i', toast() {} },
      './skill-sharing.css': {},
    },
  })
  t.after(() => page.unmount())
  page.render()
  await page.flush()
  page.act(() => page.nodes(node => node.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } }))
  const approve = () => {
    const footer = page.nodes(node => node.type === 'dialog')[0].props.foot
    return page.nodes(node => node.type === 'button' && node.props.children === '审核并发布', footer)[0]
  }
  const alert = () => page.nodes(node => node.props.role === 'alert')[0]
  await approve().props.onClick()
  assert.ok(alert())
  assert.equal(page.nodes(node => node.type === 'button', alert()).length, 0)
  page.act(() => page.nodes(node => node.props['data-review-file'] === 'notes.md')[0].props.onClick())
  await page.flush()
  assert.equal(alert()?.props.children, 'Publication could not be saved')
  assert.equal(page.nodes(node => node.type === 'pre')[0].props.children, 'notes.md')

  await approve().props.onClick()
  assert.equal(reviewAttempts, 2)
  assert.equal(completed, 1)
  assert.equal(alert(), undefined)
})
