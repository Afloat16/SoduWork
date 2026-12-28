'use strict';
const deliveryWorkspaces = require('../conversation/delivery-workspace.cjs');
const outputRoot = handle => deliveryWorkspaces.root(handle.cwd, handle.deliveryWorkspace);

// Only execution calls begin/finish. Snapshot readers can copy receipts but never
// request a repair, submit a turn, install a package or execute bundled code.
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const SETTLE_DELAYS_MS = [50, 150, 450];
// A filesystem can round a just-written page down to a two-second boundary.
// Compare the same window before and after the turn, never infer a write from age alone.
const PAGE_CLOCK_SLOP_MS = 2000;
const PERMISSION_CHANGE_MESSAGE = '会话权限已变更，插件自动修复已停止。要继续，请在原对话发送「修复现有插件草稿」。';
const candidates = require('./plugin-draft-candidates');
const { isAuthored, pendingChecks } = require('../conversation/runtime-artifacts.cjs');
const receipts = new WeakMap(), activeGates = new WeakMap(), receiptScopes = new WeakMap(), inspections = new WeakMap(), logicalTurns = new WeakMap();
const missingRevision = 'missing-authoring-draft';
// A missing-package diagnostic has no bytes. Never give it the slot of
// an existing package that may carry a denial or a pending check.
const missingKey = Symbol('missing package');
const receiptKey = file => file.requiredAuthoringDraft ? missingKey : file.relative;
const completed = result => result?.ok === true && require('./task-turn').resultState(result) === 'completed';
function completedReceipt(row) {
  // Older snapshots identify interrupted checks only through their diagnostic.
  return ['ready','invalid'].includes(row?.state) && row.interrupted !== true &&
    row.diagnostic?.message !== 'Validation interrupted';
}
function records(handle) {
  if (receiptScopes.has(handle) && !receiptScopes.get(handle)()) return [];
  return [...(receipts.get(handle)?.values() || [])].map(row => structuredClone(row));
}
function fileReceipts(handle) {
  return records(handle).filter(row => row.revision !== missingRevision);
}
// A resumed native session can be queried before its device artifact index
// is attached. Save exact denials and unfinished checks, never an approval.
const rejectionEntry = 'soduwork.plugin.rejected-revisions';
const savedRejections = new WeakMap();
function archivedRevisions(rows) {
  const { isPluginRejection, isPendingPlugin } = require('../conversation/runtime-artifacts.cjs');
  return rows.filter(row => isPluginRejection(row) || isPendingPlugin(row)).slice(-64).map(row => {
    const state = isPendingPlugin(row) ? 'pending' : 'invalid';
    if (row.authoring === 'app') return [row.relative, row.revision, state, 'app'];
    return state === 'pending' ? [row.relative, row.revision, state] : [row.relative, row.revision];
  });
}
function restoreRejections(handle, entries) {
  const entry = entries.findLast(row => row?.type === 'custom' && row.customType === rejectionEntry);
  if (entry?.data?.schemaVersion !== 1 || !Array.isArray(entry.data.revisions)) return;
  const restored = new Map();
  for (const pair of entry.data.revisions.slice(-64)) {
    if (!Array.isArray(pair)) continue;
    const [relative, revision, state, creator] = pair;
    if (typeof relative !== 'string' || !relative || relative.length > 4096 ||
        typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) continue;
    const row = { relative, revision, authoring: creator === 'app' ? 'app' : 'plugin', attempt: 0 };
    // Two-element entries are legacy Plugin Developer denials. Pending
    // revisions must pass the original creator's check, even on preview.
    restored.set(relative, state === 'pending' ? { ...row, state } : { ...row, state: 'invalid',
      diagnostic: { message: '当前版本未通过制作校验，请在原会话修复后重试' } });
  }
  const cwd = outputRoot(handle), id = handle.sessionId;
  receipts.set(handle, restored);
  receiptScopes.set(handle, () => outputRoot(handle) === cwd && handle.sessionId === id);
  savedRejections.set(handle, JSON.stringify(archivedRevisions([...restored.values()])));
}
function persistRejections(handle, manager) {
  const revisions = archivedRevisions(records(handle));
  const serialized = JSON.stringify(revisions);
  if (serialized === (savedRejections.get(handle) || '[]')) return;
  try {
    manager.appendCustomEntry(rejectionEntry, { schemaVersion: 1, revisions });
    savedRejections.set(handle, serialized);
  } catch { /* Retain the live receipts and the independent device history index. */ }
}
function diagnostic(file, error) {
  const provided = error?.diagnostic;
  const field = String(provided?.field || '').replace(/[^\w.[\]-]/g, '').slice(0, 100);
  const text = String(provided?.message || error?.message || error?.reason || 'Static package validation failed')
    .replace(/(?:[a-z]:[\\/]|\/)[^\s,;\uFF0C\uFF1B]+/gi, '[path]')
    .replace(/https?:\S+/gi, '[address]').replace(/["'`][^"'`]*["'`]/g, '[value]')
    .replace(/(?:token|password|api[_-]?key)\s*[:=]\s*\S+/gi, '[credential]')
    .replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 220);
  return {file: String(file.relative || path.basename(file.path || '')).slice(0, 240),
    ...(field ? {field} : {}), ...(provided?.line ? {line:provided.line,column:provided.column || 1} : {}), message:text};
}
function repairPrompt(failed, attempt, authoring) {
  let guidance = '';
  if (authoring === 'plugin') {
    const { pluginOnly } = require('../plugin-builder-plugin.cjs');
    if (!failed.some(row => row.diagnostic.message === pluginOnly)) guidance = pluginOnly + '\n';
  } else if (authoring === 'app') {
    guidance = require('../app-developer-plugin.cjs').authoringInstructions() + '\n';
  } else if (failed.some(row => row.diagnostic.message.includes('ui.contributions'))) {
    guidance = 'Keep ui as an object. Repair the named entry in ui.contributions, preserving its intended slot, source and capabilities. Packaged app example: ' +
      require('../plugin-builder-plugin.cjs').packagedUiExample + '\n';
  }
  return '<soduwork-internal-plugin-repair>\n' +
    'The host static installation check rejected the final on-disk plugin draft. Repair attempt ' + attempt + '/2 in this same logical turn.\n' +
    failed.map(row => JSON.stringify(row.diagnostic)).join('\n') + '\n' +
    guidance +
    (failed.some(row => row.file?.requiredAuthoringDraft)
      ? authoring === 'app'
        ? 'Create or update soduwork-plugin-draft.json for the current app. Preserve the finished page and its functionality, include the latest files as package resources and keep the chosen storage location and category. A standalone HTML preview or an unchanged older package cannot satisfy this delivery. '
        : 'The selected Plugin Developer attempted to complete authoring without producing a plugin package. Create soduwork-plugin-draft.json and its resources for the requested reusable method; a one-off business report is not the plugin. Preserve existing HTML previews and include reusable templates as package resources where appropriate. '
      : 'Read the named draft and referenced resources, then correct only these generation defects. ') +
    'Serialize JSON with JSON.stringify/json.dump; do not blindly replace quotes. ' +
    (authoring === 'app' ? '' : 'Public user inputs belong in root inputs; node inputs require key/fromNode/outputKey and a direct dependsOn edge. ') +
    'Keep the existing request, selected runtime, tools, permissions, account and conversation. Do not install, publish, run bundled scripts, request wider permissions, or claim readiness. ' +
    'The host will reread the exact files and repeat static preflight after this repair.\n</soduwork-internal-plugin-repair>';
}

function missingDrafts(previous, latest) {
  const existing = new Set(previous.map(file => file.path));
  const replacements = latest.filter(file => !existing.has(file.path));
  return previous.filter(original => {
    if (original.requiredAuthoringDraft && latest.some(file => !file.skillPackage && !file.requiredAuthoringDraft)) return false;
    if (latest.some(file => receiptKey(file) === receiptKey(original))) return false;
    const match = replacements.findIndex(file => original.pluginKey
      ? original.pluginKey === file.pluginKey && original.skillPackage === file.skillPackage
      : Boolean(original.fileIdentity && original.fileIdentity === file.fileIdentity));
    if (match < 0) return true;
    replacements.splice(match, 1);
    return false;
  });
}
async function validateFile(handle, file, app, preflight, authoring) {
  if (file.requiredAuthoringDraft) throw Error(authoring === 'app'
    ? 'Final app delivery has no new or updated installable app draft'
    : 'Final authoring delivery has no installable plugin draft');
  if (file.unchangedAppContent) throw Error('The new HTML preview is missing from the app. Update the packaged page or its resources, not just the manifest metadata.');
  let draft;
  try {
    const skillRuntimeEntry = require('../conversation/skill-frontmatter').runtimeEntry(app, true);
    draft = await require('../app-resource-cache.cjs').request({ action: 'draft-check', cwd: outputRoot(handle),
      file, authoring, profile: app?.getPath?.('userData'), skillRuntimeEntry, readOnly: Boolean(preflight) });
  } catch (error) { throw Object.assign(error, { retryable: true }); }
  if (!draft.ok) throw draft;
  let checksum = draft.checksum;
  if (preflight && draft.kind !== 'skill') {
    const checked = await preflight(draft.body);
    const failures=(checked?.checks || []).filter(row=>row.ok===false);
    if(!checked?.ok || failures.length)throw Error(failures.map(row=>row.label || row.key).join('; ') || 'Static package validation failed');
    checksum = checked.checksum;
  }
  const [fresh] = await candidates.collectAsync(outputRoot(handle), { files: [{ path: file.path }] });
  if (!fresh || fresh.pluginRevision !== file.pluginRevision) {
    throw Object.assign(Error('插件草稿或资源正在更新，请稍后重新检查'), { code: 'EAGAIN', retryable: true });
  }
  // The installation checksum covers the normalized package, unlike the file revision.
  return checksum;
}
// Restored drafts have no in-memory generation receipt. This read-only path can
// validate bytes for review, but never owns a model callback or launches repair.
async function inspect({handle, snapshot, files: indexedFiles, app, preflight} = {}) {
  if(!handle?.cwd)return [];
  const remote=Array.isArray(snapshot?.pluginValidation)?snapshot.pluginValidation.slice():[];
  remote.push(...pendingChecks(handle));
  if(activeGates.has(handle))return records(handle);
  if(handle.inFlight?.())return remote;
  const cwd=outputRoot(handle),sessionId=handle.sessionId,owner=JSON.stringify(handle.deliveryOwner);
  const current=()=>outputRoot(handle)===cwd && handle.sessionId===sessionId && JSON.stringify(handle.deliveryOwner)===owner;
  const files = indexedFiles || await candidates.collectAsync(cwd, snapshot || {});
  const signature=JSON.stringify([cwd,sessionId,owner,files.map(file=>[file.relative,file.pluginRevision]),
    remote.filter(isAuthored).map(row => [row.relative, row.revision, row.authoring, row.state])]);
  const pending=inspections.get(handle);
  if(pending?.signature===signature)return pending.promise;
  const promise=(async()=>{
    const stored=new Map(fileReceipts(handle).map(row=>[row.relative,row]));
    const rows=[];
    for(const file of files.filter(file=>!file.pluginSuperseded)) {
      // Earlier hosts marked packages ready without the normalized install checksum.
      const matching = [...remote,stored.get(file.relative)].filter(row =>
        row?.relative === file.relative && row.revision === file.pluginRevision);
      const authoring = matching.find(isAuthored)?.authoring;
      const finished = matching.filter(row => row.authoring === authoring && completedReceipt(row));
      const known = (authoring && finished.find(row => row.state === 'invalid')) ||
        finished.find(row => row.state !== 'ready' || row.checksum || preflight);
      if(known){
        if (authoring) stored.set(file.relative, known);
        rows.push(known);continue;
      }
      if(!current() || activeGates.has(handle) || handle.inFlight?.())return remote;
      let issue, retryable, checksum;
      try { checksum = await validateFile(handle, file, app, preflight, authoring); }
      catch (error) { issue = diagnostic(file,error); retryable = error.retryable; }
      if(!current() || activeGates.has(handle) || handle.inFlight?.())return remote;
      const row={relative:file.relative,revision:file.pluginRevision,state:retryable?'pending':issue?'invalid':'ready',attempt:0,
        ...(authoring ? { authoring } : {}), ...(checksum ? { checksum } : {}), ...(issue?{diagnostic:issue}:{})};
      stored.set(file.relative,row);rows.push(row);
    }
    if(current() && !activeGates.has(handle)){
      while(stored.size>64)stored.delete(stored.keys().next().value);
      receipts.set(handle,stored);receiptScopes.set(handle,current);
    }
    return rows;
  })();
  inspections.set(handle,{signature,promise});
  try{return await promise;}finally{if(inspections.get(handle)?.promise===promise)inspections.delete(handle);}
}
// A standalone HTML delivery can be a preview, but neither creator can
// substitute it for a package. Only a completed generation can request repair.
function finalDeliveryRevision(snapshot) {
  const delivery = snapshot?.delivery;
  if (!delivery || delivery.presentation === 'summary') return '';
  const files = ['manifest', 'conversation'].includes(delivery.source) ? delivery.items || []
    : delivery.source === 'inferred' ? (snapshot.files || []).filter(file => /\.html?$/i.test(file.relative || file.name || '')) : [];
  if (!files.length) return '';
  return JSON.stringify([delivery.source, delivery.summary, files.map(file =>
    [file.relative, file.size, file.at, file.primary, file.kind]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
}
// A previous delivery manifest can still win classification after a new
// page is written. Observe additions and edits in the bounded inventory too.
async function appOutputs(snapshot, cwd, since) {
  const outputs = new Map();
  const rejected = new Set();
  const relative = file => file.relative || (file.path && path.relative(cwd, file.path).split(path.sep).join('/')) || file.name;
  const add = (source, file) => {
    const name = relative(file);
    if (name && !file.unverifiedTurnReceipt && !rejected.has(name)) outputs.set(source + name, JSON.stringify([file.size, file.at]));
  };
  for (const file of snapshot?.files || []) {
    if (file.unverifiedTurnReceipt) rejected.add(relative(file));
    if (/\.html?$/i.test(file.relative || file.name || '')) add('page:', file);
  }
  // Fresh sessions can also exclude recent pages before the index fills.
  // Use the same cutoff on both scans so unchanged pages stay out of the turn.
  if (snapshot?.truncated || snapshot?.since > since) {
    for (const file of await require('./outputs').appPagesSince(cwd, since)) add('page:', file);
  }
  const delivery = snapshot?.delivery;
  if (delivery?.presentation !== 'summary' && ['manifest', 'conversation'].includes(delivery?.source)) {
    for (const file of delivery.items || []) add('declared:', file);
  }
  return outputs;
}
async function begin({handle, app, identity, logicalOwner, outputSnapshot, selectedPluginIds = [], requireAppDraft = false, resumeAppChecks = [], cancelled = () => false,
  validationAllowed = () => true, repairAllowed = () => true, pauseConfirmed = () => false, repair, changed = () => {}, preflight} = {}) {
  if (!handle?.cwd) return { canStart: () => !cancelled() && validationAllowed(), finish: async result => result, dispose() {} };
  const cwd=outputRoot(handle), sessionId=handle.sessionId, owner=handle.deliveryOwner;
  const scope = () => JSON.stringify([handle.deliveryOwner, identity?.hub, identity?.clientId,
    identity ? require('../device-auth-request').accountScopeKey(identity) : '']);
  const logicalToken=logicalOwner && typeof logicalOwner==='object' ? logicalOwner : {};
  const readSnapshot = outputSnapshot || (() => handle.outputSnapshotAsync?.() ?? handle.outputSnapshot?.() ?? {});
  const scan = async () => {
    const snapshot = await readSnapshot();
    return { snapshot, files: await candidates.collectAsync(cwd, snapshot) };
  };
  let logical=logicalTurns.get(logicalToken);
  if(!logical){
    const pageSince = Date.now() - PAGE_CLOCK_SLOP_MS;
    const initial = await scan();
    // The composer consumes the creator chip after submission. A plain
    // follow-up can revise that package without selecting the creator again.
    const prior = new Map(fileReceipts(handle).filter(isAuthored).map(row => [row.relative, row]));
    const revisions = selectedPluginIds.length || !prior.size ? [] :
      initial.files.filter(file => prior.get(file.relative)?.revision === file.pluginRevision);
    const inherited = file => prior.get(file.relative).authoring;
    logical={handle,scope:scope(),baseline:new Map(initial.files
      .map(file=>[file.path,file.pluginRevision])),touched:new Set(),repairs:0,
      pluginPaths: new Map(revisions.map(file => [file.path, inherited(file)])),
      pluginKeys: new Map(revisions.filter(file => file.pluginKey).map(file => [file.pluginKey, inherited(file)])),
      initiallyMissingDraft: !initial.files.some(file => !file.skillPackage),
      pageSince, deliveryRevision: finalDeliveryRevision(initial.snapshot), requiresDraft: false};
    // The first authorized selection, baseline and budget travel together
    // across native pauses. An internal continuation cannot replace the creator.
    logical.authoring = require('./creation-turn.cjs').packageAuthor(selectedPluginIds);
    if (logical.authoring === 'app') {
      logical.requiresDraft = requireAppDraft === true;
      logical.resumeAppChecks = new Map();
      // A journal can narrow inspection to previously observed revisions.
      // Never use its paths for file access or restore a successful check.
      if (Array.isArray(resumeAppChecks)) {
        for (const pair of resumeAppChecks.slice(-64)) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' &&
              /^[a-f0-9]{64}$/.test(pair[1])) logical.resumeAppChecks.set(pair[0], pair[1]);
        }
        for (const [relative, revision] of logical.resumeAppChecks) {
          if (!initial.files.some(file => file.relative === relative && file.pluginRevision === revision))
            logical.requiresDraft = true;
        }
      }
      logical.resumedObligation = logical.requiresDraft;
      logical.appOutputs = await appOutputs(initial.snapshot, cwd, pageSince);
      logical.appContent = new Map(initial.files.filter(file => file.appContentRevision)
        .map(file => [file.pluginKey || file.path, file.appContentRevision]));
      logical.changedPages = new Set();
    }
    logicalTurns.set(logicalToken,logical);
  }
  const authorOf = file => logical.authoring || logical.pluginPaths.get(file.path) || logical.pluginKeys.get(file.pluginKey);
  const originalScope = logical.scope;
  let disposed=false;
  const owned=()=>!disposed && logical.handle===handle && outputRoot(handle) === cwd && handle.sessionId === sessionId && handle.deliveryOwner === owner && scope() === originalScope;
  const active=()=>owned() && !cancelled();
  const current=()=>active() && validationAllowed();
  const baseline=logical.baseline, touched=logical.touched;
  const collectTargets=async(snapshot)=>{
    const latest = snapshot || await scan();
    const appDelivery = logical.authoring === 'app';
    if (appDelivery) {
      for (const [name, version] of await appOutputs(latest.snapshot, cwd, logical.pageSince)) {
        if (logical.appOutputs.get(name) === version) continue;
        logical.requiresDraft = true;
        if (name.startsWith('page:')) logical.changedPages.add(name.slice('page:'.length));
      }
    } else if (logical.authoring && logical.initiallyMissingDraft) {
      const revision = finalDeliveryRevision(latest.snapshot);
      if (revision && revision !== logical.deliveryRevision) logical.requiresDraft = true;
    }
    // A restored baseline must still be checked, but cannot count as an
    // updated package. Keep the obligation if the preview disappears.
    const revised = file => baseline.get(file.path) !== file.pluginRevision;
    const files = latest.files.filter(file => !file.pluginSuperseded &&
      (revised(file) || touched.has(file.path) || appDelivery && logical.resumeAppChecks.get(file.relative) === file.pluginRevision));
    for (const file of files) {
      touched.add(file.path);
      // Renaming an app is legitimate. When a separate preview also changed,
      // a version or title bump alone would still install the old page.
      if (appDelivery && revised(file) && file.appContentRevision &&
          logical.appContent.get(file.pluginKey || file.path) === file.appContentRevision &&
          (logical.resumedObligation || [...logical.changedPages].some(name => !file.pluginDeliveryPaths?.includes(name))))
        file.unchangedAppContent = true;
    }
    const delivered = appDelivery ? files.filter(revised) : latest.files;
    if (logical.requiresDraft && !delivered.some(file => !file.pluginSuperseded && !file.skillPackage)) files.push({
      path: path.join(cwd, candidates.DRAFT_NAME), relative: candidates.DRAFT_NAME,
      pluginRevision: missingRevision, requiredAuthoringDraft: true,
    });
    return files;
  };
  const store=new Map(fileReceipts(handle).map(row=>[row.relative,row]));receipts.set(handle,store);
  const sameScope=()=>outputRoot(handle) === cwd && handle.sessionId === sessionId && scope() === originalScope;
  receiptScopes.set(handle,sameScope);
  const gateToken={};activeGates.set(handle,gateToken);
  // Keep failed result cards tied to packages observed by this gate, even if their bytes change during the check.
  const checkedDrafts = new Map();
  const put=(file,state,attempt,issue,checksum)=>{
    const authoring = authorOf(file);
    store.set(receiptKey(file),{relative:file.relative,revision:file.pluginRevision,state,attempt,
      ...(authoring ? { authoring } : {}),
      ...(checksum ? { checksum } : {}), ...(issue ? {diagnostic:issue} : {})});
    if (file.pluginIdentity) {
      // Anonymous candidates use a local path as their identity. Publish only their exact revision.
      const identity = /^(?:key|name|skill):/.test(file.pluginIdentity) ? file.pluginIdentity : '';
      checkedDrafts.set(file.relative, { relative: file.relative, identity, revision: file.pluginRevision,
        previousRevision: baseline.get(file.path) || '' });
    }
    while(store.size > (store.has(missingKey) ? 65 : 64)) {
      const oldest = store.keys().next().value;
      store.delete(oldest); checkedDrafts.delete(oldest);
    }
    changed();
  };
  const interrupt=()=>{
    for(const [key,row] of store)if(['checking','repairing'].includes(row.state))store.set(key,{...row,state:'invalid',interrupted:true,
      diagnostic:{file:row.relative,message:'Validation interrupted'}});
  };
  const dispose=()=>{
    if(disposed)return;
    disposed=true;interrupt();
    if(activeGates.get(handle)===gateToken)activeGates.delete(handle);
    changed();
  };
  const stopped=()=>{
    interrupt();changed();
    if(owned() && !cancelled() && !validationAllowed() && !repairAllowed())
      return {ok:false,retrySafe:false,failureKind:'plugin-repair',reason:PERMISSION_CHANGE_MESSAGE};
    return {ok:true,cancelled:true,manualStop:true};
  };
  let finished, needsAppDraft = false, pendingAppChecks = [];
  return {canStart: current, requiresAppDraft: () => needsAppDraft, pendingAppChecks: () => pendingAppChecks, dispose, finish(result) {
    if (finished) return finished;
    finished=(async()=>{
      if (!completed(result)) return result;
      if(!active())return stopped();
      let targets=await collectTargets();
      if(!active())return stopped();
      // An in-place approval can finish an ordinary turn. Generated drafts
      // still require the original permissions for validation and repair.
      if(!targets.length)return result;
      if(!validationAllowed())return stopped();
      const repairInterrupted = () => ({ ...result, ok:false, retrySafe:false, failureKind:'plugin-repair',
        reason:PERMISSION_CHANGE_MESSAGE });
      for(let attempt=logical.repairs;attempt<=2;attempt++) {
      let failed=[];
      const checked=new Map();
      let checks=0, settleAttempts=0;
      // Recollect after every batch. A repair or concurrent file write can
      // replace a candidate, introduce another draft, or supersede its path.
      while(true) {
        let settling = false;
        for(const file of targets.filter(file=>checked.get(receiptKey(file))!==file.pluginRevision)) {
          if(!current())return stopped();
          put(file,'checking',attempt);checks++;
          try {
            const checksum = await validateFile(handle,file,app,preflight,authorOf(file));
            if(!current())return stopped();
            put(file,'ready',attempt,undefined,checksum);
          } catch(error) {
            if(!current())return stopped();
            if (error.retryable) {
              const issue = diagnostic(file,error);
              // Re-index after the writer settles and validate the new revision from disk.
              if (error.code === 'EAGAIN' && settleAttempts < SETTLE_DELAYS_MS.length) {
                checked.delete(receiptKey(file));
                settling = true;
                continue;
              }
              put(file,'pending',attempt,issue);
              return { ...result, ok:false, retrySafe:false, failureKind:'plugin-validation', reason:issue.message };
            }
            put(file,'invalid',attempt,diagnostic(file,error));
          }
          checked.set(receiptKey(file),file.pluginRevision);
        }
        if(!current())return stopped();
        if (settling) {
          await delay(SETTLE_DELAYS_MS[settleAttempts++]);
          if (!current()) return stopped();
        }
        const latest=await collectTargets();
        if(!current())return stopped();
        const missing = missingDrafts(targets, latest);
        if (missing.length) {
          failed = missing.map(file => {
            const issue = diagnostic(file, {message:'Generated plugin draft is missing'});
            put(file, 'invalid', attempt, issue);
            return {file, diagnostic:issue};
          });
          break;
        }
        const pending=latest.filter(file=>checked.get(receiptKey(file))!==file.pluginRevision);
        if(pending.length && (settling || checks<64)){targets=latest;continue;}
        for(const file of pending)put(file,'invalid',attempt,diagnostic(file,{message:'Draft set changed repeatedly during validation'}));
        failed=latest.flatMap(file=>{
          const receipt=store.get(receiptKey(file));
          return receipt?.state==='ready' && receipt.revision===file.pluginRevision ? []
            : [{file,diagnostic:receipt?.diagnostic || diagnostic(file,{message:'Static package validation failed'})}];
        });
        targets=latest;break;
      }
      if(!current())return stopped();
      if(!failed.length)return {...result,pluginValidation:{state:'ready'}};
      if(attempt===2 || typeof repair!=='function')return {...result,ok:false,retrySafe:false,failureKind:'plugin-validation',
        reason:failed[0].diagnostic.file + ': ' + failed[0].diagnostic.message,pluginValidation:{state:'invalid',attempts:attempt}};
      if(!repairAllowed())return repairInterrupted();
      logical.repairs=attempt+1;
      for(const row of failed)put(row.file,'repairing',logical.repairs,row.diagnostic);
      let repaired;
      const authoring = failed.map(row => authorOf(row.file)).find(Boolean);
      try {repaired=await repair(repairPrompt(failed,attempt+1,authoring),{attempt:attempt+1,recordUser:false});}
      catch(error) {
        // Exceptions can contain provider payloads. Only the model classifier's
        // safe public diagnostic may enter the turn receipt or queue banner.
        const issue = require('./model-errors').describe(error);
        repaired = {ok:false, retrySafe:issue.retryable,
          reason:issue.publicText || 'Plugin repair failed'};
      }
      if(!current()) {
        // Native pause also stops validation. Retain that confirmed waiting
        // receipt while still fencing cancellation and a changed owner.
        if(owned() && repaired?.ok===true && repaired.paused && !repaired.cancelled && pauseConfirmed())return {...result,...repaired};
        return stopped();
      }
      if(!repairAllowed())return repairInterrupted();
      if(!completed(repaired)) {
        for(const row of failed)put(row.file,'invalid',attempt+1,row.diagnostic);
        if(repaired?.cancelled)return {...result,...repaired};
        // A runtime rejection is not a new static package defect. Preserve
        // native failure/control receipts, including Runner-specific fields.
        if(repaired?.paused || repaired?.recovering)return {...result,...repaired};
        return {...result,...repaired,ok:false,retrySafe:repaired?.retrySafe===true,
          failureKind:repaired?.failureKind || 'plugin-repair',
          reason:repaired?.reason || repaired?.snapshot?.completion?.error ||
            failed[0].diagnostic.file + ': repair did not complete'};
      }
      // A sibling cannot satisfy a missing draft's validation obligation.
      const latest=await collectTargets();
      if(!current())return stopped();
      const [missing] = missingDrafts(targets, latest);
      if (missing) {
        const issue = diagnostic(missing, { message:'Generated plugin draft is missing' });
        put(missing,'invalid',attempt+1,issue);
        return { ...result, ok:false, retrySafe:false, failureKind:'plugin-validation',
          reason:issue.file + ': ' + issue.message };
      }
      for (const file of targets) if (!latest.some(row => receiptKey(row) === receiptKey(file))) {
        store.delete(receiptKey(file));
        if (!file.requiredAuthoringDraft) checkedDrafts.delete(file.relative);
      }
      targets = latest;
    }
    })().then(async outcome => {
      // A pause or provider failure can leave a new draft before the first
      // check or during repair. Hold it for creator-aware inspection.
      if ((!logical.authoring && !logical.pluginPaths.size) || !outcome || outcome.cancelled ||
          (outcome.ok && !outcome.paused && !outcome.recovering && !pauseConfirmed())) return outcome;
      const canRecord = () => owned() && validationAllowed() && (!cancelled() || pauseConfirmed());
      if (!canRecord()) return outcome;
      const latest = await scan().catch(() => null);
      if (latest && logical.authoring === 'app' && pauseConfirmed() && canRecord()) {
        const targets = await collectTargets(latest);
        if (canRecord()) {
          needsAppDraft = targets.some(file => file.requiredAuthoringDraft || file.unchangedAppContent);
          pendingAppChecks = targets.filter(file => !file.requiredAuthoringDraft).slice(-64)
            .map(file => [file.relative, file.pluginRevision]);
        }
      }
      for (const file of latest?.files || []) {
        if (!canRecord()) break;
        if (!file.pluginSuperseded && authorOf(file) && baseline.get(file.path) !== file.pluginRevision &&
            store.get(file.relative)?.revision !== file.pluginRevision) put(file, 'pending', logical.repairs);
      }
      return outcome;
    }).catch(error => {
      // A final scan can fail after preflight has already identified the draft.
      // Leave stale controls and failures before discovery to the runtime.
      if (!checkedDrafts.size || !current() || !repairAllowed()) throw error;
      return { ...result, ok: false, retrySafe: false, failureKind: 'plugin-validation', reason: diagnostic({}, error).message };
    }).then(outcome => {
      if (!['plugin-validation', 'plugin-repair'].includes(outcome?.failureKind) || !current() || !checkedDrafts.size) return outcome;
      return { ...outcome, checkedDrafts: [...checkedDrafts.values()] };
    }).finally(dispose);return finished;
  }};
}
module.exports={begin,records,inspect,diagnostic,repairPrompt,restoreRejections,persistRejections};
