import React from 'react'
import { useLocale, serverMessage, localeMap } from '../i18n.js'
import { Icon } from '../ui.jsx'

export const FALLBACK_KINDS = localeMap(() => ([
  { key: 'hosted', name: '托管智能体', modelPick: false },
  { key: 'local:pi', name: 'Pi', modelPick: true },
  { key: 'local:opencode', name: 'OpenCode', modelPick: true },
  { key: 'local:codex', name: 'Codex', modelPick: false },
]))

export function updateSecretRef(refs, name, value) {
  const next = { ...refs }
  if (value) next[name] = value
  else delete next[name]
  return next
}

export function Field({ label, children }) {
  useLocale();
  return <div><label className="f-lbl">{label}</label>{children}</div>
}

export function NoticeList({ tone = '', title, items }) {
  useLocale();
  if (!items || !items.length) return null
  return <div className={'plugin-notice ' + tone}>
    <Icon name={tone === 'bad' ? 'alert' : 'shield'} />
    <div><b>{title}</b>{items.map((item, index) => <span key={index}>{serverMessage(item)}</span>)}</div>
  </div>
}
