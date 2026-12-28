'use strict';

const { LEVELS } = require('../conversation/thinking-capabilities');
const editRecovery = require('./edit-recovery.cjs');

// Scope recovery settings to this foreground prompt and its tool-result requests.
const recoveries = new WeakMap();

async function withReasoningRecovery(session, prompts, run, { unansweredPrompt, startFile } = {}) {
  const owner = session.sessionManager || session;
  recoveries.set(owner, { prompts, unansweredPrompt, startFile });
  try { return await run(); }
  finally { recoveries.delete(owner); }
}

function recoveryEffort(model, levels, current) {
  const map = model.thinkingLevelMap;
  const rank = level => {
    const wire = map?.[level];
    if (wire === 'none') return LEVELS.indexOf('off');
    return LEVELS.indexOf(LEVELS.includes(wire) ? wire : level);
  };
  // With no wire value for OpenAI "off", the gateway used its own default.
  // After a reasoning-only response, try a known low effort in this request.
  if (!current && model.compat?.thinkingFormat !== 'openai') return current;
  let ceiling = current ? rank(current) : LEVELS.indexOf('medium');
  let effort = current;
  for (const level of levels) {
    // Pi lists minimal by default, even for gateways that only accept low.
    if (level === 'off' || (level === 'minimal' && typeof map?.minimal !== 'string')) continue;
    const candidate = rank(level);
    if (candidate >= 0 && candidate < ceiling) {
      effort = level;
      ceiling = candidate;
    }
  }
  return effort;
}

function recoveryOptions(session, model, options) {
  // A gateway can return reasoning even when it advertises no thinking controls.
  // Leave room for the answer within the original request and model limits.
  const limit = Math.min(options?.maxTokens ?? Infinity, model.maxTokens ?? Infinity);
  const result = { ...options };
  if (Number.isFinite(limit)) result.maxTokens = limit;
  if (!model.reasoning) return result;
  const levels = session.getAvailableThinkingLevels?.() || [];
  const format = model.compat?.thinkingFormat;
  const explicitOff = typeof model.thinkingLevelMap?.off === 'string' ||
    ['zai', 'deepseek', 'qwen', 'qwen-chat-template', 'openrouter', 'together', 'string-thinking'].includes(format);
  if (explicitOff && levels.includes('off')) {
    result.reasoning = undefined;
  } else if (model.compat?.supportsReasoningEffort || format === 'openrouter') {
    // OpenRouter uses reasoning.effort independently of reasoning_effort.
    result.reasoning = recoveryEffort(model, levels, options?.reasoning);
  }
  return result;
}

// Observe only requests from this foreground agent. The SDK supplies the LLM
// context here after prepareRequest, transformContext and message conversion.
function subscribe(session, listener, getFailureTarget, forkReference, recallMessages) {
  const agent = session.agent;
  const stream = agent?.streamFunction;
  if (forkReference && typeof stream !== 'function') throw Error('此执行底座不支持聊天分支。');
  if (typeof stream !== 'function') return session.subscribe(listener);
  let toolResultId, request;
  function streamRequest(model, context, options, references) {
    const last = context.messages.at(-1);
    const current = { model, target: getFailureTarget?.(model), signal: options?.signal,
      phase: last?.role === 'user' ? 'initial' : 'model' };
    const recoveryState = recoveries.get(session.sessionManager || session);
    const recovery = recoveryState?.prompts;
    if (recovery) {
      const index = context.messages.findLastIndex(message => message.role === 'user');
      const matches = (row, prompt) => row?.role === 'user' && (row.content === prompt ||
        Array.isArray(row.content) && row.content.some(block => block.type === 'text' && block.text === prompt));
      if (matches(context.messages[index], recovery.at(-1))) {
        options = recoveryOptions(session, model, options);
        // Preserve the archive and every tool exchange. Only drop a thinking-only
        // response directly superseded by a recovery issued for this submission.
        const omitted = new Set();
        let attempt = recovery.length - 1;
        let firstRecovery = index;
        for (let i = index; i > 0 && attempt >= 0; i--) {
          if (context.messages[i].role !== 'user') continue;
          if (!matches(context.messages[i], recovery[attempt--])) break;
          firstRecovery = i;
          const previous = context.messages[i - 1];
          if (previous.role === 'assistant' && ['length', 'stop'].includes(previous.stopReason) &&
              Array.isArray(previous.content) && previous.content.every(block => block.type === 'thinking' ||
                block.type === 'text' && !block.text?.trim())) omitted.add(i - 1);
        }
        const original = context.messages.slice(0, firstRecovery).findLastIndex(message => message.role === 'user');
        const control = context.messages[index];
        if (omitted.size) context = { ...context, messages: context.messages.filter((_, i) => !omitted.has(i)) };
        const source = context.messages[original];
        if (recoveryState.unansweredPrompt && matches(source, recoveryState.unansweredPrompt) &&
            recovery.every((prompt, i) => editRecovery.exactControl(context.messages[original + 1 + i], prompt)) &&
            context.messages[original + recovery.length] === control) {
          // Replace only contiguous controls for this unanswered turn. Keep
          // the original task and media once, plus the latest instruction.
          const blocks = row => typeof row.content === 'string' ? [{ type: 'text', text: row.content }] : row.content;
          context = { ...context, messages: [...context.messages.slice(0, original),
            { ...control, content: [...blocks(control), ...blocks(source)] },
            ...context.messages.slice(original + recovery.length + 1)] };
          if (recoveryState.startFile && last === control) {
            context = editRecovery.forNewFile(context, session.getActiveToolNames?.());
          }
        } else if (last.role === 'user') context = editRecovery.forReadFile(context, original, session.getActiveToolNames?.());
      }
    } else {
      const resumed = editRecovery.resume(context, session);
      if (resumed !== context) {
        options = recoveryOptions(session, model, options);
        context = resumed;
      }
    }
    if (forkReference) context = require('../conversation/local-fork-text.cjs').addReference(context, forkReference, model);
    if (references) {
      try { context = require('../conversation/local-fork-recall.cjs').supplement(context, model, references); }
      catch { /* Optional recall cannot change the original request on failure. */ }
    }
    request = current;
    // Compaction shares the stream function, but only foreground agent-loop
    // requests carry the transcript converter. Never replace a history summary.
    const lookup = typeof options?.convertToLlm === 'function' && require('./fresh-answer.cjs').current(session);
    if (lookup) return lookup(model, options, (input, settings) => stream.call(this, model, input, settings));
    if (!toolResultId || last?.role !== 'toolResult' || last.toolCallId !== toolResultId ||
        model.api !== 'openai-completions') return stream.call(this, model, context, options);
    current.toolId = toolResultId;
    const id = toolResultId;
    let firstPayload = true;
    return stream.call(this, model, context, { ...options, async onPayload(...args) {
      // Cache warming may reuse these options later. Only the original
      // request's final extension-transformed payload confirms its phase.
      const foreground = firstPayload;
      firstPayload = false;
      const transformed = await options?.onPayload?.(...args);
      const payload = transformed ?? args[0];
      const tail = Array.isArray(payload?.messages) ? payload.messages.at(-1) : null;
      if (foreground) current.confirmed = tail?.role === 'tool' && tail.tool_call_id === id;
      return transformed;
    } });
  }
  const requestWithRecall = recallMessages ? async function (model, context, options) {
    const references = await require('../conversation/local-fork-recall.cjs').authorized(recallMessages);
    return streamRequest.call(this, model, context, options, references);
  } : streamRequest;
  agent.streamFunction = requestWithRecall;
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'message_end') {
      const message = event.message;
      if (message?.role === 'assistant' && message.stopReason === 'error' && request && !request.signal?.aborted &&
          message.model === request.model.id && message.provider === request.model.provider) {
        event = { ...event, modelFailureTarget: request.target,
          modelRequestPhase: request.confirmed ? 'tool-result' : request.phase,
          ...(request.confirmed ? { afterToolResult: true, afterToolResultId: request.toolId,
            failedModelRef: request.model.id } : {}) };
      }
      toolResultId = message?.role === 'toolResult' && !message.isError ? message.toolCallId : null;
      request = null;
    } else if (['agent_start', 'agent_end', 'agent_settled'].includes(event.type)) {
      toolResultId = null;
      request = null;
    }
    listener(event);
  });
  return () => {
    unsubscribe();
    if (agent.streamFunction === requestWithRecall) agent.streamFunction = stream;
  };
}

function isReasoningRecovery(manager, prompt) {
  return typeof prompt === 'string' && recoveries.get(manager)?.prompts.at(-1) === prompt;
}

module.exports = { subscribe, withReasoningRecovery, isReasoningRecovery };
