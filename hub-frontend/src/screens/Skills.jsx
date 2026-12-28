import { translateText as tx, useLocale } from '../i18n.js'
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
  const [access, setAccess] = useState('all')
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
  const total = new Set(rows.map(item => item.name).filter(Boolean)).size
  const dirty = !sameCapabilityPolicy(allowed, config.allowed || [])
  const { activeCount, unmatchedNames } = summarizeCapabilityPolicy(rows, allowed)
  const needle = query.trim().toLowerCase()
  const filtered = rows.filter((item) => {
    if (access !== 'all' && allowed.has(item.name) !== (access === 'open')) return false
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
    const { candidates } = importCandidates(preview?.items || [])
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
      <div className="cap-catalog-summary">
        {[
          ['layers', tx("已发现 Skill"), total],
          ['check', dirty ? tx("待保存开放数") : tx("已开放"), activeCount],
          ['users', tx("个人提交"), catalog.personalSubmissions?.length ?? catalog.summary?.personalSubmissions ?? 0],
          ['plug', tx("推荐连接器"), catalog.mcpTemplates?.length ?? catalog.summary?.mcpTemplates ?? 0],
        ].map(([icon, label, count]) => <div key={icon}>
          <Icon name={icon} aria-hidden="true" /><span>{label}</span><strong>{count}</strong>
        </div>)}
      </div>
      <div className="cap-admin-bar">
        <div className="cap-admin-tabs" role="group" aria-label={tx("能力目录")}>
          <button type="button" aria-pressed={tab === 'skills'} onClick={() => setTab('skills')}>
            <Icon name="layers" />Skill<span>{total}</span>
          </button>
          <button type="button" aria-pressed={tab === 'mcp'} onClick={() => setTab('mcp')}>
            <Icon name="plug" />{tx("连接器")}<span>{catalog.mcpTemplates?.length ?? catalog.summary?.mcpTemplates ?? 0}</span>
          </button>
        </div>
        {tab === 'skills' && can('integration.manage') && (
          <div className="cap-admin-actions">
            <SkillSharing onPublished={() => reloadWithEdits(policyEdits(allowed))} />
            <input ref={picker} type="file" multiple accept=".zip,.skill,application/zip" hidden onChange={pickSkill} />
            <button className="btn btn-primary" disabled={busy} onClick={() => picker.current?.click()}>
              <Icon name="plus" />{tx("导入公司 Skill")}
            </button>
          </div>
        )}
      </div>

      {tab === 'skills' && (
        <div className="cap-admin-tools">
          <FilterInput type="search" className="cap-admin-search" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder={tx("搜索名称、用途或来源")} />
          <div className="cap-admin-access" role="group" aria-label={tx("已发现的 Skill")}>
            <button type="button" aria-pressed={access === 'all'} onClick={() => setAccess('all')}>{tx("全部")}</button>
            <button type="button" aria-pressed={access === 'open'} onClick={() => setAccess('open')}>
              <span className="cap-open-label">{dirty ? tx("待保存开放数") : tx("已开放")}</span><span>{activeCount}</span>
            </button>
            <button type="button" aria-pressed={access === 'closed'} onClick={() => setAccess('closed')}>
              {tx("未开放")}<span>{total - activeCount}</span>
            </button>
          </div>
          {(needle || access !== 'all') && <span className="cap-result-count" role="status">{filtered.length}{tx(" 项")}</span>}
          {dirty && <div className="cap-policy-actions">
            <span className="cap-admin-dirty" role="status">{tx("开放策略有改动")}</span>
            <button className="btn btn-ghost btn-sm" disabled={busy}
              onClick={() => setAllowed(new Set(config.allowed || []))}>{tx("放弃改动")}</button>
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={reviewPolicy}>{tx("保存开放策略")}</button>
          </div>}
        </div>
      )}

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
      <div ref={workspaceRef} className="cap-admin-workspace"
        style={{ '--capability-min-height': `${workspaceMinimum}px` }}>
        {tab === 'skills' ? (
          <SkillCatalog saved={new Set(config.allowed || [])} rows={filtered} allowed={allowed} legacy={catalog} onToggle={toggle} disabled={busy}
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

// Only bundled skills have a known purpose. Custom skills use a neutral glyph.
const skillGlyphs = {
  'agent-product-design': ['layers', 'iris'], 'app-developer': ['grid', 'blue'],
  brainstorming: ['sparkle', 'gold'], 'browser-use': ['link', 'teal'],
  'code-review': ['shield', 'blue'], 'codebase-design': ['box', 'iris'],
  'computer-use': ['monitor', 'teal'], 'delivery-check': ['check', 'teal'],
  'diagnosing-bugs': ['pulse', 'rose'], 'dispatching-parallel-agents': ['tree', 'blue'],
  'domain-modeling': ['sitemap', 'iris'], 'executing-plans': ['activity', 'gold'],
  'finishing-a-development-branch': ['webhook', 'teal'], 'frontend-design': ['pencil', 'rose'],
  'grill-with-docs': ['file', 'gold'], grilling: ['search', 'blue'],
  'improve-codebase-architecture': ['layers', 'blue'], 'mcp-studio': ['plug', 'iris'],
  'mcp-tools': ['settings', 'teal'], office: ['file', 'blue'], pptx: ['chart', 'rose'],
  'product-incubator': ['sparkle', 'teal'], prototype: ['grid', 'iris'],
  'receiving-code-review': ['ticket', 'teal'], 'requesting-code-review': ['send', 'blue'],
  'resolving-merge-conflicts': ['tree', 'rose'], 'skill-studio': ['sparkle', 'iris'],
  'subagent-driven-development': ['users', 'blue'], 'systematic-debugging': ['pulse', 'gold'],
  task: ['check', 'teal'], tdd: ['activity', 'iris'], 'test-driven-development': ['activity', 'teal'],
  'using-git-worktrees': ['tree', 'gold'], 'using-superpowers': ['sparkle', 'rose'],
  'verification-before-completion': ['shield', 'teal'], wizard: ['sparkle', 'blue'],
  'writing-plans': ['pencil', 'gold'], 'writing-skills': ['pencil', 'iris'],
}

function SkillGlyph({ item }) {
  const bundled = item.sourceKey ? item.sourceKey === 'builtin' : item.builtIn
  const [icon, tone] = bundled && Object.hasOwn(skillGlyphs, item.name) ? skillGlyphs[item.name] : ['box', 'neutral']
  return <span className={'cap-glyph ' + tone} aria-hidden="true"><Icon name={icon} /></span>
}

function SkillCatalog({ saved, rows, allowed, legacy, onToggle, submissions, disabled }) {
  const uiLocale = useLocale();
  const [expandedName, setExpandedName] = useState(null)
  const origins = buildSubmissionOrigins(submissions)
  return (
    <div className={'cap-admin-body cap-admin-skill-body' + (submissions.length ? ' has-personal' : '')}>
      <section className="cap-admin-discovered">
        {rows.length === 0 ? (
          <div className="cap-admin-empty"><b>{tx("没有匹配的 Skill")}</b><span>{tx("导入标准技能包，或调整搜索条件。")}</span></div>
        ) : (
          <div className="cap-admin-grid" role="region" aria-label={tx("能力列表，可滚动")} tabIndex={0}>

            {rows.map((item) => {
              const on = allowed.has(item.name)
              const description = localizedSkillDescription(item, uiLocale)
              const source = sourceLabel(item, legacy)
              const original = description && item.description && description !== item.description
              const expanded = expandedName === item.name
              const changed = saved && saved.has(item.name) !== on
              const status = item.policyLocked ? tx("始终开放") : on ? tx("已开放") : tx("未开放")
              return (
                <article key={item.name} className="cap-skill-row">
                  <div className="cap-skill-line">
                    <div className="cap-skill-main">
                      <SkillGlyph item={item} />
                      <div className="cap-skill-copy">
                        <b title={item.name}>{item.name}</b>
                        <span className="cap-skill-description">{description || item.description || tx("暂无用途说明")}</span>
                      </div>
                    </div>
                    <span className="cap-skill-source" title={source}>{source}</span>
                    <span className="cap-skill-usage" title={tx("在用设备")}>
                      <Icon name="monitor" aria-hidden="true" />{tx("{0} 台在用", [item.inUse ?? 0])}
                    </span>
                    <span className="cap-skill-access">
                      {item.policyLocked && <span title={status}><Icon name="lock" aria-hidden="true" /></span>}
                      <button type="button" className="cap-admin-switch" title={status} aria-pressed={on}
                        aria-label={tx("开放 {0}", [item.name]) + ' · ' + status}
                        disabled={disabled || item.policyLocked} onClick={() => onToggle(item.name)} />
                      {changed && <span className="cap-change-dot" role="img" aria-label={tx("开放策略有改动")} title={tx("开放策略有改动")} />}
                    </span>
                    <button type="button" className="cap-skill-reveal" aria-expanded={expanded}
                      aria-label={tx("查看详情") + ' · ' + item.name} title={original ? tx("查看原文") : tx("查看详情")}
                      onClick={() => setExpandedName(expanded ? null : item.name)}>
                      <Icon name="chevron" aria-hidden="true" />
                    </button>
                  </div>
                  {expanded && <div className="cap-skill-details">
                    {original && <p><strong>{tx("原文")}</strong> {item.description}</p>}
                    <div>
                      <span>{status}</span>
                      {!item.portable && <span title={tx("目标 Runner 也必须安装同名 Skill；建议导入公司能力库固化版本")}>{tx("需执行机同名能力")}</span>}
                      {item.compatibility && <span>{tx("有环境要求")}{typeof item.compatibility === 'string' && ' · ' + item.compatibility}</span>}
                      {item.packageChecksum && <code title={tx("技能包内容指纹，客户端 v 徽章与其前 12 位一致即同一份")}>v {item.packageChecksum.slice(0, 12)}</code>}
                    </div>
                  </div>}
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
  return (
    <div className="cap-admin-body cap-admin-mcp-body" role="region" aria-label={tx("连接器")} tabIndex={0}>
      <McpServers templates={templates} />
    </div>
  )
}

function importCandidates(items) {
  const names = new Set()
  const duplicates = new Set()
  const candidates = items.filter((item, index) => {
    const name = String(item.skill?.name || '')
    if (!name || item.error) return false
    if (names.has(name)) {
      duplicates.add(index)
      return false
    }
    names.add(name)
    return true
  })
  return { candidates, duplicates }
}

function ImportPreview({ value, busy, existing, onClose, onImport }) {
  useLocale();
  const items = value.items || []
  const { candidates: ready, duplicates } = importCandidates(items)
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
            const duplicatePick = duplicates.has(index)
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
  useLocale();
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
