'use strict';

const crypto = require('node:crypto');
const proxy = require('../pi-session/app-mcp-proxy.cjs');
const credentials = require('../../core/creation-credentials');
const { sqlPreview } = require('./connector-sql-preview.cjs');
const { fetchWithDeviceAuthRetry } = require('../device-auth-request');
const { provider: declaration } = require('./connector-provider.cjs');
const operations = Object.freeze({
  insert: '确认新增记录？', update: '确认修改记录？', delete: '确认删除记录？',
  create_table: '确认建表？', drop_table: '确认删除整张表及全部数据？',
  add_column: '确认新增字段？', drop_column: '确认删除整列及其数据？',
  create_collection: '确认创建集合？', drop_collection: '确认删除集合及全部数据？',
  create_index: '确认创建索引？', drop_index: '确认删除索引？',
});
function supported(provider, tool) {
  const doc = declaration(provider);
  if (!doc || !doc.tools.some(item => item.name === tool && item.readOnly === false)) return false;
  return tool === 'database_change' ? doc.category === '数据库' && doc.runtimeKind === provider :
    Object.hasOwn(titles, tool) && doc.conversationWriteTool === tool;
}
const titles = { send_message: '确认发送邮件？', insert_row: '确认写入数据？', create_issue: '确认创建工单？', create_page: '确认创建页面？' };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
// Normalize only a single-document $set. Never discard extra predicates,
// operators or options, and preserve the distinction between a string and an ObjectId.
function mongoUpdate(input) {
  const only = (value, key) => plain(value) && Object.keys(value).length === 1 && Object.hasOwn(value, key);
  const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
  if (!plain(input) || Object.keys(input).length !== 4 ||
      typeof input.collection !== 'string' || !identifier.test(input.collection)) return;
  const native = Object.hasOwn(input, 'filter') && only(input.update, '$set');
  const where = native ? input.filter : input.where;
  const values = native ? input.update.$set : input.values;
  if (!only(where, '_id') || !plain(values) || !Object.keys(values).length || Object.keys(values).length > 64) return;
  const id = where._id;
  if (typeof id !== 'string' && !Number.isSafeInteger(id) &&
      !(only(id, '$oid') && typeof id.$oid === 'string' && /^[0-9a-fA-F]{24}$/.test(id.$oid))) return;
  for (const [name, value] of Object.entries(values)) {
    if (name === '_id' || !identifier.test(name) || value !== null && typeof value === 'object' ||
        typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) return;
  }
  return { operation: 'update', collection: input.collection, where, values };
}
const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const mailbox = /^[^@\s<>,;:"]+@[^@\s<>,;:"]+\.[a-z]{2,}$/i;
function operationId(owner, clientId, submissionId) {
  return crypto.createHash('sha256').update(JSON.stringify([owner, clientId, submissionId])).digest('hex');
}
function preview(choice, input) {
  if (!plain(input) || !Object.keys(input).length) return;
  const json = JSON.stringify(input, null, 2);
  if (json.length > 16384 || unsafe.test(json) || credentials.contains(json)) return;
  if (choice.writeTool === 'database_change' || choice.writeTool === 'insert_row') {
    if (choice.updateOnly && input.operation !== 'update') return;
    if (choice.writeTool === 'database_change' &&
        (typeof input.operation !== 'string' || !Object.hasOwn(operations, input.operation))) return;
    const warning = choice.provider === 'clickhouse' && ['update', 'delete'].includes(input.operation)
      ? '排序键不保证唯一，可能影响所有匹配行。'
      : ['mysql', 'postgres', 'sqlite'].includes(choice.provider) ? '请核对目标，注意触发器和外键级联。' : '';
    const sql = sqlPreview(choice.provider, choice.writeTool, input);
    if (sql) {
      const preview = [warning, sql].filter(Boolean).join('\n\n');
      if (preview.length > 16384 || unsafe.test(preview) || credentials.contains(preview)) return;
      return { preview, previewFormat: 'sql' };
    }
    return { preview: warning ? warning + '\n' + json : json };
  }
  if (choice.writeTool !== 'send_message') return { preview: json };
  const { from, to, subject, body } = input;
  if (Object.keys(input).length !== (input.reply ? 5 : 4) || ![from, to, subject, body].every(v => typeof v === 'string' && v.trim() && !unsafe.test(v))
      || !mailbox.test(from) || !mailbox.test(to) || /[\n\r]/.test(subject)) return;
  const thread = input.reply ? '回复原邮件　' + input.reply.messageId + '\n会话　' + input.reply.threadId + '\n' : '';
  return { preview: thread + '发件人　' + from + '\n收件人　' + to + '\n主题　' + subject + '\n\n' + body };
}
function failed(id, text) {
  return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } };
}

// Keep the Hub capability in the host. The agent receives only this revocable
// local lease. Sign and dispatch the original arguments, never the rendered SQL.
async function create({ choice, turn, ticket, url, lifetime, authorize, interact, confirmation, onWritten, results, localDispatch, fetchImpl = global.fetch }) {
  if (!supported(choice.provider, choice.writeTool) || choice.writeTool === 'database_change' && confirmation !== 1) throw Error('未知写入操作');
  if (confirmation !== undefined && confirmation !== 1) throw Error('请更新客户端以确认写入');
  let used = false;
  const connection = {
    url, token: ticket, revision: choice.revision, readCurrent: () => connection,
    async invoke(body, disconnected) {
      if (!plain(body) || body.jsonrpc !== '2.0') throw Error('请求格式错误');
      if (body.method === 'notifications/initialized') return null;
      const { id, method, params } = body;
      const reject = () => failed(id, '未执行。请核对连接、操作与授权，勿自动重试。');
      if (!['string', 'number'].includes(typeof id) || !['initialize', 'tools/list', 'tools/call', 'ping'].includes(method))
        return reject();
      const call = method === 'tools/call';
      let args = params?.arguments;
      if (call && (!plain(args) || args.server !== choice.server ||
          !['plugin_mcp_call', 'plugin_mcp_list'].includes(params.name))) return reject();
      const tool = call && params.name === 'plugin_mcp_call' ? args.tool : null;
      if (call && params.name === 'plugin_mcp_call' && (typeof tool !== 'string' || !/^[a-zA-Z0-9_]{1,120}$/.test(tool)))
        return reject();
      const writing = tool === choice.writeTool;
      if (writing && tool === 'send_message') {
        if (results?.replying) {
          const input = results.reply(args.arguments);
          if (!input) return failed(id, '无法核实原邮件、收件人或主题，未发送。请先打开原邮件，核对回复地址和原主题。');
          args = { ...args, arguments: input };
          body = { ...body, params: { ...params, arguments: args } };
        } else if (args.arguments?.reply !== undefined) return reject();
      }
      if (writing && choice.provider === 'mongodb' && tool === 'database_change' && args.arguments?.operation === 'update') {
        const change = mongoUpdate(args.arguments);
        if (!change) return failed(id, '未执行，MongoDB 更新参数无效。请用 collection 指定集合，where 仅包含原始 _id，values 提供要修改的普通字段，不能修改 _id。');
        // The preview, approval proof and MCP dispatch must all use the same arguments.
        args = { ...args, arguments: change };
        body = { ...body, params: { ...params, arguments: args } };
      }
      const matches = () => !tool || !results || results.matches(tool, args.arguments, writing);
      if (!matches()) return failed(id, results.unavailable);
      const record = tool && !writing && results?.reading(tool, args.arguments);
      const serialized = JSON.stringify(body);
      const signal = AbortSignal.any([disconnected, AbortSignal.timeout(270000), ...(lifetime ? [lifetime] : [])]);
      let dispatched = false;
      const unknown = () => failed(id, '结果待核对，未再次执行。请核对业务记录，不要重试。');
      try {
        if (writing) {
          if (used) return reject();
          const detail = preview(choice, args.arguments);
          if (!detail) return reject();
          used = true;
          await authorize(signal, false);
          const title = results?.replying ? '确认回复原邮件？' : tool !== 'database_change' ? titles[tool] :
            choice.provider === 'elasticsearch' && args.arguments.operation === 'drop_index'
              ? '确认删除索引及全部文档？' : operations[args.arguments.operation];
          const question = { kind: 'confirm', title, label: choice.server, provider: choice.provider, ...detail };
          const answer = await interact(question, turn, signal);
          if (answer?.action !== 'approve') return reject();
        }
        const identity = await authorize(signal, writing);
        if (writing && !matches()) return failed(id, results.unavailable);
        let capability = ticket;
        if (writing && confirmation === 1 && !localDispatch) {
          // Only the trusted host can turn the approved preview into a short-lived write grant.
          const hub = String(identity?.hub || '').replace(/\/+$/, '');
          if (!identity?.session || url !== hub + '/api/v1/mcp') return reject();
          const proof = await fetchWithDeviceAuthRetry(identity, hub + '/api/v1/plugins/confirm-connector-write', {
            method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket, server: choice.server, tool, arguments: args.arguments }),
          }, fetchImpl);
          if (!proof.ok) return tool === 'database_change' && proof.status === 409
            ? failed(id, '未执行。请核对操作参数、目标授权范围和确认有效期。此结果不能证明连接只读，不要自动重试。') : reject();
          capability = (await proof.json())?.ticket;
          if (typeof capability !== 'string' || !capability || capability === ticket) return reject();
          await authorize(signal, true);
        }
        signal.throwIfAborted();
        if (writing && !matches()) return failed(id, results.unavailable);
        dispatched = true;
        const response = localDispatch ? Response.json(await localDispatch(identity, JSON.parse(serialized), signal, writing)) :
          await fetchImpl(url, { method: 'POST', redirect: 'error', signal, body: serialized,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + capability } });
        if (!response.ok) throw Error();
        const reply = await response.json();
        if (reply?.id !== id || reply.jsonrpc !== '2.0' || !reply.result ||
            writing && (reply.error || reply.result.isError !== false || !reply.result.content?.length)) throw Error();
        if (writing) {
          results?.written(tool, args.arguments);
          onWritten?.();
        } else if (record) {
          await authorize(signal, false);
          record(reply.result);
        }
        return reply;
      } catch {
        return writing && dispatched ? unknown() : reject();
      }
    },
  };
  return proxy.create(connection);
}
module.exports = { create, operationId, supported };
