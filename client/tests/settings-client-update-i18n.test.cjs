'use strict';
/*
 * Use real settings rendering and locale catalogs to verify update-card titles refresh
 * from cached state after language changes, including dynamic version fragments.
 */
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const CORE = path.join(__dirname, '../core/');
const LOCALES = path.join(CORE, 'locales/');
const SETTINGS = path.join(__dirname, '../components/settings/');
const LOCALE_FILES = JSON.parse(fs.readFileSync(path.join(LOCALES, 'manifest.json'), 'utf8'))
  .filter(name => /^(en|ja|ko)-/.test(name));

function stubElement() {
  return {
    nodeType: 1,
    textContent: '', title: '', hidden: false, disabled: false, checked: false,
    value: '', className: '', innerHTML: '', scrollTop: 0, style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null, removeAttribute() {},
    replaceChildren() {}, append() {}, appendChild() {}, focus() {},
    matches: () => false, scrollIntoView() {},
  };
}

/*
 * Provide required settings element doubles and omit the optional progress host to
 * exercise its absent-host path.
 */
const STUBBED_IDS = new Set(['clientUpdateBadge', 'clientUpdateDot', 'clientUpdateTitle',
  'clientUpdateDetail', 'clientUpdateAction', 'clientUpdateBlockers',
  'settingsPanel', 'scaleSeg', 'fontSeg', 'localeSelect', 'workRootPath',
  'workRootSave', 'workRootNote', 'boxNameInput', 'boxNameSave', 'boxBindNote',
  'skinOpenBtn', 'skinCurName', 'petVisibleChk', 'dockVisibleChk', 'trayVisibleChk',
  'settingsClose', 'pet']);

function bootClientUpdateCard(initialCfg = { uiScale: 'medium', fontScale: 'medium', petVisible: true, dockVisible: true, trayVisible: true }) {
  // Use an isolated VM to avoid repeated top-level constant declarations.
  const listeners = {};
  const elements = new Map();
  const sandbox = {
    console, setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      documentElement: { lang: '', dataset: {}, style: {
        setProperty(k, v) { this[k] = String(v); }, getPropertyValue(k) { return this[k] || ''; }
      } },
      readyState: 'complete', body: null, title: '',
      createTreeWalker: () => ({ nextNode: () => null, currentNode: null }),
      addEventListener(type, fn) { (listeners['doc:' + type] = listeners['doc:' + type] || []).push(fn); },
      removeEventListener() {},
      querySelector: () => null, querySelectorAll: () => [],
      createElement: () => stubElement(),
      getElementById(id) {
        if (!STUBBED_IDS.has(id)) return null;
        if (!elements.has(id)) elements.set(id, stubElement());
        return elements.get(id);
      },
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent(event) { for (const fn of listeners[event.type] || []) fn(event); return true; },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    cfg: { ...initialCfg },
    saveCfg() {}, petSay() {}, Store: {}, User: { id: 'u-1', name: 'tester' },
    soduWorkAPI: {
      clientUpdateStatus: async () => ({ state: 'current', currentVersion: '1.12.79' }),
      onClientUpdateStatus: () => {},
      getDefaultWorkRoot: async () => 'C:\\Users\\t\\SoduWork',
      setLocale: () => {},
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const run = (file, base) => vm.runInContext(
    fs.readFileSync(path.join(base, file), 'utf8'), sandbox, { filename: file });
  run('locale-registry.js', LOCALES);
  for (const file of LOCALE_FILES) run(file, LOCALES);
  run('i18n-dom.js', CORE);
  run('i18n.js', CORE);
  run('client-update-view.js', SETTINGS);
  run('settings.js', SETTINGS);
  return sandbox;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('resizing desktop widgets never initializes or changes Gantt density or font scale', () => {
  for (const initial of [{}, {uiScale:'small'}, {uiScale:'large'}, {uiScale:'large', ganttDensity:'medium'}]) {
    const sandbox = bootClientUpdateCard({...initial, fontScale:'medium'});
    const group = sandbox.document.getElementById('scaleSeg');
    let click, saved;
    group.querySelectorAll = () => [{...stubElement(), getAttribute:() => 'small',
      addEventListener(type, listener) { if (type === 'click') click = listener; }}];
    sandbox.saveCfg = () => { saved = {...sandbox.cfg}; };
    sandbox._bindSettingsEvents();
    click();
    assert.equal(saved.ganttDensity, initial.ganttDensity);
    assert.equal(saved.uiScale, 'small');
    assert.equal(saved.fontScale, 'medium');
    assert.equal(sandbox.document.documentElement.style['--ui-scale'], '0.85');
  }
});

test('the standard density label uses its display context in each locale', () => {
  const {SoduWorkI18n: i18n} = bootClientUpdateCard();
  for (const [locale, label] of Object.entries({'zh-CN':'标准', 'en-US':'Standard', 'ko-KR':'표준', 'ja-JP':'標準'})) {
    i18n.setLocale(locale, {persist:false, broadcast:false});
    assert.equal(i18n.t('gantt.density.standard', '标准'), label);
  }
});

test('settings defaults leave desktop widgets unchecked and late saved preferences remain effective', () => {
  const sandbox = bootClientUpdateCard({});
  const checkbox = id => sandbox.document.getElementById(id);
  assert.equal(checkbox('petVisibleChk').checked, false);
  assert.equal(checkbox('dockVisibleChk').checked, false);
  assert.equal(checkbox('trayVisibleChk').checked, true);
  assert.equal(checkbox('pet').style.display, 'none');
  let reports = 0;
  sandbox.WinSync = { reportFlags: () => reports++ };
  Object.assign(sandbox.cfg, { petVisible: true, dockVisible: true, trayVisible: false });
  sandbox.dispatchEvent(new sandbox.CustomEvent('soduwork-config-hydrated'));
  assert.equal(checkbox('petVisibleChk').checked, true);
  assert.equal(checkbox('dockVisibleChk').checked, true);
  assert.equal(checkbox('trayVisibleChk').checked, false);
  assert.equal(checkbox('pet').style.display, '');
  assert.equal(reports, 1);
  Object.assign(sandbox.cfg, { petVisible: false, dockVisible: false });
  sandbox.dispatchEvent(new sandbox.CustomEvent('soduwork-store-hydrated'));
  assert.equal(checkbox('petVisibleChk').checked, false);
  assert.equal(checkbox('dockVisibleChk').checked, false);
  assert.equal(checkbox('pet').style.display, 'none');
});

test('General settings toggles the desktop companion without changing its appearance', () => {
  const sandbox = bootClientUpdateCard({petVisible: false, petStyleId:'red-panda', _lastSkinId:'box-biz'});
  const checkbox = sandbox.document.getElementById('petVisibleChk');
  const pet = sandbox.document.getElementById('pet');
  const before = { ...sandbox.cfg };
  const saves = [];
  sandbox.saveCfg = (...keys) => saves.push(keys);
  let toggle;
  checkbox.addEventListener = (type, fn) => { if (type === 'change') toggle = fn; };
  sandbox._bindSettingsEvents();
  checkbox.checked = true;
  toggle();
  assert.deepEqual(sandbox.cfg, { ...before, petVisible: true });
  assert.equal(pet.style.display, '');
  checkbox.checked = false;
  toggle();
  assert.equal(pet.style.display, 'none');
  assert.deepEqual(sandbox.cfg, before);
  assert.deepEqual(saves, [['petVisible'], ['petVisible']]);
});

test('desktop companion navigation, badges and new artwork localize in the installed catalogs', () => {
  const { SoduWorkI18n: i18n } = bootClientUpdateCard();
  for (const [locale, title] of Object.entries({
    'zh-CN':'桌面伙伴', 'en-US':'Desktop companion', 'ja-JP':'デスクトップの仲間', 'ko-KR':'데스크톱 친구'
  })) {
    i18n.setLocale(locale, {persist:false, broadcast:false});
    assert.equal(i18n.t('nav.companions'), title);
    assert.equal(i18n.translateText('桌面伙伴'), title);
    assert.equal(i18n.t('companion.size', '{width} × {height} px', {width:72, height:72}), '72 × 72 px');
    assert.match(i18n.t('companion.count', '{count} 款', {count:4}), /^4/);
    if (locale === 'zh-CN') continue;
    for (const label of ['选择悬浮球或动态助手', '动作预览', '待命', '工作中',
      '伙伴形象', '互动行为', '设置伙伴的互动方式', '开启互动', '伙伴朝向', '跟随鼠标', '固定朝向', '点击回应', '空闲打盹',
      '鼠标靠近时，伙伴会看向它，移远后视线回正。',
      '等待时长', '试试打盹', '唤醒', '1 分钟', '5 分钟', '10 分钟', '30 分钟', '在伙伴身上移动鼠标，试试单击和连点。',
      '坐下休息', '打盹', '没有工作或待办时，电脑持续空闲才会开始休息。', '伙伴会保持待命，不会自动坐下或打盹。',
      '移动鼠标、按键或开始工作即可唤醒，之后重新计时。',
      '查看通知', '点击右上角的未读数字，打开消息管理。', '移动伙伴', '按住伙伴拖动，松开后保存位置。',
      '查看待办', '查看待验收需求', '打开待确认会话', '点击左上角的问号，直达待处理的需求或会话。',
      '伙伴菜单', '右键点击伙伴，可以打开设置或隐藏伙伴。', '隐藏桌面伙伴',
      '点一下，伙伴会打招呼。连点两下，它会更开心。', '试试单击和连点，看看伙伴的反应。',
      '桌角小星球', '萌宠事务所', '搭子工作室', '像素小队',
      '橘子邮差', '薄荷极客', '星屏小瓦', '团尾小狐']) assert.notEqual(i18n.translateText(label), label, locale + ': ' + label);
    assert.match(i18n.t('companion.afterMinutes', '', { count: 5 }), /5/);
    assert.match(i18n.t('companion.afterSeconds', '', { count: 10 }), /10/);
    assert.match(i18n.t('companion.previewState', '', { state: 'test' }), /test/);
    assert.equal(i18n.translateText('SoduWork'), 'SoduWork');
    assert.equal(i18n.translateText('五彩盒子'), {'en-US':'Colorful box', 'ja-JP':'カラフルボックス', 'ko-KR':'컬러 박스'}[locale]);
    assert.equal(i18n.translateText('薄荷邮盒'), {'en-US':'Mint Mailbox', 'ja-JP':'ミントポスト', 'ko-KR':'민트 우체통'}[locale]);
    assert.equal(i18n.translateText('月光宝盒'), {'en-US':'Moonlight Box', 'ja-JP':'月光の宝箱', 'ko-KR':'달빛 보물함'}[locale]);
    assert.equal(i18n.translateText('背包海獭'), {'en-US':'Backpack otter', 'ja-JP':'リュックのラッコ', 'ko-KR':'배낭 멘 해달'}[locale]);
    assert.equal(i18n.translateText('布丁橘猫'), {'en-US':'Pudding Tabby', 'ja-JP':'茶トラのプリン', 'ko-KR':'치즈냥이 푸딩'}[locale]);
    assert.equal(i18n.translateText('灌篮仔'), {'en-US':'Dunk Buddy', 'ja-JP':'ダンクくん', 'ko-KR':'꼬마 덩커'}[locale]);
    assert.equal(i18n.translateText('加班仓鼠'), {'en-US':'Overtime hamster', 'ja-JP':'残業ハムスター', 'ko-KR':'야근 햄스터'}[locale]);
    assert.equal(i18n.translateText('天青'), {'en-US':'Tianqing', 'ja-JP':'天青', 'ko-KR':'톈칭'}[locale]);
    assert.equal(i18n.translateText('曜川'), {'en-US':'Yaochuan', 'ja-JP':'曜川', 'ko-KR':'야오촨'}[locale]);
    assert.equal(i18n.translateText('银蓝少年'), {'en-US':'Silver-blue boy', 'ja-JP':'銀青の少年', 'ko-KR':'실버 블루 소년'}[locale]);
    assert.equal(i18n.translateText('银蓝少女'), {'en-US':'Silver-blue girl', 'ja-JP':'銀青の少女', 'ko-KR':'실버 블루 소녀'}[locale]);
  }
});

const EXPECT_TITLE = {
  'zh-CN': '当前版本已就绪 · 当前版本 1.12.79',
  'ja-JP': '現在のバージョンは準備完了 · 現在のバージョン 1.12.79',
  'ko-KR': '현재 버전 준비 완료 · 현재 버전 1.12.79',
  'en-US': 'Current version ready · Current version 1.12.79',
};

test('client update card title repaints on locale change in all four languages', async () => {
  const sandbox = bootClientUpdateCard();
  sandbox.SoduWorkI18n.setLocale('zh-CN', { persist: false, broadcast: false });
  await sandbox._refreshClientUpdateStatus();   // Render the explicit Chinese settings update card.
  await sleep(20);
  const title = sandbox.document.getElementById('clientUpdateTitle');
  assert.equal(sandbox.document.getElementById('clientUpdateBadge').textContent + ' · ' + title.textContent, EXPECT_TITLE['zh-CN']);

  for (const locale of ['ja-JP', 'ko-KR', 'en-US']) {
    sandbox.SoduWorkI18n.setLocale(locale, { persist: false, broadcast: false });
    assert.equal(sandbox.document.getElementById('clientUpdateBadge').textContent + ' · ' + title.textContent, EXPECT_TITLE[locale],
      locale + ' 界面下标题必须整体翻译（含拼接段）');
    for (const zh of ['当前版本已就绪', '当前版本', '客户端更新']) {
      assert.ok(!title.textContent.includes(zh), locale + ' 下标题不允许残留中文原文: ' + zh);
    }
  }
});

test('direct IPC push repaints the card in the active language', async () => {
  const sandbox = bootClientUpdateCard();
  sandbox.SoduWorkI18n.setLocale('ja-JP', { persist: false, broadcast: false });
  await sandbox._refreshClientUpdateStatus();
  await sleep(20);
  const title = sandbox.document.getElementById('clientUpdateTitle');
  assert.equal(sandbox.document.getElementById('clientUpdateBadge').textContent + ' · ' + title.textContent, EXPECT_TITLE['ja-JP']);
});

test('macOS update settings show the localized Finder steps and quit action', async () => {
  const sandbox = bootClientUpdateCard();
  sandbox.SoduWorkI18n.setLocale('en-US', { persist: false, broadcast: false });
  let status = {
    state: 'downloaded', macDmg: true, targetVersion: '1.12.80',
  };
  sandbox.soduWorkAPI.clientUpdateStatus = async () => status;
  const action = sandbox.document.getElementById('clientUpdateAction');
  const detail = sandbox.document.getElementById('clientUpdateDetail');
  await sandbox._refreshClientUpdateStatus();
  assert.equal(action.textContent, 'Quit and open installer');
  assert.match(detail.textContent, /disk image opens in Finder.*Applications, choose Replace/);

  status = { ...status, state: 'deferred', error: 'SoduWork 未能退出，安装包已保留，可重试。' };
  await sandbox._refreshClientUpdateStatus();
  assert.equal(action.textContent, 'Quit and open installer');
  assert.match(detail.textContent, /SoduWork did not quit.*still available/);

  status = { ...status, state: 'failed', restartRequired: true,
    error: '退出未完成，部分服务已停止。请保存工作，完全退出并重新打开 SoduWork，再检查更新。' };
  await sandbox._refreshClientUpdateStatus();
  assert.equal(action.disabled, true);
  assert.equal(action.textContent, 'Restart SoduWork');
  assert.match(detail.textContent, /Some services have stopped.*quit SoduWork completely/);
  assert.equal(sandbox.ClientUpdateView.describe(status).installable, false);
  status = { ...status, restartRequired: false, error: '该客户端版本已停用，请重新检查更新' };
  await sandbox._refreshClientUpdateStatus();
  assert.equal(action.disabled, false);
  assert.match(detail.textContent, /This release has been disabled/);
});

test('automatic macOS updates localize the restart action and fallback errors in settings', async () => {
  const sandbox = bootClientUpdateCard();
  const offer = { macDmg: true, macAutoInstall: true, targetVersion: '1.12.80' };
  const action = sandbox.document.getElementById('clientUpdateAction');
  const detail = sandbox.document.getElementById('clientUpdateDetail');
  for (const [locale, label] of Object.entries({ 'zh-CN': '重启并安装', 'en-US': 'Restart and install',
    'ja-JP': '再起動してインストール', 'ko-KR': '다시 시작하고 설치' })) {
    sandbox.SoduWorkI18n.setLocale(locale, { persist: false, broadcast: false });
    sandbox.soduWorkAPI.clientUpdateStatus = async () => ({ ...offer, state: 'downloaded' });
    await sandbox._refreshClientUpdateStatus();
    assert.equal(action.textContent, label);
    assert.equal(action.disabled, false);
    assert.equal(detail.textContent, sandbox.SoduWorkI18n.translateText('选择「重启并安装」后，SoduWork 会自动更新并重新打开。'));
    assert.ok(detail.textContent.includes(label));
    sandbox.soduWorkAPI.clientUpdateStatus = async () => ({ ...offer, state: 'deferred' });
    await sandbox._refreshClientUpdateStatus();
    assert.equal(detail.textContent, sandbox.SoduWorkI18n.translateText('继续当前工作，方便时再安装。'));
    assert.equal(action.textContent, label);
    sandbox.soduWorkAPI.clientUpdateStatus = async () => ({ ...offer, state: 'installing', phase: 'restarting' });
    await sandbox._refreshClientUpdateStatus();
    assert.equal(detail.textContent, sandbox.SoduWorkI18n.translateText('SoduWork 将退出并自动更新，完成后重新打开。'));
    const error = '无法自动更新，请从安装包手动替换“应用程序”中的 SoduWork。';
    sandbox.soduWorkAPI.clientUpdateStatus = async () => ({ ...offer, state: 'deferred', macAutoInstall: false, error });
    await sandbox._refreshClientUpdateStatus();
    assert.equal(action.textContent, sandbox.SoduWorkI18n.translateText('退出并打开安装包'));
    assert.equal(detail.textContent, sandbox.SoduWorkI18n.translateText(error));
  }
});

test('update card phrase catalog stays complete for ja/ko/en', () => {
  // Assert the runtime dictionary assembled in manifest order.
  const sandbox = bootClientUpdateCard();
  const phrases = ['当前版本已就绪', '当前版本', '客户端更新', '已是最新', '尚未检查', '检查更新',
    '正在保护当前工作', '客户端更新没有完成', '客户端已更新', '开发模式',
    '下载完成', '校验通过', '待重启', '重启后即可使用新版本。',
    '重启并安装', '选择「重启并安装」后，SoduWork 会自动更新并重新打开。', '继续当前工作，方便时再安装。',
    'SoduWork 将退出并自动更新，完成后重新打开。',
    '自动更新失败，已恢复旧版本。请重新检查更新。',
    '无法自动更新，请从安装包手动替换“应用程序”中的 SoduWork。',
    '新版本未能确认启动，请重新打开 SoduWork 并检查版本。',
    '安装包验证失败，已取消更新。请重新检查更新。',
    '无法自动恢复旧版本，请从安装包重新安装 SoduWork。',
    '退出并打开安装包', '待打开安装包', '正在退出 SoduWork',
    '退出后，安装包会在 Finder 中打开。将 SoduWork 拖到“应用程序”，选择“替换”，再从“应用程序”打开。',
    'SoduWork 未能退出，安装包已保留，可重试。', '无法打开安装包，可重新尝试。',
    '未能准备打开安装包。安装包已保留，可重试。', '需要重启 SoduWork',
    '退出未完成，部分服务已停止。请保存工作，完全退出并重新打开 SoduWork，再检查更新。',
    '该客户端版本已停用，请重新检查更新', '正在等待即用附件发送回执',
    '更新服务未确认安装。安装包已保留，请重新检查更新。',
    '未确认即用附件是否发送成功。请在即用窗口核对后再安装。',
    '更新尚未完成，请拖入“应用程序”并替换，或重新打开安装包。'];
  for (const locale of ['en-US', 'ja-JP', 'ko-KR']) {
    const catalog = sandbox.SoduWorkLocaleMessages[locale] || {};
    for (const phrase of phrases) {
      assert.ok(Object.hasOwn(catalog, phrase), locale + ' 缺词条: ' + phrase);
    }
  }
});
