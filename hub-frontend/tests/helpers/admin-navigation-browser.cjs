// Exercise deep links, search, and narrow layouts with the same read-only data as the page sweep.
async function checkAdminNavigation({ win, js, waitFor, sleep, changeLocale, origin, results }) {
  const record = (name, ok, evidence) => results.push({ name, ok, evidence })
  const visit = async (screen, selector) => {
    await win.loadURL(origin + '/?screen=' + screen)
    await waitFor('!!document.querySelector(' + JSON.stringify(selector) + ')', screen)
    await sleep(120)
  }
  const currentInView = () => js(`(() => {
    const nav = document.querySelector('#admin-nav').getBoundingClientRect()
    const row = document.querySelector('.nav-item.active')?.getBoundingClientRect()
    const search = document.querySelector('#admin-nav input').getBoundingClientRect()
    return row?.height > 0 && row.top >= Math.max(search.bottom, nav.top) - 1 && row.bottom <= nav.bottom + 1
      && search.top >= nav.top - 1
  })()`)
  win.setContentSize(1366, 768)
  await visit('operations', '.ops-topology header button')
  await js('document.querySelector(".ops-topology header button").click()')
  await waitFor('!!document.querySelector("#en-tab-runners[aria-selected=true]")', 'monitor to runner board')
  record('node management opens the runner tab', await js('location.hash === "#/clients"'))
  await visit('audit', '.nav-item.active')
  record('deep link keeps the current page and menu search visible', await currentInView())
  const key = value => js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: ' + JSON.stringify(value) + ' }))')
  await key('/')
  record('slash focuses navigation', await js('document.activeElement.matches("#admin-nav input")'))
  await key('ArrowDown')
  record('down moves to the first visible page', await js('document.activeElement === document.querySelector(".nav-item")'))
  await key('ArrowUp')
  record('up returns to search', await js('document.activeElement.matches("#admin-nav input")'))
  await js(`(() => {
    const input = document.querySelector('#admin-nav input')
    const label = document.querySelector('.nav-item[href="#/overview"] .nav-copy').textContent
    document.querySelector('.nav-group .nav-label').click()
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, label)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await waitFor('document.querySelectorAll(".nav-item").length === 1', 'filter menu')
  const enter = composing => js('document.querySelector("#admin-nav input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,isComposing:' + composing + '}))')
  await enter(true)
  record('IME confirmation does not navigate', await js('location.hash === "#/audit"'))
  await enter(false)
  await sleep(160)
  record('Enter opens a unique match in a collapsed group', await js('location.hash === "#/overview"') && await currentInView())

  win.setContentSize(390, 768)
  await visit('account-security', '.page-title h1')
  const top = await js(`(() => {
    const title = document.querySelector('.page-title h1')
    const bar = document.querySelector('.topbar')
    return {height:bar.offsetHeight, title:title.offsetHeight, line:parseFloat(getComputedStyle(title).lineHeight)}
  })()`)
  record('compact toolbar leaves room for the page title', top.height <= 78 && top.title <= top.line * 2 + 1, top)
  await js('document.querySelector(".admin-menu-toggle").click()')
  await sleep(100)
  record('mobile menu opens on the current page', await currentInView())
  await js('document.querySelector("main").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))')
  await sleep(80)
  record('outside press dismisses the mobile menu', await js('!document.querySelector("#admin-nav.is-open")'))
  await visit('audit', '.admin-audit-page .empty')
  record('audit empty message fits without horizontal scrolling', await js(`(() => {
    const list = document.querySelector('.admin-audit-page .tscroll')
    return list.scrollWidth <= list.clientWidth + 1
  })()`))
  await visit('clients', '.en-tabs button')
  record('all execution network tabs visible on a phone', await js(`(() => {
    const tabs = document.querySelector('.en-tabs')
    return tabs.scrollWidth <= tabs.clientWidth + 1 && [...tabs.querySelectorAll('b')].every(el => el.scrollWidth <= el.clientWidth + 1)
  })()`))
  await visit('plugins', '.plugin-catalog-refine .select-menu')
  const widths = await js('[...document.querySelectorAll(".plugin-catalog-refine .select-menu")].map(el=>el.clientWidth)')
  record('plugin filters leave room for labels', widths.length >= 4 && widths.every(w => w >= 115), widths)
  await visit('client-releases', '.cr-row')
  record('release platform and filename fit without overlap', await js(`[...document.querySelectorAll('.cr-row')].every(row => {
    const platform = row.querySelector('.cr-platform')
    const name = row.querySelector('.cr-artifact b')
    return platform.scrollWidth <= platform.clientWidth + 1 && name.scrollWidth <= name.clientWidth + 1
  })`))
  win.setContentSize(320, 720)
  await changeLocale('zh-CN')
  await visit('plugins', '.plugin-admin-more')
  await js('document.querySelector(".plugin-admin-more summary").click()')
  record('wrapped actions keep the plugin menu on screen', await js(`(() => {
    const box = document.querySelector('.plugin-admin-more-menu').getBoundingClientRect()
    return box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
  })()`))
  await changeLocale('en-US')
  for (const [id, selector] of [['insights', '.oi-trend-tabs'], ['account-security', '.mail-section-head']]) {
    await visit(id, selector)
    record(id + ' English labels fit at 320px', await js('document.documentElement.scrollWidth <= innerWidth + 1'))
  }
  win.setSize(1280, 900)
}
module.exports = { checkAdminNavigation }
