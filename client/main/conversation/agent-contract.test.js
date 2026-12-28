'use strict';

const nodeAssert = require('assert');
let asserted = 0;
/* Count assertions dynamically to keep reported totals accurate. */
const assert = new Proxy(nodeAssert, {
  apply(target, thisArg, args) { target(...args); asserted += 1; },
  get(target, prop) {
    const value = target[prop];
    if (typeof value !== 'function') return value;
    return (...args) => { value(...args); asserted += 1; };
  },
});
const contract = require('./agent-contract');

const normal = contract.prompts({ readOnly: false });
assert.match(normal.at(-1), /最高优先级输出语言.*简体中文/);
assert.equal(normal.at(-1), contract.OUTPUT_LANGUAGE);
assert(Object.isFrozen(normal));
assert.equal(normal.length, 2);
assert.match(normal[0], /不要把每条消息默认当成任务/);
assert.match(normal[0], /咨询讨论.*稳定知识.*直接回答/);
assert.match(normal[0], /单纯日期计算无需联网/);
assert.match(normal[0], /动态公开事实.*即使未说.*也需要核实.*已有权限内只读查证.*禁网/);
assert.match(normal[0], /无法核实时明确说明.*知识截止日期.*不虚构来源/);
assert.doesNotMatch(normal[0], /除非用户明确要求查找、读取或核实当前资料/);
assert.match(normal[0], /先不要做.*不授权实施/);
assert.match(normal[0], /明确说“去做、执行、修改”/);
assert.match(normal[0], /未指定格式时，每项成果只生成一种.*Markdown（\.md）.*PNG/);
assert.match(normal[0], /用户指定的模板、格式或多个版本优先/);
assert.match(normal[0], /最终答复必须以结果开头/);
assert.match(normal[0], /最多 3 个关键成果/);
assert.match(normal[0], /真实成果渲染成可打开的文件链接/);
assert.match(normal[0], /HTML、网页或文档内的绘图.*只有另行要求时才额外导出图片/);
assert.match(normal[0], /画图或生成图片.*实际生成并核验的图片文件.*相对路径/);
assert.match(normal[0], /原图保存到本轮成果目录.*\.soduwork\/evidence\/ 只存放验证截图/);
assert.match(normal[0], /查找参考图或展示已有远程媒体.*HTTP\(S\)/);
const galleryExample = normal[0].match(/\{"type":"gallery","items":\[.*?\]\}/);
assert(galleryExample, 'the shared contract includes a copyable multi-image declaration');
assert.deepEqual(JSON.parse(galleryExample[0]).items.map(item => item.url), [
  '.soduwork/evidence/desktop.png', '.soduwork/evidence/mobile.png',
]);
const mediaFence = normal[0].match(/```soduwork-media\n([^\n]+)\n```/);
assert(mediaFence, 'the contract shows the complete fence, rather than leaving the language to inference');
assert.equal(require('../../core/media-declaration.js').localDeclaration(mediaFence[1], true).type, 'gallery');
assert.match(normal[0], /中间文件.*\.soduwork\/tmp\/.*截图.*\.soduwork\/evidence\//);
assert.match(normal[0], /不逐条翻译命令/);
assert.match(normal[0], /重新读取用户的目标与验收标准/);
assert.match(normal[0], /自我声称完成不算证据/);
assert.match(normal[0], /金额进入汇总前须为有限数值/);
assert.match(normal[0], /日期按约定组合分隔符和可选时间/);
assert.match(normal[0], /从用户约定的命令行或其他入口传入独立的小样本.*核对有效数、坏值数及受影响的业务汇总/);
assert.match(normal[0], /不在最终答复里重复工作目录/);
assert.match(normal[0], /真实可访问地址/);
assert.match(normal[0], /工程类工作以代码仓库/);
assert.match(normal[0], /不要用“还需要我做什么”/);

/* Ordinary and read-only tool use must receive the preamble rule without goal mode. */
for (const readOnly of [false, true]) {
  const items = contract.prompts({ readOnly }, ['【插件上下文】必要时读取资料']);
  const behavior = items[0];
  assert.match(behavior, /结合原任务和选项.*随便吧.*保留先前明确的条件.*可查看的初稿/,
    'an answer to a preference question continues the original task with the prior choices');
  assert.match(behavior, /只在原请求的范围内有效.*仍须遵守只读限制、操作审批和用户要求的确认步骤/,
    'delegating preferences does not grant execution permissions or approve a pending action');
  assert.doesNotMatch(behavior, /grid-template-columns/);
  assert.match(contract.floorPlanGuide('做一个室内设计的平面图'), /<style>main\{display:grid/);
  assert.equal(contract.floorPlanGuide('做一个小游戏'), '');
  assert.match(behavior, /本轮首次调用工具前.*简短.*目标.*下一步/,
    'tool preambles belong to the shared contract, not only the goal-mode prompt');
  assert.match(behavior, /面向用户的正文.*不能只放在思考/,
    'a hidden thinking block cannot satisfy the visible progress requirement');
  assert.match(behavior, /只要最终结果.*不要过程说明.*严格输出格式.*优先遵守/,
    'explicit user output constraints must still override the default preamble');
  assert.match(behavior, /不输出隐藏推理.*不在每次工具调用前重复/,
    'the preamble must not request hidden reasoning or repetitive tool narration');
  assert.equal(items.at(-1), contract.OUTPUT_LANGUAGE);
}

/* Verify that plugin, goal, and recovery additions precede the final language contract. */
const withAddition = contract.prompts({ readOnly: false, locale: 'ja-JP' }, ['【插件上下文】追加指引']);
assert.equal(withAddition.length, 3);
assert.equal(withAddition[1], '【插件上下文】追加指引');
assert.equal(withAddition[2], contract.outputLanguage('ja-JP'));

/*
 * Verify locale-specific contracts while instruction text remains unchanged; user-message
 * language takes precedence over locale fallback.
 */
const LOCALE_MARKERS = [
  ['en-US', /Highest-priority output language/],
  ['ja-JP', /最優先の出力言語/],
  ['ko-KR', /최우선 출력 언어/],
];
for (const [locale, marker] of LOCALE_MARKERS) {
  const items = contract.prompts({ readOnly: false, locale });
  assert.equal(items.at(-1), contract.outputLanguage(locale));
  assert.match(items.at(-1), marker);
  assert.match(items.at(-1), /Let me/);
  assert.doesNotMatch(items.at(-1), /简体中文/);
  assert.match(items[0], /不要把每条消息默认当成任务/);
}

/* Unknown or missing locales use the existing zh-CN contract. */
assert.equal(contract.outputLanguage('fr-FR'), contract.OUTPUT_LANGUAGE);
assert.equal(contract.outputLanguage(), contract.OUTPUT_LANGUAGE);
assert.equal(contract.outputLanguage(' ja-JP '), contract.outputLanguage('ja-JP'));
assert.equal(contract.outputLanguage('zh-CN'), contract.OUTPUT_LANGUAGE);

const goal = contract.prompts({ readOnly: false, goal: true });
assert.equal(goal.length, 3);
assert.match(goal[1], /\u5f00\u59cb\u52a8\u624b\u524d/);
assert.match(goal[1], /\u4e0d\u8f93\u51fa\u9690\u85cf\u63a8\u7406/);
assert.match(goal[1], /\u5de5\u5177\u8c03\u7528\u4e4b\u95f4/);
assert.equal(goal.at(-1), contract.OUTPUT_LANGUAGE);

const readonly = contract.prompts({ readOnly: true });
assert.equal(readonly.length, 3);
assert.match(readonly[1], /不得声称已经写入文件/);
assert.match(readonly[1], /制作网页或网站.*无法保存网页.*“只读”切换为“默认权限”.*发送“继续”/);
assert.match(readonly[1], /不要直接贴出整页 HTML.*明确要求源码.*提供代码.*无需切换权限/);
assert.doesNotMatch(normal.join('\n'), /无法保存网页|不要直接贴出整页 HTML/);
assert.match(normal[0], /制作静态网页时产出可直接预览的入口文件/);
assert.equal(readonly.at(-1), contract.OUTPUT_LANGUAGE);

const nativeBranch = [
  {message:{ role:'user', content:[{type:'text', text:'做一个室内设计的平面图\n\n<soduwork-conversation-connectors>...'}] }},
  {message:{ role:'assistant', content:[{type:'text', text:'请选择户型\nA. 两室\nB. 三室'}] }},
  {message:{ role:'user', content:[{type:'text', text:'A\n\n<soduwork-conversation-connectors>...'}] }},
  {message:{ role:'assistant', content:[{type:'text', text:'喜欢哪种风格？'}] }},
];
assert.match(contract.floorPlanGuide('随便吧',nativeBranch), /<style>main/);
assert.equal(contract.floorPlanGuide('帮我做一个 SVG 户型图'), '');
assert.equal(contract.floorPlanGuide('如何设计一个住宅平面图？'), '');
assert.equal(contract.floorPlanGuide('随便吧',[...nativeBranch,{role:'user',text:'请写诗'},{role:'assistant',text:'押韵吗？'}]), '');

console.log('conversation agent contract: ' + asserted + ' assertions passed');
