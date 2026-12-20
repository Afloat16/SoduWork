'use strict';

const assert = require('node:assert/strict');

function overview(source, model, tokens, days) {
  const size = source === 'hub' ? 8 : 2;
  const recent = Array.from({length: size}, (_, i) => ({
    id: source + i, title: source + '-work-' + i, model, agent: source === 'local' ? 'kimi' : 'pi',
    sourceType: i % 2 ? 'task' : 'chat', sourceLabel: i % 2 ? '需求执行' : '对话',
    taskId: i % 2 ? 'fixture-issue-' + i : '', tokens: tokens / size,
    requests: 1, durationMs: 2000, costKnown: true, currency: 'USD', costMicrousd: 5000,
    quality: 'reported', occurredAt: new Date(Date.UTC(2026, 0, 7, 15 - i, source === 'hub' ? 30 : 0)).toISOString(),
  }));
  return {
    days, agentNames: {pi: 'Pi', kimi: 'Kimi Code'}, summary: {tokens, sessions: size, requests: size, durationMs: 2000 * size, costMicrousd: 5000 * size},
    byAgent: [{agent: 'pi', model, provider: source, tokens, sessions: size}],
    bySource: [{key: 'chat', label: 'Chat', tokens: tokens / 2, sessions: size / 2},
      {key: 'task', label: 'Issue', tokens: tokens / 2, sessions: size / 2}],
    trend: Array.from({length: days}, (_, i) => ({key: '2026-01-' + String(i + 1).padStart(2, '0'),
      tokens: i + 1 === days ? tokens : 0})),
    quality: {reported: size, estimated: 0, reconciled: 0, unknown: 0},
    costQuality: {records: size, unknown: 0, otherCurrency: 0}, recent,
  };
}

module.exports = async function auditUsage({js, click, until, win, delay, shot}) {
  // The audit window is offscreen. Enable normal Chromium focus events for keyboard navigation.
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled: true});
  try {
    await checkUsage({js, click, until, win, delay, shot});
  } finally {
    win.webContents.debugger.detach();
  }
};

async function checkUsage({js, click, until, win, delay, shot}) {
  const quota = {enabled: true, totalLimited: true, limit: 18000, used: 8000, remaining: 10000,
    planName: 'Fixture allowance', period: '2026-01', resetsAt: '2026-02-01T00:00:00+08:00', models: []};
  const payload = {days: 7, hub: overview('hub', 'Hub Alpha', 8000, 7),
    local: overview('local', 'Local Beta', 2000, 7), quota};
  await js('fixtureData.myUsage=' + JSON.stringify(payload) + '; void 0');
  assert.equal(await js('document.querySelector("#usagePanel [data-days][aria-pressed=true]").dataset.days'), '7');
  await click('#usageRefresh');
  await until('document.querySelector(".usage-big b")?.title === "10,000 Tokens"');
  assert.deepEqual(await js('Array.from(document.querySelectorAll(".usage-xaxis span"), el => el.textContent)'),
    payload.hub.trend.map(row => row.key.slice(5)));
  const read = selector => js('document.querySelector(' + JSON.stringify(selector) + ')?.innerText');
  const readRecords = () => js('Array.from(document.querySelectorAll("[data-record]"), b => b.textContent)');
  const recordRows = () => js('Array.from(document.querySelectorAll(".usage-records tbody tr"), row => row.innerText)');
  const key = code => {
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({type, keyCode: code});
  };
  async function chooseGroup(value) {
    // macOS opens a native popup outside the offscreen test window.
    if (process.platform === 'darwin') {
      await js(`{const group = document.querySelector('#usageGroup');
        group.value = ${JSON.stringify(value)};
        group.dispatchEvent(new Event('change', {bubbles:true}));} void 0`);
      return;
    }
    // Native select dispatches change on keyboard selection.
    await js('document.querySelector("#usageGroup").focus()');
    key(value === 'scene' ? 'End' : 'Home');
    if (value === 'model') key('Down');
    await until('document.querySelector("#usageGroup").value===' + JSON.stringify(value));
  }

  const initialSkin = await js('currentSkinId()');
  for (const skin of ['bear-vivid', initialSkin]) {
    await js(`applySkin(${JSON.stringify(skin)})`);
    const point = await js(`(() => {
      const bar = document.querySelector('.usage-bar[data-day="2026-01-07"]');
      bar.scrollIntoView({block:'nearest'});
      const rect = bar.getBoundingClientRect();
      return {x:Math.round(rect.left + rect.width / 2), y:Math.round(rect.bottom - 10)};
    })()`);
    win.webContents.sendInputEvent({type:'mouseMove', ...point});
    await until('document.querySelector("#usageDayRead").offsetWidth > 0');
    assert.match(await read('#usageDayRead'), /2026-01-07.*8,000.*2,000/s);
    win.webContents.sendInputEvent({type:'mouseMove', x:1, y:1});
    await until('document.querySelector("#usageDayRead").offsetWidth === 0');
  }
  await click('#usageQuotaDetails');
  assert.match(await read('#usageDialog[open]'), /Fixture allowance/);
  assert.match(await read('#usageDialogBody'), /18,000/);
  await click('#usageDialogClose');
  const firstPage = await readRecords();
  assert.equal(firstPage.length, 5);
  const firstRows = await recordRows();
  await click('#usageNext');
  const secondPage = await readRecords();
  assert.equal(secondPage.length, 5);
  assert.equal(new Set([...firstRows, ...await recordRows()]).size, 10);
  await click('#usagePrev');
  assert.deepEqual(await readRecords(), firstPage);

  await chooseGroup('model');
  assert.match(await read('.usage-rank-scroll'), /Hub Alpha/);
  assert.match(await read('.usage-rank-scroll'), /Local Beta/);
  await click('[data-source="local"]');
  assert.deepEqual(await readRecords(), ['对话', 'local-work-1']);
  assert.doesNotMatch(await read('.usage-rank-scroll'), /Hub Alpha/);
  assert.equal(await js('document.querySelector(".usage-big b").title'), '10,000 Tokens');
  await click('[data-day="2026-01-06"]');
  assert.equal(await js('document.activeElement.dataset.day'), '2026-01-06');
  key('Right');
  await until('document.querySelector("#usageDayRead").textContent.includes("2026-01-07")');
  assert.equal(await js('document.querySelector(".usage-bar:focus-visible")?.dataset.day'), '2026-01-07');
  assert.ok(await js('document.querySelector("#usageDayRead").offsetWidth > 0'));
  assert.match(await read('#usageDayRead'), /2,000/);
  await chooseGroup('scene');
  await click('[data-scene="task"]');
  assert.deepEqual(await readRecords(), ['local-work-1']);
  await click('[data-record="0"]');
  assert.equal(await read('#usageDialogTitle'), 'local-work-1');
  assert.match(await read('#usageDialogBody'), /Local Beta/);
  assert.equal(await js('document.querySelector("#usageDialog [data-task]").dataset.task'), 'fixture-issue-1');
  await click('#usageDialogClose');
  await click('#usageClearScene');
  assert.deepEqual(await readRecords(), ['对话', 'local-work-1']);
  await click('[data-source="hub"]');
  assert.deepEqual(await readRecords(), ['对话', 'hub-work-1', '对话', 'hub-work-3', '对话']);
  assert.equal(await js('document.querySelector("[data-record]").parentElement.querySelector("small:not(.usage-mobile)")'), null);
  await click('[data-source="all"]');
  await chooseGroup('agent');

  await js('fixtureFailures.add("myUsage");void 0');
  await click('#usageRefresh');
  await until('document.querySelector("#usageRefresh").classList.contains("has-error")');
  assert.deepEqual(await readRecords(), firstPage);
  await js('fixtureFailures.delete("myUsage");void 0');
  await click('#usageRefresh');
  await until('!document.querySelector("#usageRefresh").classList.contains("has-error")');
  await js('document.querySelector("#usageBody").scrollTop = 0');
  await delay(100);
  await shot('usage-populated');
  win.setContentSize(820, 620);
  await delay(100);
  assert.ok(await js('document.querySelector("#usageBody").scrollWidth <= document.querySelector("#usageBody").clientWidth + 1'));
  await shot('usage-populated-narrow');
  win.setContentSize(1440, 1000);
  await delay(100);

  // Unlimited plans and longer rankings must keep the summary and chart aligned.
  const busy = structuredClone(payload);
  busy.quota = { enabled: false, used: 0 };
  const agents = ['Pi', 'OpenCode', 'Kimi Code', 'Codex Harness', 'DeepSeek Harness', 'Qwen Code'];
  for (const source of ['hub', 'local']) {
    const view = busy[source];
    view.agentNames = Object.fromEntries(agents.map(agent => [agent, agent]));
    const totals = source === 'hub' ? [310000,205000,79000,68000,38000,20000] : [0,61000,30000,0,0,9000];
    view.summary.tokens = totals.reduce((a,b) => a+b,0);
    view.byAgent = agents.flatMap((agent,i) => totals[i] ? [{agent, model:view.byAgent[0].model, tokens:totals[i], sessions:1}] : []);
    const weights = source === 'hub' ? [10,16,8,24,12,18,12] : [4,22,6,12,18,8,30];
    view.trend.forEach((row,i) => { row.tokens = view.summary.tokens * weights[i]/100; });
  }
  await js('fixtureData.myUsage=' + JSON.stringify(busy) + '; void 0');
  await click('#usageRefresh');
  await until('document.querySelector(".usage-status")?.textContent.includes("不限额")');
  assert.equal(await js('document.querySelector(".usage-quota .usage-track").getBoundingClientRect().height'), 0);
  assert.ok(await js('Array.from(document.querySelectorAll(".usage-analysis article"), el => el.offsetHeight).every((v,_,a) => v === a[0])'));
  assert.ok(await js('((el) => el.scrollHeight > el.clientHeight)(document.querySelector(".usage-rank-scroll"))'));
  assert.match(await read('.usage-primary h2'), /近 7 天用量/);
  assert.match(await read('.usage-quota'), /当前账户未设置用量上限/);
  assert.doesNotMatch(await read('.usage-quota'), /已用 0/);
  await shot('usage-light-overview');
  const secondaryColors = new Set();
  for (const skin of ['soduwork-logo','bear-ruby','bear-vivid','box-biz','diamond-ice','jade-orb','soduwork-signature']) {
    await js(`applySkin(${JSON.stringify(skin)})`);
    await delay(100);
    const colors = await js(`(() => {
      const ring = getComputedStyle(document.querySelector('.usage-ring')).backgroundImage;
      return ['hub','local'].map(key => {
        const bar = getComputedStyle(document.querySelector('.usage-bar .' + key)).backgroundColor;
        const dots = [...document.querySelectorAll('.usage-dot.' + key)];
        return ring.includes(bar) && dots.length === 2 && dots.every(dot => getComputedStyle(dot).backgroundColor === bar) ? bar : null;
      });
    })()`);
    assert.ok(colors.every(Boolean), skin);
    assert.notEqual(colors[0], colors[1], skin);
    secondaryColors.add(colors[1]);
    if (skin === 'soduwork-logo' || skin === 'bear-ruby') await shot('usage-' + skin);
  }
  assert.equal(secondaryColors.size, 7);
  await js(`applySkin(${JSON.stringify(initialSkin)})`);
  await js(`fixtureData.myUsage.local.byAgent.push({agent:'app-ai',tokens:271});
    fixtureData.myUsage.local.summary.tokens += 271; void 0`);
  await click('#usageRefresh');
  await until('document.querySelector(".usage-attribution")?.textContent.includes("其他用量（已计入总量）")');
  assert.ok(await js(`(() => {
    const list = document.querySelector('.usage-rank-scroll');
    const rows = list.querySelectorAll('.usage-rank');
    return rows[3].getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1
      && list.scrollHeight > list.clientHeight;
  })()`));
  await shot('usage-ranking-extra');
  const checks = structuredClone(payload);
  checks.hub.recentByWork = true;
  checks.hub.recent = [
    {...payload.hub.recent[0], eventId:'hub-conversation', requests:2, tokens:3000},
    {...payload.hub.recent[0], id:'hub-model-2', eventId:'hub-conversation', model:'Hub Gamma', requests:3, tokens:5000},
  ];
  checks.local.recentByWork = true;
  checks.local.summary.tokens = 1056;
  checks.local.quality.reported = 6;
  checks.local.byAgent = [{agent:'app-ai',model:'Local Beta',tokens:1056,sessions:2}];
  checks.local.trend.at(-1).tokens = 1056;
  checks.local.recent = [143,291,277,118,150,77].map((tokens,i) => ({
    ...payload.local.recent[0], id:'check-' + i, sourceId:i < 5 ? 'probe' : 'other',
    title:'模型检测',sourceType:'model_check',sourceLabel:'模型检测',agent:'app-ai',tokens,
    input:tokens-80,output:80,reasoning:50,cacheRead:0,cacheWrite:0,durationMs:0,
    occurredAt:'2026-01-07T10:18:15Z'
  }));
  await js('fixtureData.myUsage=' + JSON.stringify(checks) + '; void 0');
  await click('#usageRefresh');
  await until('document.querySelector(".usage-big b")?.title === "9,056 Tokens"');
  assert.equal((await readRecords()).length, 3);
  assert.match(await read('.usage-records'), /近期工作数 · 3/);
  await click('[data-record="0"]');
  assert.match(await read('#usageDialogBody'), /多个模型/);
  assert.match(await read('#usageDialogBody'), /用量明细 · 2/);
  assert.match(await read('#usageDialogBody'), /Hub Gamma/);
  await click('#usageDialogClose');
  await click('[data-source="local"]');
  await until('document.querySelector(".usage-records tbody").textContent.includes("979")');
  assert.deepEqual(await readRecords(), ['模型检测','模型检测']);
  assert.match((await recordRows())[0], /5\s+979/);
  await click('[data-record="0"]');
  assert.match(await read('#usageDialogBody'), /请求明细 · 5/);
  assert.equal(await js('document.querySelectorAll(".usage-detail-list li").length'), 5);
  await shot('usage-work-details');
  await js('applySkin("box-biz"); document.querySelector(".usage-parts-scroll").focus()');
  key('Tab');
  await until('document.querySelector(".usage-detail-list summary:focus-visible")');
  key('Space');
  await until('document.querySelector(".usage-detail-list details[open]")');
  assert.match(await read('.usage-detail-list details[open]'), /输入量 63/);
  assert.match(await read('.usage-work-summary'), /输出量 400\s+其中推理 250/);
  assert.doesNotMatch(await read('.usage-detail-list'), /Local Beta|缓存读取|活跃时长/);
  assert.ok(await js(`(() => {
    const body = document.querySelector('.usage-detail-list details[open] .usage-part-body');
    const stats = body.querySelectorAll('.usage-stats span');
    return stats.length === 3 && [...body.querySelectorAll('dt')].every((label,i) =>
      Math.abs(label.getBoundingClientRect().left - stats[i].getBoundingClientRect().left) < 1);
  })()`));
  await click('.usage-detail-list li:nth-child(2) summary');
  assert.equal(await js('document.querySelectorAll(".usage-detail-list details[open]").length'), 2);
  await shot('usage-request-expanded');
  win.setContentSize(400,720);
  await delay(150);
  assert.ok(await js(`[...document.querySelectorAll('#usageDialog, .usage-work-summary, .usage-parts-scroll, details[open] .usage-part-body')]
    .every(el => el.scrollWidth <= el.clientWidth)`));
  await shot('usage-request-narrow');
  win.setContentSize(1440,1000);
  await delay(100);
  await js(`applySkin(${JSON.stringify(initialSkin)})`);
  await click('.usage-work-summary summary');
  assert.match(await read('.usage-work-summary'), /应用直接调用模型/);
  win.setContentSize(820,620);
  await delay(150);
  assert.ok(await js(`(() => {
    const list = document.querySelector('.usage-parts-scroll');
    const positions = () => ['#usageDialogClose','.usage-work-summary strong','#usagePartsTitle']
      .map(selector => document.querySelector(selector).getBoundingClientRect().top).join(',');
    const before = positions();
    list.scrollTop = list.scrollHeight;
    return list.scrollTop > 0 && positions() === before && document.querySelector('#usageDialog').scrollTop === 0;
  })()`));
  await shot('usage-work-scroll');
  win.setContentSize(1440,1000);
  await delay(100);
  await click('#usageDialogClose');
  await click('[data-source="all"]');
  // Exercise the reported total, its runtime-only denominator and both exceptions.
  const sample = structuredClone(payload);
  function setSample(view, rows, names) {
    view.agentNames = names;
    view.recent = rows;
    view.byAgent = rows.map(row => ({...row, sessions:1}));
    view.summary.tokens = rows.reduce((n,row)=>n+(row.tokens || 0),0);
    view.quality = {reported:rows.filter(row=>row.tokens !== null).length,
      reconciled:0, estimated:0, unknown:rows.filter(row=>row.tokens === null).length};
    view.trend.forEach((day,i)=>{ day.tokens = i === view.trend.length-1 ? view.summary.tokens : 0; });
  }
  const sampleRow = (agent, sourceType, label, tokens, minute) => ({
    agent, sourceType, sourceLabel:label, title:label, tokens, model:'Qwen3.6', requests:1,
    quality:tokens === null ? 'unknown' : 'reported', occurredAt:`2026-01-07T05:${minute}:00Z`,
  });
  setSample(sample.hub, [sampleRow('kimi','chat','对话',6000,'10')], {kimi:'Kimi Code'});
  setSample(sample.local, [
    sampleRow('opencode','chat','对话',11504,'15'),
    sampleRow('app-ai','conversation_title','生成对话标题',271,'14'),
    sampleRow('unmapped-old-id','chat','对话',128,'13'),
    sampleRow('pi','chat','对话',null,'12'),
  ], {opencode:'OpenCode', pi:'Pi'});
  await js('fixtureData.myUsage=' + JSON.stringify(sample) + '; void 0');
  await click('#usageRefresh');
  await until('document.querySelector(".usage-attribution")?.textContent.includes("271")');
  assert.match(await read('.usage-attribution'), /底座未识别[\s\S]*128/);
  assert.match(await read('.usage-denominator'), /17,504 Tokens/);
  assert.doesNotMatch(await read('.usage-ranking'), /app-ai|unmapped-old-id/);
  assert.match(await read('.usage-quality'), /用量状态未知[\s\S]*1/);
  assert.match(await read('.usage-records'), /用量未知/);
  await js('document.querySelector(".usage-ranking").scrollIntoView({block:"start",behavior:"instant"})');
  await delay(100);
  await shot('usage-attribution');
  await click('[data-other="unidentified"]');
  assert.deepEqual(await readRecords(), ['对话']);
  assert.match(await read('.usage-records tbody'), /底座未识别[\s\S]*128/);
  await click('[data-other="direct"]');
  assert.deepEqual(await readRecords(), ['生成对话标题']);
  await click('#usageClearScene');
  await js('document.querySelector(".usage-quality").scrollIntoView({block:"end",behavior:"instant"})');
  await delay(100);
  await shot('usage-record-status');
  await js('fixtureData.myUsage=' + JSON.stringify(payload) + '; void 0');

  // The device ledger uses a fixed scene label as the title of private model-check receipts.
  await js(`Object.assign(fixtureData.myUsage.local.recent[0], {
    title:'模型检测', sourceType:'model_check', sourceLabel:'模型检测', model:'本地模型'
  }); delete fixtureData.myUsage.quota.planName; void 0`);
  await click('[data-source="local"]');
  for (const [language, heading, scene, model, limit] of [
    ['en-US', 'Usage ranking', 'Model check', 'Local model', 'Total quota'],
    ['ja-JP', '使用量ランキング', 'モデルの動作確認', 'ローカルモデル', '合計利用枠'],
    ['ko-KR', '사용량 순위', '모델 작동 확인', '로컬 모델', '총 한도'],
  ]) {
    await js('SoduWorkI18n.setLocale(' + JSON.stringify(language) + ', {persist:false,broadcast:false})');
    await click('#usageRefresh');
    await until('document.querySelector(".usage-ranking h3").textContent===' + JSON.stringify(heading));
    assert.equal((await readRecords())[0], scene);
    assert.ok((await read('.usage-records')).includes(model));
    assert.ok((await read('.usage-balance + .usage-track + small')).includes(limit));
  }
  await js('SoduWorkI18n.setLocale("zh-CN", {persist:false,broadcast:false})');

  await js('fixtureFailures.add("myUsage");void 0');
  await click('[data-days="90"]');
  await until('document.querySelector("#usageRetry")');
  assert.deepEqual(await readRecords(), []);
  await js('fixtureFailures.delete("myUsage");void 0');
  await click('[data-days="7"]');
  await until('document.querySelector("[data-record]")');
  await click('[data-record="0"]');
  const scopeCleared = await js(`(() => {
    fixtureOverrides.myUsage = () => new Promise(resolve => window.releaseScopeUsage = resolve);
    window.dispatchEvent(new CustomEvent('soduwork-data-scope-changed'));
    return !document.querySelector('[data-record], #usageDialog[open]') &&
      !document.querySelector('#usagePanel').textContent.includes('hub-work-1');
  })()`);
  assert.equal(scopeCleared, true);
  await js('releaseScopeUsage({hub:null, local:null, quota:null}); delete fixtureOverrides.myUsage; void 0');
  await until('document.querySelector("#usageRetry")');
}
