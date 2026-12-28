'use strict';

const { MARKER, lastAssistantText } = require('./output-continuation');

// Inspect only the saved business instruction. The dispatch envelope itself
// explains webpage delivery even when the plan asks for ordinary text.
function pageReply(request, accumulator, firstMessage) {
  const marker = '【已保存的工作说明】';
  const at = request.indexOf(marker);
  const instruction = at < 0 ? request : request.slice(at + marker.length).split(/\n\n(?:本次输入参数|工程|自动化触发时间)：/, 1)[0];
  const deliverPage = /(?:返回|输出|交付|生成|制作|保存|导出)[^。！？\n]{0,30}(?:html\b|网页)|(?:html\b|网页)[^。！？\n]{0,24}(?:返回|输出|交付|导出)|(?:return|deliver|export|generate|save)\b[^.!?\n]{0,40}\b(?:html|web\s?page)\b/i;
  const { positive, excluded } = require('../conversation/delivery-selection').formatExclusions(instruction);
  if (excluded.has('html') || !deliverPage.test(positive)) return '';
  const noFile = /只读|(?:勿|别|禁止|不要|不用|无需|不需要|不必|不能|不可|不允许|不)\s*(?:直接)?(?:落盘|写入|保存|创建|(?:生成|输出|写)[^，,。；;\n]{0,12}文件)|\b(?:read[- ]only|no files?|(?:do not|don't|never|without)\s+(?:write|writing|create|creating|save|saving)\b)/i;
  // "Do not paste source" asks for a file, unlike "return the source".
  const output = positive.replace(/(?:勿|别|禁止|不要|不用|无需|不需要|不必|不)\s*(?:直接)?(?:贴出?|返回|输出|展示|给出)?\s*(?:html\s*)?(?:源码|源代码|代码块)|\b(?:no|do not|don't|without)\s+(?:(?:paste|show|return)\s+)?(?:source code|code block)/gi, '');
  if (noFile.test(instruction) ||
      /源码|源代码|代码块|示例代码|(?:只|仅)(?:需|要)?(?:贴|返回|回复|输出|展示)(?:纯?文本|代码)|source code|code (?:sample|block)|text only/i.test(output)) return '';
  const answer = lastAssistantText(accumulator, firstMessage);
  // A claimed local link still needs this turn's file receipt. Never rewrite a linked page.
  if (/\]\((?!\w+:|\/\/)[^\n)]*\.html?(?:#[^\n)]*)?\)/i.test(answer)) return 'link';
  const start = answer.search(/^[ \t]*(?:<!doctype\s+html\b[^>]*>\s*)?<html\b/im);
  return start >= 0 && /<\/html\s*>/i.test(answer.slice(start)) ? 'source' : '';
}

const correction = [MARKER,
  '请使用当前会话已授权的文件工具，把刚才生成的完整 HTML 保存到本轮交付目录，核验后返回该网页的相对路径链接。复用已有查询结果，不要重新查询、创建计划或重复执行其他操作。如果无法生成文件，请说明原因。',
  '</soduwork-internal-output-continue>'].join('\n');

module.exports = { pageReply, correction };
