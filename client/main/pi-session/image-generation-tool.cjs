'use strict';

const { createHash } = require('node:crypto');

const generation = require('../conversation/chat-image-generation.cjs');
const name = 'generate_image';
const owned = Symbol('SoduWork image generator');
const turns = new WeakMap();

function recordUsage(ctx, receipt) {
  ctx.acc.state.accountingHistory = [...(ctx.acc.state.accountingHistory || []), receipt];
  try {
    ctx.piSession.sessionManager.appendCustomEntry(require('./local-image-turn.cjs').USAGE_ENTRY, receipt);
  } catch { /* The live usage receipt is still available to local accounting. */ }
}

function selected(ctx) {
  const policy = ctx.accessPolicy;
  if ((policy ? policy.mode === 'readonly' : ctx.opts.readOnly) ||
      ctx.prep.model.capabilityProfile?.toolCalling?.state === 'unsupported' ||
      ctx.closed || ctx.liveAccess?.changing() || ctx.accessChanges?.pending()) return null;
  return generation.route(ctx.prep.model);
}

function prepare(ctx, allowed, turnId) {
  const session = ctx.piSession;
  // An installed extension can supply its own native generator.
  if (!session.getToolDefinition?.(name)?.[owned]) return () => {};
  const active = session.getActiveToolNames();
  const route = allowed && selected(ctx);
  if (Boolean(route) !== active.includes(name)) {
    session.setActiveToolsByName(route ? [...active, name] : active.filter(tool => tool !== name));
  }
  if (!route) return () => {};
  const revision = ctx.accessPolicy?.revision, model = ctx.prep.model.id, owner = ctx.handle.deliveryOwner;
  const controller = new AbortController();
  const account = generation.accountLifetime(ctx.identity);
  const signal = account ? AbortSignal.any([controller.signal, account]) : controller.signal;
  const grant = { route, turnId, signal, requests: new Map(), files: new Map(), current() {
    const now = selected(ctx);
    return ctx.piSession === session && model === ctx.prep.model.id && revision === ctx.accessPolicy?.revision &&
      owner === ctx.handle.deliveryOwner && now?.name === route.name && now.providerId === route.providerId;
  } };
  turns.set(ctx, grant);
  const off = ctx.handle.on(() => { if (!grant.current()) controller.abort(); });
  return () => {
    off();
    controller.abort();
    if (turns.get(ctx) === grant) turns.delete(ctx);
  };
}

function definitions(ctx, resources) {
  // The SDK gives custom definitions precedence over registered extensions.
  if (resources?.resourceLoader?.getExtensions?.()?.extensions?.some(ext => ext.tools?.has(name))) return [];
  return [{ [owned]: true, name, label: '图片生成', defaultActive: false,
    description: 'Generate an original image using the configured image model. Returns the saved workspace file path. Use when the user requests an image or an original image asset.',
    parameters: { type: 'object', properties: { prompt: { type: 'string', minLength: 1, maxLength: 12000,
      description: 'Describe the image to generate, including any visual requirements.' } },
      required: ['prompt'], additionalProperties: false },
    async execute(_id, args, signal) {
      const grant = turns.get(ctx);
      const checkCurrent = () => {
        if (!grant?.current()) throw Error('当前会话没有可用的图片生成模型或写入权限');
      };
      checkCurrent();
      const lifetime = signal ? AbortSignal.any([signal, grant.signal]) : grant.signal;
      lifetime.throwIfAborted();
      const text = args.prompt.trim();
      // The model can issue a new tool-call ID for the same image while checking its work.
      const key = createHash('sha256').update(text).digest('hex');
      if (!grant.requests.has(key)) {
        grant.requests.set(key, generation.generate({ selected: grant.route, handle: ctx.handle, identity: ctx.identity, checkCurrent,
          localChatRef: ctx.prep.model.localOnly ? ctx.prep.model.modelRef : undefined,
          text, generationId: grant.turnId + ':' + key, signal: lifetime, onLocalUsage: receipt => recordUsage(ctx, receipt),
        }).then(file => {
          lifetime.throwIfAborted();
          checkCurrent();
          try {
            const stat = require('node:fs').lstatSync(file.path, { bigint: true });
            grant.files.set(file.relative, require('../conversation/runtime-artifacts.cjs').stamp(stat));
          } catch { /* The completed-turn journal can still verify an indexed file. */ }
          ctx._emit({ kind: 'image-generation', mediaArtifact: file });
          return file;
        }));
      }
      const file = await grant.requests.get(key);
      lifetime.throwIfAborted();
      checkCurrent();
      return { content: [{ type: 'text', text: JSON.stringify({ file: file.relative }) }], details: { file: file.relative } };
    },
  }];
}

function fileStamp(ctx, relative) {
  const grant = turns.get(ctx);
  return grant?.current() ? grant.files.get(relative) : undefined;
}

module.exports = { definitions, prepare, recordUsage, fileStamp };
