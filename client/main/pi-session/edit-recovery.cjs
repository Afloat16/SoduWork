'use strict';

const { pathToFileURL } = require('node:url');
const { visiblePrompt, consultation } = require('./action-handoff');
const connectors = require('./connector-context.cjs');

// This preference only affects the first request after reasoning ran out. A
// subsequent tool result must reach the model with its usual tools and prompt.
const editRequest = /修改|改进|改成|完善|优化|修复|调整|润色|\b(?:edit|modify|improve|refine|fix|update)\b/i;
const otherIntent = /重写|重做|重建|新建|创建|另存|覆盖|只读|(?:不要|不许|禁止|不必|先别|不用)(?:直接)?(?:改|动|写|编辑)|\b(?:rewrite|recreate|replace the (?:whole|entire)|overwrite|create|save as|read.only|do not|don't|without (?:changing|editing))\b/i;
const requiresWrite = /(?:必须|务必|只能|请用|使用|调用)\s*[`'"]?write(?:[`'"]|\b)|\b(?:must|only|use)\s+(?:(?:use|call|the)\s+)*[`'"]?write\b/i;

// A request to build a 3D scene may leave the file format to the agent.
// A description, still image or design brief needs a different tool choice.
function sceneRequest(request) {
  const first = request.split(/[，,。！？.!?\n]/, 1)[0];
  if (!/三维|(?:^|[^a-z0-9])3d(?![a-z0-9])/i.test(first)) return false;
  if (/方案|建议|思路|介绍|分析|说明|描述|文案|文字|故事|图片|图像|插画|海报|打印|图(?=$|[，。！？\s])|数组|向量|矩阵|坐标系/.test(request) ||
      /\b(?:brief|description|story|image|illustration|poster|print|array|vector|matrix)\b/i.test(request)) return false;
  return /^(?:(?:请|帮我|给我|麻烦|你|现在|直接)\s*)*(?:创建|制作|生成|做|搭建|开发|实现)|^(?:please\s+)?(?:create|make|build)\b/i.test(first);
}

// Only a request for a new, directly writable deliverable can switch to a
// smaller set of file tools. Never infer this from an attachment or tool output.
function creationKind(value) {
  const request = visiblePrompt(value).split(/\n\s*<soduwork-/i, 1)[0];
  if (consultation(request) || /[?？]|只读|先别|不要|不许|禁止|不用|无需|请勿|不需要|[不别](?:写|创建|保存|生成)|[只仅](?:要|需|输出|给|返回)|先.{0,8}(?:确认|方案|问)|提示词|教程/.test(request) ||
      /\b(?:do not|don't|without|read.only|inline|only|just|no files?|before|plan|tutorial|prompt|explanation|example)\b/i.test(request)) return '';
  if (sceneRequest(request)) return 'scene';
  if (/^(?:(?:请|帮我|给我|麻烦|你|现在|直接)\s*)*(?:新建|创建|制作|生成|写|做)|^(?:please\s+)?(?:create|make|generate|write|build)\b/i.test(request) &&
      /网页|页面|文件|文档|脚本|\b(?:html?|svg|css|javascript|markdown|csv|json|file|webpage|website|script|document)\b|\.(?:md|txt|js|ts|py)\b/i.test(request)) return 'file';
  return '';
}

function newFileRequest(value) {
  return Boolean(creationKind(value));
}

function forNewFile(context, activeTools) {
  if (!activeTools?.includes('write')) return context;
  const keep = new Set(['read', 'list', 'ls', 'find', 'glob', 'grep', 'write', 'ask_user']);
  const toolsRemoved = activeTools.filter(name => !keep.has(name)).map(name => ({ name }));
  const current = context.messages.at(-1);
  const selection = { role: 'system', content: '', toolsRemoved, timestamp: current.timestamp };
  return { ...context, messages: [...context.messages.slice(0, -1), selection, current] };
}

function namedEdit(request, file) {
  const candidate = file.replace(/\\/g, '/');
  const paths = [candidate];
  if (/^(?:\/|[a-z]:\/)/i.test(candidate)) paths.push(pathToFileURL(file).href);
  const haystack = request.replace(/\\/g, '/');
  return paths.some(value => {
    const start = haystack.indexOf(value);
    if (start < 0) return false;
    const before = haystack[start - 1] || '', after = haystack[start + value.length] || '';
    // A bare suffix must not match a different directory or a longer file.
    const prefix = haystack.slice(0, start).replace(/file:\/\/\/$/i, '');
    if ((/[\w.\/-]/.test(before) && !haystack.slice(0, start).endsWith('file:///')) || /[\w.\/%-]/.test(after)) return false;
    // "Read source.md, then update the website" names an input rather than
    // the file to change. Require the edit verb to govern this target, or a
    // leading path followed by an explicit reference back to this file.
    const tail = haystack.slice(start + value.length);
    return /(?:修改|改进|完善|优化|修复|调整|润色|\b(?:edit|modify|improve|refine|fix|update))\s*(?:一下|the(?: file)?)?\s*[`"'「]?$/i.test(prefix) ||
      (!prefix.trim() && /(?:这(?:个|份|段|页)|此(?:文件|页)|\b(?:this|it)\b)/i.test(tail) && editRequest.test(tail));
  });
}

function firstText(message) {
  if (typeof message?.content === 'string') return message.content;
  return Array.isArray(message?.content) ? message.content.find(block => block.type === 'text')?.text || '' : '';
}

function forReadFile(context, originalIndex, activeTools) {
  if (originalIndex < 0 || !activeTools?.includes('edit') || !activeTools.includes('write')) return context;
  const original = context.messages[originalIndex];
  if (Array.isArray(original.content) && original.content.filter(block => block.type === 'text' && block.text?.trim()).length !== 1) return context;
  // Take the user's instruction, before any SoduWork-generated context.
  const request = visiblePrompt(firstText(original)).split(/\n\s*<soduwork-/i, 1)[0];
  if (!editRequest.test(request) || consultation(request) || otherIntent.test(request) || requiresWrite.test(request)) return context;

  const reads = new Map(), targets = new Set();
  for (const message of context.messages.slice(originalIndex + 1)) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const call of message.content) {
        if (call.type !== 'toolCall') continue;
        if (call.name === 'write' || call.name === 'edit') return context;
        const file = call.arguments?.path;
        if (call.name === 'read' && typeof file === 'string' && file && file.length <= 1024 &&
            !/[\x00-\x1f\x7f]/.test(file)) reads.set(call.id, file);
      }
    }
    if (message.role !== 'toolResult' || message.toolName !== 'read' || message.isError !== false) continue;
    const file = reads.get(message.toolCallId);
    if (!file || !Array.isArray(message.content)) continue;
    if (/(?:^|[\\/])SKILL\.md$/i.test(file) &&
        message.content.some(block => block.type === 'text' && requiresWrite.test(block.text))) return context;
    if (namedEdit(request, file) && message.content.some(block => block.type === 'text' && block.text?.trim()) &&
        !message.content.some(block => block.type === 'image')) targets.add(file);
  }
  if (targets.size !== 1) return context;
  const file = targets.values().next().value;
  const instruction = '已成功读取用户指定的现有文件 ' + JSON.stringify(file) +
    '。先用已有读取结果选定一处可独立验证的局部改动；若仍需修改，用 edit 只替换这一小段。' +
    '若原文已变，仅读取相关范围后再决定。保留已有成果，遵循原请求、权限及审批。';
  const current = context.messages.at(-1);
  const contentBlocks = typeof current.content === 'string' ? [{ type: 'text', text: current.content }] : current.content;
  // Pi declares its tool catalogue through system-message deltas. This
  // transient delta changes only the current model request; the executable
  // registry, permission checks, and persistent transcript stay intact.
  const selection = { role: 'system', content: '', toolsRemoved: [{ name: 'write' }], timestamp: current.timestamp };
  return { ...context, messages: [...context.messages.slice(0, -1), selection,
    { ...current, content: [...contentBlocks, { type: 'text', text: instruction }] }] };
}

function reasoningCutoff(message) {
  return message?.role === 'assistant' && message.stopReason === 'length' && Array.isArray(message.content) &&
    message.content.some(block => block.type === 'thinking') &&
    message.content.every(block => block.type === 'thinking' || block.type === 'text' && !block.text?.trim());
}

function exactControl(row, text) {
  return row?.role === 'user' && firstText(row) === text &&
    (typeof row.content === 'string' || row.content.length === 1);
}

// Strip only a complete guide generated by connector-turn. A correction or
// attachment following a literal marker must not turn into a bare "continue".
function withoutConnectorGuide(text) {
  if (!text.endsWith(connectors.END)) return text;
  const start = text.lastIndexOf('\n\n' + connectors.START);
  if (start < 0) return text;
  const visible = text.slice(0, start);
  try {
    const guide = JSON.parse(text.slice(start + 2 + connectors.START.length, -connectors.END.length));
    if (typeof guide?.runtimeGuide === 'string' && connectors.augment(visible, guide.runtimeGuide) === text) return visible;
  } catch { /* Ordinary text. */ }
  return text;
}

function resume(context, session) {
  const messages = context.messages, latest = messages.findLastIndex(row => row.role === 'user');
  const user = messages[latest];
  const followup = firstText(user);
  const command = followup.trim().split('\n', 1)[0].trim();
  if (!/^(?:继续|接着做|continue|please continue)[。.!！]?$/i.test(command)) return context;
  if (Array.isArray(user.content) && (user.content.some(block => block.type !== 'text') ||
      user.content.filter(block => block.text?.trim()).length !== 1)) return context;
  // tool-context can append a transient reminder after the persisted prompt.
  // Match the exact reminder for this session, and keep it on the wire.
  let prompt = followup;
  if (prompt.includes('\n\n')) {
    const guide = require('../conversation/agent-contract').skillReminder(session.resourceLoader?.getSkills?.()?.skills || []);
    if (guide && prompt.endsWith('\n\n' + guide)) prompt = prompt.slice(0, -guide.length - 2);
  }
  if (withoutConnectorGuide(prompt).trim() !== command) return context;
  // Pi can omit both length-stopped messages from the provider context on
  // reopen. Read stop reasons from this same session's active archive branch.
  const archive = session.sessionManager?.getBranch?.().filter(row => row.type === 'message' && row.message.role !== 'system')
    .map(row => row.message);
  if (!archive) return context;
  const sent = archive.findLastIndex(row => row.role === 'user' && row.timestamp === user.timestamp &&
    firstText(row) === prompt);
  if (sent < 0 && latest !== messages.length - 1) return context;
  let end = sent < 0 ? archive.length : sent;
  const { continuationPrompt } = require('./output-continuation');
  const start = continuationPrompt(2, 'start-file');
  // Older archives ended after the ordinary retry. Both shapes require
  // consecutive cutoffs and exact internal controls on this same branch.
  const triedStart = reasoningCutoff(archive[end - 1]) && exactControl(archive[end - 2], start);
  if (triedStart) end -= 2;
  const [first, retry, second] = archive.slice(Math.max(0, end - 3), end);
  if (!reasoningCutoff(second) || !reasoningCutoff(first) || retry?.role !== 'user') return context;
  // Only skip our own exact recovery prompt. A user correction or an
  // intervening tool result starts a different conversation boundary.
  const expected = firstText(retry);
  const draft = expected === continuationPrompt(1, 'draft-file');
  if (!exactControl(retry, expected) || (!draft && expected !== continuationPrompt(1, 'reasoning-limit'))) return context;
  const saved = archive.slice(0, end - 3).findLast(row => row.role === 'user');
  if (!saved) return context;
  const original = messages.slice(0, latest).findLastIndex(row => row.role === 'user' &&
    row.timestamp === saved.timestamp && firstText(row) === firstText(saved));
  if (original < 0) return context;
  const active = session.getActiveToolNames?.();
  if (archive[end - 4] === saved && newFileRequest(firstText(saved)) && active?.includes('write')) {
    const between = messages.slice(original + 1, latest);
    if (!between.every(row => reasoningCutoff(row) || exactControl(row, expected) ||
        triedStart && exactControl(row, start))) return context;
    const content = messages[original].content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const task = blocks.map(block => block.type === 'text' ? { ...block, text: withoutConnectorGuide(block.text) } : block);
    const resumed = { ...user, content: [...task, { type: 'text', text: followup + '\n' + start }] };
    const turn = { ...context, messages: [...messages.slice(0, original), resumed, ...messages.slice(latest + 1)] };
    return latest === messages.length - 1 ? forNewFile(turn, active) : turn;
  }
  if (triedStart || draft) return context;
  const turn = { ...context, messages: messages.slice(0, latest + 1) };
  const focused = forReadFile(turn, original, active);
  if (focused === turn) return context;
  const projected = latest === messages.length - 1 ? focused.messages : messages;
  return { ...context, messages: projected.filter(row => !reasoningCutoff(row) ||
    row.timestamp !== first.timestamp && row.timestamp !== second.timestamp) };
}

module.exports = { creationKind, newFileRequest, exactControl, forNewFile, forReadFile, resume };
