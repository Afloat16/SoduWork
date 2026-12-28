import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

test('bundled connector icons handle branded and generic templates without browser globals', async () => {
  const [result] = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: 'src/components/ConnectorIcon.jsx', formats: ['es'], fileName: 'connector' },
    },
  })
  const entry = result.output.find(chunk => chunk.isEntry)
  const { default: ConnectorIcon } = await import('data:text/javascript;base64,' + Buffer.from(entry.code).toString('base64'))
  assert.equal(ConnectorIcon({ value: { name: 'Files and directories' } }), null)
  const icon = ConnectorIcon({ value: { key: 'connector-figma' } })
  assert.equal(icon.props.children.type, 'img')
  // The Hub serves images under a self-only content security policy.
  const src = icon.props.children.props.src
  assert.match(src, /^\/figma(?:-[\w-]+)?\.svg$/)
  const asset = result.output.find(chunk => chunk.type === 'asset' && '/' + chunk.fileName === src)
  assert.ok(asset, 'the bundle must emit the referenced icon')
  assert.match(Buffer.from(asset.source).toString(), /<svg\b/)
})
