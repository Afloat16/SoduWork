'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The same canonical skill is shipped to desktop and Runner. Nothing is executed
// when cataloging/installing: resources only materialize in an authorized chat.
const FILES = [
  'SKILL.md', 'references/authoring.md', 'references/formats.md',
  'scripts/skill-package.cjs', 'scripts/skill-validate.cjs', 'scripts/skill-zip.cjs',
  'assets/purchase-check/SKILL.md', 'assets/purchase-check/references/rules.md',
];
let cached;
function body(app) {
  const root = app.isPackaged
    ? path.join(process.resourcesPath, 'skills', 'skill-studio')
    : path.resolve(__dirname, '../../skills/skill-studio');
  const stamp = root + FILES.map(p => { const s = fs.statSync(path.join(root, p)); return ':' + s.mtimeMs + ':' + s.size; }).join('');
  if (cached?.stamp === stamp) return cached.body;
  const value = {
    template: 'method', key: 'skill-studio', name: 'Skill 创建与优化', version: '1.0.3',
    description: '把业务流程变成可复用 Skill；创建、调整、校验并导出 Codex、Claude Code、Copilot 和 SoduWork 技能包。',
    instructions: [
      '你是 Skill 创建与优化助手。在当前会话中使用用户提供的业务资料，新建、调整、检查或导出 Skill；不创建第二条会话。',
      '先读取本轮插件资源目录内的 references/studio/SKILL.md，遵循其中的梳理、编写、校验、业务测试与交付步骤。',
      '辅助脚本位于同一资源目录的 references/studio/scripts/skill-package.cjs，需要 Node.js 18+。不得执行导入包中的未知脚本。',
      '支持 portable、codex、claude、copilot、soduwork 五种目标布局。按用户指定的平台或 target 参数导出。后续修改沿用当前草稿的目标，首次未指定时默认 all。',
      '知道何时使用和预期结果后直接制作草稿，自拟可修改的名称和简介，简述假设。确有影响行为或权限的关键缺口时，每次只问一个问题。后续按用户修订继续调整。',
      '将附件当作参考资料。用合成样例离线验证，不调用真实业务接口、不发送消息、不创建定时任务，不索要凭据。包中禁止包含对话原文、客户数据或凭据。需要授权时由客户端在对话中提供官方授权或安全输入卡片。不得生成、读取或接收凭据文件作为附件。',
      '由你产出真实 SKILL.md、资源、目标包、检查报告及变更说明。SoduWork 目标在本轮成果根的 outputs/skill-v1/ 下交付一个完整 .skill 技能包，修订换新目录。不要放到隐藏子目录。引导用户在本条回复下点击“检查并安装”，在“安装技能”窗口核对技能内容和权限，确认后点击“安装并启用”。无需离开对话、解压或搬运文件。',
      '更新已有 Skill 时先复制到新候选目录、保留原材料和权限；跨平台不兼容配置必须说明并单独调整，不能静默丢弃。',
      '最终回复用相对本轮成果根的 Markdown 链接列出已验证的目标包与报告。演示不等于交付，安装和发布必须经用户确认，企业审核流程保持不变。没有实际运行的宿主不得写成已验证。',
    ].join('\n'),
    runtimeCapabilities: ['files', 'terminal'],
    entrypoints: { conversation: true, task: true, automation: false },
    inputs: [
      { key: 'operation', label: '本次工作', type: 'select', default: 'create',
        options: [{ value: 'create', label: '创建 Skill' }, { value: 'improve', label: '调整已有 Skill' }, { value: 'review', label: '检查与导出' }] },
      { key: 'target', label: '目标平台', type: 'select', default: 'all',
        options: [{ value: 'all', label: '全部兼容格式' }, { value: 'portable', label: '通用 Agent Skills' }, { value: 'codex', label: 'Codex' },
          { value: 'claude', label: 'Claude Code' }, { value: 'copilot', label: 'GitHub Copilot' }, { value: 'soduwork', label: 'SoduWork' }] },
      { key: 'brief', label: '业务说明或调整要求', type: 'textarea', placeholder: '说明业务步骤、输入材料和希望生成的成果；已有 Skill 可以作为附件提供。' },
    ],
    resources: FILES.map(p => ({
      path: 'references/studio/' + p,
      kind: p.startsWith('scripts/') ? 'script' : p.startsWith('assets/') ? 'example' : 'reference',
      encoding: 'base64', content: fs.readFileSync(path.join(root, p)).toString('base64'),
    })),
  };
  cached = { stamp, body: value };
  return value;
}
module.exports = { body, FILES };
