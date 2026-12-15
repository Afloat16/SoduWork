import './helpers/chinese-locale.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import * as marked from 'marked'
import DOMPurify from 'dompurify'
import { createComponentHarness } from './helpers/react-harness.mjs'

for (const user of [null, { isSuper: false, permissions: ['identity.manage'] }]) {
  test(`legal editor refuses ${user ? 'ordinary administrators' : 'missing accounts'} before loading drafts`, async t => {
    const calls = []
    const page = await createComponentHarness(new URL('../src/screens/LegalDocuments.jsx', import.meta.url), { dependencies: {
      marked,
      dompurify: { default: DOMPurify, __esModule: true },
      '../api.js': { getUser: () => user, api: { legalDocument: async kind => { calls.push(kind); return {} } } },
      '../ui.jsx': { toast() {} },
      './LegalDocumentImport.jsx': { default: 'LegalDocumentImport', __esModule: true },
      './legal-documents.css': {},
      turndown: {}, 'turndown-plugin-gfm': {},
      '../../../client/components/client-auth/legal-html.js': {},
      '../../../client/components/client-auth/legal-html.css': {},
    } })
    t.after(() => page.unmount())
    page.render(); await page.flush()
    assert.deepEqual(calls, [])
    assert.equal(page.nodes(node => node.props.role === 'status')[0].props.children, '协议维护需要超级管理员权限')
    assert.equal(page.nodes(node => ['input', 'textarea', 'select', 'button'].includes(node.type)).length, 0)
  })
}

test('publishing invalidates empty history even when the first read fails', async t => {
  let page
  const previousWindow = globalThis.window
  globalThis.window = new EventTarget()
  t.after(() => {
    page?.unmount()
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  })
  const draft = { action: 'notice', defaultLocale: 'zh-CN', translations: {
    'zh-CN': { title: '隐私政策', summary: '更新说明', content: '正文', format: 'text' },
  } }
  let published = 0, failNextRead = false
  const api = {
    async legalDocument(kind) {
      if (failNextRead) {
        failNextRead = false
        throw new Error('History unavailable')
      }
      const history = published ? [{ id: 1, version: 'v1', locales: ['zh-CN'], effectiveAt: '2026-01-01' }] : []
      return { kind, draft, history, currentLocales: ['zh-CN'], currentId: published || null, revision: 1 + published }
    },
    async publishLegalDocument(kind) {
      assert.equal(kind, 'privacy')
      published++
      failNextRead = true
    },
  }
  page = await createComponentHarness(new URL('../src/screens/LegalDocuments.jsx', import.meta.url), {
    exportName: 'LegalEditor', privateExports: ['LegalEditor'], props: { uiLocale: 'zh-CN' },
    dependencies: {
      marked, dompurify: { default: DOMPurify, __esModule: true },
      '../api.js': { api, getUser: () => ({ isSuper: true }) },
      '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', SelectMenu: 'SelectMenu', toast() {} },
      './LegalDocumentImport.jsx': { default: 'LegalDocumentImport', __esModule: true },
      './legal-documents.css': {}, turndown: {}, 'turndown-plugin-gfm': {},
      '../../../client/components/client-auth/legal-html.js': {},
      '../../../client/components/client-auth/legal-html.css': {},
    },
  })
  const click = async (text, root) => {
    const button = page.nodes(node => node.type === 'button' && node.props.children === text, root)[0]
    assert.ok(button && !button.props.disabled, text)
    page.act(() => button.props.onClick())
    await page.flush()
  }
  page.render()
  await page.flush()
  await click('隐私政策')
  await click('用户端预览')
  await click('确认本语言并继续')
  await click('核对发布')
  await click('确认发布', page.nodes(node => node.type === 'Modal')[0].props.foot)
  assert.equal(published, 1)
  assert.equal(page.nodes(node => node.props.role === 'alert').length, 1)
  assert.equal(page.nodes(node => node.props.children === '尚未发布新版本，客户端继续使用现有协议。').length, 0)
  await click('重新加载')
  assert.equal(page.nodes(node => node.props.children === 'v1').length, 1)
  assert.equal(page.nodes(node => node.props.role === 'alert').length, 0)
  assert.equal(published, 1)
})
