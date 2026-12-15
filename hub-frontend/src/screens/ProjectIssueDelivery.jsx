import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { api, can } from '../api.js'
import { getLocale, translateText as tx, useLocale } from '../i18n.js'
import { ErrorState, Loading, SelectMenu } from '../ui.jsx'
import './project-issue-delivery.css'

export function canConfigureIssueDelivery() {
  return can('task.dispatch') && can('integration.manage') && can('plugin.manage')
}

export function issueDeliveryDraft(settings = {}) {
  return {
    catalogId: settings.catalogId || '',
    repoId: settings.repoId || '',
    issueSyncEnabled: !!settings.issueSync?.enabled,
    autoRun: !!settings.autoRun,
    agentKind: settings.agentKind || '',
    bindingId: settings.bindingId || '',
    fallbackToOwner: !!settings.fallbackToOwner,
  }
}

function repositoryLabel(repo) {
  const provider = repo.provider === 'github' ? 'GitHub' : repo.provider === 'gitlab' ? 'GitLab' : ''
  return [provider, repo.fullName || repo.name || repo.id].filter(Boolean).join(' · ')
}

function RepositoryPicker({ draft, settings, onChange, optional, disabled }) {
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState(null)
  const [catalog, setCatalog] = useState([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const keyword = search.trim()
  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    const timer = setTimeout(async () => {
      try {
        const result = await api.repositoryCatalog('', keyword)
        if (active) setCatalog((result.items || []).filter((repo) => !repo.archived))
      } catch (cause) {
        if (active) setError(cause.message)
      } finally {
        if (active) setBusy(false)
      }
    }, keyword ? 250 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [keyword, retry])

  const mappings = (settings.repositories || []).filter((repo) => repo.catalogId === draft.catalogId)
  // Keep the selected repository identifiable, but never offer results from an older search.
  const choices = busy || error ? [] : catalog
  const selected = catalog.find((repo) => repo.id === draft.catalogId) ||
    (picked?.id === draft.catalogId ? picked : null)
  const configured = draft.catalogId === settings.catalogId ? settings.repository : null
  const preferred = selected || configured || mappings[0]
  const repo = mappings.find((item) => item.id === draft.repoId) || (mappings.length === 1 ? mappings[0] : null)
  const branch = repo?.branch || preferred?.defaultBranch || ''
  const mergeBranch = repo?.mergeBranch || preferred?.defaultBranch || ''
  const needsMapping = mappings.length > 1

  function choose(id) {
    const next = choices.find((item) => item.id === id)
    if (id === draft.catalogId || (id && !next)) return
    setPicked(next || null)
    if (!id) onChange({ ...issueDeliveryDraft() })
    else onChange({ ...draft, catalogId: id, repoId: '', issueSyncEnabled: true })
  }

  return <div className="pid-repository">
    <div className="pid-catalog-row">
      <label className="pid-field"><span>{tx('搜索仓库')}</span>
        <input className="f-in" type="search" value={search} disabled={disabled}
          onChange={(event) => setSearch(event.target.value)} placeholder={tx('仓库名称或路径')} />
      </label>
      <label className="pid-field"><span>{optional ? tx('代码仓库（可选）') : tx('代码仓库')}</span>
        <SelectMenu aria-label={tx('代码仓库')} className="f-in" value={draft.catalogId}
          disabled={disabled || busy} onChange={(event) => choose(event.target.value)}>
          <option value="">{optional ? tx('暂不接入代码仓库') : tx('请选择仓库')}</option>
          {draft.catalogId && !choices.some((repo) => repo.id === draft.catalogId) &&
            <option value={draft.catalogId}>{preferred ? repositoryLabel(preferred) : draft.catalogId}</option>}
          {choices.map((repo) => <option key={repo.id} value={repo.id}>{repositoryLabel(repo)}</option>)}
        </SelectMenu>
      </label>
    </div>
    {busy && <small role="status">{tx('读取中…')}</small>}
    {error && <div className="pid-inline" role="alert">
      <span>{error}</span><button className="btn btn-ghost btn-sm" type="button" disabled={disabled}
        onClick={() => setRetry((value) => value + 1)}>{tx('重新读取')}</button>
    </div>}
    {!busy && !error && !catalog.length && <small>{keyword ? tx('没有匹配的仓库') :
      tx('在仓库目录接入 GitHub 或 GitLab 仓库后，可在这里选择。')}</small>}
    {needsMapping && <label className="pid-field">
      <span>{tx('项目分支')}</span>
      <SelectMenu className="f-in" aria-label={tx('项目分支')} value={draft.repoId} disabled={disabled}
        onChange={(event) => onChange({ ...draft, repoId: event.target.value })}>
        <option value="">{tx('请选择项目分支')}</option>
        {mappings.map((item) => <option value={item.id} key={item.id}>{[item.name, item.branch].filter(Boolean).join(' · ')}</option>)}
      </SelectMenu>
    </label>}
    {draft.catalogId && branch && (!needsMapping || draft.repoId) &&
      <small>{tx('基线 {0} · 合并到 {1}', [branch, mergeBranch || branch])}</small>}
  </div>
}

function ProjectParticipants({ selected, people, ownerId, disabled, onChange }) {
  const users = new Map(people.map((user) => [user.id, user]))
  const selectable = people.filter((user) => user.id !== ownerId && !selected.includes(user.id))
  return <div className="pid-participants">
    <label className="pid-field"><span>{tx('可接单成员')}</span>
      <SelectMenu className="f-in" aria-label={tx('可接单成员')} value=""
        disabled={disabled || !selectable.length || selected.length >= 100}
        searchable searchPlaceholder={tx('搜索成员')} emptyText={tx('没有匹配的成员')}
        onChange={(event) => event.target.value && onChange([...selected, event.target.value])}>
        <option value="">{tx('添加成员')}</option>
        {selectable.map((user) => <option value={user.id} key={user.id}>
          {[user.name, user.username].filter(Boolean).join(' · ')}
        </option>)}
      </SelectMenu>
    </label>
    {selected.length > 0 && <ul>{selected.map((id) => {
      const name = users.get(id)?.name || id
      return <li key={id}><span>{name}</span>
        <button className="btn btn-ghost btn-sm" type="button" disabled={disabled}
          aria-label={tx('移除成员 {0}', [name])} onClick={() => onChange(selected.filter((item) => item !== id))}>×</button>
      </li>
    })}</ul>}
  </div>
}

export function IssueDeliveryFields({ draft, onChange, disabled, optional = false, settings = {}, people = [], ownerId = '' }) {
  useLocale()
  const fallbackHintId = useId()
  const workflows = settings.workflows || []
  const agents = settings.agents || []
  function setSync(enabled) {
    onChange({ ...draft, issueSyncEnabled: enabled, autoRun: enabled && draft.autoRun })
  }
  function setMembers(memberUserIds) {
    const original = settings.memberUserIds || []
    const next = { ...draft, memberUserIds }
    if (original.length === memberUserIds.length && original.every((id) => memberUserIds.includes(id))) {
      delete next.memberUserIds
    }
    onChange(next)
  }
  return <div className="pid-fields">
    <RepositoryPicker draft={draft} settings={settings} onChange={onChange} disabled={disabled} optional={optional} />
    {draft.catalogId && <>
      <label className="pid-switch">
        <input type="checkbox" checked={draft.issueSyncEnabled} disabled={disabled}
          onChange={(event) => setSync(event.target.checked)} />
        <span>{tx('自动同步 Issue')}</span>
      </label>
      <label className="pid-field pid-execution-mode"><span>{tx('执行方式')}</span>
        <SelectMenu className="f-in" aria-label={tx('执行方式')} value={draft.autoRun ? 'auto' : 'manual'}
          disabled={disabled || !draft.issueSyncEnabled}
          onChange={(event) => onChange({ ...draft, autoRun: event.target.value === 'auto' })}>
          <option value="manual">{tx('负责人安排')}</option>
          <option value="auto">{tx('自动交给 AI')}</option>
        </SelectMenu>
      </label>
      {draft.autoRun && <p className="pid-hint">{tx('已分配的 Issue 由可用执行机接单，提交后等待人工验收。')}</p>}
      <details className="pid-advanced">
        <summary>{tx('高级设置')}</summary>
        <div className="pid-catalog-row">
          <label className="pid-field"><span>{tx('执行底座')}</span>
            <SelectMenu className="f-in" aria-label={tx('执行底座')} value={draft.agentKind} disabled={disabled}
              onChange={(event) => onChange({ ...draft, agentKind: event.target.value })}>
              <option value="">{tx('沿用负责人设置')}</option>
              {draft.agentKind && !agents.some((agent) => agent.id === draft.agentKind) &&
                <option value={draft.agentKind}>{draft.agentKind}</option>}
              {agents.filter((agent) => agent.id).map((agent) =>
                <option value={agent.id} key={agent.id}>{agent.name || agent.id}</option>)}
            </SelectMenu>
          </label>
          <label className="pid-field"><span>{tx('交付流程')}</span>
            <SelectMenu className="f-in" aria-label={tx('交付流程')} value={draft.bindingId} disabled={disabled}
              onChange={(event) => onChange({ ...draft, bindingId: event.target.value })}>
              <option value="">{tx('人工验收后合并')}</option>
              {draft.bindingId && !workflows.some((workflow) => workflow.id === draft.bindingId) &&
                <option value={draft.bindingId}>{tx('当前绑定')}</option>}
              {workflows.filter((workflow) => workflow.id).map((workflow) =>
                <option value={workflow.id} key={workflow.id}>{[workflow.name, workflow.version].filter(Boolean).join(' · ')}</option>)}
            </SelectMenu>
          </label>
        </div>
        <label className="pid-switch">
          <input type="checkbox" checked={draft.fallbackToOwner} disabled={disabled}
            aria-describedby={draft.fallbackToOwner ? fallbackHintId : undefined}
            onChange={(event) => onChange({ ...draft, fallbackToOwner: event.target.checked })} />
          <span>{tx('未分配的 Issue 交给项目负责人')}</span>
        </label>
        {draft.fallbackToOwner && <p className="pid-hint" id={fallbackHintId}>
          {tx('GitLab 仓库需先在「仓库目录 → 配置 Issue 同步」中，将仓库成员关联到项目负责人。')}
        </p>}
        {(people.length > 0 || settings.memberUserIds?.length > 0) && <ProjectParticipants
          selected={draft.memberUserIds || settings.memberUserIds || []} people={people} ownerId={ownerId}
          disabled={disabled} onChange={setMembers} />}
      </details>
    </>}
  </div>
}

function Readiness({ checks = {} }) {
  const states = { ready: tx('就绪'), pending: tx('待就绪'), blocked: tx('需要处理'), disabled: tx('未启用') }
  return <dl className="pid-readiness" aria-label={tx('交付检查')}>
    {[['sync', tx('Issue 同步')], ['execution', tx('执行机')], ['delivery', tx('代码交付')]].map(([key, label]) => {
      const { state, detail } = checks[key] || {}
      return <div key={key}><dt>{label}</dt>
        <dd><span className="pid-check" data-state={state}>{states[state] || tx('等待检查')}</span>
          {detail && <small>{tx(detail)}</small>}</dd>
      </div>
    })}
  </dl>
}

export default function ProjectIssueDelivery({ project, initial, onSaved, children, people }) {
  useLocale()
  const [draft, setDraft] = useState(initial?.draft || null)
  const [status, setStatus] = useState({ settings: initial?.settings, loading: true, error: null })
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(initial?.error || '')
  const [notice, setNotice] = useState('')
  const pending = useRef(false)
  const mounted = useRef(false)
  const statusVersion = useRef(0)
  const refresh = useCallback(async () => {
    if (!mounted.current) return
    const version = ++statusVersion.current
    setStatus(current => ({ ...current, loading: true }))
    try {
      const settings = await api.projectIssueDelivery(project.id)
      if (version === statusVersion.current) setStatus({ settings, loading: false, error: null })
    } catch (cause) {
      if (version === statusVersion.current) setStatus(current => ({ ...current, loading: false, error: cause }))
    }
  }, [project.id])
  useEffect(() => {
    mounted.current = true
    refresh()
    return () => { mounted.current = false; statusVersion.current += 1 }
  }, [project.ownerUserId, refresh])
  const { settings } = status
  const editable = canConfigureIssueDelivery() && !project.isArchived && project.status === 'active'
  const data = draft || issueDeliveryDraft(settings || {})
  const mappings = (settings?.repositories || []).filter((repo) => repo.catalogId === data.catalogId)
  const mustSelectMapping = mappings.length > 1 && !mappings.some((repo) => repo.id === data.repoId)
  const hasChanges = !!draft && JSON.stringify(data) !== JSON.stringify(issueDeliveryDraft(settings || {}))

  async function save() {
    if (pending.current || !editable || !data.catalogId || mustSelectMapping) return
    pending.current = true
    setBusy('save'); setError(''); setNotice('')
    try {
      const value = await api.saveProjectIssueDelivery(project.id, data)
      statusVersion.current += 1
      setStatus({ settings: value, loading: false, error: null }); setDraft(null)
      setNotice(tx('自动化交付已保存。'))
      onSaved?.()
    } catch (cause) {
      setError(cause.message)
    } finally {
      pending.current = false
      setBusy('')
    }
  }

  async function runSync() {
    if (pending.current || !editable || !settings?.issueSync?.enabled || hasChanges) return
    pending.current = true
    setBusy('sync'); setError(''); setNotice('')
    try {
      const result = await api.runRepositoryIssueSync(settings.catalogId)
      if (result.ok === false) setError(result.issueSync?.lastError || tx('Issue 同步失败，请检查账号权限后重试。'))
      else setNotice(tx('本次已同步 {0} 条新需求。', [result.created || 0]))
    } catch (cause) {
      setError(cause.message)
    } finally {
      await refresh()
      pending.current = false
      setBusy('')
    }
  }

  if (!settings && status.loading) return <Loading />
  if (!settings) return <ErrorState onRetry={refresh} />
  return <section className="pid-panel">
    <header className="pid-heading"><h3>{tx('自动化交付')}</h3>
      <button className="btn btn-ghost btn-sm" type="button" disabled={!!busy || status.loading}
        onClick={() => { if (!pending.current) return refresh() }}>{tx('刷新状态')}</button>
    </header>
    <Readiness checks={hasChanges ? {} : settings?.checks} />
    {children}
    <IssueDeliveryFields settings={settings} draft={data} disabled={!editable || !!busy}
      onChange={next => { setDraft(next); setNotice(''); setError('') }}
      people={people} ownerId={project.ownerUserId} />
    {settings?.issueSync?.lastSuccessAt && <small className="pid-hint">
      {tx('最近同步')} · {new Date(settings.issueSync.lastSuccessAt).toLocaleString(getLocale())}
    </small>}
    {(error || status.error) && <p role="alert" className="pid-error">{error || status.error?.message}</p>}
    {notice && <p role="status" className="pid-notice">{notice}</p>}
    {editable && <footer className="pid-actions">
      {settings?.issueSync?.enabled && hasChanges && <small className="pid-hint">{tx('请先保存设置，再立即同步。')}</small>}
      {settings?.issueSync?.enabled && <button className="btn btn-ghost" type="button"
        disabled={!!busy || hasChanges} onClick={runSync}>{busy === 'sync' ? tx('同步中…') : tx('立即同步 Issue')}</button>}
      <button className="btn btn-primary" type="button"
        disabled={!!busy || !data.catalogId || mustSelectMapping} onClick={save}>
        {busy === 'save' ? tx('保存中…') : tx('检查并保存')}
      </button>
    </footer>}
  </section>
}
