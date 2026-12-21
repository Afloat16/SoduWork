'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const sources = [
  '节点健康与接单状态', '定位执行机', '检测连接', '暂不接单', '重命名执行机', '执行机名称', '排队',
  '同步用于本机及其 Agent，留空恢复默认名称。',
  '独立运行时',
  '安装说明', '支持企业模型', '仅厂商账号模型', '请更新执行机以使用企业模型', 'CLI 自行配置模型',
  '厂商账号模型与企业模型', '企业模型待配置', '登录厂商 CLI 后，可在本机对话中选择账号模型。在此选择企业模型可测试企业连接。',
  '引导配置模型', '引导配置 CLI', '引导配置厂商账号', '升级底座', '请选择模型服务商',
  '支持企业模型和自添加模型', '厂商账号模型与企业模型，也可选自添加模型',
  '请在「{runner}」（执行机 ID：{runnerId}）升级 {agent}（底座 ID：{agentKey}）的受管副本。请检查当前版本，使用底座工具升级，并核对升级后的版本和运行状态。',
  '请在「{runner}」（执行机 ID：{runnerId}）修复 {agent}（底座 ID：{agentKey}）的安装。请先检查故障，再用底座工具修复并验证。',
  '请帮我配置「{runner}」（执行机 ID：{runnerId}）上 {agent}（底座 ID：{agentKey}）的模型。请先检查底座，列出兼容的企业模型和我添加的模型，等我选定后再应用。',
  '请引导我配置「{runner}」（执行机 ID：{runnerId}）上 {agent}（底座 ID：{agentKey}）的厂商账号。请先检查底座，通过官方授权入口完成本人登录，再核对账号状态与可用模型。',
  '请引导我配置「{runner}」（执行机 ID：{runnerId}）上 {agent}（底座 ID：{agentKey}）的 CLI。请先检查底座，再根据该 CLI 支持的账号、网关或自有模型配置方式，引导我完成设置。',
  '尚未配置 SoduWork 模型。需要企业模型的底座可在「我的模型」中配置。',
  '请用底座安装工具在「{runner}」（执行机 ID：{runnerId}）安装 {agent}（底座 ID：{agentKey}）。请先检查运行环境，安装后带我完成配置和测试。',
  '无适用安装包', '平台说明', '配置服务', '待配置', '待实测', '重新安装', '作业记录已失效',
  '检查内置组件', '找不到内置 Pi，请更新或重新安装 SoduWork。', '内置 Pi 启动检查超时，请重新检查。',
  '内置 Pi 启动检查未通过，请更新或重新安装 SoduWork 后重新检查。',
  '操作未获授权，未执行。', '正在核对作业状态…', '未取得最终结果。',
  '当前执行机没有适用的一键安装包。', '请重新探测此执行机，确认当前安装状态。',
  '账号型助手使用厂商账号，共享模型可在详情中选择。',
  '已发现执行程序。在此执行机完成厂商账号配置后，点击「测一下」验证。',
  '测试', '测试中…', '上次测试：12:30', '测试会发起真实请求，可能产生用量。', '请先在此执行机配置厂商账号，再点击「测试」。',
  ...require('../../hub-backend/app/agent_catalog.json').agents
    .filter(row => row.install?.probe === 'acp' || row.install?.installer === 'manual')
    .flatMap(row => [row.install.blurb, row.install.install_how, row.install.config_how, row.install.accountHow])
    .filter(text => /\p{Script=Han}/u.test(text || '')),
  '所选 Linux 执行机的 CPU 缺少 sse4_2 指令集，无法运行 OpenCode。请选择兼容的执行机，或由管理员调整该虚拟机的 CPU 配置。',
  '模型上下文超限；完整历史已保留，将通过现有会话接续机制恢复。',
  '轻快，原生支持技能（Agent Skills，和 Claude Code 同一套标准）。',
  'Apache-2.0 开源的 Codex Agent Harness；通过 ACP 接入，使用 SoduWork 分配的企业模型。',
  '开源编码 Agent；按需安装，使用企业模型执行代码与命令。',
  'OpenAI 官方 CLI。用它自己的账号（ChatGPT 登录或 OpenAI key），不吃 SoduWork 这边的模型配置。',
  'Apache-2.0 开源编码 Agent；通过 ACP 接入，支持公司 OpenAI 兼容模型。',
  'MIT 开源的 DeepSeek 官方 Agent 框架（dsh）；通过 ACP 接入，支持公司 OpenAI 兼容模型或个人 DeepSeek Key。',
  '上次测试尚未验证当前执行组件；请点「测一下」重新验证。',
];

function loadI18n(withoutChineseCatalog = false) {
  const storage = new Map();
  const listeners = new Map();
  const context = vm.createContext({
    Intl, Map, Set, Object, JSON, console,
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    document: { readyState: 'loading', documentElement: { dataset: {} }, querySelectorAll: () => [] },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    addEventListener: (name, callback) => listeners.set(name, callback),
    dispatchEvent: event => listeners.get(event.type)?.(event),
    soduWorkAPI: { setLocale() {}, onLocaleChange: callback => listeners.set('ipc-locale', callback) },
  });
  vm.runInContext('window = globalThis; let cfg = {}; const saveCfg = () => {};', context);
  {
    for (const file of JSON.parse(fs.readFileSync(path.join(root, 'core/locales/manifest.json'), 'utf8'))) {
      if (withoutChineseCatalog && file.startsWith('zh-CN')) continue;
      vm.runInContext(fs.readFileSync(path.join(root, 'core/locales', file), 'utf8'), context);
    }
    vm.runInContext(fs.readFileSync(path.join(root, 'core/i18n.js'), 'utf8'), context);
  }
  return context.SoduWorkI18n;
}

test('agent management card blurbs are localized in every shipped non-Chinese locale', () => {
  const i18n = loadI18n();
  for (const locale of ['en-US', 'ja-JP', 'ko-KR']) {
    i18n.setLocale(locale, { persist: false, broadcast: false });
    for (const source of sources) {
      const translated = i18n.translateText(source);
      assert.notEqual(translated, source, `${locale} missing Agent blurb: ${source}`);
      assert.ok(translated.length > 0);
    }
  }
});

test('bundled Pi checks retain the reported runtime name and optional version in each locale', () => {
  const i18n = loadI18n();
  for (const label of ['Pi', 'Pi 1.10.0', 'Pi 1.12.5-beta.2']) {
    const source = `内置 ${label} 启动检查通过。升级 SoduWork 时会一起升级。`;
    const variants = ['zh-CN', 'en-US', 'ja-JP', 'ko-KR'].map(locale => i18n.translateText(source, locale));
    assert.equal(variants[0], source);
    assert.equal(new Set(variants).size, 4);
    for (const text of variants) assert.ok(text.includes(label) && text.includes('SoduWork'), text);
  }
});
