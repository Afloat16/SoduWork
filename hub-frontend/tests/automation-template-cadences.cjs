const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

module.exports = async function verifyCadences({ js, click, fill, waitFor, clientJs, refreshClient, deviceGet, api }) {
  const year = new Date().getUTCFullYear() + 2
  const startDate = year + '-01-01', endDate = year + '-12-31'
  const instant = year + '-02-01T00:35'
  const rule = 'DTSTART;TZID=Asia/Tokyo:' + year + '0201T100000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=4'
  const check = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
  async function edit(label) {
    await js('[...document.querySelectorAll(".at-card")].find(card => card.querySelector("code").textContent === "quarterly-review").querySelector(".is-primary").click()')
    await waitFor('!!document.querySelector(".at-editor")', 'template editor')
    await js('document.querySelector(".at-editor .at-rhythm").closest("details").open=true')
    await click(label)
  }
  async function saveAndCreate(every) {
    const existingIds = new Set((await deviceGet('schedules')).map(plan => plan.id))
    await click('保存模板')
    await waitFor('!document.querySelector(".at-editor")', 'administrator save: ' + every)
    await refreshClient()
    await clientJs('document.querySelector("[data-sch-recipe=quarterly-review]").click()')
    await waitFor('!!document.querySelector("#schSave:enabled") && Array.from(document.getElementById("schWho")?.options || []).some(option => option.value === "local:codex")',
      'desktop schedule editor: ' + every, clientJs)
    await clientJs('document.getElementById("schWho").value="local:codex"; document.getElementById("schSave").click()')
    for (let i = 0; i < 120; i++) {
      const added = (await deviceGet('schedules')).filter(plan => !existingIds.has(plan.id))
      if (added.length) {
        assert.equal(added.length, 1)
        assert.equal(added[0].every, every)
        return added[0]
      }
      await delay(50)
    }
    assert.fail('Schedule creation failed: ' + every + ' ' + await clientJs('window.notice'))
  }
  async function reloadAfterCompetingEdit(changes) {
    const catalog = (await api('GET', '')).data
    const items = catalog.items.map(item => item.id === 'quarterly-review' ? { ...item, ...changes } : item)
    assert.equal((await api('PUT', '', { items, revision: catalog.revision })).status, 200)
    await click('保存模板')
    await waitFor('!!document.querySelector(".at-dialog [role=alert]")', 'revision conflict')
    await click('加载最新目录，保留草稿')
    await waitFor('!document.querySelector(".at-dialog [role=alert]")', 'reloaded draft')
  }
  await edit('每周')
  await check('[name=weekdays][value="5"]')
  await fill('startDate', startDate)
  await fill('endDate', endDate)
  const weekly = await saveAndCreate('weekly')
  assert.deepEqual(weekly.weekdays, [1, 5])
  assert.equal(weekly.startDate, startDate)
  assert.equal(weekly.endDate, endDate)

  await edit('每周')
  await check('[name=weekdays][value="3"]')
  const remoteDescription = 'Updated by a second administrator'
  await reloadAfterCompetingEdit({ every: 'monthly', monthDays: [20], startDate: '', endDate: '', description: remoteDescription })
  assert.deepEqual(await js('Array.from(document.querySelectorAll("input[name=weekdays]:checked"), input => Number(input.value))'), [1, 3, 5])
  const retried = await saveAndCreate('weekly')
  assert.deepEqual(retried.weekdays, [1, 3, 5])
  assert.equal(retried.startDate, startDate)
  assert.equal(retried.endDate, endDate)
  assert.equal((await api('GET', '')).data.items.find(item => item.id === 'quarterly-review').description, remoteDescription)

  await edit('每月')
  await check('[name=monthDays][value="31"]')
  await check('[name=monthLastDay]')
  const monthly = await saveAndCreate('monthly')
  assert.deepEqual(monthly.monthDays, [1, 31])
  assert.equal(monthly.monthDayPolicy, 'last_day')
  assert.equal(monthly.startDate, startDate)
  assert.equal(monthly.endDate, endDate)

  await edit('仅一次')
  assert.equal(await js('!!document.querySelector("[name=startDate]")'), false)
  await fill('runAt', instant)
  const once = await saveAndCreate('once')
  assert.equal(Date.parse(once.runAt), Date.parse(instant + 'Z'))
  assert.equal(once.startDate, '')

  await edit('自定义')
  await js('const field = document.querySelector("[name=customRule]");' +
    'Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,' + JSON.stringify(rule) + ');' +
    'field.dispatchEvent(new Event("input",{bubbles:true}))')
  const custom = await saveAndCreate('custom')
  assert.equal(custom.customRule, rule)
  assert.equal(custom.timeZone, 'Asia/Tokyo')
  assert.equal(custom.endDate, '')

  await edit('每小时')
  assert.equal(await js('!!document.querySelector("[name=atHour]")'), false)
  await fill('atMinute', '25')
  await check('[name=unlimitedDates]')
  await fill('endDate', endDate)
  const hourly = await saveAndCreate('hourly')
  assert.equal(hourly.atMinute, 25)
  assert.equal(hourly.startDate, '')
  assert.equal(hourly.endDate, endDate)

  await edit('每天')
  await fill('atHour', '16')
  await fill('startDate', startDate)
  await fill('endDate', '')
  const daily = await saveAndCreate('daily')
  assert.equal(daily.atHour, 16)
  assert.equal(daily.atMinute, 25)
  assert.equal(daily.startDate, startDate)
  assert.equal(daily.endDate, '')
  await edit('每天')
  await fill('name', 'Revised report')
  await reloadAfterCompetingEdit({ every: 'weekly', weekdays: [4] })
  assert.deepEqual((await saveAndCreate('weekly')).weekdays, [4])
  assert.equal((await api('GET', '')).data.items.find(item => item.id === 'quarterly-review').name, 'Revised report')
  const retained = (await deviceGet('schedules')).find(plan => plan.id === weekly.id)
  assert.deepEqual(retained.weekdays, weekly.weekdays)
  assert.equal(retained.endDate, weekly.endDate)
}
