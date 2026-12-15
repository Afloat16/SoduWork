'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { MARKER, lastAssistantText } = require('./output-continuation');
const namedFiles = require('../../core/named-deliverables');

const DRAW = /^(?:(?:请|帮我|给我|麻烦|再|能不能|可以)\s*)*(?:绘制|画(?!面|质|风|法|笔|师|家))|^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:draw|paint|illustrate)\s+/i;
const MAKE_IMAGE = /^(?:(?:请|帮我|给我|麻烦|再|能不能|可以)\s*)*(?:生成|制作|创作|设计)[^。！？\n]{0,80}(?:图片|图像|插画|插图|海报|图(?=$|[，。！？\s]))|^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:create|make|generate)\s+[^.!?\n]{0,80}\b(?:image|illustration|poster|drawing)\b/i;
const IMAGE_SOFTWARE = /(?:图片|图像|插画|海报)[^。！？的\n]{0,12}(?:工具|软件|平台|应用|系统|器)|\b(?:image|illustration|poster|drawing)[ -]+(?:(?:processing|editing|sharing|compression) )?(?:viewer|reader|editor|generator|tool|app|platform|library|software)\b/i;
const INLINE = /怎么|如何|提示词|教程|字符画|表情符号|(?:输出|提供|生成|给我|只要)(?:源|示例|SVG\s*)?代码|(?:不要|无需)(?:生成|绘制|画)|(?:只要|只需)(?:文字|链接)|\b(?:ascii|emoji|mermaid|inline|tutorial|prompt for|code snippet|source code|draw (?:inspiration|a conclusion|the conclusion))\b/i;
const OTHER_FORMAT = /\b(?:bmp|avif|tiff?|ico|psd|heic|heif|apng|jxl)\b/i;
const FORMATS = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.svg': 'image/svg+xml' };
const RECOVERY = [
  MARKER,
  '本轮尚无工具写入图片的记录。请用当前会话已授权的工具创作用户要求的原图，并保存至本轮成果目录。可以使用可用的生图工具，也可以直接绘制本地图片。完成后给出真实文件的相对链接；无法完成时请说明原因。不要把下载或引用的素材当作原图。',
  '</soduwork-internal-output-continue>',
].join('\n');

function requested(text) {
  const value = String(text || '').trim();
  return value.length <= 2048 && !INLINE.test(value) && !OTHER_FORMAT.test(value) &&
    (DRAW.test(value) || MAKE_IMAGE.test(value) && !IMAGE_SOFTWARE.test(value));
}

function requestedType(text) {
  const match = /(?:导出|保存|输出|存)(?:成|为)?\s*(png|jpe?g|gif|webp|svg)\b|\b(png|jpe?g|gif|webp|svg)\s*格式|\b(?:as|in)\s+(?:an?\s+)?(png|jpe?g|gif|webp|svg)\b/i.exec(text);
  return match && FORMATS['.' + (match[1] || match[2] || match[3]).toLowerCase()];
}

function needsFile(state, firstMessage) {
  if (state.lastStopReason !== 'stop') return false;
  // A reference may accompany an honest limitation or request for input.
  // URL query strings and media declarations are not clarification questions.
  const prose = lastAssistantText({ state }, firstMessage).slice(0, 32768)
    .replace(/```[\s\S]*?(?:```|$)|https?:\/\/[^\s)>"']+|\{[^\n]*\}/gi, ' ');
  const claimed = /(?:已(?:经)?|成功)(?:为你|帮你)?(?:生成|绘制|创建|画好|保存)|(?:画好|做好|画完)了|\b(?:I(?:'ve| have)? (?:drawn|generated|created|saved)|(?:image|drawing) is ready)\b/i.test(prose);
  if (claimed) return true;
  const blocked = /(?:无法|不能|没法|未能|没有办法|尚未能)(?:实际|直接|为你|继续|在[^，。\n]{1,24})*(?:绘制|生成|创建|画|保存|使用.{0,10}(?:工具|模型))|(?:生图|图片生成)(?:工具|模型)?(?:失败|不可用|未配置)|\b(?:unable to|cannot|can't|could not|couldn't) (?:generate|create|draw|paint|save)\b/i;
  if (blocked.test(prose)) return false;
  const question = /(?:你(?:希望|想|喜欢|需要|偏好)|想要什么|请(?:先)?(?:告诉|确认|选择|提供)|需要.{0,8}确认)[^。！？?\n]{0,140}[?？]|\b(?:which|what|would you|do you|could you|can you)\b[^.!?\n]{0,180}\?/i.exec(prose);
  if (!question) return true;
  // Asking about changes after presenting a result is not a clarification.
  const before = prose.slice(0, question.index);
  if (/成品|作品如下|\bhere(?:'s| is| are)\s+(?:the|your)\s+(?:new |original )?(?:illustration|drawing|artwork|poster)\b/i.test(before))
    return true;
  return /[。.!！]/.test(before) && !/参考|开始|先确认|为了|需要|可以画|\b(?:reference|before|clarif\w*|to (?:draw|create))\b/i.test(before);
}

const readOnly = new Set(['read', 'ls', 'grep', 'find']);
function canCorrect(ctx, tools) {
  const mode = ctx.accessPolicy?.mode || (ctx.opts.readOnly ? 'readonly' : '');
  return mode !== 'readonly' && tools.every(tool => readOnly.has(tool.name) && tool.state === 'done') &&
    ctx.piSession.getActiveToolNames().some(name => ['generate_image', 'write', 'bash'].includes(name));
}

function writesPath(tool, file, ctx) {
  if (!['write', 'edit'].includes(tool.name) || typeof tool.args?.path !== 'string') return false;
  const target = path.resolve(ctx.effectiveCwd, tool.args.path);
  if (!path.relative(target, file.path)) return true;
  const project = ctx.opts.deliveryWorkspace?.projectRoot;
  if (project) {
    // Journals use the verified project root; native tools may retain its original spelling.
    const relative = path.relative(project, file.path);
    if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..' &&
        !path.relative(target, path.join(ctx.effectiveCwd, relative))) return true;
  }
  return !path.relative(path.basename(target), file.name) && require('../conversation/file-change-journal')
    .matchesRoot(path.dirname(target), path.dirname(file.path));
}

function onlyTransfersOrReads(command) {
  // Recognize direct transfers, including common directory setup around
  // them. An image editor or rendering pipeline can still produce a drawing.
  const steps = command.trim().split(/\s*(?:&&|\|\||[;\n])\s*/).filter(Boolean);
  const transfer = /^(?:cp|copy|copy-item|curl(?:\.exe)?|wget|invoke-webrequest|iwr|start-bitstransfer)\s/i;
  const read = /^(?:cd|mkdir|new-item|ls|dir|echo|printf|stat|pwd|set-location|file|identify|cat|head|tail|test|md5sum|sha256sum|get-item|get-filehash)\b/i;
  if (steps.length && steps.every(step => transfer.test(step) || read.test(step)) &&
      (steps.some(step => transfer.test(step)) || !command.includes('>'))) return true;
  const copied = /\b(?:shutil\.(?:copy|copy2|copyfile)|urllib\.request\.urlretrieve|(?:fs\.)?copyFile(?:Sync)?)\s*\(/i.test(command);
  const downloaded = /\b(?:requests\.get|urllib\.request\.urlopen|fetch)\s*\(/i.test(command) &&
    /\b(?:write_bytes|writeFile(?:Sync)?|write|createWriteStream)\s*\(/i.test(command);
  return (copied || downloaded) && !/(?:\b(?:ImageDraw|canvas|sharp|cairo|matplotlib|render|drawImage)\b|\.save\s*\()/i.test(command);
}

function associated(tool, file, ctx, tools) {
  const relative = file.relative;
  const staged = ctx.opts.deliveryWorkspace && '.soduwork-drafts/' + ctx.opts.deliveryWorkspace.key + '/' + relative;
  const paths = [relative, './' + relative, staged, staged && './' + staged, file.path].filter(Boolean);
  const names = text => paths.some(name => namedFiles.namesFile(String(text || '').replaceAll('\\', '/'), name.replaceAll('\\', '/')));
  const args = tool.args || {};
  if (tool.name === 'write' || tool.name === 'edit') return writesPath(tool, file, ctx);
  if (!['bash', 'shell', 'exec_command'].includes(tool.name)) return names(tool.result);
  const command = String(args.command || args.cmd || '').replaceAll('\\', '/');
  if (onlyTransfersOrReads(command)) return false;
  if (names(command) || names(tool.result)) return true;
  // A shell may run a script written earlier in this turn. Bind both the
  // script invocation and its output filename, not an arbitrary shell call.
  return tools.some(script => script.name === 'write' && script.args?.path &&
    namedFiles.namesFile(command, script.args.path.replaceAll('\\', '/')) &&
    !onlyTransfersOrReads(String(script.args.content || '')) && names(script.args.content));
}

function stagedDrawing(file, digest, ctx, tools, journal) {
  if (!tools.some(tool => onlyTransfersOrReads(String(tool.args?.command || tool.args?.cmd || '')))) return false;
  return [journal, ctx.handle.fileChanges].some(source => source && !source.truncated && source.files.some(row => {
    if (row.after?.hash !== digest) return false;
    const original = { name: path.basename(row.path), relative: row.path, path: path.join(source.cwd, row.path) };
    return path.relative(original.path, file.path) && tools.some(tool => associated(tool, original, ctx, tools));
  }));
}

async function verify(ctx, toolFrom, firstMessage, userText, stopped) {
  const tools = ctx.acc.state.tools.slice(toolFrom).filter(tool => tool.state === 'done' && !readOnly.has(tool.name));
  if (!tools.length) return null;
  const scanned = await ctx.handle.outputSnapshotAsync();
  const outputRoot = ctx.outputRoot;
  const root = require('node:fs').realpathSync.native(outputRoot);
  const journal = scanned.fileChanges;
  const changes = new Map((journal && !journal.truncated ? journal.files : []).filter(row => row.after).map(row => [row.path, row.after.hash]));
  const answer = lastAssistantText(ctx.acc, firstMessage);
  const refs = require('../conversation/delivery-contract').replyReferences(outputRoot, answer, scanned.files);
  const files = require('../conversation/device-history-artifacts.cjs');
  const storage = require('../conversation/device-artifact-archive.cjs');
  const validation = require('./local-image-validation.cjs');
  const versions = require('../conversation/runtime-artifacts.cjs');
  const signal = AbortSignal.timeout(30000);
  const expected = requestedType(userText);
  for (const file of scanned.files) {
    const type = FORMATS[path.extname(file.relative).toLowerCase()];
    if (!type || expected && expected !== type || file.unverifiedTurnReceipt || !file.size || file.size > validation.MAX_BYTES ||
        namedFiles.inProcessDirectory(file.relative)) continue;
    if (stopped() || signal.aborted) break;
    const produced = require('./image-generation-tool.cjs').fileStamp(ctx, file.relative);
    const digest = changes.get(file.relative);
    const associatedChange = digest && (tools.some(tool => associated(tool, file, ctx, tools)) ||
      stagedDrawing(file, digest, ctx, tools, journal));
    const write = tools.findLast(tool => tool.name === 'write' && writesPath(tool, file, ctx));
    if (!produced && !associatedChange && !write) continue;
    try {
      const stat = files.stable(root, file.relative);
      if (!stat || Number(stat.size) !== file.size) continue;
      const stamp = versions.stamp(stat), generated = versions.same(produced, stamp);
      if (!generated && !associatedChange && !write) continue;
      const bytes = await storage.readVersion(root, file.relative, stamp);
      const written = bytes && typeof write?.args.content === 'string' && bytes.equals(Buffer.from(write.args.content));
      if (bytes && (generated || written || associatedChange && crypto.createHash('sha256').update(bytes).digest('hex') === changes.get(file.relative)) &&
          await validation.validate(bytes, signal, type) === type) {
        const shown = refs.linked.has(path.resolve(file.path)) || scanned.delivery?.items?.some(item => item.path === file.path);
        const target = file.relative.split('/').map(encodeURIComponent).join('/').replace(/[()]/g, char =>
          '%' + char.charCodeAt(0).toString(16));
        return { link: shown ? '' : '[' + file.name.replace(/[\\[\]]/g, '\\$&') + '](' + target + ')' };
      }
    } catch { /* Unreadable or invalid image bytes cannot verify delivery. */ }
  }
  return null;
}

module.exports = { requested, needsFile, canCorrect, verify, RECOVERY };
