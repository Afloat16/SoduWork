'use strict';

// A secondary index for Chinese questions. Encode the expected answer type
// with every key. An isolated character must never trigger a full-corpus scan.
const types = [
  ['when', /何时|什么时候|哪(?:天|一[天日])|几[点号]|(?:周|星期|礼拜)[几日]|时间.*[?？]/,
    /(?:星期|礼拜|周)[一二三四五六日天]|[0-9零一二三四五六七八九十两]+(?:年|月|日|号|点|时)|[上下]午|早[晨上]|晚上|\d{1,2}:\d\d/],
  ['where', /哪里|哪儿|何处|什么地方|哪个(?:位置|目录|地方)/, /(?:存放|位于|地点|地址|位置|目录|路径|楼层|放在|保存到).+/],
  ['require', /(?:要|需|必|应|带|交|留|提供|准备).{0,12}(?:哪些|哪种|什么|哪几)/,
    /(?:需要|要求|必须|务必|应当|须|需|请提供).+/],
  ['permit', /能否|可否|能不能|可不可以|是否允许|(?:可以|能|允许).{1,26}吗/, /允许|许可|禁止|不得|可用|可以|授权/],
  ['quantity', /多少|几次|几个|几份|几张|几条|上限是/, /[0-9零一二三四五六七八九十两百千万]+(?:次|个|份|张|条|台|元|件|页|人)/],
];
const stop = /[个的了在有是要需能给用可否不吗哪几请为到这那些何时什怎么于定将该和与或还也很把按我你他它来让]/u;
const weekday = /(?:周|星期|礼拜)[一二三四五六日天几]|哪一天/;
const participant = /\p{Script=Han}(?:人|员|户|师|商|方|者|生|团队)/u;
const repeat = /(?:第?[二三四五两\d]+次|再次|再度|重复|重新|复[查诊审核访检测]|回[^到家去来收答])/;
const business = /(?:商[业用]|[付收缴自免]费|[买卖售租]|价格|盈利|营利|交易)/;
function profiles(value, question) {
  const text = value.normalize('NFKC').replace(/^(?:个人约定|请记住|长期要求|最终决定|确认采用|纠正一下|记住)[: ]*/, '');
  const chars = [...new Set([...text].filter(c => /\p{Script=Han}/u.test(c) && !stop.test(c)))].slice(0, 32);
  if (chars.length < 2) return [];
  const result = [];
  for (const [kind, ask, answer] of types) {
    const matched = (question ? ask : answer).test(text);
    const terminal = !matched && question && kind === 'permit' && /(?:可以|允许)吗[?？。 ]*$/.test(text);
    if (!matched && !terminal) continue;
    const facets = [];
    if (kind === 'when' && weekday.test(text) && participant.test(text) && repeat.test(text)) facets.push('recurring-person');
    if (kind === 'permit' && business.test(text)) facets.push('commerce');
    let head = kind === 'permit' ? text.split(/可以|允许|能|许可|授权|禁止|不得/, 1)[0] : text;
    // A date describes the answer format. It cannot identify the subject of a question.
    if (kind === 'when') head = head.replace(/时间|什么时候|何时|[几哪][点号天]|(?:周|星期|礼拜)[一二三四五六日天几]/g, ' ');
    const repeatDate = !question && kind === 'when' && participant.test(text) && weekday.test(text) &&
      /复\p{Script=Han}(?:的)?(?:日期|时间|安排|定于)/u.test(text);
    const action = question && kind === 'when' && text.match(/^.{2,}(?:何时|什么时候)(\p{Script=Han}{2,})/u)?.[1];
    result.push({ kind, chars, facets, head, terminal, repeatDate, question, action });
  }
  return result;
}

function keys(parts) {
  return parts.flatMap(({ kind, chars, facets, question }) => {
    // Probe a productive prefix in existing postings, without rewriting old indexes.
    const prefix = question && facets.includes('recurring-person') ? ['复'] : [];
    return [...new Set([...facets, ...chars, ...prefix])].map(tag => 'shape/' + kind + '/' + tag);
  });
}

function compare(parts, value) {
  if (!parts.length) return;
  for (const source of profiles(value, false)) {
    const target = parts.find(part => part.kind === source.kind);
    if (!target) continue;
    const shared = target.chars.filter(c => source.chars.includes(c));
    const facet = source.facets.find(tag => target.facets.includes(tag));
    const subject = shared.filter(c => target.head.includes(c) && source.head.includes(c));
    // A phase of the named activity can be implicit in a schedule. A
    // different activity needs a textual anchor of its own.
    if (target.action && !subject.some(c => target.action.includes(c))) {
      const phase = /^(?:开始|结束|截止|生效|到期)$/.test(target.action);
      if (subject.length < (phase ? 2 : 3)) continue;
      return { kind: target.kind, shared, facet, reviewOnly: true, leadOnly: true };
    }
    const ordered = subject.some((c, i) => subject.slice(i + 1).some(d => source.chars.indexOf(c) < source.chars.indexOf(d)));
    // Structural analogies can be useful for browsing. Without independent
    // textual anchors they are not safe to put into another request.
    const word = subject.join('');
    const singleSpan = target.head.includes(word) && (word.length === 2 || source.head.includes(word));
    const minimum = target.kind === 'when' ? 2 : 3;
    const anchored = ordered && !singleSpan && subject.length >= minimum && subject.length * 4 >= target.chars.length;
    // These syntactic clues aid navigation only. Even a previous turn cannot
    // establish that two short subjects or two scheduled events are identical.
    const sameInitial = target.kind === 'where' && subject.length === 1 && source.head[0] === subject[0] &&
      target.head[0] === subject[0] && /^\p{Script=Han}{2,4}[放藏存收搁](?:在|到)?(?:哪儿|哪里|何处)/u.test(target.head);
    if (sameInitial || (!facet && source.repeatDate && target.facets.includes('recurring-person')) ||
        (target.terminal && subject.length >= 2 && facet === 'commerce')) {
      return { kind: target.kind, shared, facet, reviewOnly: true, leadOnly: true };
    }
    if (target.terminal) continue;
    if (!anchored && facet !== 'recurring-person' && !(facet && subject.length) && subject.length < 2) continue;
    return { kind: target.kind, shared, facet, reviewOnly: !anchored };
  }
}

// Location qualifiers and opposite directions constrain even strong lexical hits.
function conflicts(query, value) {
  const zone = /([东西南北中]|[A-Z]|[0-9]+)(?:区|仓|站|厅|楼|组|厂|号线|园区)/;
  const left = query.match(zone), right = value.match(zone);
  if (left && right && left[1] !== right[1]) return true;
  const direction = text => {
    if (/[退返撤][货款件票包单]/.test(text)) return 'reverse';
    if (/[发寄送出付][货款件票包单]/.test(text)) return 'out';
    if (/[收接领到入][货款件票包单]/.test(text)) return 'in';
    return '';
  };
  const a = direction(query), b = direction(value);
  return Boolean(a && b && a !== b);
}

module.exports = { profiles, keys, compare, conflicts };
