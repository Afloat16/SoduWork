'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const access = require('./history-access');
const runtime = require('../platform-connections/runtime.cjs');
const storage = require('./local-fork-store.cjs');
const source = require('./local-fork-source.cjs');
const { choose, selected } = require('./local-fork-text.cjs');
const disabled = () => { throw Error('分支不可用，请核对登录账号、会话和工作位置。'); };
const enabled = () => process.env.SODUWORK_LOCAL_FORK === '1';

function exposed({ id, parent, title, through, directory, tree, turns, draft, version, child, origins, inheritedLocal,
    offset = 0, sendFrom = 0, skipHistory = false }) {
  return { id, parent, through, cwd: tree ? '' : directory?.cwd || '', turns, draft, version, child,
    offset, sendFrom, skipHistory, inheritedLocal, title, commit: tree?.commit, names: origins?.map(item => item?.names) };
}

function install({ app, ipcMain, session, history, workRoot, newCwd, attachPreview, confirmForkAccess }) {
  const store = storage.create(app.getPath('userData'));
  const plans = new Map();
  const cursors = new Map();
  const disabledOwners = new Set();
  // Ephemeral, bounded, keyed by the owner-specific source digest. No query or text is retained.
  const usage = new Map();
  let stopped = false;
  const learning = () => !stopped && enabled() && process.env.SODUWORK_FORK_MEMORY === '1';
  const recalling = () => learning() && process.env.SODUWORK_FORK_RECALL === '1';
  function current(actor) {
    if (stopped || !actor?.authenticated || !actor.owner || !actor.readScope) disabled();
    access.assertCurrent(app, actor);
    return runtime.connectionScope(actor.identity);
  }
  function trusted(event) {
    if (!event?.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        !require('../access-control/preferences').isTrusted(event) ||
        require('../work-preview').isAppComposer?.(event.sender)) disabled();
  }
  async function restoreOrigins(actor, row) {
    if (!row || row.origins) return row;
    // A pre-upgrade draft has a text checksum and a native revision but no
    // attachment positions. Only the unchanged parent can supply them.
    const previous = await source.read({ app, session, history, workRoot, actor,
      id: row.parent, through: row.through, inherited: [], anchor: row.turns.at(-1)[1] });
    if (previous.revision !== row.revision || !previous.origins) disabled();
    const count = Math.min(previous.turns.length, row.turns.length);
    if (!count || JSON.stringify(previous.turns.slice(-count)) !== JSON.stringify(row.turns.slice(-count))) disabled();
    const missing = Array(row.turns.length - count).fill(null);
    return { ...row, origins: missing.concat(previous.origins.slice(-count)) };
  }
  async function snapshot(actor, options) {
    if (options.forkId) {
      const row = await restoreOrigins(actor, store.get(current(actor), options.forkId));
      const segment = require('./local-fork-text.cjs').prefix(row, options.position);
      const sourceId = segment.origins.at(-1).id;
      if ((row.child || sourceId) !== options.id || segment.turns.at(-1)[1] !== options.anchor) disabled();
      const original = await readable(actor, sourceId);
      if (row.child) {
        // Inherited replies belong to the active chat's project and title.
        // Keep the ancestor's coordinates only for authorized material previews.
        const parent = await snapshot(actor, { id: row.child });
        return { ...parent, ...segment, parent: row.child };
      }
      const directory = source.workspace(app, workRoot(), original);
      return { ...segment, parent: sourceId, root: row.root, baseTitle: row.baseTitle, directory };
    }
    let parent = store.child(current(actor), options.id);
    if (parent && !parent.origins) {
      try { parent = await restoreOrigins(actor, parent); }
      catch { current(actor); }
    }
    const inherited = parent?.turns || [];
    const positions = parent?.origins || inherited.map(() => null);
    const pick = await source.read({ app, session, history, workRoot, actor, ...options, inherited, positions });
    const withheld = parent?.skipHistory ? inherited.length : parent?.sendFrom || 0;
    pick.inheritedLocal = Math.max(0, withheld - (pick.offset || 0));
    pick.sendFrom = Math.max(pick.sendFrom || 0, pick.inheritedLocal);
    // Only a title generated for this fork can inherit its family. Keep user suffixes intact.
    const sameFamily = parent?.title && parent.title === pick.sourceTitle;
    pick.root = sameFamily ? parent.root : options.id;
    pick.baseTitle = sameFamily ? parent.baseTitle : String(pick.sourceTitle || '未命名对话').replace(/\s+/g, ' ').trim();
    delete pick.sourceTitle;
    if (options.tree) {
      if (process.env.SODUWORK_FORK_WORKTREE !== '1') disabled();
      pick.tree = require('./local-fork-worktree.cjs').inspect(pick.directory, workRoot());
    }
    return pick;
  }
  async function readable(actor, id) {
    const row = await history.store.get(id);
    current(actor);
    if (row?.id !== id || row.deleted || row.cached || row.workOnly || row.cloud || !access.usesDeviceChatContext(app, { chatId: id }, row)) disabled();
    access.assertReadable(app, id, actor, row);
    source.verifySegments(app, actor, row);
    source.verifyOwner(app, actor, id);
    return row;
  }
  let timer, running = false;
  function schedule(wait = 100) {
    if (running || !learning()) return;
    clearTimeout(timer);
    timer = setTimeout(drain, Math.max(100, wait)).unref();
  }
  // Keep the retry token independent of the chat send queue. A restart can
  // resume extraction, but can never replay a submission.
  async function drain() {
    if (!learning()) return;
    running = true;
    let next;
    try {
      const index = store.facts();
      if (!index) return;
      const actor = access.actor(app);
      const owner = current(actor);
      for (const job of index.pending(owner)) {
        if (!learning()) return;
        try {
          await readable(actor, job.chat);
          const messages = await history.store.conversationTranscript(job.chat, { includeDraftState: true });
          await readable(actor, job.chat);
          if (!learning()) return;
          current(actor);
          if (Boolean(job.branch) === store.marked(job.chat) && index.resolve(job, messages)) continue;
        } catch { /* A late or temporarily inaccessible archive is not evidence. */ }
        if (!learning()) return;
        current(actor);
        index.defer(job);
      }
      next = index.delay(owner);
    } catch { /* Unavailable local memory must never block normal chats. */ }
    finally {
      running = false;
      if (Number.isFinite(next)) schedule(next - Date.now());
    }
  }
  schedule(1000);
  function accepted(identity, id, text, completion, submissionId) {
    if (!learning() || !id || typeof text !== 'string' || !text.trim()) return;
    const actor = access.actor(app);
    const owner = current(actor);
    if (runtime.connectionScope(identity) !== owner) return;
    const generation = store.facts()?.epoch(owner) || 0;
    void Promise.resolve(completion).then(result => {
      if (!learning() || result?.cancelled || result?.paused || result?.failed ||
          result?.uncertain || result?.error || result?.ok === false) return;
      current(actor);
      const index = store.facts(true);
      if (generation === index.epoch(owner) && index.enqueue(owner, id, text, store.marked(id), submissionId)) schedule();
    }).catch(() => { /* Optional indexing does not own the original submission. */ });
  }
  function personal(actor, sessionId, currentId = sessionId) {
    if (!recalling()) return;
    return async (query, recent, snapshotOnly = false) => {
      if (!recalling() || typeof query !== 'string' || !query.trim()) return [];
      const owner = current(actor);
      if (disabledOwners.has(owner)) return [];
      const localId = sessionId?.() || '';
      // An unresolved device id must never degrade into a cross-chat query.
      if (sessionId && !localId) return [];
      const index = store.facts();
      const rows = await index?.recall(owner, query, async id => {
        try {
          if (localId ? localId !== id : store.marked(id)) return [];
          await readable(actor, id);
          const archive = await history.store.conversationTranscript(id, { includeDraftState: true });
          await readable(actor, id);
          return archive;
        } catch { return []; }
      }, localId);
      current(actor);
      const chat = currentId?.();
      const prior = Array.isArray(recent) ? recent.findLast(item => item.role === 'user') : null;
      const evidence = prior ? [{ role: prior.role, text: prior.text, taskId: prior.taskId, attachments: prior.attachments }] : [];
      const candidates = (rows || []).map(row => {
        const supported = index.supports(owner, chat, row, evidence);
        let reason = 'terms';
        if (supported) reason = 'recent';
        else if (row.precise) reason = 'identifier';
        else if (row.structure) reason = 'structure';
        else if (row.expanded) reason = 'alias';
        let attached = false;
        return {
          text: row.text, tier: row.tier, supported, incomplete: row.incomplete,
          active: () => recalling() && current(actor) === owner && !disabledOwners.has(owner) &&
            index.active(owner, localId, row) && (!supported ||
              (currentId?.() === chat && index.supports(owner, chat, row, evidence))),
          report(state) {
            if (attached || current(actor) !== owner) return;
            attached = state === 'used';
            usage.delete(row.locator);
            if (usage.size >= 128) usage.delete(usage.keys().next().value);
            usage.set(row.locator, { state, reason, at: Date.now() });
          },
        };
      });
      // Runner consumes the selection immediately. Never export live database
      // callbacks to the worker as part of a per-turn result.
      return snapshotOnly ? candidates.filter(row => row.active()).map(({ text, tier, supported, incomplete }) =>
        ({ text, tier, supported, incomplete })) : candidates;
    };
  }
  function rememberCursor(actor, state) {
    if (cursors.size >= 32) cursors.delete(cursors.keys().next().value);
    const token = crypto.randomUUID();
    cursors.set(token, { actor, ...state, until: Date.now() + 300000 });
    return token;
  }
  async function evidence(actor, data) {
    const query = String(data.query || '').trim().slice(0, 160);
    const cursor = cursors.get(data.after);
    if (data.after) {
      if (!cursor || cursor.until <= Date.now() || cursor.query !== query || cursor.archived !== data.archived) disabled();
      access.assertSameActor(cursor.actor, actor);
    }
    const page = await history.store.page({ after: cursor?.after, limit: 10, archived: data.archived === true });
    const owner = current(actor);
    const pages = cursor?.pages || [];
    const signature = storage.digest(JSON.stringify(page.chats.map(item => item.id)));
    if (!cursor?.chat && pages.includes(signature)) {
      return { rows: [], next: null, incomplete: true, archived: data.archived === true };
    }
    const rows = [];
    let unavailable = 0;
    let resume;
    const start = cursor?.chat ? page.chats.findIndex(item => item.id === cursor.chat) : 0;
    if (start < 0) disabled();
    for (const item of page.chats.slice(start)) {
      try {
        await readable(actor, item.id);
        const messages = await history.store.conversationTranscript(item.id, { includeDraftState: true });
        if (!messages.length) { unavailable++; continue; }
        const row = await readable(actor, item.id);
        const matches = require('./local-fork-learning.cjs').matches(messages, query, row.id);
        const offset = cursor?.chat === item.id ? cursor.offset : 0;
        const version = () => storage.digest(JSON.stringify(messages));
        if (offset && cursor.version !== version()) disabled();
        const limit = Math.min(matches.length, offset + 50 - rows.length);
        for (const hit of matches.slice(offset, limit)) rows.push({ ...hit, title: row.title,
          forgotten: store.facts()?.visible(owner, hit.text) === false });
        if (limit < matches.length) {
          resume = { after: cursor?.after, chat: item.id, offset: limit, version: version() };
          break;
        }
      } catch { unavailable++; }
    }
    current(actor);
    // The catalog cursor can refer to another account's local row. Keep it in the main process.
    const stalled = !resume && page.next && JSON.stringify(page.next) === JSON.stringify(cursor?.after);
    if (stalled) unavailable++;
    const next = !stalled && (resume || page.next) ? rememberCursor(actor, {
      after: page.next, ...resume, query, archived: data.archived,
      pages: resume ? pages : [...pages.slice(-31), signature],
    }) : null;
    return { rows, incomplete: unavailable > 0, next, archived: data.archived === true };
  }
  async function publish(actor, event, input) {
    const owner = current(actor);
    const check = () => { trusted(event); if (current(actor) !== owner) disabled(); };
    const options = { id: input.id, through: input.through, anchor: input.anchor,
      forkId: input.forkId, position: input.position, tree: input.tree === true };
    const pick = await snapshot(actor, options);
    check();
    const token = crypto.randomUUID();
    const { preferences: saved, ...record } = pick;
    const settings = () => input.preview ? source.selectedPreview(session, event, options.id, input.preview, saved) : saved;
    const preferences = settings();
    const draft = store.confirm(owner, token, { ...record, native: true });
    const files = require('./workspace-binding.cjs');
    const worker = session.reserveArchive ? session : require('../agent-runtime/process-session');
    let plan, binding, scratch, label;
    let linked = false, bound = false, committed = false, published = false;
    try {
      store.reserve(owner, draft.id, token);
      const cwd = draft.tree ? await require('./local-fork-worktree.cjs').allocate(draft.directory,
        draft.tree, draft.id, workRoot(), check) : draft.directory?.cwd || (scratch = newCwd());
      check();
      if (draft.directory && !draft.tree) files.check(draft.directory.binding, cwd);
      const workspace = files.capture(cwd);
      // A shared project never shares the parent's private delivery directory.
      if (draft.directory) workspace.deliveryWorkspaceKey = require('./delivery-workspace.cjs').allocate(cwd).key;
      plan = await worker.reserveArchive(app, cwd, draft.title, actor.owner);
      check();
      // A native fork resumes an existing archive on first send. Obtain its own
      // grant before publishing that archive, even for a shared directory.
      const full = preferences?.mode === 'full';
      if (full) {
        if (await confirmForkAccess?.(event) !== true)
          throw Object.assign(Error('已取消完全访问'), { code: 'FORK_CONSENT_CANCELLED' });
        check();
        files.check(workspace, cwd);
      }
      const latest = await snapshot(actor, options);
      check();
      if (storage.digest(JSON.stringify(pick)) !== storage.digest(JSON.stringify(latest)) ||
          JSON.stringify(settings()) !== JSON.stringify(preferences)) disabled();
      const id = plan.id;
      const memory = require('./session-memory');
      const filename = path.join(app.getPath('userData'), 'session-memory-bindings', storage.digest(id) + '.json');
      if (fs.existsSync(filename) || store.marked(id)) disabled();
      memory.bind(app, id, actor.identity, [], true);
      binding = { filename, bytes: fs.readFileSync(filename) };
      files.write(app, id, workspace, null);
      linked = true;
      store.bind(owner, draft.id, token, id);
      bound = true;
      await worker.commitArchive(app, plan, selected(draft),
        full ? { ...preferences, confirmedFullAccessFor: id } : preferences);
      committed = true;
      check();
      label = require('./titles').save(app, id, draft.title, { automatic: true });
      // Count only the child's own messages, as in the native history projection.
      const row = { id, cwd, title: draft.title, ...label, count: 0,
        ...(workspace.deliveryWorkspaceKey ? { deliveryWorkspaceKey: workspace.deliveryWorkspaceKey } : {}),
        at: Date.now(), adapterId: 'pi', state: 'completed', usedHarnesses: [preferences?.adapterId || 'pi'] };
      await history.register([row]);
      published = true;
      check();
      return row;
    } catch (error) {
      // Do not remove a discovered archive or its authorization records.
      if (published || committed && await history.store.get(plan.id)) throw error;
      if (plan) await worker.abandonArchive(app, plan);
      store.rollback(owner, draft.id, token, bound ? plan.id : null);
      if (label) require('./titles').remove(app, plan.id);
      if (linked) files.forget(app, plan.id);
      if (binding && fs.readFileSync(binding.filename).equals(binding.bytes)) fs.unlinkSync(binding.filename);
      if (scratch) { try { fs.rmdirSync(scratch); } catch { /* Keep a nonempty workspace. */ } }
      throw error;
    }
  }
  async function handle(event, op, data = {}) {
    trusted(event);
    const actor = access.actor(app);
    const owner = current(actor);
    if (op === 'list') return store.list(owner);
    if (op === 'forget') return store.forget(owner, data.id);
    if (op === 'forgetAll') {
      if (!data.account || data.account !== actor.owner) disabled();
      for (const [id, plan] of plans) if (plan.actor.owner === actor.owner) plans.delete(id);
      return store.forgetAll(owner);
    }
    if (op === 'catalog' && enabled()) {
      if (disabledOwners.has(owner)) disabled();
      const index = store.facts();
      if (!index) return { rows: [], next: null };
      const titles = new Map();
      const cursor = cursors.get(data.before);
      if (data.before) {
        if (!cursor?.catalog || cursor.until <= Date.now()) disabled();
        access.assertSameActor(cursor.actor, actor);
      }
      const view = await index.catalog(owner, cursor?.catalog, async id => {
        await readable(actor, id);
        const messages = await history.store.conversationTranscript(id, { includeDraftState: true });
        titles.set(id, (await readable(actor, id)).title);
        return messages;
      }, usage);
      current(actor);
      trusted(event);
      if (view.next) view.next = rememberCursor(actor, { catalog: view.next });
      for (const row of view.rows) row.title = titles.get(row.sessionId);
      return view;
    }
    if (op === 'note') {
      if (data.account !== actor.owner) disabled();
      await readable(actor, data.id);
      current(actor);
      trusted(event);
      return store.note(owner, data.id, data.updated);
    }
    if (op === 'forgetFact') {
      await readable(actor, data.id);
      const messages = await history.store.conversationTranscript(data.id);
      const item = messages.filter(entry => entry.role === 'user')[data.turn - 1];
      if (!item || !require('./local-fork-recall.cjs').extract(item.text).some(fact =>
        fact.start === data.start && fact.end === data.end && fact.text === data.text)) disabled();
      await readable(actor, data.id);
      current(actor);
      trusted(event);
      return store.facts(true).forget(owner, data.text);
    }
    if (op === 'summaries') {
      const offset = Number.isSafeInteger(data.offset) && data.offset >= 0 ? data.offset : 0;
      const entries = store.summaries(owner, offset);
      const rows = [];
      for (const row of entries.slice(0, 20)) {
        try { await readable(actor, row.child); rows.push(row); } catch { /* Hide unavailable sources. */ }
      }
      current(actor);
      trusted(event);
      return { rows, account: actor.owner, next: entries.length === 21 ? offset + 20 : null };
    }
    if (op === 'evidence' && enabled()) {
      const page = await evidence(actor, data);
      trusted(event);
      return page;
    }
    if (op === 'remove') return store.remove(owner, data.id);
    if (op === 'get') {
      const draft = store.get(owner, data.id);
      if (draft.child) disabled();
      return exposed(draft);
    }
    if (op === 'edit') {
      if (typeof data.draft !== 'string') disabled();
      const blocked = require('./local-fork-recall.cjs').sensitive(data.draft);
      const saved = store.edit(owner, data.id, data.version, blocked ? '' : data.draft);
      return { version: saved.version, private: blocked };
    }
    if (op === 'child') {
      const row = store.child(owner, data.id);
      if (!row) return null;
      await readable(actor, data.id);
      current(actor);
      trusted(event);
      if (!enabled()) return { id: row.id, child: row.child, turns: row.turns };
      return exposed(row);
    }
    if (!enabled()) disabled();
    if (op === 'create') return publish(actor, event, data);
    if (op === 'materials') {
      const row = await restoreOrigins(actor, store.get(owner, data.id));
      return require('./local-fork-materials.cjs').open(row, data.to, history, async id => {
        if (row.child) await readable(actor, row.child);
        await readable(actor, id);
        trusted(event);
        store.get(current(actor), row.id);
      }, view => attachPreview(view, actor, event));
    }
    for (const [token, plan] of plans) if (plan.until <= Date.now()) plans.delete(token);
    if (op === 'locations') {
      if (process.env.SODUWORK_FORK_WORKTREE !== '1') return false;
      const row = await readable(actor, data.id);
      const directory = source.workspace(app, workRoot(), row);
      return Boolean(directory && require('./local-fork-worktree.cjs').inspect(directory, workRoot()));
    }
    if (op === 'preview') {
      const options = { id: data.id, through: data.through, anchor: data.anchor, tree: data.tree === true,
        forkId: data.forkId, position: data.position };
      const pick = await snapshot(actor, options);
      current(actor);
      trusted(event);
      const token = crypto.randomUUID();
      if (plans.size >= 32) plans.delete(plans.keys().next().value);
      plans.set(token, { actor, frame: event.senderFrame, options, checksum: storage.digest(JSON.stringify(pick)),
        until: Date.now() + 120000 });
      return { ...exposed(pick), token };
    }
    const plan = plans.get(data.token);
    if (!plan || plan.frame !== event.senderFrame) disabled();
    access.assertSameActor(plan.actor, actor);
    if (op === 'cancel') return plans.delete(data.token);
    if (op !== 'confirm' && op !== 'worktree') disabled();
    const pick = await snapshot(actor, plan.options);
    current(actor);
    trusted(event);
    if (plan.until <= Date.now() || plans.get(data.token) !== plan ||
        plan.checksum !== storage.digest(JSON.stringify(pick))) throw Error('聊天已变化，请重新预览。');
    if (op === 'worktree') {
      if (!pick.directory || plan.options.tree || plan.confirmed || process.env.SODUWORK_FORK_WORKTREE !== '1') disabled();
      pick.tree = require('./local-fork-worktree.cjs').inspect(pick.directory, workRoot());
      const token = crypto.randomUUID();
      plans.delete(data.token);
      plans.set(token, { ...plan, options: { ...plan.options, tree: true },
        checksum: storage.digest(JSON.stringify(pick)) });
      return { token, commit: pick.tree.commit };
    }
    const draft = store.confirm(owner, data.token, choose(pick, data));
    plan.confirmed = true;
    return exposed(draft);
  }
  ipcMain.handle('pi-local-fork', async (event, op, data) => {
    try { return { ok: true, value: await handle(event, op, data) }; }
    catch (error) {
      if (error?.code === 'FORK_CONSENT_CANCELLED') return { ok: false, cancelled: true, reason: '已取消完全访问' };
      return { ok: false, reason: '无法分叉，请核对账号、工作位置和本机聊天记录。' };
    }
  });
  function prepare(actor, event, options, intent, desktop) {
    const { chatId, localForkId } = options;
    if (!localForkId && !store.marked(chatId)) return null;
    const draft = localForkId ? store.get(current(actor), localForkId) : store.child(current(actor), chatId);
    if (!draft) return null;
    trusted(event);
    if (!desktop || !actor.authenticated || access.requestsAccountContext(options) ||
        !draft.native && options.adapterId && options.adapterId !== 'pi' || options.cloud || options.remoteProjection ||
        localForkId && (!intent || chatId || !enabled())) disabled();
    const owner = current(actor);
    if (localForkId) {
      if ((options.cwd || '') !== (draft.tree ? '' : draft.directory?.cwd || '')) disabled();
      if (draft.directory) require('../pi-session/resume-cwd').check(draft.directory.binding, draft.directory.cwd);
      if (draft.tree && process.env.SODUWORK_FORK_WORKTREE !== '1') disabled();
      store.reserve(owner, localForkId, intent);
    }
    return {
      native: draft.native === true,
      title: localForkId ? draft.title : undefined,
      async allocate() {
        if (!draft.tree || !localForkId) return;
        options.cwd = await require('./local-fork-worktree.cjs').allocate(draft.directory, draft.tree, draft.id,
          workRoot(), () => current(actor));
      },
      bind(sessionId) {
        current(actor);
        if (localForkId) store.bind(owner, localForkId, intent, sessionId);
        else if (sessionId !== chatId) disabled();
      },
      attach(handle) {
        if (localForkId && draft.title) {
          current(actor);
          require('./titles').save(app, handle.sessionId, draft.title, { automatic: true });
        }
        // A live session must never become an application, relay or unattended entry point.
        Object.defineProperty(handle, 'assertForkSend', {
          configurable: true,
          value: (sender, selection, firstSend) => {
            if (!firstSend) trusted(sender);
            if (!store.child(current(actor), handle.sessionId) || selection?.source === 'automation' ||
                selection?.goalMode || access.requestsAccountContext(selection || {})) disabled();
          },
        });
        if (!learning()) return;
        require('./local-fork-learning.cjs').observe(handle, work => {
          if (!learning()) return;
          current(actor);
          source.verifyOwner(app, actor, handle.sessionId);
          store.summarize(owner, handle.sessionId, work);
        }, draft.turns);
      },
      recall: personal(actor, () => store.get(owner, draft.id).child),
      handover() {
        if (!draft.native) return [];
        const turns = selected(draft);
        if (!turns.length) return [];
        const messages = turns.flatMap(([question, answer]) => [
          { role: 'user', text: question }, { role: 'assistant', text: answer },
        ]);
        return [require('./device-history-handover.cjs').brief({ messages })];
      },
      turns: draft.native ? undefined : selected(draft),
    };
  }
  function resetPersonal(identity, edit) {
    if (stopped) return;
    let owner;
    try {
      owner = runtime.connectionScope(identity);
      const index = store.facts(learning());
      if (edit) index?.edited(owner, edit.previous, edit.next);
      else index?.reset(owner);
    } catch {
      // Preserve the normal document deletion even if this optional index is unavailable.
      if (owner) disabledOwners.add(owner);
    }
  }
  return { prepare, accepted, personal, resetPersonal, close() { stopped = true; clearTimeout(timer); store.close(); },
    release: store.release, erase: store.erase, marked: store.marked };
}

module.exports = { install };
