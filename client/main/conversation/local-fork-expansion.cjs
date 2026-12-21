'use strict';

// Each row describes a subject AND an aspect. Alternatives expand queries only.
// A license is not proof of copyright, and travel alone does not imply expenses.
const groups = [
  ['图标|icon|icons', '授权|许可|版权|商用|分发权|license|licence'],
  ['pr|pull request|拉取请求|合并请求', '文案|标题|描述|说明|用语|语言|正文|title|description'],
  ['文档|文件|附件|document|file', '归档目录|归档路径|存放|保存位置|保存到|放到|放在|放哪|存到|存在哪|存放位置|保存目录|存储位置|存哪里|保存在哪|存放路径|save location'],
  ['客户|顾客|customer|client', '回访|跟进|联系|follow up|follow-up'],
  ['导出|输出报表|导出报表|export', '格式|文件类型|扩展名|后缀|file type|format|extension'],
  ['差旅|出差|公务旅行|business trip', '票据|发票|凭证|收据|行程单|报销材料|receipt'],
  ['接口|api', '变更|调整|改动|变化|修改|兼容性|change'],
  ['日志|log|logs', '脱敏|遮盖|敏感字段|隐去|打码|redaction|masking'],
  ['备份|backup', '保留多久|保留时间|保留期限|保存多久|留存期限|保留天数|retention'],
  ['发票|invoice', '审核|审批|批准|复核|approval'],
  ['仓库|仓储|warehouse', '收货窗口|收货时间|到货时段|送达时间|收货时段'],
  ['提交信息|提交说明|commit message', '语言|英文|中文|英语|用语|language'],
];

function alternatives(group) {
  return [...new Set(group.split('|'))].map(phrase => {
    const pattern = /^[a-z]/.test(phrase) ? new RegExp('\\b' + phrase + '\\b', 'i') : null;
    return { phrase, matches: input => pattern ? pattern.test(input) : input.includes(phrase) };
  });
}

const vocabulary = groups.map(pair => pair.map(alternatives));
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const covers = (pair, input) => pair.every(group => group.some(item => item.matches(input)));

function plan(query) {
  const text = normalize(query);
  const matched = vocabulary.filter(pair => covers(pair, text));
  if (matched.length !== 1) return null;
  const pair = matched[0];
  const phrases = [];
  for (const group of pair) for (const item of group) if (!item.matches(text)) phrases.push(item.phrase);
  return { phrases, accepts: document => covers(pair, normalize(document)) };
}

function queryKeys(query, tokenize) {
  const terms = [...new Set(tokenize(query))].slice(0, 24);
  const extra = plan(query);
  if (!extra) return terms;
  // Probe one existing posting per phrase. All other words must still be
  // verified against the authoritative sentence before it can be returned.
  const aliases = extra.phrases.map(phrase => tokenize(phrase)[0]).filter(Boolean);
  return [...new Set([...terms, ...aliases])].slice(0, 48);
}

module.exports = { plan, queryKeys };
