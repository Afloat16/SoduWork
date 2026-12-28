'use strict';

const { randomUUID } = require('node:crypto');
const name = 'AskUserQuestion', method = 'askUserQuestion', prefix = 'ask-user:';
const types = ['text', 'textarea', 'select', 'number', 'boolean'];
const active = new WeakMap();
const string = { type: 'string', maxLength: 500 };
const parameters = { type: 'object', additionalProperties: false, required: ['questions'], properties: {
  title: string,
  questions: { type: 'array', minItems: 1, maxItems: 8, items: {
    type: 'object', additionalProperties: false, properties: {
      key: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$' },
      question: string, header: string, label: string, description: string, placeholder: string,
      type: { type: 'string', enum: types }, required: { type: 'boolean' }, multiSelect: { type: 'boolean', enum: [false] },
      allowCustom: { type: 'boolean', description: 'For select only. Set true to let the user write their own reply instead of picking an option.' },
      options: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false,
        properties: { value: string, label: string, description: string }, required: ['label'] } },
    },
  } },
} };

function questions(rows) {
  const keys = new Set();
  return rows.map((row, index) => {
    const key = row.key ?? 'q' + (index + 1);
    const label = (row.question || row.label || '').trim();
    const type = row.type || (row.options?.length ? 'select' : 'text');
    if (!label || keys.has(key) || ['constructor', 'prototype', '__proto__'].includes(key) ||
        row.multiSelect || (type === 'select') !== Boolean(row.options?.length)) throw Error('请提供明确的问题和唯一字段名，单选题须提供选项。');
    if (/password|passwd|api[ _-]?key|private[ _-]?key|client[ _-]?secret|密码|密钥|令牌|验证码/i.test([key, label, row.placeholder].join(' ')))
      throw Error('请勿在对话问题中收集密码、密钥或验证码。');
    keys.add(key);
    const seen = new Set();
    const options = (row.options || []).map(option => {
      const label = option.label.trim(), value = option.value ?? label;
      if (!label || !value.trim() || seen.has(value)) throw Error('请提供有效且不重复的选项。');
      seen.add(value);
      return { label, value, ...(option.description ? { description: option.description } : {}) };
    });
    return { key, label, type, options, required: row.required !== false,
      ...(type === 'select' && row.allowCustom === true ? { allowCustom: true } : {}),
      ...(row.description ? { description: row.description } : {}), ...(row.placeholder ? { placeholder: row.placeholder } : {}) };
  });
}

function answers(fields, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !fields.some(field => field.key === key))) return;
  const result = {};
  for (const field of fields) {
    const value = Object.hasOwn(input, field.key) ? input[field.key] : undefined;
    if (value === undefined || typeof value === 'string' && !value.trim()) {
      if (field.required) return;
      continue;
    }
    if (field.type === 'number') {
      if (!Number.isFinite(value)) return;
    } else if (field.type === 'boolean') {
      if (typeof value !== 'boolean') return;
    } else {
      if (typeof value !== 'string' || value.length > 5000) return;
      const selected = field.type === 'select' && field.options.some(option => option.value === value);
      if (field.type === 'select' && !selected && field.allowCustom !== true) return;
      if (!selected && require('../../core/creation-credentials').sensitiveSubmission(value)) return;
    }
    result[field.key] = value;
  }
  return result;
}

// The SDK executes the first matching wrapper in this call's context. Check
// both its identity and the original definition, never just the tool name.
function owns(session, context) {
  if (context.toolCall?.name !== name) return false;
  const entry = active.get(session);
  return Boolean(entry && session.getToolDefinition(name) === entry.definition &&
    session.agent.state.tools.find(tool => tool.name === name) === entry.wrapper &&
    context.context?.tools?.find(tool => tool.name === name) === entry.wrapper &&
    entry.wrapper.execute === entry.execute && entry.current());
}

function create(ctx, timeoutMs = 5 * 60 * 1000) {
  let bound, pending;
  function finish(result) {
    const row = pending;
    if (!row) return;
    pending = undefined;
    clearTimeout(row.timer);
    row.signal?.removeEventListener('abort', cancel);
    if (ctx.acc.state.pendingUi?.requestId === row.request.requestId) ctx.acc.answerUi();
    row.resolve({ content: [{ type: 'text', text: JSON.stringify(result) }], details: result });
    ctx._emit({ kind: 'ui-answered' });
  }
  function cancel() { finish({ cancelled: true }); }
  function answer(reply) {
    const invalid = { ok: false, reason: '这条问题已失效，请使用当前会话中的问题。' };
    if (!pending || reply?.method !== method || reply.requestId !== pending.request.requestId) return invalid;
    if (!bound?.current() || Date.now() >= pending.expires || ctx.acc.state.pendingUi?.requestId !== reply.requestId) {
      cancel(); return invalid;
    }
    if (reply.cancelled === true) cancel();
    else {
      const values = answers(pending.request.questions, reply.values);
      if (!values) return { ok: false, reason: '请检查必填项和选项，勿输入密码或密钥。' };
      finish({ values });
    }
    return { ok: true };
  }
  const definition = Object.freeze({ name, label: '询问用户', defaultActive: false, exposure: 'model-only',
    executionMode: 'sequential', parameters,
    description: 'Ask for missing information in an interactive chat. Use the same language as the user for titles, questions and options. Reuse known answers. Give each item a short question and optional key. Supply labeled options for single choice, or use text, textarea, boolean or number. Set allowCustom to true on a select question when a written reply is also valid. Otherwise only listed values are accepted. Never request secrets, credentials or access approval. On cancellation, do not repeat the question.',
    async execute(_id, args, signal) {
      if (!bound?.current() || signal?.aborted || pending || ctx.acc.state.pendingUi)
        throw Error('当前无法发起提问，请勿重复调用。');
      const request = { type: 'extension_ui_request', method, requestId: prefix + randomUUID(),
        title: args.title?.trim() || args.questions[0].header?.trim() || '', questions: questions(args.questions) };
      return new Promise(resolve => {
        const timer = setTimeout(cancel, timeoutMs);
        timer.unref?.();
        pending = { request, resolve, signal, timer, expires: Date.now() + timeoutMs };
        signal?.addEventListener('abort', cancel, { once: true });
        ctx._emit(ctx.acc.push(structuredClone(request)));
      });
    },
  });
  function end() {
    if (!bound) return;
    const { session } = bound;
    active.delete(session);
    bound = undefined;
    cancel();
    if (session === ctx.piSession && session.getToolDefinition(name) === definition)
      session.setActiveToolsByName(session.getActiveToolNames().filter(tool => tool !== name));
  }
  function prepare(allowed) {
    end();
    const session = ctx.piSession;
    if (session.getToolDefinition?.(name) !== definition) return;
    const tools = session.getActiveToolNames();
    if (allowed !== tools.includes(name)) session.setActiveToolsByName(allowed ? [...tools, name] : tools.filter(tool => tool !== name));
    const wrapper = session.agent.state.tools.find(tool => tool.name === name);
    if (!allowed || !wrapper || wrapper.parameters !== definition.parameters) return;
    const owner = ctx.handle.deliveryOwner;
    bound = { session, definition, wrapper, execute: wrapper.execute, current: () =>
      ctx.piSession === session && ctx.handle.deliveryOwner === owner && !ctx.closed && ctx.inFlight &&
      !ctx.handle.taskRef && !ctx.handle.taskIds?.length && !ctx.liveAccess.changing() && !ctx.accessChanges.pending() };
    active.set(session, bound);
  }
  return { definition, prepare, end, cancel, answer,
    rebind() { if (bound) prepare(true); },
    handles: reply => reply?.method === method || String(reply?.requestId || '').startsWith(prefix) || Boolean(pending && !reply?.requestId),
  };
}

module.exports = { create, owns, name };
