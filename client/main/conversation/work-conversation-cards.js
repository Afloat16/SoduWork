'use strict';

// Work forms belong to real conversations: Pi archives own identity and history; sidecar JSON stores UI state and attachments.
// Creating a form does not start an agent, fetch model configuration, or fabricate an assistant message to force persistence.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { scope, connectionScope, scopeMatches } = require('../platform-connections/runtime.cjs');
const memories = require('./session-memory');
const titles = require('./titles');
const metadataSnapshot = require('./metadata-snapshot.cjs');
const history = require('./work-card-history.cjs');
const ENTRY_TYPE = 'soduwork.work-entry';
const MAX_FILES = 32, MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024, MAX_STORE_BYTES = 256 * 1024 * 1024, MAX_CARDS = 100;
const ACTIONS = new Set(['work.requirement.create', 'work.automation.create']);
const queues = new Map();

const protectionCache = new Map();
const PROTECTION_PREFIX_BYTES = 8192;

function protectionSummary(record) {
  if (record?.version !== 1 || typeof record.sessionId !== 'string' || typeof record.owner !== 'string' || !Array.isArray(record.cards))
    throw Error('Invalid work card metadata');
  return { version: 1, owner: record.owner,
    ...(record.protection?.hasPrivateCards || record.cards.some(card => card?.actionId !== 'work.requirement.create')
      ? { hasPrivateCards: true } : {}),
    hasRequirement: record.protection?.hasRequirement === true ||
      record.cards.some(card => card?.actionId === 'work.requirement.create') };
}
function cacheProtection(file, revision, summary) {
  protectionCache.delete(file); protectionCache.set(file, { revision, summary });
  if (protectionCache.size > 128) protectionCache.delete(protectionCache.keys().next().value);
  return summary;
}
function protectionSnapshot(app, file) {
  let revision = 'invalid';
  try {
    if (path.dirname(path.resolve(file)) !== path.resolve(directory(app)) || !/^[a-f0-9]{64}\.json$/.test(path.basename(file)))
      throw Error('Invalid work card path');
    const snapshot = metadataSnapshot.read(app.getPath('userData'), file,
      { maxBytes: PROTECTION_PREFIX_BYTES, prefix: true, maxFileBytes: MAX_STORE_BYTES });
    revision = 'prefix:' + snapshot.revision;
    const prefix = snapshot.bytes.toString('utf8');
    // New records place the small authoritative header before attachment data.
    const boundary = prefix.search(/,"(?:display|cards)":/);
    let legacyOwner = '';
    if (boundary > 0) {
      const cached = protectionCache.get(file);
      if (cached?.revision === revision) return { revision, summary: cached.summary };
      const header = JSON.parse(prefix.slice(0, boundary) + '}'), summary = header.protection;
      if (header.version !== 1 || typeof header.sessionId !== 'string' || !header.sessionId ||
          location(app, header.sessionId) !== file || typeof header.owner !== 'string') throw Error('Invalid work card identity');
      legacyOwner = header.owner;
      if (summary?.version === 1 && summary.owner === header.owner && typeof summary.hasRequirement === 'boolean') {
        // Older headers identified requirements only. A nonempty legacy form
        // still contains private work data, even when its attachments are large.
        const privateCard = !summary.hasRequirement && !prefix.startsWith(',"cards":[]', boundary);
        return { revision, summary: cacheProtection(file, revision, privateCard ? { ...summary, hasPrivateCards: true } : summary) };
      }
    }
    if (snapshot.byteLength > metadataSnapshot.MAX_BYTES) return { revision, summary: { unknown: true, owner: legacyOwner } };
    const full = metadataSnapshot.read(app.getPath('userData'), file);
    revision = 'full:' + full.revision;
    const cached = protectionCache.get(file);
    if (cached?.revision === revision) return { revision, summary: cached.summary };
    const record = JSON.parse(full.bytes.toString('utf8'));
    if (typeof record.sessionId !== 'string' || !record.sessionId || location(app, record.sessionId) !== file)
      throw Error('Invalid work card identity');
    return { revision, summary: cacheProtection(file, revision, protectionSummary(record)) };
  } catch (error) {
    protectionCache.delete(file);
    if (error.code === 'ENOENT' && revision === 'invalid') return { revision: 'missing', summary: null };
    return { revision, summary: { invalid: true } };
  }
}
function protection(app, id) {
  return protectionSnapshot(app, location(app, id)).summary;
}

const directory = app => path.join(app.getPath('userData'), 'conversation-work-cards');
const location = (app, id) => path.join(directory(app), crypto.createHash('sha256').update(id).digest('hex') + '.json');
const sessionId = value => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw Error('会话标识无效');
  return value.trim();
};
function readLocalHistory(app, row, onDraft) {
  return history.read(app, row, location(app, sessionId(row.id)), MAX_STORE_BYTES, onDraft);
}
// The card projection can be read after logout. Only the signed-in owner
// can recover the separate composer choices, never a consent or policy.
function ownedDraftSelection(app, row, header) {
  if (!header || !Number.isSafeInteger(header.draftSelectionRevision) || header.draftSelectionRevision < 1) return;
  try {
    const identity = require('./requirement-context').cachedIdentity(app);
    if (!identity) return;
    const candidates = accountCandidates(app);
    if (!scopeMatches(header.owner, identity, candidates) ||
        row.workOwner && !scopeMatches(row.workOwner, identity, candidates)) return;
    return { draftSelection: normalizeDraftSelection(header.draftSelection), draftSelectionRevision: header.draftSelectionRevision };
  } catch { /* Missing or invalid choices must not hide saved work. */ }
}
function jsonValue(value) {
  let count = 0;
  const seen = new Set();
  function visit(item, depth) {
    if (++count > 100000 || depth > 32) throw Error('表单结构过大，请精简后重试');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (!item || typeof item !== 'object' || seen.has(item) ||
        (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null))
      throw Error('表单只能保存 JSON 数据，请重新打开后重试');
    seen.add(item);
    for (const child of Object.values(item)) visit(child, depth + 1);
    seen.delete(item);
  }
  visit(value, 0);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_JSON_BYTES) throw Error('表单正文超过 8 MB，未保存，请精简后重试');
  return JSON.parse(text);
}
function normalizeCard(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('缺少工作表单');
  const allowed = new Set(['id', 'actionId', 'prompt', 'seed', 'state', 'files', 'closed', 'revision', 'createdAt', 'updatedAt']);
  if (Object.keys(value).some(key => !allowed.has(key))) throw Error('工作表单包含不支持的字段');
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value.id)) throw Error('表单标识无效');
  if (!ACTIONS.has(value.actionId)) throw Error('此动作不支持保存到会话');
  if (typeof value.prompt !== 'string' || value.prompt.length > 1000000) throw Error('表单原文超过限制，未保存');
  if (value.closed !== undefined && typeof value.closed !== 'boolean') throw Error('表单关闭状态无效');
  if (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 0)) throw Error('表单版本无效');
  const fields = jsonValue({ prompt: value.prompt, seed: value.seed ?? {}, state: value.state ?? {} });
  if (!Array.isArray(value.files || []) || (value.files || []).length > MAX_FILES) throw Error('每张表单最多保存 32 份附件，未保存');
  let bytes = 0;
  const files = (value.files || []).map(file => {
    if (!file || typeof file !== 'object' || Array.isArray(file) ||
        Object.keys(file).some(key => !['name', 'type', 'lastModified', 'data'].includes(key))) throw Error('附件字段无效，请重新添加附件');
    if (typeof file.name !== 'string' || !file.name.trim() || file.name.length > 512 || /[\x00-\x1f/\\]/.test(file.name))
      throw Error('附件名称无效');
    if (typeof file.type !== 'string' || file.type.length > 200 ||
        !Number.isFinite(file.lastModified) || file.lastModified < 0 || typeof file.data !== 'string') throw Error('附件数据无效');
    if (file.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 || file.data.length % 4 ||
        /[^A-Za-z0-9+/=]/.test(file.data)) throw Error('附件内容损坏或超过 64 MB，未保存');
    const decoded = Buffer.from(file.data, 'base64');
    if (decoded.toString('base64') !== file.data) throw Error('附件内容编码无效');
    bytes += decoded.length;
    if (bytes > MAX_FILE_BYTES) throw Error('一张表单的附件合计超过 64 MB，未保存');
    return { name: file.name, type: file.type, lastModified: file.lastModified, data: file.data };
  });
  return { id: value.id, actionId: value.actionId, ...fields, files, closed: value.closed === true,
    ...(value.revision === undefined ? {} : { revision: value.revision }) };
}
function normalizeDraftSelection(value) {
  const limits = { adapterId: 160, modelName: require('../../core/model-choice').nameLimit(value?.modelName),
    modelLabel: 300, modelProviderId: 160, reasoningEffort: 40, thinkingLevel: 40, requestedAccessMode: 8 };
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(limits, key))) throw Error('草稿执行选项包含不支持的字段');
  const result = { adapterId: 'pi', modelName: '', modelLabel: '', reasoningEffort: '', thinkingLevel: '' };
  for (const [key, text] of Object.entries(value)) {
    if (typeof text !== 'string' || text.length > limits[key] || /[\x00-\x1f\x7f]/.test(text)) throw Error('草稿执行选项无效');
    result[key] = text.trim();
  }
  if (Object.hasOwn(result, 'requestedAccessMode') && !require('../access-control/policy').MODES.has(result.requestedAccessMode))
    throw Error('草稿执行选项无效');
  result.adapterId ||= 'pi';
  return result;
}
function accountCandidates(app) {
  try { return require('../device-auth').profiles(app); } catch (_) { return []; }
}
function accountOwner(uid) {
  return crypto.createHash('sha256').update('soduwork-account\0' + uid).digest('hex').slice(0, 32);
}
function restoredRequirementCard(card, captured) {
  const state = card?.state;
  if (card?.actionId !== 'work.requirement.create' || state?.version !== 1 ||
      !['draft', 'loading', 'error'].includes(state.phase) || state.submission != null || state.receipt != null ||
      typeof state.ownerScope !== 'string' || state.ownerScope.length > 8192) return card;
  try {
    const parts = state.ownerScope.split('@');
    if (parts.length !== 4 || parts[0] !== 'soduwork_work_task_ops_v1') return card;
    const [savedHub, savedDevice, uid] = parts.slice(1).map(decodeURIComponent);
    if ([savedHub, savedDevice, uid].some((value, index) => !value || /[\x00-\x1f\x7f]/.test(value) ||
        encodeURIComponent(value) !== parts[index + 1])) return card;
    const hub = new URL(captured.identity.hub);
    const currentHub = hub.protocol.toLowerCase() + '//' + hub.host.toLowerCase() + hub.pathname.replace(/\/+$/, '');
    // Outer record/session ownership has already been checked. The saved UI
    // tuple cannot establish identity: verify its account against trusted auth.
    if (savedHub !== currentHub || accountOwner(uid) !== captured.owner) return card;
    // Device re-enrollment can recover local draft text, never pending task
    // creation, submission retries, receipts or entities from another Hub.
    const ownerScope = [parts[0], ...[currentHub, captured.identity.clientId, uid].map(encodeURIComponent)].join('@');
    return ownerScope === state.ownerScope ? card : { ...card, state: { ...state, ownerScope } };
  } catch (_) { return card; }
}
function canLinkReceipt(app, row, record, actor) {
  if (!actor.authenticated || !actor.identity?.hub || !record.owner) return false;
  const hub = actor.identity.hub.replace(/\/+$/, '');
  if (row.creator) return Boolean(row.creator.account && accountOwner(row.creator.account) === record.owner &&
    typeof row.creator.hub === 'string' && row.creator.hub.replace(/\/+$/, '') === hub);
  // Older form-only chats have a Hub-stamped local binding but no catalog creator.
  const local = require('./history-access').classifyLocal(app, row.id, row);
  return !local.invalid && local.ownership(row.id).records.some(item => item.hub === hub && item.owner === record.owner);
}
// Shared history carries display data only. Do not restore the creator's
// pending submissions, account scope, selected model, or file payloads.
function historicalCard(card, sameHub) {
  const text = value => typeof value === 'string' ? value : '';
  const { phase, receipt, draft, proposal } = card.state || {};
  const anchor = card.seed?.transcriptAnchor;
  const transcriptAnchor = Number.isSafeInteger(anchor?.after)
    ? { after: anchor.after, messageKey: text(anchor.messageKey) } : undefined;
  return { id: text(card.id), actionId: card.actionId, prompt: text(card.prompt),
    createdAt: Number(card.createdAt) || 0, updatedAt: Number(card.updatedAt) || 0,
    seed: { transcriptAnchor }, files: [], closed: true,
    state: { phase: text(phase), draft: { title: text(draft?.title), note: text(draft?.note) },
      proposal: { title: text(proposal?.title) },
      ...(receipt ? { receipt: { title: text(receipt.title), gone: receipt.gone === true,
        ...(sameHub && text(receipt.id) ? { id: receipt.id } : {}) } } : {}) } };
}
function draftHeader(prefix, id, acceptsOwner) {
  const boundary = prefix.search(/,"(?:display|cards)":/);
  if (boundary < 1) return '';
  const record = JSON.parse(prefix.slice(0, boundary) + '}');
  if (record.version !== 1 || record.sessionId !== id || !acceptsOwner(record.owner) ||
      !Number.isSafeInteger(record.draftSelectionRevision) || record.draftSelectionRevision <= 0 ||
      !record.draftSelection) return '';
  return normalizeDraftSelection(record.draftSelection).adapterId;
}

// Only the sidebar badge is shared across device users. Never hydrate an
// executable draft or return the selected model and provider from this path.
async function localDraftAdapter(app, id) {
  try {
    const header = await metadataSnapshot.readAsync(app.getPath('userData'), location(app, id),
      { maxBytes: PROTECTION_PREFIX_BYTES, prefix: true, maxFileBytes: MAX_STORE_BYTES, singleLink: true });
    return draftHeader(header.bytes.toString('utf8'), id, () => true);
  } catch { return ''; }
}

function visibleHistory(app, rows, identity, desktop = false, captured) {
  return require('./history-access').visible(app, rows, identity, desktop, captured).map(row => {
    // Draft selection is separate from the Pi archive format and execution
    // provenance. Read only the bounded header, never card attachments.
    let selected = '';
    if (row.workOnly === true && !row.live && !row.cached && !row.cloud && !row.accountConversation &&
        !row.accountProjection && !row.remoteProjection) {
      try {
        const prefix = metadataSnapshot.read(app.getPath('userData'), location(app, row.id),
          { maxBytes: PROTECTION_PREFIX_BYTES, prefix: true, maxFileBytes: MAX_STORE_BYTES }).bytes.toString('utf8');
        selected = draftHeader(prefix, row.id, owner => scopeMatches(owner, identity, accountCandidates(app)));
      } catch (_) { /* Missing legacy selection is not evidence of a chosen runtime. */ }
    }
    return { ...row, draftAdapterId: selected };
  });
}
async function storedText(app, file) {
  const stat = await fsp.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) return null;
  try {
    return await metadataSnapshot.readText(app.getPath('userData'), file, MAX_STORE_BYTES);
  } catch (error) {
    if (error.code === 'CONVERSATION_METADATA_TOO_LARGE') return null;
    if (error.code === 'ENOENT') throw Error('工作表单存档已变化，请重新打开会话');
    throw error;
  }
}
async function diskRecord(app, id) {
  try {
    const text = await storedText(app, location(app, id));
    if (text === null) throw Error('工作表单存档大小或路径无效');
    const row = JSON.parse(text);
    if (row.version !== 1 || row.sessionId !== id || typeof row.owner !== 'string' || !Array.isArray(row.cards)) throw Error('工作表单存档格式无效');
    if (Object.hasOwn(row, 'draftSelection')) {
      row.draftSelection = normalizeDraftSelection(row.draftSelection);
      if (!Number.isSafeInteger(row.draftSelectionRevision) || row.draftSelectionRevision < 1) throw Error('草稿执行选项版本无效');
    } else if (Object.hasOwn(row, 'draftSelectionRevision')) throw Error('草稿执行选项缺失');
    return row;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('无法读取已保存的工作表单：' + String(error.message || error));
  }
}
function serial(key, action) {
  const job = (queues.get(key) || Promise.resolve()).catch(() => {}).then(action);
  queues.set(key, job);
  return job.finally(() => { if (queues.get(key) === job) queues.delete(key); });
}
async function assertCreatedTask(app, rawId, taskId, identity) {
  const id = sessionId(rawId);
  return serial(location(app, id), async () => {
    const record = await diskRecord(app, id);
    if (!record || !scopeMatches(record.owner, identity, accountCandidates(app)))
      throw Error('这条工作表单会话属于另一个账号或尚未保存');
    if (!record.cards.some(card => card.actionId === 'work.requirement.create' &&
        card.state?.phase === 'succeeded' && card.state.receipt?.id === taskId && !card.state.receipt.gone))
      throw Error('这条会话没有该需求的创建回执，请保存工作卡片后重试');
  });
}
function archiveFile(app, planned) {
  const base = path.resolve(app.getPath('userData')), root = path.join(base, 'pi-agent', 'sessions');
  const file = path.resolve(planned?.file || ''), relative = path.relative(root, file);
  if (!path.isAbsolute(planned?.file || '') || !relative || relative === '..' ||
      relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || path.extname(file) !== '.jsonl' ||
      !planned.header || planned.header.type !== 'session' || planned.header.id !== planned.id)
    throw Error('会话存档计划路径无效');
  let cursor = base;
  for (const part of ['', ...path.relative(base, path.dirname(file)).split(path.sep)]) {
    if (part) cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw Error('会话存档目录不能是链接');
  }
  return file;
}
function removeOwnedDraft(created, owner) {
  try {
    const stat = fs.lstatSync(created.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 256 * 1024 ||
        stat.dev !== created.stat.dev || stat.ino !== created.stat.ino) return;
    const bytes = fs.readFileSync(created.file), header = Buffer.from(JSON.stringify(created.header) + '\n');
    if (bytes.length <= header.length && header.subarray(0, bytes.length).equals(bytes)) {
      fs.unlinkSync(created.file); return;
    }
    if (!bytes.subarray(0, header.length).equals(header)) return;
    const entries = bytes.subarray(header.length).toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    if (entries.some(entry => entry.type !== 'session_info' &&
        !(entry.type === 'custom' && entry.customType === ENTRY_TYPE && entry.data?.owner === owner))) return;
    fs.unlinkSync(created.file);
  } catch (_) { /* Never remove a replaced archive or a conversation that has started. */ }
}
function removeReservedSelection(app, created, owner, selection) {
  if (!selection || fs.existsSync(created.file)) return;
  try {
    const file = location(app, created.header.id), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return;
    const expected = Buffer.from(JSON.stringify({ version: 1, sessionId: created.header.id, owner,
      draftSelection: selection, draftSelectionRevision: 1,
      protection: { version: 1, owner, hasRequirement: false }, cards: [] }));
    // Filesystem filters may report a container size rather than decoded bytes.
    // Read at most the exact expected payload plus one byte; never remove a
    // later writer's record or allocate from an untrusted reported file size.
    const fd = fs.openSync(file, 'r'), bytes = Buffer.alloc(expected.length + 1);
    let read = 0;
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) return;
      while (read < bytes.length) {
        const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
        if (!count) break;
        read += count;
      }
    } finally { fs.closeSync(fd); }
    const current = fs.lstatSync(file);
    if (read === expected.length && bytes.subarray(0, read).equals(expected) &&
        current.dev === stat.dev && current.ino === stat.ino && !current.isSymbolicLink()) fs.unlinkSync(file);
  } catch (_) { /* Keep a later writer's card or selection record. */ }
}

function create({ app, identityOf, session, accountHistory, sharedHistory, cloudHistory, newCwd, loadStorageSdk: load, replace = fsp.rename, notify = () => {} }) {
  const epoch = identity => require('../device-auth').historyEpoch(identity);
  async function auth() {
    const selection = epoch();
    const identity = await identityOf(app);
    if (selection !== epoch()) throw Error('账号或服务已切换，请在当前会话重试');
    if (!identity) throw Error('请先登录 SoduWork');
    return { identity, owner: scope(identity), connection: connectionScope(identity), epoch: epoch(identity) };
  }
  async function guard(captured) {
    const now = await auth();
    if (captured.owner !== now.owner || captured.connection !== now.connection || captured.epoch !== now.epoch)
      throw Error('账号或服务已切换，请在当前会话重试');
  }
  async function nativeRow(id, captured, lookup) {
    await guard(captured);
    const live = session.findBySessionId?.(id);
    const row = live ? live.historyRow?.() || { id, adapterId: live.adapterId }
      : await session.archivedConversation(app, id, lookup);
    await guard(captured);
    return row;
  }
  function ownedRow(id, captured, row) {
    if (!row) throw Error('这条会话已经不存在，工作表单未保存');
    const access = require('./history-access');
    access.assertReadable(app, id, access.actor(app, captured.identity), { ...row, id });
    if (row.cached === true) throw Error('这条会话是只读历史副本，不能保存工作表单');
    // usageIdentity contains Hub and client identifiers, not an account-signed credential.
    // Validate account ownership through persisted memory, requirement, and segment bindings rather than treating missing tokens as unauthorized history.
    if (row.workOwner && !scopeMatches(row.workOwner, captured.identity, accountCandidates(app))) throw Error('这条会话属于另一个账号');
    const segments = require('./runtime-segments').read(app, id);
    if (segments) require('./runtime-segments').assertOwner(app, segments, captured.identity);
    const linked = require('./requirement-context').read(app, id);
    if (linked && !scopeMatches(linked.owner, captured.identity, accountCandidates(app))) throw Error('这条需求会话属于另一个账号');
    // Legacy bindings can migrate on first use. Finish all non-mutating
    // permission checks before allowing that migration.
    memories.binding(app, id, captured.identity);
    return { ...row, id };
  }
  async function resolve(id, captured) {
    return ownedRow(id, captured, await nativeRow(id, captured));
  }
  function owner(record, captured) {
    if (record && record.owner !== captured.owner && !scopeMatches(record.owner, captured.identity, captured.candidates || accountCandidates(app)))
      throw Error('工作表单属于另一个账号，请切回原账号');
  }
  const attempt = async action => {
    try { return await action(); }
    catch (error) {
      const reason = String(error.message || error);
      if (error.status === 403 || error.status === 401 || error.code === 'WORK_CARD_FORBIDDEN' ||
          /另一个账号|其他账号|请切回原账号|请先登录|请切回原连接|无权操作/.test(reason))
        return { ok: false, code: 'WORK_CARD_FORBIDDEN', reason: '无权操作，请检查当前账号和服务' };
      return { ok: false, reason,
        ...(['STALE_DRAFT_SELECTION', 'WORK_CONVERSATION_STARTED'].includes(error.code) ? { code: error.code } : {}) };
    }
  };
  function draftOnly(id, row) {
    return row.workOnly === true && !session.findBySessionId?.(id) && !require('./runtime-segments').read(app, id);
  }
  function assertDraftOnly(id, row) {
    if (!draftOnly(id, row)) throw Object.assign(Error('会话已经开始执行，请使用当前会话的模型和 Agent 选择器'), { code: 'WORK_CONVERSATION_STARTED' });
  }
  async function writeRecord(id, captured, record, validate = resolve) {
    const { cards, ...header } = record;
    const file = location(app, id), text = history.encode({ ...header, protection: protectionSummary(record) }, cards, MAX_STORE_BYTES);
    if (Buffer.byteLength(text) > MAX_STORE_BYTES) throw Error('本会话的表单材料超过 256 MB，未保存，请减少附件或新建会话');
    await fsp.mkdir(directory(app), { recursive: true });
    // Some Windows filesystems reject extension changes during atomic rename.
    const temp = path.join(path.dirname(file), crypto.randomUUID() + '.tmp.json');
    try {
      await fsp.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
      // Selection and cards share this session queue and the final identity check.
      await validate(id, captured);
      for (let retry = 0; ; retry++) {
        try { await replace(temp, file); break; }
        catch (error) {
          if (!['EBUSY', 'EPERM'].includes(error.code) || retry === 4) throw error;
          await new Promise(done => setTimeout(done, 25 * 2 ** retry));
          await validate(id, captured);
        }
      }
    } finally { await fsp.unlink(temp).catch(() => {}); }
    await guard(captured);
  }
  function publicPresence(row, selection, workOnly = draftOnly(row.id, row)) {
    const { workOwner, ...rest } = titles.decorate(app, row);
    return { ...rest, workOnly, draftAdapterId: workOnly ? selection?.adapterId || '' : '' };
  }
  function restoredCards(id, row, record, captured) {
    const workOnly = draftOnly(id, row);
    // Keep retired actions in the sidecar. The regular chat UI only accepts
    // supported cards; a historical draft is not a submitted message.
    const cards = (record?.cards || []).filter(card => ACTIONS.has(card.actionId))
      .map(card => restoredRequirementCard(card, captured));
    return { ok: true, sessionId: id, cards,
      presence: publicPresence(row, record?.draftSelection, workOnly), workOnly,
      draftSelection: workOnly ? record?.draftSelection || null : null,
      draftSelectionRevision: workOnly ? record?.draftSelectionRevision || 0 : 0 };
  }
  async function reserve(raw = {}) {
    return attempt(async () => {
      const captured = await auth(), title = titles.normalize(raw.title || '工作记录');
      const selection = raw.draftSelection === undefined ? null : normalizeDraftSelection(raw.draftSelection);
      let sdk, planned, created, memory, storage;
      try {
        // Explicit storage SDK injection remains available to isolated legacy
        // tests. Production always delegates SDK work to the runtime process.
        if (load) { sdk = await load(app); await guard(captured); }
        const cwd = newCwd(raw);
        const workspaces = require('./workspace-binding.cjs'), workspace = workspaces.capture(cwd);
        if (sdk) {
          const manager = sdk.SessionManager.create(cwd,
            sdk.getDefaultSessionDir(cwd, path.join(app.getPath('userData'), 'pi-agent')));
          planned = { id: manager.getSessionId(), file: manager.getSessionFile(), header: manager.getHeader() };
        } else {
          storage = typeof session.reserveArchive === 'function' ? session : require('../agent-runtime/process-session');
          planned = await storage.reserveArchive(app, cwd, title, captured.owner);
        }
        await guard(captured);
        const { id, header } = planned, file = archiveFile(app, planned);
        const binding = path.join(app.getPath('userData'), 'session-memory-bindings',
          crypto.createHash('sha256').update(id).digest('hex') + '.json');
        if (fs.existsSync(binding)) throw Error('会话标识已被占用，请重试');
        memories.bind(app, id, captured.identity, [], true);
        memory = { file: binding, stat: fs.lstatSync(binding), bytes: fs.readFileSync(binding) };
        // Create only the SDK-provided native header. Metadata append stays
        // in the worker and cannot load execution or SDK code into main.
        const fd = fs.openSync(file, 'wx', 0o600);
        try { created = { file, stat: fs.fstatSync(fd), header }; fs.writeFileSync(fd, JSON.stringify(header) + '\n'); }
        finally { fs.closeSync(fd); }
        await guard(captured);
        if (sdk) {
          const stored = require('../pi-session/session-helpers').openArchive(sdk, file);
          stored.appendSessionInfo(title);
          stored.appendCustomEntry(ENTRY_TYPE, { version: 1, owner: captured.owner });
        } else await storage.commitArchive(app, planned);
        await guard(captured);
        let selected = { draftSelection: null, draftSelectionRevision: 0 };
        if (selection) {
          selected = await writeDraftSelection(id, { selection, revision: 0 }, false);
          if (!selected.ok) throw Error(selected.reason);
        }
        await guard(captured);
        const presence = publicPresence({ id, title, cwd, adapterId: 'pi', at: Date.now(), count: 0,
          usedHarnesses: [], state: 'idle', workOnly: true }, selected.draftSelection);
        workspaces.write(app, id, workspace, null);
        notify({ kind: 'work-conversation-created', sessionId: id, ref: '', presence });
        return { ok: true, sessionId: id, title, presence, workOnly: true,
          draftSelection: selected.draftSelection, draftSelectionRevision: selected.draftSelectionRevision,
          snapshot: { messages: [], tools: [], status: 'idle', workOnly: true } };
      } catch (error) {
        if (storage && planned) await Promise.resolve().then(() => storage.abandonArchive(app, planned)).catch(() => {});
        if (created) { removeOwnedDraft(created, captured.owner); removeReservedSelection(app, created, captured.owner, selection); }
        if (memory) {
          try {
            const stat = fs.lstatSync(memory.file);
            if (!stat.isSymbolicLink() && stat.dev === memory.stat.dev && stat.ino === memory.stat.ino &&
                fs.readFileSync(memory.file).equals(memory.bytes)) fs.unlinkSync(memory.file);
          } catch (_) { /* Keep another writer's replacement intact. */ }
        }
        throw error;
      }
    });
  }
  async function read(rawId, deviceActor) {
    return attempt(async () => {
      let id = sessionId(rawId);
      // Cached local transcripts have no native work-card archive. Their scoped
      // index authorizes passive preparation only, never card writes or execution.
      const lookupIndex = key => sharedHistory?.store ? sharedHistory.store.get(key) : session.indexedHistoryRow?.(key);
      const emptyCards = sessionId => ({ ok: true, sessionId, cards: [], workOnly: false, draftSelection: null, draftSelectionRevision: 0 });
      const access = require('./history-access');
      if (id.startsWith('rq-view-')) throw Error('请切回原账号打开需求会话');
      const { isLocalIdentity } = require('./shared-history.cjs');
      const partitions = require('./requirement-partitions.cjs');
      if (deviceActor) partitions.assertVisible(app, id, deviceActor);
      // Capture authorization before yielding on the index. For a trusted
      // desktop read the currently signed-in local profile is sufficient.
      let captured = deviceActor ? null : await auth();
      const cached = await lookupIndex(id);
      if (deviceActor) access.assertLocalCurrent(app, deviceActor);
      else await guard(captured);
      const indexed = isLocalIdentity(cached, id) ? cached : null;
      if (indexed?.deleted) throw Error('这条会话已经不存在，工作表单未保存');
      if (deviceActor && indexed) {
        const live = session.findBySessionId?.(indexed.id)?.historyRow?.();
        const evidence = live ? require('./history-evidence.cjs').mergeNativeEvidence(indexed, live) : indexed;
        const { sharedContext } = require('./device-local-continuation.cjs');
        if (sharedContext(app, evidence, deviceActor)) {
          const shared = { ...emptyCards(indexed.id), sharedOnDevice: true };
          const record = await diskRecord(app, indexed.id);
          access.assertLocalCurrent(app, deviceActor);
          if (!record?.cards.length) return shared;
          const latest = await lookupIndex(id);
          access.assertLocalCurrent(app, deviceActor);
          if (!isLocalIdentity(latest, id) || latest.id !== indexed.id || latest.deleted ||
              !sharedContext(app, latest, deviceActor))
            throw Error('会话已变化，请重新打开');
          const sameHub = canLinkReceipt(app, latest, record, deviceActor);
          return { ...shared, sameHub,
            cards: record.cards.filter(card => ACTIONS.has(card?.actionId)).map(card => historicalCard(card, sameHub)) };
        }
      }
      if (deviceActor && !deviceActor.readScope) throw Error('请先登录后查看工作表单');
      if (deviceActor?.authenticated && deviceActor.identity?.session && indexed?.localReplica &&
          scopeMatches(indexed.workOwner, deviceActor.identity, deviceActor.candidates)) {
        const started = require('./requirement-history-preview.cjs').eligible(indexed) &&
          (!indexed.workOnly || indexed.nativeSessionStarted);
        const draft = !started && indexed.workOnly && !indexed.nativeSessionStarted && !(indexed.count > 0) &&
          require('./requirement-history-preview.cjs').localRow(indexed) && protection(app, indexed.id)?.hasRequirement;
        if (started || draft) {
          // The SQLite index and owner-stamped form can restore the editor and
          // timeline locally. A stale workOnly flag must not hide an executed chat.
          const live = session.findBySessionId?.(indexed.id)?.historyRow?.();
          const evidence = live ? require('./history-evidence.cjs').mergeNativeEvidence(indexed, live) : indexed;
          const record = await diskRecord(app, indexed.id);
          access.assertCurrent(app, deviceActor);
          access.assertReadable(app, indexed.id, deviceActor, evidence);
          owner(record, deviceActor);
          return restoredCards(indexed.id, { ...indexed, workOnly: Boolean(draft) }, record, deviceActor);
        }
      }
      if (!captured) {
        captured = await auth();
        const renewed = access.actor(app, captured.identity);
        if (deviceActor.connectionEpoch !== renewed.connectionEpoch ||
            deviceActor.readScope !== renewed.readScope) throw Error('账号或服务已切换，请重新打开会话');
      }
      if (indexed?.cached === true) {
        if (require('./history-cache-policy.cjs').automaticAccountCache(cached))
          throw Error('这条会话已经不存在，工作表单未保存');
        const access = require('./history-access');
        access.assertReadable(app, cached.id, access.actor(app, captured.identity), cached);
        return { ok: true, sessionId: cached.id, cards: [], presence: publicPresence({ ...cached, workOnly: false }),
          workOnly: false, draftSelection: null, draftSelectionRevision: 0 };
      }
      if (indexed) id = sessionId(indexed.id);
      const retained = indexed && (indexed.deviceHistory || indexed.deviceTransferId || indexed.historyContentState === 'missing');
      let native;
      try {
        native = await nativeRow(id, captured, retained ? { nativeOnly: true, metadataOnly: true } : undefined);
      } catch (error) {
        if (error.historyAccessFailure || error.code !== 'RUNNER_HISTORY_UNAVAILABLE' || !indexed?.deviceHistory || !indexed.adapterId) throw error;
        // A stopped Runner can mask a separate Pi index error. Only a verified
        // retained ordinary chat may skip forms; the transcript independently
        // checks archive ownership and tool receipts before displaying or continuing.
        const pi = await session.historyEntry?.(app, id, { strict: true });
        const requested = sessionId(rawId), latest = await lookupIndex(requested);
        await guard(captured);
        if ((!pi?.ok && pi?.notFound !== true) || (pi?.ok && (pi.entry?.id !== id || indexed.adapterId === 'pi')) || !isLocalIdentity(latest, requested) ||
            latest.id !== id || latest.deleted || latest.cached || !latest.deviceHistory || latest.adapterId !== indexed.adapterId) throw error;
        const access = require('./history-access');
        const nativePi = pi.ok ? pi.entry : null;
        if (!access.usesDeviceChatContext(app, { chatId: id }, latest, nativePi)) throw error;
        const evidence = require('./history-evidence.cjs').mergeNativeEvidence(latest, nativePi);
        access.assertDeviceReadable(app, id, access.actor(app, captured.identity), evidence);
        return emptyCards(id);
      }
      let row = native || (retained ? indexed : null);
      if (!row && indexed && require('./controlled-only-requirement-history.cjs').authorize(
        app, indexed, deviceActor || access.actor(app, captured.identity))) {
        // A delegated task can have saved output before its host engine has
        // a native archive. Let the authorized history reader open the journal.
        if (deviceActor) access.assertLocalCurrent(app, deviceActor);
        return emptyCards(id);
      }
      const evidence = native && indexed ? require('./history-evidence.cjs').mergeNativeEvidence(indexed, native) : row;
      if (evidence && isLocalIdentity(evidence, id) &&
          (deviceActor || !native?.workOnly && access.usesDeviceChatContext(app, { chatId: id }, evidence)) &&
          access.assertDeviceReadable(app, evidence.id, access.actor(app, captured.identity), evidence)?.sharedOnDevice) {
        // New native evidence can invalidate a previously editable index entry.
        return { ...emptyCards(evidence.id), ...(deviceActor ? { sharedOnDevice: true } : {}) };
      }
      if (row) {
        try { row = ownedRow(id, captured, row); }
        catch (error) {
          // Some Pi archives predate native ownership markers. The indexed creator
          // can authorize viewing the transcript, but cannot authorize private forms.
          if (deviceActor && ['HISTORY_OWNER_MISSING', 'HISTORY_HUB_MISSING'].includes(error.code) &&
              indexed?.creator && native?.id === id && !native.creator && !protection(app, id)) {
            access.assertDeviceReadable(app, id, deviceActor, evidence);
            return emptyCards(id);
          }
          throw error;
        }
      }
      if (!row && await (cloudHistory?.isRemoteKnown?.(id) ?? false)) {
        // Card restoration runs before Agent opening. Cloud handoff and
        // Hub-side branch conversations have no local work-card store; the
        // ordinary opener still authorizes their readonly contents through
        // the remote runtime once its handle reopens the handoff.
        await guard(captured);
        return { ok: true, sessionId: id, cards: [], workOnly: false,
          draftSelection: null, draftSelectionRevision: 0 };
      }
      if (accountHistory && (!row || row.accountProjection || row.adapterId === 'account-sync')) {
        // Card restoration runs before Agent opening. Resolve a trusted account
        // alias here as well, without starting a runtime or trusting renderer flags.
        const item = await accountHistory.row(id);
        await guard(captured);
        if (!item || item.deleted) throw Error('这条会话已经不存在，工作表单未保存');
        const native = await require('./account-native-source.cjs').resolve({ app, session, item, identity: captured.identity });
        await guard(captured);
        if (!native) {
          // Other devices' transcripts have no local work-card store. The
          // ordinary account opener still authorizes their readonly contents.
          return { ok: true, sessionId: id, cards: [], workOnly: false,
            draftSelection: null, draftSelectionRevision: 0 };
        }
        id = sessionId(native.id);
        row = await resolve(id, captured);
      }
      if (!row) throw Error('这条会话已经不存在，工作表单未保存');
      const record = await diskRecord(app, id);
      owner(record, captured); await guard(captured);
      const latest = row.workOnly ? await resolve(id, captured) : row;
      await guard(captured);
      return restoredCards(id, latest, record, captured);
    });
  }
  // Only an explicit action can hydrate a saved editor. Resolve the actor and
  // canonical local row again; the display projection grants no authority.
  async function edit(rawId, cardId, revision) {
    return attempt(async () => {
      const id = sessionId(rawId);
      if (typeof cardId !== 'string' || !Number.isSafeInteger(revision) || revision < 0) throw Error('工作表单标识或版本无效');
      const captured = await auth();
      return serial(location(app, id), async () => {
        const access = require('./history-access'), actor = access.actor(app, captured.identity);
        const validate = row => {
          if (!require('./local-history-store.cjs').isLocalHistoryRow(row) || row.id !== id)
            throw Error('本机工作表单已变化，请重新打开会话');
          require('./requirement-partitions.cjs').assertVisible(app, id);
          access.assertReadable(app, id, actor, row);
          access.assertOwner(app, id, actor, row);
        };
        // Reject mismatched owners before reading the editable attachment bytes.
        validate(await sharedHistory?.store?.get(id));
        const record = await diskRecord(app, id);
        owner(record, captured);
        const card = record?.cards.find(item => item.id === cardId);
        if (!card || !ACTIONS.has(card.actionId) || (card.revision || 0) !== revision)
          throw Error('工作表单已变化，请重新打开会话');
        const latest = await sharedHistory.store.get(id);
        await guard(captured);
        validate(latest);
        return { ok: true, sessionId: id, card: restoredRequirementCard(card, captured) };
      });
    });
  }
  async function save(rawId, value) {
    return attempt(async () => {
      const id = sessionId(rawId), captured = await auth(), card = normalizeCard(value), file = location(app, id);
      return serial(file, async () => {
        const previous = await diskRecord(app, id);
        owner(previous, captured);
        const row = await resolve(id, captured);
        const cards = previous?.cards.slice() || [], index = cards.findIndex(item => item.id === card.id);
        const before = index < 0 ? null : cards[index];
        if (before && !ACTIONS.has(before.actionId)) throw Error('这条历史记录只可查看');
        if (card.revision !== undefined && card.revision !== (before?.revision || 0)) throw Error('表单已在其他窗口更新，请重新打开后继续编辑');
        if (index < 0 && cards.length >= MAX_CARDS) throw Error('本会话已保存 100 张工作表单，请新建会话');
        const at = Math.max(Date.now(), Number(before?.updatedAt || 0) + 1);
        const saved = { ...card, revision: (before?.revision || 0) + 1, createdAt: before?.createdAt || at, updatedAt: at };
        if (index < 0) cards.push(saved); else cards[index] = saved;
        if (row.workOnly && row.workOwner && !row.cloud && sharedHistory?.register) {
          // The native archive already exists. Index it before advancing the card
          // revision so a failed index write can retry the same save.
          const [indexed] = await sharedHistory.register([{ ...row, adapterId: 'pi',
            archived: row.archived === true || session.isArchived?.(app, id) === true }], { onlyIfMissing: true });
          if (indexed.deleted) throw Error('这条会话已经不存在，工作表单未保存');
        }
        await writeRecord(id, captured, { version: 1, sessionId: id, owner: captured.owner, cards,
          ...(previous ? { protection: protectionSummary(previous) } : {}),
          ...(previous?.draftSelection ? { draftSelection: previous.draftSelection,
            draftSelectionRevision: previous.draftSelectionRevision } : {}) });
        notify({ kind: 'work-card-saved', sessionId: id, ref: '', cardId: saved.id, revision: saved.revision,
          presence: { ...publicPresence(row, previous?.draftSelection), at } });
        return { ok: true, card: saved, display: history.project(saved) };
      });
    });
  }
  async function saveDraftSelection(rawId, value) {
    return writeDraftSelection(rawId, value, true);
  }
  async function writeDraftSelection(rawId, value, announce) {
    return attempt(async () => {
      const id = sessionId(rawId), captured = await auth();
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.keys(value).some(key => !['selection', 'revision'].includes(key)) ||
          !Number.isSafeInteger(value.revision) || value.revision < 0) throw Error('草稿执行选项版本无效');
      const selected = normalizeDraftSelection(value.selection);
      return serial(location(app, id), async () => {
        const previous = await diskRecord(app, id);
        owner(previous, captured);
        const row = await resolve(id, captured);
        assertDraftOnly(id, row);
        if (value.revision !== (previous?.draftSelectionRevision || 0))
          throw Object.assign(Error('执行选项已在其他窗口更新，请重新打开会话后选择'), { code: 'STALE_DRAFT_SELECTION' });
        const revision = value.revision + 1;
        await writeRecord(id, captured, { version: 1, sessionId: id, owner: captured.owner,
          cards: previous?.cards || [], ...(previous ? { protection: protectionSummary(previous) } : {}),
          draftSelection: selected, draftSelectionRevision: revision }, async (key, actor) => {
          const latest = await resolve(key, actor); assertDraftOnly(key, latest); return latest;
        });
        if (announce) notify({ kind: 'work-draft-selection-saved', sessionId: id, ref: '',
          presence: publicPresence(row, selected) });
        return { ok: true, draftSelection: selected, draftSelectionRevision: revision };
      });
    });
  }
  async function findTaskCreation(rawTaskId) {
    return attempt(async () => {
      const taskId = sessionId(rawTaskId), captured = await auth();
      let files;
      try { files = await fsp.readdir(directory(app), { withFileTypes: true }); }
      catch (error) { if (error.code !== 'ENOENT') throw error; files = []; }
      for (const file of files) {
        if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
        const target = path.join(directory(app), file.name), text = await storedText(app, target);
        if (text === null) continue;
        const row = JSON.parse(text);
        if (row.version !== 1 || typeof row.sessionId !== 'string' ||
            location(app, row.sessionId) !== target || !Array.isArray(row.cards) ||
            !scopeMatches(row.owner, captured.identity, accountCandidates(app))) continue;
        if (!row.cards.some(card => card.actionId === 'work.requirement.create' &&
            card.state?.phase === 'succeeded' && card.state.receipt?.id === taskId && !card.state.receipt.gone)) continue;
        // A saved creation receipt is provenance, not proof that its archive still exists.
        const live = session.findBySessionId?.(row.sessionId);
        const archive = live || await session.archivedConversation(app, row.sessionId);
        if (!archive) continue;
        await resolve(row.sessionId, captured);
        return { ok: true, sessionId: row.sessionId };
      }
      await guard(captured);
      return { ok: true, sessionId: '' };
    });
  }
  return { reserve, read, edit, save, saveDraftSelection, findTaskCreation };
}
function install({ ipcMain, BrowserWindow, ...options }) {
  const controller = create({ ...options, notify: event => {
    for (const win of BrowserWindow?.getAllWindows?.() || []) {
      try { if (!win.isDestroyed()) win.webContents.send('pi-session-event', event); } catch (_) { /* Recover state on the next read if the window is closing. */ }
    }
  } });
  for (const [channel, method] of [['pi-session-reserve-work', 'reserve'], ['pi-session-work-cards', 'read'],
    ['pi-session-edit-work-card', 'edit'],
    ['pi-session-save-work-card', 'save'], ['pi-session-save-work-draft-selection', 'saveDraftSelection'],
    ['pi-session-find-task-creation', 'findTaskCreation']]) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!require('../access-control/preferences').isTrusted(event))
        return { ok: false, reason: '请在 SoduWork 工作区中操作工作表单' };
      if (method === 'read') return controller.read(args[0], require('./history-access').actor(options.app));
      return controller[method](...args);
    });
  }
  return controller;
}
module.exports = { protection, protectionSnapshot, create, install, normalizeCard, visibleHistory, localDraftAdapter, readLocalHistory, ownedDraftSelection, assertCreatedTask, location, ENTRY_TYPE, MAX_FILES, MAX_FILE_BYTES, MAX_STORE_BYTES };
