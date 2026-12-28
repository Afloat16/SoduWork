'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rank, classify, tier, extract } = require('../main/conversation/local-fork-recall.cjs');

test('deduplicate origins and require independent support before promotion', () => {
  assert.equal(tier({ roots: ['A', 'A'] }), 'evidence');
  assert.equal(tier({ roots: ['A', 'B'] }), 'working');
  assert.equal(tier({ verified: true, roots: ['A', 'B'] }), 'durable');
  assert.equal(tier({ verified: true, reused: true }), 'durable');
  assert.equal(tier({ explicit: true }), 'protected');
  assert.equal(classify('个人约定：项目图标必须自行绘制。'), 'protected');
  assert.equal(classify('仅这次要求项目图标必须自行绘制。'), 'evidence');
  assert.equal(classify('如果以后必须用这个编码呢？'), 'evidence');
  assert.equal(classify('请记住这件事，后续都按这个标准执行。'), 'protected');
});

test('only direct user sentences supply evidence, excluding quotes, code and secrets', () => {
  const text = '请记住南区收货时间。\\n> 引用回复\\n```\\n以后使用 test.js\\n```\\n密码: dont-keep\\n收货窗口是周二上午。'.replaceAll('\\n','\n');
  const rows = extract(text);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tier, 'protected');
  assert.equal(rows[1].tier, 'evidence');
  for (const row of rows) assert.equal(text.slice(row.start, row.end), row.text);
});

test('BM25 matches the recorded 16-query Chinese and identifier benchmark', () => {
  const cases = [["南区仓库 收货窗口","南区仓库收货窗口是周二上午","南区仓库收货窗口调整待确认，南区仓库方案还在评审，以下文档仅供发货时间预估","北区仓库收货窗口为周五"],["导出报表 编码","导出报表编码采用 UTF-8","导出报表编码测试包含多种文档类型和随机测试文字需要长期观察","导出邮件编码"],["#1955 历史文件","问题 #1955 历史文件链接已修复","历史文件链接","历史文件 #1919"],["session-memory.js account","account scope session-memory.js","account permission queue","session-memory.js title"],["支付网关 重试","支付网关重试最多三次","支付网关的签名错误","支付网关重试需要准备验证样本并检查客户端后端日志压测和联调环境"],["客户资料 保留期限","客户资料保留期限七年","客户资料显示方式","客户资料保留期限评审会上还有多位发言人提出与数据分类无关的问题"],["CLA-78 安装","CLA-78 安装路径已更新","安装 安装 安装说明","CLA-77 安装记录"],["蓝牙断线 恢复","蓝牙断线恢复要重置连接","蓝牙断线恢复 缺陷议题 长文本背景 文档统一规范版本控制和工具审核测试步骤保留","蓝牙音箱断线原因"],["工程甲 默认分支","工程甲默认分支为 trunk","工程甲 本地分支","工程乙 默认分支"],["invoice retries","invoice retries disabled","invoice retries investigating previous draft discussed months ago with no conclusion kept for debugging","invoices awaiting review"],["artifact.zip 交付","artifact.zip 交付哈希匹配","artifact.zip 交付时讨论过的其他事项包含不同版本分发流程和历史信息整理","artifact.zip"],["采购单 审批流程","采购单审批流程为主管复核","采购单编号","采购单审批流程需要写入公司规定并由业务侧联合测试"],["排班表 周末","排班表默认每周末安排两人轮值，节假日由值班负责人另行协调安排","周末轮值","排班表周末"],["断点续传","断点续传要求先验证本地分片的完整性，发现不匹配则重新获取并提示用户","断点续传","断点状态"],["recovery tokens","recovery tokens expire after 30 days unless session ends","tokens recovery","billing tokens"],["会议室 投影","会议室投影已更换为无线版","会议室设备","地下停车位"]];
  const docs = cases.flatMap(([, ...items]) => items.map(text => ({ text }))).reverse();
  const positions = cases.map(([query, expected]) => rank(query, docs).findIndex(row => row.text === expected) + 1);
  assert.equal(positions.filter(n => n === 1).length, 13);
  assert.equal(positions.filter(n => n >= 1 && n <= 3).length, 16);
});

test('only missing relevant statements fit in additional context after compaction', () => {
  const { supplement } = require('../main/conversation/local-fork-recall.cjs');
  const first = '请记住南区仓库收货窗口是周二上午。';
  const query = '南区仓库收货窗口';
  const messages = [first, '无关信息', query].map(text => ({ role: 'user', text }));
  const context = { messages: [{ role: 'user', content: query }], systemPrompt: 'rules' };
  const model = { contextWindow: 32000, maxTokens: 4096 };
  const enriched = supplement(context, model, messages);
  assert.ok(enriched.messages[0].content[0].text.includes(first));
  assert.equal(enriched.messages[0].content[1].text, query);
  assert.equal(context.messages[0].content, query);
  assert.equal(supplement(enriched, model, messages), enriched);
  assert.equal(supplement(context, { ...model, contextWindow: 6150 }, messages), context);
  assert.equal(supplement(context, {}, messages), context);
  assert.equal(supplement(context, model, [{ role: 'user', text: 'foreign' }]), context);
});

test('do not surface arbitrary evidence for opaque or unrelated requests', () => {
  const docs = [{ text: '南区仓库收货窗口是周二上午' }, { text: 'Issue #123 的处理办法' }];
  for (const query of ['继续', '你好', '压缩图片', '南区']) assert.deepEqual(rank(query, docs), []);
  assert.equal(rank('#123', docs)[0].text, docs[1].text);
  assert.equal(rank('南区仓库到货时段', docs)[0].text, docs[0].text);
});

test('Pi rechecks remote recall before every request and releases per-turn callbacks', async t => {
  const { MessageChannel } = require('node:worker_threads');
  const { createRpcPeer } = require('../main/agent-runtime/process-rpc');
  const { subscribe } = require('../main/pi-session/model-request-phase.cjs');
  const { stage, release, material } = require('../main/conversation/local-fork-recall.cjs');
  const { port1, port2 } = new MessageChannel();
  const query = '图标授权', text = '个人约定：图标授权必须覆盖商用。';
  const reports = [];
  let current = true;
  const lookup = () => [{ text, active: () => current, report: state => reports.push(state) }];
  const host = createRpcPeer({ send: packet => port1.postMessage(packet), handlers: {
    getLookup: () => lookup, flush() {},
  } });
  const worker = createRpcPeer({ send: packet => port2.postMessage(packet) });
  port1.on('message', host.receive);
  port2.on('message', worker.receive);
  const session = { agent: { streamFunction: (_, context) => context }, subscribe: () => () => {} };
  const off = subscribe(session, () => {}, undefined, undefined, () => material(session));
  t.after(() => {
    off();
    host.close(); worker.close();
    port1.close(); port2.close();
  });
  const remote = await worker.call('getLookup');
  const model = { contextWindow: 4096, maxTokens: 512 };
  const request = { messages: [{ role: 'user', content: query }] };
  await stage(session, query, remote, []);
  assert.ok(JSON.stringify(await session.agent.streamFunction(model, request)).includes(text));
  current = false;
  const followup = { messages: [...request.messages, { role: 'toolResult', content: [] }] };
  assert.equal(await session.agent.streamFunction(model, followup), followup);
  for (let i = 0; i < 16; i++) {
    await stage(session, query, remote, []);
    release(session);
  }
  await worker.call('flush');
  assert.deepEqual(reports, ['used']);
  assert.equal(host.stats().exported, 1);
  assert.equal(worker.stats().functions, 1);
});

test('missing, failed, timed out or superseded checks cannot authorize Pi recall', async () => {
  const { authorized, stage, release, material } = require('../main/conversation/local-fork-recall.cjs');
  const session = {}, query = '图标授权', text = '个人约定：图标授权必须覆盖商用。';
  const read = () => material(session);
  for (const active of [undefined, async () => false, async () => { throw Error('offline'); },
    () => new Promise(() => {})]) {
    await stage(session, query, () => [{ text, active }], []);
    assert.equal(await authorized(read), undefined);
  }
  await stage(session, query, () => [{ text, active: async () => true }], []);
  const checking = authorized(read);
  release(session);
  assert.equal(await checking, undefined);
});
