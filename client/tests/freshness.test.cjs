'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../main/conversation/freshness.cjs');

test('latest models are a public fact even when the request is phrased as consultation', () => {
  const expected = { kind: 'web', topic: 'models', query: '最新大语言模型 发布 官方', offline: false };
  for (const prompt of [
    '目前最新的模型有哪些', '目前最新模型有哪些', '请核实目前最新的模型有哪些？',
    '最新的 AI 模型有哪些？', '目前最新的模型有哪些，回答不要太长，请联网搜索', '最近发布了哪些大语言模型？', 'OpenAI 与 Anthropic 最新模型有哪些？',
    'Which LLMs were recently released?', 'What are the latest models?',
  ]) assert.deepEqual(classify(prompt), expected, prompt);
});

test('provider questions, versions and changing availability use public query terms', () => {
  for (const [prompt, query] of [
    ['OpenAI 最新模型有哪些？', 'OpenAI latest models'],
    ['What is the latest Claude model?', 'Anthropic Claude latest models'],
    ['最近 OpenAI 发布了什么？', 'OpenAI latest releases news'],
    ['Python 的官方稳定版本是多少？', 'Python latest stable release'],
    ['What is the latest stable version of Node.js?', 'Node.js latest stable release'],
    ['GPT-4 现在还能使用吗？', 'OpenAI availability support deprecations'],
    ['最近 AI 行业发生了什么？', 'AI 行业 最新动态'],
    ['请上网查一下明天上海天气', '上海 天气预报'],
  ]) assert.deepEqual(classify(prompt), { kind: 'web', topic: 'general', query, offline: false }, prompt);
});

test('account catalog and calendar questions do not need a public search', () => {
  for (const prompt of ['本账号可用模型有哪些？', '我现在有哪些模型可以使用？',
    '在 SoduWork 里我能选哪些模型？', 'Which models can I use now?']) {
    assert.equal(classify(prompt).kind, 'catalog', prompt);
    assert.equal(classify(prompt).query, '');
  }
  for (const prompt of ['今天几月几日？', '北京时间现在几点了？', '今天是星期几？', '距离元旦还有几天？',
    'What is the current date?', 'What time is it in Tokyo?']) {
    assert.equal(classify(prompt).kind, 'clock', prompt);
    assert.equal(classify(prompt).query, '');
  }
});

test('ordinary tasks and private materials stay out of public fact lookup', () => {
  for (const prompt of [
    '', '什么是大语言模型？', 'GPT-4 是什么？', '微服务架构有哪些优缺点？', '数据库里怎么查询最新一条记录？',
    '把“最新模型”翻译成英文', '用“最新模型”造句', '写一篇以最新模型为主题的文章', '举例说明如何查最新的模型',
    '打开浏览器查一下最新模型', '帮我安装最新的模型', '请按附件列出最新模型', '提取截图中最新模型的名称',
    '搜索本项目中最新的模型代码', '公司内部最新模型有哪些', '查一下最新的模型 https://example.invalid/',
    '搜索一下最新模型，密钥为 fixture', 'user@example.invalid 目前最新模型有哪些',
    'Translate "What are the latest models?"', 'How do I query the latest SQL record?',
    'Read the latest models from the attached file.', 'Search this repository for the latest models',
    '今年最新的汽车模型有哪些？', '目前最新款汽车模型有哪些？', 'What are the latest car models?',
    '目前最新的模型有哪些，请原封不动返回', '将「目前最新的模型有哪些」转换为拼音', '请复述“目前最新的模型有哪些”',
    '现在能否使用 Python 来处理 JSON？', '现在可以用 Node.js 来做这个吗？', 'Can I still use Python to sort these?',
    '帮我切换到最新模型', '目前最新的玩具模型有哪些？',
  ]) {
    const result = classify(prompt);
    assert.equal(result.kind, 'stable', prompt);
    assert.equal(result.query, '', prompt);
  }
});

test('offline instructions never authorize sending search terms to a browser', () => {
  for (const prompt of [
    '不要联网，最新的模型有哪些？', '目前最新模型有哪些？请勿使用任何网络工具', '禁止上网，回答最新模型有哪些',
    '不要使用 Browser Use，目前最新的模型有哪些？', '仅靠你现有的信息回答最新模型有哪些？',
    '不要访问任何网站，目前最新的模型有哪些？', '仅依据训练数据，目前最新的模型有哪些？', '不用连网，目前最新的模型有哪些？',
    '请勿使用 internet，目前最新模型有哪些？', '仅使用已有知识回答，目前最新的模型有哪些？', '只参考训练资料，目前最新的模型有哪些？',
    'Do not perform any external requests. What are the latest models?', 'What are the latest models? Do not visit any websites.',
    '别搜，最新的模型有哪些？', '仅凭训练知识，目前最新的模型有哪些？',
    'What are the latest models? No web searches.', 'Without browsing, what are the latest models?',
    "Don't use tools. What are the latest models?", 'What are the latest models based only on your knowledge?',
  ]) {
    const result = classify(prompt);
    assert.equal(result.kind, 'web', prompt);
    assert.equal(result.offline, true, prompt);
    assert.equal(result.query, '', prompt);
  }
  assert.equal(classify('不要联网，什么是大模型？').offline, true);
});

test('queries never interpolate free text, including unrecognized aliases', () => {
  assert.equal(classify('请联网搜索一下 AcmeTest 的价格').query, '');
  assert.equal(classify('UnknownAlias 的最新版本是多少？').query, '');
  assert.equal(classify('最新模型有哪些？请同时推荐给 AcmeTest').query, '最新大语言模型 发布 官方');
  assert.equal(classify('AI 最新模型有哪些？' + '引用的文字'.repeat(500)).query, '');
  assert.equal(classify('据以下资料回答问题\n目前最新的模型有哪些').query, '');
});
