'use strict';

const crypto = require('node:crypto');
const titles = require('./titles');
const { visibleTitleText } = require('../pi-session/session-helpers');
const { resultState } = require('../pi-session/task-turn');
const { fetchModel } = require('../pi-session/model-config');
const { runtime } = require('../agent-runtime/runtime-catalog');
const { create: createGenerator } = require('../app-ai-generate.cjs');

function summaryDescription(value) {
  const text = value.trim();
  // Only unwrap complete title containers; literal tag mentions are topic text.
  const details = text.match(/^<details(?:\s+open)?\s*>([\s\S]*)<\/details\s*>$/iu);
  const candidate = details ? details[1].trim() : text;
  const summary = candidate.match(/^<summary\s*>([\s\S]*?)<\/summary\s*>/iu);
  if (!summary || /<\/?summary\b/iu.test(summary[1])) return text;
  const rest = candidate.slice(summary[0].length).trim();
  if (details ? /<\/?(?:details|summary)\b/iu.test(rest) : rest) return text;
  return summary[1].trim();
}

function modelDescription(result, input) {
  if (!result.ok || result.finishReason === 'length') return '';
  const text = summaryDescription(result.text);
  if (/[\x00-\x1f\x7f]/.test(text)) return '';
  // Some providers still echo the date format requested in the user's message.
  const prefix = text.match(/^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)(?:\s*[｜|]\s*|(\s*[—–]\s*|\s+-(?:\s+|$))|$)/);
  // A date copied from the request can be part of a dash-separated subject.
  const requestDate = prefix?.[2] && input.includes(prefix[1]);
  const description = prefix && !requestDate ? text.slice(prefix[0].length) : text;
  return Array.from(description).length <= 36 ? description : '';
}

function fallbackDescription(input) {
  const candidate = (summaryDescription(input) || input).match(/^.{1,512}/u)?.[0] || '';
  // A title instruction may already supply the subject after the time placeholder.
  const example = candidate.match(/\bYYYY-MM-DD HH:mm\s*[｜|]\s*([^」』”"`]+?)(?:[」』”"`]\s*|\s+)生成(?:会话)?标题[。.!！]?$/u)?.[1].trim();
  const placeholder = /^(?:具体描述|描述|主题|标题|会话标题|description|topic|title|<[^<>]+>)$/iu;
  const text = example && !placeholder.test(example) ? example : candidate;
  return Array.from(text).slice(0, 40).join('').trimEnd();
}

function create({ app, identityOf, authorizeAI, isCurrent,
  resolveModel = fetchModel, fetchImpl = global.fetch }) {
  const drafts = new WeakSet(), generators = new Map();
  function generator(agent) {
    if (!generators.has(agent)) generators.set(agent, createGenerator({
      app, authenticatedIdentityOf: identityOf, authorizeAI, fetchImpl, usageSource: 'conversation_title',
      async resolveModel(identity, name, timeout, fetch, force, _defaultAgent, options) {
        const result = await resolveModel(identity, name, timeout, fetch, force, agent, options);
        return result?.model?.id === name ? result : null;
      },
    }));
    return generators.get(agent);
  }

  // Capture the model chosen for this submission before submit() can yield to
  // a model change. Only a newly opened, unnamed interactive chat is enrolled.
  function prepare(handle, text) {
    if (!drafts.has(handle) || typeof text !== 'string') return null;
    try {
      const visible = visibleTitleText(text).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
      const input = visible.match(/^.{1,512}/u)?.[0];
      if (!input || titles.read(app, handle.sessionId)) return null;
      const snapshot = handle.snapshot();
      if (snapshot.messages?.some(message => message.role === 'user')) return null;
      const request = { input, fallback: fallbackDescription(visible) };
      const agent = handle.adapterId || 'pi';
      if (Array.from(input).length <= 40 || runtime(agent)?.modelMode !== 'managed') return request;
      const selected = snapshot.modelSelection?.model;
      if (!selected?.id || selected.unavailable || ['image', 'video'].includes(selected.modality)) return request;
      return { ...request, agent, model: selected.id };
    } catch (_) { return null; } // Optional naming must never prevent sending the message.
  }

  async function accepted(handle, request, completion) {
    if (!drafts.delete(handle) || !request) return;
    const id = handle.sessionId;
    let revision;
    function assertCurrent() {
      if (!isCurrent(handle) || handle.sessionId !== id || handle.taskRef || handle.taskIds?.length ||
          titles.read(app, id)?.titleUpdatedAt !== revision)
        throw Error('Conversation title is no longer pending');
    }
    try {
      assertCurrent();
      const initial = titles.save(app, id, request.fallback, { automatic: true });
      if (!initial) return;
      revision = initial.titleUpdatedAt;
      handle.applyGeneratedTitle(initial.title);
      // Keep the local preview if a follow-up is waiting or the user has left.
      // The optional model call must never compete with the first turn.
      const assertIdle = () => {
        if (handle.detached || handle.inFlight?.()) throw Error('Conversation is no longer idle');
      };
      if (!request.model || resultState(await completion) !== 'completed') return;
      assertIdle();
      assertCurrent();

      const result = await generator(request.agent)({ appBridge: { appId: 'conversation-title' } }, {
        requestId: crypto.randomUUID(), model: request.model, input: request.input,
        instructions: 'Summarize the concrete topic in the user’s language as one plain-text line of at most 36 characters. Omit any requested title prefix or current timestamp. Preserve issue numbers and dates relevant to the topic. Do not answer the request.',
        // Some gateways charge hidden reasoning against the completion limit,
        // even when the catalog reports a non-reasoning model.
        maxOutputTokens: 512, timeoutMs: 30000,
      }, assertCurrent, assertIdle);
      const description = modelDescription(result, request.input);
      if (!description || description === request.fallback) return;
      assertCurrent();
      const refined = titles.save(app, id, description, { automatic: true, expectedRevision: revision });
      if (refined) handle.applyGeneratedTitle(refined.title);
    } catch (_) { /* Naming failures must not interrupt a conversation. */ }
  }
  return { enroll: handle => drafts.add(handle), prepare, accepted };
}

module.exports = { create };
