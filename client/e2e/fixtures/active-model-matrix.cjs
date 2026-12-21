'use strict';
const assert = require('node:assert/strict');
const { runtimes } = require('../../main/agent-runtime/runtime-catalog');
const { vendorModelRef } = require('../../core/model-choice');

// Use production declarations and renderer controls. Replace the account and enterprise
// directories at the preload boundary so no installations, logins or model calls occur.
async function verify({ js, click, until, key, search }) {
  const specs = runtimes();
  await js(`
    window.fixtureRuntimes = ${JSON.stringify(specs)};
    window.matrixCalls = []; window.accountReads = 0; window.receiptGate = null;
    models = [
      {name:'gpt-5.4',label:'Shared model',providerId:'org-a',providerName:'SoduWork',providerKind:'openai-compat',reasoning:true},
      {name:'gpt-5.4',label:'Shared model',providerId:'org-b',providerName:'Org B',providerKind:'openai-compat',reasoning:true},
      {name:'personal-alias',label:'Shared model',providerId:'mine',providerName:'My account',
        providerKind:'openai-compat',keyFrom:'mine',own:true},
      {name:'local:model-77777777777777777777777777777777',label:'Shared model',providerId:'device:mine',
        providerName:'My endpoint',providerKind:'openai-compat',keyFrom:'mine',localOnly:true},
      {name:'anthropic-only',label:'Messages model',providerId:'test',providerKind:'anthropic'},
      {name:'binary',label:'Binary model',providerId:'org-a',providerKind:'openai-compat',reasoning:true,supportsReasoningEffort:false},
    ];
    SoduWorkAPI.myModels = async () => ({usable:models,revision:'matrix'});
    soduWorkAPI.conversationSession.runtimeModels = async (agent,ref,ensureCompatible,selectedId) => {
      accountReads++;
      if (ref !== state.ref || agent !== state.adapterId) throw Error('Account catalog scope mismatch');
      return {ok:true,catalogAvailable:true,nativeDefaultAvailable:true,
        models:[{id:'one',label:'First account model',reasoningLevels:['low']},
          {id:'plain',label:'No effort',reasoningLevels:[]},{id:'legacy',label:'Legacy catalog'},
          {id:'gpt-5.4',label:'Shared model',reasoningLevels:agent === 'cursor' && selectedId !== 'gpt-5.4' ? [] : ['low','high'],defaultReasoning:'low'}]};
    };
    window.matrixThinking = level => ({supported:true,enabled:true,level,levels:['low','high'],defaultLevel:'low'});
    soduWorkAPI.conversationSession.setThinking = async (ref,level) => {
      matrixCalls.push({ref,level});
      if (typeof level === 'boolean') return {ok:true,thinking:{...state.thinking,enabled:level,level:level?'low':'off'}};
      return {ok:true,thinking:matrixThinking(level)};
    };
    soduWorkAPI.conversationSession.selectModel = async (ref,name,providerId) => {
      matrixCalls.push({ref,name,providerId});
      if (receiptGate) {
        const gate = receiptGate;
        receiptGate = null;
        if (!await gate) return {ok:false,reason:'Synthetic refusal'};
      }
      const vendor = SoduWorkModelChoice.parseVendorModelRef(name)?.id;
      const thinking = vendor === 'plain' || vendor === 'legacy'
        ? {supported:false,enabled:false,level:'',levels:[],...(vendor === 'legacy' ? {levelsKnown:false} : {})}
        : name === 'binary' ? {supported:true,adjustable:false,canDisable:true,enabled:false,level:'off',levels:['off','low']} : matrixThinking('low');
      return {ok:true,selection:{name,providerId,model:{id:name,label:'Shared model',providerId}},thinking};
    };
    void 0;
  `);
  async function openList(direct = false) {
    await click('.nmodel-button');
    await until(`document.querySelector('.nmodel-pop:not([hidden]) [data-model-name], .nmodel-pop:not([hidden]) [data-native-list]')`);
    if (direct) {
      assert.equal(await js('Boolean(document.querySelector(".nmodel-pop [data-native-list], .nmodel-pop [data-native-back], .nmodel-pop [data-effort-slider]"))'), false,
        'a managed provider without effort support opens the model list directly');
      assert.equal(await js('document.querySelector(".nmodel-pop [data-thinking-toggle]")?.disabled'), true);
    }
    if (await js('Boolean(document.querySelector(".nmodel-pop:not([hidden]) [data-native-list]"))'))
      await click('[data-native-list]');
    await until('document.querySelector(".nmodel-pop:not([hidden]) [data-model-name]")');
  }
  const covered = [];
  for (const spec of specs) {
    const account = spec.id === 'codex' || spec.vendorModels, isManaged = spec.modelMode === 'managed';
    const ref = 'matrix-' + spec.id;
    const first = isManaged ? 'gpt-5.4' : spec.id === 'codex' ? 'one' : vendorModelRef(spec.id, 'one');
    const chosen = account ? (spec.id === 'codex' ? 'gpt-5.4' : vendorModelRef(spec.id, 'gpt-5.4')) : 'gpt-5.4';
    const provider = account ? '' : 'org-b';
    const selector = '[data-model-name="' + chosen + '"]' + (provider ? '[data-model-provider="org-b"]' : '');
    await js(`Object.assign(state,{ref:${JSON.stringify(ref)},adapterId:${JSON.stringify(spec.id)},
      selection:{name:${JSON.stringify(first)},providerId:${JSON.stringify(isManaged ? 'org-a' : '')},model:{id:${JSON.stringify(first)},label:'Original choice'}},
      thinking:${spec.id === 'pi' ? "matrixThinking('low')" : '{}'}});
      matrixCalls.length=0;controls.render();void 0`);
    const direct = !account && spec.managedProvider && !spec.managedReasoning?.length;
    await openList(direct);
    if (spec.id === 'codex-harness') {
      assert.equal(await js('document.querySelector("[data-thinking-label]").innerText'), '由底座自身管理');
      assert.equal(await js('document.querySelector("[data-thinking-toggle]:enabled")'), null);
    }
    assert.equal(await js('Boolean(document.querySelector("[data-model-provider]"))'), isManaged, spec.id + ' managed source');
    assert.equal(await js('Boolean(document.querySelector("[data-model-provider=\\"device:mine\\"]"))'), isManaged, spec.id + ' device model availability');
    if (isManaged) {
      const source = await js('document.querySelector("[data-model-provider=\\"device:mine\\"] small").textContent');
      assert.equal(source, '本机 · My endpoint');
    }
    if (spec.vendorModels && isManaged)
      assert.equal(await js('document.querySelector("[data-model-provider=org-a] small").textContent'), 'SoduWork', spec.id + ' enterprise source label');
    assert.equal(await js('Boolean(document.querySelector("[data-model-name=anthropic-only]"))'), isManaged && !spec.managedProvider,
      spec.id + ' enterprise protocol compatibility');
    const reads = await js('accountReads');
    await click(selector);
    if (spec.id === 'cursor') assert.equal(await js('accountReads'), reads, 'an authoritative effort receipt avoids a second account probe');
    assert.deepEqual(await js('matrixCalls[0]'), {ref, name:chosen, providerId:provider}, spec.id + ' IPC route');
    assert.equal(await js('document.querySelector(".nmodel-button span").textContent'), 'Shared model', spec.id + ' toolbar receipt');
    const effort = account || spec.id === 'pi';
    if (effort) {
      await until('document.querySelector(".nmodel-pop:not([hidden]) [data-effort-slider]:not(:disabled)")');
      await js("document.querySelector('[data-effort-slider]').focus()");
      await key('End');
      assert.deepEqual(await js('matrixCalls.at(-1)'), {ref,level:'high'}, spec.id + ' effort route');
      await key('Escape');
    } else if (direct) {
      assert.equal(await js('document.querySelector(".nmodel-pop").hidden'), true, spec.id + ' closes after selection');
      assert.equal(await js('document.querySelector(".nmodel-button").getAttribute("aria-expanded")'), 'false');
      assert.equal(await js('matrixCalls.length'), 1, spec.id + ' commits the model only once');
      assert.equal(await js('Boolean(document.querySelector(".nmodel-pop [data-effort-slider]"))'), false);
    }
    if (spec.vendorModels && isManaged) {
      await openList();
      await click('[data-model-name="gpt-5.4"][data-model-provider="org-b"]');
      assert.deepEqual(await js('matrixCalls.at(-1)'), {ref,name:'gpt-5.4',providerId:'org-b'}, spec.id + ' return to enterprise');
      await js("document.querySelector('[data-effort-slider]').focus()");
      await key('End');
      assert.deepEqual(await js('matrixCalls.at(-1)'), {ref,level:'high'}, spec.id + ' enterprise effort');
      await key('Escape');
    }
    await openList();
    assert.equal(await js('document.querySelectorAll("[role=option][aria-selected=true]").length'), 1, spec.id + ' unique check');
    assert.equal(await js('document.querySelector("[role=option][aria-selected=true]").dataset.modelProvider || ""'),
      spec.vendorModels && isManaged ? 'org-b' : provider, spec.id + ' checked provider');
    if (isManaged) {
      const personal = '[data-model-name="personal-alias"]';
      assert.equal(await js(`document.querySelector('${personal} small').innerText`), '账号 · My account');
      if (spec.id === 'codex-harness') {
        assert.match(await js(`document.querySelector('${personal}').title`), /账号添加的模型 · My account · OpenAI 兼容 · 自己的额度/);
        await search('本机添加的模型');
        assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-model-name]"),row=>row.dataset.modelProvider)'), ['device:mine']);
        await search('My account');
        assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-model-name]"),row=>row.dataset.modelProvider)'), ['mine']);
      }
      await click(personal);
      assert.deepEqual(await js('matrixCalls.at(-1)'), {ref,name:'personal-alias',providerId:'mine'});
      if (await js('!document.querySelector(".nmodel-pop").hidden')) await key('Escape');
      await openList();
      assert.equal(await js(`document.querySelector('${personal}').getAttribute('aria-selected')`), 'true');
      await click('[data-model-name="local:model-77777777777777777777777777777777"]');
      assert.deepEqual(await js('matrixCalls.at(-1)'), {ref,name:'local:model-77777777777777777777777777777777',providerId:'device:mine'});
      if (await js('!document.querySelector(".nmodel-pop").hidden')) await key('Escape');
    } else {
      assert.equal(await js('Boolean(document.querySelector("[data-model-name=personal-alias]"))'), false);
      await click('[data-model-close]');
    }
    covered.push({ id:spec.id, source:spec.vendorModels && isManaged ? 'both' : isManaged ? 'enterprise' : 'account', effort });
  }

  await js(`Object.assign(state,{ref:'matrix-account-capabilities',adapterId:'cursor',thinking:matrixThinking('low'),
    selection:{name:SoduWorkModelChoice.vendorModelRef('cursor','gpt-5.4'),providerId:''}});controls.render();void 0`);
  for (const id of ['plain','legacy']) {
    await openList();
    const before = await js('accountReads');
    await click('[data-model-name="' + vendorModelRef('cursor',id) + '"]');
    assert.equal(await js('accountReads') - before, id === 'legacy' ? 1 : 0, id + ' account capability probe count');
    assert.equal(await js('document.querySelector("[data-effort-slider]").disabled'), true);
    assert.equal(await js('document.querySelector(".nmodel-thinking-dot").hidden'), true);
    await key('Escape');
  }

  await js(`Object.assign(state,{ref:'matrix-pi-toggle',adapterId:'pi',thinking:matrixThinking('low'),
    selection:{name:'gpt-5.4',providerId:'org-a',model:models[0]}});controls.render();void 0`);
  await openList();
  await click('[data-model-name="binary"]');
  await openList();
  assert.equal(await js('document.querySelector("[data-effort-slider]")'), null, 'binary thinking offers just its switch');
  await click('[data-thinking-toggle]');
  assert.deepEqual(await js('matrixCalls.at(-1)'), {ref:'matrix-pi-toggle',level:true});
  assert.equal(await js('document.querySelector("[data-thinking-label]").textContent'), '已开启');
  await key('Escape');

  await js(`Object.assign(state,{ref:'matrix-delay',adapterId:'qwen',thinking:{},
    selection:{name:'gpt-5.4',providerId:'org-a',model:models[0]}});
    matrixCalls.length=0;controls.render();void 0`);
  await openList();
  const second = '[data-model-name="gpt-5.4"][data-model-provider="org-b"]';
  const defer = () => js('receiptGate = new Promise(resolve => { window.finishSelection = resolve; }); void 0');
  await defer(); await click(second);
  assert.equal(await js('state.selection.providerId'), 'org-a', 'pending choice does not change the active model');
  await js('finishSelection(false); void 0');
  await until('notices.includes("Synthetic refusal")');
  assert.equal(await js('state.selection.providerId'), 'org-a');
  await js('notices.splice(notices.indexOf("Synthetic refusal"),1);void 0');
  await defer(); await click(second);
  await click('#nchatInput');
  await js('finishSelection(true); void 0');
  await until('state.selection.providerId === "org-b"');
  assert.equal(await js('document.activeElement.id'), 'nchatInput', 'a late model acknowledgement must preserve focus after the user closes the menu');
  await openList();
  await js(`document.querySelector('[data-model-provider="org-b"]').focus(); notifyModelsChanged();void 0`);
  await until('document.querySelector(".nmodel-options").getAttribute("aria-busy") === "false"');
  assert.equal(await js('document.activeElement.dataset.modelProvider'), 'org-b', 'a catalog refresh preserves the focused provider');
  await defer(); await click('[data-model-name="gpt-5.4"][data-model-provider="org-a"]');
  await js(`Object.assign(state,{ref:'matrix-new-view',selection:{name:'binary',providerId:'org-a',model:models[3]}});
    controls.render();finishSelection(true);void 0`);
  assert.equal(await js('state.selection.name'), 'binary', 'a receipt from a previous chat cannot replace the current selection');

  // A failed turn can leave a single, already checked enterprise model.
  await js(`models = [{name:'only',label:'Shared model',providerId:'org-a',providerKind:'openai-compat'}];
    Object.assign(state,{ref:'failed-zeroclaw',adapterId:'zeroclaw',status:'failed',thinking:{supported:false},
      selection:{name:'only',providerId:'org-a',model:models[0]}});
    matrixCalls.length=0;controls.render();void 0`);
  await openList(true);
  assert.equal(await js('document.querySelectorAll(".nmodel-pop [data-model-name]").length'), 1);
  await click('[data-model-name="only"][aria-selected="true"]');
  await until('document.querySelector(".nmodel-pop").hidden');
  assert.deepEqual(await js('matrixCalls'), [{ref:'failed-zeroclaw',name:'only',providerId:'org-a'}]);
  assert.deepEqual(await js('sent'), [], 'choosing the current model cannot retry the failed message');
  assert.deepEqual(await js('errors'), []);
  return covered;
}
module.exports = { verify };
