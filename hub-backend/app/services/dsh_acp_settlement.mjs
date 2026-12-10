// Host-only compatibility for @openma/deepseek-harness-acp 0.4.40/0.4.41.
// These adapters settle a prompt at parent idle, before progressing descendants
// have delivered their results. Follow DSH's native waitForChildren contract
// inside that prompt, without changing Agent.whenIdle for other callers.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function waitForSettlement(agent, subagents, signal) {
  if (typeof agent?.whenIdle !== 'function'
      || typeof subagents?.waitForChildren !== 'function') {
    throw new Error('DeepSeek Harness child settlement interface is unavailable; repair the runtime or update SoduWork.');
  }
  signal.throwIfAborted();
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    while (true) {
      await Promise.race([agent.whenIdle(), cancelled]);
      signal.throwIfAborted();
      const seq = agent.session?.seq;
      if (!Number.isSafeInteger(seq) || seq < 0) {
        throw new Error('DeepSeek Harness session sequence is unavailable; update SoduWork.');
      }
      const joined = await Promise.race([subagents.waitForChildren(agent), cancelled]);
      signal.throwIfAborted();
      // Joining a child can wake the parent and admit another turn. Idle resident
      // children are deliberately excluded by DSH's own waitForChildren service.
      if (joined || agent.status !== 'idle' || agent.session.seq !== seq) continue;
      return;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const START = '        const stopReason = await new Promise(';
const END = '        const usage = record.projection.promptUsage();';
// Follow settled native requests, including children owned by this prompt.
// Session/load replays a projection and does not enter this live event hook.
function liveUsageSource(source) {
  const link = '      subagentByChild.set(childSessionId, link);';
  const event = '  ctx.on("session/event", (session, event) => {\n    const sessionId = String(session.header.id);';
  if (source.split(link).length !== 2 || source.split(event).length !== 2) return source;
  return source.replace(link, `      link.usageOwner = parentLink ? parentLink.usageOwner : record.inflight;
${link}`).replace(event, event + `
    if (event.type === 'assistant/message') {
      const child = subagentByChild.get(sessionId);
      const rootId = child?.rootSessionId ?? sessionId;
      const root = sessions.get(rootId);
      const owner = child ?? root;
      const usage = event.data?.usage;
      const model = event.data?.message?.source?.model;
      if (owner?.agent?.session === session && root?.inflight && (!child || root.inflight === child.usageOwner) &&
          model === process.env.DSH_MODEL && usage && Number.isSafeInteger(event.seq) &&
          event.seq > (owner.lastUsageSeq ?? -1)) {
        owner.lastUsageSeq = event.seq;
        notify(rootId, {sessionUpdate: 'agent_message_chunk', content: {type:'text', text:''},
          _meta: {soduworkRootUsage: !child, soduworkUsage: {inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens, cachedReadTokens: usage.cacheReadTokens ?? 0,
            cachedWriteTokens: usage.cacheWriteTokens ?? 0, thoughtTokens: usage.reasoningTokens ?? 0}}});
      }
    }`);
}
// Hash the complete upstream prompt settlement block, not a loose substring.
// A changed adapter must be reviewed before this compatibility fix is applied.
const SETTLEMENT_HASHES = new Map([
  ['0.4.40', '2b28c53b694972ade01775573aac8e51399db7f5407115bbbc71373ddc89e2ee'],
  ['0.4.41', 'ac3db9a394876ec5b33b4c859a4863786b1d11838672fc4cea0b1bac48367d16'],
]);
const TURN_END_START = '  onTurnEnd(data) {';
const TURN_END_END = '\n  }';
const TURN_END_HASH = '1950482fe50555b215721716d9b69e261c82431e9a1bce9a7de04eaecd15ef25';
const TOOL_CALL_START = '  onToolCall(data) {';
const TOOL_CALL_HASHES = new Map([
  // bridge.js / server.js use name5; plugin.js uses name6 in each bundle.
  ['0.4.40', new Set(['68b35b9c9ef5e4fe4e4a17d903a6090d615fdb7ee0c37aab5dd0d9fe368a387d',
    '83ae4cc9f2798e720dad2730af5c474eec6a4e996f392080235bbb4f57442a0d'])],
  ['0.4.41', new Set(['cb391c7a0eb1cf2e9ca3bde9cd2ba62b9503cba9ce6647889ef3946f933e7897',
    'fac37abb6c6a71d4290518ed713f7754fea8a7956b44919285f385aa4eacb59a'])],
]);

export function discardedPreviewUpdates(projection, reason) {
  // Native tool/call admission is distinct from streamed argument previews.
  // An error or output limit drops the latter before execution. Never infer
  // that an admitted tool stopped from a model turn's outcome or later delta.
  const cancelReason = reason?.kind === 'max-tokens' ? 'output-limit'
    : reason?.kind === 'error' ? 'model-error' : '';
  if (!cancelReason) return [];
  const updates = [];
  for (const state of projection.toolCalls.values()) {
    if (state.status !== 'pending' || projection.soduworkStartedTools?.has(state.callId)) continue;
    updates.push({
      sessionUpdate: 'tool_call_update', toolCallId: state.callId, status: 'failed',
      _meta: { soduwork: { toolOutcome: 'not-executed', reason: cancelReason } },
    });
  }
  return updates;
}

const DISCARD_PREVIEWS = `    const updates = __soduworkDiscardedPreviews(this, reason);
    this.soduworkStartedTools?.clear();
`;

const REPLACEMENT = `        const stopReason = await new Promise((resolve, reject) => {
          const controller = new AbortController();
          const inflight = {
            resolve(value) { controller.abort(); resolve(value); },
            reject(error) { controller.abort(); reject(error); },
            messageId: message.id,
            turn: void 0
          };
          record.inflight = inflight;
          try {
            deliverPrompt(record.agent, message, false);
          } catch (error) {
            record.inflight = void 0;
            inflight.reject(internalError('prompt was not queued: ' + errorChain2(error)));
            return;
          }
          void __soduworkWaitForSettlement(record.agent, subagents, controller.signal).then(() => {
            if (record.inflight !== inflight) return;
            record.inflight = void 0;
            if (record.cancelled) {
              inflight.resolve('cancelled');
              return;
            }
            // A child result can start a new parent turn. Its final outcome,
            // including output limits and errors, supersedes the first turn.
            const end = record.projection.lastTurnEnd;
            const failure = record.projection.turnError ?? (end?.kind === 'error' ? end.error : void 0);
            if (failure !== void 0) {
              const detail = 'turn failed: ' + errorChain2(failure);
              inflight.reject(looksLikeAuthFailure(detail) ? authError(detail) : internalError(detail));
              return;
            }
            inflight.resolve(end === void 0 ? 'cancelled' : turnEndToStopReason(end));
          }).catch(error => {
            // Cancellation/close may already have settled this prompt and
            // admitted a new one. A late rejection cannot change its owner.
            if (record.inflight !== inflight) return;
            record.inflight = void 0;
            inflight.reject(internalError('prompt settlement failed: ' + errorChain2(error)));
          });
        });
`;

export function transformBridgeSource(source, version) {
  const expected = SETTLEMENT_HASHES.get(version);
  const start = source.indexOf(START);
  const end = source.indexOf(END, start);
  if (!expected || start < 0 || end < start || source.indexOf(START, start + START.length) !== -1
      || source.indexOf(END, end + END.length) !== -1
      || createHash('sha256').update(source.slice(start, end)).digest('hex') !== expected) {
    throw new Error('DeepSeek Harness ACP prompt interface is unsupported (' + version
      + '); update SoduWork before running this adapter.');
  }
  const turnStart = source.indexOf(TURN_END_START);
  const turnEnd = source.indexOf(TURN_END_END, turnStart) + TURN_END_END.length;
  const turnBlock = source.slice(turnStart, turnEnd);
  if (turnStart < 0 || turnEnd <= turnStart
      || source.indexOf(TURN_END_START, turnStart + TURN_END_START.length) !== -1
      || createHash('sha256').update(turnBlock).digest('hex') !== TURN_END_HASH) {
    throw new Error('DeepSeek Harness ACP tool preview interface is unsupported (' + version
      + '); update SoduWork before running this adapter.');
  }
  const callStart = source.indexOf(TOOL_CALL_START);
  const callEnd = source.indexOf(TURN_END_END, callStart) + TURN_END_END.length;
  const callBlock = source.slice(callStart, callEnd);
  if (callStart < 0 || callEnd <= callStart
      || source.indexOf(TOOL_CALL_START, callStart + TOOL_CALL_START.length) !== -1
      || !TOOL_CALL_HASHES.get(version)?.has(createHash('sha256').update(callBlock).digest('hex'))) {
    throw new Error('DeepSeek Harness ACP tool admission interface is unsupported (' + version
      + '); update SoduWork before running this adapter.');
  }
  // All complete native blocks have been reviewed. Replace by their verified
  // content so bundle layout changes cannot invalidate stored offsets.
  const fixedCall = callBlock.replace('    if (callId === void 0) return [];',
    `    if (callId === void 0) return [];
    this.soduworkStartedTools ??= new Set();
    this.soduworkStartedTools.add(callId);`);
  const fixedTurn = turnBlock.replace('    this.toolCallBlocks.clear();',
    DISCARD_PREVIEWS + '    this.toolCallBlocks.clear();').replace('    return [];', '    return updates;');
  return 'import { waitForSettlement as __soduworkWaitForSettlement, discardedPreviewUpdates as __soduworkDiscardedPreviews } from '
    + JSON.stringify(import.meta.url) + ';\n'
    + liveUsageSource(source.replace(source.slice(start, end), REPLACEMENT)
      .replace(turnBlock, fixedTurn).replace(callBlock, fixedCall));
}

if (process.env.SODUWORK_DSH_ACP_SETTLEMENT === '1') {
  delete process.env.SODUWORK_DSH_ACP_SETTLEMENT;
  // Do not pass the host preload into tools or unrelated child Node processes.
  delete process.env.NODE_OPTIONS;
  registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file:')) return nextLoad(url, context);
      const file = fileURLToPath(url);
      const directory = dirname(file);
      const root = dirname(directory);
      if (!['bridge.js', 'plugin.js', 'server.js'].includes(basename(file))
          || basename(directory) !== 'dist' || basename(root) !== 'deepseek-harness-acp'
          || basename(dirname(root)) !== '@openma') return nextLoad(url, context);
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (manifest.name !== '@openma/deepseek-harness-acp') {
        throw new Error('DeepSeek Harness ACP package identity is invalid; repair the adapter.');
      }
      const loaded = nextLoad(url, context);
      if (loaded.format !== 'module' || loaded.source == null) {
        throw new Error('DeepSeek Harness ACP module format is unsupported; update SoduWork.');
      }
      const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
      return { ...loaded, source: transformBridgeSource(source, manifest.version) };
    },
  });
}
