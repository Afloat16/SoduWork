// Kimi 2.6.2 publishes step truncation and turn failures on its native event
// stream, but its ACP projection reports both as end_turn. Preserve that native
// outcome at the ACP boundary. A prompt also owns its started tools until their
// real receipts arrive. In this managed ACP host, an ended prompt's own async
// completion is journaled without waking another model turn during cleanup.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_HASHES = new Map([
  ['2.6.2', 'f07d4f0d28ba1dd3397cb070aa757f7b7610a51bb15164f1e158fad7809cb36a'],
]);

const launches = new WeakMap();

export function newAcpPromptId() { return 'soduwork-acp-' + randomUUID(); }

export function cancelAcpLaunch(loop, promptId) {
  const record = launches.get(loop)?.get(promptId);
  if (!record) return; // A launched driver's normal turn-id cancellation takes over.
  record.cancelRequested = true;
  if (!record.admitted) return; // submit is still awaiting metadata; it will not admit.
  const handle = loop.promptHandle(promptId);
  if (handle && !['completed', 'failed', 'cancelled', 'blocked'].includes(handle.state)) {
    // Never call the native unaddressed cancellation here: it may own an
    // independent restored task-notification turn rather than this prompt.
    loop.cancel({promptId});
  }
}

export async function queueAcpLaunch(loop, payload, updateMetadata, {timeoutMs = 40000} = {}) {
  if (payload.soduworkAcpLaunch !== true || typeof payload.promptId !== 'string' || !payload.promptId) {
    throw new Error('Kimi ACP prompt launch identity is invalid.');
  }
  let pending = launches.get(loop);
  if (!pending) { pending = new Map(); launches.set(loop, pending); }
  if (pending.has(payload.promptId)) throw new Error('Kimi ACP prompt launch identity is already pending.');
  const record = {admitted: false, cancelRequested: false, expired: false};
  pending.set(payload.promptId, record);
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      record.expired = true;
      // A failed exact cancellation must not turn an unconfirmed launch into
      // end_turn/cancelled, nor cancel another turn. Preserve a startup error.
      try { cancelAcpLaunch(loop, payload.promptId); } catch { /* report unknown startup below */ }
      reject(new Error('Kimi ACP prompt startup was not confirmed within its deadline.'));
    }, timeoutMs);
  });
  const launch = (async () => {
    await updateMetadata();
    if (record.expired || record.cancelRequested) return undefined;
    const {id} = loop.submit({
      message: {role: 'user', content: [...payload.input]},
      meta: {promptId: payload.promptId, origin: {kind: 'user'}},
    });
    record.admitted = true;
    // This is the native exact handle, never the next arbitrary turn.started.
    // Native TurnProjection resolves ready before handle.launched, so launch
    // confirmation also ends this startup-only deadline without a new budget.
    loop.promptHandle(id)?.launched.then(turn => {
      if (turn !== undefined) clearTimeout(timer);
    });
    return loop.launchResult(id);
  })();
  try { return await Promise.race([launch, deadline]); }
  finally {
    clearTimeout(timer);
    if (pending.get(payload.promptId) === record) pending.delete(payload.promptId);
    if (!pending.size) launches.delete(loop);
  }
}


const settlements = new WeakMap();
const completionGates = new Map();

function retainCompletions(session, driver, calls) {
  const outstanding = new Map([...calls].filter(([, call]) => !call.receipting));
  if (typeof session.sessionId !== 'string' || !session.sessionId || !outstanding.size) return;
  let turns = completionGates.get(session.sessionId);
  if (!turns) { turns = new Map(); completionGates.set(session.sessionId, turns); }
  // Keep the bound call objects: a task id can arrive after turn.ended.
  turns.set(driver.turnId, outstanding);
  return outstanding.values();
}

function takeCompletion(scope, slot, entry) {
  if (scope?.agentId !== 'main' || slot?.detached !== true) return;
  const turns = completionGates.get(scope.sessionId);
  const calls = turns?.get(slot.turnId);
  const callId = slot.toolCall?.id;
  const call = calls?.get(callId);
  const taskId = slot.handler?.taskId;
  const meta = entry?.meta;
  if (!call || call.completionConsumed || call.conflict || call.detached !== true || !call.taskId || call.taskId !== taskId ||
      meta?.source !== 'async-tool' || meta.toolCallId !== callId ||
      meta.origin?.kind !== 'task' || meta.origin.taskId !== taskId) return;
  // tool.async_ended and prompt.notified are already in the native journal.
  // Only this ended turn's completion mailbox entry is consumed here. Keep
  // unconsumed old-turn identities across an explicit next prompt so a late
  // notification cannot race that prompt and launch an unsolicited model turn.
  call.completionConsumed = true;
  call.completionEntry = entry;
  return call;
}

export function deferCompletion(scope, slot, entry) { return takeCompletion(scope, slot, entry) !== undefined; }

export function queueCompletion(actor, slot, entry) {
  if (takeCompletion(actor.soduworkCompletionScope, slot, entry)) {
    // This is the actual native completion entry, not a generated tool result.
    // Materialize it in context and consume its pending notification without
    // launching a model turn. Both native history and the next process then
    // retain the task's real outcome rather than restoring it as pending/lost.
    actor.record({type:'message.appended',turnId:slot.turnId,step:slot.step,source:'notify',entry});
    return false;
  }
  // Preserve the native handoff and enqueue together. Setting handoff for a
  // suppressed old completion would interrupt a newly submitted user turn.
  if (actor.turn !== undefined) actor.completionHandoff = true;
  actor.mailbox.queue([entry]);
  return true;
}

export function scheduleCompletions(actor, enqueued) {
  if (enqueued && !actor.resetting) actor.held = false;
  actor.schedule();
}

// Called only after the ACP host's native client/loops have finished closing.
export function releaseCompletions() { completionGates.clear(); }

export async function flushOwnHistory(service, turnId, promptId) {
  if (service.scopeContext.agentId !== 'main' || !Number.isSafeInteger(turnId)) {
    throw new Error('Kimi prompt persistence identity is invalid');
  }
  // The public turn event is emitted within the native loop listener. Yield
  // that stack before flushing its journal writes; no timer or model retry.
  await Promise.resolve();
  await service.journal.settled();
  await service.wire.flush();
  const {journal} = await service.wire.readRestoreChains();
  if (!journal.some(record => record.type === 'turn.prompt' && record.agentId === 'main' && record.turnId === turnId &&
      (promptId === undefined || record.promptId === promptId && record.origin?.kind === 'user')) ||
      promptId !== undefined && !journal.some(record => record.type === 'context.append_message' && record.agentId === 'main' &&
        record.message?.id === promptId && record.message.origin?.kind === 'user')) {
    throw new Error('Kimi prompt history is not durable');
  }
}

export async function persistNativeCompletion(service, identity) {
  const agentId = service.scopeContext.agentId;
  if (agentId !== 'main' || identity.notificationId !== `task:${identity.taskId}:${identity.status}`) {
    throw new Error('Kimi native task completion identity is invalid');
  }
  await service.journal.settled();
  await service.wire.flush();
  const {journal} = await service.wire.readRestoreChains();
  const matches = origin => origin?.kind === 'task' && origin.taskId === identity.taskId &&
    origin.status === identity.status && origin.notificationId === identity.notificationId;
  if (!journal.some(record => record.type === 'task.terminated' && record.agentId === agentId &&
      record.info?.taskId === identity.taskId && record.info.status === identity.status &&
      (record.info.kind === 'question' ? record.info.toolCallId : record.info.parentToolCallId) === identity.toolCallId) ||
      !journal.some(record => record.type === 'context.append_message' && record.agentId === agentId && matches(record.message?.origin))) {
    throw new Error('Kimi native task completion is not durable');
  }
  service.journal.write({type:'task.waitDelivered',agentId,
    keys:[identity.taskId + '\0' + identity.status + '\0' + identity.notificationId]});
  await service.wire.flush();
}

export function nativeCompletion(scope, event) {
  if (scope?.agentId !== 'main' || !['tool.async_ended','message.appended'].includes(event.type)) return;
  if (event.type === 'message.appended' && event.source !== 'notify') return;
  const turns = completionGates.get(scope.sessionId);
  const entry = event.entry;
  const meta = entry?.meta;
  if (meta?.source !== 'async-tool' || meta.origin?.kind !== 'task' ||
      meta.origin.notificationId !== `task:${meta.origin.taskId}:${meta.origin.status}`) return;
  for (const [turnId, calls] of turns ?? []) {
    const call = calls.get(meta.toolCallId);
    if (!call || call.conflict || call.taskId !== meta.origin.taskId) continue;
    if (event.type === 'tool.async_ended') {
      if (event.taskId !== call.taskId || event.toolCallId !== meta.toolCallId) continue;
      call.nativeEnded = true;
      call.nativeEndedEntry = entry;
    } else {
      if (!call.completionConsumed || call.completionEntry !== entry || event.turnId !== turnId) continue;
      call.nativeAppended = true;
    }
    call.persistNative = () => scope.persist({taskId:call.taskId,status:meta.origin.status,
      notificationId:meta.origin.notificationId,toolCallId:meta.toolCallId});
    call.releaseNative = () => {
      calls.delete(meta.toolCallId);
      if (!calls.size) turns.delete(turnId);
      if (!turns.size) completionGates.delete(scope.sessionId);
    };
    call.owner.persistCompletion(call);
  }
}

export class ToolSettlement {
  constructor(session, driver, { joinMs = 30000, stopMs = 10000 } = {}) {
    this.session = session;
    this.driver = driver;
    this.joinMs = joinMs;
    this.stopMs = stopMs;
    this.pending = new Map();
    this.stopAttempts = new Set();
    this.pendingStops = new Set();
    this.nativeCalls = new Set();
  }
  active() { return !this.closed && this.session.driver === this.driver && !this.driver.settled; }
  clear() { clearTimeout(this.timer); this.timer = undefined; }
  close() { this.closed = true; this.clear(); }
  start(event) {
    if (!this.active() || event.turnId !== this.driver.turnId || !event.toolCallId) return;
    // Streaming argument previews are intentionally not registered here.
    if (!this.pending.has(event.toolCallId)) this.pending.set(event.toolCallId, {owner:this});
  }
  update(event) {
    if (!this.active() || event.turnId !== this.driver.turnId) return;
    const call = this.pending.get(event.toolCallId);
    if (!call || typeof event.taskId !== 'string' || !event.taskId) return;
    if (call.taskId && call.taskId !== event.taskId) {
      call.conflict = true;
      return;
    }
    call.taskId = event.taskId;
    if (typeof event.detached === 'boolean') call.detached = event.detached;
    if (this.stopping) this.stopCall(call);
  }
  result(event, receipt) {
    if (!this.active() || event.turnId !== this.driver.turnId) return;
    const call = this.pending.get(event.toolCallId);
    if (!call || call.receipting) return;
    call.receipting = true;
    // Native emit returns only after the notification has entered the ACP stream.
    Promise.resolve(receipt).then(sent => {
      if (!this.active() || this.pending.get(event.toolCallId) !== call) return;
      if (sent !== true) { this.failedReceipt = true; this.finish(); return; }
      call.receipted = true;
      this.pending.delete(event.toolCallId);
      this.persistCompletion(call);
      this.finish();
    }, () => { this.failedReceipt = true; this.finish(); });
  }
  end(event, complete, reject) {
    if (!this.active() || this.ending) return;
    this.ending = { event, complete, reject };
    this.nativeCalls = new Set(retainCompletions(this.session, this.driver, this.pending));
    this.historyPending = true;
    Promise.resolve().then(() => {
      if (typeof this.session.agent.soduworkFlushHistory !== 'function') {
        throw new Error('Kimi prompt persistence interface is unavailable');
      }
      return this.session.agent.soduworkFlushHistory({turnId:this.driver.turnId,promptId:this.driver.soduworkPromptId});
    }).then(() => { this.historyPending = false; this.finish(); }, () => { this.failedReceipt = true; this.finish(); });
    if (event.reason === 'cancelled' || this.driver.cancelRequested) this.cancelled = true;
    if (this.finish()) return;
    if (this.cancelled) this.stop();
    else this.timer = setTimeout(() => { this.deadline = true; this.stop(); }, this.joinMs);
  }
  cancel() {
    if (!this.active() || !this.ending) return false;
    this.cancelled = true;
    this.driver.cancelRequested = true;
    this.stop();
    return true;
  }
  stopCall(call) {
    if (!this.active() || call.stopped || call.receipting || call.conflict || !call.taskId) return;
    call.stopped = true;
    // Never derive a task id from a call id or stop unrelated resident tasks.
    try {
      const request = this.session.agent.stopTask({ taskId: call.taskId,
        reason: this.cancelled ? 'SoduWork prompt cancelled' : 'SoduWork prompt cleanup deadline' });
      this.pendingStops.add(call);
      Promise.resolve(request).then(() => {
        this.pendingStops.delete(call);
        this.stopAttempts.add(call);
        this.finish();
      }, () => { this.pendingStops.delete(call); this.finish(); });
    } catch { /* The independent deadline also bounds a synchronous stop failure. */ }
  }
  stop() {
    if (!this.active() || !this.ending || this.stopping) return;
    this.stopping = true;
    this.clear();
    // ACP hosts are turn-scoped. Even explicitly detached jobs must finish or
    // be stopped before this host exits; a server cannot keep a prompt forever.
    this.timer = setTimeout(() => {
      this.stopExpired = true;
      // A hung stop acknowledgement cannot turn a real saved receipt into an
      // unknown tool result. Retain the native outcome in that case.
      if (this.pending.size) this.fail();
      else this.finish();
    }, this.stopMs);
    for (const call of this.pending.values()) this.stopCall(call);
  }
  fail() {
    if (!this.active() || !this.ending) { this.close(); return; }
    const reject = this.ending.reject;
    this.close();
    reject('Kimi tool cleanup could not be verified; inspect the existing tool results before continuing.');
  }
  persistCompletion(call) {
    if (!this.active() || !call.receipted || !call.nativeEnded || !call.nativeAppended ||
        call.nativeEndedEntry !== call.completionEntry || call.nativeSaving) return;
    call.nativeSaving = true;
    Promise.resolve().then(() => call.persistNative()).then(() => {
      if (!this.active()) return;
      call.nativePersisted = true;
      call.releaseNative();
      this.finish();
    }, () => { this.failedReceipt = true; this.finish(); });
  }
  finish() {
    if (!this.active() || !this.ending) return false;
    if (this.failedReceipt) { this.fail(); return true; }
    if (this.pending.size) return false;
    if (this.historyPending) {
      if (this.stopExpired) { this.fail(); return true; }
      return false;
    }
    if ([...this.nativeCalls].some(call => call.detached === true && !call.nativePersisted)) {
      if (this.stopExpired) { this.fail(); return true; }
      return false;
    }
    if (this.pendingStops.size && !this.stopExpired) return false;
    const { event, complete } = this.ending;
    this.close();
    // A native failure and output limit retain their diagnosis. A requested or
    // deadline stop cannot turn a completed model answer into successful work.
    const stopIssued = this.stopAttempts.size > 0 && this.pendingStops.size === 0;
    const deadlineStopped = this.deadline && stopIssued && !this.cancelled && !this.driver.cancelRequested &&
      event.reason === 'completed' && this.driver.soduworkFinishReason !== 'max_tokens';
    if (deadlineStopped) this.driver.soduworkDeadlineStopped = true;
    complete((this.cancelled || stopIssued && this.driver.soduworkFinishReason !== 'max_tokens')
      && event.reason === 'completed' ? { ...event, reason: 'cancelled' } : event);
    return true;
  }
}

function settlement(session, event) {
  const driver = session.driverFor(event.turnId);
  if (!driver) return;
  let value = settlements.get(driver);
  if (!value) { value = new ToolSettlement(session, driver); settlements.set(driver, value); }
  return value;
}
export function toolStarted(session, event) { settlement(session, event)?.start(event); }
export function toolUpdated(session, event) { settlement(session, event)?.update(event); }
export function toolEnded(session, event, receipt) { settlement(session, event)?.result(event, receipt); }
export function turnEnded(session, event, complete, reject) { settlement(session, event)?.end(event, complete, reject); }
export function cancelSettlement(session, driver) { return settlements.get(driver)?.cancel() === true; }
export function releaseSettlement(driver) { settlements.get(driver)?.close(); settlements.delete(driver); }

export function stepUsage(driver, event) {
  const u = event.usage;
  // Kimi leaves inputCacheRead absent when the provider omits its breakdown.
  // In that case inputOther already contains the full reported prompt count.
  const read = u?.inputCacheRead === undefined ? 0 : u.inputCacheRead;
  if (!driver || !Number.isSafeInteger(event.step) || !u ||
      ![u.inputOther, read, u.inputCacheCreation, u.output].every(
        value => Number.isSafeInteger(value) && value >= 0)) return;
  const total = u.inputOther + read + u.inputCacheCreation + u.output;
  if (!Number.isSafeInteger(total) || !total) return;
  driver.soduworkReportedSteps ??= new Set();
  if (driver.soduworkReportedSteps.has(event.step)) return;
  driver.soduworkReportedSteps.add(event.step);
  return {inputTokens: u.inputOther, outputTokens: u.output, totalTokens: total,
    ...(u.inputCacheRead === undefined ? {} : {cachedReadTokens: read}), cachedWriteTokens: u.inputCacheCreation};
}

export function settleTurnOutcome(driver, event, isAuthError, RequestError, mapStopReason) {
  if (event.reason === 'failed') {
    if (isAuthError(event.error)) {
      driver.reject(RequestError.authRequired(undefined, event.error?.message));
      return;
    }
    if (event.error?.code !== 'provider.filtered') {
      // Provider messages can contain credentials, request bodies or internal
      // paths. The native journal retains the diagnosis; ACP gets safe wording.
      const message = event.error?.code === 'context.overflow'
        ? 'Kimi context length exceeded; existing progress was preserved.'
        : 'Kimi model turn failed; existing progress was preserved.';
      driver.reject(RequestError.internalError(undefined, message));
      return;
    }
  }
  const reason = event.reason === 'completed' && driver.soduworkFinishReason === 'max_tokens'
    ? 'max_tokens' : mapStopReason(event.reason, event.error);
  driver.resolve({ stopReason: reason,
    ...(reason === 'cancelled' && driver.soduworkDeadlineStopped === true
      ? { _meta: { soduworkToolSettlement: { version: 1, outcome: 'deadline-stopped' } } } : {}) });
}

function replaceOnce(source, old, replacement) {
  const start = source.indexOf(old);
  if (start < 0 || source.indexOf(old, start + old.length) !== -1) {
    throw new Error('Kimi ACP outcome interface is unsupported; update SoduWork before running this adapter.');
  }
  return source.slice(0, start) + replacement + source.slice(start + old.length);
}

function patchQueuedLaunch(source) {
  source = replaceOnce(source,
    '\t\tcancelFromUser: {\n\t\t\tinput: tuple([number$1().optional()]),',
    '\t\tsoduworkFlushHistory: {\n\t\t\tinput: tuple([number$1(), string().min(1).optional()]),\n\t\t\toutput: noResult\n\t\t},\n\t\tcancelFromUser: {\n\t\t\tinput: tuple([number$1().optional()]),');
  source = replaceOnce(source,
    '\t\tget: () => loop.history(),\n\t\tcancelFromUser: (turnId) => {',
    '\t\tsoduworkFlushHistory: (turnId, promptId) => __soduworkKimiFlushHistory(loop, turnId, promptId),\n\t\tget: () => loop.history(),\n\t\tcancelFromUser: (turnId) => {');
  source = replaceOnce(source,
    '\t\tcancel: (input) => call(scope, "agentLoopService", "cancelFromUser", input?.turnId === void 0 ? [] : [input.turnId]),',
    '\t\tsoduworkFlushHistory: (input) => call(scope, "agentLoopService", "soduworkFlushHistory", input.promptId === void 0 ? [input.turnId] : [input.turnId, input.promptId]),\n\t\tcancel: (input) => call(scope, "agentLoopService", "cancelFromUser", input?.turnId === void 0 ? [] : [input.turnId]),');
  source = replaceOnce(source,
    '\t\tinput: array(promptPartSchema),\n\t\tpromptId: string().min(1).optional()\n\t});',
    '\t\tinput: array(promptPartSchema),\n\t\tpromptId: string().min(1).optional(),\n\t\tsoduworkAcpLaunch: literal(true).optional()\n\t});');
  source = replaceOnce(source,
    '\t\tasync submitClient(payload) {\n\t\t\tawait this.updatePromptMetadata(promptMetadataTextFromContentParts(payload.input));',
    '\t\tasync submitClient(payload) {\n\t\t\tif (payload.soduworkAcpLaunch === true) return __soduworkKimiQueuedLaunch(this, payload,\n\t\t\t\t() => this.updatePromptMetadata(promptMetadataTextFromContentParts(payload.input)));\n\t\t\tawait this.updatePromptMetadata(promptMetadataTextFromContentParts(payload.input));');
  source = replaceOnce(source,
    '\t\tcancelFromUser: {\n\t\t\tinput: tuple([number$1().optional()]),',
    '\t\tsoduworkCancelAcpPrompt: {\n\t\t\tinput: tuple([string().min(1)]),\n\t\t\toutput: noResult\n\t\t},\n\t\tcancelFromUser: {\n\t\t\tinput: tuple([number$1().optional()]),');
  source = replaceOnce(source,
    '\t\tget: () => loop.history(),\n\t\tcancelFromUser: (turnId) => {',
    '\t\tget: () => loop.history(),\n\t\tsoduworkCancelAcpPrompt: (promptId) => __soduworkKimiCancelLaunch(loop, promptId),\n\t\tcancelFromUser: (turnId) => {');
  source = replaceOnce(source,
    '\t\tcancel: (input) => call(scope, "agentLoopService", "cancelFromUser", input?.turnId === void 0 ? [] : [input.turnId]),',
    '\t\tsoduworkCancelAcpPrompt: (promptId) => call(scope, "agentLoopService", "soduworkCancelAcpPrompt", [promptId]),\n\t\tcancel: (input) => call(scope, "agentLoopService", "cancelFromUser", input?.turnId === void 0 ? [] : [input.turnId]),');
  source = replaceOnce(source,
    '\t\tdriveTurn(input) {\n\t\t\tthis.assertNoActiveTurn();\n\t\t\treturn this.driveLaunch(this.agent.prompt({ input }));\n\t\t}',
    '\t\tdriveTurn(input) {\n\t\t\tthis.assertNoActiveTurn();\n\t\t\tconst promptId = __soduworkKimiPromptId();\n\t\t\tconst result = this.driveLaunch(this.agent.prompt({input, promptId, soduworkAcpLaunch:true}));\n\t\t\tif (this.driver !== void 0) this.driver.soduworkPromptId = promptId;\n\t\t\treturn result;\n\t\t}');
  source = replaceOnce(source,
    '\t\t\tif (turnId === void 0) {\n\t\t\t\tdriver.cancelRequested = true;\n\t\t\t\tthis.agent.cancel().catch((error) => {',
    '\t\t\tif (turnId === void 0) {\n\t\t\t\tdriver.cancelRequested = true;\n\t\t\t\tif (driver.soduworkPromptId !== void 0) {\n\t\t\t\t\tthis.agent.soduworkCancelAcpPrompt(driver.soduworkPromptId).catch((error) => {\n\t\t\t\t\t\tlog.warn("acp: exact pending prompt cancel failed", {sessionId:this.sessionId,error:error instanceof Error ? error.message : String(error)});\n\t\t\t\t\t});\n\t\t\t\t\treturn;\n\t\t\t\t}\n\t\t\t\tthis.agent.cancel().catch((error) => {');
  return source;
}

export function transformSource(source, version) {
  const expected = SOURCE_HASHES.get(version);
  if (!expected || createHash('sha256').update(source).digest('hex') !== expected) {
    throw new Error('Kimi ACP outcome interface is unsupported (' + version
      + '); update SoduWork before running this adapter.');
  }
  source = patchQueuedLaunch(source);
  // The observable native event is on the existing stream, but this SDK's
  // typed registration table omits it. Add only its validated projection.
  source = replaceOnce(source, '\tagentEvents = {', `\tagentEvents = {
\t\t"turn.step.completed": {
\t\t\tkind: "stream", name: "events", type: "turn.step.completed",
\t\t\tschema: object$1({type: literal("turn.step.completed"), turnId: number$1(), step: number$1().optional(), usage: unknown().optional(), finishReason: string(), providerFinishReason: string().optional()})
\t\t},`);
  source = replaceOnce(source, '\t\t\t}), events.on("turn.ended", (event) => {',
    `\t\t\t}), events.on("turn.step.completed", (event) => {
\t\t\t\tthis.dispatchTurnEvent(event.turnId, () => {
\t\t\t\t\tconst driver = this.driverFor(event.turnId);
\t\t\t\t\tconst usage = __soduworkKimiUsage(driver, event);
\t\t\t\t\tif (usage) this.emit({sessionId: this.sessionId, update: {sessionUpdate: "agent_message_chunk",
\t\t\t\t\t\tcontent: {type:"text",text:""}, _meta: {soduworkUsage: usage}}});
\t\t\t\t\tif (driver !== void 0) driver.soduworkFinishReason = event.providerFinishReason === "truncated"
\t\t\t\t\t\t? "max_tokens" : event.finishReason;
\t\t\t\t});
\t\t\t}), events.on("turn.ended", (event) => {`);
  source = replaceOnce(source,
    '\t\tonToolCallStarted(event) {\n\t\t\tif (this.driverFor(event.turnId) === void 0) return;',
    '\t\tonToolCallStarted(event) {\n\t\t\tif (this.driverFor(event.turnId) === void 0) return;\n\t\t\t__soduworkKimiStarted(this, event);');
  source = replaceOnce(source,
    '\t\tonToolUpdated(event) {\n\t\t\tif (this.driverFor(event.turnId) === void 0) return;',
    '\t\tonToolUpdated(event) {\n\t\t\tif (this.driverFor(event.turnId) === void 0) return;\n\t\t\t__soduworkKimiUpdated(this, event);');
  source = replaceOnce(source, '\t\t\t\t\tthis.onToolResult(event);',
    '\t\t\t\t\t__soduworkKimiEnded(this, event, this.onToolResult(event));');
  source = replaceOnce(source,
    '\t\t\t\tthis.emit({\n\t\t\t\t\tsessionId: this.sessionId,\n\t\t\t\t\tupdate: {\n\t\t\t\t\t\tsessionUpdate: "tool_call_update",\n\t\t\t\t\t\ttoolCallId: key,\n\t\t\t\t\t\tstatus: event.isError',
    '\t\t\t\treturn this.emit({\n\t\t\t\t\tsessionId: this.sessionId,\n\t\t\t\t\tupdate: {\n\t\t\t\t\t\tsessionUpdate: "tool_call_update",\n\t\t\t\t\t\ttoolCallId: key,\n\t\t\t\t\t\tstatus: event.isError');
  source = replaceOnce(source, '\t\t\tthis.emit(toolResultToSessionUpdate(this.sessionId, event, locations));',
    '\t\t\treturn this.emit(toolResultToSessionUpdate(this.sessionId, event, locations));');
  source = replaceOnce(source,
    `\t\tonTurnEnded(event) {
\t\t\tconst driver = this.driverFor(event.turnId);
\t\t\tif (driver === void 0) return;
\t\t\tconst error = event.error;
\t\t\tthis.settleDriver(driver, () => {
\t\t\t\tif (event.reason === "failed" && isAuthError(error)) {
\t\t\t\t\tdriver.reject(RequestError$1.authRequired(void 0, error?.message));
\t\t\t\t\treturn;
\t\t\t\t}
\t\t\t\tdriver.resolve({ stopReason: turnEndReasonToStopReason(event.reason, error) });
\t\t\t});
\t\t\tthis.emitUsageUpdate();
\t\t}`, `\t\tonTurnEnded(event) {
\t\t\tconst driver = this.driverFor(event.turnId);
\t\t\tif (driver === void 0) return;
\t\t\t__soduworkKimiTurnEnded(this, event, (outcome) => {
\t\t\t\tthis.settleDriver(driver, () => __soduworkKimiSettle(driver, outcome,
\t\t\t\t\tisAuthError, RequestError$1, turnEndReasonToStopReason));
\t\t\t\tthis.emitUsageUpdate();
\t\t\t}, (message) => this.settleDriver(driver,
\t\t\t\t() => driver.reject(RequestError$1.internalError(void 0, message))));
\t\t}`);
  source = replaceOnce(source,
    '\t\t\tthis.conn.sessionUpdate(notification).catch((error) => {',
    '\t\t\treturn this.conn.sessionUpdate(notification).then(() => true, (error) => {');
  source = replaceOnce(source,
    '\t\t\t\terror: error instanceof Error ? error.message : String(error)\n\t\t\t\t});\n\t\t\t});\n\t\t}\n\t\t/**\n\t\t* Cancel the in-flight turn',
    '\t\t\t\terror: error instanceof Error ? error.message : String(error)\n\t\t\t\t});\n\t\t\t\treturn false;\n\t\t\t});\n\t\t}\n\t\t/**\n\t\t* Cancel the in-flight turn');
  source = replaceOnce(source,
    '\t\t\tconst driver = this.driver;\n\t\t\tif (driver === void 0 || driver.settled) return;\n\t\t\tconst turnId = driver.turnId;',
    '\t\t\tconst driver = this.driver;\n\t\t\tif (driver === void 0 || driver.settled) return;\n\t\t\tif (__soduworkKimiCancel(this, driver)) return;\n\t\t\tconst turnId = driver.turnId;');
  source = replaceOnce(source,
    '\t\tsettleDriver(driver, action) {\n\t\t\tif (driver.settled) return;',
    '\t\tsettleDriver(driver, action) {\n\t\t\tif (driver.settled) return;\n\t\t\t__soduworkKimiRelease(driver);');
  source = replaceOnce(source,
    '\t\t\tthis.toolContext = options.toolContext;\n\t\t\tthis.completionFactory = options.completionEntry;',
    '\t\t\tthis.toolContext = options.toolContext;\n\t\t\tthis.soduworkCompletionScope = options.soduworkCompletionScope;\n\t\t\tthis.completionFactory = options.completionEntry;');
  source = replaceOnce(source,
    '\t\tcreateLoopFromSnapshot(snapshot, tools, completions, seededMessages, minimumNextTurnId = 0, historyRevision) {\n\t\t\tthis.initialized = true;\n\t\t\tconst loop = createLoop({',
    '\t\tcreateLoopFromSnapshot(snapshot, tools, completions, seededMessages, minimumNextTurnId = 0, historyRevision) {\n\t\t\tthis.initialized = true;\n\t\t\tconst loop = createLoop({\n\t\t\t\tsoduworkCompletionScope: {sessionId: this.sessionContext.sessionId, agentId: this.scopeContext.agentId},');
  source = replaceOnce(source,
    '\t\tdrainDetachedCompletions() {\n\t\t\tlet drained = false;',
    '\t\tdrainDetachedCompletions() {\n\t\t\tlet drained = false;\n\t\t\tlet enqueued = false;');
  source = replaceOnce(source,
    '\t\t\t\tif (this.turn !== void 0) this.completionHandoff = true;\n\t\t\t\tthis.mailbox.queue([entry]);\n\t\t\t\tdrained = true;',
    '\t\t\t\tif (__soduworkKimiQueueCompletion(this, slot, entry)) enqueued = true;\n\t\t\t\tdrained = true;');
  source = replaceOnce(source,
    '\t\t\tif (!drained) return;\n\t\t\tif (!this.resetting) this.held = false;\n\t\t\tthis.schedule();',
    '\t\t\tif (!drained) return;\n\t\t\t__soduworkKimiScheduleCompletions(this, enqueued);');
  source = replaceOnce(source,
    '\t\t\t\tif (event.type !== "llm.retrying") this.journal.append(enriched);\n\t\t\t\tif ((event.type === "tool.async_ended"',
    `\t\t\t\tif (event.type !== "llm.retrying") this.journal.append(enriched);
\t\t\t\t__soduworkKimiNativeCompletion({sessionId:this.sessionContext.sessionId,agentId:this.scopeContext.agentId,
\t\t\t\t\tpersist:(identity) => __soduworkKimiPersistCompletion(this, identity)}, enriched);
\t\t\t\tif ((event.type === "tool.async_ended"`);
  source = replaceOnce(source,
    '\t\tclosePromise = (async () => {\n\t\t\tawait klient.close();\n\t\t\tconst appendLogStore',
    '\t\tclosePromise = (async () => {\n\t\t\tawait klient.close();\n\t\t\t__soduworkKimiReleaseCompletions();\n\t\t\tconst appendLogStore');
  const importLine = 'import { settleTurnOutcome as __soduworkKimiSettle, stepUsage as __soduworkKimiUsage, '
    + 'toolStarted as __soduworkKimiStarted, toolUpdated as __soduworkKimiUpdated, toolEnded as __soduworkKimiEnded, '
    + 'turnEnded as __soduworkKimiTurnEnded, cancelSettlement as __soduworkKimiCancel, '
    + 'releaseSettlement as __soduworkKimiRelease, queueCompletion as __soduworkKimiQueueCompletion, '
    + 'scheduleCompletions as __soduworkKimiScheduleCompletions, '
    + 'nativeCompletion as __soduworkKimiNativeCompletion, '
    + 'persistNativeCompletion as __soduworkKimiPersistCompletion, '
    + 'flushOwnHistory as __soduworkKimiFlushHistory, '
    + 'queueAcpLaunch as __soduworkKimiQueuedLaunch, cancelAcpLaunch as __soduworkKimiCancelLaunch, '
    + 'newAcpPromptId as __soduworkKimiPromptId, '
    + 'releaseCompletions as __soduworkKimiReleaseCompletions } from '
    + JSON.stringify(import.meta.url) + ';\n';
  // The installed CLI has a hashbang which must remain its first source line.
  const firstLineEnd = source.startsWith('#!') ? source.indexOf('\n') + 1 : 0;
  return source.slice(0, firstLineEnd) + importLine + source.slice(firstLineEnd);
}

if (process.env.SODUWORK_KIMI_ACP_OUTCOME === '1') {
  delete process.env.SODUWORK_KIMI_ACP_OUTCOME;
  // This hook belongs to the ACP host, never a tool's child Node process.
  delete process.env.NODE_OPTIONS;
  registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file:')) return nextLoad(url, context);
      const file = fileURLToPath(url);
      const dist = dirname(file);
      const root = dirname(dist);
      if (basename(file) !== 'main.mjs' || basename(dist) !== 'dist'
          || basename(root) !== 'kimi-code' || basename(dirname(root)) !== '@moonshot-ai') {
        return nextLoad(url, context);
      }
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (manifest.name !== '@moonshot-ai/kimi-code') {
        throw new Error('Kimi ACP package identity is invalid; repair the adapter.');
      }
      const loaded = nextLoad(url, context);
      if (loaded.format !== 'module' || loaded.source == null) {
        throw new Error('Kimi ACP module format is unsupported; update SoduWork.');
      }
      const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
      return { ...loaded, source: transformSource(source, manifest.version) };
    },
  });
}
