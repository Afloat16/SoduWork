import { translateText as tx, useLocale } from '../i18n.js'
import React from 'react'
import { Icon } from '../ui.jsx'
import { buildPluginDistributionState, INSTALLATION_LABEL } from './plugin-distribution-state.js'
import './plugin-distribution-status.css'

export function PluginDistributionStatus({ plugin, version, evaluationData, audienceData, lightweight = false, useMode }) {
  useLocale();
  if (!plugin || !version) return null
  const { policy, approved, bindings, catalogOpen, taskOpen, next, audience } =
    buildPluginDistributionState({ plugin, version, evaluationData, audienceData, lightweight, useMode })
  let taskSummary = tx("审核通过后才可绑定")
  if (approved && useMode === 'none') taskSummary = tx('成员不能执行任务，已配置 {0} 个绑定', [bindings.length])
  else if (taskOpen) taskSummary = tx("{0} 个生效绑定", [bindings.length])
  else if (approved) taskSummary = tx("尚未建立生效绑定")

  return <section className="plugin-distribution-status">
    <header>
      <div><span className="eyebrow">{tx("访问策略")}</span><h3>{tx("开放范围")}</h3>
        <p>{tx('目录安装和项目绑定分别配置。员工安装和执行任务都需要使用权限。')}</p></div>
      <em className={(catalogOpen || taskOpen) ? 'is-ready' : ''}>{next}</em>
    </header>
    <div className="plugin-release-channels">
      <article className={catalogOpen ? 'is-ready' : ''}>
        <span className="plugin-release-channel-icon"><Icon name="users" /></span>
        <div><small>{tx("员工自助使用")}</small><b>{catalogOpen
          ? INSTALLATION_LABEL[policy.installation] : approved ? tx("当前未开放个人安装") : tx("审核通过后才可开放")}</b>
          <p>{useMode ? tx('使用权限') : tx('版本发布范围')} · {audience} · {policy.configured ? tx("目录策略已配置") : tx("使用默认目录策略")}</p></div>
        <i>{catalogOpen ? tx("已生效") : tx("未生效")}</i>
      </article>
      <article className={taskOpen ? 'is-ready' : ''}>
        <span className="plugin-release-channel-icon"><Icon name="sitemap" /></span>
        <div><small>{tx("需求与自动化")}</small><b>{taskSummary}</b>
          <p>{tx("按项目或组织绑定；每个节点可独立选择 Agent、模型和 Runner 条件")}</p></div>
        <i>{taskOpen ? tx("已生效") : tx("未生效")}</i>
      </article>
    </div>
  </section>
}
