(function(global){
  'use strict';
  const call=global.MobileAutomationBridge.call;
  const form=document.querySelector('#composer'),input=document.querySelector('#instruction');
  const send=document.querySelector('#send'),model=document.querySelector('#model');
  const notice=document.querySelector('#notice'),host=document.querySelector('#conversation');
  let owner='',storageKey='',prompt='',saved=null,busy=false,ready=false;
  let requirementSeed=null;
  function appearance(info) {
    const root=document.documentElement;
    root.classList.toggle('dark',info.dark===true);
    root.dataset.theme=info.dark===true?'dark':'light';
    root.dataset.accent=['neutral','brand','green'].includes(info.accent)?info.accent:'blue';
  }
  global.addEventListener('soduwork-automation-appearance',event=>appearance(event.detail));
  const say=value=>{notice.textContent=String(value||'');};
  function persist(snapshot) {
    if(!storageKey)throw Error('身份尚未就绪');
    saved=snapshot;
    if(snapshot?.phase==='succeeded'){sessionStorage.removeItem(storageKey);return;}
    sessionStorage.setItem(storageKey,JSON.stringify({prompt,snapshot,input:input.value,model:model.value}));
  }
  global.petSay=value=>say(requirementSeed && saved?.phase==='succeeded'
    ? '自动化草稿已保存，尚未启用。' : value || '计划已保存，可在自动化列表查看。');
  function scheduleBody(body) {
    if(!requirementSeed)return body;
    // Older desktop cards omit requirement metadata when reading their form.
    const creationRequestId=saved?.cardId || requirementSeed.cardId;
    return {...body, sourceRequirement:requirementSeed.sourceRequirement, creationRequestId, enabled:false};
  }
  global.openSchedulesEntry=()=>void call('close').catch(error=>say(error.message));
  global.openAgentsPanel=()=>say('请刷新执行底座；执行电脑必须在线。手机无需安装底座。');
  global._schmLoad=async()=>[];
  global.SoduWorkAPI={
    taskStorageKey:name=>owner+':automation:'+name,
    taskExecutionOptions:args=>call('executionOptions',args),
    parseTaskText:async(text,selectedModel,_attachments,options={})=>{
      try{return await call('parse',{text,model:selectedModel,instruction:options.instruction||text,candidates:options.candidates||{}});}
      catch(error){return {_parseError:error.message};}
    },
    preflightSchedule:body=>call('preflight',scheduleBody(body)),
    updateSchedule:async (id,changes)=>{
      const result=await call('update',{id,changes});
      if(result?.id!==id)throw Error('保存回执与当前计划不一致，请在列表核对');
      return result;
    },
    createSchedule:async body=>{
      const result=await call('create',scheduleBody(body));
      if(!result?.id)throw Error('保存回执缺少编号，请在列表核对，勿重复创建');
      return result;
    },
  };
  global.soduWorkAPI=global.SoduWorkAPI;
  function open(snapshot) {
    const cardId=snapshot?.cardId || requirementSeed?.cardId;
    const seed=requirementSeed ? {...requirementSeed, cardId, proposal:{
      ...requirementSeed.proposal, sourceRequirement:requirementSeed.sourceRequirement, creationRequestId:cardId,
    }} : {};
    return global.WorkAutomationSheet.open({...seed,text:prompt,parseText:prompt?'/自动化 '+prompt:'',instruction:prompt,
      model:()=>model.value,host,cardState:snapshot||undefined,
      onCardState:persist,onBeforeSubmit:async state=>persist(state),
      onCreated:()=>{input.value='';input.disabled=true;send.disabled=true;send.textContent='已保存';say('自动化已创建。点击“查看自动化”查看详情和运行记录。');},
      onClose:()=>say('草稿已保留；可补充要求继续整理。'),
    });
  }
  // These are presentation changes on the mobile mount, not edits to copied PC code.
  new MutationObserver(()=>{
    if(requirementSeed){
      const toggle=host.querySelector('.waz-enable input[name=enabled]');
      if(toggle){
        const label=toggle.closest('label');
        toggle.disabled=true;
        toggle.checked=false;
        const title=label.querySelector('b'),note=label.querySelector('small');
        if(title && title.textContent!=='暂停草稿')title.textContent='暂停草稿';
        if(note && note.textContent!==requirementSeed.sourceRequirement.title)note.textContent=requirementSeed.sourceRequirement.title;
        const submit=host.querySelector('[data-waz-save]');
        if(submit?.textContent==='创建自动化')submit.textContent='保存草稿';
      }
    }
    for(const heading of host.querySelectorAll('.waz-head p')){
      if(heading.textContent!=='整理要求、确认计划，再交给执行电脑完成。')heading.textContent='整理要求、确认计划，再交给执行电脑完成。';
    }
    for(const hint of host.querySelectorAll('small')){
      if(hint.textContent==='运行时会在当前设备选择具备所需能力的可用席位')hint.textContent='任务交给所选执行电脑，手机无需安装底座。';
    }
  }).observe(host,{childList:true,subtree:true});
  form.addEventListener('submit',async event=>{
    event.preventDefault();const text=input.value.trim();if(!ready||busy||!text)return;
    busy=true;send.disabled=true;say('');
    try{
      if(global.WorkAutomationSheet.active()){
        const accepted=await global.WorkAutomationSheet.refine(text,{model:model.value,instruction:text});
        if(accepted)input.value='';
      }else{
        if(saved?.uncertain || saved?.phase==='submitting')throw Error('上次创建结果尚未确认，请返回自动化列表核对。');
        if(saved?.phase==='succeeded')throw Error('该计划已保存，请从自动化列表新建或编辑。');
        prompt=text;input.value='';await open();
      }
      document.querySelector('#intro').hidden=true;
      send.textContent='补充要求';
      persist(global.WorkAutomationSheet.capture()||saved);
    }catch(error){say(error.message);if(!input.value)input.value=text;}
    finally{busy=false;if(saved?.phase!=='succeeded')send.disabled=false;}
  });
  input.addEventListener('input',()=>{if(ready)try{persist(global.WorkAutomationSheet.capture()||saved);}catch(error){say(error.message);}});
  (async()=>{
    const info=await call('ready');owner=info.identity;storageKey='soduwork-mobile-automation:'+owner;
    requirementSeed=info.requirementSeed || null;
    if(requirementSeed){
      const source=requirementSeed.sourceRequirement;
      storageKey+=':requirement:'+source.id+':'+source.requirementVersion;
    }
    appearance(info);
    let previous;try{previous=JSON.parse(sessionStorage.getItem(storageKey)||'null');}catch{say('上次草稿无法读取，请重新描述。');}
    const catalog=await call('models');
    for(const row of catalog.usable||[]){if(!row.name)continue;const option=document.createElement('option');option.value=row.name;option.textContent=row.label||row.name;model.append(option);}
    if(previous){prompt=String(previous.prompt||'');saved=previous.snapshot||null;input.value=String(previous.input||'');
      if([...model.options].some(o=>o.value===previous.model))model.value=previous.model;
      if((prompt||requirementSeed)&&saved){document.querySelector('#intro').hidden=true;await open(saved);send.textContent='补充要求';}
    }
    if(requirementSeed&&!saved){
      document.querySelector('#intro').hidden=true;
      await open();
      send.textContent='补充要求';
    }
    ready=true;send.disabled=saved?.phase==='succeeded';if(send.disabled){input.disabled=true;send.textContent='已保存';}
  })().catch(error=>{say(error.message);send.disabled=true;});
})(window);
