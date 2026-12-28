import { translateText as tx, localeMap, getLocale, useLocale } from '../i18n.js'
import React from 'react'
import { api, can } from '../api.js'
import { useViewportHeight } from '../viewport-height.js'
import { useAsync, Loading, ErrorState, AUTO, Icon, navTo } from '../ui.jsx'
import './overview.css'
import { requirementPercent, requirementSummary } from './requirement-governance.js'

const COLORS = ['var(--accent)', 'var(--c-green)', 'var(--c-orange)', 'var(--c-rose)', 'var(--c-purple, #8b70d2)', 'var(--ink-3)']

function SourceRing({ rows, total }) {
  let offset = 0
  return <div className="gov-source-ring" aria-hidden="true">
    <svg viewBox="0 0 120 120">
      {rows.map(({ key, count }, index) => {
        const start = offset, size = count * 100 / total
        offset += size
        return <circle key={key} cx="60" cy="60" r="50" pathLength="100" stroke={COLORS[index % COLORS.length]}
          strokeDasharray={`${size} ${100 - size}`} strokeDashoffset={-start} />
      })}
    </svg>
    <div><b>{total.toLocaleString(getLocale())}</b><small>{tx("需求池")}</small></div>
  </div>
}

// Aggregate stable source identities; translated labels never decide membership.
const SYSTEM_SOURCES = localeMap(() => ({
  local: '本地新建', dispatch: '平台下发', automation: '定时派活',
  'cloud-conversation': '云端对话', 'conversation-handoff': '对话接力',
}))
function overviewSource(task) {
  const origin = !task.origin && task.source === '定时派活' ? 'automation' : task.origin
  if (Object.hasOwn(SYSTEM_SOURCES, origin)) return { key: 'system:' + origin, label: SYSTEM_SOURCES[origin] }
  // Integration names are business data, even when they match a translated label.
  const name = task.source || task.origin
  return { key: 'external:' + JSON.stringify([task.origin || '', name || '']), label: name || tx('未知来源') }
}
export function overviewSourceLabel(task) { return overviewSource(task).label }

function Metric({ label, value, note, tone = '', icon }) {
  return <article className={'gov-metric ' + tone}>
    <span><Icon name={icon} />{label}</span><b>{value.toLocaleString(getLocale())}</b><small>{note}</small>
  </article>
}

function AttentionRow({ tone, label, value, note, children }) {
  return <article className={'gov-attention-row ' + tone}>
    <span className="gov-attention-dot" />
    <div><b>{label}</b>{note && <small>{note}</small>}</div>
    {children}<strong>{value}</strong>
  </article>
}
export default function Overview() {
  useLocale()
  // Keep department and attention sections tall enough for their primary rows.
  // Scroll the page on short windows rather than compressing these sections.
  const mainGridRef = useViewportHeight(460)
  const mayViewClients = can('client.view')
  const mayViewTasks = can('task.view')
  const mayManageIntegrations = can('integration.manage')
  const mayManageBindings = can('binding.manage')
  const mayViewOperations = can('operations.view')
  const hasDepartmentScope = mayViewClients && can('org.manage') && can('user.manage')

  // Skip unauthorized dimensions and report authorized request failures instead of substituting zero data.
  const clients = useAsync(() => mayViewClients ? api.clients() : Promise.resolve([]), AUTO)
  const tasks = useAsync(() => mayViewTasks ? api.tasks() : Promise.resolve([]), AUTO)
  const ints = useAsync(() => mayManageIntegrations ? api.integrations() : Promise.resolve([]), AUTO)
  const unassigned = useAsync(() => mayManageBindings ? api.unassigned() : Promise.resolve([]), AUTO)
  const orgs = useAsync(() => hasDepartmentScope ? api.orgs() : Promise.resolve([]))
  const users = useAsync(() => hasDepartmentScope ? api.users() : Promise.resolve([]))
  const operations = useAsync(() => mayViewOperations ? api.operationsOverview() : Promise.resolve(null), AUTO)
  const sources = [clients, tasks, ints, unassigned, orgs, users, operations]
  if (sources.some((source) => source.loading)) return <Loading />
  const failed = sources.find((source) => source.error)
  if (failed) return <ErrorState msg={failed.error.message} onRetry={() => sources.forEach((source) => source.reload())} />

  // Explain missing operational permissions rather than rendering an all-zero dashboard.
  if (!mayViewTasks && !mayViewClients) {
    return (
      <div className="card">
        <div className="gov-empty">
          <b>{tx("你的账号暂无运营数据权限")}</b>
          {tx("如需查看，请联系管理员为你的角色分配相应权限点。")}
        </div>
      </div>
    )
  }

  const registrations = clients.data || []
  const cl = registrations.filter((c) => !c.inventoryHistory), it = ints.data || [], ua = unassigned.data || []
  const now = Date.now()
  const summary = requirementSummary(tasks.data || [], now)
  const tk = summary.active
  const ol = orgs.data || [], ul = users.data || []
  const online = cl.filter((c) => c.online).length

  // Overall risk and completion.
  const { done, overdue, failed: stuck } = summary

  // Aggregate members by their direct department.
  const orgName = new Map(ol.map((o) => [o.id, o.name]))
  const userOrg = Object.create(null); ul.forEach((u) => { userOrg[u.id] = u.orgId })
  const clientUser = Object.create(null); registrations.forEach((c) => { clientUser[c.id] = c.ownerUserId })
  const dept = Object.create(null)
  const ensure = (oid) => {
    if (!dept[oid]) dept[oid] = { oid, name: oid === '__none__' ? tx("未归属 SoduWork") : (orgName.get(oid) || tx("未命名部门")), members: new Set(), boxes: 0, online: 0, tasks: [] }
    return dept[oid]
  }
  ul.forEach((u) => { if (u.orgId) ensure(u.orgId).members.add(u.id) })
  cl.forEach((c) => { const oid = userOrg[c.ownerUserId]; if (oid) { const d = ensure(oid); d.boxes++; if (c.online) d.online++ } })
  tk.forEach((t) => {
    const oid = userOrg[clientUser[t.ownerClientId]] || userOrg[t.assigneeUserId]
      || (orgName.has(t.poolOrgId) ? t.poolOrgId : '__none__')
    ensure(oid).tasks.push(t)
  })
  const deptRows = hasDepartmentScope ? Object.values(dept)
    .map((d) => {
      const { total, done, overdue, failed, risk, rate } = requirementSummary(d.tasks, now)
      return { ...d, members: d.members.size, total, open: total - done, overdue, stuck: failed, risk, done, rate }
    })
    .filter((d) => d.total > 0 || d.members > 0)
    .sort((a, b) => b.risk - a.risk || b.total - a.total) : []

  // Source distributions.
  const by = new Map()
  tk.forEach((task) => {
    const source = overviewSource(task)
    const row = by.get(source.key) || { ...source, count: 0 }
    row.count++
    by.set(source.key, row)
  })
  const rows = [...by.values()].sort((a, b) => b.count - a.count)
  const pendingApprovals = operations.data?.work?.pendingApprovals ?? 0
  const onlineRate = requirementPercent(online, cl.length)
  return (
    <section className="gov-page">
      <div className="gov-ledger" aria-label={tx("核心治理指标")}>
        <Metric icon="layers" label={tx("需求池")} value={tk.length} note={tx("待整理与澄清 {0} · 已关闭 {1}", [summary.preparing, summary.closed])} />
        <Metric icon="check" label={tx("需求交付率")} value={requirementPercent(done, tk.length)} note={tx("{0} / {1} 已交付，不含已关闭", [done, tk.length])} tone="good" />
        <Metric icon="alert" label={tx("需求风险")} value={summary.risk} note={tx("逾期 {0} · 执行异常 {1}", [overdue, stuck])} tone={summary.risk ? 'risk' : 'good'} />
        {mayViewClients && <Metric icon="monitor" label={tx("SoduWork 在线率")} value={onlineRate} note={tx("{0} / {1} 台在线", [online, cl.length])} tone={online < .6 * cl.length ? 'warn' : 'online'} />}
      </div>

      <div ref={mainGridRef} className="gov-main-grid">
        <section className="gov-section gov-departments">
          <header><div><h3>{tx("部门需求态势")}</h3></div><small>{tx("按风险优先排列")}</small></header>
          {!hasDepartmentScope && <div className="gov-empty">{tx("当前角色没有完整的组织、用户与执行网络查看权限，因此不展示可能失真的部门统计。")}</div>}
          {hasDepartmentScope && deptRows.length === 0 && <div className="gov-empty">{tx("作用域内暂无部门数据。")}</div>}
          {deptRows.length > 0 && <div className="gov-dept-table" tabIndex={0} role="region" aria-label={tx("部门需求态势")}>
            <div className="gov-dept-head"><span>{tx("部门与在线情况")}</span><span>{tx("完成进度")}</span><span>{tx("需求")}</span><span>{tx("风险")}</span></div>
            {deptRows.map((d) => <article key={d.oid} className={d.risk ? 'has-risk' : ''}>
              <div className="gov-dept-name"><b title={d.name}>{d.name}</b><small>{tx("{0} 人 · SoduWork {1}/{2} 在线", [d.members, d.online, d.boxes])}</small></div>
              <div className="gov-dept-progress"><span><i style={{ width: d.rate + '%' }} /></span><b>{requirementPercent(d.done, d.total)}</b></div>
              <div className="gov-dept-count"><b data-label={tx("需求")}>{d.total}</b><small>{tx("{0} 未完成", [d.open])}</small></div>
              <div className="gov-dept-risk"><b data-label={tx("风险")}>{d.risk}</b><small>{tx("逾期 {0} · 执行异常 {1}", [d.overdue, d.stuck])}</small></div>
            </article>)}
          </div>}
        </section>

        <aside className="gov-section gov-attention">
          <header><div><h3>{tx("现在先处理什么")}</h3></div><small>{mayViewOperations ? tx("{0} 项", [summary.risk + pendingApprovals]) : tx("需求风险 {0}", [summary.risk])}</small></header>
          <div className="gov-attention-list" tabIndex={0} role="region" aria-label={tx("现在先处理什么")}>
            {mayViewOperations && <AttentionRow tone={pendingApprovals ? 'warning' : 'quiet'} label={tx("等待人审")} value={pendingApprovals}>
              <button type="button" onClick={() => navTo('operations')}>{tx("查看运行监控")}<Icon name="external" /></button>
            </AttentionRow>}
            <AttentionRow tone={overdue ? 'warning' : 'quiet'} label={tx("逾期需求")} value={overdue} note={overdue > 0 && tx("已超过计划截止时间")} />
            <AttentionRow tone={stuck ? 'critical' : 'quiet'} label={tx("执行异常")} value={stuck} note={stuck > 0 && tx("执行失败或回执待核实，需负责人跟进")} />
          </div>
        {(overdue > 0 || stuck > 0) && <p className="gov-attention-note">
            <Icon name="shield" aria-hidden="true" /><span>{tx("负责人在客户端「需求池」中处理；执行过程在关联对话中继续，管理端呈现全局风险。")}</span>
          </p>}
        </aside>
      </div>

      <div className="gov-secondary-grid">
        <section className="gov-section gov-sources">
          <header><div><h3>{tx("来源分布")}</h3></div><small>{tx("{0} 类来源", [rows.length])}</small></header>
          <div className="gov-source-chart">
          {!!tk.length && <SourceRing rows={rows} total={tk.length} />}
          <div className="gov-source-list">
            {!rows.length && <div className="gov-empty">{tx("成员提交、流转或交付需求后，这里会按来源实时汇总。")}</div>}
            {rows.map(({ key, label, count }, i) => <article key={key}>
              <span className="gov-source-name"><i aria-hidden="true" style={{ background: COLORS[i % COLORS.length] }} /><span className="gov-source-label" title={label} tabIndex={0}>{label}</span></span>
              <span className="gov-source-track" aria-hidden="true">
                  <i style={{ width: (count * 100 / rows[0].count) + '%', background: COLORS[i % COLORS.length] }} />
                </span>
                <small>{requirementPercent(count, tk.length)}</small>
              <b>{count}</b>
            </article>)}
          </div>
          </div>
        </section>

        <section className="gov-section gov-network">
          <header><div><h3>{tx("终端与业务来源")}</h3></div>{mayViewClients && <button type="button" onClick={() => navTo('clients')}>{tx("查看执行网络")}<Icon name="external" /></button>}</header>
          <div className="gov-network-ledger">
            {mayViewClients && <div><b>{online}<small> / {cl.length}</small></b><span>{tx("在线 SoduWork")}</span></div>}
            {mayManageBindings && <div><b>{ua.length}</b><span>{tx("未分配需求")}</span></div>}
            {mayManageIntegrations && <div><b>{it.filter((i) => i.enabled).length}<small> / {it.length}</small></b><span>{tx("启用集成源")}</span></div>}
          </div>
          {!mayViewClients && !mayManageBindings && !mayManageIntegrations && <div className="gov-empty">{tx("当前角色没有接入与执行网络的查看权限。")}</div>}
          {mayManageIntegrations && it.length > 0 && <div className="gov-integration-list">
            {it.slice(0, 5).map((item) => <article key={item.id}>
              <i className={item.enabled ? 'on' : ''} aria-hidden="true" /><b title={item.name}>{item.name}</b><span>{item.enabled ? tx("已启用") : tx("已停用")}</span><strong title={!item.taskCount ? tx("暂无关联需求") : undefined}>{tx("{0} 条", [item.taskCount ?? 0])}</strong>
            </article>)}
          </div>}
        </section>
      </div>
    </section>
  )
}
