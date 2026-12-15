'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { parse } = require('../main/conversation/codex-import');

function conversation(body) {
  return ['# User', 'Show the example', '# Assistant', body, '# User', 'Actual follow-up'].join('\n');
}

for (const fence of ['```', '~~~']) {
  for (const literal of [fence + 'javascript', fence + ' other text', '    ' + fence]) {
    test(`a literal ${JSON.stringify(literal)} cannot end a ${fence} code block`, () => {
      const body = [fence + 'markdown', literal, '# User', 'This is example code', fence + ' \t', 'Explanation'].join('\n');
      const result = parse(conversation(body), 'conversation.md');
      assert.deepEqual(result.events.map(event => [event.role, event.text]), [
        ['user', 'Show the example'], ['assistant', body], ['user', 'Actual follow-up'],
      ]);
      assert.equal(result.fields.goal, 'Actual follow-up');
      assert.equal(result.fields.summary, body);
    });
  }
}

test('valid indented closing fences may be longer than their opening fence', () => {
  for (const marker of ['`', '~']) {
    for (const spaces of [0, 1, 2, 3]) {
      const body = [marker.repeat(3), '# User', 'Still code', ' '.repeat(spaces) + marker.repeat(5) + '\t ', 'Explanation'].join('\n');
      assert.deepEqual(parse(conversation(body), 'conversation.markdown').events.map(event => event.text),
        ['Show the example', body, 'Actual follow-up']);
    }
  }
});

for (const literal of ['    ```', '```language`example']) {
  test(`invalid opening fence ${JSON.stringify(literal)} cannot absorb later conversation turns`, () => {
    const body = 'A literal line follows:\n' + literal;
    const result = parse(conversation(body), 'conversation.md');
    assert.deepEqual(result.events.map(event => [event.role, event.text]), [
      ['user', 'Show the example'], ['assistant', body], ['user', 'Actual follow-up'],
    ]);
  });
}

test('an unclosed valid fence keeps role-like headings in the original message', () => {
  const body = '~~~markdown\n# User\nThis remains example code';
  const result = parse('# Assistant\n' + body, 'conversation.md');
  assert.deepEqual(result.events.map(event => [event.role, event.text]), [['assistant', body]]);
});
