import { translateText as tx, localeMap, useLocale } from '../i18n.js'
import React, { useEffect, useRef, useState } from 'react'
import { api, can } from '../api.js'
import { FilterInput } from '../FilterControls.jsx'
import { useViewportHeight } from '../viewport-height.js'
import { useAsync, Loading, ErrorState, Icon, Modal, toast } from '../ui.jsx'
import McpServers from './McpServers.jsx'
import SkillSharing from './SkillSharing.jsx'
import { buildSubmissionOrigins, localizedSkillDescription, summarizeCapabilityPolicy, sameCapabilityPolicy } from './capability-catalog-model.js'
import './capability-center.css'

export default function Skills() {
  const uiLocale = useLocale();
  const data = useAsync(() => api.capabilityCatalog())
  const [allowed, setAllowed] = useState(null)
  const [tab, setTab] = useState('skills')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState(null)
  const [policyPreview, setPolicyPreview] = useState(null)
  const editsToRestore = useRef(null)
  const picker = useRef(null)
  // Measure the entire active body once. The two Skill sections share this
  // budget; neither list treats its sibling's changing height as page chrome.
  const workspaceMinimum = tab === 'skills' && data.data?.personalSubmissions?.length ? 760 : 460
  const workspaceRef = useViewportHeight(workspaceMinimum)

  useEffect(() => {
    if (!data.data) return
    const next = new Set(data.data.cfg?.allowed || [])
    if (editsToRestore.current) {
      const { added, removed } = editsToRestore.current
      const catalog = new Map((data.data.skills || []).map((item) => [item.name, item]))
      for (const name of added) if (catalog.has(name)) next.add(name)
      for (const name of removed) if (!catalog.get(name)?.policyLocked) next.delete(name)
      editsToRestore.current = null
    }
    setAllowed(next)
  }, [data.data])
  if (data.error && !data.data) return <ErrorState msg={data.error.message} onRetry={data.reload} />
  if (data.loading || !allowed) return <Loading />

  const catalog = data.data || {}
  const config = catalog.cfg || {}
  const rows = catalog.skills || []
  const summary = catalog.summary || {}
  const dirty = !sameCapabilityPolicy(allowed, config.allowed || [])
  const { activeCount, unmatchedNames } = summarizeCapabilityPolicy(rows, allowed)
  const filtered = rows.filter((item) => {
    const needle = query.trim().toLowerCase()
    return !needle || [item.name, localizedSkillDescription(item, uiLocale), item.description, sourceLabel(item, catalog)]
      .some((value) => String(value || '').toLowerCase().includes(needle))
  })

  function toggle(name) {
    setAllowed((current) => {
      const next = new Set(current)
      next.has(name) ? next.delete(name) : next.add(name)
      return next
    })
  }

  function removeUnmatched() {
    setAllowed((current) => new Set([...current].filter((name) => !unmatchedNames.includes(name))))
  }

  function policyEdits(proposed, replaced = new Set()) {
    const saved = new Set(config.allowed || [])
    return {
      added: [...proposed].filter((name) => !saved.has(name) && !replaced.has(name)),
      removed: [...saved].filter((name) => !proposed.has(name) && !replaced.has(name)),
    }
  }

  async function reloadWithEdits(changes) {
    editsToRestore.current = changes
    if (!await data.reload()) editsToRestore.current = null
  }

  async function refreshAfterConflict(error, draft, reviewedChanges) {
    if (error.status !== 409) return
    await reloadWithEdits(reviewedChanges || policyEdits(new Set(draft.allowed)))
  }

  async function reviewPolicy() {
    const cfg = { ...config, allowed: [...allowed] }
    setPolicyPreview({ cfg })
    setBusy(true)
    try {
      const impact = await api.previewCapabilityPolicy(cfg)
      setPolicyPreview({ cfg, impact })
    } catch (error) {
      setPolicyPreview(null)
      toast(tx("无法预览开放策略：") + error.message)
      await refreshAfterConflict(error, cfg)
    } finally {
      setBusy(false)
    }
  }

  async function save() {
    setBusy(true)
    try {
      await api.saveCapabilityPolicy(policyPreview.cfg)
      toast(tx("公司开放策略已保存，员工下一次执行生效"))
      await data.reload()
    } catch (error) {
      toast(tx("保存失败：") + error.message)
      await refreshAfterConflict(error, policyPreview.cfg, policyPreview.impact)
    } finally {
      setPolicyPreview(null)
      setBusy(false)
    }
  }

  async function pickSkill(event) {
    const files = [...(event.target.files || [])]
    event.target.value = ''
    if (!files.length) return
    if (files.length > 30) {
      toast(tx("一次最多选择 30 个 Skill 包"))
      files.length = 30
    }
    setBusy(true)
    const items = await Promise.all(files.map(async (file) => {
      try { return { file, ...(await api.preflightCapabilitySkill(file)) } }
      catch (error) { return { file, error: error.message } }
    }))
    setPreview({ items })
    setBusy(false)
  }

  async function importSkill() {
    const seen = new Set()
    const candidates = (preview?.items || []).filter((item) => {
      const name = String(item.skill?.name || '')
      if (!name || item.error || seen.has(name)) return false
      seen.add(name)
      return true
    })
    if (!candidates.length) return
    setBusy(true)
    const failed = []
    const replaced = new Set()
    let imported = 0
    for (const item of candidates) {
      try {
        const result = await api.importCapabilitySkill(item.file)
        // Only a changed package needs a fresh access decision after import.
        if (!result.sameVersion) replaced.add(item.skill.name)
        imported += 1
      } catch (error) {
        failed.push({ ...item, importError: error.message })
      }
    }
    toast(tx("已导入 ") + imported + tx(" 个 Skill") +
      (failed.length ? '，' + failed.length + tx(" 个失败") : tx("，开放后员工可用")))
    setPreview(failed.length ? { items: failed } : null)
    await reloadWithEdits(policyEdits(allowed, replaced))
    setBusy(false)
  }

  return (
    <div className="cap-admin">
      <section className="cap-admin-metrics" aria-label={tx("能力汇总")}>
        <Metric value={summary.skills ?? rows.length} label={tx("已发现 Skill")} />
        <Metric value={activeCount} label={dirty ? tx("待保存开放数") : tx("已开放")} tone="ok" />
        <Metric value={summary.personalSubmissions || 0} label={tx("个人提交")} />
        <Metric value={summary.mcpTemplates || 0} label={tx("推荐连接器")} />
      </section>

      <div className="cap-admin-bar">
        <div className="cap-admin-tabs">
          <button className={tab === 'skills' ? 'on' : ''} onClick={() => setTab('skills')}>Skill</button>
          <button className={tab === 'mcp' ? 'on' : ''} onClick={() => setTab('mcp')}>{tx("连接器")}</button>
        </div>
        {tab === 'skills' && (
          <>
            <FilterInput className="cap-admin-search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder={tx("搜索名称、用途或来源")} />
            <span className="ml-auto" />
            <input ref={picker} type="file" multiple accept=".zip,.skill,application/zip"
              hidden onChange={pickSkill} />
            {can('integration.manage') && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => picker.current?.click()}>
                <Icon name="plus" />{tx("导入公司 Skill")}</button>
            )}
            {dirty && <><span className="cap-admin-dirty">{tx("开放策略有改动")}</span>
              <button className="btn btn-ghost btn-sm" disabled={busy}
                onClick={() => setAllowed(new Set(config.allowed || []))}>{tx("放弃改动")}</button></>}
            <button className="btn btn-primary btn-sm" disabled={busy || !dirty} onClick={reviewPolicy}>
              {tx("保存开放策略")}
            </button>
          </>
        )}
      </div>

      {tab === 'skills' && unmatchedNames.length > 0 && (
        <section className="cap-admin-policy-warning" aria-label={tx("未匹配的开放项")}>
          <div className="cap-admin-policy-warning-head">
            <div><b>{tx("有 {0} 个开放项未匹配到当前目录", [unmatchedNames.length])}</b>
              <p>{tx("这些名称不计入已开放数量。可能已删除、改名或暂时不可见；请核对后移除，保存后生效。")}</p></div>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={removeUnmatched}>
              {tx("移除未匹配项")}</button>
          </div>
          <div className="cap-admin-unmatched-names" role="region" tabIndex={0} aria-label={tx("未匹配名称列表，可滚动")}>
            {unmatchedNames.map((name) => <code key={name}>{name}</code>)}
          </div>
        </section>
      )}
      {tab === 'skills' && can('integration.manage') && <SkillSharing onPublished={data.reload} />}
      <div ref={workspaceRef} className="cap-admin-workspace"
        style={{ '--capability-min-height': `${workspaceMinimum}px` }}>
        {tab === 'skills' ? (
          <SkillCatalog rows={filtered} allowed={allowed} legacy={catalog} onToggle={toggle} disabled={busy}
            submissions={catalog.personalSubmissions || []} />
        ) : (
          <McpArea templates={catalog.mcpTemplates || []} />
        )}
      </div>

      {policyPreview && (
        <PolicyPreview impact={policyPreview.impact} busy={busy} onSave={save}
          onClose={() => setPolicyPreview(null)} />
      )}
      {preview && (
        <ImportPreview value={preview} busy={busy} existing={new Set(rows.map((item) => item.name))}
          onClose={() => setPreview(null)} onImport={importSkill} />
      )}
    </div>
  )
}

function PolicyPreview({ impact, busy, onSave, onClose }) {
  return (
    <Modal className="cap-policy-preview" title={tx("开放策略变更预览")} busy={busy} onClose={onClose}
      foot={dismiss => <>
        <button className="btn btn-ghost" disabled={busy} onClick={dismiss}>{tx("取消")}</button>
        <span className="ml-auto" />
        <button className="btn btn-primary cap-policy-confirm" disabled={busy || !impact || !(impact.added.length || impact.removed.length)} onClick={onSave}>
          {busy && impact ? tx("保存中…") : tx("确认保存")}
        </button>
      </>}>
      {impact ? <>
        <p><strong>{tx("预计影响 {0} 台客户端，涉及 {1} 个部门", [impact.affectedClients, impact.affectedDepartments])}</strong></p>
        <p className="muted">{tx("按已激活客户端的 Skill 选择估算，每台只计一次。保存后，员工下次执行时应用新策略。")}</p>
        {[[tx("新增开放（{0}）", [impact.added.length]), impact.added, 'cap-policy-added'],
          [tx("移除开放（{0}）", [impact.removed.length]), impact.removed, 'cap-policy-removed']].map(([label, names, className]) => (
          <section className={className} key={className}>
            <strong>{label}</strong>
            {names.length > 0 && <div className="cap-admin-unmatched-names" role="region" aria-label={label} tabIndex={0}>
              {names.map((name) => <code key={name}>{name}</code>)}
            </div>}
          </section>
        ))}
      </> : <p role="status">{tx("正在计算影响范围…")}</p>}
    </Modal>
  )
}

function Metric({ value, label, tone = '' }) {
  const uiLocale = useLocale();
  return <span className={'cap-admin-metric ' + tone}><b>{Number(value || 0)}</b><small>{label}</small></span>
}

function SkillCatalog({ rows, allowed, legacy, onToggle, submissions, disabled }) {
  const uiLocale = useLocale();
  const origins = buildSubmissionOrigins(submissions)
  return (
    <div className={'cap-admin-body cap-admin-skill-body' + (submissions.length ? ' has-personal' : '')}>
      <section className="cap-admin-discovered">
        <div className="cap-admin-section-title">
          <div><b>{tx("已发现的 Skill")}</b><span>{tx("自动扫描 SoduWork 内置、公司导入与标准技能目录")}</span></div>
          <em>{rows.length}{tx(" 项")}</em>
        </div>
        {rows.length === 0 ? (
          <div className="cap-admin-empty"><b>{tx("没有匹配的 Skill")}</b><span>{tx("导入标准技能包，或调整搜索条件。")}</span></div>
        ) : (
          <div className="cap-admin-grid" role="region" aria-label={tx("能力列表，可滚动")} tabIndex="0">
            {rows.map((item) => {
              const on = allowed.has(item.name)
              const description = localizedSkillDescription(item, uiLocale)
              return (
                <article key={item.name} className={'cap-admin-card' + (on ? ' on' : '')}>
                  <span className="cap-admin-card-icon" aria-hidden="true"><b>{String(item.name || 'S').slice(0, 1).toUpperCase()}</b></span>
                  <div className="cap-admin-card-main">
                    <span className="cap-admin-card-title"><b title={item.name}>{item.name}</b>
                      <em title={sourceLabel(item, legacy)}>{sourceLabel(item, legacy)}</em></span>
                    <span className="cap-admin-card-desc">
                      {!description && item.description && <small>{tx("原文")} </small>}
                      {description || item.description || tx("暂无用途说明")}
                    </span>
                    {description && item.description && description !== item.description && (
                      <details className="cap-admin-original">
                        <summary>{tx("查看原文")}</summary>
                        <p>{item.description}</p>
                      </details>
                    )}
                    <span className="cap-admin-passport">
                      <i className={on ? 'ok' : ''}>{item.policyLocked ? tx("始终开放") : on ? tx("已开放") : tx("未开放")}</i>
                      <i>{item.inUse || 0}{tx(" 台 SoduWork 在用")}</i>
                      {!item.portable && <i title={tx("目标 Runner 也必须安装同名 Skill；建议导入公司能力库固化版本")}>{tx("需执行机同名能力")}</i>}
                      {item.compatibility && <i title={item.compatibility}>{tx("有环境要求")}</i>}
                      {item.packageChecksum && <i title={tx("技能包内容指纹，客户端 v 徽章与其前 12 位一致即同一份")}>{`v ${item.packageChecksum.slice(0, 12)}`}</i>}
                    </span>
                  </div>
                  <button type="button" className="cap-admin-switch" aria-label={tx("开放 {0}", [item.name])}
                    disabled={disabled || item.policyLocked} onClick={() => onToggle(item.name)} aria-pressed={on} />
                </article>
              )
            })}
          </div>
        )}
      </section>

      {submissions.length > 0 && (
        <section className="cap-admin-submissions">
          <div className="cap-admin-section-title">
            <div><b>{tx("员工个人 Skill")}</b><span>{tx("仅本人可用；同名 Skill 请按提交设备区分。")}</span></div>
            <em>{submissions.length}{tx(" 项")}</em>
          </div>
          <div className="cap-admin-submit-list" role="region" aria-label={tx("员工个人 Skill 列表，可滚动")} tabIndex={0}>
            {submissions.map((item) => {
              const origin = origins.get(item.ownerClientId)
              return (
                <div key={JSON.stringify([item.key, item.ownerClientId])}>
                  <span className="cap-admin-submit-copy"><b title={item.name}>{item.name}</b>
                    <small title={item.description}>{item.description}</small>
                    <small className="cap-admin-submit-origin" title={origin?.title || tx("来源设备未知")}>
                      {origin ? tx("提交设备：{0}", [origin.label]) : tx("来源设备未知")}
                    </small>
                  </span>
                  <em>{tx("个人作用域")}</em>
                </div>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}

function McpArea({ templates }) {
  const uiLocale = useLocale();
  return (
    <div className="cap-admin-body cap-admin-mcp-body" role="region" aria-label={tx("连接器")} tabIndex={0}>
      <div className="cap-admin-principle">
        <span><b>{tx("目录")}</b><small>{tx("自动出现，不自动授权")}</small></span>
        <i>→</i><span><b>{tx("配置并测一下")}</b><small>{tx("验证真实工具清单")}</small></span>
        <i>→</i><span><b>{tx("员工按需选择")}</b><small>{tx("执行时只注入最小集合")}</small></span>
      </div>
      <McpServers templates={templates} />
    </div>
  )
}

function ImportPreview({ value, busy, existing, onClose, onImport }) {
  const uiLocale = useLocale();
  const items = value.items || []
  const seen = new Set()
  const ready = items.filter((item) => {
    const name = String(item.skill?.name || '')
    if (!name || item.error || seen.has(name)) return false
    seen.add(name)
    return true
  })
  return (
    <Modal wide title={tx("导入公司 Skill")} icon="plug" busy={busy} onClose={onClose}
      foot={dismiss => <>
        <button className="btn btn-ghost" disabled={busy} onClick={dismiss}>{tx("取消")}</button>
        <span className="ml-auto" />
        <button className="btn btn-primary" disabled={busy || !ready.length} onClick={onImport}>
          {busy ? tx("正在导入…") : tx("导入 ") + ready.length + tx(" 个 Skill")}
        </button>
      </>}>
      <div className="cap-admin-import">
        <span className="eyebrow">{tx("预检通过")}</span>
        <h3>{ready.length}{tx(" 个 Skill 可以进入公司能力库")}</h3>
        <p>{tx("已完成包结构、SKILL.md 和路径安全检查。相同版本保持原开放状态，新建或更新的 Skill 需由管理员开放。")}</p>
        <div className="cap-skill-import-list">
          {items.map((item, index) => {
            const skill = item.skill || {}
            const duplicatePick = skill.name && items.slice(0, index).some((x) => x.skill?.name === skill.name)
            return (
              <div key={(item.file?.name || '') + index} className={'cap-skill-import-row' +
                (item.error || item.importError || duplicatePick ? ' bad' : '')}>
                <span><b>{skill.name || item.file?.name || tx("未命名包")}</b>
                  {item.sameVersion && <em>{tx("内容与当前版本一致")}</em>}
                  {!item.sameVersion && skill.name && existing.has(skill.name) && <em>{tx("更新公司版本")}</em>}
                  {item.willPause && <em>{tx("更新后暂停开放")}</em>}
                  {duplicatePick && <em>{tx("本次重复，跳过")}</em>}</span>
                <small>{item.error || item.importError || skill.description || tx("暂无说明")}</small>
                {skill.name && <i>{skill.fileCount || 0}{tx(" 个文件 · ")}{formatBytes(skill.unpackedBytes)} ·
                  {skill.hasScripts ? tx(" 含脚本，需审查") : tx(" 无脚本")}</i>}
              </div>
            )
          })}
        </div>
        <div className="int-hint">{tx("导入只进入公司能力库，")}<b>{tx("不会自动开放给员工")}</b>{tx("。请核对名称、说明和脚本后再保存开放策略。")}</div>
      </div>
    </Modal>
  )
}

function sourceLabel(item, data) {
  if (item.sourceKey === 'builtin') return tx("SoduWork 内置")
  if (item.sourceKey === 'company') return tx("公司能力库")
  if (item.source) return item.source
  if (item.scope === 'company') return tx("公司能力库")
  const root = String(item.root || '')
  if (root === data.homeRoot) return tx("本机技能库")
  if (/[\\/][.]claude[\\/]/.test(root)) return 'Claude Code'
  if (/[\\/][.]codex[\\/]/.test(root)) return 'Codex'
  if (/[\\/][.]pi[\\/]/.test(root)) return 'Pi'
  if (/[\\/][.]agents[\\/]/.test(root)) return tx("通用目录")
  return tx("SoduWork 内置")
}

function formatBytes(value) {
  const size = Number(value || 0)
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
  return (size / 1024 / 1024).toFixed(1) + ' MB'
}

/* Project-level Skill selection remains a narrow override editor. */
export function RepoSkills({ repoId, repoName }) {
  const uiLocale = useLocale();
  const [data, setData] = useState(null)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api.skills().then((result) => {
      setData(result)
      const own = ((result.cfg || {}).byRepo || {})[repoId]
      setSelected(own ? new Set(own) : null)
    }).catch(() => setData({ skills: [], cfg: {} }))
  }, [repoId])
  if (!data) return null
  const all = data.skills || []
  const company = (data.cfg || {}).allowed || []
  const own = selected !== null
  const shown = own ? [...selected] : company

  function discard() {
    const saved = data.cfg?.byRepo?.[repoId]
    setSelected(saved ? new Set(saved) : null)
    setOpen(false)
  }

  async function save(next) {
    setBusy(true)
    try {
      const config = { ...(data.cfg || {}) }
      const byRepo = { ...(config.byRepo || {}) }
      if (next === null) delete byRepo[repoId]
      else byRepo[repoId] = [...next]
      config.byRepo = byRepo
      const result = await api.saveSkills(config)
      setData({ ...data, cfg: result.cfg })
      setSelected(next)
      setOpen(false)
      toast(next === null ? tx("这个工程已改回公司默认") : tx("工程能力已保存"))
    } catch (error) { toast(tx("保存失败：") + error.message) }
    setBusy(false)
  }

  return (
    <>
      <div className="df-line">
        <b className="df-title">Skill</b>
        <span className="df-sum">
          {shown.length === 0 && <span className="df-chip">{tx("未配置")}</span>}
          {shown.map((name) => <span key={name} className={'df-chip' + (own ? ' own' : '')}>{name}</span>)}
          {!own && shown.length > 0 && <span className="df-chip">{tx("公司默认")}</span>}
        </span>
        <span className="ml-auto" />
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen(true)}>
          <Icon name="pencil" />{tx("配置")}</button>
      </div>
      {open && (
        <Modal draft={[...shown].sort()} wide title={'Skill · ' + (repoName || tx("这个工程"))} icon="plug" busy={busy} onClose={discard}
          foot={dismiss => <>
            <button className="btn btn-ghost" disabled={busy} onClick={() => save(null)}>{tx("改回公司默认")}</button>
            <span className="ml-auto" /><button className="btn btn-ghost" disabled={busy} onClick={dismiss}>{tx("取消")}</button>
            <button className="btn btn-primary" disabled={busy}
              onClick={() => save(selected || new Set(company))}>{busy ? tx("保存中…") : tx("保存")}</button>
          </>}>
          <div className="int-hint" style={{ marginBottom: 10 }}>{tx("工程配置会覆盖个人选择，但仍只能使用公司已经开放的 Skill。")}</div>
          <div className="intgrid">
            {all.filter((item) => company.includes(item.name)).map((item) => {
              const current = selected || new Set(company)
              const on = current.has(item.name)
              return (
                <label key={item.name} className={'sk-card' + (on ? ' on' : '')}>
                  <div className="sk-top"><span className="chk-inline sk-name">
                    <input type="checkbox" checked={on} onChange={() => {
                      const next = new Set(current)
                      next.has(item.name) ? next.delete(item.name) : next.add(item.name)
                      setSelected(next)
                    }} /><b>{item.name}</b>
                  </span></div>
                  <div className="sk-desc">{item.description}</div>
                </label>
              )
            })}
          </div>
        </Modal>
      )}
    </>
  )
}
