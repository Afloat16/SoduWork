'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { plainArchivePath } = require('../app-readonly-history.cjs');
const { storedMessage } = require('./message-time');
const eventStream = require('../pi-session/event-stream');

const CHUNK = 64 * 1024, STRING_LIMIT = 32 * 1024, STRUCTURE_LIMIT = 1024 * 1024;
const MAX_PAGE = 2000, PAGE_BUDGET = 2 * 1024 * 1024;
const omittedText = '［过长的内容已保留在本机原档案中］';
const invalid = () => Object.assign(Error('无法完整核验本机历史记录，请检查原档案'), { code: 'NATIVE_HISTORY_UNAVAILABLE' });
const changed = () => Object.assign(Error('会话档案已变化，请重新打开历史'), { code: 'NATIVE_HISTORY_CHANGED' });
const previewKey = crypto.randomUUID();
const generation = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

// Large tool results may contain thousands of short fields rather than one
// large string. At the structural limit, validate and discard a complete batch
// of members of a tool payload. Never remove a routing or ownership field.
// The final parsed type/role must confirm this was a tool record, including
// when its discriminator occurs later or a duplicate key supersedes it.
function compactToolPayload(json) {
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\],:]/g;
  const stack = [];
  let best, previousString, key;
  for (const match of json.matchAll(tokens)) {
    const token = match[0], parent = stack.at(-1);
    if (token[0] === '"') {
      previousString = token.length <= 100 ? token : undefined;
      continue;
    }
    if (token === ':') {
      key = previousString && JSON.parse(previousString);
      continue;
    }
    if (token === '[' || token === '{') {
      let location;
      if (!parent) location = 'root';
      else if (parent.location === 'root' && (key === 'message' || key === 'data')) location = key;
      else if (parent.location === 'data' && key === 'event') location = 'event';
      else if (parent.location === 'payload' ||
          parent.location === 'message' && (key === 'content' || key === 'details') ||
          parent.location === 'event' && ['args', 'result', 'partialResult'].includes(key)) location = 'payload';
      stack.push({ start: match.index, token, location });
      if (stack.length > 512) throw invalid();
    } else if (token === '}' || token === ']') {
      if (parent?.token !== (token === '}' ? '{' : '[')) throw invalid();
      stack.pop();
    } else if (parent?.location === 'payload') {
      const length = match.index - parent.start;
      if (length > STRUCTURE_LIMIT / 8 && (!best || length > best.length))
        best = { ...parent, end: match.index, length };
    }
    key = previousString = undefined;
  }
  if (!best) throw invalid();
  // Parsing the exact removed prefix with its own closing delimiter prevents
  // malformed syntax from disappearing merely because the contents are opaque.
  try { JSON.parse(json.slice(best.start, best.end) + (best.token === '[' ? ']' : '}')); }
  catch { throw invalid(); }
  const placeholder = best.token === '[' ? 'null' : '"":null';
  return json.slice(0, best.start + 1) + placeholder + json.slice(best.end);
}

// Keep JSON structure (including duplicate keys and trailing fields) intact while
// discarding oversized values or replacing them with bounded text references.
// Both replacements are non-strings, so an oversized object key fails closed.
function lineParser(textPreviews, ownershipOnly) {
  let json = '', token = '', quoted = false, large = false, omitted = false, carry = '';
  let compacted = false;
  const prefixes = [];
  let previewBytes = 0, stringLength = 0;
  const special = /["\\\x00-\x1f]/g;
  function append(value) {
    json += value;
    if (json.length > STRUCTURE_LIMIT) {
      json = compactToolPayload(json);
      compacted = omitted = true;
    }
  }
  function addString(value) {
    stringLength += value.length;
    if (stringLength > STRING_LIMIT) large = true;
    // Keep a larger raw prefix outside the structural JSON budget for the
    // passive reader. The metadata reader never retains projected payloads.
    const remaining = Math.max(STRING_LIMIT, STRUCTURE_LIMIT - previewBytes);
    const cap = textPreviews ? Math.min(256 * 1024, remaining) : STRING_LIMIT;
    if (token.length < cap) token += value.slice(0, cap - token.length);
  }
  function write(value) {
    const data = carry + value;
    carry = '';
    for (let i = 0; i < data.length;) {
      if (!quoted) {
        const at = data.indexOf('"', i);
        append(data.slice(i, at < 0 ? data.length : at));
        if (at < 0) break;
        quoted = true; token = ''; large = false; stringLength = 0; i = at + 1;
        continue;
      }
      special.lastIndex = i;
      const hit = special.exec(data);
      addString(data.slice(i, hit ? hit.index : data.length));
      if (!hit) break;
      i = hit.index;
      if (hit[0] === '"') {
        // A large tool response can contain thousands of medium strings. Once
        // the skeleton is filling up, budget those values just like one giant
        // payload. Structural fields stay present and omitted keys still fail.
        const payload = large || stringLength > 1024 && json.length + token.length > STRUCTURE_LIMIT / 4;
        if (payload) {
          omitted = true;
          if (textPreviews && previewBytes < STRUCTURE_LIMIT) {
            // The token may end midway through a JSON escape. Decode only the
            // valid prefix; reserve a marker when the value exceeded its cap.
            let raw = token.slice(0, STRUCTURE_LIMIT - previewBytes), prefix;
            const cut = stringLength > raw.length;
            previewBytes += raw.length;
            for (let n = 0; n <= 6; n++) {
              try { prefix = JSON.parse('"' + raw + '"'); break; }
              catch { raw = raw.slice(0, -1); }
            }
            const index = prefixes.push({ text: prefix || '', cut }) - 1;
            append('{"' + previewKey + '":' + index + '}');
          } else append('null');
        } else append('"' + token + '"');
        quoted = false; token = ''; i++;
        continue;
      }
      if (hit[0] !== '\\') throw invalid();
      const size = data[i + 1] === 'u' ? 6 : 2;
      if (i + size > data.length) { carry = data.slice(i); break; }
      const escape = data.slice(i, i + size);
      if (!(size === 6 ? /^\\u[0-9a-f]{4}$/i : /^\\["\\/bfnrt]$/).test(escape)) throw invalid();
      addString(escape); i += size;
    }
  }
  return { write, finish() {
    if (quoted || carry) throw invalid();
    if (!json.trim()) return null;
    let entry;
    try { entry = JSON.parse(json); } catch { throw invalid(); }
    if (!entry || typeof entry.type !== 'string' || !entry.type) throw invalid();
    if (compacted && !(entry.type === 'message' && entry.message?.role === 'toolResult' ||
        entry.type === 'custom' && entry.customType === 'soduwork.task.tool')) throw invalid();
    // Access policy, task bindings, owner markers and unrecognized metadata
    // must reach the verifier in full. Only known display payloads may be elided.
    // Opaque extensions have no meaning to SoduWork's access model. Only an
    // ownership-only pass can discard them, and never return their data.
    if (ownershipOnly && omitted && entry.type === 'custom' && typeof entry.customType === 'string' &&
        entry.customType && !entry.customType.startsWith('soduwork.')) return { entry: { type: 'opaque-extension' } };
    if (omitted && !(entry.type === 'message' && typeof entry.message?.role === 'string' ||
        entry.type === 'custom' && entry.customType === 'soduwork.task.tool' ||
        ['compaction', 'branch_summary'].includes(entry.type))) throw invalid();
    return { entry, omitted, ...(prefixes.length ? { prefixes } : {}) };
  } };
}

// All offsets are absolute byte offsets. Never retain a full physical JSONL line.
async function* readEntries(handle, { start = 0, end, guard, textPreviews = false, observeBytes, ownershipOnly = false } = {}) {
  const stop = end ?? Number((await handle.stat()).size);
  const buffer = Buffer.allocUnsafe(CHUNK);
  let offset = start, checked = start, line = lineParser(textPreviews, ownershipOnly);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function decode(bytes, options) {
    try { return decoder.decode(bytes, options); } catch { throw invalid(); }
  }
  for (let pos = start; pos < stop;) {
    if (pos - checked >= 4 * 1024 * 1024) { guard?.(); checked = pos; }
    const { bytesRead } = await handle.read(buffer, 0, Math.min(stop - pos, CHUNK), pos);
    if (!bytesRead) throw changed();
    const data = buffer.subarray(0, bytesRead);
    observeBytes?.(data);
    let cursor = 0;
    while (cursor < data.length) {
      const newline = data.indexOf(10, cursor), done = newline >= 0;
      const last = done ? newline : data.length;
      line.write(decode(data.subarray(cursor, last), { stream: !done }));
      if (!done) break;
      const row = line.finish();
      if (row) yield { ...row, offset, nextOffset: pos + last + 1 };
      offset = pos + last + 1; cursor = last + 1; line = lineParser(textPreviews, ownershipOnly);
    }
    pos += bytesRead;
  }
  line.write(decode());
  const row = line.finish();
  if (row) yield { ...row, offset, nextOffset: stop };
}

// Complete the digest of ranges outside the requested message window without
// replaying their JSON. Hash the window itself from the bytes the parser uses.
async function hashRange(handle, hash, start, end, guard) {
  const buffer = Buffer.allocUnsafe(CHUNK);
  let checked = start;
  for (let pos = start; pos < end;) {
    if (pos - checked >= 4 * 1024 * 1024) { guard(); checked = pos; }
    const { bytesRead } = await handle.read(buffer, 0, Math.min(end - pos, buffer.length), pos);
    if (!bytesRead) throw changed();
    hash.update(buffer.subarray(0, bytesRead));
    pos += bytesRead;
  }
}

const goalQuality = require('./goal-quality');
const goalFinalizer = require('./goal-finalizer');
const goalContract = require('./goal-contract');
const { SCOPES } = eventStream;
const envelopes = [require('../pi-session/vision-contract'),
  require('../pi-session/plugin-context'), require('../pi-session/attachment-contract'),
  require('../pi-session/connector-context.cjs')].map(contract => contract.START).concat('<soduwork-material-context>');

function beforeEnvelope(text) {
  let end = text.length;
  for (const marker of envelopes) {
    const at = text.indexOf(marker);
    if (at >= 0) end = Math.min(end, at);
  }
  return text.slice(0, end);
}

function display(row, state) {
  const { entry, omitted } = row;
  if (entry.type === 'custom' && entry.customType === 'soduwork.message.scope') {
    const next = entry.data?.scope;
    if (!Object.values(SCOPES).includes(next)) throw invalid();
    if (next === SCOPES.GOAL_REVIEW && !state.auditStarted) state.preliminary = state.lastAssistant;
    if (next === SCOPES.GOAL_EXECUTION || next === SCOPES.GOAL_REVIEW) state.auditStarted = true;
    if (next === SCOPES.GOAL_EXECUTION || next === SCOPES.NORMAL) state.goalActive = next === SCOPES.GOAL_EXECUTION;
    state.scope = next;
    return null;
  }
  if (entry.type === 'custom' && entry.customType === goalFinalizer.ENTRY_TYPE) {
    const final = goalFinalizer.fromEntries([entry]);
    if (!final) return null;
    state.scope = SCOPES.NORMAL; state.goalActive = false; state.legacyStart = false;
    return { id: 'pi-history:' + row.offset, role: 'assistant', text: goalQuality.cleanVisible(final.rendered),
      completedAt: require('./message-time').epoch(entry.data?.at) || require('./message-time').epoch(entry.timestamp) };
  }
  if (entry.type !== 'message' || !['user', 'assistant'].includes(entry.message?.role)) return null;
  const message = storedMessage(entry), { content, role } = message;
  if (role === 'assistant' && ![SCOPES.NORMAL, SCOPES.GOAL_FINAL].includes(state.scope)) return null;
  function value(raw) {
    if (typeof raw === 'string') return raw;
    const prefix = raw && row.prefixes?.[raw[previewKey]];
    if (!prefix) return raw === null && omitted ? omittedText : '';
    if (!prefix.cut) return prefix.text;
    // A connector or attachment envelope can span the truncation point.
    // Never expose its internal payload merely because its end tag is absent.
    const visible = role === 'user' ? beforeEnvelope(prefix.text) : prefix.text;
    return visible + '\n' + omittedText;
  }
  let text = Array.isArray(content) ? content.filter(block => block?.type === 'text')
    .map(block => value(block.text)).join('\n') : value(content);
  if (!text && omitted) text = omittedText;
  if (role === 'user') {
    if (omitted && text.includes(omittedText)) {
      const visible = beforeEnvelope(text);
      if (visible !== text) text = visible + '\n' + omittedText;
      if (text.trimStart().startsWith(goalQuality.NORMAL_MARKER) && !text.includes('</soduwork-user-message>')) {
        const body = /<soduwork-user-message>\r?\n([\s\S]*)/.exec(text);
        text = goalQuality.normalPrompt(body ? body[1] : omittedText);
      }
      // The live classifier requires both ends of this private cycle prompt.
      if (text.trimStart().startsWith('<soduwork-internal-loop-cycle>') &&
          !text.trimEnd().endsWith('</soduwork-internal-loop-cycle>'))
        text += '\n</soduwork-internal-loop-cycle>';
    }
    text = require('../pi-session/connector-context.cjs').strip(text);
  }
  // Use the live text projection to remove internal controls, connector
  // envelopes and protocol text. Never return attachments or executable data.
  const projection = eventStream.create();
  projection.state.goalActive = state.goalActive;
  projection.state.currentScope = state.scope;
  projection.push({ type: 'message_end', replay: true, message: {
    role, content: role === 'user' ? text : [{ type: 'text', text }],
  } });
  const visible = projection.state.messages[0];
  state.scope = projection.state.currentScope;
  state.goalActive = projection.state.goalActive;
  if (projection.state.auditFrom >= 0) state.auditStarted = true;
  if (!visible) return null;
  if (role === 'user' && state.legacyStart) {
    state.legacyStart = false; state.goalActive = true; state.auditStarted = true; state.scope = SCOPES.GOAL_EXECUTION;
  }
  text = role === 'user' ? visible.text : goalQuality.cleanVisible(visible.blocks.filter(b => b.kind === 'text').map(b => b.text).join('\n'));
  if (role === 'assistant' && text.trim()) state.lastAssistant = row.offset;
  // Leave room for the renderer to include a second text copy in assistant
  // blocks. Most records, including multi-byte prose, remain intact.
  if (Buffer.byteLength(JSON.stringify(text)) > 768 * 1024)
    text = text.slice(0, 128 * 1024) + '\n' + omittedText;
  const id = typeof entry.id === 'string' ? entry.id.slice(0, 512) : 'pi-history:' + row.offset;
  return { id, role, text, ...(role === 'user' ? { sentAt: message.sentAt } : { completedAt: message.completedAt }),
    ...(role === 'user' && typeof message.submissionId === 'string' ? { submissionId: message.submissionId.slice(0, 128) } : {}) };
}

function recent() {
  const items = [];
  let bytes = 0;
  return { items, add(record) {
    record.bytes = 128 + Buffer.byteLength(JSON.stringify(record.item));
    items.push(record); bytes += record.bytes;
    while (items.length > MAX_PAGE || bytes > PAGE_BUDGET) bytes -= items.shift().bytes;
  } };
}

async function create({ app, session, id, guard, verifyOnlyPath }) {
  let found;
  if (!verifyOnlyPath) {
    found = await session.historyEntry(app, id, { strict: true });
    if (!found?.ok || found.entry?.id !== id || !found.entry.path) throw invalid();
    guard(found.entry);
  }
  const root = path.join(app.getPath('userData'), 'pi-agent');
  const spelling = verifyOnlyPath || found.entry.path, file = await plainArchivePath(root, spelling);
  // plainArchivePath uses the native resolver, which expands Windows short paths
  // and returns the filesystem's spelling on case-insensitive volumes.
  const realRoot = fs.realpathSync.native(root);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let reusableOnDisk, originalDigest, version, size, total = 0, stride = 64, prior = {};
  let points = [];
  let tail = recent(), hiddenOffset;
  let visibility = { scope: SCOPES.NORMAL, goalActive: false };
  function indexRow(row) {
    const checkpoint = total % stride === 0 ? { ...visibility } : null;
    const item = display(row, visibility);
    if (!item || row.offset === hiddenOffset) return;
    if (checkpoint) {
      points.push({ index: total, offset: row.offset, prior, visibility: checkpoint });
      if (points.length >= 4096) { stride *= 2; points = points.filter(point => point.index % stride === 0); }
    }
    tail.add({ index: total, item, prior });
    if (item.role === 'user') prior = { userIndex: total, userSubmissionId: item.submissionId, turnStartedAt: item.sentAt };
    total++;
  }
  function assertCurrent(verify) {
    verify();
    if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync.native(root) !== realRoot ||
        fs.realpathSync.native(spelling) !== file) throw changed();
    // Reinspect the index spelling as well as the resolved path. An intermediate
    // junction can be replaced after the initial plainArchivePath check.
    for (let cursor = path.resolve(spelling);;) {
      if (fs.lstatSync(cursor).isSymbolicLink()) throw changed();
      if (fs.realpathSync.native(cursor) === realRoot) break;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw changed();
      cursor = parent;
    }
    require('../plugin-resources').assertNoLinks(realRoot, file);
    if (generation(fs.lstatSync(file, { bigint: true })) !== version) throw changed();
  }
  const owners = new Set();
  const handle = await fs.promises.open(file, flags);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
    if (verifyOnlyPath && stat.size <= require('./device-history-native.cjs').MAX_BYTES) throw invalid();
    version = generation(stat); size = Number(stat.size); assertCurrent(guard);
    reusableOnDisk = process.platform !== 'win32' && stat.ino !== 0n && stat.ctimeNs % 1000000n !== 0n;
    const hash = reusableOnDisk ? null : crypto.createHash('sha256');
    let header = false, hasScope = false, hasFinal = false, goal, loopKind;
    for await (const row of readEntries(handle, { end: size, guard, textPreviews: !verifyOnlyPath, ownershipOnly: !!verifyOnlyPath,
      observeBytes: hash && (bytes => hash.update(bytes)) })) {
      const { entry } = row;
      if (!header) {
        if (entry.type !== 'session' || entry.id !== id) throw invalid();
        header = true; continue;
      }
      if (entry.type === 'session') throw invalid();
      if (entry.type === 'custom' && entry.customType === 'soduwork.work-entry') {
        if (entry.data?.version !== 1 || typeof entry.data.owner !== 'string' || !/^[a-f0-9]{32}$/.test(entry.data.owner)) throw invalid();
        if (!owners.has(entry.data.owner)) {
          owners.add(entry.data.owner);
          guard({ id, historyNativeOwners: [...owners] });
          if (owners.size > 1001) throw invalid();
        }
      }
      if (entry.type === 'custom' && entry.customType === 'soduwork.task.binding') {
        // Only ordinary local conversations are eligible for this passive path.
        // Even a binding whose version this client cannot decode is protected.
        guard({ id, historyProtection: 'account' });
        throw invalid();
      }
      if (verifyOnlyPath) continue;
      if (entry.type === 'custom') {
        if (entry.customType === 'soduwork.message.scope') hasScope = true;
        if (entry.customType === goalContract.ENTRY_TYPE) goal = goalContract.fromEntries([entry]);
        if (entry.customType === 'soduwork.goal.loop') loopKind = entry.data?.workKind;
        if (entry.customType === goalFinalizer.ENTRY_TYPE && goalFinalizer.fromEntries([entry])) hasFinal = true;
      }
      indexRow(row);
    }
    if (!header) throw invalid();
    originalDigest = hash?.digest('hex');
    assertCurrent(guard);
    if (verifyOnlyPath) return;
    // Legacy goals and an audit of the preceding draft can only be identified
    // after later records arrive. Reindex before exposing any provisional text.
    const legacy = !hasScope && (hasFinal || (goal?.intent === 'goal' &&
      (loopKind && loopKind !== 'conversation' || goalQuality.deliveryProfile(goal).kind !== 'conversation')));
    hiddenOffset = visibility.preliminary;
    if (legacy || hiddenOffset !== undefined) {
      visibility = { scope: SCOPES.NORMAL, goalActive: false, legacyStart: legacy };
      total = 0; stride = 64; prior = {}; points = []; tail = recent();
      const secondHash = originalDigest && crypto.createHash('sha256');
      for await (const row of readEntries(handle, { end: size, guard, textPreviews: true,
        observeBytes: secondHash && (bytes => secondHash.update(bytes)) })) indexRow(row);
      if (secondHash && secondHash.digest('hex') !== originalDigest) throw changed();
      assertCurrent(guard);
    }
  } finally { await handle.close(); }

  function bind(verify, fresh) {
    if (fresh?.id !== id || fresh.path !== spelling) throw changed();
    verify(fresh);
    if (owners.size) verify({ id, historyNativeOwners: [...owners] });
    assertCurrent(verify);
    async function readWindow(limit, before) {
      assertCurrent(verify);
      limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(limit)) || 100));
      const end = Math.max(0, Math.min(total, Number.isSafeInteger(before) ? before : total));
      const start = Math.max(0, end - limit);
      if (!end) return { items: [], start: 0, end, total, nextIsUser: tail.items[0]?.index === 0 && tail.items[0].item.role === 'user' };
      let selected, nextIsUser = false;
      if (start >= tail.items[0].index) {
        selected = tail.items.slice(start - tail.items[0].index, end - tail.items[0].index);
        nextIsUser = tail.items[end - tail.items[0].index]?.item.role === 'user';
      } else {
        const point = points[Math.floor(start / stride)];
        const page = recent();
        const fd = await fs.promises.open(file, flags);
        try {
          if (generation(await fd.stat({ bigint: true })) !== version) throw changed();
          const hash = originalDigest && crypto.createHash('sha256');
          let nextByte = point.offset;
          if (hash) await hashRange(fd, hash, 0, nextByte, verify);
          let index = point.index, priorUser = point.prior;
          const replayVisibility = { ...point.visibility };
          for await (const record of readEntries(fd, { start: point.offset, end: size, guard: verify, textPreviews: true,
            observeBytes: hash && (bytes => { hash.update(bytes); nextByte += bytes.length; }) })) {
            const item = display(record, replayVisibility);
            if (!item || record.offset === hiddenOffset) continue;
            if (index === end) { nextIsUser = item.role === 'user'; break; }
            if (index >= start) page.add({ item, index, prior: priorUser });
            if (item.role === 'user') priorUser = { userIndex: index, userSubmissionId: item.submissionId, turnStartedAt: item.sentAt };
            if (++index === total) break;
          }
          if (hash) {
            await hashRange(fd, hash, nextByte, size, verify);
            if (hash.digest('hex') !== originalDigest) throw changed();
          }
          selected = page.items;
          assertCurrent(verify);
        } finally { await fd.close(); }
      }
      if (!selected.length) throw changed();
      return { items: selected.map(record => ({ ...record.item })), start: selected[0].index, end, total, nextIsUser, ...selected[0].prior };
    }
    readWindow.assertCurrent = () => assertCurrent(verify);
    readWindow.reusableOnDisk = reusableOnDisk;
    readWindow.path = spelling;
    if (reusableOnDisk) readWindow.rebind = bind;
    return readWindow;
  }
  return bind(guard, found.entry);
}
module.exports = { create, readEntries };
