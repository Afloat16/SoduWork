import { LOCALES, translateText as tx, localeMap, useLocale } from '../i18n.js'
import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { api } from '../api.js'
import { useViewportHeight } from '../viewport-height.js'
import { Confirm, Icon, Loading, Modal, toast } from '../ui.jsx'
import LocalesEditor from '../components/LocalesEditor.jsx'
import './automation-templates.css'

const blank = () => ({ id: '', name: '', description: '', title: '', note: '', every: 'daily',
  atHour: 9, atMinute: 0, weekday: 1, requiredCapabilities: [], retryLimit: 2,
  retryDelayMinutes: 5, pluginBindingId: '', enabled: true, startDate: '', endDate: '' })
const capOptions = localeMap(() => ([['browser', '浏览网页'], ['computer', '操作电脑'], ['office', '办公文档']]))
const rhythm = localeMap(() => ({ hourly: '每小时', daily: '每天', weekly: '每周', monthly: '每月', once: '仅一次', custom: '自定义' }))
const weekdayLabels = localeMap(() => ['周一', '周二', '周三', '周四', '周五', '周六', '周日'])
const monthDays = Array.from({ length: 31 }, (_, index) => index + 1)
const calendarField = { weekly: 'weekdays', monthly: 'monthDays' }
const timingFields = ['every', 'timeZone', 'atHour', 'atMinute', 'weekday', 'weekdays',
  'monthDays', 'monthDayPolicy', 'startDate', 'endDate', 'runAt', 'customRule']
const supportsDateRange = every => every !== 'once' && every !== 'custom'

function timingSummary(item) {
  const label = rhythm[item.every] || item.every
  if (item.every === 'custom') return [label, item.customRule?.split(/\r?\n/).find(line => /^RRULE:/i.test(line.trim()))].filter(Boolean).join(' · ')
  if (item.every === 'once') return label + ' · ' + new Date(item.runAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
  const minute = String(item.atMinute ?? 0).padStart(2, '0')
  if (item.every === 'hourly') return tx("每小时第 {0} 分钟", [minute])
  let days = []
  if (item.every === 'weekly') days = (item.weekdays || [item.weekday || 1]).map(day => weekdayLabels[day - 1])
  if (item.every === 'monthly') days = item.monthDays || []
  return [label, days.join(', '), String(item.atHour ?? 9).padStart(2, '0') + ':' + minute].filter(Boolean).join(' · ')
}
const examples = localeMap(() => ([
  {
    id: 'daily-report', name: '团队日报', every: 'daily',
    note: "根据今天的工作记录生成一份日报，分为已完成、阻碍和明日计划三栏。\n每项已完成工作都要列出对应成果。没有记录的栏目写“暂无记录”。",
  },
  {
    id: 'meeting-actions', name: '会议纪要转待办', every: 'daily',
    note: "从会议记录中提取已商定的行动项，按任务、负责人和截止日期生成待办表。\n每项任务单列一行。记录未指定的负责人或日期写“待确认”。",
  },
  {
    id: 'weekly-report', name: '团队周报', every: 'weekly',
    note: "汇总本周的工作记录，按项目列出本周成果、遗留风险和下周计划。\n每项成果注明对应的工作记录，每个风险列出一个跟进动作。",
  },
]))
// Optional locale maps supply employee display and prefill with base-field fallback.
const localeFields = ['en-US', 'ja-JP', 'ko-KR'].map((locale) => [locale, LOCALES[locale]])

function templateErrors(value, items = []) {
  const errors = {}, id = value.id, name = value.name
  if (typeof id !== 'string' || !id) errors.id = tx("请填写模板标识")
  else if (id.length < 2 || id.length > 64) errors.id = tx("模板标识需为 2–64 个字符")
  else if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id) || /\s/.test(id))
    errors.id = tx("模板标识须以小写字母或数字开头，仅支持小写字母、数字、点（.）、短横线（-）和下划线（_），不能包含空格")
  else if (!value.updatedAt && items.some(item => item.id === id))
    errors.id = tx("模板标识已存在，请更换一个")
  if (typeof name !== 'string' || !name.trim()) errors.name = tx("请填写模板名称，不能全为空白")
  else if (Array.from(name.trim()).length > 80) errors.name = tx("模板名称最多 80 个字符")
  else if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) errors.name = tx("模板名称不能包含换行或控制字符")
  if (!supportsDateRange(value.every)) return errors
  for (const [key, message] of [['startDate', '开始日期无效，请重新选择'], ['endDate', '结束日期无效，请重新选择']]) {
    const date = value[key]
    if (date == null || date === '') continue
    const parsed = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number(date.slice(0, 4)) > 0
      ? new Date(date + 'T00:00:00Z') : null
    if (!parsed || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) errors[key] = tx(message)
  }
  if (!errors.startDate && !errors.endDate && value.startDate && value.endDate && value.startDate > value.endDate)
    errors.endDate = tx("开始日期不能晚于结束日期")
  return errors
}

function applyChangedFields(previous = {}, draft = {}, latest = {}) {
  const result = { ...latest }
  for (const key of Object.keys({ ...previous, ...draft })) {
    if (previous[key] === draft[key]) continue
    if (Object.hasOwn(draft, key)) result[key] = draft[key]
    else delete result[key]
  }
  return result
}

function mergeSelections(previous = [], draft = [], latest = []) {
  const retained = latest.filter(item => !previous.includes(item) || draft.includes(item))
  return [...new Set([...retained, ...draft.filter(item => !previous.includes(item))])]
}

function rebaseTemplateDraft(previous, draft, latest) {
  const result = applyChangedFields(previous, draft, latest)
  // Each translation and capability checkbox is an independent editor control.
  for (const key of ['nameLocales', 'descriptionLocales', 'titleLocales', 'noteLocales']) {
    if (previous[key] !== draft[key]) result[key] = applyChangedFields(previous[key] || {}, draft[key] || {}, latest[key])
  }
  result.requiredCapabilities = mergeSelections(previous.requiredCapabilities, draft.requiredCapabilities, latest.requiredCapabilities)
  // A concurrent cadence change can hide the edited controls or discard their date range on save.
  if (latest.every !== previous.every && latest.every !== draft.every &&
      timingFields.some(key => JSON.stringify(previous[key]) !== JSON.stringify(draft[key]))) {
    for (const key of timingFields) {
      if (Object.hasOwn(draft, key)) result[key] = draft[key]
      else delete result[key]
    }
    return result
  }
  const daysKey = calendarField[draft.every]
  if (daysKey && previous.every === draft.every && latest.every === draft.every &&
      previous[daysKey] !== draft[daysKey] && Array.isArray(draft[daysKey])) {
    result[daysKey] = mergeSelections(previous[daysKey], draft[daysKey], latest[daysKey]).sort((a, b) => a - b)
  }
  if ((previous.startDate || previous.endDate) && !draft.startDate && !draft.endDate) {
    result.startDate = ''
    result.endDate = ''
  }
  return result
}

function Editor({ value, items = [], onChange, onCancel, onSave, busy, conflict, onReload }) {
  const formId = useId()
  const idRef = useRef(null), nameRef = useRef(null)
  const noteRef = useRef(null), rhythmChosen = useRef(false)
  const startRef = useRef(null), endRef = useRef(null)
  const [touched, setTouched] = useState({})
  const [choosingDates, setChoosingDates] = useState(false)
  const recurring = supportsDateRange(value.every)
  const limitedDates = recurring && Boolean(value.startDate || value.endDate || choosingDates)
  const weekly = value.every === 'weekly'
  const selectedDays = weekly ? value.weekdays ?? [value.weekday || 1] : value.monthDays ?? [1]
  const errors = templateErrors(value, items)
  if (limitedDates && !value.startDate && !value.endDate) errors.startDate = tx("请选择开始或结束日期，或选择长期有效")
  useEffect(() => {
    idRef.current?.setCustomValidity(errors.id || '')
    nameRef.current?.setCustomValidity(errors.name || '')
    startRef.current?.setCustomValidity(errors.startDate || '')
    endRef.current?.setCustomValidity(errors.endDate || '')
  }, [errors.id, errors.name, errors.startDate, errors.endDate])
  const touch = key => setTouched(previous => ({ ...previous, [key]: true }))
  const set = (key, next) => onChange({ ...value, [key]: next })
  function chooseRhythm(every) {
    rhythmChosen.current = true
    if (every === 'monthly' && !value.monthDays) onChange({ ...value, every, monthDays: [1] })
    else set('every', every)
  }
  function applyExample(example) {
    let id = value.id
    if (!id) {
      const usedIds = new Set(items.map(item => item.id))
      id = example.id
      let suffix = 2
      while (usedIds.has(id)) id = `${example.id}-${suffix++}`
    }
    onChange({ ...value, id, name: value.name || example.name, note: example.note,
      every: rhythmChosen.current ? value.every : example.every })
    noteRef.current?.focus()
  }
  const toggleCap = (key) => set('requiredCapabilities', value.requiredCapabilities.includes(key)
    ? value.requiredCapabilities.filter((x) => x !== key) : [...value.requiredCapabilities, key])
  return <Modal draft={{ ...value, requiredCapabilities: [...value.requiredCapabilities].sort() }} wide className="at-dialog" icon="activity" title={value.updatedAt ? tx("编辑自动化模板") : tx("新建自动化模板")} busy={busy} onClose={onCancel}
    foot={dismiss => <><label className="at-enabled modal-foot-note"><input type="checkbox" checked={value.enabled} onChange={(e) => set('enabled', e.target.checked)} />{tx("发布给员工使用")}</label>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={dismiss}>{tx("取消")}</button><button type="submit" form={formId} className="btn btn-primary" disabled={busy || conflict}>{busy ? tx("保存中…") : tx("保存模板")}</button></>}>
    {conflict && <div role="alert"><p>{tx("模板已被其他管理员修改。草稿已保留，请加载最新目录并核对后再保存。")}</p><button type="button" className="btn btn-ghost" onClick={onReload}>{tx("加载最新目录，保留草稿")}</button></div>}
    <form id={formId} className="at-editor" onInvalidCapture={event => {
      const section = event.target.closest?.('details')
      if (section) section.open = true
      setTouched({ id: true, name: true, startDate: true, endDate: true })
    }}
      onSubmit={(event) => {
        event.preventDefault()
        if (Object.keys(errors).length) {
          setTouched({ id: true, name: true, startDate: true, endDate: true })
          ;(errors.id ? idRef : errors.name ? nameRef : errors.startDate ? startRef : endRef).current?.focus()
          return
        }
        onSave()
      }}>
    {!value.updatedAt && !value.note && <fieldset className="at-examples">
      <legend>{tx("从样例开始")}</legend>
      {examples.map(example => <button key={example.id} type="button" className="btn btn-ghost"
        onClick={() => applyExample(example)}>{example.name}</button>)}
    </fieldset>}
    <div className="at-editor-grid">
      <label><span>{tx("模板标识")}</span><input ref={idRef} name="id" required value={value.id}
        disabled={Boolean(value.updatedAt)} onChange={(e) => { set('id', e.target.value); touch('id') }} onBlur={() => touch('id')}
        aria-invalid={Boolean(touched.id && errors.id)} aria-describedby={`${formId}-id-hint${touched.id && errors.id ? ` ${formId}-id-error` : ''}`}
        placeholder="daily-report" autoCapitalize="none" spellCheck={false} />
        <small className="at-field-hint" id={`${formId}-id-hint`}>{tx("2–64 位，以小写字母或数字开头，可含 . - _，标识不可重复，创建后不可修改。")}</small>
        {touched.id && errors.id && <small className="at-field-error" id={`${formId}-id-error`} role="status">{errors.id}</small>}</label>
      <label><span>{tx("模板名称")}</span><input ref={nameRef} name="name" required value={value.name}
        onChange={(e) => { set('name', e.target.value); touch('name') }} onBlur={() => touch('name')}
        aria-invalid={Boolean(touched.name && errors.name)} aria-describedby={`${formId}-name-hint${touched.name && errors.name ? ` ${formId}-name-error` : ''}`}
        placeholder={tx("团队日报")} />
        <small className="at-field-hint" id={`${formId}-name-hint`}>{tx("1–80 个字符，支持多语言和常用符号，不能全为空白或包含换行、控制字符。")}</small>
        {touched.name && errors.name && <small className="at-field-error" id={`${formId}-name-error`} role="status">{errors.name}</small>}</label>
      <label><span>{tx("一句话说明")}</span><input maxLength="240" value={value.description}
        onChange={(e) => set('description', e.target.value)} placeholder={tx("让团队每天自动收到一份日报")} /></label>
      <label><span>{tx("生成需求标题")}</span><input maxLength="200" value={value.title}
        onChange={(e) => set('title', e.target.value)} placeholder={tx("每日工作总结")} /></label>
      <label className="wide"><span id={`${formId}-note-label`}>{tx("交给 AI 的工作说明")}</span>
        <textarea ref={noteRef} required maxLength="8000" rows="4" value={value.note}
          aria-labelledby={`${formId}-note-label`} aria-describedby={`${formId}-note-hint`}
          onChange={(e) => set('note', e.target.value)} placeholder={tx("说明 AI 每次需要完成的工作、交付物和验收要求")} />
        <small className="at-field-hint" id={`${formId}-note-hint`}>{tx("写法示例：把会议记录整理成待办表。每行列出任务、负责人和截止日期，缺失项写“待确认”。")}</small></label>
    </div>
    <LocalesEditor summary={tx("多语言（可选）")} languages={localeFields} value={value}
      onChange={(key, map) => set(key, map)}
      fields={[
        { key: 'nameLocales', label: tx("模板名称"), maxLength: 80 },
        { key: 'descriptionLocales', label: tx("一句话说明"), maxLength: 240, wide: true },
        { key: 'noteLocales', label: tx("交给 AI 的工作说明"), maxLength: 8000, textarea: true, rows: 3 },
      ]} />
    <details className="loc-block"><summary>{tx("调度与执行设置")}</summary>
    <div className="at-section"><b>{tx("默认节奏")}</b><div className="at-rhythm">
      {Object.entries(rhythm).map(([key, label]) => <button type="button" key={key}
        aria-pressed={value.every === key} className={value.every === key ? 'on' : ''} onClick={() => chooseRhythm(key)}>{label}</button>)}
    </div>
    {recurring && <div className="at-rhythm">
      {value.every !== 'hourly' && <label className="at-time">{tx("时")}<input type="number" name="atHour" min="0" max="23" value={value.atHour}
        onChange={(e) => set('atHour', Number(e.target.value))} /></label>}
      <label className="at-time">{tx("执行分钟")}<input type="number" name="atMinute" min="0" max="59" value={value.atMinute}
        onChange={(e) => set('atMinute', Number(e.target.value))} /></label>
    </div>}
    {(weekly || value.every === 'monthly') && <fieldset className="at-calendar">
      <legend>{weekly ? tx("每周执行日（可多选）") : tx("每月执行日（可多选）")}</legend>
      <div>{(weekly ? monthDays.slice(0, 7) : monthDays).map(day =>
        <label key={day}><input type="checkbox" name={calendarField[value.every]} value={day}
          required={day === 1 && !selectedDays.length} checked={selectedDays.includes(day)}
          onChange={event => set(calendarField[value.every], event.target.checked ?
            [...selectedDays, day].sort((a, b) => a - b) : selectedDays.filter(selected => selected !== day))} />
          {weekly ? weekdayLabels[day - 1] : day}</label>)}</div>
      {!weekly && <label><input type="checkbox" name="monthLastDay" checked={value.monthDayPolicy === 'last_day'}
        onChange={event => set('monthDayPolicy', event.target.checked ? 'last_day' : 'skip')} />{tx("缺少日期时使用当月最后一天")}</label>}
    </fieldset>}
    {value.every === 'once' && <label className="at-rule">{tx("执行时间（UTC）")}
      <input type="datetime-local" required step="any" max="9999-12-31T23:59:59.999" name="runAt"
        value={(value.runAt || '').replace(/(?:Z|\+00:00)$/, '').replace(/(\.\d{3})\d+$/, '$1')}
        onChange={event => set('runAt', event.target.value ? event.target.value + 'Z' : '')} /></label>}
    {value.every === 'custom' && <label className="at-rule">{tx("自定义规则")}
      <textarea name="customRule" required maxLength="4096" rows="3" spellCheck={false} value={value.customRule || ''}
        placeholder={'DTSTART;TZID=' + (value.timeZone || 'Asia/Shanghai') + ':20300101T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,FR;COUNT=8'}
        onChange={event => set('customRule', event.target.value)} />
      <small className="at-field-hint">{tx("用 DTSTART 指定开始时间，用 UNTIL 设置截止时间或用 COUNT 限制次数。")}</small></label>}
    </div>
    {recurring && <div className="at-section"><b>{tx("默认生效日期")}</b><div className="at-dates">
      <label className="at-unlimited"><input type="checkbox" name="unlimitedDates" checked={!limitedDates}
        onChange={(event) => {
          setChoosingDates(!event.target.checked)
          if (event.target.checked) onChange({ ...value, startDate: '', endDate: '' })
        }} />{tx("长期有效")}</label>
      {[['startDate', '开始日期', startRef], ['endDate', '结束日期', endRef]].map(([key, label, ref]) =>
        <label key={key}><span>{tx(label)}</span><input ref={ref} type="date" name={key} disabled={!limitedDates}
          min="0001-01-01" max="9999-12-31" value={value[key] || ''}
          onChange={(event) => {
            const date = event.target.value
            setChoosingDates(!date && !(key === 'startDate' ? value.endDate : value.startDate))
            set(key, date)
            touch(key)
          }} onBlur={() => touch(key)}
          aria-invalid={Boolean(touched[key] && errors[key])}
          aria-describedby={formId + '-dates-hint' + (touched[key] && errors[key] ? ' ' + formId + '-' + key + '-error' : '')} />
          {touched[key] && errors[key] && <small className="at-field-error" id={formId + '-' + key + '-error'} role="status">{errors[key]}</small>}
        </label>)}
      <small className="at-field-hint at-date-hint" id={formId + '-dates-hint'}>
        {tx("按 {0} 时区计算，包含开始日和结束日；留空的一侧不限制。", [value.timeZone || 'Asia/Shanghai'])}
        <br />{tx("模板日期作为新自动化的默认值；已创建的自动化请单独修改。")}
      </small>
    </div></div>}
    <div className="at-section"><b>{tx("执行要求")}</b><div className="at-checks">
      {capOptions.map(([key, label]) => <label key={key}><input type="checkbox" checked={value.requiredCapabilities.includes(key)} onChange={() => toggleCap(key)} />{label}</label>)}
      <label><span>{tx("失败重试")}</span><input className="small" type="number" min="0" max="10" value={value.retryLimit} onChange={(e) => set('retryLimit', Number(e.target.value))} />{tx(" 次")}</label>
      <label><span>{tx("间隔")}</span><input className="small" type="number" min="1" max="1440" value={value.retryDelayMinutes} onChange={(e) => set('retryDelayMinutes', Number(e.target.value))} />{tx(" 分钟")}</label>
    </div></div>
    </details>
    </form>
  </Modal>
}

export default function AutomationTemplates() {
  useLocale()
  const listRef = useViewportHeight(180)
  const [items, setItems] = useState(null)
  const [revision, setRevision] = useState(null)
  const [conflict, setConflict] = useState(false)
  const [editing, setEditing] = useState(null)
  const [pendingDelete, setPendingDelete] = useState(null)
  const [busy, setBusy] = useState(false)
  const [toggling, setToggling] = useState(null)
  const [visibility, setVisibility] = useState('all')
  const [error, setError] = useState('')
  const pendingLoad = useRef(null)
  function load() {
    if (pendingLoad.current) return pendingLoad.current
    pendingLoad.current = api.automationTemplates().then(data => {
      const latest = data.items || []
      setEditing(draft => {
        if (!draft?.updatedAt) return draft
        const previous = items?.find(item => item.id === draft.id)
        const current = latest.find(item => item.id === draft.id)
        return previous && current ? rebaseTemplateDraft(previous, draft, current) : draft
      })
      setItems(latest)
      setRevision(data.revision)
      setConflict(false)
      setError('')
    }).catch(e => setError(e.message || tx("模板暂时加载失败")))
      .finally(() => { pendingLoad.current = null })
    return pendingLoad.current
  }
  useEffect(() => { load() }, [])
  const enabled = useMemo(() => (items || []).filter((x) => x.enabled).length, [items])
  const visible = (items || []).filter(item => visibility === 'all' || Boolean(item.enabled) === (visibility === 'published'))
  async function save() {
    if (!editing || busy || conflict) return
    if (editing.updatedAt && !items.some(item => item.id === editing.id)) {
      toast(tx("此模板已被删除。草稿仍保留，请复制内容后新建模板。")); return
    }
    const errors = templateErrors(editing, items)
    if (Object.keys(errors).length) { toast(Object.values(errors)[0]); return }
    setBusy(true)
    try {
      const draft = { ...editing, name: editing.name.trim() }
      const next = editing.updatedAt ? items.map((x) => x.id === editing.id ? draft : x) : [...items, draft]
      const result = await api.saveAutomationTemplates(next, revision)
      setRevision(result.revision); setItems(result.items || next); setEditing(null); toast(tx("自动化模板已保存"))
    } catch (e) { if (e.status === 409 || e.status === 428) setConflict(true); toast(tx("保存失败：") + (e.message || tx("请稍后重试"))) }
    finally { setBusy(false) }
  }
  async function toggleEnabled(item) {
    if (busy || conflict) return
    setBusy(true); setToggling(item.id)
    const next = items.map((entry) => entry.id === item.id ? { ...entry, enabled: !item.enabled } : entry)
    try {
      const result = await api.saveAutomationTemplates(next, revision)
      setRevision(result.revision); setItems(result.items || next)
      toast(item.enabled ? tx("模板已停用，客户端不再展示") : tx("模板已启用，客户端可使用"))
    } catch (e) { if (e.status === 409 || e.status === 428) setConflict(true); toast(tx("保存失败：") + (e.message || tx("请稍后重试"))) }
    finally { setBusy(false); setToggling(null) }
  }
  async function remove(item) {
    if (busy || conflict) return
    setBusy(true)
    try { const result = await api.saveAutomationTemplates(items.filter((x) => x.id !== item.id), revision); setRevision(result.revision); setItems(result.items || []); setPendingDelete(null); toast(tx("模板已删除")) }
    catch (e) { if (e.status === 409 || e.status === 428) setConflict(true); toast(tx("删除失败：") + e.message) }
    finally { setBusy(false) }
  }
  if (error && items === null) return <div className="at-page"><div className="at-error"><Icon name="alert" /><b>{tx("模板没有加载出来")}</b><span>{error}</span><button className="btn btn-ghost" onClick={load}>{tx("重新加载")}</button></div></div>
  if (items === null) return <Loading />
  return <section className="at-page">
    {conflict && !editing && <div role="alert"><p>{tx("模板已被其他管理员修改。请加载最新目录后重试。")}</p><button className="btn btn-ghost" onClick={() => { setPendingDelete(null); load() }}>{tx("重新加载")}</button></div>}
    <div className="at-topbar">
      <div className="at-counts" role="group" aria-label={tx("自动化模板")}>
        {[['all', tx("全部"), items.length], ['published', tx("已发布"), enabled],
          ['disabled', tx("已停用"), items.length - enabled]].map(([key, label, count]) =>
          <button key={key} type="button" disabled={busy} onClick={() => setVisibility(key)} aria-pressed={visibility === key}>
            {label}<span>{count}</span>
          </button>)}
      </div>
      <button className="btn btn-primary at-create" disabled={busy} onClick={() => setEditing(blank())}><Icon name="plus" />{tx("新建模板")}</button>
    </div>
    {items.length > 0 && <p id="at-visibility" className="at-visibility-hint" hidden>{tx("停用后客户端不再展示模板，已创建的自动化不受影响。")}</p>}
    {items.length === 0 ? <div className="at-empty"><Icon name="box" /><b>{tx("还没有自动化模板")}</b></div> :
      <div className="at-list admin-viewport-list" ref={listRef} role="region" tabIndex={0} aria-label={tx("自动化模板")}>
        {!visible.length && <div className="at-empty"><b>{tx("当前筛选范围没有匹配记录")}</b></div>}
        {visible.map(item => {
          const timing = timingSummary(item)
          const capabilities = (item.requiredCapabilities || []).map(key => capOptions.find(([id]) => id === key)?.[1] || key).join('、') || tx("基础对话")
          const description = item.description || item.note
          return <article className={'at-card' + (item.enabled ? '' : ' off')} key={item.id}>
            <div className="at-card-icon" data-cycle={item.every} aria-hidden="true">
              <Icon name={{ daily: 'sun', weekly: 'grid', monthly: 'layers', once: 'check' }[item.every] || 'activity'} />
            </div>
            <div className="at-card-main">
              <div className="at-card-title">
                <h3 title={item.name}>{item.name}</h3><code title={item.id}>{item.id}</code>
                {!item.enabled && <em>{tx("已停用")}</em>}
              </div>
              {description && <p title={description}>{description}</p>}
              </div>
            <div className="at-card-meta"><span>{timing}</span><small>{capabilities}</small></div>
            <div className="at-card-actions admin-card-actions">
              <button className="admin-card-action is-primary" disabled={busy} onClick={() => setEditing({ ...item, requiredCapabilities: [...(item.requiredCapabilities || [])] })}>{tx("编辑")}</button>
              <button type="button" className="admin-card-action at-toggle" disabled={busy}
                title={item.enabled ? tx("停用后客户端不再展示模板，已创建的自动化不受影响。") : undefined}
                aria-busy={toggling === item.id} aria-describedby={item.enabled ? 'at-visibility' : undefined}
                aria-label={item.enabled ? tx("停用模板「{0}」", [item.name]) : tx("启用模板「{0}」", [item.name])}
                onClick={() => toggleEnabled(item)}>{toggling === item.id ? tx("保存中…") : item.enabled ? tx("停用") : tx("启用")}</button>
              <button className="admin-card-action is-danger" disabled={busy} onClick={() => setPendingDelete(item)}>{tx("删除")}</button>
            </div>
          </article>
        })}
      </div>}
    {editing && <Editor value={editing} items={items} onChange={setEditing} onCancel={() => setEditing(null)} onSave={save} busy={busy} conflict={conflict} onReload={load} />}
    {pendingDelete && <Confirm title={tx("删除模板")} text={tx("确定删除「{0}」吗？已创建的自动化不会受影响。", [pendingDelete.name])}
      danger confirmText={tx("删除")} onConfirm={() => remove(pendingDelete)} onClose={() => setPendingDelete(null)} />}
  </section>
}
