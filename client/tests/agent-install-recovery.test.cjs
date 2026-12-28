'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function fixture() {
  const context = { addEventListener() {}, esc: value => String(value || '') };
  context.window = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,
    '../components/panels/panels-agents.js'), 'utf8'), context);
  context.fixtureAgent = broken;
  vm.runInContext("_agData={machines:[{runnerId:'office',scope:'current-instance',agents:[fixtureAgent]}]}", context);
  return context;
}
const broken = { key: 'dsh', name: 'DeepSeek Harness', state: 'missing', installed: false,
  bin: 'dsh-acp.cmd', warnNow: 'Runtime missing', why: 'Runtime missing' };

test('account runtimes expose installation and a separate execution test once detected', () => {
  const f = fixture();
  for (const installer of ['npm', 'managed']) {
    const agent = { key: 'fixture', name: 'Fixture ACP', state: 'missing', installed: false, installer,
      modelPick: false, installHow: 'Install the provider CLI and its adapter.', configHow: 'Sign in on this machine.' };
    assert.match(f._agRowHtml(agent, { runnerId: 'office' }), /data-ainstall="office~fixture"/);
    assert.match(f._agRowHtml(agent, {}), /仅厂商账号模型/);
    assert.match(f._agRowHtml({ ...agent, modelPick: true }, {}), /支持企业模型/);
    assert.match(f._agBodyHtml({ ...agent, cliModelConfig: true }), /CLI 自行配置模型/);
    assert.match(f._agBodyHtml({ ...agent, modelMode: 'managed' }), /请更新执行机以使用企业模型/);
    assert.ok(f._agBodyHtml(agent, '', 'office~fixture').includes(agent.installHow));
    Object.assign(agent, { state: 'ready', installed: true });
    const status = f._agPresentation(agent, 'office~fixture');
    assert.equal(status.label, '待实测');
    assert.equal(status.canProbe, true);
    assert.match(f._agBodyHtml(agent, '', 'office~fixture'), /data-aprobe="office~fixture"/);
    assert.equal(f._agPresentation({ ...agent, probe: { ok: true, at: 123 } }, 'office~fixture').label, '测通了');
  }
});

test('managed runtime details show the installed and target versions of the isolated interpreter', () => {
  const f = fixture();
  const agent = { key: 'openclaw', installed: true, state: 'ready', canUpdate: true, installer: 'npm' };
  const dependency = { scope: 'agent', runtime: 'node', installedVersion: '24.18.0', version: '24.24.0' };
  const render = fields => f._agBodyHtml({ ...agent, dependencyEnvironment: { ...dependency, ...fields } });
  assert.match(render({}), /Node\.js 24\.18\.0 → 24\.24\.0/);
  assert.match(render({ runtime: 'python', installedVersion: '3.12.15', version: '3.12.15' }), /Python 3\.12\.15</);
  assert.doesNotMatch(render({ scope: 'system' }), /24\.18\.0/);
  assert.doesNotMatch(render({ installedVersion: '' }), /24\.24\.0/);
});

test('a dual-source runtime without an enterprise model explains the local vendor account route', () => {
  const f = fixture();
  const agent = { key: 'mcode', name: 'MiniMax Code', vendorModels: true, modelMode: 'managed',
    modelPick: true, installed: true, setupState: 'nollm' };
  assert.match(f._agRowHtml(agent, {}), /厂商账号模型与企业模型/);
  const view = f._agPresentation(agent);
  assert.equal(view.label, '企业模型待配置');
  assert.match(view.reason, /本机对话中选择账号模型/);
  assert.equal(view.canProbe, false);
});

test('vendor configuration opens the matching instructions for each dual-source CLI and Claude', () => {
  const f = fixture();
  const { agents } = require('../../hub-backend/app/agent_catalog.json');
  const commands = { codebuddy: [], copilot: ['login'], mcode: [], 'claude-acp': ['--cli', 'auth', 'login'] };
  for (const [key, args] of Object.entries(commands)) {
    const { install, modelMode } = agents.find(row => row.id === key);
    assert.deepEqual(install.accountArgs, args);
    const agent = { key, modelPick: modelMode === 'managed', vendorModels: true, installed: true, state: 'ready',
      accountSetup: { command: 'selected-cli ' + args.join(' '), shell: 'sh' }, accountGuide: install.accountGuide,
      accountHow: install.accountHow, configHow: install.config_how };
    const render = overrides => f._agBodyHtml({ ...agent, ...overrides }, '', 'office~' + key);
    const html = render();
    assert.match(html, /data-config-mode="account"/);
    assert.ok(html.split('data-account-setup')[1].includes(install.accountHow), key);
    assert.ok(html.includes('data-aguide="' + install.accountGuide + '"'), key);
    assert.match(html, /data-acopycmd/);
    const older = render({ accountSetup: null });
    assert.match(older, /data-account-setup/);
    assert.ok(older.includes(install.accountGuide));
    assert.doesNotMatch(older, /data-acopycmd/);
    if (agent.modelPick) assert.doesNotMatch(render({ vendorModels: false }), /data-account-setup|data-config-mode="account"/);
  }
});

test('gateway and provider setup commands open CLI instructions and use one copyable command', () => {
  const f = fixture();
  const { agents } = require('../../hub-backend/app/agent_catalog.json');
  for (const key of ['openclaw', 'reasonix']) {
    const { install } = agents.find(row => row.id === key);
    const agent = { key, modelPick: false, cliModelConfig: true, installed: true, state: 'ready',
      accountSetup: { command: 'fixture ' + install.accountArgs.join(' '), shell: 'sh' },
      accountHow: install.config_how, configHow: install.config_how, setupCommandKind: install.setupCommandKind };
    const html = f._agBodyHtml(agent, '', 'office~' + key);
    assert.match(html, /data-config-mode="cli"/);
    assert.doesNotMatch(html, /data-config-mode="account"|官方账号授权/);
    assert.match(html, /data-account-setup data-cli-config/);
    assert.equal(html.split('data-acopycmd').length, 2);
    assert.equal(html.split(install.config_how).length, 2);
  }
});

test('an older Runner keeps installed packages manageable and explains the required model adapter update', () => {
  const f = fixture();
  const key = 'office~mcode', machine = { runnerId: 'office' };
  const agent = { key:'mcode', name:'MiniMax Code', installer:'npm', installed:true, canUninstall:true,
    state:'unknown', setupState:'unknown', modelMode:'managed', modelPick:false,
    why:'所选执行机尚未支持这个底座的企业模型接入，请先更新并重启该 Runner。' };
  const card = f._agRowHtml(agent, machine), detail = f._agBodyHtml(agent, '', key);
  assert.match(card, /需更新执行机/);
  assert.match(card, /查看更新说明/);
  assert.ok(card.includes(agent.why) && detail.includes(agent.why));
  assert.doesNotMatch(card, /支持企业模型|data-arefresh|data-aprobe/);
  assert.match(detail, /data-aunin="office~mcode"/);
  assert.doesNotMatch(detail, /data-aprobe|data-amodel/);
  const missing = { ...agent, state:'missing', setupState:'missing', installed:false, canUninstall:false };
  assert.match(f._agRowHtml(missing, machine), /data-ainstall="office~mcode"/);
  assert.match(f._agRowHtml(missing, machine), /请更新执行机以使用企业模型/);
});

test('a retired Runner-owned package only offers confirmed removal on its original machine', async () => {
  const f = fixture(), calls = [], ak = 'office~qwenpaw';
  f.agent = { key:'qwenpaw', name:'QwenPaw', installer:'managed', cleanupOnly:true, canUninstall:true,
    installSupported:false, present:false, installed:false, setupState:'retired', modelPick:false };
  vm.runInContext('_agData.machines[0].agents=[agent]', f);
  f.SoduWorkAPI = {agentInstall: async (...args) => { calls.push(args); return {jobId:'removal'}; }};
  f._agRender = () => {};
  f._agPoll = () => {};
  const card = f._agRowHtml(f.agent, {runnerId:'office'});
  assert.match(card, /QwenPaw/);
  assert.match(card, /data-aunin="office~qwenpaw"/);
  assert.match(card, /卸载受管副本/);
  const blocked = /data-ainstall|data-aprobe|data-acheck|data-alogin|data-amodel|data-arefresh|仅厂商账号模型/;
  assert.doesNotMatch(card + f._agBodyHtml(f.agent, '', ak), blocked);
  for (const action of ['install', 'repair', 'update', 'check', 'probe', 'login']) await f._agRun(ak, action);
  let clicked;
  f._agBind({querySelectorAll: selector => selector === '[data-aunin]' ? [{
    addEventListener: (_name, callback) => { clicked = callback; }, getAttribute: () => ak,
  }] : []});
  clicked();
  assert.equal(vm.runInContext('_agOpen', f), ak);
  assert.match(f._agBodyHtml(f.agent, '', ak), /data-adoun="office~qwenpaw"/);
  assert.deepEqual(calls, []);
  await f._agRun(ak, 'uninstall');
  assert.deepEqual(calls, [['qwenpaw', 'uninstall', 'office']]);
});

test('platform-limited packages and the remote Muse bridge offer their applicable next step', async () => {
  const f = fixture();
  const agent = { key: 'fixture', installer: 'npm', installSupported: false, installed: false, state: 'missing',
    source: 'https://example.test/installation', installHow: 'Check the platform requirements.' };
  f.fixtureAgent = agent;
  vm.runInContext('_agData.machines[0].agents=[fixtureAgent]', f);
  assert.match(f._agRowHtml(agent, {runnerId:'office'}), /data-atoggle="office~fixture"[^>]*>平台说明/);
  const details = f._agBodyHtml(agent, '', 'office~fixture');
  assert.match(details, /data-aguide=/);
  assert.doesNotMatch(details, /data-ainstall=|data-acheck=/);
  f.SoduWorkAPI = { agentInstall: () => assert.fail('unsupported installation dispatched') };
  for (const action of ['install','update','repair','check']) await f._agRun('office~fixture', action);
  assert.equal(vm.runInContext('Object.keys(_agJobs).length', f), 0);
  assert.match(f._agRowHtml({ ...agent, installed: true, state: 'ready' }, { runnerId:'office' }), /data-aprobe=/);
  const muse = {key:'museapp', installer:'manual', state:'missing', installed:false};
  assert.equal(f._agPresentation(muse).label, '待配置');
  assert.equal(f._agPresentation(muse).primaryLabel, '配置服务');
});

test('historical account tests display their outcome and date without marking the installation verified', () => {
  const f = fixture();
  for (const ok of [true, false]) {
    const agent = {key:'fixture', modelPick:false, installed:true, state:'ready', probe:{at:1700000000, ok, historical:true}};
    assert.equal(f._agPresentation(agent).label, '待实测');
    const detail = f._agBodyHtml(agent);
    assert.ok(detail.includes(ok ? '上次测试通过' : '上次测试失败'));
    assert.ok(detail.includes(f._agProbeTime(agent.probe.at)));
  }
});

test('uninstall confirmation distinguishes a managed copy from an external CLI', () => {
  const f = fixture();
  const agent = {key:'kimi', name:'Kimi Code', installer:'npm', installed:true, canUpdate:false, canUninstall:true};
  vm.runInContext("_agConfirm='office~kimi'", f);
  const detail = f._agBodyHtml(agent, '', 'office~kimi');
  assert.match(detail, /其他渠道安装的程序会保留/);
  assert.match(detail, /data-adoun=/);
  assert.doesNotMatch(detail, /data-aupdate=/);
  agent.canUninstall = false;
  assert.doesNotMatch(f._agBodyHtml(agent, '', 'office~kimi'), /data-aunin=|data-adoun=|data-aupdate=/);
});

test('platform changes permit removing an explicitly Runner-owned copy but never a vendor installation', async () => {
  for (const installer of ['manual', 'npm']) {
    const f = fixture(), calls = [];
    const ak = 'office~fixture';
    f.agent = { key:'fixture', state:'missing', installer, installSupported:false, canUninstall:false };
    vm.runInContext('_agData.machines[0].agents=[agent]', f);
    f.SoduWorkAPI = {agentInstall: async (...args) => { calls.push(args); return {jobId:'removal'}; }};
    f._agRender = () => {};
    f._agPoll = () => {};
    assert.doesNotMatch(f._agBodyHtml(f.agent, '', ak), /data-aunin=/);
    await f._agRun(ak, 'uninstall');
    assert.deepEqual(calls, []);
    f.agent.canUninstall = true;
    vm.runInContext("_agConfirm='office~fixture'", f);
    const detail = f._agBodyHtml(f.agent, '', ak);
    assert.match(detail, /data-aunin="office~fixture"/);
    assert.match(detail, /data-adoun="office~fixture"/);
    assert.doesNotMatch(detail, /data-ainstall=|data-acheck=|装回来只要点一次/);
    await f._agRun(ak, 'uninstall');
    assert.deepEqual(calls, [['fixture', 'uninstall', 'office']]);
  }
});

test('vendor-managed runtimes show their setup guide and retain execution probing when installed', async () => {
  const f = fixture();
  const agent = { key: 'cursor', name: 'Cursor Agent', installer: 'manual', installed: false,
    state: 'missing', installHow: 'Install the vendor CLI, then sign in on this machine.',
    source: 'https://example.test/setup' };
  f.fixtureAgent = agent;
  vm.runInContext("_agData.machines[0].agents=[fixtureAgent]", f);
  const machine = { runnerId: 'office' };
  assert.match(f._agRowHtml(agent, machine), /data-atoggle="office~cursor"[^>]*>安装说明/);
  const detail = f._agBodyHtml(agent, 'missing', 'office~cursor');
  assert.ok(detail.includes(agent.installHow));
  assert.ok(detail.includes('data-aguide="' + agent.source + '"'));
  assert.match(detail, /data-arefresh/);
  assert.doesNotMatch(detail, /data-ainstall=|data-aunin=|data-acheck=/);
  agent.installed = true; agent.state = 'ready';
  assert.match(f._agRowHtml(agent, machine), /data-aprobe="office~cursor"/);
  assert.doesNotMatch(f._agBodyHtml(agent, 'ready', 'office~cursor'), /data-ainstall=|data-aunin=/);
  f.SoduWorkAPI = { agentInstall: () => assert.fail('manual installer should not receive package operations') };
  for (const action of ['install', 'update', 'repair', 'uninstall']) await f._agRun('office~cursor', action);
  assert.equal(vm.runInContext('Object.keys(_agJobs).length', f), 0);
});

test('incomplete installations offer repair on both card and details, including old Runner responses', () => {
  const f = fixture();
  // Main now uses one canonical installation state across cards and drawers.
  assert.equal(f._agState(broken), 'broken');
  for (const html of [f._agRowHtml(broken, { runnerId: 'office' }),
    f._agBodyHtml(broken, f._agState(broken), 'office~dsh')]) {
    assert.match(html, /需要修复/);
    assert.match(html, /data-ainstall="office~dsh"[^>]*>修复安装/);
    assert.doesNotMatch(html, /data-aprobe=/);
  }
  const absent = { ...broken, bin: '' };
  assert.equal(f._agState(absent), 'missing');
  assert.match(f._agBodyHtml(absent, 'missing'), /data-ainstall="dsh"/);
  assert.doesNotMatch(f._agRowHtml(absent), /data-arepair=/);
  const ready = { ...broken, installed: true, state: 'ready' };
  assert.equal(f._agState(ready), 'ready');
  assert.match(f._agRowHtml(ready), /data-aprobe="dsh"/);
});

test('only Codex present leaves the DeepSeek adapter and other assistants independently missing', () => {
  const f = fixture();
  const machine = { runnerId: 'office' };
  const codex = { key: 'codex', installed: true, setupState: 'ready', bin: '/fixture/bin/codex' };
  assert.match(f._agRowHtml(codex, machine), /data-aprobe="office~codex"/);
  const missing = { key: 'dsh', installed: false, setupState: 'missing', present: false };
  const card = f._agRowHtml(missing, machine);
  assert.match(card, /dsh-acp/);
  assert.match(card, /data-ainstall="office~dsh">安装适配器/);
  assert.doesNotMatch(card, /DeepSeek Harness App/);
  assert.match(f._agBodyHtml(missing), /如果你已安装 DeepSeek Harness App/);
  const appOnly = { ...missing, desktopAppDetected: true };
  for (const html of [f._agRowHtml(appOnly, machine), f._agBodyHtml(appOnly)]) {
    assert.match(html, /已检测到 DeepSeek Harness App/);
    assert.match(html, /安装适配器/);
    assert.doesNotMatch(html, /如果你已安装|data-aprobe=/);
  }
  for (const other of [{ ...missing, key: 'qwen' }, broken, { ...broken, installed: true, state: 'ready' }]) {
    assert.doesNotMatch(f._agRowHtml(other) + f._agBodyHtml(other), /安装适配器|如果你已安装 DeepSeek Harness App/);
  }
});

test('repair opens an ordinary Pi draft for the exact Runner, and a running job blocks duplicate requests', async () => {
  const f = fixture(), opened = [];
  f.closeAgentsPanel = () => {};
  f.openCreateEntry = payload => opened.push(payload);
  f.SoduWorkAPI = { agentInstall: () => assert.fail('Draft creation must not mutate the Runner') };
  await f._agRun('office~dsh', 'install');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].adapterId, 'pi');
  assert.match(opened[0].prefill, /修复.*DeepSeek Harness|DeepSeek Harness.*修复/s);
  assert.match(opened[0].prefill, /执行机 ID：office/);
  assert.match(opened[0].prefill, /底座 ID：dsh/);
  vm.runInContext('_agJobs["office~dsh"]={state:"running"}', f);
  await f._agRun('office~dsh', 'repair');
  assert.equal(opened.length, 1);
  assert.match(f._agRowHtml(broken, { runnerId: 'office' }), /data-ainstall="office~dsh" disabled/);
});

test('external copies are not upgraded in place, including on legacy Runners', async () => {
  const f = fixture(), entries = [];
  f.closeAgentsPanel = () => {};
  f.openCreateEntry = payload => entries.push(payload);
  f.fixtureAgent = { ...broken, key:'fixture', name:'Fixture', installer:'npm', installed:true, state:'ready',
    warnNow:'', verFrom:'cli', canUninstall:false };
  vm.runInContext('_agData.machines[0].agents=[fixtureAgent]', f);
  for (const overrides of [{}, { canUpdate:false, canUninstall:true }, { canUpdate:true, bundled:true }]) {
    const a = {...f.fixtureAgent, ...overrides};
    assert.doesNotMatch(f._agBodyHtml(a,'ready','office~fixture'), /data-aupdate=/);
  }
  await f._agRun('office~fixture', 'update');
  assert.equal(entries.length, 0);
  f.fixtureAgent.canUpdate = true;
  await f._agRun('office~fixture', 'update');
  assert.match(entries[0].prefill, /升级/);
});

test('losing the Runner job record releases the install button while transient unavailability keeps polling', async () => {
  const f = fixture();
  let tick, status = 503, paints = 0;
  f.setInterval = callback => { tick = callback; return 10; };
  f.clearInterval = () => {};
  f.document = { getElementById: () => ({ classList: { contains: () => true } }) };
  f.SoduWorkAPI = { agentJob: async () => { throw Object.assign(new Error('fixture'), { status }); } };
  f._agRender = () => { paints++; };
  f._agLoad = async () => {}; // Refresh may fail while the host is restarting.
  vm.runInContext("_agEnsureScope(); _agJobs['office~dsh']={key:'office~dsh',state:'running',action:'install',jobId:'job',lines:[]}", f);
  f._agPoll();
  await tick();
  assert.equal(vm.runInContext("_agJobs['office~dsh'].state", f), 'running');
  status = 410;
  await tick();
  const job = vm.runInContext("_agJobs['office~dsh']", f);
  assert.notEqual(job.state, 'running');
  assert.ok(paints > 0);
  assert.match(f._agJobHtml(job), /作业记录已失效/);
  assert.match(f._agJobHtml(job), /data-arefresh/);
  assert.doesNotMatch(f._agRowHtml(broken, { runnerId:'office' }), /data-ainstall="office~dsh" disabled/);
});

test('reopening Agent management resumes the existing installation job without submitting another', () => {
  const f = fixture();
  let active = 0, next = 0;
  f.setInterval = () => { active++; return ++next; };
  f.clearInterval = () => { active--; };
  f.document = { getElementById: id => id === 'agPanel' ? { classList: { add() {}, remove() {} } } : null };
  f._agLoad = f._agRender = f._agDrawerSync = f._agSyncHeader = f._agArmRunnerRefresh = () => {};
  vm.runInContext('_agJobs = { "office~dsh": { state: "running", jobId: "existing" } }', f);
  f.openAgentsPanel();
  assert.equal(active, 1);
  f.closeAgentsPanel();
  assert.equal(active, 1, 'Active installation must keep notifying conversations after panel close');
  f.openAgentsPanel();
  f.openAgentsPanel();
  assert.equal(active, 1, 'Reopening must keep one polling timer');
  assert.equal(vm.runInContext('_agJobs["office~dsh"].jobId', f), 'existing');
  f.closeAgentsPanel();
});

test('job text translates server phrases while preserving unknown diagnostics and safe fallback', () => {
  const f = fixture();
  assert.equal(f._agTx(null), '');
  assert.equal(f._agTx('custom diagnostic <fixture>'), 'custom diagnostic <fixture>');
  // A parenthetical with no translated phrase must not recursively call itself.
  assert.equal(f._agTx('\uff08unknown suffix\uff09'), '\uff08unknown suffix\uff09');
  const phrases = new Map([
    ['\u5b8c\u6210', 'Done'],
    ['\u72b6\u6001\uff1a', 'Status:'],
    ['\uff08\u8d70\u6211\u81ea\u5df1\u7684\u989d\u5ea6\uff09', ' (personal quota)'],
  ]);
  f.SoduWorkI18n = { translateText: text => phrases.get(text) || text };
  assert.equal(f._agTx('\u5b8c\u6210'), 'Done');
  assert.equal(f._agTx('model-id\uff08\u8d70\u6211\u81ea\u5df1\u7684\u989d\u5ea6\uff09'), 'model-id (personal quota)');
  assert.equal(f._agTx('\u72b6\u6001\uff1a\u5b8c\u6210'), 'Status:Done');
  assert.equal(f._agTx('model-id\uff08unknown suffix\uff09'), 'model-id\uff08unknown suffix\uff09');
  f.esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html = f._agJobHtml({ key: 'office~dsh', action: 'repair', state: 'done', ok: true,
    lines: ['\u5b8c\u6210', 'custom diagnostic <fixture>'] });
  assert.match(html, /<b>Done<\/b>/);
  assert.match(html, /Done\ncustom diagnostic &lt;fixture&gt;/);
  assert.doesNotMatch(html, /<fixture>/);
  f.SoduWorkI18n.translateText = () => { throw Error('unavailable'); };
  assert.equal(f._agTx('original diagnostic'), 'original diagnostic');
});
