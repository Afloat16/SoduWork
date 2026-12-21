'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const attachments = require('./attachments');
const credentials = require('../../core/creation-credentials');
const { secretWarning } = require('./creation-turn.cjs');
const { decodePrefix } = require('../conversation/material-text.cjs');

function inspect(name, bytes, connector, nested = false) {
  if (credentials.sensitiveFile(name) || credentials.contains(name)) throw Error(secretWarning);
  if (/\.(?:zip|skill|soduwork-plugin)$/i.test(name) ||
      (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50 && !/\.(?:xlsx|pptx|docx)$/i.test(name))) {
    if (nested) throw Error('请解压后只提供已脱敏的示例文件。');
    let entries;
    try { entries = require('../plugin-package-reader.cjs')._readEntries(bytes); }
    catch { throw Error('无法安全检查这个压缩包，请解压后只提供已脱敏的示例文件。'); }
    for (const [entry, content] of entries) inspect(entry, content, connector, true);
    return;
  }
  // Check plain text, including UTF-16 exports. A binary file passing this
  // filter is not a guarantee that its embedded content is free of secrets.
  const bom = bytes.length >= 2 && [0xfffe, 0xfeff].includes(bytes.readUInt16LE(0));
  if (!bom && bytes.subarray(0, 4096).includes(0)) return;
  const text = decodePrefix(bytes);
  const html = connector && /\.html?$/i.test(name);
  const contains = html ? credentials.containsHtml : credentials.contains;
  if (contains(text) || connector && credentials.privateDocument(text, html)) throw Error(secretWarning);
}

// Stage only the exact bytes inspected here. Reopening a user-selected path
// after validation would let a changed file bypass the credential check.
async function prepare(items, connector = false) {
  if (!Array.isArray(items) || !items.length) return [];
  let remaining = attachments.MAX_BYTES;
  const result = [];
  for (const item of items.slice(0, attachments.MAX_FILES)) {
    const source = String(item?.path || '');
    const name = String(item?.name || path.basename(source) || '粘贴附件');
    if ([name, source, item?.filename].some(value => credentials.sensitiveFile(value) || credentials.contains(value)))
      throw Error(secretWarning);
    let data = attachments.bytesFromTransport(item?.data);
    if (!data) {
      try {
        const file = await fs.realpath(source);
        if (credentials.sensitiveFile(file) || credentials.contains(file)) throw Error();
        const input = await attachments.openInput(file, size => size <= remaining);
        try {
          data = await require('node:stream/consumers').buffer(input.file.createReadStream({ start: 0, end: input.stat.size }));
          await input.verify();
          if (data.length !== input.stat.size) throw Error();
        } finally { await input.file.close(); }
      } catch { throw Error('无法安全检查这个附件，请只提供可读取且已脱敏的示例文件。'); }
    }
    remaining -= data.length;
    if (remaining < 0) throw Error('附件总大小超过 256 MB，请减少文件后重试。');
    inspect(name, data, connector);
    result.push({ ...item, name, data });
  }
  return result;
}

module.exports = { prepare };
