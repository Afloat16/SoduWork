'use strict';
const { isDeepStrictEqual } = require('node:util');
const { connectionScope } = require('../platform-connections/runtime.cjs');
const { vault, changed } = require('./vault.cjs');
const { run } = require('./runner.cjs');
const documents = require('./document-oauth.cjs');

function check(ok) {
  if (!ok) throw Error(changed);
}
function same(a, b) { return isDeepStrictEqual(a, b); }
function binding(grant) { return { provider: grant.provider, connectionId: grant.connectionId }; }
function credentials(spec, grant, include) {
  if (!grant) return spec;
  if (grant.application) return documents.credentials(spec, grant, include);
  check(spec.templateKey === 'connector-' + grant.provider && spec.type === 'stdio' &&
    spec.approvedTarget === spec.templateKey && spec.env?.ALLOW_WRITES !== 'true' &&
    !spec.url && !spec.apiDefinition && !Object.keys(spec.headers || {}).length);
  return { ...spec, oauth: undefined, env: { ...spec.env, ...(spec.env?.ALLOW_WRITES !== undefined ? { ALLOW_WRITES: 'false' } : {}),
    [grant.tokenField]: include ? grant.accessToken : '' } };
}

function create(options) {
  const { app, oauth } = options;
  const store = vault(options);
  const worker = options.run || run;
  const refreshes = new Map();
  const previews = new Map();
  const checkPolicy = options.checkPolicy || documents.policy;
  const addresses = options.addresses || documents.addresses;
  async function transport(owner, grant) {
    if (!grant?.application?.resource) return {};
    const { resource } = grant.application;
    const identity = await options.identityOf(app);
    check(connectionScope(identity) === owner);
    await checkPolicy(identity, resource);
    if (grant.application.family === 'linear')
      return { linear: { accessToken: grant.accessToken, account: grant.subject } };
    const publicIps = await addresses(resource);
    await store.guard(owner);
    return { publicIps, reviewed: grant.reviewed };
  }
  function view(state, entry) {
    const row = { ...entry.view, storage: 'local' };
    // As in the Hub directory, only the first instance of a system template is protected.
    if (row.builtIn) row.canDelete = state.entries.find(other => other.view.builtIn &&
      other.spec.templateKey === entry.spec.templateKey) !== entry;
    return row;
  }
  const directory = (state, summary = false) => state.entries.map(entry =>
    summary ? { ...entry.summary, storage: 'local' } : view(state, entry));
  function locate(state, id) { return state.entries.find(e => e.spec.id === id); }
  function active(state, selection) {
    const entry = locate(state, selection.id);
    check(entry && entry.spec.name === selection.server && entry.spec.approved && entry.spec.enabled &&
      entry.summary.readRevision === selection.revision);
    return entry;
  }
  async function current(owner, entry, force = false) {
    if (!entry.grant) return;
    const key = owner + ':' + entry.grant.connectionId;
    if (refreshes.has(key)) return refreshes.get(key);
    async function update() {
      if (entry.grant.application?.resource && (force || entry.grant.expiresAt <= Date.now() + 60000)) {
        const actor = await options.identityOf(app);
        check(connectionScope(actor) === owner);
        await checkPolicy(actor, entry.grant.application.resource);
        await store.guard(owner);
      }
      function save(grant) {
        return store.update(owner, state => {
          const stored = locate(state, entry.spec.id);
          check(stored?.summary.readRevision === entry.summary.readRevision &&
            stored.grant?.connectionId === grant.connectionId);
          stored.grant = grant;
        });
      }
      const grant = await oauth.refresh(entry.grant, force, save);
      if (grant !== entry.grant) await save(grant);
      return grant;
    }
    const job = update().finally(() => refreshes.delete(key));
    refreshes.set(key, job);
    return job;
  }
  async function probe(owner, entry, old, signal) {
    async function recheck() {
      await store.guard(owner);
      signal?.throwIfAborted();
      const live = locate(store.read(owner), entry.spec.id);
      check(live?.summary.readRevision === old?.summary.readRevision);
      return live;
    }
    const saved = !!entry.grant && entry.grant === old?.grant;
    async function test(grant) {
      await recheck();
      const network = await transport(owner, grant);
      await recheck();
      if (grant && !saved) oauth.grant(owner, binding(grant), entry.spec.id, old?.grant?.connectionId || null);
      const value = await worker(app, { action: 'probe', spec: credentials(entry.spec, grant, true), ...network }, signal);
      await recheck();
      return value;
    }
    try {
      const grant = saved ? await current(owner, old) : entry.grant;
      const result = await test(grant);
      // Only a rejected, unrefreshed access token can repeat a read-only
      // health check. Never retry a tool invocation after dispatch.
      if (!saved || grant !== old.grant || result.connectionState !== 'needs_auth') return result;
      const live = await recheck();
      return await test(await current(owner, live, live.grant.accessToken === grant.accessToken));
    } catch (error) {
      if (error.code === 'needs_auth') return { ok: false, connectionState: 'needs_auth', message: '请重新登录原账号' };
      throw error;
    }
  }
  async function prepare(owner, raw, old) {
    let grant;
    if (raw.oauth) {
      grant = old?.grant && same(binding(old.grant), raw.oauth) ? old.grant :
        oauth.grant(owner, raw.oauth, raw.id || '', old?.grant?.connectionId || null);
      check(grant && same(binding(grant), raw.oauth));
    } else if (old?.grant) {
      throw Error('请先移除原授权连接，或重新登录原账号');
    }
    const entry = await worker(app, { action: 'prepare', spec: credentials(raw, grant, false), old: old?.spec });
    entry.view.localRevision = entry.summary.readRevision;
    if (grant) {
      if (grant.application) {
        if (grant.application.family === 'api' && grant.application.clientSecret) {
          // Keep only a marker in the editable configuration, including previous rows sent for validation.
          const key = grant.application.clientSecretKey;
          entry.spec.env[key] = entry.view.env[key] = '••••';
        }
        documents.credentials(entry.spec, grant, false);
        if (grant.application.family === 'mcp') entry.view.templateKey = grant.provider;
        entry.view.requiresNewConnection = !grant.subject;
      } else check(entry.spec.command === 'soduwork-connector' && same(entry.spec.args, [grant.provider]));
      entry.grant = grant;
      entry.view.oauth = binding(grant);
      // Reconnect checks need a stable opaque target and a new grant. An ordinary
      // edit rotates the read revision but must never count as a fresh login.
      if (old?.grant?.provider === grant.provider && old.spec.approvedTarget === entry.spec.approvedTarget &&
          old.summary.approvedTarget) entry.summary.approvedTarget = old.summary.approvedTarget;
      entry.summary.oauth = grant === old?.grant ? old.summary.oauth :
        { provider: grant.provider, connectionId: entry.summary.readRevision };
      entry.summary.writeTool = '';
    }
    return entry;
  }

  async function manage(identity, action, input = {}) {
    const owner = connectionScope(identity);
    await store.guard(owner);
    const state = store.read(owner);
    const { id, server } = input;
    const old = locate(state, ['probe', 'preflight', 'save'].includes(action) ? server?.id : id);
    const rows = () => state.entries.map(e => e.spec);
    const response = (extra = {}) => ({ ok: true, personal: directory(state), ...extra });
    let extra, consume;
    if (action === 'list') return response();
    if (action === 'providers') {
      return { providers: [...oauth.providers().providers, ...oauth.documentProviders(state.entries)] };
    }
    if (action === 'discover') {
      await checkPolicy(identity, input.request?.url);
      await store.guard(owner);
      const preview = await oauth.discover(input.request);
      await store.guard(owner);
      if (preview.revision) {
        const now = Date.now();
        for (const [key, expiry] of previews) if (expiry <= now) previews.delete(key);
        check(previews.size < 32);
        previews.set(owner + ':' + preview.revision, now + 600000);
      }
      return preview;
    }
    if (action === 'start') {
      const { provider, authorization } = input;
      const verify = async resource => {
        if (resource) await checkPolicy(identity, resource);
        await store.guard(owner);
        const live = locate(store.read(owner), id);
        check(live?.summary.readRevision === old?.summary.readRevision);
      };
      if (provider === 'linear') {
        check(!old || old.grant?.provider === provider);
        await verify(require('./linear-login.cjs').resource);
      }
      if (documents.personal(provider)) {
        if (old) {
          check(old.grant?.application?.family === 'mcp' && old.grant.provider === provider &&
            old.summary.readRevision === authorization?.revision);
        } else {
          const key = owner + ':' + authorization?.revision;
          check(previews.get(key) > Date.now());
          previews.delete(key);
        }
        await verify(old?.spec.url || authorization?.personal?.url);
      }
      return oauth.start(owner, provider, id || '', old?.grant || null, authorization, verify);
    }
    if (action === 'review') {
      return oauth.review(owner, input.connectionId, async (grant, connectorId, signal) => {
        const profile = grant.application;
        const network = await transport(owner, grant);
        const spec = { id: connectorId, name: 'review', type: 'http', url: profile.resource,
          approved: true, approvedTarget: profile.resource, enabled: true, enabledTools: profile.enabledTools,
          disabledTools: profile.disabledTools, headers: documents.headers(grant) };
        return worker(app, { action, spec, ...network }, signal);
      });
    }
    if (action === 'status' || action === 'cancel') return oauth[action](owner, input.attemptId);
    if (action === 'export') return worker(app, { action, rows: rows(), ids: input.ids });
    if (action === 'preview' || action === 'import') {
      const result = await worker(app, { action, filename: input.filename, data: input.data, rows: rows() });
      if (action === 'preview') return result;
      const importedRows = [];
      for (const entry of result.entries) {
        check(!locate(state, entry.spec.id) && !entry.spec.enabled && state.entries.length < 20);
        state.entries.push(entry);
        importedRows.push(view(state, entry));
      }
      extra = { importedRows, imported: importedRows.map(row => row.name), skipped: result.skipped };
    } else if (action === 'selection') {
      check(Array.isArray(input.changes) && input.changes.length > 0 && input.changes.length <= 50);
      for (const change of input.changes) {
        const entry = locate(state, change.id);
        check(entry && change.kind === 'personal' && typeof change.enabled === 'boolean');
        if (entry.spec.enabled !== change.enabled)
          state.entries[state.entries.indexOf(entry)] = await prepare(owner, { ...entry.view, enabled: change.enabled }, entry);
      }
    } else if (action === 'delete') {
      check(old && view(state, old).canDelete && (!input.original || same(input.original, view(state, old))));
      state.entries.splice(state.entries.indexOf(old), 1);
    } else if (action === 'name' || action === 'tags') {
      const field = action === 'name' ? 'originalName' : 'originalTags';
      check(old && same(old.view[action], input[field]));
      if (action === 'name') check(typeof input.name === 'string' && input.name.trim() && input.name.length <= 60 &&
        !state.entries.some(e => e !== old && e.spec.name.toLowerCase() === input.name.trim().toLowerCase()));
      state.entries[state.entries.indexOf(old)] = await prepare(owner, { ...old.view, [action]: input[action] }, old);
    } else {
      check(['probe', 'preflight', 'save'].includes(action) && server && typeof server === 'object');
      const entry = await prepare(owner, server, old);
      await store.guard(owner);
      check(locate(store.read(owner), server.id)?.summary.readRevision === old?.summary.readRevision);
      if (action === 'preflight') return { ok: true, target: entry.spec.approvedTarget, type: entry.spec.type };
      if (action === 'probe') return probe(owner, entry, old);
      check(server.id && entry.spec.id === server.id);
      if (old && !input.original && same(entry.spec, old.spec) && same(entry.view.oauth, old.view.oauth)) return response();
      check(old ? old.view.canEdit && same(input.original, view(state, old)) :
        !input.original && state.entries.length < 20);
      if (state.entries.some(e => e !== old && e.spec.name.toLowerCase() === entry.spec.name.toLowerCase()))
        throw Error('个人连接名称重复，请使用其他名称');
      if (old) state.entries[state.entries.indexOf(old)] = entry;
      else state.entries.push(entry);
      if (entry.grant && entry.grant !== old?.grant) consume = binding(entry.grant);
    }
    // Closing the editor or expiring a pending login during validation must
    // invalidate its snapshot before the synchronous vault write.
    await store.save(owner, state, () => {
      if (consume) oauth.grant(owner, consume, server.id, old?.grant?.connectionId || null);
    });
    if (consume) oauth.consume(owner, consume);
    return response(extra);
  }

  async function invoke(identity, choice, command, signal) {
    const owner = connectionScope(identity);
    await store.guard(owner);
    const listing = store.read(owner);
    const hit = active(listing, choice);
    if (command.action === 'probe') return probe(owner, hit, hit, signal);
    const grant = await current(owner, hit);
    const network = await transport(owner, grant);
    await store.guard(owner);
    const state = store.read(owner);
    const entry = active(state, choice);
    const writeTool = choice.mode === 'confirm' ? choice.writeTool : '';
    check(!writeTool || writeTool === entry.summary.writeTool);
    if (command.action === 'call' && writeTool && command.tool === writeTool) {
      const op = command.operationId;
      check(command.confirmed === true && /^[a-f0-9]{64}$/.test(op) && !state.operations.includes(op));
      // Claim before dispatch. A crash or an indeterminate driver response must never release a claim.
      state.operations.push(op);
      await store.save(owner, state);
    }
    signal?.throwIfAborted();
    const value = await worker(app, { ...command, spec: credentials(entry.spec, grant, true), ...network, writeTool }, signal);
    await store.guard(owner);
    active(store.read(owner), choice);
    return value;
  }

  return { manage, invoke, list: (identity, summary) => directory(store.read(connectionScope(identity)), summary) };
}
module.exports = { create };
