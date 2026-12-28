'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { MARKER, lastAssistantText } = require('./output-continuation');
const namedFiles = require('../../core/named-deliverables');
const { formatExclusions } = require('../conversation/delivery-selection');
const floorPlans = require('../../core/floor-plan-request');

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

// The drawing can be the content of a page or document. Look for an
// output instruction, not just a format in the subject or a reference.
function outputPattern(formats) {
  return new RegExp(
    String.raw`(?:导出|保存|输出|交付|只要|给我|制作|生成|做成|制成|存成|格式|形式|用|以|[,;\n]|\b(?:as|in|using|with|into)\s+)` +
    String.raw`\s*(?:为|成|是|:|an?\s+)?\s*(?:一[个份张]\s*)?(?:单文件|单页|(?:single(?:[- ]file)?|standalone)\s+)?(?:[^\s,;]{1,80}\.)?` + formats +
    '|' + formats + String.raw`\s*(?:格式|文件|页面|网页|形式|版本|内嵌|实现|format\b)`, 'i');
}
const pageFormat = String.raw`(?:\b(?:html5?|htm|web\s*page)\b|网页)`;
const pageOutput = outputPattern(pageFormat);
const imageFormat = String.raw`\b(png|jpe?g|gif|webp|svg)\b`;
const joinFormats = String.raw`\s*(?:和|与|及|、|\band\b)\s*`;
const separate = /分别|各一份|各一个|\b(?:both|separately)\b/i;
const pair = new RegExp(pageFormat + joinFormats + imageFormat + '|' + imageFormat + joinFormats + pageFormat, 'i');
const documentOutput = outputPattern(String.raw`(?:\b(?:pdf|docx?|word|pptx?|powerpoint|markdown|md|xlsx?|excel)\b|幻灯片|演示文稿)`);

function outputIntent(value) {
  const { positive } = formatExclusions(value.normalize('NFKC'));
  // A reference may be followed immediately by the actual output instruction.
  const output = positive.replace(/\b\w+\b\s*(?:作为|用作|仅供|仅作|作)\s*(?:参考|背景|素材)/gi, '')
    .replace(/(?:参考|根据|\b(?:from|based on)\b)(?:(?!生成|输出|导出|保存|制作|做成|\b(?:export|save|as)\b)[^,;。!?\n])*/gi, '')
    .replace(/(?:不需要|无需|不用|不要|别用|\b(?:not|no)\b)[^,;。!?\n]*/gi, '');
  return { positive, output };
}

function target(text) {
  const value = String(text || '').trim();
  if (value.length > 2048 || !(DRAW.test(value) || MAKE_IMAGE.test(value) && !IMAGE_SOFTWARE.test(value))) return '';
  const { positive, output } = outputIntent(value);
  const page = pageOutput.test(output) || /[\u4e00-\u9fff]\s+html5?\s*[。.!]?\s*$/i.test(output);
  const request = page ? positive.replace(/\binline\s+svg\b/gi, 'embedded SVG') : value;
  if (INLINE.test(request) || OTHER_FORMAT.test(output) || /\bhtml5?\s*(?:源码|源?代码|code\b)/i.test(output)) return '';
  if (separate.test(output) && pair.test(output)) return 'both';
  if (requestedType(output) || /\b(?:png|jpe?g|webp|gif)\b/i.test(output)) return 'image';
  if (documentOutput.test(output)) return '';
  return page || floorPlans.matches(output) ? 'html' : 'image';
}

function requested(text) {
  return ['image', 'both'].includes(target(text));
}

function requestedType(text) {
  const match = separate.test(text) && pair.exec(text) ||
    /(?:导出|保存|输出|存)(?:成|为)?\s*(png|jpe?g|gif|webp|svg)\b|\b(png|jpe?g|gif|webp|svg)\s*格式|\b(?:as|in|export|save|separate)\s+(?:an?\s+)?(png|jpe?g|gif|webp|svg)\b/i.exec(text);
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
  const blocked = /(?:无法|不能|没法|未能|没有办法|尚未能)(?:实际|直接|为你|继续|在[^，。\n]{1,24})*(?:绘制|生成|创建|画|保存|写入|使用.{0,10}(?:工具|模型))|(?:生图|图片生成)(?:工具|模型)?(?:失败|不可用|未配置)|\b(?:unable to|cannot|can't|could not|couldn't) (?:generate|create|draw|paint|save|write)\b/i;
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

function excludesDrawing(command, processEvidence = false) {
  // Recognize direct transfers, including common directory setup around
  // them. An image editor or rendering pipeline can still produce a drawing.
  const steps = command.trim().split(/\s*(?:&&|\|\||[;\n])\s*/).filter(Boolean);
  const transfer = /^(?:cp|copy|copy-item|curl(?:\.exe)?|wget|invoke-webrequest|iwr|start-bitstransfer)\s/i;
  const read = /^(?:cd|mkdir|new-item|ls|dir|echo|printf|stat|pwd|set-location|file|identify|cat|head|tail|test|md5sum|sha256sum|get-item|get-filehash)\b/i;
  if (steps.length && steps.every(step => transfer.test(step) || read.test(step)) &&
      (steps.some(step => transfer.test(step)) || !command.includes('>'))) return true;
  const copied = /\b(?:shutil\.(?:copy|copy2|copyfile)|urllib\.request\.urlretrieve|(?:fs\.)?copyFile(?:Sync)?)\s*\(/i.test(command);
  const writesBytes = /\b(?:write_bytes|writeFile(?:Sync)?|write|createWriteStream)\s*\(/i.test(command);
  const downloaded = writesBytes && /\b(?:requests\.get|urllib\.request\.urlopen|fetch)\s*\(/i.test(command);
  if (processEvidence) {
    // A script can draw one file and copy or re-save another. For reserved
    // previews reject ambiguous sources, but allow verification after saving.
    const opened = command.search(/\bImage\.open\s*\(/i);
    return copied || downloaded || steps.some(step => transfer.test(step)) ||
      writesBytes && /\b(?:read_bytes|readFile(?:Sync)?)\s*\(/i.test(command) ||
      opened >= 0 && /\.save\s*\(/i.test(command.slice(opened)) ||
      /(?:screenshot|screen_capture)\s*\(|\b(?:screencapture|ImageGrab|browser\.mjs)\b/i.test(command);
  }
  return (copied || downloaded) && !/(?:\b(?:ImageDraw|canvas|sharp|cairo|matplotlib|render|drawImage)\b|\.save\s*\()/i.test(command);
}

// In the screenshot directory a path mention alone may just describe a
// verification step. Require an actual drawing operation in the invoked code.
function drawsImage(code, names, result) {
  const draws = /\b(?:savefig|svg2png|drawImage)\s*\(/i.test(code) ||
    /\b(?:ImageDraw\.Draw|Image\.new|createCanvas)\s*\(/i.test(code) &&
    /\b(?:save|writeFile(?:Sync)?|createWriteStream)\s*\(/i.test(code);
  // Join literal pathlib components. A computed path must be reported by
  // this script's invocation, never by a separate inspection command.
  return draws && (names(code.replace(/['"]\s*\)?\s*\/\s*['"]/g, '/')) || names(result));
}

function associated(tool, file, ctx, tools) {
  const relative = file.relative;
  const staged = ctx.opts.deliveryWorkspace && '.soduwork-drafts/' + ctx.opts.deliveryWorkspace.key + '/' + relative;
  const paths = [relative, './' + relative, staged, staged && './' + staged, file.path].filter(Boolean);
  const names = text => paths.some(name => namedFiles.namesFile(String(text || '').replaceAll('\\', '/'), name.replaceAll('\\', '/')));
  const args = tool.args || {};
  if (!['bash', 'shell', 'exec_command'].includes(tool.name)) {
    if (file.processEvidence) return false;
    return tool.name === 'write' || tool.name === 'edit' ? writesPath(tool, file, ctx) : names(tool.result);
  }
  const command = String(args.command || args.cmd || '').replaceAll('\\', '/');
  if (excludesDrawing(command, file.processEvidence)) return false;
  // A shell may run a script written earlier in this turn. Bind both the
  // script invocation and its output filename, not an arbitrary shell call.
  const invoked = script => script.name === 'write' && typeof script.args?.path === 'string' &&
    namedFiles.namesFile(command, script.args.path.replaceAll('\\', '/'));
  if (file.processEvidence) {
    if (drawsImage(command, names, tool.result)) return true;
    const script = tools.slice(0, tools.indexOf(tool)).findLast(invoked);
    const code = script?.args.content;
    return typeof code === 'string' && !excludesDrawing(code, true) && drawsImage(code, names, tool.result);
  }
  return names(command) || names(tool.result) || tools.some(script => invoked(script) &&
    !excludesDrawing(String(script.args.content || '')) && names(script.args.content));
}

function stagedDrawing(file, digest, ctx, tools, journal) {
  if (!tools.some(tool => excludesDrawing(String(tool.args?.command || tool.args?.cmd || '')))) return false;
  return [journal, ctx.handle.fileChanges].some(source => source && !source.truncated && source.files.some(row => {
    if (row.after?.hash !== digest) return false;
    const original = { name: path.basename(row.path), relative: row.path, path: path.join(source.cwd, row.path) };
    return path.relative(original.path, file.path) && tools.some(tool => associated(tool, original, ctx, tools));
  }));
}

// Match the Runner's bounded standalone page check, including Windows
// writers that emit a UTF-16 BOM. A drawing need not use any particular tag.
function isPage(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
    bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return /<!doctype\s+html\b|<(?:html|body|main)\b/i.test(new TextDecoder(encoding).decode(bytes.subarray(0, 65536)));
}

async function verify(ctx, toolFrom, firstMessage, userText, stopped, kind = target(userText)) {
  const tools = ctx.acc.state.tools.slice(toolFrom).filter(tool => tool.state === 'done' && !readOnly.has(tool.name));
  if (!tools.length) return null;
  const scanned = await ctx.handle.outputSnapshotAsync();
  const outputRoot = ctx.outputRoot;
  const root = require('node:fs').realpathSync.native(outputRoot);
  const journal = scanned.fileChanges;
  const changes = new Map((journal && !journal.truncated ? journal.files : []).filter(row => row.after).map(row => [row.path, row.after.hash]));
  const answer = lastAssistantText(ctx.acc, firstMessage);
  // Some drawing scripts save the final raster beside verification shots.
  // Check only the bounded, previewable inventory for this workspace. Never
  // promote its files into ordinary deliveries or trust a reply as proof.
  const candidates = scanned.files.filter(file => !file.processEvidence);
  if (/\.soduwork[/\\]evidence[/\\]/.test(answer) && journal?.turnId && !journal.truncated &&
      require('../conversation/file-change-journal').matchesRoot(root, journal.cwd)) {
    const changed = new Set(journal.files.filter(row => ['created', 'modified'].includes(row.action) &&
      row.after?.exists && row.path === row.after.path).map(row => row.path));
    const evidence = require('../conversation/screenshot-evidence');
    const captures = evidence.toolPaths(ctx.effectiveCwd, tools);
    for (const file of evidence.collect(outputRoot, { since: scanned.since })) {
      const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
      if (changed.has(file.relative) && !captures.has(key)) candidates.push(file);
    }
  }
  const refs = require('../conversation/delivery-contract').replyReferences(outputRoot, answer, candidates);
  const files = require('../conversation/device-history-artifacts.cjs');
  const storage = require('../conversation/device-artifact-archive.cjs');
  const validation = require('./local-image-validation.cjs');
  const versions = require('../conversation/runtime-artifacts.cjs');
  const signal = AbortSignal.timeout(30000);
  const expected = kind === 'html' ? null : requestedType(outputIntent(userText).output);
  const pending = new Set(kind === 'both' ? ['html', 'image'] : [kind]);
  const links = [];
  for (const file of candidates) {
    const ext = path.extname(file.relative).toLowerCase();
    const page = /^\.html?$/.test(ext);
    const type = FORMATS[ext];
    if (!pending.has(page ? 'html' : 'image')) continue;
    if (page ? file.processEvidence : !type || expected && expected !== type) continue;
    if (file.unverifiedTurnReceipt || !file.size || file.size > validation.MAX_BYTES) continue;
    if (stopped() || signal.aborted) break;
    let produced, write;
    if (file.processEvidence) {
      if (refs.previews.has(file.path) ||
          !(refs.linked.has(file.path) || refs.named.has(file.path) || refs.embedded.has(file.path))) continue;
    } else {
      if (namedFiles.inProcessDirectory(file.relative)) continue;
      produced = require('./image-generation-tool.cjs').fileStamp(ctx, file.relative);
      write = tools.findLast(tool => tool.name === 'write' && writesPath(tool, file, ctx));
    }
    const digest = changes.get(file.relative);
    const associatedChange = digest && (tools.some(tool => associated(tool, file, ctx, tools)) ||
      !file.processEvidence && stagedDrawing(file, digest, ctx, tools, journal));
    if (!produced && !associatedChange && !write) continue;
    try {
      const stat = files.stable(root, file.relative);
      if (!stat || Number(stat.size) !== file.size) continue;
      const stamp = versions.stamp(stat), generated = versions.same(produced, stamp);
      if (!generated && !associatedChange && !write) continue;
      const bytes = await storage.readVersion(root, file.relative, stamp);
      const written = bytes && typeof write?.args.content === 'string' && bytes.equals(Buffer.from(write.args.content));
      if (bytes && (generated || written || associatedChange && crypto.createHash('sha256').update(bytes).digest('hex') === digest) &&
          (page ? isPage(bytes) : await validation.validate(bytes, signal, type) === type)) {
        const shown = refs.linked.has(path.resolve(file.path)) || scanned.delivery?.items?.some(item => item.path === file.path);
        const target = file.relative.split('/').map(encodeURIComponent).join('/').replace(/[()]/g, char =>
          '%' + char.charCodeAt(0).toString(16));
        if (!shown) links.push('[' + file.name.replace(/[\\[\]]/g, '\\$&') + '](' + target + ')');
        pending.delete(page ? 'html' : 'image');
        if (!pending.size) return { link: links.join('\n') };
      }
    } catch { /* Unreadable or invalid files cannot verify delivery. */ }
  }
  return kind === 'both' ? { missing: pending.has('html') ? 'html' : 'image' } : null;
}

module.exports = { target, requested, needsFile, canCorrect, verify, RECOVERY };
