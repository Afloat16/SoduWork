'use strict';
const crypto = require('node:crypto');
const { plain } = require('./validation.cjs');
function object(payload) { if (!plain(payload)) throw Error('连接器请求内容应为对象'); }
function text(value) { if (typeof value !== 'string') throw Error('连接器请求内容应为文本'); return value; }
function mailbox(value) {
  // Accept one plain email address; reject newlines, display names, and lists to prevent header injection.
  if (typeof value !== 'string' || !/^[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)
    || value.length > 254 || value.includes('..')) throw Error('邮件地址无效，请填写单个邮箱');
  return value;
}
// Accept RFC 5322 dot-atom IDs only. Obsolete syntax and header folding in
// supplied values are unsupported. Only the encoder inserts line breaks.
function messageId(value) {
  if (value.length > 512 || !value.startsWith('<') || !value.endsWith('>')) return false;
  const parts = value.slice(1, -1).split('@');
  return parts.length === 2 && parts.every(part =>
    part.split('.').every(atom => /^[A-Za-z0-9!#$%&'*+/=?^_\x60{|}~-]+$/.test(atom)));
}
function gmailReply(reply) {
  object(reply);
  if (Object.keys(reply).length !== 4 || !['messageId', 'threadId', 'inReplyTo', 'references'].every(
    key => Object.hasOwn(reply, key) && typeof reply[key] === 'string') ||
    !/^[A-Za-z0-9_-]{10,128}$/.test(reply.messageId) || !/^[A-Za-z0-9_-]{10,128}$/.test(reply.threadId) ||
    reply.references.length > 4096) throw Error('回复邮件标识无效');
  const ids = reply.references.split(' ');
  if (ids.at(-1) !== reply.inReplyTo || new Set(ids).size !== ids.length || !ids.every(messageId))
    throw Error('回复邮件引用无效');
  const headers = ['In-Reply-To: ' + reply.inReplyTo, 'References: ' + ids[0]];
  for (const id of ids.slice(1)) {
    if (headers.at(-1).length + 1 + id.length > 78) headers.push(' ' + id);
    else headers[headers.length - 1] += ' ' + id;
  }
  return headers;
}
// Use built-in encoders only; callers cannot supply MIME types or executable serialization.
function encode(kind, payload) {
  if (kind === 'jira-issue') {
    object(payload); object(payload.fields);
    const fields = { ...payload.fields };
    if (Object.hasOwn(fields, 'description')) {
      // Build Jira v3 ADF while preserving Unicode, blank lines, and special characters as text.
      const lines = text(fields.description).split(/\r\n|\r|\n/);
      fields.description = { type: 'doc', version: 1, content: lines.map(line => ({
        type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [],
      })) };
    }
    return { body: JSON.stringify({ ...payload, fields }), contentType: 'application/json' };
  }
  if (kind === 'form') {
    object(payload);
    const entries = Object.entries(payload).filter(([, value]) => value !== undefined).map(([key, value]) => {
      if (!['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value)) throw Error('表单字段应为文本、数字或布尔值');
      return [key, String(value)];
    });
    return { body: new URLSearchParams(entries).toString(), contentType: 'application/x-www-form-urlencoded' };
  }
  if (kind === 'text') return { body: text(payload), contentType: 'text/plain; charset=utf-8' };
  if (kind === 'gmail') {
    object(payload);
    const to = mailbox(payload.to), from = mailbox(payload.from), subject = text(payload.subject), body = text(payload.body);
    // Limit Base64 lines to 76 characters per RFC 2045; split UTF-8 subjects within encoded-word limits.
    const subjects = []; let current = '';
    for (const character of subject) {
      if (Buffer.byteLength(current + character) > 42) { subjects.push(current); current = ''; }
      current += character;
    }
    if (current || !subjects.length) subjects.push(current);
    const encodedSubject = subjects.map(part => '=?UTF-8?B?' + Buffer.from(part).toString('base64') + '?=').join('\r\n ');
    const encodedBody = Buffer.from(body).toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
    const replyHeaders = Object.hasOwn(payload, 'reply') ? gmailReply(payload.reply) : [];
    const lines = ['To: ' + to, 'From: ' + from, 'Subject: ' + encodedSubject, ...replyHeaders,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', encodedBody];
    const message = { raw: Buffer.from(lines.join('\r\n')).toString('base64url') };
    if (replyHeaders.length) message.threadId = payload.reply.threadId;
    return { body: JSON.stringify(message), contentType: 'application/json' };
  }
  if (kind === 'drive-multipart') {
    object(payload);
    if (typeof payload.mimeType !== 'string' || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(payload.mimeType)) throw Error('文件 MIME 类型无效');
    const name = text(payload.name), content = text(payload.content);
    const boundary = 'soduwork_' + crypto.randomBytes(20).toString('hex');
    const body = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({ name })
      + '\r\n--' + boundary + '\r\nContent-Type: ' + payload.mimeType + '\r\n\r\n' + content + '\r\n--' + boundary + '--\r\n';
    return { body, contentType: 'multipart/related; boundary=' + boundary };
  }
  if (kind && kind !== 'json') throw Error('连接器编码尚未支持');
  return { body: JSON.stringify(payload), contentType: 'application/json' };
}
module.exports = { encode, gmailReply };
