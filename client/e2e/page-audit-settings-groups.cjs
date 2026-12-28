// Check rendered edges in the preferences window with the production settings controls.
'use strict';
const assert = require('node:assert/strict');

module.exports = async function checkSettingsGroups({ win, js, click, type, until, shot, report, resize }) {
  const go = async view => {
    await click('#wsSettingsDialog [data-view="' + view + '"]');
    await until('WorkspaceHost.view === ' + JSON.stringify(view));
  };
  const settled = () => js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const rect = async selector => js(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`);
  const near = (value, expected, label) => {
    assert.ok(Math.abs(value - expected) <= 1, label + ': expected ' + expected + ', got ' + value);
  };
  const edges = async (outer, inner, inset = 0) => {
    const a = await rect(outer), b = await rect(inner);
    near(b.left - a.left, inset, inner + ' left');
    near(a.right - b.right, inset, inner + ' right');
  };
  const detailHeading = async (panel, section, leading) => {
    const card = await rect(panel + ' ' + section);
    const left = await rect(panel + ' ' + leading), right = await rect(panel + ' .cfg-detail-head > .cfg-state');
    near(left.left - card.left, 8, panel + ' detail heading inset');
    near(card.right - right.right, 8, panel + ' detail status inset');
  };

  await js('fixtureOverrides.syncConfig = () => true; void 0');
  await go('skin');
  for (const size of ['small', 'large', 'medium']) {
    await click('#fontSeg [data-font="' + size + '"]');
    for (const [width, height] of [[560, 440], [960, 700]]) {
      await resize(width, height);
      const groups = await js(`[...document.querySelectorAll('.ws-settings-sidebar .ws-nav-group')].map(group => {
        const label = group.querySelector('.ws-section-label');
        const range = document.createRange(); range.selectNodeContents(label);
        const sidebar = group.closest('nav').getBoundingClientRect();
        return { label: range.getBoundingClientRect().left, bottom: label.getBoundingClientRect().bottom,
          sidebar: [sidebar.left, sidebar.right], rows: [...group.querySelectorAll('button')].map(button => {
            const row = button.getBoundingClientRect(), icon = button.querySelector('svg').getBoundingClientRect();
            const text = button.querySelector('span').getBoundingClientRect();
            return { key:button.dataset.view, left:row.left, right:row.right, top:row.top, icon:icon.left, text:text.left,
              singleLine:text.height <= parseFloat(getComputedStyle(button).lineHeight) + 1 };
          }) };
      })`);
      assert.deepEqual(groups.map(group => group.rows.length), [2, 4, 2, 4]);
      assert.deepEqual(groups.at(-1).rows.map(row => row.key), ['settings', 'skin', 'companions', 'shortcuts']);
      const first = groups[0].rows[0];
      for (const group of groups) {
        near(group.label - first.left, 12, 'section heading inset');
        near(group.rows[0].top - group.bottom, 7, 'heading-to-item gap');
        for (const row of group.rows) {
          near(row.left - group.sidebar[0], group.sidebar[1] - row.right, 'navigation outside gutters');
          near(row.icon, group.label, 'navigation icon');
          near(row.text, first.text, 'navigation text');
          assert.ok(row.singleLine, 'navigation label wraps at ' + width + ' / ' + size);
        }
      }
    }
  }
  report.checks.push('Sidebar label, icon and text columns plus equal outside gutters at three font sizes and two window sizes');

  await js(`fixtureData.myModels.providers = [{id:'demo-models', name:'示例模型服务', modelNames:[]}];
    const node = {runnerId:'demo', label:'示例执行机', owned:true, online:true, scope:'current-instance', agents:[{key:'pi',name:'Pi',installed:true}]};
    fixtureData.runners.runners = [node]; fixtureData.localAgentSetup = {machines:[node], modelCount:0}; void 0`);
  await go('account');
  await edges('#personalAccountContent', '[data-account-section="devices"]');
  for (const key of ['devices', 'privacy', 'security']) {
    const section = '[data-account-section="' + key + '"]';
    await edges(section + ' .ac-section-head', section + ' .ac-section-body');
  }
  await click('[data-email-change]'); await click('.ac-email-change [data-ac-close]');
  await go('agents');
  await click('[data-atoggle="demo~pi"]');
  await until('document.querySelector(".ag-drawer")');
  await click('.ag-drawer [data-adrawer-x]');
  await click('[data-agtab="runners"]');
  await click('#agRefresh');
  await until('document.querySelector("[data-rn-card-toggle=demo]")');
  await click('[data-rn-card-toggle="demo"]');
  await until('document.querySelector(".rn-card.is-expanded")');
  await edges('.rn-route', '.rn-workspace');
  await edges('.rn-workspace', '.rn-card');
  await edges('.rn-card-head', '.rn-card-scan');
  await edges('.rn-card-scan', '.rn-agents');
  assert.equal(await js("document.querySelectorAll('.rn-directory, [data-rn-card-jump]').length"), 0);
  await until('!document.querySelector("#deskToast.show")');
  await shot('runner-details');
  await go('cloud');
  await click('.ce-empty [data-ce-add]');
  await until('document.querySelector(".ce-dialog[open]")');
  await edges('.ce-dialog form > header', '.ce-dialog .ce-dialog-body');
  await edges('.ce-dialog form > header', '.ce-dialog footer');
  await click('.ce-dialog footer [data-ce-dismiss]');

  for (const width of [560, 960, 1440]) {
    await resize(width, 700);
    await go('models');
    await click('[data-mdselect="demo-models"]');
    await edges('#mdPanel .cfg-master-search', '#mdPanel .cfg-nav-item');
    await edges('#mdPanel .cfg-nav-group', '#mdPanel .cfg-master-search');
    const model = await rect('#mdPanel .cfg-nav-item');
    near((await rect('#mdPanel .cfg-nav-group header span')).left - model.left, 12, 'model group title');
    near(model.right - (await rect('#mdPanel .cfg-nav-group header em')).right, 12, 'model group count');
    const icon = await rect('#mdPanel .cfg-detail-icon');
    await detailHeading('#mdPanel', '[role=tabpanel]:not([hidden])', icon.width ? '.cfg-detail-icon' : '.cfg-detail-title');
    if (width === 1440) await shot('nested-models');

    await go('codeacct');
    for (const tab of ['token', 'ssh', 'test', 'identity']) {
      const button = '[data-caopen="' + tab + '"]';
      await click(button);
      await until('document.querySelector(' + JSON.stringify(button + '[aria-pressed="true"]') + ')');
      const item = await rect(button);
      near((await rect(button + ' .ca-nav-icon')).left - item.left, 12, 'code account icon');
      near((await rect('#caPanel .cfg-master-head strong')).left - item.left, 12, 'code account heading');
      await edges('#caPanel .cfg-detail-section', '#caPanel .cfg-detail-callout');
      await detailHeading('#caPanel', '.cfg-detail-section', '.cfg-detail-icon');
    }
    if (width === 1440) await shot('nested-code-account');
  }
  await resize(960, 700);
  await go('archive');
  for (const tab of ['projects', 'chats']) {
    await click('[data-archive-tab="' + tab + '"]');
    const frame = await rect('.archive-history-filters');
    near((await rect('.archive-history-tabs')).left - frame.left, 8, 'archive tabs');
    await edges('.archive-history-filters', '[data-archive-tabpanel="' + tab + '"] .archive-history-list');
  }
  await shot('archive-groups');
  await go('usage');
  await until('document.querySelector(".usage-grid")');
  await edges('.usage-grid', '.usage-analysis');
  await edges('.usage-grid', '.usage-records');
  await go('skin');
  // The marker scales with the heading font. Measure the gutter before it.
  const skinTitleLeft = await js(`(() => {
    const title = document.querySelector('.skin-section-title');
    const range = document.createRange(); range.selectNodeContents(title.firstChild);
    return range.getBoundingClientRect().left - parseFloat(getComputedStyle(title, '::before').width)
      - parseFloat(getComputedStyle(title).columnGap);
  })()`);
  near(skinTitleLeft - (await rect('.skin-grid')).left, 8, 'appearance section title marker');
  await shot('appearance-groups');
  assert.equal(await js('document.querySelectorAll("#companionsPanel .companion-visual").length'), 0);
  await go('settings');
  const visibilitySwitch = 'document.querySelector("#settingsPanel .desktop-entries #petVisibleChk")';
  assert.equal(await js(visibilitySwitch + '.labels[0].textContent.trim()'), '桌面伙伴');
  assert.equal(await js(visibilitySwitch + '.labels[0].checkVisibility()'), true);
  const initialVisibility = await js(visibilitySwitch + '.checked');
  await go('companions');
  assert.equal(await js('document.querySelectorAll("#petVisibleChk, #companionVisibleChk").length'), 1);
  assert.deepEqual(await js('[...document.querySelectorAll(".companion-heading")].map(el => el.firstChild.textContent)'),
    ['桌角小星球', '像素小队', '萌宠事务所', '搭子工作室']);
  assert.deepEqual(await js('[...document.querySelectorAll(".companion-group")].map(el => [el.dataset.group, el.querySelectorAll(".companion-card").length])'),
    [['still', 4], ['pixel', 4], ['animal', 4], ['assistant', 4]]);
  // Resolve the actual CSS URLs. A relative atlas can otherwise load in the
  // canvas preview but leave all four cards blank when used from a stylesheet.
  const cardsLoaded = await js(`Promise.all([...document.querySelectorAll('[data-group="pixel"] .companion-picture')].map(async frame => {
    const source = getComputedStyle(frame).backgroundImage;
    const img = source === 'none' ? frame.querySelector('img') : new Image();
    if (source !== 'none') img.src = source.slice(5, -2);
    await img.decode();
    return img.naturalWidth > 0 && (source !== 'none' || img.checkVisibility());
  }))`);
  assert.deepEqual(cardsLoaded, [true, true, true, true]);
  assert.equal(await js('document.querySelectorAll("#companionAppearance [role=switch]").length'), 0);
  const initialTheme = await js('currentSkinId()');
  const stillIds = ['soduwork-logo', 'box-biz', 'mint-mailbox', 'moonlight-box'];
  assert.deepEqual(await js('[...document.querySelectorAll("[data-group=still] .companion-card")].map(el => el.dataset.companionId)'), stillIds);
  for (const id of stillIds) {
    await click('[data-companion-id="' + id + '"]');
    await until('document.querySelector(".companion-model img")?.naturalWidth > 0');
    assert.equal(await js('currentSkinId()'), initialTheme);
    assert.equal(await js('document.querySelector(".companion-model img").src'),
      await js('document.querySelector(".companion-card[aria-pressed=true] img").src'));
  }
  assert.equal(await js('document.querySelector(".companion-tabs").checkVisibility()'), false);
  assert.equal(await js('document.querySelector(".companion-actions").checkVisibility()'), false);
  assert.equal(await js('cfg.petVisible === true'), initialVisibility);
  for (const [id, group, name] of [['basketball-chick', 'animal', '灌篮仔'], ['yaochuan', 'assistant', '曜川']]) {
    await click('[data-group="' + group + '"] .companion-card[data-companion-id="' + id + '"]');
    assert.equal(await js('document.getElementById("companionName").textContent'), name);
    assert.equal(await js('document.querySelector(".companion-model .companion-visual").dataset.characterId'), id);
    assert.equal(await js('currentSkinId()'), initialTheme);
  }
  await click('[data-companion-id="red-panda"]');
  await click('[data-preview-state="working"]');
  assert.equal(await js('document.querySelector(".companion-model .companion-visual").dataset.pose'), 'working');
  assert.equal(await js('currentSkinId()'), initialTheme);
  for (const width of [560, 800, 1440]) {
    await resize(width, 700);
    const preview = await rect('.companion-preview'), catalog = await rect('.companions-catalog');
    assert.ok(preview.left >= catalog.right - 1 || preview.bottom <= catalog.top + 1, 'companion preview overlaps catalog at ' + width);
    assert.ok(await js('document.querySelector(".companions-body").scrollWidth <= document.querySelector(".companions-body").clientWidth + 1'));
    if (width === 1440) {
      const frame = await rect('.companions-body');
      assert.ok(catalog.top >= frame.top - 1 && catalog.bottom <= frame.bottom + 1, 'all four rows fit at 1440 × 700');
    }
  }
  await shot('desktop-companions');
  await click('[data-companion-tab="behavior"]');
  await until('!document.getElementById("companionBehavior").hidden');
  const previewPose = 'document.querySelector(".companion-model .companion-visual").dataset.pose';
  assert.equal(await js(previewPose), 'ready');
  await until('document.querySelectorAll(".companion-pose img").length === 3 && [...document.querySelectorAll(".companion-pose img")].every(img => img.naturalWidth && img.src.endsWith("red-panda-poses.webp"))');
  assert.equal(await js('document.getElementById("companionUntilRest").textContent'), '5 分钟后');
  assert.equal(await js('document.getElementById("companionUntilSleep").textContent'), '10 秒后');
  assert.equal(await js('document.getElementById("companionIdleMinutes").value'), '5');
  assert.equal(await js('document.querySelectorAll(".companion-model .companion-visual").length'), 1);
  await shot('desktop-companion-behavior');
  const model = await rect('.companion-model');
  const gesture = 'document.querySelector(".companion-model .companion-picture").dataset.gesture';
  const sleepLabel = 'document.getElementById("companionTrySleep").textContent';
  const lookRight = () => win.webContents.sendInputEvent({
    type: 'mouseMove', x: Math.round(model.right - 15), y: Math.round(model.top + model.height / 2)
  });
  await click('#companionTrySleep');
  assert.equal(await js(previewPose), 'resting');
  assert.equal(await js('document.getElementById("companionIdleFlow").dataset.current'), 'resting');
  await until(gesture + ' === "sleep"');
  assert.equal(await js('document.getElementById("companionIdleFlow").dataset.current'), 'sleep');
  assert.equal(await js(sleepLabel), '唤醒');
  await until('document.querySelector(".companion-model img").complete && document.querySelector(".companion-model img").naturalWidth');
  assert.match(await js('document.querySelector(".companion-model img").src'), /red-panda-poses\.webp$/);
  await shot('desktop-companion-nap');
  lookRight();
  await until(sleepLabel + ' === "试试打盹"');
  assert.equal(await js(previewPose), 'ready');
  if (!await js('matchMedia("(prefers-reduced-motion: reduce)").matches')) {
    await until('parseFloat(document.querySelector(".companion-model .companion-picture").style.getPropertyValue("--companion-turn")) > 0');
  }
  await click('.companion-model');
  await until(gesture + ' === "hop"');
  await click('#companionTrySleep');
  await click('#companionTrySleep');
  assert.equal(await js(sleepLabel), '试试打盹');
  await click('[data-companion-follow="fixed"]');
  await click('#companionClick');
  await click('.companion-model');
  assert.equal(await js(gesture), undefined);
  await click('#companionIdle');
  assert.equal(await js('document.getElementById("companionIdleMinutes").disabled'), true);
  assert.equal(await js('document.getElementById("companionIdleDetails").hidden'), true);
  assert.equal(await js('document.getElementById("companionTrySleep").hidden'), true);
  await click('#companionEnabled');
  assert.deepEqual(await js('[...document.querySelectorAll("#companionBehavior :is(input,button,select):disabled")].map(e => e.id || e.dataset.companionFollow)'),
    ['gaze', 'fixed', 'companionClick', 'companionIdle', 'companionIdleMinutes']);
  await click('#companionEnabled');
  assert.deepEqual(await js('CompanionBehavior.preferences(cfg)'), {enabled:true, follow:'fixed', click:false, idle:false, idleMinutes:5});
  await click('#companionIdle');
  await click('#companionClick');
  await click('[data-companion-follow="gaze"]');
  assert.equal(await js('document.getElementById("companionIdleMinutes").disabled'), false);
  assert.equal(await js('document.getElementById("companionTrySleep").hidden'), false);
  assert.equal(await js('currentSkinId()'), initialTheme);
  for (const width of [560, 800, 1440]) {
    await resize(width, 700);
    const preview = await rect('.companion-preview'), behavior = await rect('#companionBehavior');
    assert.ok(preview.left >= behavior.right - 1 || preview.bottom <= behavior.top + 1, 'companion preview overlaps behavior at ' + width);
    assert.ok(await js('document.querySelector(".companions-body").scrollWidth <= document.querySelector(".companions-body").clientWidth + 1'));
  }
  await click('[data-companion-tab="appearance"]');
  assert.equal(await js('document.querySelector(".companion-card[aria-pressed=true]").dataset.companionId'), 'red-panda');
  assert.equal(await js('document.querySelector(".companion-actions").hidden'), false);
  await click('[data-companion-id="pixel-coder"]');
  assert.equal(await js('document.getElementById("companionName").textContent'), '薄荷极客');
  assert.equal(await js('cfg.petStyleId'), 'pixel-coder');
  await click('[data-preview-state="working"]');
  assert.equal(await js(previewPose), 'working');
  if (!await js('matchMedia("(prefers-reduced-motion: reduce)").matches')) {
    await until(`document.querySelector('.companion-model canvas[data-action="working"]')`);
  }
  await shot('desktop-companion-pixel');
  await click('[data-companion-tab="behavior"]');
  await until(`document.querySelectorAll(".companion-pose img").length === 3 &&
    [...document.querySelectorAll(".companion-pose img")].every(img => img.naturalWidth &&
      img.src.endsWith("pixel-coder-poses.png") && getComputedStyle(img).imageRendering === "pixelated")`);
  assert.equal(await js(previewPose), 'ready');
  await click('#companionTrySleep');
  assert.equal(await js(previewPose), 'resting');
  await until('document.getElementById("companionIdleFlow").dataset.current === "sleep"');
  assert.equal(await js(previewPose), 'sleep');
  await click('#companionTrySleep');
  assert.equal(await js(previewPose), 'ready');
  assert.equal(await js('currentSkinId()'), initialTheme);
  assert.equal(await js('cfg.petVisible === true'), initialVisibility);
  assert.equal(await js(visibilitySwitch + '.checked'), initialVisibility);
  await go('shortcuts');
  assert.equal(await js('document.querySelectorAll("#companionsPanel .companion-visual").length'), 0);
  report.checks.push('Desktop companions: four categories, independent selection, 3D and pixel previews, behavior preferences, tilt, click, nap and wake, responsive layout and cleanup');
  for (const width of [560, 960]) {
    await resize(width, 700);
    const search = await rect('.shortcuts-search'), reset = await rect('[data-shortcut-reset-all]');
    const card = await rect('.shortcut-group');
    near(search.left, card.left, 'shortcut search left');
    near(reset.right, card.right, 'shortcut reset right');
    near(search.top, reset.top, 'shortcut toolbar top');
    near(search.bottom, reset.bottom, 'shortcut toolbar bottom');
  }
  await edges('.shortcut-group', '.shortcut-group-title');
  const shortcutBar = await js(`(() => {
    const style = getComputedStyle(document.querySelector('.shortcut-group-title'));
    return { stripe: style.borderLeftWidth, background: style.backgroundColor };
  })()`);
  assert.equal(shortcutBar.stripe, '0px');
  const titleInset = await js('parseFloat(getComputedStyle(document.querySelector(".shortcut-group-title")).paddingLeft)');
  near((await rect('.shortcut-group-title')).left + titleInset, (await rect('.shortcut-row-title')).left, 'shortcut heading and row text');
  assert.notEqual(shortcutBar.background, 'rgba(0, 0, 0, 0)');
  await settled();
  await shot('sidebar-and-shortcuts');
  await type('[data-shortcut-search]', '全局搜索');
  await until('document.querySelectorAll("[data-shortcut-row]").length === 1');
  const binding = 'document.querySelector("[data-shortcut-edit]").textContent';
  const original = await js(binding);
  await click('[data-shortcut-edit]'); await click('[data-shortcut-cancel]');
  await click('[data-shortcut-edit]');
  for (const event of ['keyDown','keyUp']) {
    win.webContents.sendInputEvent({type:event, keyCode:'Y', modifiers:['control','alt']});
  }
  await click('[data-shortcut-save]');
  await until(binding + ' !== ' + JSON.stringify(original));
  await click('[data-shortcut-reset-all]');
  await until(binding + ' === ' + JSON.stringify(original));
  await type('[data-shortcut-search]', '');
  report.checks.push('Account overview, Agent drawer, expanded Runner, setup form, model service, four Git sections, archive tabs and shortcut search/edit/save/reset');
};
