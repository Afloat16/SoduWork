// The same request classification scopes the example on the wire and in the UI.
(function (root) {
  'use strict';
  const residential = /户型(?:平面)?图|(?:室内|住宅|公寓|家装|房屋|家居).{0,30}(?:平面图|布局图)|(?:residential|house|home|apartment|interior)[ -]+(?:design[ -]+)?floor[ -]?plan/i;
  const create = /画|做|生成|创建|制作|出一|给我|提供|绘制|设(?:计|想)一|\b(?:create|draw|make|design|generate)\b/i;
  const other = /办公|商铺|厂房|商场|餐厅设计|酒店|办公楼|office|commercial|hotel|如何|怎么画|怎么做|怎样|为什么|解释|分析|评价|评审|翻译|先讨论|不要(?:画|做|生成|创建)|暂时不|别(?:画|做)|施工图|\b(?:CAD|DXF|DWG|SVG|PNG|PDF|JPEG|JPG)\b|how (?:do|can|to)|explain|review|translate|do not|don.t (?:draw|create|make)/i;
  const choice = /^(?:[a-f1-6]|(?:选(?:项|择)?\s*)[a-f1-6]|随便|都随便|全(?:都|部)随便|都行|都可以|你来定|你决定|任选|由你决定|you choose|any(?:thing)?)(?:吧|啦|就好)?[。！.!]?$/i;
  const question = /[？?]|请选择|请选|可以选|选一个|你(?:希望|想要|偏好)|(?:^|\n)\s*[-*]?\s*[A-F][.、)）]/i;
  function matches(text) {
    return typeof text === 'string' && residential.test(text) && create.test(text) && !other.test(text);
  }
  function visible(message) {
    if (message.text) return message.text;
    if (typeof message.content === 'string') return message.content;
    return (message.blocks || message.content || []).filter(block => (block.kind || block.type) === 'text')
      .map(block => block.text).join('\n');
  }
  function forTurn(text, history = [], end = history.length) {
    // Direct requests do not inspect history. A short selection must follow
    // an actual question, and each preceding user reply must also be a selection.
    const lower = Math.max(0, end - 18);
    for (let step = 0; step < 4 && choice.test(String(text || '').trim()); step++) {
      let asked = false, user;
      while (--end >= lower) {
        const message = history[end]?.message || history[end];
        if (message?.role === 'user') { user = message; break; }
        if (message?.role === 'assistant') asked ||= question.test(visible(message).slice(-3000));
      }
      if (!user || !asked) return false;
      text = visible(user).split('\n\n<soduwork-', 1)[0];
    }
    return matches(text);
  }
  const api = { matches, forTurn };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FloorPlanRequest = api;
})(globalThis);
