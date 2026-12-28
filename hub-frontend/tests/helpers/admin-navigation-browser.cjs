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
  win.setContentSize(2560, 960)
  await visit('clients', '#en-tab-devices')
  record('execution network no longer duplicates the account controls', await js(`
    document.querySelectorAll('.en-tabs button').length === 2 &&
    !document.querySelector('#en-tab-access, .cap-panel, .mail-settings')
  `))
  await visit('account-security', '.account-settings .mail-fields')
  await waitFor('!!document.querySelector(".cap-actions")', 'login policy and mail loaded')
  record('one policy and one mail section align on wide screens', await js(`(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect()
    const top = rect('.account-settings .cap-panel')
    const mail = rect('.account-settings .mail-settings')
    return document.querySelectorAll('.cap-panel').length === 1 && document.querySelectorAll('.mail-settings').length === 1
      && !!document.querySelector('#mail-legal') && top.width > 1240 && Math.abs(top.left - mail.left) < 1 && Math.abs(top.right - mail.right) < 1
  })()`))
  const shapes = await js(`Array.from(document.querySelectorAll('.nav-item svg'), e => e.innerHTML)`)
  record('all visible navigation icons are distinct', shapes.length > 0 && new Set(shapes).size === shapes.length, shapes.length)
  await visit('overview', '.gov-metric')
  record('metric illustrations load as same-origin files under the Hub image policy', await js(`(async () => {
    const images = [...document.querySelectorAll('.gov-metric')].map(e => getComputedStyle(e, '::after').backgroundImage)
    return images.length > 0 && (await Promise.all(images.map(async value => {
      if (!value.startsWith('url("'+location.origin+'/')) return false
      const img = new Image()
      img.src = value.slice(5,-2)
      try { await img.decode(); return img.naturalWidth > 0 } catch { return false }
    }))).every(Boolean)
  })()`))
  const toggle = 'document.querySelector(".top-actions .theme-toggle")'
  await js(toggle + '.click()')
  await waitFor('document.documentElement.dataset.theme === "dark"', 'top bar dark theme')
  await visit('legal-documents', '.legal-fields')
  record('header theme survives page reload', await js('document.documentElement.dataset.theme === "dark"'))
  await js(toggle + '.click()')
  await waitFor('document.documentElement.dataset.theme === "light"', 'top bar light theme')
  for (const index of [1, 0]) {
    await js(`document.querySelectorAll('.legal-switch button')[${index}].click()`)
    await waitFor(`document.querySelectorAll('.legal-switch button')[${index}].matches('[aria-pressed=true]:enabled') && !!document.querySelector('.legal-fields')`, 'switch document with no text')
    record('document switch identifies the current empty draft ' + index, await js(`(() => {
      const title = document.querySelector('#legal-document-title')
      const selected = document.querySelector('.legal-switch [aria-pressed=true]')
      return title.offsetHeight > 8 && title.innerText === selected.innerText &&
        selected.getAttribute('aria-controls') === title.closest('.legal-main').id &&
        document.querySelectorAll('.legal-switch [aria-pressed=true]').length === 1
    })()`))
  }
  win.setContentSize(1366, 768)
  await visit('operations', '.ops-topology header button')
  await js('document.querySelector(".ops-topology header button").click()')
  await waitFor('!!document.querySelector("#en-tab-runners[aria-selected=true]")', 'monitor to runner board')
  record('node management opens the runner tab', await js('location.hash === "#/clients"'))
  await visit('audit', '.nav-item.active')
  record('deep link keeps the current page and menu search visible', await currentInView())
  const firstGroup = '.nav-group:first-of-type .nav-label'
  await js(`document.querySelector('${firstGroup}').click()`)
  record('collapsed navigation is inert while its height animates', await js(`(() => {
    const fold = document.querySelector('.nav-fold')
    const item = fold.querySelector('.nav-item')
    item.focus()
    return fold.inert && fold.getAttribute('aria-hidden') === 'true' && document.activeElement !== item
  })()`))
  await js(`document.querySelector('${firstGroup}').click()`)
  record('reopening restores navigation focus targets', await js(`!document.querySelector('.nav-fold').inert`))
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
