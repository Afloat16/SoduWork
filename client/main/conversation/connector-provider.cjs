'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { assertNoLinks } = require('../plugin-resources');
const providers = new Map();
function bundled() {
  const root = process.resourcesPath && !process.defaultApp ? process.resourcesPath : path.resolve(__dirname, '../../..');
  return path.join(root, 'skills/mcp-tools/connectors');
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (obj, keys) => plain(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const field = value => typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/.test(value) &&
  !['__proto__', 'constructor', 'prototype'].includes(value);
function validResult(rule, tools) {
  const keys = ['list', 'items', 'id', 'get', 'argument'];
  if (!plain(rule) || !keys.every(k => field(rule[k])) || rule.list === rule.get) return false;
  const list = tools.get(rule.list), get = tools.get(rule.get);
  if (![list, get].every(t => t?.readOnly === true && ['GET', 'POST'].includes(t.method) &&
    t.inputSchema?.type === 'object' && plain(t.inputSchema.properties) && Array.isArray(t.inputSchema.required))) return false;
  const arg = rule.argument;
  if (!['string', 'integer'].includes(get.inputSchema.properties[arg]?.type) ||
      get.inputSchema.required.length !== 1 || get.inputSchema.required[0] !== arg ||
      typeof get.path !== 'string' || !get.path.includes('{' + arg + '}')) return false;
  if (!Object.hasOwn(rule, 'page')) return exact(rule, keys);
  const page = rule.page;
  if (!exact(rule, [...keys, 'page']) || !exact(page, ['argument', 'next'])) return false;
  const next = page.next;
  if (Array.isArray(next) && (next.length < 2 || next.length > 4)) return false;
  const path = Array.isArray(next) ? next : [next];
  return path.every(field) && path[0] !== rule.items && field(page.argument) &&
    list.inputSchema.properties[page.argument]?.type === 'string' &&
    !list.inputSchema.required.includes(page.argument) &&
    (plain(list.query) && Object.values(list.query).includes(page.argument) ||
     plain(list.body) && Object.values(list.body).includes('$' + page.argument));
}

function mailPreview(id, tool) {
  const schema = tool.inputSchema;
  const strings = (input, keys) => plain(input?.properties) && Array.isArray(input.required) &&
    input.required.length === keys.length && keys.every(k => input.required.includes(k) && input.properties[k]?.type === 'string');
  const base = ['from', 'to', 'subject', 'body'];
  if (!strings(schema, base)) return false;
  const fields = Object.keys(schema.properties);
  if (!exact(tool.body, fields) || !fields.every(key => tool.body[key] === '$' + key)) return false;
  if (exact(schema.properties, base)) return true;
  const reply = schema.properties.reply;
  const keys = ['messageId', 'threadId', 'inReplyTo', 'references'];
  return id === 'gmail' && tool.bodyEncoding === 'gmail' &&
    exact(schema.properties, [...base, 'reply']) && reply?.type === 'object' && reply.additionalProperties === false &&
    strings(reply, keys) && exact(reply.properties, keys);
}

// Keep the supported declarations aligned with connector_catalog.load_provider.
function validConversation(doc) {
  const tools = new Map();
  for (const tool of doc.tools) {
    if (!plain(tool) || typeof tool.name !== 'string' || tools.has(tool.name) || typeof tool.readOnly !== 'boolean') return false;
    tools.set(tool.name, tool);
  }
  if (Object.hasOwn(doc, 'conversationResult') && !validResult(doc.conversationResult, tools)) return false;
  if (!Object.hasOwn(doc, 'conversationWriteTool')) return true;
  const name = doc.conversationWriteTool, tool = tools.get(name);
  const supported = doc.category === '数据库' ? ['insert_row'] : ['send_message', 'create_issue', 'create_page'];
  return supported.includes(name) && tool?.readOnly === false && (name !== 'send_message' || mailPreview(doc.id, tool));
}

// Only bundled declarations can select a preview or describe result identities.
function provider(id) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,60}$/.test(id)) return;
  const file = path.join(bundled(), 'providers', id + '.json');
  if (providers.has(file)) return providers.get(file);
  let value;
  try {
    assertNoLinks(path.resolve(bundled(), '../..'), file);
    if (!fs.lstatSync(file).isFile()) throw Error();
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (doc.schemaVersion === 1 && doc.id === id && Array.isArray(doc.fields) && Array.isArray(doc.tools) &&
        doc.tools.length && validConversation(doc))
      value = doc;
  } catch { /* A missing local declaration cannot enable new capabilities. */ }
  if (providers.size >= 128) providers.delete(providers.keys().next().value);
  providers.set(file, value);
  return value;
}

function resultBinding(id) {
  return provider(id)?.conversationResult;
}
function checkThread(reply) {
  require(path.join(bundled(), 'encoding.cjs')).gmailReply(reply);
}
module.exports = { provider, resultBinding, checkThread };
