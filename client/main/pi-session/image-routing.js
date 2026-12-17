'use strict';

const svg = require('../conversation/svg-source.cjs');

function isSvgBlock(block) {
  return block?.type === 'image' && svg.isSvgAttachment(block);
}

// Pre-upgrade Pi archives can contain SVG image blocks. Only change the
// request projection, keeping the stored transcript and original files intact.
function projectSvgSources(messages) {
  if (!Array.isArray(messages)) return messages;
  const { MAX_SNIPPET, MAX_TOTAL_SNIPPET } = require('../conversation/conversation-input-preparation.cjs');
  let budget = MAX_TOTAL_SNIPPET;
  let projected;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!['user', 'toolResult'].includes(message?.role) || !Array.isArray(message.content) ||
        !message.content.some(isSvgBlock)) continue;
    let remaining = message.content.filter(isSvgBlock).length;
    const content = message.content.map(block => {
      if (!isSvgBlock(block)) return block;
      const limit = Math.min(Math.floor(budget / remaining), MAX_SNIPPET);
      remaining--;
      if (!limit || typeof block.data !== 'string') return { type: 'text', text: '[SVG 源码未载入]' };
      const prefix = block.data.slice(0, Math.ceil((limit * 4 + 3) / 3) * 4);
      const bytes = Buffer.from(prefix, 'base64');
      let source;
      try { source = svg.decode(bytes, prefix.length < block.data.length); }
      catch { return { type: 'text', text: '[SVG 源码无法读取]' }; }
      const excerpt = svg.excerpt(source, limit);
      budget -= excerpt.length;
      return { type: 'text', text: svg.sourceBlock(excerpt, svg.prefixHash(bytes)) +
        (source.length > limit ? '\n[SVG 源码已截断]' : '') };
    });
    projected ||= messages.slice();
    projected[i] = { ...message, content };
  }
  return projected || messages;
}

// A legacy cached [text, image] declaration is not proof of a native route.
function isNative(model) {
  return model?.imageRouting === 'native' && model?.input?.includes('image') === true;
}

function requireAdapter(model) {
  if (model?.visionFallbackAvailable !== true) {
    throw new Error('当前所选模型未启用原生图片输入，且未配置可选的视觉适配服务。请手动选择支持图片输入的模型后重试；原图已保留，未自动更换模型。');
  }
}

function observationInputs(model, currentImages, messages, options = {}) {
  if (isNative(model)) return [];
  // Text follow-ups do not automatically re-analyze historical images.
  // New attachments still require vision; archives are never rewritten.
  if (options.allowHistoryOmission && !currentImages?.length) return [];
  const images = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!['user', 'toolResult'].includes(message?.role) || !Array.isArray(message.content)) continue;
    images.push(...message.content.filter(block => block?.type === 'image' && !isSvgBlock(block)));
  }
  images.push(...(Array.isArray(currentImages) ? currentImages : []));
  if (images.length) requireAdapter(model);
  // SDK conversion omits old tool images for text models. Observe the retained
  // context before that conversion, without rewriting the user's transcript.
  const seen = new Map();
  return images.filter(image => {
    const mime = String(image.mimeType || '').toLowerCase();
    if (!seen.has(mime)) seen.set(mime, new Set());
    const data = image.data;
    if (seen.get(mime).has(data)) return false;
    seen.get(mime).add(data);
    return true;
  });
}

function historyNotice(model, currentImages, messages) {
  if (isNative(model) || currentImages?.length) return '';
  const hasImages = (messages || []).some(message => ['user', 'toolResult'].includes(message?.role) &&
    Array.isArray(message.content) && message.content.some(block => block?.type === 'image' && !isSvgBlock(block)));
  return hasImages ? '【历史图片不可见】当前模型仅接收文字；历史原图仍保留，但本轮没有读取这些图片。按用户本轮文字继续，不要求用户为普通沟通反复切换模型；不得声称看过图片，需要视觉事实时说明限制。' : '';
}

module.exports = { isNative, requireAdapter, observationInputs, historyNotice, projectSvgSources };
