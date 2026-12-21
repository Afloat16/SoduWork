/*
 * Agent runtime installation and configuration: show availability,
 * installation/version/path, missing setup, and real execution checks separately.
 * Installed does not imply usable. This surface manages the current client only;
 * cloud runtime maintenance belongs to the cloud-computer surface.
 */

let _agData = null;                 /* {env, agents, modelCount} */
let _agOpen = '';                   /* Currently expanded agent; only one opens at a time. */
let _agJobs = {};                   /* key -> {jobId, action, state, lines, ok, detail} */
let _agTimer = null;                /* Follow active jobs to completion even after leaving this panel. */
let _agConfirm = '';                /* Agent awaiting uninstall confirmation. */
let _agView = 'agents';             /* Separate agent capabilities from Runner node management. */
const _agLoaded = { agents: false, runners: false };
const _agFlights = { agents: null, runners: null };
let _agLoadSeq = 0;                 /* Discard stale requests after tab switches so they cannot replace the new page with an empty state. */
let _agInventorySeq = 0, _agAppliedInventory = 0;
let _agRunnerPoll = null;
let _agRunnerTick = null;
let _agScopeEpoch = 0;
let _agScope = '';
const _agProbeBindings = new Map();
const _agProbeResults = new Map();

/* Agent cards are rendered from local HTML instead of data-i18n templates.
 * Re-scan each freshly painted surface so changing the interface language
 * cannot leave the status labels and action copy in Chinese. User-provided
 * names, versions, paths and diagnostics remain protected by their existing
 * data-user-content markers. */
function _agTranslate(root) {
  try { window.SoduWorkI18n?.translateNode?.(root || document.getElementById('agPanel')); } catch (_) {}
}

window.addEventListener?.('soduwork-locale-change', () => {
  if (document.getElementById('agPanel')?.classList.contains('show')) {
    _agSyncHeader();
    _agRender();
  }
});

const _AG_ICON = '<svg viewBox="0 0 24 24"><rect x="4" y="7" width="16" height="12" rx="3"/>' +
  '<path d="M12 3v4M9 13h.01M15 13h.01"/></svg>';

/* Map states to labels and sort weights, placing usable agents first. */
const _AG_ST = {
  ok:      { t: '测通了',     o: 0 },
  ready:   { t: '可以派活',   o: 1 },
  bad:     { t: '测了没通',   o: 2 },
  nollm:   { t: '还差模型',   o: 3 },
  unauthed:{ t: '还没登录',   o: 3 },
  missing: { t: '没装',       o: 4 },
  setup:   { t: '待准备组件', o: 4, tone: 'nollm' },
  disabled:{ t: '已停用',     o: 4, tone: 'missing' },
  broken:  { t: '需要修复',   o: 2, tone: 'bad' },
  unknown: { t: '待重新探测', o: 5, tone: 'missing' },
  runnerUpdate: { t: '需更新执行机', o: 3, tone: 'nollm' },
  retired: { t: '已停用', o: 6, tone: 'missing' },
};

function openAgentsPanel(options) {
  _agEnsureScope();
  _agView = options && options.tab === 'runners' ? 'runners' : 'agents';
  let p = document.getElementById('agPanel');
  if (!p) {
    p = document.createElement('div');
    p.id = 'agPanel'; p.className = 'sch-panel cfg-panel';
    /* Bind Escape once when creating the panel; ignore it when no drawer is open. */
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !document.getElementById('agDrawerWrap')) return;
      _agOpen = ''; _agConfirm = '';
      _agRender();
    });
    p.innerHTML =
      '<div class="sch-head ws-page-head">' +
      '<span class="sch-h-ico">' + _AG_ICON + '</span>' +
      '<div class="sch-h-txt"><span class="sch-h-kicker" id="agKicker" data-i18n="eyebrow.agent_runtime">AGENT RUNTIME</span>' +
      '<b class="sch-h-title" id="agTitle">引擎管理</b>' +
      '<i class="sch-h-sub" id="agSubtitle">管理本机的 Agent、模型与可用状态</i></div>' +
      '<nav class="ag-tabs" role="tablist" aria-label="Agent 管理视图">' +
        '<button role="tab" data-agtab="agents">Agent</button>' +
        '<button role="tab" data-agtab="runners">Runner</button></nav>' +
      '<div class="sch-h-acts">' +
      '<button class="btn-mini" id="agAddRuntime" hidden>接入新底座</button>' +
      '<button class="btn-mini" id="agRefresh" hidden>重新探测</button>' +
      '<button class="np-close" id="agClose">✕</button></div></div>' +
      '<div class="sch-body" id="agBody"></div>';
    document.body.appendChild(p);
    document.getElementById('agClose').addEventListener('click', closeAgentsPanel);
    document.getElementById('agAddRuntime').addEventListener('click', () => window.CustomAgents?.open(() => {
      window.CustomAgents?.mount(document.getElementById('agCustomAgents'));
    }));
    document.getElementById('agRefresh').addEventListener('click', () => {
      _agLoad(true);
    });
    p.querySelectorAll('[data-agtab]').forEach((b) => b.addEventListener('click', () => {
      _agView = b.getAttribute('data-agtab') === 'runners' ? 'runners' : 'agents';
      _agSyncHeader();
      _agArmRunnerRefresh();
      _agLoad();
    }));
    if (typeof makeDraggable === 'function') makeDraggable(p, p.querySelector('.sch-head'));
  }
  _agSyncHeader();
  p.classList.add('show');
  _agArmRunnerRefresh();
  if (Object.values(_agJobs).some(job => job.state === 'running')) _agPoll();
  if (typeof expandForOverlay === 'function') expandForOverlay();
  const target = options?.runnerId && options?.agentKey && ['model', 'account', 'cli'].includes(options.mode) ? options : null;
  if (target) { _agOpen = ''; _agConfirm = ''; _agDrawerSync(); }
  _agLoad(false, target);
}

function _agRefreshVisibleRunners() {
  if (_agView === 'runners' && !_agFlights.runners && document.getElementById('agPanel')?.classList.contains('show')) {
    void _agLoad(true);
  }
}

function _agArmRunnerRefresh() {
  if (_agRunnerTick) { clearTimeout(_agRunnerTick); _agRunnerTick = null; }
  if (_agRunnerPoll) { clearInterval(_agRunnerPoll); _agRunnerPoll = null; }
  const p = document.getElementById('agPanel');
  if (_agView !== 'runners' || !p || !p.classList.contains('show')) return;
  /* Refresh heartbeat/load every fifteen seconds; throttle session events separately rather than polling frequently. */
  _agRunnerPoll = setInterval(_agRefreshVisibleRunners, 15000);
}

function _agOnExecution() {
  const p = document.getElementById('agPanel');
  if (_agView !== 'runners' || !p || !p.classList.contains('show')) return;
  if (_agRunnerTick) clearTimeout(_agRunnerTick);
  _agRunnerTick = setTimeout(() => { _agRunnerTick = null; _agRefreshVisibleRunners(); }, 550);
}
window.addEventListener('soduwork-work-execution', _agOnExecution);
function _agOwnerScope() {
  return String(window.SoduWorkAPI?.taskStorageKey?.('ops') || 'renderer');
}

function _agResetScope() {
  _agScopeEpoch++; _agLoadSeq++;
  _agData = null; _agJobs = {}; _agOpen = ''; _agConfirm = '';
  _agProbeBindings.clear();
  _agProbeResults.clear();
  _agLoaded.agents = false; _agLoaded.runners = false;
  _agFlights.agents = _agFlights.runners = null;
  if (_agTimer) { clearInterval(_agTimer); _agTimer = null; }
  if (_agRunnerPoll) { clearInterval(_agRunnerPoll); _agRunnerPoll = null; }
  if (_agRunnerTick) { clearTimeout(_agRunnerTick); _agRunnerTick = null; }
  _agDrawerSync();
  const box = document.getElementById('agBody');
  if (box) { box.innerHTML = ''; box.textContent = ''; }
  window.RunnerManager?.reset?.();
}

function _agEnsureScope() {
  const scope = _agOwnerScope();
  if (!_agScope) { _agScope = scope; return false; }
  if (_agScope === scope) return false;
  _agScope = scope;
  _agResetScope();
  return true;
}

function _agScopeChanged(force) {
  if (force) { _agScope = _agOwnerScope(); _agResetScope(); }
  else if (!_agEnsureScope()) return;
  const panel = document.getElementById('agPanel');
  if (panel?.classList.contains('show')) {
    _agArmRunnerRefresh();
    const seq = _agLoadSeq;
    Promise.resolve().then(() => {
      if (seq === _agLoadSeq && panel.classList.contains('show')) void _agLoad();
    });
  }
}
window.addEventListener('soduwork-data-scope-changed', () => _agScopeChanged(true));
window.addEventListener('soduwork-device-auth', () => _agScopeChanged(false));

// Only the workspace warms the list. Never open a panel or wait for discovery at boot.
window.addEventListener('soduwork-workspace-ready', () => {
  window.requestIdleCallback?.(async () => {
    _agEnsureScope();
    if (_agLoaded.agents || _agFlights.agents || !window.SoduWorkAPI?.localAgentSetup) return;
    const scope = _agScopeEpoch;
    const flight = { inventorySeq: ++_agInventorySeq, pending: Promise.resolve().then(() => SoduWorkAPI.localAgentSetup()) };
    _agFlights.agents = flight;
    try {
      const result = await flight.pending;
      // A real open joins the same request and owns rendering. Never retain a
      // disconnected startup snapshot or publish a superseded identity's data.
      if (scope !== _agScopeEpoch || _agScope !== _agOwnerScope() || flight !== _agFlights.agents ||
          !result?.machines?.length || !result.agents?.length) return;
      if (!_agData) _agData = { runners: [] };
      _agApplyInventory(result, flight.inventorySeq, false);
    } catch (_) { /* First open will retry. */ }
    finally { if (flight === _agFlights.agents) _agFlights.agents = null; }
  });
}, { once: true });

function _agSyncHeader() {
  const p = document.getElementById('agPanel');
  if (!p) return;
  const runners = _agView === 'runners';
  const kicker = p.querySelector('#agKicker'), title = p.querySelector('#agTitle');
  const subtitle = p.querySelector('#agSubtitle');
  const refresh = p.querySelector('#agRefresh');
  const addRuntime = p.querySelector('#agAddRuntime');
  if (addRuntime) addRuntime.hidden = true;
  if (kicker) kicker.textContent = runners ? 'EXECUTION CONTROL' : 'AGENT RUNTIME';
  if (title) title.textContent = '引擎管理';
  if (subtitle) subtitle.textContent = runners
    ? '节点健康与接单状态'
    : '管理本机的 Agent、模型与可用状态';
  if (refresh) {
    refresh.hidden = !runners;
    refresh.textContent = runners ? '刷新节点' : '重新探测';
  }
  p.querySelectorAll('[data-agtab]').forEach((b) => {
    const on = b.getAttribute('data-agtab') === _agView;
    b.classList.toggle('active', on); b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  _agTranslate(p);
}

function closeAgentsPanel() {
  _agLoadSeq++;
  const p = document.getElementById('agPanel');
  if (p) p.classList.remove('show');
  _agOpen = ''; _agConfirm = '';
  _agDrawerSync();     /* Use one close path to remove the drawer and notify the pet overlay. */
  // Installation continues off-screen; the active-job poll publishes completion.
  if (_agRunnerPoll) { clearInterval(_agRunnerPoll); _agRunnerPoll = null; }
  if (_agRunnerTick) { clearTimeout(_agRunnerTick); _agRunnerTick = null; }
  if (typeof shrinkFromOverlay === 'function') shrinkFromOverlay();
}

async function _agLoad(force, target, notified = false) {
  _agEnsureScope();
  const box = document.getElementById('agBody');
  if (!box) return;
  const view = _agView;
  const runners = view === 'runners';
  const loaded = _agLoaded[view];
  const seq = ++_agLoadSeq;
  const scope = _agScopeEpoch;
  const ownerScope = _agScope;
  // Navigation always fences the preceding view, even when it can paint from memory.
  if (loaded && !force) _agRender();
  if (!loaded) {
    if (runners) { _agOpen = ''; _agConfirm = ''; _agDrawerSync(); }
    box.innerHTML = '<div class="ag-load"><i></i><i></i><i></i>' +
      '<span>' + (runners ? '正在读取运行节点…' : '正在检测本机引擎…') + '</span></div>';
    _agTranslate(box);
  }
  let flight = !force && _agFlights[view], result;
  try {
    if (!flight) {
      const pending = runners ? SoduWorkAPI.runners() : SoduWorkAPI.localAgentSetup();
      // Reopening a tab joins the original request, which may predate a probe.
      flight = _agFlights[view] = { pending, notified, inventorySeq: runners ? 0 : ++_agInventorySeq };
    }
    result = await flight.pending;
  } catch (e) { /* Render a retryable empty state below. */ }
  finally { if (_agFlights[view] === flight) _agFlights[view] = null; }
  if (scope !== _agScopeEpoch || ownerScope !== _agOwnerScope() || seq !== _agLoadSeq ||
      view !== _agView || document.getElementById('agBody') !== box) return;
  if (!result) {
    if (target) window.petSay?.(_agTx('无法读取所选执行机的配置，请重新探测。'));
    if (loaded) return;                                       /* Keep visible data when a background refresh fails. */
    box.innerHTML = '<div id="agCustomAgents"></div><div class="ag-blank">' + _AG_ICON +
      '<b>没连上后台</b><span>探测不了执行机上装了什么。等连上了再打开这一页。</span>' +
      '<button class="btn-mini" id="agRetry">重试</button></div>';
    const rb = document.getElementById('agRetry');
    if (rb) rb.addEventListener('click', () => _agLoad(true));
    if (!runners) window.CustomAgents?.mount(document.getElementById('agCustomAgents'));
    _agTranslate(box);
    return;
  }
  if (!_agData) _agData = { env: {}, agents: [], modelCount: 0, runners: [] };
  if (runners) {
    _agData.runners = result.runners || [];
    _agData.localRunnerReason = result.localRunnerReason || '';
  } else {
    const unchanged = loaded && !force && !target && Object.keys(result).every(key =>
      JSON.stringify(_agData[key]) === JSON.stringify(result[key]));
    // A cached response still fences earlier probes. Job completion already broadcasts changes.
    _agApplyInventory(result, flight.inventorySeq, loaded && !flight.notified);
    if (unchanged) return;
  }
  _agLoaded[view] = true;
  if (_agView !== view || seq !== _agLoadSeq) return;
  if (target) {
    const machine = _agMachines().find(row => row.runnerId === target.runnerId);
    const agent = machine?.agents?.find(row => row.key === target.agentKey && !row.cleanupOnly);
    if (agent) _agOpen = target.runnerId + '~' + agent.key;
    else window.petSay?.(_agTx('此执行机上的底座已不可用，请重新探测。'));
  }
  _agRender();
  if (target && _agOpen) {
    const drawer = document.getElementById('agDrawerWrap');
    const selector = target.mode === 'model' ? '[data-amodel], [data-aaddmodel]' :
      target.mode === 'account' ? '[data-alogin], [data-account-setup]' : '[data-cli-config]';
    (drawer?.querySelector(selector) || drawer?.querySelector('[data-cli-config]') || drawer?.querySelector('.ag-drawer-x'))?.focus();
  }
}

// A probe may finish on another tab or alongside another probe. Only order
// inventory updates here, independently of rendering and tab navigation.
function _agApplyInventory(data, seq, notify = true) {
  if (seq < _agAppliedInventory) return;
  _agAppliedInventory = seq;
  const before = JSON.stringify(_agData.agents || []);
  Object.assign(_agData, data);
  _agLoaded.agents = true;
  for (const [ak, result] of _agProbeResults) {
    if (result.probeKind !== 'agent-execution' || _agMatchesProbe(data, ak, result.context)) continue;
    _agProbeResults.delete(ak);
    if (_agJobs[ak]?.probeKind === 'agent-execution') delete _agJobs[ak];
  }
  if (notify && before !== JSON.stringify(_agData.agents || [])) {
    try { window.soduWorkAPI?.broadcast?.('agent-runtimes-changed'); } catch (_) {}
  }
}

function _agMatchesProbe(data, ak, context) {
  const { rid, key } = _agParse(ak);
  const device = _agMachines(data).find(m => m.runnerId === rid);
  const agent = device?.agents?.find(a => a.key === key);
  return agent && agent.modelPick !== false && context === _agProbeContext(agent) && _agPresentation(agent, ak).canProbe;
}

function _agProbeContext(a) {
  return JSON.stringify([a.key, a.version || '', a.bin || '', a.model || '', a.modelProviderId || '', a.modelEffective || '',
    a.modelGone === true, a.configRevision || '', a.runtimeRevision || '', a.dependencyEnvironment?.installedVersion || '']);
}

/* Resolve server-provided localized descriptors while preserving diagnostic params.
 * The fallback is passed through the phrase catalog for older servers that do not
 * know descriptor keys yet. */
function _agMessage(value, fallback = '') {
  if (value == null || value === '') return fallback ? (window.SoduWorkI18n?.translateText?.(fallback) || fallback) : '';
  if (typeof value === 'string') return window.SoduWorkI18n?.translateText?.(value) || value;
  const source = String(value.fallback || value.text || fallback || '');
  const key = String(value.key || '');
  const params = value.params && typeof value.params === 'object' ? value.params : {};
  if (key && window.SoduWorkI18n?.t) return window.SoduWorkI18n.t(key, source || key, params);
  return window.SoduWorkI18n?.translateText?.(source) || source;
}

function _agCopy(a, field, fallback = '') {
  if (field === 'name' && a?.key === 'kimi') {
    return String(a.name || fallback || a.key).replace(/\s+CLI$/i, '');
  }
  return _agMessage(a?.copy?.[field], fallback || a?.[field] || '');
}

/* Phrase translation for server-composed job copy. The backend stays Chinese;
 * lines rendered inside <pre data-alog> never pass through the DOM adapter,
 * so they are translated here, per line, before escaping. */
function _agTx(value) {
  const text = String(value == null ? '' : value);
  let out = text;
  try { out = window.SoduWorkI18n?.translateText?.(text) || text; } catch (_) { return text; }
  if (out !== text) return out;
  /* Trailing parenthetical the exact catalog cannot match
   * (e.g. "gpt-5（走我自己的额度）" -> model id + translated suffix). */
  let m = text.match(/^([\s\S]*?)(（[^（）]{1,24}）)$/);
  if (m && m[1]) {
    const suffix = _agTx(m[2]);
    if (suffix !== m[2]) return m[1] + suffix;
  }
  /* Known-label prefix split so the label and reason translate independently
   * (templates whose parameter contains sentence punctuation are skipped by
   * the catalog, e.g. "OpenCode 安装失败：npm ERR! code 1"). */
  m = text.match(/^(\s*)([^：:\n]{1,14}：)([\s\S]+)$/);
  if (m) {
    const head = _agTx(m[2]);
    if (head !== m[2]) return m[1] + head + _agTx(m[3]);
  }
  return out;
}

function _agPresentation(a, ak) {
  if (a.cleanupOnly === true) {
    return { state: 'retired', label: _AG_ST.retired.t, tone: _AG_ST.retired.tone,
      installed: false, canProbe: false, probe: {},
      primaryAction: _agCanUninstall(a) ? 'uninstall' : 'details',
      primaryLabel: _agCanUninstall(a) ? '卸载受管副本' : '详情',
      reason: _agTx('此底座已停止接收任务。执行机上留有 SoduWork 安装的副本。') };
  }
  const aliases = { needmodel: 'nollm', auth: 'unauthed', probeFailed: 'bad' };
  const declared = a.setupState || a.displayState || a.state;
  let state = aliases[declared] || declared || (a.installed ? 'ready' : 'missing');
  if (!_AG_ST[state]) state = 'unknown';
  const issue = _agMessage(a.warnMessage || a.runtimeIssue || a.warnNow, '');
  // Older Runners collapsed incomplete installations and bundled setup into
  // missing. Recover only facts supported by their executable/core metadata.
  if (state === 'missing' && typeof a.present !== 'boolean') {
    if ((a.bin || a.version) && issue) state = 'broken';
  }
  if (['ready', 'ok', 'bad'].includes(state) && a.installed === false) {
    state = (a.present || a.bin) && issue ? 'broken' : 'missing';
  }
  if (state === 'unknown' && a.installed === true && a.modelMode === 'managed' && a.modelPick === false) {
    state = 'runnerUpdate';
  }
  const unknownAccount = state === 'unknown' && a.key === 'codex' && a.authStatus === 'unknown';
  const installed = (!['missing', 'setup', 'disabled', 'broken', 'unknown'].includes(state)
    || (unknownAccount && a.installed === true)) && a.installed !== false;
  const canProbe = installed && ['ready', 'ok', 'bad'].includes(state);
  let probe = a.probe || {};
  const activeJob = _agJobs[ak || a.key];
  const job = activeJob?.action === 'probe' ? activeJob : _agProbeResults.get(ak || a.key);
  const signature = probe.at ? JSON.stringify([probe.at, probe.ok, probe.detail]) : '';
  const recordAt = Number(probe.at || 0) * 1000;
  const startedAt = Number(job?.runnerStartedAt || job?.startedAt || 0);
  const finishedAt = Number(job?.runnerFinishedAt || job?.finishedAt || Date.now());
  const tolerance = job?.runnerFinishedAt ? 0 : 1000;
  // Bind a completed local result to its saved Runner record once observed.
  // Compare Runner timestamps on their own clock. Older identical messages
  // must not bind to this job, and later records must supersede retained ones.
  if (job?.state === 'done' && !job.recordSignature && signature
      && recordAt >= startedAt && recordAt <= finishedAt + tolerance
      && probe.ok === job.ok && probe.detail === job.detail) job.recordSignature = signature;
  const superseded = job?.recordSignature ? signature !== job.recordSignature
    : recordAt > finishedAt + tolerance;
  const currentJob = canProbe && job?.action === 'probe' && job.state === 'done'
    && job.context === _agProbeContext(a) && typeof job.ok === 'boolean' && !superseded
    && !(probe.runtimeRevision && probe.historical === true && signature === job.recordSignature);
  // Legacy Runners do not bind saved probes to configuration. Once this panel
  // has observed one, retain its original context across model/version changes.
  if (probe.at && probe.historical !== true) {
    const key = ak || a.key, signature = JSON.stringify([probe.at, probe.ok, probe.detail]);
    const binding = _agProbeBindings.get(key), context = _agProbeContext(a);
    if (binding?.signature === signature && binding.context !== context) probe = { ...probe, historical: true };
    else if (binding?.signature !== signature) _agProbeBindings.set(key, { signature, context });
  }
  if (currentJob) probe = { ...probe, ok: job.ok, detail: job.detail,
    at: (job.finishedAt || Date.now()) / 1000, historical: false,
    steps: recordAt >= startedAt ? probe.steps : [] };
  const probeCurrent = canProbe && probe.historical !== true && probe.stale !== true
    && typeof probe.ok === 'boolean';
  if (state === 'ready' && probeCurrent) state = probe.ok ? 'ok' : 'bad';
  const info = _AG_ST[state];
  const login = (state === 'unauthed' || (state === 'unknown' && a.authStatus === 'unknown'))
    && a.key === 'codex' && a.loginAvailable === true;
  const needsSetup = ['missing', 'setup', 'disabled', 'broken'].includes(state);
  const remoteSetup = needsSetup && a.key === 'museapp';
  const platformLimited = needsSetup && a.installSupported === false && !remoteSetup;
  const manualSetup = needsSetup && (a.installer === 'manual' || platformLimited || remoteSetup);
  const configMode = state === 'nollm' && a.modelPick ? 'model' : login ? 'account'
    : state === 'unauthed' && (a.modelPick === false || a.vendorModels) ? (a.cliModelConfig ? 'cli' : 'account') : '';
  const primaryAction = configMode ? 'configure' : manualSetup ? 'details' : needsSetup ? 'install'
    : canProbe ? 'probe' : state === 'unknown' ? 'refresh' : 'details';
  const missingAdapter = state === 'missing' && a.key === 'dsh';
  const guideLabel = a.key === 'museapp' ? '配置服务' : a.installSupported === false ? '平台说明' : '安装说明';
  const primaryLabel = manualSetup ? _agTx(guideLabel) : { missing: missingAdapter ? '安装适配器' : '装上', setup: '准备组件', disabled: '启用', broken: '修复安装',
    nollm: '选择模型', unauthed: login ? '连接 Codex' : '查看登录说明', unknown: '重新探测', runnerUpdate: '查看更新说明' }[state] || '测试';
  const vendorAlternative = state === 'nollm' && a.vendorModels === true;
  const untestedAccount = state === 'ready' && a.modelPick === false && a.auth !== 'authed';
  const label = remoteSetup ? '待配置' : platformLimited ? '无适用安装包' : missingAdapter ? '缺少适配器'
    : vendorAlternative ? '企业模型待配置' : untestedAccount ? '待实测' : info.t;
  const reason = remoteSetup ? _agTx(a.installHow || a.configHow) : platformLimited ? _agTx('当前执行机没有适用的一键安装包。')
    : vendorAlternative ? _agTx('登录厂商 CLI 后，可在本机对话中选择账号模型。在此选择企业模型可测试企业连接。')
    : untestedAccount && (a.cliModelConfig || a.configurationRequirement === 'gateway') && a.configHow ? _agTx(a.configHow)
    : untestedAccount ? _agTx('请先在此执行机配置厂商账号，再点击「测试」。')
    : missingAdapter ? _agTx(a.desktopAppDetected === true
    ? '已检测到 DeepSeek Harness App。安装 dsh-acp 适配器后即可配置执行。' : '未找到命令行适配器 dsh-acp。')
    : state === 'bad' ? _agMessage(null, '已安装，实际测试未通过。请查看下方测试结果并处理后重试。')
    : state === 'broken' ? issue || _agMessage(a.whyMessage || a.why, '安装组件无法正常启动，请修复后重试。')
    : state === 'runnerUpdate' ? _agMessage(a.why || a.whyMessage, '请更新执行机以使用企业模型')
    : state === 'unknown' ? _agMessage(null, '状态暂时无法识别，请重新探测。') : _agMessage(a.whyMessage || a.why, issue || '');
  if (a.bundled && needsSetup) {
    return { state, label, tone: info.tone || state, reason, issue, installed, canProbe, probe, probeCurrent,
      primaryAction: 'check', primaryLabel: '检查内置组件', guideLabel, configMode };
  }
  return { state, missingAdapter, label, tone: info.tone || state, reason, issue, installed, canProbe,
    primaryAction, primaryLabel: configMode === 'account' ? '引导配置厂商账号' : configMode === 'cli' ? '引导配置 CLI' : primaryLabel,
    configMode, guideLabel, probe, probeCurrent };
}

function _agState(a, ak) { return _agPresentation(a, ak).state; }

function _agModelSource(a) {
  if (a.modelMode === 'managed' && a.modelPick === false) return '请更新执行机以使用企业模型';
  if (a.vendorModels && a.modelPick) return '厂商账号模型与企业模型，也可选自添加模型';
  if (a.modelMode === 'managed' || a.modelPick) return '支持企业模型和自添加模型';
  return a.cliModelConfig ? 'CLI 自行配置模型' : '仅厂商账号模型';
}

function _agMachines(data = _agData) {
  // Never promote a legacy top-level payload or a cloud alias into this client.
  return (data?.machines || []).filter(m => m.runnerId &&
    (m.scope ? m.scope === 'current-instance' : m.isCurrentDevice === true));
}

function _agRender() {
  const box = document.getElementById('agBody');
  if (!box || !_agData) return;
  if (_agView === 'runners') {
    _agOpen = ''; _agDrawerSync();       /* Close agent details when switching to the Runner-node page. */
    box.innerHTML = window.RunnerManager
      ? RunnerManager.render(_agData.runners || []) : '<div class="ag-blank">运行节点组件没有加载</div>';
    if (window.RunnerManager) RunnerManager.bind(box, _agLoad, _agData.runners || []);
    _agTranslate(box);
    return;
  }
  /* Keep the current instance identity on every action, even when only one card group is visible. */
  const machines = _agMachines();
  box.innerHTML = '<div id="agCustomAgents"></div>' +
    (machines.length ? machines.map(_agMachineHtml).join('')
      : '<div class="ag-blank">' + _AG_ICON + '<b>本机引擎暂不可用</b><span>' +
        esc(_agData.env?.why || '本机 Runner 尚未连接，连接后会显示可用引擎。') +
        '</span><span>请在「云端环境」中管理远程执行机。</span>' +
        '<button class="btn-mini" data-arefresh>重新探测</button></div>');
  _agDrawerSync();
  const wrap = document.getElementById('agDrawerWrap');
  if (wrap) _agBind(wrap);
  _agBind(box);
  window.CustomAgents?.mount(document.getElementById('agCustomAgents'));
  _agTranslate(box);
}

function _agMachineIdentity(m) {
  const facts = [m?.host, m?.os].filter(Boolean).join(' · ');
  return [_agEnvironmentLabel(m), m?.label || '本机', facts].filter(Boolean).join(' · ');
}

function _agEnvironmentLabel(m) {
  const label = m?.scope === 'current-instance' || m?.isCurrentDevice === true ? '当前客户端'
    : m?.scope === 'personal-cloud' ? '个人云端' : m?.scope === 'bound-runner' ? '关联执行机'
      : m?.execution === 'backend' ? '服务端环境' : '远程执行环境';
  return window.SoduWorkI18n?.translateText?.(label) || label;
}

function _agCanUpdate(a) {
  if (a.bundled || a.key === 'pi' || a.cleanupOnly || a.installSupported === false || a.installer === 'manual') return false;
  return typeof a.canUpdate === 'boolean' ? a.canUpdate : ['managed', 'npm'].includes(a.installer) &&
    (a.canUninstall === true || a.verFrom === 'managed');
}

function _agCanUninstall(a) {
  if (!a || a.key === 'pi' || a.bundled) return false;
  if (a.cleanupOnly === true) return a.canUninstall === true;
  if (typeof a.canUninstall === 'boolean') return a.canUninstall;
  return a.installer !== 'manual' && a.installSupported !== false;
}

function _agMachineHtml(m) {
  const env = m.env || {};
  const list = (m.agents || []).slice();
  const presentation = a => _agPresentation(a, (m.runnerId ? m.runnerId + '~' : '') + a.key);
  list.sort((a, b) => (_AG_ST[presentation(a).state].o - _AG_ST[presentation(b).state].o) ||
    String(a.name || '').localeCompare(String(b.name || '')));
  const okN = list.filter(a => presentation(a).state === 'ok').length;
  const upN = list.filter(a => presentation(a).installed).length;
  const testN = list.filter(a => presentation(a).canProbe).length;
  const envCopy = env.ok
    ? '<span translate="no">Node ' + esc(env.node || '?') + ' · npm ' + esc(env.npm || '?') +
      '</span>'
    : '<span>安装时会检查所选底座需要的运行环境。</span>';
  return '<section class="rn-section ag-section">' +
    '<div class="rn-section-head"><div><span class="cfg-eyebrow" data-i18n="eyebrow.my_agents">MY AGENTS</span>' +
      '<h3>本机 AI 助手</h3><p>' +
      envCopy +
      ' <span>安装、登录与测试仅作用于此环境。</span></p></div>' +
      '<div class="rn-overview"><span><b>' + upN + '</b> 已装</span>' +
      '<span><b>' + okN + '</b> 测通</span><span><b>' + list.length + '</b> 可管理</span></div>' +
    '</div>' +
    (_agData?.modelCount === 0 && testN === 0 && list.some(a => presentation(a).state === 'nollm')
      ? '<div class="ag-warn">' + _agTx('尚未配置 SoduWork 模型。需要企业模型的底座可在「我的模型」中配置。') + '</div>'
      : '') +
    (okN === 0 && testN > 0
      ? '<div class="cfg-notice"><span>' + esc(_agTx(_AG_PROBE_NOTICE)) + '</span></div>'
      : '') +
    (list.length
      ? '<div class="ag-grid">' + list.map(a => _agRowHtml(a, m)).join('') + '</div>'
      : '<div class="rn-none">' + _AG_ICON + '<div><b>这台机器上探不到助手</b><span>' +
        esc(env.why || '它可能刚掉线，请稍后重新打开这一页。') + '</span></div></div>') +
  '</section>';
}

const _AG_PROBE_NOTICE = '测试会发起真实请求，可能产生用量。';
const _AG_DETAIL_CHEVRON = '<svg aria-hidden="true" viewBox="0 0 20 20"><path d="m7.5 4.5 5.5 5.5-5.5 5.5"/></svg>';
function _agProbeButton(ak) {
  const job = _agJobs[ak], busy = job?.state === 'running', testing = busy && job.action === 'probe';
  const icon = testing ? 'M17 10a7 7 0 1 1-7-7' : 'M5.5 4.6a1 1 0 0 1 1.52-.86l9 5.4a1 1 0 0 1 0 1.72l-9 5.4a1 1 0 0 1-1.52-.86z';
  return '<button type="button" class="btn-mini primary ag-test" data-aprobe="' + esc(ak) + '" title="' +
    esc(_agTx(_AG_PROBE_NOTICE)) + '"' + (busy ? ' disabled' : '') + (testing ? ' aria-busy="true"' : '') +
    '><svg aria-hidden="true" viewBox="0 0 20 20"><path d="' + icon + '"/></svg>' + (testing ? '测试中…' : '测试') + '</button>';
}

/* One card per agent. Brand identifies the runtime; status describes availability. */
function _agRowHtml(a, m) {
  const rid = (m && m.runnerId) || '';
  const ak = (rid ? rid + '~' : '') + a.key;   /* Drawer identity includes the machine because runtimes can exist on several machines. */
  const status = _agPresentation(a, ak), s = status.state, p = status.probe;
  const displayName = _agCopy(a, 'name', a.name || a.key);
  const blurb = status.missingAdapter || a.cleanupOnly === true ? status.reason : _agCopy(a, 'blurb', a.blurb || '');
  const busy = _agJobs[ak]?.state === 'running';
  const bundled = !!a.bundled;
  const bot = window.AgentBrand
    ? AgentBrand.html(a, { className: 'ag-agent-brand', title: displayName + ' 底座' })
    : '<span class="ag-ico">' + _AG_ICON + '</span>';
  return '<article class="ag-row st-' + status.tone + '" data-agstate="' + s + '" data-ak="' + esc(ak) + '">' +
    '<button class="ag-row-h" data-atoggle="' + esc(ak) + '">' +
      bot +
      '<span class="ag-main">' +
        '<span class="ag-l1">' +
          "<b class=\"ag-row-nm\"" + (a.name ? ' data-user-content' : '') + '>' + esc(displayName) + '</b>' +
          (a.version
            ? '<span class="ag-ver' + (a.verFrom === 'cli' ? ' is-guess' : '') + '" ' +
              'title="' + (a.verFrom === 'cli' ? '版本由程序自检得出' : '') + '">' +
              esc(typeof AgentBrand !== 'undefined' ? AgentBrand.version(a) : a.version) + (bundled ? ' · 内置' : '') + '</span>'
            : '') +
          /* Expose the current machine status even when the card is collapsed. */
          '<span class="cfg-state ag-row-st is-' + status.tone + '" title="' + esc(status.reason) + '">' + status.label + '</span>' +
          '<span class="ag-caret">▾</span>' +
        '</span>' +
        /* Allow two description lines instead of truncating them beside the status badge. */
        '<span class="ag-l2"><span class="ag-row-x" title="' + esc(blurb) + '">' +
          esc(blurb) + '</span></span>' +
        (a.cleanupOnly !== true && typeof a.modelPick === 'boolean' ? '<span class="ag-l2">' +
          esc(_agTx(_agModelSource(a))) + '</span>' : '') +
      '</span>' +
    '</button>' +

    '<div class="ag-quick">' +
      (status.primaryAction === 'probe' ? _agProbeButton(ak) :
        '<button type="button" class="btn-mini primary" ' + ({ install: 'data-ainstall', check: 'data-acheck',
          details: 'data-atoggle', refresh: 'data-arefresh', configure: 'data-aconfigure', uninstall: 'data-aunin' }[status.primaryAction]) + '="' + esc(ak) + '"' +
          (status.configMode ? ' data-config-mode="' + status.configMode + '"' : '') +
          (busy ? ' disabled' : '') + '>' + status.primaryLabel + '</button>') +
      (p.at ? '<span class="ag-l2-t">' + (status.probeCurrent ? '上次测试：' : '历史测试：') + _agAgo(p.at) + '</span>' : '') +
      (s === 'runnerUpdate' || a.cleanupOnly ? '' : '<button type="button" class="btn-mini ag-more" data-atoggle="' + esc(ak) + '" aria-haspopup="dialog">详情' + _AG_DETAIL_CHEVRON + '</button>') +
    '</div>' +
  '</article>';
}





function _agDrawer() {
  if (!_agOpen || !_agData) return '';
  const { rid, key } = _agParse(_agOpen);
  const m = _agMachines().find(x => (x.runnerId || '') === rid);
  const a = m && (m.agents || []).find(x => x.key === key);
  if (!a) return '';
  const status = _agPresentation(a, _agOpen), s = status.state;
  const displayName = _agCopy(a, 'name', a.name || a.key);
  const bot = window.AgentBrand
    ? AgentBrand.html(a, { className: 'ag-agent-brand', title: displayName + ' 底座' })
    : '<span class="ag-ico">' + _AG_ICON + '</span>';
  return '<div class="ag-drawer-mask" data-adrawer-x="1"></div>' +
    '<aside class="ag-drawer" role="dialog" aria-modal="true" aria-label="' + esc(displayName) + ' 详情">' +
      '<header class="ag-drawer-head">' + bot +
        '<div class="ag-drawer-tt"><b' + (a.name ? ' data-user-content' : '') + '>' +
          esc(displayName) + '</b>' +
          (a.version ? '<span class="ag-ver">' + esc(typeof AgentBrand !== 'undefined' ? AgentBrand.version(a) : a.version) + (a.bundled ? ' · 内置' : '') + '</span>' : '') +
          '<span class="cfg-state is-' + status.tone + '">' + status.label + '</span></div>' +
        '<button class="btn-mini ag-drawer-x" data-adrawer-x="1" aria-label="关闭详情">✕</button>' +
      '</header>' +
      '<div class="ag-drawer-sub">装在 <span data-user-content>' + esc(_agMachineIdentity(m)) + '</span></div>' +
      '<div class="ag-drawer-body">' + _agBodyHtml(a, s, _agOpen) + '</div>' +
    '</aside>';
}

function _agDrawerSync() {
  let wrap = document.getElementById('agDrawerWrap');
  const html = _agDrawer();
  /*
   * Notify the separate pet-overlay window when opening/closing the drawer; CSS z-index
   * cannot move its overlapping navigation rail.
   */
  const open = !!html;
  if (open !== _agDrawerShown) {
    _agDrawerShown = open;
    try { if (window.soduWorkAPI && soduWorkAPI.broadcast) soduWorkAPI.broadcast('ag-drawer', open); }
    catch (e) { /* Skip the bridge in single-window mode. */ }
  }
  if (!html) { if (wrap) wrap.remove(); return; }
  const still = !!wrap;               /* Polling an open drawer must not replay its entrance animation. */
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'agDrawerWrap';
    document.body.appendChild(wrap);
  }
  wrap.innerHTML = html;
  _agTranslate(wrap);
  if (still) wrap.classList.add('is-still');
}
let _agDrawerShown = false;

/* Select the model for this agent.
   Offer the selector only for agents that use the shared model service. Codex
   use their own accounts and models; explain this instead of showing an ineffective selector,
   consistent with the milestone view. */
function _agChoiceValue(row) {
  return row.providerId ? JSON.stringify([row.providerId, row.name]) : row.name;
}

function _agModelHtml(a) {
  if (!a.modelPick) {
    return '<div class="ag-model is-own"><span class="ag-model-cap">模型</span>' +
      '<span class="ag-model-own">' + esc(_agTx(_agModelSource(a))) + '</span></div>';
  }
  const availableModels = (_agData && _agData.models) || [];
  // This panel manages the current device. Local defaults never enter Hub settings.
  const list = a.managedProvider ? (_agData?.completionsModels || []) : availableModels;
  const localHint = availableModels.some(model => model.localOnly === true || String(model.name || '').startsWith('local:'))
    ? '<span class="ag-model-own">本地默认模型仅保存在当前设备，供本机执行使用</span>' : '';
  if (!list.length && !a.modelGone && !a.model) {
    return '<div class="ag-model is-none"><span class="ag-model-cap">模型</span>' +
      (a.managedProvider ? '<span class="ag-model-own">请在「我的模型」添加 OpenAI Chat Completions 兼容服务</span>'
        : localHint || '<span class="ag-model-own">还没有能用的模型，先去「我的模型」配一把 key</span>') + '</div>';
  }
  const fallback = a.modelEffective || '';
  const saved = a.modelAutomatic ? fallback : a.model || '';
  const candidates = list.filter(row => row.name === saved && (!a.modelProviderId || a.modelProviderId === row.providerId));
  const ambiguous = !a.modelAutomatic && candidates.length > 1;
  const choice = !ambiguous && !a.modelGone ? candidates[0] : null;
  const cur = choice ? _agChoiceValue(choice) : saved && list.some(row => _agChoiceValue(row) === saved)
    ? JSON.stringify([null, saved]) : saved;
  const fallbackLabel = choice?.name === fallback ? choice.label || fallback : fallback;
  return '<div class="ag-model' + (a.modelGone ? ' is-bad' : '') + '">' +
    '<span class="ag-model-cap">模型</span>' +
    '<select class="ag-model-sel" data-amodel="' + esc(a.key) + '" data-amodel-value="' + esc(cur) + '">' +
      '<option value=""' + (cur ? '' : ' selected') + '>跟这台 SoduWork 的默认' +
        (fallback && !cur ? '（' + esc(fallbackLabel) + '）' : '') + '</option>' +
      list.map(m => '<option value="' + esc(_agChoiceValue(m)) + '"' +
        (_agChoiceValue(m) === cur ? ' selected' : '') + '>' + esc(m.label || m.name) +
        ' · ' + esc(_agTx(m.localOnly || String(m.name || '').startsWith('local:') ? '本机模型' : m.own ? '账号添加的模型' : '企业模型')) +
        (m.provider ? ' · ' + esc(_agTx(m.provider)) : '') +
        (m.providerKind === 'anthropic' ? ' · Anthropic' : '') +
        (m.keyFrom === 'mine' ? ' · 走我的额度' : '') + '</option>').join('') +
      /*
       * Keep unavailable selected models visible and labeled rather than silently reverting the
       * user's choice.
       */
      (saved && !choice ? '<option value="' + esc(cur) + '" selected disabled>' +
        (ambiguous ? esc(saved) + ' · ' + esc(_agTx('请选择模型服务商')) :
          a.localModelDefault ? '原本地模型已删除或不可用' : esc(saved) + '（已不可用）') + '</option>' : '') +
    '</select>' + localHint +
    (list.some(m => m.providerKind === 'anthropic')
      ? '<span class="ag-model-warn" role="note">企业模型对话通道只支持 OpenAI 兼容协议；列表中的 Anthropic 模型需使用支持其协议的 Agent。</span>' : '') +
    (a.modelGone
      ? '<span class="ag-model-warn">' + (a.localModelDefault || a.modelProviderId || a.managedProvider
        ? '请主动选择可用模型后再执行，不会自动切换模型'
        : '这个模型现在用不了，派活会退回默认' + (fallback ? '（' + esc(fallback) + '）' : '')) + '</span>'
      : '') +
  '</div>';
}

function _agUninstallConfirmation(a, ak, externalSetup) {
  if (_agConfirm !== ak || !_agCanUninstall(a)) return '';
  return '<div class="sch-confirm"><div>确定卸载 SoduWork 管理的 ' + esc(a.name) + ' 副本？' +
    '<i>' + (externalSetup ? '将移除 SoduWork 管理的副本。此执行机目前无法一键重装。'
      : '使用此副本的任务可能会中断。其他渠道安装的程序会保留。') + '</i></div>' +
    '<div class="sch-c-ops">' +
    '<button class="btn-mini" data-acancel="1">算了</button>' +
    '<button class="btn-mini danger-solid" data-adoun="' + esc(ak) + '">确定卸载</button>' +
    '</div></div>';
}

function _agInterpreterHtml(agent) {
  const env = agent.dependencyEnvironment;
  if (env?.scope !== 'agent' || !env.installedVersion || !['node', 'python'].includes(env.runtime)) return '';
  const name = env.runtime === 'node' ? 'Node.js' : 'Python';
  const target = env.version && env.version !== env.installedVersion && _agCanUpdate(agent)
    ? ' → ' + esc(env.version) : '';
  return '<div class="ag-cfg"><b>' + esc(_agTx('独立运行时')) + '</b><span translate="no">' +
    name + ' ' + esc(env.installedVersion) + target + '</span></div>';
}

function _agBodyHtml(a, s, ak) {
  ak = ak || a.key;
  const status = _agPresentation(a, ak);
  s = status.state;
  const job = _agJobs[ak];
  const busy = !!(job && job.state === 'running');
  const p = status.probe;
  const bundled = !!a.bundled;
  const dis = busy ? ' disabled' : '';
  if (a.cleanupOnly === true) {
    return '<div class="ag-row-b"><p>' + esc(status.reason) + '</p>' +
      (_agConfirm === ak ? _agUninstallConfirmation(a, ak, true) : _agCanUninstall(a)
        ? '<button class="btn-mini danger" data-aunin="' + esc(ak) + '"' + dis + '>卸载受管副本</button>' : '') +
      (job?.action === 'uninstall' ? _agJobHtml(job) : '') + '</div>';
  }
  const externalSetup = a.installer === 'manual' || a.installSupported === false;
  const cliConfig = a.cliModelConfig || a.configurationRequirement === 'gateway';
  const accountGuide = /^https:\/\//i.test(a.accountGuide || '') ? a.accountGuide : '';
  const setupCommand = a.accountSetup?.command;
  const terminalSetup = status.installed && (!a.modelPick || a.vendorModels) && (setupCommand || accountGuide);
  const cliOnly = a.setupCommandKind === 'cli' || a.configurationRequirement === 'gateway';
  const accountConfig = !cliOnly && (a.loginAvailable || (!a.modelPick || a.vendorModels) &&
    (terminalSetup || !cliConfig && (a.vendorModels || a.modelPick === false)));
  const sharesCliGuide = terminalSetup && a.accountHow === a.configHow;
  const upgrade = status.installed && !bundled && a.key !== 'pi' ? _agCanUpdate(a)
    ? '<button class="btn-mini" data-aupdate="' + esc(ak) + '"' + dis + '>升级底座</button>'
    : '<button class="btn-mini" data-aconfigure="' + esc(ak) + '" data-config-mode="upgradeGuide"' + dis + '>查看升级方式</button>' : '';
  const uninstall = _agCanUninstall(a)
    ? '<button class="btn-mini danger" data-aunin="' + esc(ak) + '"' + dis + '>卸载</button>' : '';
  const why = status.reason;
  const warn = _agMessage(a.warnMessage || a.warn, '');
  return '<div class="ag-row-b" id="ag-body-' + esc(ak) + '" role="region">' +
    '<div class="cfg-result is-' + status.tone + '"><span class="cfg-result-dot"></span>' +
      '<div><b>' + status.label + '</b>' + (sharesCliGuide && why === _agTx(a.accountHow) ? '' :
        '<span>' + esc(why) + '</span>') + '</div></div>' +
    (status.missingAdapter && a.desktopAppDetected !== true ? '<div class="ag-note">' +
      esc(_agTx('如果你已安装 DeepSeek Harness App，还需安装命令行适配器，SoduWork 才能调用它。')) + '</div>' : '') +
    (status.issue && status.issue !== why ? '<div class="ag-note">' + esc(status.issue) + '</div>' : '') +
    (warn && !status.installed && warn !== why && warn !== status.issue ? '<div class="ag-note">' + esc(warn) + '</div>' : '') +
    /* Group model settings with configuration instructions in the drawer. */
    _agModelHtml(a) +
    (status.installed && s !== 'runnerUpdate' && (a.modelPick || accountConfig || cliConfig) ? '<div class="ag-ops">' +
      (a.modelPick ? '<button class="btn-mini" data-aconfigure="' + esc(ak) + '" data-config-mode="model"' + dis + '>引导配置模型</button>' +
        '<button class="btn-mini" data-aaddmodel' + dis + '>我的模型</button>' : '') +
      (accountConfig ? '<button class="btn-mini" data-aconfigure="' + esc(ak) + '" data-config-mode="account"' + dis + '>引导配置厂商账号</button>' : '') +
      (cliConfig ? '<button class="btn-mini" data-aconfigure="' + esc(ak) + '" data-config-mode="cli"' + dis + '>引导配置 CLI</button>' : '') + '</div>' : '') +
    /* Keep installation facts separate from the latest real execution result. */
    (p.at ? '<div class="ag-probe is-' + (status.probeCurrent ? (p.ok ? 'ok' : 'bad') : 'ing') + '">' +
        '<span class="ag-p-t">' + (status.probeCurrent ? (p.ok ? '测通了' : '没通')
          : p.ok === true ? '上次测试通过' : p.ok === false ? '上次测试失败' : '历史测试') + '</span>' +
        '<span class="ag-p-d">' + esc(p.detail || '') + '</span>' +
        '<span class="ag-p-when">' + esc(_agProbeTime(p.at)) + '</span>' +
      '</div>' +
      (status.probeCurrent && (p.steps || []).length
        ? '<div class="ag-steps">' + p.steps.map(st =>
            '<div class="ag-step is-' + (st.ok ? 'ok' : 'bad') + '"><em>' +
            (st.ok ? '✓' : '✕') + '</em><span>' + esc(_agTx(st.name)) + '：' +
            esc(_agTx(st.detail || '')) + '</span></div>').join('') + '</div>'
        : '')
      : '') +
    (!sharesCliGuide && a.configHow && (a.configHow !== a.installHow || (!externalSetup && status.installed))
      ? '<div class="ag-cfg" data-cli-config tabindex="-1"><b>配置方式</b><span>' + esc(_agTx(a.configHow)) + '</span></div>' : '') +
    (terminalSetup
      ? '<div class="ag-cfg" data-account-setup' + (sharesCliGuide ? ' data-cli-config' : '') + ' tabindex="-1"><b>' +
        (cliOnly ? 'CLI 配置' : '官方账号授权') + '</b><span>' + esc(_agTx(setupCommand
          ? a.accountHow || '在所选执行机的终端运行以下命令，并按 CLI 提示完成配置。'
          : '打开官方配置说明，在所选执行机完成配置。更新 Runner 后可复制此执行机的专用命令。')) + '</span>' +
        (setupCommand ? '<small translate="no">' + esc(a.accountSetup.shell) + '</small><pre class="ag-log" translate="no">' +
          esc(setupCommand) + '</pre><button class="btn-mini" data-acopycmd><em>复制</em></button>' : '') +
        (accountGuide ? '<button class="btn-mini" data-aguide="' + esc(accountGuide) + '">官方配置说明</button>' : '') + '</div>' : '') +
    (a.key === 'codex' && a.loginAvailable === true
      ? '<div class="ag-cfg"><b>Codex 账号</b><span>优先使用这台机器已有的 Codex 登录；未登录时再由官方页面完成授权。</span>' +
        '<button class="btn-mini" data-alogin="' + esc(ak) + '"' + dis + '>连接 Codex</button></div>' : '') +
    _agInterpreterHtml(a) +
    (bundled ? '<div class="ag-cfg"><b>随 SoduWork 内置</b><span>' +
      ('安装包已包含 ' + esc(a.name || a.key) +
          '；升级 SoduWork 时会一起升级，不需要单独安装、更新或卸载。') + '</span></div>' : '') +
    /* Continue directly from an installation or repair to its first execution test. */
    (status.canProbe ? '<div class="ag-ops">' + _agProbeButton(ak) + '</div>' : '') +
    (externalSetup ? '<div class="ag-cfg"><b>' + _agTx(status.guideLabel) + '</b>' +
      (a.installHow ? '<span>' + esc(_agTx(a.installHow)) + '</span>' : '') +
      (/^https:\/\//i.test(a.source || '') ? '<button class="btn-mini" data-aguide="' +
        esc(a.source) + '">' + esc(a.source) + '</button>' : '') +
      '<button class="btn-mini" data-arefresh' + dis + '>重新探测</button>' + upgrade + uninstall + '</div>'
    : bundled ? '<div class="ag-ops"><button class="btn-mini" data-acheck="' + esc(ak) + '"' + dis + '>检查内置组件</button></div>'
    : (a.installHow && !status.installed ? '<div class="ag-cfg"><b>' + _agTx('安装说明') +
      '</b><span>' + esc(_agTx(a.installHow)) + '</span></div>' : '') + '<div class="ag-ops">' +
      (status.installed || s === 'broken'
        ? '<button class="btn-mini" data-acheck="' + esc(ak) + '"' + dis + '>检查版本</button>' +
          (s === 'broken' ? '<button class="btn-mini" data-ainstall="' + esc(ak) + '"' + dis + '>' + status.primaryLabel + '</button>' :
            upgrade) +
          (uninstall ? '<span class="ag-spacer"></span>' + uninstall : '')
        : a.key === 'codex' && status.primaryAction === 'refresh'
          ? '<button class="btn-mini primary" data-arefresh' + dis + '>' + status.primaryLabel + '</button>'
          : '<button class="btn-mini primary" data-ainstall="' + esc(ak) + '"' + dis + '>' + status.primaryLabel + '</button>' +
            '<button class="btn-mini" data-acheck="' + esc(ak) + '"' + dis + '>看看是哪一版</button>') +
      '</div>') +
    /*
     * Confirm uninstallation inline with its consequences rather than window.confirm.
     */
    _agUninstallConfirmation(a, ak, externalSetup) +
    (job ? _agJobHtml(job, bundled ? why : '') : '') +
    /* Place diagnostic paths and configuration files at the bottom. */
    '<details class="cfg-details"><summary>安装与配置信息</summary>' +
      '<div class="ag-facts">' +
        (a.bin ? '<span><em>可执行文件</em>' + esc(a.bin) + '</span>' : '') +
        (a.entry ? '<span><em>程序入口</em>' + esc(a.entry) + '</span>' : '') +
        (a.source
          ? '<span><em>程序来源</em>' + esc(a.source) + '</span>'
          : (a.pkg ? '<span><em>npm 包</em>' + esc(a.pkg) + '</span>' : '')) +
        (a.configPath
          ? '<span><em>配置文件</em>' + esc(a.configPath) +
            (a.configReady ? '' : '（测一次后自动创建）') + '</span>'
          : '') +
      '</div>' +
    '</details>' +
  '</div>';
}

function _agJobHtml(job, shownReason = '') {
  if (['login', 'login-reuse', 'login-isolated'].includes(job.action)) return '<div class="ag-cfg"><b>Codex 账号</b><span>请在授权窗口中查看登录进度。</span></div>';
  const running = job.state === 'running';
  const title = { install: '正在安装', repair: '正在修复安装', update: '正在安装', uninstall: '正在卸载',
                  check: '正在查版本', probe: '正在测', login: '等待官方登录授权' }[job.action] || '正在跑';
  const failed = { install: '安装未完成', repair: '修复未完成', update: '更新未完成', uninstall: '卸载未完成',
    check: '版本检查未完成', probe: '实际测试未通过', login: '登录未完成' }[job.action] || '操作未完成';
  const runningHint = job.action === 'login'
    ? '请按下方官方地址与设备码完成登录。此操作不启动模型对话。'
    : '这一步可能要几十秒，日志在下面滚';
  /* Log lines live inside <pre data-alog>, which the DOM adapter deliberately
   * leaves alone; translate each line here instead. The head-model filter in
   * _agPoll still matches the original Chinese prefix on raw j.lines. */
  const detail = _agTx(job.detail || (running ? runningHint : ''));
  const lines = (job.lines || []).slice(-40).map(l => esc(_agTx(l))).join('\n');
  return '<div class="ag-job">' +
    '<div class="ag-job-h">' +
      (running ? '<span class="ag-spin"></span>' : '') +
      '<b>' + (running ? _agTx(title) + '…' : _agTx(job.state === 'lost' ? '作业记录已失效' : job.ok ? '完成' : failed)) + '</b>' +
      '<span>' + esc(detail === shownReason ? '' : detail) + '</span>' +
      (job.state === 'lost' ? '<button class="btn-mini" data-arefresh>重新探测</button>' : '') +
      (running ? '' : '<button class="ag-job-t btn-mini" data-aclose="' + esc(job.key) + '">收起</button>') +
    '</div>' +
    '<pre class="ag-log" data-alog="' + esc(job.key) + '">' + lines + '</pre>' +
  '</div>';
}

function _agProbeTime(sec) {
  const date = new Date(Number(sec) * 1000);
  if (!Number.isFinite(date.getTime())) return '';
  const options = { dateStyle: 'short', timeStyle: 'medium' };
  return window.SoduWorkI18n?.formatDate?.(date, options) || date.toLocaleString(undefined, options);
}

function _agAgo(sec) {
  const d = Date.now() / 1000 - Number(sec || 0);
  if (!sec || d < 0) return '';
  if (d < 60) return _agTx('刚刚');
  if (d < 3600) return _agTx(Math.floor(d / 60) + ' 分钟前');
  if (d < 86400) return _agTx(Math.floor(d / 3600) + ' 小时前');
  return _agTx(Math.floor(d / 86400) + ' 天前');
}

function _agBind(box) {
  box.querySelectorAll('[data-atoggle]').forEach(el => el.addEventListener('click', () => {
    const k = el.getAttribute('data-atoggle');
    _agOpen = (_agOpen === k) ? '' : k;      /* Expand only one item at a time. */
    _agConfirm = '';
    _agRender();
  }));
  /* Close via backdrop or close button; Escape is handled by the panel-level listener. */
  box.querySelectorAll('[data-adrawer-x]').forEach(el => el.addEventListener('click', () => {
    _agOpen = ''; _agConfirm = '';
    _agRender();
  }));
  /*
   * Save model selection immediately and disable the selector until completion to prevent
   * out-of-order updates.
   */
  box.querySelectorAll('[data-amodel]').forEach(el => el.addEventListener('change', async () => {
    const scope = _agScopeEpoch;
    const key = el.getAttribute('data-amodel');
    const val = el.value || '';
    const before = el.getAttribute('data-amodel-value') || '';
    el.disabled = true;
    try {
      const choice = (_agData?.models || []).find(row => _agChoiceValue(row) === val);
      await SoduWorkAPI.setAgentModel(key, choice?.name || val, choice?.providerId);
      if (scope !== _agScopeEpoch) return;
      try { window.soduWorkAPI?.broadcast?.('models'); } catch (_) {}
      const hit = (_agData?.agents || []).find(x => x.key === key);
      for (const ak of _agProbeResults.keys()) {
        if (_agParse(ak).key === key) _agProbeResults.delete(ak);
      }
      Object.keys(_agJobs).forEach(ak => {
        const job = _agJobs[ak];
        if (_agParse(ak).key === key && job.action === 'probe' && job.state === 'done') job.context = '';
      });
      if (hit) { hit.model = choice?.name || val; hit.modelProviderId = choice?.providerId || ''; hit.modelGone = false; }
      if (typeof petSay === 'function') {
        const label = [choice?.label || choice?.name || val, choice?.provider].filter(Boolean).join(' · ');
        petSay(val ? ('好，' + ((hit && hit.name) || key) + ' 以后用 ' + label)
          : (((hit && hit.name) || key) + ' 改回跟默认模型走'));
      }
      await _agLoad(true);                 /* Recheck readiness after a model change. */
    } catch (e) {
      if (scope !== _agScopeEpoch) return;
      el.value = before;                   /* Restore the saved selection if persistence fails. */
      el.disabled = false;
      if (typeof petSay === 'function') {
        petSay(typeof _humanErr === 'function' ? _humanErr(e, '模型没存上') : '模型没存上');
      }
      if (e?.code === 'LOCAL_AGENT_MODEL_CONFLICT') await _agLoad(true);
    }
  }));
  box.querySelectorAll('[data-ainstall]').forEach(el => el.addEventListener('click',
    () => _agRun(el.getAttribute('data-ainstall'), 'install')));
  box.querySelectorAll('[data-aupdate]').forEach(el => el.addEventListener('click',
    () => _agRun(el.getAttribute('data-aupdate'), 'update')));
  box.querySelectorAll('[data-aconfigure]').forEach(el => el.addEventListener('click',
    () => _agRun(el.getAttribute('data-aconfigure'), el.getAttribute('data-config-mode'))));
  box.querySelectorAll('[data-aaddmodel]').forEach(el => el.addEventListener('click',
    () => window.openModelsEntry?.()));
  box.querySelectorAll('[data-acheck]').forEach(el => el.addEventListener('click',
    () => _agRun(el.getAttribute('data-acheck'), 'check')));
  box.querySelectorAll('[data-aprobe]').forEach(el => el.addEventListener('click',
    () => _agRun(el.getAttribute('data-aprobe'), 'probe')));
  box.querySelectorAll('[data-alogin]').forEach(el => el.addEventListener('click',
    () => _agRun(el.getAttribute('data-alogin'), 'login')));
  box.querySelectorAll('[data-arefresh]').forEach(el => el.addEventListener('click', () => _agLoad(true)));
  box.querySelectorAll('[data-acopycmd]').forEach(el => el.addEventListener('click', () =>
    _rnCopy(el.parentElement.querySelector('pre').textContent, el)));
  box.querySelectorAll('[data-aguide]').forEach(el => el.addEventListener('click', () => {
    const url = el.getAttribute('data-aguide');
    if (/^https:\/\//i.test(url)) void window.soduWorkAPI?.openExternal?.(url);
  }));
  box.querySelectorAll('[data-aunin]').forEach(el => el.addEventListener('click', () => {
    _agConfirm = el.getAttribute('data-aunin');
    _agOpen = _agConfirm;
    _agRender();
  }));
  box.querySelectorAll('[data-acancel]').forEach(el => el.addEventListener('click', () => {
    _agConfirm = '';
    _agRender();
  }));
  box.querySelectorAll('[data-adoun]').forEach(el => el.addEventListener('click', () => {
    const k = el.getAttribute('data-adoun');
    _agConfirm = '';
    _agRun(k, 'uninstall');
  }));
  box.querySelectorAll('[data-aclose]').forEach(el => el.addEventListener('click', () => {
    delete _agJobs[el.getAttribute('data-aclose')];
    _agRender();
  }));
  /* Follow the latest job-log lines while execution is active. */
  box.querySelectorAll('[data-alog]').forEach(el => { el.scrollTop = el.scrollHeight; });
}

/*
 * ak combines runnerId and runtime key, with a legacy single-host form. Always pass
 * runnerId for machine-specific install/remove/test actions.
 */
function _agParse(ak) {
  const i = String(ak || '').indexOf('~');
  return i < 0 ? { rid: '', key: String(ak || '') }
    : { rid: ak.slice(0, i), key: ak.slice(i + 1) };
}

const _AG_GUIDED = {
  install: '请用底座安装工具在「{runner}」（执行机 ID：{runnerId}）安装 {agent}（底座 ID：{agentKey}）。请先检查运行环境，安装后带我完成配置和测试。',
  repair: '请在「{runner}」（执行机 ID：{runnerId}）修复 {agent}（底座 ID：{agentKey}）的安装。请先检查故障，再用底座工具修复并验证。',
  update: '请在「{runner}」（执行机 ID：{runnerId}）升级 {agent}（底座 ID：{agentKey}）的受管副本。请检查当前版本，使用底座工具升级，并核对升级后的版本和运行状态。',
  upgradeGuide: '请在「{runner}」（执行机 ID：{runnerId}）检查 {agent}（底座 ID：{agentKey}）的版本和安装来源。请说明如何通过原安装渠道升级，保留其他底座和现有配置。',
  model: '请帮我配置「{runner}」（执行机 ID：{runnerId}）上 {agent}（底座 ID：{agentKey}）的模型。请先检查底座，列出兼容的企业模型和我添加的模型，等我选定后再应用。',
  account: '请引导我配置「{runner}」（执行机 ID：{runnerId}）上 {agent}（底座 ID：{agentKey}）的厂商账号。请先检查底座，通过官方授权入口完成本人登录，再核对账号状态与可用模型。',
  cli: '请引导我配置「{runner}」（执行机 ID：{runnerId}）上 {agent}（底座 ID：{agentKey}）的 CLI。请先检查底座，再根据该 CLI 支持的账号、网关或自有模型配置方式，引导我完成设置。',
};

function _agOpenGuided(action, agent, machine) {
  if (!machine.runnerId || typeof window.openCreateEntry !== 'function') {
    window.petSay?.(_agTx('无法打开配置对话，请重新探测执行机后重试。'));
    return;
  }
  const target = {runner: machine.label || machine.runnerId, runnerId: machine.runnerId,
    agent: agent.name || agent.key, agentKey: agent.key};
  const request = _agTx(_AG_GUIDED[action]).replace(/\{(runner|runnerId|agent|agentKey)\}/g, (_, field) => target[field]);
  const prefill = request + '\n' + _agTx('遇到前置条件时请说明原因。如需选模型或授权，请用 configure 打开配置界面。密码和密钥由我在可信界面填写。');
  closeAgentsPanel();
  window.openCreateEntry({ tab: 'chat', newSession: true, adapterId: 'pi', prefill });
}

async function _agRun(ak, action) {
  _agEnsureScope();
  if (!ak) return;
  const { rid, key } = _agParse(ak);
  const scope = _agScopeEpoch;
  const ownerScope = _agScope;
  const machine = _agMachines().find(m => (m.runnerId || '') === rid);
  const agent = (machine?.agents || []).find(a => a.key === key);
  if (!agent) return;
  if (agent.cleanupOnly === true && action !== 'uninstall') return;
  if ((agent.installer === 'manual' || agent.installSupported === false) &&
      ['install', 'update', 'repair', 'check'].includes(action)) return;
  if (action === 'uninstall' && !_agCanUninstall(agent)) return;
  if (_agJobs[ak]?.state === 'running') return;
  if (Object.hasOwn(_AG_GUIDED, action)) {
    const status = _agPresentation(agent, ak);
    if (agent.bundled && ['install', 'repair', 'update'].includes(action)) return;
    if (action === 'install' && status.state === 'broken') action = 'repair';
    if (action === 'install' && status.installed) action = 'update';
    if (action === 'update' && (!status.installed || !_agCanUpdate(agent))) return;
    if (action === 'upgradeGuide' && (!status.installed || _agCanUpdate(agent) || agent.bundled || key === 'pi')) return;
    if (action === 'repair' && status.state !== 'broken') return;
    if (['model', 'account', 'cli'].includes(action) && (!status.installed || status.state === 'runnerUpdate')) return;
    if (action === 'model' && !agent.modelPick) return;
    if (action === 'account' && (agent.setupCommandKind === 'cli' || agent.configurationRequirement === 'gateway' ||
        !(agent.loginAvailable || (!agent.modelPick || agent.vendorModels) &&
          (agent.accountSetup?.command || agent.accountGuide || agent.vendorModels || agent.modelPick === false)))) return;
    if (action === 'cli' && !(agent.cliModelConfig || agent.configurationRequirement === 'gateway')) return;
    return _agOpenGuided(action, agent, machine);
  }
  if (action === 'login' || (action === 'probe' && key === 'codex' && agent?.auth === 'unauthed')) {
    if (key !== 'codex' || agent?.loginAvailable !== true) return;
    if (!window.CodexAuthDialog) { if (typeof petSay === 'function') petSay('登录窗口未加载，请更新 SoduWork 后重试。'); return; }
    const machine = _agMachines().find(m => (m.runnerId || '') === rid);
    return window.CodexAuthDialog.open({ runnerId: rid, machine: _agMachineIdentity(machine),
      onDone: () => { if (scope === _agScopeEpoch) void _agLoad(true); },
      onProbe: async () => {
        if (scope !== _agScopeEpoch) return;
        await _agLoad(true);
        if (scope === _agScopeEpoch) await _agRun(ak, 'probe');
      } });
  }
  if (action === 'probe' && agent && !_agPresentation(agent, ak).canProbe) return;
  if (action !== 'check') _agProbeResults.delete(ak);
  _agOpen = ak;                                   /* Keep the selected agent drawer open. */
  const job = _agJobs[ak] = { key: ak, action: action, state: 'running', lines: [], detail: '',
    scope, startedAt: Date.now(), context: agent ? _agProbeContext(agent) : '' };
  _agRender();
  try {
    const r = action === 'probe'
      ? await SoduWorkAPI.agentProbe(key, '', rid)
      : await SoduWorkAPI.agentInstall(key, action === 'repair' ? 'update' : action, rid);
    if (scope !== _agScopeEpoch || ownerScope !== _agOwnerScope() || _agJobs[ak] !== job) return;
    if (action === 'probe' && r?.localOnly && r.probeKind === 'agent-execution') {
      // A private probe returns directly without the job poller's refresh.
      // Validate against the new inventory even when the Agent tab is hidden.
      const seq = ++_agInventorySeq;
      const context = r.probeAgent?.key === key && _agProbeContext(r.probeAgent);
      const fresh = context && await SoduWorkAPI.localAgentSetup().catch(() => null);
      if (scope !== _agScopeEpoch || ownerScope !== _agOwnerScope() || _agJobs[ak] !== job) return;
      if (fresh) _agApplyInventory(fresh, seq);
      if (!fresh || !_agMatchesProbe(fresh, ak, context) ||
          (seq < _agAppliedInventory && !_agMatchesProbe(_agData, ak, context))) {
        job.state = 'lost';
        _agRender();
        return;
      }
      job.context = context;
    } else if (action === 'probe' && r?.probeAgent?.key === key) {
      const context = _agProbeContext(r.probeAgent);
      const changed = context !== job.context;
      job.context = context;
      if (changed) {
        await _agLoad(true);
        if (scope !== _agScopeEpoch || ownerScope !== _agOwnerScope() || _agJobs[ak] !== job) return;
      }
    } else if (action === 'probe' && (r?.localOnly || r?.fellBackFrom)) {
      // Do not attribute a changed or unverified selection to the displayed model.
      job.context = '';
    }
    if (action === 'probe' && r?.localOnly && ['model-connectivity', 'agent-execution'].includes(r.probeKind)) {
      // Connectivity is useful evidence, but it is not an Agent execution probe.
      Object.assign(job, { state: 'done', ok: r.ok === true, detail: r.detail || '本地模型连接测试未完成',
        probeKind: r.probeKind, finishedAt: Date.now(), context: r.probeKind === 'agent-execution' ? job.context : '' });
      if (r.probeKind === 'agent-execution') _agProbeResults.set(ak, { ...job, lines: [] });
      _agRender();
      return;
    }
    if (!r || !r.jobId) throw new Error('后端没给作业号');
    _agJobs[ak].jobId = r.jobId;
    if (action === 'probe' && r.model) {
      _agJobs[ak].lines.push('用的模型：' + r.model +
        (r.keyFrom === 'mine' ? '（走我自己的额度）' : '（走公司那把）'));
      /*
       * Disclose fallback when the requested model is unavailable so a successful probe is not
       * attributed to the wrong model.
       */
      if (r.fellBackFrom) {
        _agJobs[ak].lines.push('⚠ 你指定的「' + r.fellBackFrom + '」现在用不了，这一轮退回了默认模型');
      }
    }
    _agPoll();
  } catch (e) {
    if (scope !== _agScopeEpoch || ownerScope !== _agOwnerScope() || _agJobs[ak] !== job) return;
    _agJobs[ak] = { key: ak, action: action, state: 'done', ok: false, lines: [],
                     detail: (typeof _humanErr === 'function' ? _humanErr(e, '没发起来') : '没发起来') };
    _agRender();
  }
}

/* Use one timer to poll all active jobs. */
function _agPoll() {
  if (_agTimer) return;
  let polling = false;
  const timer = _agTimer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
    const scope = _agScopeEpoch;
    const ownerScope = _agOwnerScope();
    const live = Object.values(_agJobs).filter(j => j.state === 'running' && j.jobId);
    if (!live.length) { clearInterval(_agTimer); _agTimer = null; return; }
    let changed = false, finished = false;
    for (const j of live) {
      let g = null;
      try { g = await SoduWorkAPI.agentJob(j.jobId); }
      catch (e) { if (e.status === 410) g = { state: 'lost' }; }
      if (scope !== _agScopeEpoch || ownerScope !== _agOwnerScope() || _agTimer !== timer) return;
      if (_agJobs[j.key] !== j) continue;
      if (!g) continue;
      if (g.state === 'lost') {
        Object.assign(j, { state: 'lost', detail: '请重新探测此执行机，确认当前安装状态。' });
        changed = true; finished = true;
        continue;
      }
      const before = (j.lines || []).length;
      /* Preserve the initial effective-model log entry and append backend logs after it. */
      const head = j.lines.filter(l => l.indexOf('用的模型：') === 0);
      j.lines = head.concat(g.lines || []);
      if (j.lines.length !== before) changed = true;
      if (g.state === 'done') {
        j.state = 'done'; j.ok = g.ok; j.detail = g.detail || '';
        j.finishedAt = Date.now();
        if (Number.isFinite(g.startedAt) && g.startedAt > 0) j.runnerStartedAt = g.startedAt * 1000;
        if (Number.isFinite(g.endedAt) && g.endedAt > 0) j.runnerFinishedAt = g.endedAt * 1000;
        if (j.action === 'probe') _agProbeResults.set(j.key, { ...j, lines: [] });
        changed = true; finished = true;
      }
    }
    if (finished) {
      /* Re-probe after installation or testing to replace stale availability results. */
      try { window.soduWorkAPI?.broadcast?.('agent-runtimes-changed'); } catch (_) {}
      if (_agView === 'agents' && document.getElementById('agPanel')?.classList.contains('show')) {
        _agRender();
        await _agLoad(true, null, true);
      } else {
        // A probe started before completion cannot represent the new installation.
        _agFlights.agents = null;
        _agLoaded.agents = false;
      }
    } else if (changed && document.getElementById('agPanel')?.classList.contains('show')) {
      _agRender();
    }
    } finally { polling = false; }
  }, 900);
}
