import React, { useEffect, useRef } from 'react'
import { translateText as tx } from '../i18n.js'
import { api } from '../api.js'
import { Icon } from '../ui.jsx'
import './plugin-cover-preview.css'

const FORMATS = ['image/jpeg', 'image/png', 'image/webp']

export default function PluginCoverPreview({ image, status, error }) {
  // Never fetch a manifest URL or a user-entered link in the administrator's browser.
  const safe = image?.startsWith('data:image/webp;base64,')
  const state = status || (safe ? 'ready' : 'empty')
  return <div className="plugin-cover-preview" data-status={state}>
    {safe ? <img src={image} alt={tx('推荐封面')} /> : <span role={error ? 'alert' : 'status'}>
      {error || (state === 'loading' ? tx('正在校验封面…') : tx('请上传图片或填写图片链接'))}
    </span>}
  </div>
}

function readFile(file) {
  if (!FORMATS.includes(file.type) || !file.size || file.size > 2 * 1024 * 1024) {
    throw Error(tx('请上传不超过 2 MB 的 PNG、JPEG 或 WebP 静态图片'))
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(Error(tx('图片读取失败，请重新上传')))
    reader.readAsDataURL(file)
  })
}

function checkUrl(value) {
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return value.trim()
  } catch (_) { /* Show the same validation message for partial and unsupported URLs. */ }
  throw Error(tx('请填写有效的 HTTP(S) 封面地址'))
}

export function PluginCoverEditor({ pluginId, cover, setCover, required, canRemove, disabled, onReset }) {
  const input = useRef(null)
  const visible = required || cover.dirty || !!cover.image
  useEffect(() => {
    if (!visible || cover.status !== 'loading') return
    let live = true
    const timer = setTimeout(async () => {
      try {
        const upload = cover.file ? await readFile(cover.file) : null
        if (!live) return
        const body = upload ? { coverUpload: upload } : { coverUrl: checkUrl(cover.url) }
        const { coverImage, coverDigest, width, height } = await api.previewPluginCover(pluginId, body)
        if (!coverImage?.startsWith('data:image/webp;base64,')) throw Error(tx('封面加载失败，请检查图片地址'))
        if (live) setCover({ ...cover, status: 'ready', validated: true, image: coverImage, coverDigest, upload, width, height })
      } catch (error) {
        if (live) setCover({ ...cover, status: 'error', error: error.message })
      }
    }, cover.file ? 0 : 350)
    return () => { live = false; clearTimeout(timer) }
  }, [pluginId, visible, cover, setCover])

  function change(url, file) {
    setCover({ url, file, dirty: true, status: file || url.trim() ? 'loading' : 'empty' })
  }

  return <div className="plugin-cover-editor">
    <div className="plugin-cover-editor-title">
      <b>{tx('推荐封面')}{required && <span aria-hidden="true"> *</span>}</b>
      {cover.width && <span>{cover.width} × {cover.height} px</span>}
      {cover.dirty
        ? <button type="button" disabled={disabled} onClick={onReset}>{tx('撤销更改')}</button>
        : !required && canRemove && <button type="button" disabled={disabled}
          onClick={() => change('')}>{tx('移除封面')}</button>}
    </div>
    <div className="plugin-cover-editor-inputs">
      <input ref={input} type="file" hidden accept={FORMATS.join(',')} disabled={disabled}
        onChange={event => {
          const file = event.target.files[0]
          if (file) change('', file)
          event.target.value = ''
        }} />
      <button className="btn btn-ghost" type="button" disabled={disabled} onClick={() => input.current.click()}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V3M7 8l5-5 5 5M4 15v5h16v-5" /></svg>
        {tx('上传图片')}
      </button>
      <div className="plugin-cover-link">
        <input type="url" className="f-in" aria-label={tx('推荐封面地址')} value={cover.url} disabled={disabled}
          spellCheck={false} placeholder={tx('或粘贴公开图片链接')} onChange={event => change(event.target.value)} />
        {cover.url.trim() && <button type="button" disabled={disabled || (visible && cover.status === 'loading')}
          aria-label={tx('重新预览')} title={tx('重新预览')} onClick={() => change(cover.url)}>
          <Icon name="refresh" width="16" height="16" />
        </button>}
      </div>
    </div>
    <div className="plugin-cover-editor-help">
      {tx('建议 1200 × 500，配色柔和。静态 PNG、JPEG、WebP，≤ 2 MB。')}
      <br />{tx('宽 800–2400 px，高 320–1200 px，宽高比 16:9 至 3:1。')}
    </div>
    {visible && <PluginCoverPreview image={cover.image} status={cover.status} error={cover.error} />}
  </div>
}
