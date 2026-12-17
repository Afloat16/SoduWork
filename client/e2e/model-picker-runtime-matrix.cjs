'use strict';

const assert = require('node:assert/strict');
const { runtimes } = require('../main/agent-runtime/runtime-catalog');
const { vendorModelRef } = require('../core/model-choice');

// Each row comes from the production catalog. Only model discovery is simulated.
module.exports = async function verifyRuntimeMatrix({ js, click, until, search }) {
  const catalog = runtimes();
  await js(`
    window.matrixRows=${JSON.stringify(catalog)};
    window.matrixReads=[];
    window.matrixFailed='';
    ComposeRuntime.catalog=()=>matrixRows;
    ComposeRuntime.value=()=>window.matrixRuntime;
    SoduWorkAPI.myModels=async()=>{
      matrixReads.push('enterprise');
      if(matrixFailed==='enterprise')throw Object.assign(Error('Fixture directory denied'),{status:403});
      return { usable:[
        ...['team-a','team-b'].map(providerId=>({name:'gpt-5.4',label:'Shared model',providerId,
          providerName:providerId === 'team-b' ? 'SoduWork' : providerId,
          providerKind:'openai-compat',thinkingMode:'controllable',thinkingLevels:['off','low','high']})),
        {name:'plain-'+matrixRuntime,label:'Standard',providerId:'team-a',providerKind:'openai-compat',thinkingMode:'none'},
        {name:'personal-alias',modelName:'gpt-5.4',label:'Shared model',providerId:'mine',providerName:'My account',
          providerKind:'openai-compat',keyFrom:'mine',own:true},
        {name:'local:model-77777777777777777777777777777777',modelName:'gpt-5.4',label:'Shared model',providerId:'device:mine',
          providerName:'My endpoint',providerKind:'openai-compat',keyFrom:'mine',localOnly:true},
        {name:'other-protocol',providerId:'team-a',providerKind:'anthropic'},
      ]};
    };
    soduWorkAPI.conversationSession.runtimeModels=async id=>{
      matrixReads.push('account:'+id);
      if(matrixFailed==='account')return {ok:false,models:[]};
      return {ok:true,nativeDefaultAvailable:true,models:[
        {id:'gpt-5.4',label:'Shared model',reasoningLevels:['low','high'],defaultReasoning:'low'},
        {id:'plain-'+id,label:'Standard',reasoningLevels:[]},
      ]};
    };
    window.matrixRuntime=matrixRows[0].id;
    ComposeModelPicker.resetNewDraft()`);
  const present = selector => js(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  const value = () => js('ComposeModelPicker.value()');
  async function list(direct = false) {
    if (!await present('#cpModelPop.show')) await click('#cpModelBtn');
    if (direct) assert.equal(await present('#cpModelPop.show [data-native-list], #cpModelPop.show [data-native-back]'), false);
    if (await present('#cpModelPop.show [data-native-list]')) await click('[data-native-list]');
  }
  const rows = [];
  for (const runtime of catalog) {
    const { id } = runtime;
    const managed = runtime.modelMode === 'managed';
    const native = id === 'codex';
    const vendor = native || runtime.vendorModels;
    try {
      await js(`ComposeModelPicker.close();window.matrixRuntime=${JSON.stringify(id)};matrixFailed='';matrixReads=[];ComposeModelPicker.refresh(true)`);
      assert.equal(await js('ComposeModelPicker.ready()'), true);
      const reads = await js('matrixReads');
      assert.equal(reads.includes('enterprise'), managed);
      assert.equal(reads.includes('account:' + id), Boolean(vendor));
      const direct = !vendor && runtime.managedProvider && !runtime.managedReasoning?.length;
      await list(direct);
      const team = '[data-model="gpt-5.4"][data-model-provider="team-b"]';
      assert.equal(await present(team), managed);
      const personal = '[data-model="local:model-77777777777777777777777777777777"]';
      assert.equal(await present(personal), managed, id + ' device model availability');
      const synced = '[data-model="personal-alias"]';
      assert.equal(await present(synced), managed, id + ' account-added model availability');
      if (managed) {
        assert.equal(await js(`document.querySelector('${synced} .cp-mtxt i').innerText`), '账号 · My account');
        assert.equal(await js(`document.querySelector('${personal} .cp-mtxt i').innerText`), '本机 · My endpoint');
        if (id === 'codex-harness') {
          assert.match(await js(`document.querySelector('${personal}').title`), /本机添加的模型 · My endpoint · OpenAI 兼容 · 自己的额度/);
          assert.match(await js(`document.querySelector('${synced}').title`), /账号添加的模型 · My account · OpenAI 兼容 · 自己的额度/);
          assert.match(await js('document.querySelector(".cp-model-summary").innerText'), /由底座自身管理/);
          for (const [query, expected] of [['自己的额度', 2], ['OpenAI 兼容', 5], ['本机添加的模型', 1], ['My account', 1]]) {
            await search(query);
            assert.equal(await js('document.querySelectorAll(".cp-mrow:not([hidden])").length'), expected, query);
          }
          assert.equal(await js(`document.querySelector('${synced}').hidden`), false);
        }
        await click(synced);
        assert.equal((await value()).providerId, 'mine');
        assert.equal((await value()).modelName, 'personal-alias');
        await list();
        assert.equal(await js(`document.querySelector('${synced}').getAttribute('aria-pressed')`), 'true');
        await click(personal);
        assert.equal((await value()).modelName, 'local:model-77777777777777777777777777777777');
        assert.equal((await value()).providerId, 'device:mine');
        await list();
      }
      if (managed && vendor) {
        const subtitle = await js(`document.querySelector(${JSON.stringify(team)}).textContent`);
        assert.equal(subtitle.split('SoduWork').length - 1, 1, 'the source and provider label are identical');
      }
      if (runtime.managedProvider) assert.equal(await present('[data-model="other-protocol"]'), false);
      if (managed) {
        await js(`document.querySelector(${JSON.stringify(team)}).focus();ComposeModelPicker.refresh(true)`);
        assert.equal(await js('document.activeElement.getAttribute("data-model-provider")'), 'team-b');
        await click(team);
        if (direct) assert.equal(await present('#cpModelPop.show'), false, id + ' closes after choosing a managed model');
        assert.equal((await value()).modelName, 'gpt-5.4');
        assert.equal((await value()).providerId, 'team-b');
        if (runtime.managedReasoning || id === 'pi') {
          await click('[data-effort-slider]', .99);
          assert.equal((await value()).thinkingLevel, 'high');
          assert.equal((await value()).reasoningEffort, '');
        } else {
          assert.equal(await present('[data-effort-slider]:enabled, [data-thinking-toggle]:enabled'), false);
          assert.equal((await value()).thinkingLevel, '');
        }
        await list();
        await click('[data-model="plain-' + id + '"]');
        assert.equal((await value()).modelName, 'plain-' + id);
        assert.equal((await value()).thinkingLevel, '');
        assert.equal(await present('[data-effort-slider]:enabled, [data-thinking-toggle]:enabled'), false);
        await js("matrixFailed='enterprise';ComposeModelPicker.refresh(true)");
        assert.equal(await js('ComposeModelPicker.ready()'), false);
        assert.equal((await value()).modelName, 'plain-' + id);
        if (!vendor) {
          await js("matrixFailed='';ComposeModelPicker.refresh(true)");
          assert.equal(await js('ComposeModelPicker.ready()'), true);
          assert.equal((await value()).providerId, 'team-a');
        }
      }
      if (vendor) {
        const ref = name => native ? name : vendorModelRef(id, name);
        const pick = name => '[' + (native ? 'data-native-model' : 'data-model') + '="' + ref(name) + '"]';
        await list();
        await click(pick('gpt-5.4'));
        await click('[data-effort-slider]', .99);
        assert.equal((await value()).modelName, ref('gpt-5.4'));
        assert.equal((await value()).reasoningEffort, 'high');
        assert.ok(!(await value()).providerId);
        await list();
        await click(pick('plain-' + id));
        assert.equal(await js('ComposeModelPicker.ready()'), true);
        assert.equal((await value()).modelName, ref('plain-' + id));
        assert.equal((await value()).reasoningEffort, '');
        assert.equal(await present('[data-effort-slider]:enabled'), false);
        if (!native) {
          await js("matrixFailed='account';ComposeModelPicker.refresh(true)");
          assert.equal(await js('ComposeModelPicker.ready()'), false);
          assert.equal((await value()).modelName, ref('plain-' + id));
          if (managed) {
            await list();
            await click(team);
            assert.equal(await js('ComposeModelPicker.ready()'), true);
            assert.equal((await value()).providerId, 'team-b');
          }
          await js("matrixFailed='';ComposeModelPicker.refresh(true)");
          assert.equal(await js('ComposeModelPicker.ready()'), true);
          await list();
          await click(pick(''));
          assert.equal((await value()).modelName, ref(''));
          assert.equal((await value()).reasoningEffort, '');
        }
      }
      rows.push({ id, enterprise:managed, account:Boolean(vendor), managedEffort:Boolean(runtime.managedReasoning || id==='pi') });
    } catch (cause) {
      throw Error(id + ': ' + cause.stack, { cause });
    }
  }
  // Return to Pi after changing providers on another runtime with the same wire model.
  const switchTo = async id => {
    assert.ok(await js(`(async()=>{
      const dest=matrixRows.find(row=>row.id===${JSON.stringify(id)});
      const change=await ComposeModelPicker.prepareRuntimeSwitch(dest,()=>true);
      if(!change?.preservesModel)return false;
      change.apply();matrixRuntime=dest.id;
      await ComposeModelPicker.refresh();return ComposeModelPicker.ready();
    })()`), 'compatible switch to ' + id);
  };
  await js("matrixRuntime='pi';matrixFailed='';ComposeModelPicker.resetNewDraft()");
  await list();
  await click('[data-model="gpt-5.4"][data-model-provider="team-a"]');
  await click('[data-effort-slider]', .99);
  assert.equal((await value()).thinkingLevel, 'high');
  await switchTo('qwen');
  await list();
  await click('[data-model="gpt-5.4"][data-model-provider="team-b"]');
  await switchTo('pi');
  assert.equal((await value()).providerId, 'team-b');
  assert.equal((await value()).thinkingLevel, 'off', 'another account must not inherit the previous effort');

  // A replacement's display name can acquire multiple providers while its
  // confirmation dialog is open. Revalidate it before changing the Agent.
  const source = catalog.find(row => row.modelMode === 'managed').id;
  const target = catalog.find(row => row.modelMode === 'managed' && row.id !== source);
  await js(`matrixRuntime=${JSON.stringify(source)};matrixFailed='';ComposeModelPicker.resetNewDraft()`);
  await list();
  await click('[data-model="plain-' + source + '"]');
  await js(`window.matrixDirectory=SoduWorkAPI.myModels;
    SoduWorkAPI.myModels=async()=>({usable:(await matrixDirectory()).usable.filter(row=>row.label==='Shared model')});
    window.matrixSwitch=ComposeModelPicker.prepareRuntimeSwitch(matrixRows.find(row=>row.id==='copilot'),()=>true);
    void 0`);
  await until('document.querySelector(".cp-switch-model[open]")');
  const choices = await js("[...document.querySelectorAll('.cp-switch-model option')].map(option=>option.textContent)");
  assert.ok(choices.some(text => text.includes('账号添加的模型') && text.includes('My account')));
  assert.ok(choices.some(text => text.includes('本机添加的模型') && text.includes('My endpoint')));
  assert.ok(choices.some(text => text.includes('个人账号') && text.includes('GitHub Copilot CLI')));
  assert.doesNotMatch(choices.join(' '), /local:model-|vendor::|device:mine|personal-alias/);
  await click('.cp-switch-model .app-confirm-cancel');
  assert.equal(await js('matrixSwitch'), false);
  await js(`SoduWorkAPI.myModels=async()=>({usable:[{name:'replacement'}]});
    window.matrixSwitch=ComposeModelPicker.prepareRuntimeSwitch(${JSON.stringify(target)},()=>true);
    void 0`);
  await until('document.querySelector(".cp-switch-model[open]")');
  await js(`SoduWorkAPI.myModels=async()=>({usable:['team-a','team-b'].map(providerId=>({name:'replacement',providerId}))});void 0`);
  await click('.cp-switch-model [type="submit"]');
  assert.equal(await js('matrixSwitch'), false);
  assert.equal((await value()).modelName, 'plain-' + source);
  assert.deepEqual(await js('fixtureErrors'), []);
  return rows;
};
