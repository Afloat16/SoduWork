import { getLocale, translateText as tx, localeMap, useLocale } from '../i18n.js'
import React, { useEffect, useId, useRef, useState } from 'react'
import { api } from '../api.js'
import { Icon, Modal, toast, SelectMenu } from '../ui.jsx'
import './model-runtime.css'

// Keep the browser form in sync with the Hub's high-side policy guards.
// These values replace the first runtime build's 256 request cap without
// making an accidental typo an unbounded admission policy.
const MAX_POLICY_CONCURRENCY = 4096
const MAX_POLICY_QUEUE = 4096
const MAX_POLICY_USER_QUEUE = 1024

const FIELDS = localeMap(() => ([
  ['globalConcurrent', '全站同时运行', 1, MAX_POLICY_CONCURRENCY],
  ['providerConcurrent', '每个服务同时运行', 1, MAX_POLICY_CONCURRENCY],
  ['keyConcurrent', '每把密钥同时运行', 1, MAX_POLICY_CONCURRENCY],
  ['modelConcurrent', '每个模型同时运行', 1, MAX_POLICY_CONCURRENCY],
  ['userConcurrent', '每人同时运行', 1, MAX_POLICY_CONCURRENCY],
  ['queueSize', '全站等待名额', 0, MAX_POLICY_QUEUE],
  ['userQueueSize', '每人等待名额', 0, MAX_POLICY_USER_QUEUE],
  ['queueTimeout', '最长排队（秒）', 1, 120],
  ['requestTimeout', '最长生成（秒）', 30, 3600],
  ['readTimeout', '最长无输出（秒）', 5, 600],
  ['connectTimeout', '连接超时（秒）', 1, 60],
]))

export default function ModelRuntime({ providers, models, catalogSearch, catalogActions, catalogSummary, catalogCounts }) {
  useLocale();
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState(null)
  const refreshRef = useRef(null)
  const [edit, setEdit] = useState(null)
  const [overviewOpen, setOverviewOpen] = useState(false)
  const overviewId = useId()
  const [servicesOpen, setServicesOpen] = useState(false)
  const servicesId = useId()
  useEffect(() => {
    let live = true
    let pending = false
    const refresh = async () => {
      if (pending || document.hidden) return
      pending = true
      try { const next = await api.modelRuntime(); if (live) { setData(next); setUpdatedAt(Date.now()); setError('') } }
      catch (e) { if (live) setError(e.message || tx("运行状态读取失败")) }
      finally { pending = false }
    }
    refreshRef.current = refresh
    refresh()
    const timer = setInterval(refresh, 5000)
    return () => { live = false; refreshRef.current = null; clearInterval(timer) }
  }, [])
  const metrics = data?.lastHour || {}
  const started = metrics.started || 0
  const loads = [
    { key: 'running', label: tx("正在生成"), value: data?.running, limit: data?.policy.globalConcurrent, limitLabel: tx("全站并发上限 {0}", [data?.policy.globalConcurrent ?? '—']) },
    { key: 'queued', label: tx("排队等待"), value: data?.queued, limit: data?.policy.queueSize, limitLabel: data?.policy.queueSize === 0 ? tx("未启用排队") : tx("全站排队上限 {0}", [data?.policy.queueSize ?? '—']) },
  ]
  const recent = [
    { key: 'wait', label: tx("平均排队等待"), value: data && started > 0 ? Math.round((metrics.waitMs || 0) / started) : null, unit: 'ms', note: !data ? (error ? tx("读取失败") : tx("读取中…")) : started > 0 ? tx("基于 {0} 次已开始请求", [started]) : tx("暂无已开始请求") },
    { key: 'timeout', label: tx("调用超时"), value: data ? metrics.timeout || 0 : null, unit: tx("次"), note: tx("连接、生成或输出等待超时"), issue: true },
    { key: 'queueTimeout', label: tx("排队超时"), value: data ? metrics.queueTimeout || 0 : null, unit: tx("次"), note: tx("等待超过排队时限"), issue: true },
    { key: 'rateLimited', label: tx("上游限流"), value: data ? metrics.rateLimited || 0 : null, unit: tx("次"), note: 'HTTP 429', issue: true },
  ]
  return <section className="model-runtime" aria-label={tx("模型运行情况")}>
    <div className="model-runtime-head">{catalogSearch || <h3>{tx("模型运行情况")}</h3>}
      <div className="model-runtime-actions">{catalogActions}
        <button className="btn btn-ghost xs" disabled={!data || !!error} onClick={() => setEdit(data)}>
          <Icon name="settings" />{tx("并发与等待")}</button></div></div>
    <div className="model-runtime-compact">
      <dl className="model-runtime-quick-stats">
        {catalogSummary && <>
          <div><dt><Icon name="plug" aria-hidden="true" />{tx("服务总数")}</dt><dd>{catalogCounts?.providers ?? '—'}</dd></div>
          <div><dt><Icon name="layers" aria-hidden="true" />{tx("模型总数")}</dt><dd>{catalogCounts?.models ?? '—'}</dd></div>
        </>}
        {loads.map(item => <div key={item.key} className={data && item.limit > 0 && item.value >= item.limit ? 'is-full' : ''}>
          <dt><Icon name={item.key === 'running' ? 'pulse' : 'activity'} aria-hidden="true" />{item.label}</dt>
          <dd>{item.value ?? '—'}</dd>
        </div>)}
      </dl>
      <button type="button" className="model-runtime-overview-toggle" aria-expanded={overviewOpen}
        aria-controls={overviewId} title={tx("查看目录配置，以及经 SoduWork 代理的实时请求与近一小时统计。")}
        onClick={() => setOverviewOpen(open => !open)}>
        {overviewOpen ? tx("收起概览") : tx("展开概览")}<Icon name="chevron" aria-hidden="true" />
      </button>
    </div>
    {error && <div className="model-runtime-state" role="alert"><div><b>{data ? tx("刷新失败，以下显示上次成功读取的数据。") : tx("运行状态暂不可用")}</b><span>{error}</span></div><button className="btn btn-ghost xs" onClick={() => refreshRef.current?.()}>{tx("重试")}</button></div>}
    <div id={overviewId} className="model-runtime-overview-body" hidden={!overviewOpen}>
    <div className={'model-runtime-metrics' + (catalogSummary ? ' with-catalog' : '')}>
      {catalogSummary}
      <section className="model-runtime-live model-runtime-dimension" aria-label={tx("实时负载")}>
        <header className="model-dimension-head"><Icon name="activity" /><h4>{tx("实时负载")}</h4><small>{tx("每 5 秒刷新")}</small></header>
        <div className="model-runtime-loads">
          {loads.map(item => <div key={item.key} className={'model-load-card' + (data && item.limit > 0 && item.value >= item.limit ? ' is-full' : '')}>
            <div className="model-load-value"><span>{item.label}</span><strong>{item.value ?? '—'}</strong></div>
            <small>{item.limitLabel}</small>
            {Number.isFinite(item.value) && item.limit > 0 ? <progress max={item.limit} value={Math.min(item.value, item.limit)} aria-label={item.label} /> : <div className="model-load-track" aria-hidden="true" />}
          </div>)}
        </div>
        <p className="model-dimension-note">{tx("服务、密钥、模型和用户的并发上限同时生效。")}</p>
        <small className="model-runtime-updated">{updatedAt ? tx("上次更新 {0}", [new Date(updatedAt).toLocaleTimeString(getLocale(), { hour12: false })]) : error ? tx("读取失败") : tx("正在读取运行状态…")}</small>
      </section>
      <section className="model-runtime-recent model-runtime-dimension" aria-label={tx("近一小时请求情况")}>
        <header className="model-dimension-head"><Icon name="chart" /><h4>{tx("近一小时请求情况")}</h4></header>
        <div className="model-runtime-history">
          {recent.map(item => <div key={item.key} className={'model-runtime-stat' + (item.issue && item.value > 0 ? ' has-issue' : '')}>
            <span>{item.label}</span><strong>{item.value == null ? '—' : item.value.toLocaleString(getLocale())}{item.value != null && <small>{item.unit}</small>}</strong><p>{item.note}</p>
          </div>)}
        </div>
      </section>
    </div>
    <div className="model-runtime-services">
      <button type="button" className="model-runtime-services-head" aria-expanded={servicesOpen}
        aria-controls={servicesId} onClick={() => setServicesOpen((open) => !open)}>
        <span className="model-runtime-services-title"><b>{tx("实时请求分布")}</b>
          <span className="model-runtime-services-count">{data ? tx("{0} 组", [data.groups?.length || 0]) : (error ? tx("读取失败") : tx("读取中…"))}</span></span>
        <span className="model-runtime-services-toggle">{servicesOpen ? tx("收起") : tx("展开")}<Icon name="chevron" aria-hidden="true" /></span>
      </button>
      <div id={servicesId} className="model-runtime-services-body" hidden={!servicesOpen}>
        {!data && !error && <p className="model-runtime-empty">{tx("正在读取运行状态…")}</p>}
        {data?.groups?.length ? <div className="model-runtime-table" tabIndex={0} role="region" aria-label={tx("实时请求分布")}><table><thead><tr><th>{tx("服务 / 模型")}</th><th>{tx("生成中")}</th><th>{tx("等待中")}</th></tr></thead>
          <tbody>{data.groups.map(g => <tr key={`${g.provider}:${g.model}`}><td>{g.provider} / {g.model}</td>
            <td>{g.running}</td><td>{g.queued}</td></tr>)}</tbody></table></div>
          : null}
        {data && !data.groups?.length && <p className="model-runtime-empty">{tx("当前没有正在生成或排队的请求")}</p>}
      </div>
    </div>
    </div>
    {edit && <CapacityForm initial={edit} providers={providers} models={models}
      onClose={() => setEdit(null)} onSaved={() => { setEdit(null); refreshRef.current?.() }} />}
  </section>
}

function CapacityForm({ initial, providers, models, onClose, onSaved }) {
  useLocale();
  const [policy, setPolicy] = useState(() => structuredClone(initial.policy))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [provider, setProvider] = useState(providers[0]?.id || '')
  const [model, setModel] = useState(models[0]?.id || '')
  const [invalid, setInvalid] = useState(null)
  const invalidInput = useRef(null)
  const overrides = useRef(null)
  const errorId = useId()
  useEffect(() => {
    if (invalid) invalidInput.current?.focus()
  }, [invalid])
  function validation(key) {
    return invalid?.key === key ? { ref: invalidInput, 'aria-invalid': true, 'aria-describedby': errorId } : {}
  }
  function feedback(key) {
    return invalid?.key === key && <span className="model-runtime-error" role="alert" id={errorId}>{invalid.message}</span>
  }
  function override(group, name, value) {
    setInvalid(null)
    setPolicy(prev => {
      const entries = { ...prev[group] }
      if (value === '') delete entries[name]
      else entries[name] = Number(value)
      return { ...prev, [group]: entries }
    })
  }
  async function save() {
    setError('')
    function check(key, label, value, min, max) {
      if (Number.isInteger(value) && value >= min && value <= max) return true
      setInvalid({ key, message: tx("{0}应为 {1}–{2} 的整数", [label, min, max]) })
      return false
    }
    for (const [key, label, min, max] of FIELDS) {
      if (!check(key, label, policy[key], min, max)) return
    }
    for (const [group, label, select] of [['providers', tx('服务并发上限'), setProvider], ['models', tx('模型并发上限'), setModel]]) {
      for (const [name, value] of Object.entries(policy[group])) {
        if (!check(group, label, value, 1, MAX_POLICY_CONCURRENCY)) {
          if (overrides.current) overrides.current.open = true
          select(name)
          return
        }
      }
    }
    setBusy(true); setInvalid(null)
    try {
      await api.saveModelRuntime({ policy, expectedRevision: initial.revision })
      toast(tx("已保存，新请求按新策略执行")); onSaved()
    } catch (e) { setError(e.message || tx("保存失败，当前输入已保留")) }
    finally { setBusy(false) }
  }
  return <Modal draft={policy} title={tx("并发与等待")} wide busy={busy} onClose={onClose} foot={dismiss => <>
    <button className="btn btn-ghost" disabled={busy} onClick={dismiss}>{tx("取消")}</button>
    <button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? tx("保存中…") : tx("保存")}</button></>}>
    <p className="muted">{tx("按模型服务实际额度设置。各项上限同时生效；已提交请求继续使用原策略。这里控制并发，不替代服务商的每分钟额度。")}</p>
    <div className="model-runtime-form">{FIELDS.map(([key, label, min, max]) => <label key={key} className="f-lbl">{label}
      <input className="f-in" type="number" min={min} max={max} step="1" value={policy[key]} required disabled={busy}
        {...validation(key)} onChange={e => {
          setInvalid(null)
          setPolicy({ ...policy, [key]: e.target.value === '' ? '' : Number(e.target.value) })
        }} />{feedback(key)}</label>)}</div>
    <details className="model-runtime-overrides" ref={overrides}><summary>{tx("为指定服务或模型设置不同上限")}</summary>
      <div className="model-runtime-form">
      <label className="f-lbl">{tx("服务")}<SelectMenu className="f-in" disabled={busy || !providers.length} value={provider}
        onChange={e => { setInvalid(null); setProvider(e.target.value) }}>
        {providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</SelectMenu></label>
      <label className="f-lbl">{tx("服务并发上限")}
      <input aria-label={tx("服务并发上限")} className="f-in" type="number" min="1" max={MAX_POLICY_CONCURRENCY} placeholder={tx("留空使用默认值")}
        disabled={busy || !provider} value={policy.providers?.[provider] ?? ''} {...validation('providers')}
        onChange={e => override('providers', provider, e.target.value)} />{feedback('providers')}</label>
      <label className="f-lbl">{tx("模型")}<SelectMenu className="f-in" disabled={busy || !models.length} value={model}
        onChange={e => { setInvalid(null); setModel(e.target.value) }}>
        {models.map(m => <option key={m.id} value={m.id}>{m.providerId} / {m.label || m.name}</option>)}</SelectMenu></label>
      <label className="f-lbl">{tx("模型并发上限")}
      <input aria-label={tx("模型并发上限")} className="f-in" type="number" min="1" max={MAX_POLICY_CONCURRENCY} placeholder={tx("留空使用默认值")}
        disabled={busy || !model} value={policy.models?.[model] ?? ''} {...validation('models')}
        onChange={e => override('models', model, e.target.value)} />{feedback('models')}</label>
      </div>
    </details>
    {error && <p className="model-runtime-error" role="alert">{error}</p>}
  </Modal>
}
