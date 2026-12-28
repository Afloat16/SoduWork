import { t, translateText as tx, useLocale } from './i18n.js'
import React, { useEffect, useId, useState } from 'react'
import { api, setToken, setUser } from './api.js'

function blockAccountLineBreak(event) {
  if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') event.preventDefault()
}

function updateSingleLineAccount(event, setAccount) {
  const input = event.currentTarget
  const raw = input.value
  const value = raw.replace(/[\r\n]/g, '')
  if (value === raw) {
    setAccount(value)
    return
  }
  const start = typeof input.selectionStart === 'number' ? input.selectionStart : raw.length
  const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start
  const nextStart = start - (raw.slice(0, start).match(/[\r\n]/g) || []).length
  const nextEnd = end - (raw.slice(0, end).match(/[\r\n]/g) || []).length
  setAccount(value)
  const restore = () => {
    if (document.activeElement !== input) return
    try { input.setSelectionRange(Math.max(0, nextStart), Math.max(0, nextEnd)) } catch (_) {}
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
  else setTimeout(restore, 0)
}

export default function Login({ onLogin, onBack, initialError = '' }) {
  useLocale()
  const formId = useId()
  const [user, setAccount] = useState('')
  const [pass, setPass] = useState('')
  const [revealed, setRevealed] = useState(false)
  const [submitError, setErr] = useState(null)
  const err = submitError ?? initialError
  const [busy, setBusy] = useState(false)
  const [providers, setProviders] = useState([])
  useEffect(() => {
    let active = true
    api.authProviders().then(r => { if (active) setProviders(r.items || []) }).catch(() => {})
    return () => { active = false }
  }, [])
  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setErr(''); setBusy(true)
    try {
      const result = await api.login(user.trim(), pass)
      setToken(result.token); setUser(result.user); onLogin()
    } catch (error) {
      if (error?.status === 403) setErr(t('login.restricted'))
      else if (error?.status === 401) setErr(tx('账号或密码不正确'))
      else setErr(error?.message || tx('登录失败，请稍后重试'))
    } finally { setBusy(false) }
  }
  return <div className="public-login">
    <main className="public-login-main">
      <form onSubmit={submit} className="login-card" aria-labelledby={`${formId}-title`} aria-busy={busy}>
        <h1 className="login-title" id={`${formId}-title`}>
          <img src="/soduwork.png" alt="" className="logo-box" />
          {t('brand.admin')}
        </h1>
        {err && <div id={`${formId}-error`} className="login-error" role="alert">{err}</div>}
        {providers.length > 0 && <div className="login-sso">{providers.map(item => <button type="button" className="login-sso-button" key={item.key} disabled={busy} onClick={() => window.location.assign(item.startUrl)}><span className="login-sso-mark" aria-hidden="true">S</span><span>{tx('使用 {0} 登录', [item.name])}</span><b aria-hidden="true">→</b></button>)}<div className="login-divider"><span>{tx('或使用 SoduWork 账号')}</span></div></div>}
        <div className="login-field"><label className="f-lbl" htmlFor={`${formId}-account`}>{tx('账号')}</label><input id={`${formId}-account`} className="f-in" name="username" autoComplete="username" value={user} onBeforeInput={blockAccountLineBreak} onChange={event => updateSingleLineAccount(event, setAccount)} placeholder={tx('输入你的账号')} autoCapitalize="none" spellCheck={false} required autoFocus aria-describedby={err ? `${formId}-error` : undefined} /></div>
        <div className="login-field"><label className="f-lbl" htmlFor={`${formId}-password`}>{tx('密码')}</label><div className="login-password"><input id={`${formId}-password`} className="f-in" name="password" autoComplete="current-password" type={revealed ? 'text' : 'password'} value={pass} onChange={event => setPass(event.target.value)} placeholder={tx('输入你的密码')} required aria-describedby={err ? `${formId}-error` : undefined} /><button className="login-password-toggle" type="button" onClick={() => setRevealed(!revealed)} aria-label={revealed ? tx('隐藏密码') : tx('显示密码')} aria-pressed={revealed}>{revealed ? tx('隐藏') : tx('显示')}</button></div></div>
        <button type="submit" className="login-submit" disabled={busy}>{busy ? tx('正在登录…') : tx('进入控制台')}<span aria-hidden="true">→</span></button>
        <details className="login-help">
          <summary>{tx('忘记密码？')}</summary>
          <p>{tx('已绑定邮箱的账号可在同一 Hub 的 SoduWork 客户端登录页选择「忘记密码」，通过邮件重置。')}</p>
          <p>{tx('企业单点登录账号请在身份平台找回密码。其他账号请联系有成员管理权限的管理员，在成员列表中编辑账号并重置密码。')}</p>
        </details>
      </form>
      {onBack && <button type="button" className="public-login-back" onClick={onBack}>
        <span aria-hidden="true">←</span>{tx('返回 SoduWork 首页')}
      </button>}
    </main>
  </div>
}
