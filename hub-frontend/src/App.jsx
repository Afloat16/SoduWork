import { translateText as tx, localeMap, useLocale } from './i18n.js'
import React, { lazy, Suspense, useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { api, getToken, getUser, setUser, setToken, can } from './api.js'
import Login from './Login.jsx'
import LocaleSettings from './LocaleSettings.jsx'
import Landing from './Landing.jsx'
import { Icon, Loading, ThemeToggle, ToastHost } from './ui.jsx'
import { getLocale, t } from './i18n.js'
import { healthReleaseLabel } from './health-version.js'
import { createAdminHistory } from './admin-history.js'
import { observeSelections } from './admin-motion.js'
import { accountSettingsAccess, canOpenAccountSettings } from './account-settings-access.js'
import { MAX_STEP, MIN_STEP, readScaleStep, stepScale, subscribeScale } from './enlarge-theme.js'

// Lazy-load management pages so the login introduction does not bundle all plugin, automation, and organization code.
const Overview = lazy(() => import('./screens/Overview.jsx'))
const LegalDocuments = lazy(() => import('./screens/LegalDocuments.jsx'))
const IntegrationsHub = lazy(() => import('./screens/IntegrationsHub.jsx'))
const Clients = lazy(() => import('./screens/Clients.jsx'))
const ClientReleases = lazy(() => import('./screens/ClientReleases.jsx'))
const UsageCenter = lazy(() => import('./screens/UsageCenter.jsx'))
const QuotaManagement = lazy(() => import('./screens/QuotaManagement.jsx'))
const Orgs = lazy(() => import('./screens/Orgs.jsx'))
const Users = lazy(() => import('./screens/Users.jsx'))
const Roles = lazy(() => import('./screens/Roles.jsx'))
const Audit = lazy(() => import('./screens/Audit.jsx'))
const Projects = lazy(() => import('./screens/Projects.jsx'))
const Repositories = lazy(() => import('./screens/Repositories.jsx'))
const ModelCatalog = lazy(() => import('./screens/ModelCatalog.jsx'))
const PluginCenter = lazy(() => import('./screens/PluginCenter.jsx'))
const Capabilities = lazy(() => import('./screens/Skills.jsx'))
const OperationsCenter = lazy(() => import('./screens/OperationsCenter.jsx'))
const OperationsInsights = lazy(() => import('./screens/OperationsInsights.jsx'))
const AutomationTemplates = lazy(() => import('./screens/AutomationTemplates.jsx'))
const IdentityCenter = lazy(() => import('./screens/IdentityCenter.jsx'))
const AccountSettings = lazy(() => import('./screens/AccountSettings.jsx'))
const OrgMemory = lazy(() => import('./screens/OrgMemory.jsx'))

const savedScreenKey = 'soduwork-hub-screen'
function savedScreen() {
  try {
    const id = sessionStorage.getItem(savedScreenKey)
    return /^[a-z][a-z0-9-]*$/.test(id || '') ? id : 'overview'
  } catch { return 'overview' }
}
function rememberScreen(id) {
  try { sessionStorage.setItem(savedScreenKey, id) } catch { /* Storage may be disabled. */ }
}
const screenHash = id => '#/' + id
const adminHash = hash => hash.startsWith('#/')
const publicHomeHref = '/?view=public'

function enterConsoleFromPublicHome() {
  const url = new URL(window.location.href)
  url.searchParams.delete('view')
  if (!adminHash(url.hash)) url.hash = screenHash(savedScreen())
  // Keep the public page and its section in browser history.
  window.location.assign(url.href)
}

let SSO_ERROR = ''
try {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const oidcToken = hash.get('sso')
  SSO_ERROR = hash.get('sso_error') || ''
  if (oidcToken) { setToken(oidcToken); setUser(null) }
  if (oidcToken || SSO_ERROR) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + screenHash(savedScreen()))
} catch (_e) { /* old embedded browser: keep normal login */ }

/*
 * Administration owns enterprise configuration, runtime governance, and access auditing.
 * Daily tasks, inboxes, collaboration, and automation entry points belong to the client.
 */
const NAV = localeMap(() => ([
  { id: 'overview', label: '治理总览', sub: '企业 AI 运行与协同状态', icon: 'grid', Comp: Overview, group: '总览', perm: 'task.view' },
  { id: 'insights', label: '运营分析', sub: '采用度、插件使用、自动化健康与产出', icon: 'insightPie', Comp: OperationsInsights, group: '总览', perm: 'operations.view' },
  { id: 'automation-templates', label: '自动化模板', sub: '配置员工可直接套用的自动化工作模板', icon: 'sparkle', Comp: AutomationTemplates, group: 'AI 运行', perm: 'task.dispatch' },
  { id: 'operations', label: '运行监控', sub: 'Hub、Runner、请求与执行链路健康', icon: 'pulse', Comp: OperationsCenter, group: 'AI 运行', perm: 'operations.view' },
  { id: 'clients', label: '执行网络', sub: '集中管理员工终端、Runner 执行机与接单状态', icon: 'monitor', Comp: Clients, group: 'AI 运行', perm: 'client.view' },
  { id: 'client-releases', label: '客户端发布', sub: '上传安装包、自动签名并管理各平台版本', icon: 'send', Comp: ClientReleases, group: 'AI 运行', perm: 'client.update' },
  { id: 'usage', label: '用量与成本', sub: '按成员、场景、Agent 与模型治理企业 AI 消耗', icon: 'chart', Comp: UsageCenter, group: 'AI 运行', perm: 'client.view' },
  { id: 'quotas', label: '额度管理', sub: '套餐、模型额度与成员分配', icon: 'quotaGauge', Comp: QuotaManagement, group: 'AI 运行', perm: 'quota.manage' },
  // Treat automation as a plugin execution mode rather than a separate capability catalog.
  { id: 'projects', label: '项目与仓库', sub: '项目、代码仓库、流程和发布目标的治理入口', icon: 'box', Comp: Projects, group: 'AI 运行', perm: 'task.view' },
  { id: 'repositories', label: '仓库目录', sub: '企业代码资产全量目录、同步健康与项目挂载', icon: 'repositoryBook', Comp: Repositories, group: 'AI 运行', perm: 'task.view' },
  { id: 'models', label: '模型目录', sub: '模型服务与企业模型配置', icon: 'key', Comp: ModelCatalog, group: '能力配置', perm: 'integration.manage' },
  { id: 'plugins', label: '插件与应用', sub: '企业能力、工作流与运行治理', icon: 'plug', Comp: PluginCenter, group: '能力配置', perm: 'plugin.manage' },
  { id: 'capabilities', label: '能力目录', sub: '统一治理 Skill、连接器与企业开放策略', icon: 'layers', Comp: Capabilities, group: '能力配置', perm: 'integration.manage' },
  { id: 'integrations', label: '系统集成', sub: '外部业务系统、代码平台与消息通道', icon: 'link', Comp: IntegrationsHub, group: '能力配置', perm: 'integration.manage' },
  { id: 'orgs', label: '组织架构', sub: '部门层级与管理作用域', icon: 'tree', Comp: Orgs, group: '组织治理', perm: 'org.manage' },
  { id: 'org-memory', label: '\u7ec4\u7ec7\u8bb0\u5fc6', sub: '\u7ef4\u62a4\u4f01\u4e1a\u5171\u4eab\u7684\u89c4\u5219\u3001\u65b9\u6cd5\u4e0e\u4ea4\u4ed8\u7ecf\u9a8c\u6458\u8981', icon: 'memory', Comp: OrgMemory, group: '\u7ec4\u7ec7\u6cbb\u7406', perm: 'org.manage' },
  { id: 'users', label: '用户管理', sub: '成员、部门与角色归属', icon: 'users', Comp: Users, group: '组织治理', perm: 'user.manage' },
  { id: 'roles', label: '角色权限', sub: '角色和最小权限策略', icon: 'shield', Comp: Roles, group: '组织治理', perm: 'role.manage' },
  { id: 'account-security', label: '账户与安全', sub: '注册邮件、协议与个人数据处理', icon: 'mailEnvelope', Comp: AccountSettings, group: '组织治理', available: canOpenAccountSettings },
  { id: 'legal-documents', label: '协议与隐私政策', sub: '协议草稿、多语言发布与历史记录', icon: 'file', Comp: LegalDocuments, group: '组织治理', superOnly: true },
  { id: 'identity', label: '身份接入', sub: '企业 OIDC、账号映射与登录安全', icon: 'lock', Comp: IdentityCenter, group: '组织治理', perm: 'identity.manage' },
  { id: 'audit', label: '审计日志', sub: '关键操作与责任追溯', icon: 'ticket', Comp: Audit, group: '组织治理', perm: 'audit.view' },
]))

const LEGACY_SCREEN = {
  flows: 'plugins', automation: 'plugins', skills: 'capabilities', mcp: 'capabilities', schedules: 'plugins',
  tasks: 'overview', inbox: 'overview', subs: 'overview', 'work-catalog': 'overview',
}
const normalizeScreen = id => Object.hasOwn(LEGACY_SCREEN, id) ? LEGACY_SCREEN[id] : id
function navLabel(item) {
  if (item.id === 'account-security') {
    const { login, mail } = accountSettingsAccess(can)
    if (!mail) return tx('登录策略')
    if (!login) return tx('邮件与协议设置')
  }
  return t('nav.' + item.id, item.label)
}
function navSummary(item) {
  const summary = t('sub.' + item.id, item.sub)
  if (item.id !== 'account-security') return summary
  const { login, mail } = accountSettingsAccess(can)
  if (!mail) return tx('员工注册')
  return login ? tx('登录策略') + ' · ' + summary : summary
}
const canLeavePage = proceed => {
  let resumed = false
  return window.dispatchEvent(new CustomEvent('soduwork-before-admin-leave', {
    cancelable: true, detail: { proceed: () => { if (!resumed) { resumed = true; proceed() } } },
  }))
}

export function PublicHome() {
  return (
    <>
      <Landing onLogin={enterConsoleFromPublicHome} />
      <LocaleSettings floating />
      <ToastHost />
    </>
  )
}

export default function App() {
  const uiLocale = useLocale();
  const [authed, setAuthed] = useState(!!getToken())
  const [loginPrompt, setLoginPrompt] = useState(SSO_ERROR ? 'sso' : null)
  const [me, setMe] = useState(getUser())
  const [permissionsReady, setPermissionsReady] = useState(false)
  const [health, setHealth] = useState({ state: 'checking', version: '' })
  const healthRef = useRef(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [navQuery, setNavQuery] = useState('')
  const menuButton = useRef(null)
  const menu = useRef(null)
  const navSearch = useRef(null)
  const mainContent = useRef(null)
  const [collapsedGroups, setCollapsedGroups] = useState({})
  const [profileOpen, setProfileOpen] = useState(false)
  const [scaleStep, setScaleStepState] = useState(readScaleStep)
  useEffect(() => subscribeScale(setScaleStepState), [])
  const profileRef = useRef(null)
  const profileTriggerRef = useRef(null)
  const [locale, setLocaleState] = useState(getLocale())
  const [hash, setHash] = useState(() => window.location.hash)
  const active = normalizeScreen(adminHash(hash) ? hash.slice(2) : savedScreen())
  const visible = useMemo(() => NAV.filter(n => (!n.perm || can(n.perm)) &&
    (!n.perms || n.perms.some(can)) && (!n.available || n.available(can)) && (!n.superOnly || me?.isSuper)), [me, uiLocale])
  const cur = visible.find(n => n.id === active) || visible[0]

  useEffect(() => {
    if (authed && permissionsReady) return observeSelections()
  }, [authed, permissionsReady])

  // Deep links, history and cross-page actions can land in a collapsed group.
  useEffect(() => {
    setMenuOpen(false)
    setNavQuery('')
    if (permissionsReady && cur) {
      const group = cur.group
      setCollapsedGroups(old => old[group] ? { ...old, [group]: false } : old)
    }
  }, [permissionsReady, cur?.id, cur?.group])

  useEffect(() => {
    const nav = menu.current
    if (!nav || navQuery.trim()) return
    const reveal = () => {
      const row = nav.querySelector('.nav-fold[aria-hidden="false"] [aria-current="page"]')
      if (!row?.offsetHeight || !nav.clientHeight) return
      // Only move the menu, keeping the page and keyboard focus in place.
      const bounds = nav.getBoundingClientRect()
      const top = nav.querySelector('.nav-search').getBoundingClientRect().bottom
      const item = row.getBoundingClientRect()
      if (item.bottom > bounds.bottom) nav.scrollTop += item.bottom - bounds.bottom + 6
      else if (item.top < top) nav.scrollTop -= top - item.top + 6
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [permissionsReady, cur?.id, menuOpen, navQuery, scaleStep, uiLocale, collapsedGroups])

  useEffect(() => {
    if (!menuOpen) return
    const dismiss = event => {
      if (!menu.current?.contains(event.target) && !menuButton.current?.contains(event.target)) setMenuOpen(false)
    }
    const desktop = window.matchMedia('(min-width: 1101px)')
    const close = () => setMenuOpen(false)
    desktop.addEventListener('change', close)
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss)
    return () => {
      desktop.removeEventListener('change', close)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!authed || !permissionsReady) return
    const focusSearch = event => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.repeat ||
          event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
          event.target.closest?.('input, textarea, select, [contenteditable], [role="textbox"]') ||
          document.querySelector('[aria-modal="true"], dialog[open]')) return
      const input = navSearch.current
      if (!input?.getClientRects().length) return
      event.preventDefault()
      input.focus({ preventScroll: true })
      input.select()
    }
    window.addEventListener('keydown', focusSearch)
    return () => window.removeEventListener('keydown', focusSearch)
  }, [authed, permissionsReady])

  const closeHealth = useCallback(() => {
    if (healthRef.current) healthRef.current.open = false
  }, [])
  const [routes] = useState(() => createAdminHistory(next => { closeHealth(); setHash(next) }, canLeavePage))
  useEffect(() => routes.listen(), [routes])
  const navigate = useCallback((screen) => {
    // Navigation to the current screen can still change that page's filters.
    closeHealth()
    const next = visible.find(n => n.id === normalizeScreen(screen)) || visible[0]
    if (!authed || !permissionsReady || !next || next.id === cur?.id) return
    const proceed = () => routes.push(screenHash(next.id))
    if (canLeavePage(proceed)) proceed()
  }, [authed, permissionsReady, visible, cur, closeHealth, routes])

  useEffect(() => {
    if (!authed) return undefined
    const closeOutside = (event) => {
      const details = healthRef.current
      if (details?.open && !details.contains(event.target)) closeHealth()
    }
    const closeOnEscape = (event) => {
      const details = healthRef.current
      if (event.key !== 'Escape' || event.defaultPrevented || !details?.open) return
      const restoreFocus = details.contains(document.activeElement)
      closeHealth()
      if (restoreFocus) {
        event.preventDefault()
        details.querySelector('summary')?.focus()
      }
    }
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [authed, closeHealth])

  useEffect(() => {
    if (!authed) return
    const h = () => { setAuthed(false); setMe(null); setPermissionsReady(false); setLoginPrompt('expired') }
    window.addEventListener('soduwork-hub-unauth', h)
    return () => window.removeEventListener('soduwork-hub-unauth', h)
  }, [authed])

  useEffect(() => {
    const h = (event) => setLocaleState((event.detail && event.detail.locale) || getLocale())
    window.addEventListener('soduwork-locale-change', h)
    document.documentElement.lang = locale
    return () => {
      window.removeEventListener('soduwork-locale-change', h)
    }
  }, [locale])

  // Cross-page navigation with preset filters.
  useEffect(() => {
    const h = (e) => { if (e.detail && e.detail.screen) navigate(e.detail.screen) }
    window.addEventListener('soduwork-hub-nav', h)
    return () => window.removeEventListener('soduwork-hub-nav', h)
  }, [navigate])

  // Refresh /me after login to obtain current permissions.
  useEffect(() => {
    if (!authed) return
    let alive = true
    api.me().then(u => { if (alive) { setUser(u); setMe(u) } }).catch(() => {})
      .finally(() => { if (alive) setPermissionsReady(true) })
    return () => { alive = false }
  }, [authed])

  useEffect(() => {
    if (!authed) return undefined
    let alive = true
    const check = async () => {
      if (document.hidden) return
      try {
        const data = await api.health()
        if (alive) setHealth({ state: data && data.ok ? 'ok' : 'error',
          version: data && data.version || '', commit: data && data.commit || '' })
      } catch (_error) {
        if (alive) setHealth({ state: 'error', version: '' })
      }
    }
    check()
    const timer = window.setInterval(check, 30000)
    document.addEventListener('visibilitychange', check)
    return () => { alive = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', check) }
  }, [authed])

  const loginVisible = !!loginPrompt || adminHash(hash)
  useEffect(() => {
    if (!authed) {
      // OIDC returns with its own fragment. Remember the requested page in this tab.
      if (adminHash(hash)) rememberScreen(NAV.some(n => n.id === active) ? active : 'overview')
      return
    }
    if (!permissionsReady) return
    if (cur) rememberScreen(cur.id)
    routes.replace(cur ? screenHash(cur.id) : '')
  }, [hash, active, authed, permissionsReady, cur?.id, routes])

  useEffect(() => {
    const adminTitle = t('brand.admin')
    document.title = authed ? (permissionsReady && cur ? navLabel(cur) + ' · ' + adminTitle : adminTitle)
      : loginVisible ? t('brand.login') : t('brand.title')
  }, [authed, permissionsReady, cur?.id, loginVisible, uiLocale, me])
  useEffect(() => { if (authed) window.scrollTo(0, 0) }, [authed, hash])

  useEffect(() => {
    if (!profileOpen) return undefined
    profileRef.current?.querySelector('.profile-menu button, .profile-menu select')?.focus()
    const close = (event) => {
      if (profileRef.current && !profileRef.current.contains(event.target)) setProfileOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [profileOpen])

  // Explain administrator configuration and employee client roles before authentication.
  // Show the login form as the next step to avoid confusing administration with daily work.
  if (!authed) {
    const initialError = loginPrompt === 'expired' ? tx('登录已失效，请重新登录') : SSO_ERROR
    return (
      <>
        {loginVisible
          ? <Login initialError={initialError} onLogin={() => { SSO_ERROR = ''; setAuthed(true); setMe(getUser()); setLoginPrompt(null) }} onBack={() => { SSO_ERROR = ''; routes.replace(''); setLoginPrompt(null) }} />
          : <Landing onLogin={() => setLoginPrompt('requested')} />}
        <LocaleSettings floating />
        <ToastHost />
      </>
    )
  }

  if (!permissionsReady) return <Loading />
  const groups = [...new Set(visible.map((n) => n.group))]
  const Comp = (cur && cur.Comp) || Overview
  const healthOk = health.state === 'ok'
  const healthTitle = healthOk ? t('health.ok') : health.state === 'checking' ? t('health.checking') : t('health.error')
  const healthVersion = healthReleaseLabel(health.version)
  const healthSub = healthOk ? healthVersion :
    health.state === 'checking' ? tx("正在读取真实健康状态") :
      tx("请检查后台地址或网络")

  const groupLabel = (value) => {
    const key = value === '总览' ? 'group.overview' : value === 'AI 运行' ? 'group.aiRun' :
      value === '能力配置' ? 'group.capabilities' : value === '组织治理' ? 'group.org' : ''
    return key ? t(key, value) : value
  }
  const accountRole = me?.isSuper ? tx("超级管理员") : tx("管理员")
  const accountName = me?.displayName || me?.username || accountRole
  const query = navQuery.trim().toLocaleLowerCase()
  const matchesQuery = label => label.toLocaleLowerCase().includes(query)
  const matchingItems = visible.filter(item => {
    if (matchesQuery(navLabel(item))) return true
    if (item.id !== 'account-security') return false
    const { login, mail } = accountSettingsAccess(can)
    return (login && [tx('登录策略'), tx('员工注册')].some(matchesQuery)) ||
      (mail && matchesQuery(tx('邮件与协议设置')))
  })
  const logout = () => {
    const proceed = () => { setProfileOpen(false); setToken(''); setUser(null); setAuthed(false); setMe(null); setPermissionsReady(false); setLoginPrompt(null); routes.replace('') }
    if (canLeavePage(proceed)) proceed()
  }

  // Guide accounts without management permissions to the client rather than empty administration pages.
  if (visible.length === 0) {
    return (
      <div className="app">
        <div className="landing">
          <img src="/soduwork.png" alt="" className="logo-box" style={{ width: 44, height: 44 }} />
          <h2>{t('brand.admin')}</h2>
          <p>{tx("你好，")}{(me && (me.displayName || me.username)) || tx("同事")}{tx("。日常需求和收件箱认领都在")}<b>{tx("桌面端「SoduWork」")}</b>{tx("里完成。")}<br />{tx("这里是负责人与管理员使用的管理控制台。如需管理权限，请联系管理员为你的角色开通。")}</p>
          <a className="btn btn-ghost" href={publicHomeHref} target="_blank" rel="noreferrer">{tx("查看公开首页")}</a>
          <button className="btn btn-ghost" onClick={logout}>{tx("退出登录")}</button>
        </div>
        <ToastHost />
      </div>
    )
  }

  return (
    <div className="app" data-screen={cur && cur.id}>
      <a className="public-skip" href="#admin-main" onClick={event => {
        event.preventDefault()
        setMenuOpen(false)
        mainContent.current?.focus()
      }}>{tx('跳到主要内容')}</a>
      <aside className="sidebar" onKeyDown={event => {
        if (event.key === 'Escape' && menuOpen && !event.defaultPrevented) {
          setMenuOpen(false)
          menuButton.current?.focus()
        }
      }}>
        <a className="brand brand-home" href={publicHomeHref} target="_blank" rel="noreferrer"
          title={tx("查看公开首页（新标签页）")} aria-label={tx("查看公开首页（新标签页）")}>
          <img src="/soduwork.png" alt="" className="logo-box" />
          <span className="brand-copy"><b>{t('brand.title')}</b></span>
        </a>
        <button className="btn admin-menu-toggle" type="button" ref={menuButton}
          aria-controls="admin-nav" aria-expanded={menuOpen}
          onClick={() => setMenuOpen(open => !open)}>{t('nav.menu')}</button>
        <nav id="admin-nav" ref={menu} className={'nav' + (menuOpen ? ' is-open' : '')} aria-label={t('nav.aria')}
          onKeyDown={event => {
            if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
                !['ArrowDown', 'ArrowUp'].includes(event.key)) return
            const targets = [navSearch.current, ...menu.current.querySelectorAll('.nav-fold[aria-hidden="false"] .nav-item')]
            const index = targets.indexOf(event.target)
            if (index < 0 || targets.length === 1) return
            event.preventDefault()
            const next = index + (event.key === 'ArrowDown' ? 1 : -1)
            targets[(next + targets.length) % targets.length].focus()
          }}>
          <div className="nav-search">
            <Icon name="search" />
            <input ref={navSearch} type="search" aria-keyshortcuts="/" className="f-in" value={navQuery} aria-label={t('nav.search')}
              placeholder={t('nav.search')} onChange={event => setNavQuery(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  event.stopPropagation()
                  return
                }
                if (event.key === 'Escape' && navQuery) {
                  event.preventDefault()
                  setNavQuery('')
                } else if (event.key === 'Enter' && query && matchingItems.length === 1) {
                  event.preventDefault()
                  menu.current.querySelector('.nav-item')?.click()
                }
              }} />
            {!navQuery && <kbd aria-hidden="true">/</kbd>}
          </div>
          {matchingItems.length === 0 && <p role="status">{t('nav.empty')}</p>}
          {groups.map((g, index) => {
            const items = matchingItems.filter(item => item.group === g)
            if (!items.length) return null
            const expanded = !!query || collapsedGroups[g] !== true
            const id = 'admin-nav-group-' + index
            return <section className="nav-group" key={g}>
              <button type="button" className="nav-label" aria-expanded={expanded} aria-controls={id} disabled={!!query}
                onClick={() => setCollapsedGroups(old => ({ ...old, [g]: old[g] !== true }))}>{groupLabel(g)}</button>
              <div id={id} className="nav-fold" aria-hidden={!expanded} inert={expanded ? undefined : ''}>
                <div className="nav-links">
                  {items.map(n => (
                    <a key={n.id} href={screenHash(n.id)} title={navLabel(n) + ' · ' + navSummary(n)} aria-current={cur && n.id === cur.id ? 'page' : undefined}
                      className={'nav-item' + (cur && n.id === cur.id ? ' active' : '')} onClick={event => {
                        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
                        event.preventDefault()
                        navigate(n.id)
                        if (query && collapsedGroups[g]) setCollapsedGroups(old => ({ ...old, [g]: false }))
                        setMenuOpen(false)
                        setNavQuery('')
                        if (menuOpen) menuButton.current?.focus()
                      }}>
                      <span className="ico"><Icon name={n.icon} /></span><span className="nav-copy">{navLabel(n)}</span>
                    </a>
                  ))}
                </div>
              </div>
            </section>
          })}
        </nav>
        <div className="side-foot-wrap" ref={profileRef} onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setProfileOpen(false)
        }} onKeyDown={(event) => {
          if (profileOpen && event.key === 'Escape' && !event.defaultPrevented) {
            event.stopPropagation(); setProfileOpen(false); profileTriggerRef.current?.focus()
          }
        }}>
          <button ref={profileTriggerRef} type="button" className="side-foot" aria-expanded={profileOpen}
            aria-label={t('account.settings')} aria-controls={profileOpen ? 'profile-settings' : undefined}
            onClick={() => { setMenuOpen(false); setProfileOpen(open => !open) }}>
            <span className="avatar" aria-hidden="true">{accountName.slice(0, 1)}</span>
            <span className="u"><b>{accountName}</b><span>{accountRole === accountName ? tx("企业内网") : accountRole + tx(" · 内网")}</span></span>
            <Icon name="settings" className="profile-trigger-icon" />
          </button>
          {profileOpen && <div id="profile-settings" className="profile-menu" role="region" aria-label={t('account.settings')}>
            <div className="profile-menu-head"><div className="avatar" aria-hidden="true">{accountName.slice(0, 1)}</div>
              <div><b>{accountName}</b>{accountRole !== accountName && <span>{accountRole}</span>}</div></div>
            <div className="profile-menu-meta"><span>{tx("登录环境")}</span><b>{tx("企业内网")}</b></div>
            <div className="profile-menu-actions"><span>{tx("界面主题")}</span><ThemeToggle /></div>
            <div className="profile-menu-actions"><span>{tx("字体大小")}</span>
              <span className="scale-steps">
                <button type="button" className="icon-btn scale-toggle" disabled={scaleStep >= MAX_STEP}
                  title={tx("放大界面字体")} aria-label={tx("放大界面字体")}
                  onClick={() => stepScale(1)}>A+</button>
                <button type="button" className="icon-btn scale-toggle" disabled={scaleStep <= MIN_STEP}
                  title={tx("缩小界面字体")} aria-label={tx("缩小界面字体")}
                  onClick={() => stepScale(-1)}>A-</button>
                <span className="scale-level" aria-live="polite"
                  title={tx("当前字号：{0}", [scaleStep > 0 ? `+${scaleStep}` : String(scaleStep)])}>
                  {scaleStep > 0 ? `+${scaleStep}` : scaleStep}
                </span>
              </span>
            </div>
            <LocaleSettings inline />
            <button type="button" className="profile-logout" onClick={logout}><Icon name="logout" />{t("account.logout")}</button>
          </div>}
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="hub-ribbon" aria-hidden="true" />
          <div className="topbar-inner">
            <div className="page-title">
              <span className="page-route">{cur && groupLabel(cur.group)}</span>
              <h1>{cur && navLabel(cur)}</h1>
              {cur && <small className="page-summary">{navSummary(cur)}</small>}
            </div>
            <div className="top-actions">
              <ThemeToggle />
              <a className="icon-btn top-home" href={publicHomeHref} target="_blank" rel="noreferrer"
                title={tx("查看公开首页（新标签页）")} aria-label={tx("查看公开首页（新标签页）")}><Icon name="home" /></a>
              <details ref={healthRef} className={`env is-${health.state}`}>
                <summary aria-label={healthTitle + " · " + tx("服务版本信息")}><span className={healthOk ? "dot" : "dot off"} aria-hidden="true" /><span className="env-copy"><b>{healthTitle}</b>{healthSub && <small>{healthSub}</small>}</span></summary>
                <dl className="env-details" data-status={healthOk ? healthTitle : healthTitle + ' · ' + healthSub}>
                  <div><dt>{tx("版本")}</dt><dd>{healthVersion || '—'}</dd></div>
                  <div><dt>{tx("构建")}</dt><dd>{health.commit || health.version || '—'}</dd></div>
                </dl>
              </details>
            </div>
          </div>
        </header>
        <main className="content" id="admin-main" tabIndex={-1} ref={mainContent}>
          <Suspense fallback={<Loading />}>{cur ? <Comp me={me} /> : null}</Suspense>
        </main>
      </div>
      <ToastHost />
    </div>
  )
}
