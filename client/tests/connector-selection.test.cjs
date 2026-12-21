'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
require('../components/panels/connector-selection.js');
const initial=()=>({personal:[{id:'a',enabled:false},{id:'b',enabled:false}],company:[{name:'company'}],enabledCompany:[]});
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(){const calls=[];let remote=initial();const c=globalThis.SoduWorkConnectorSelection.create({onChange:()=>{},save:changes=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});calls.push({changes,resolve,reject});return promise.then(()=>{for(const x of changes){if(x.kind==='personal')remote.personal.find(r=>r.id===x.id).enabled=x.enabled;else remote.enabledCompany=x.enabled?[x.id]:[];}return structuredClone(remote);});}});c.replace(initial());return {c,calls};}
test('rapid changes survive older response',async()=>{const {c,calls}=fixture();c.toggle('personal','a');await tick();c.toggle('personal','b');assert.equal(calls.length,1);calls[0].resolve();await tick();assert.equal(calls.length,2);assert.deepEqual(c.view().personal.map(x=>x.enabled),[true,true]);calls[1].resolve();assert.equal(await c.flush(),true);assert.equal(c.state().pending,0);});
test('double toggle keeps final intent while first request runs',async()=>{const {c,calls}=fixture();c.toggle('personal','a');await tick();c.toggle('personal','a');calls[0].resolve();await tick();assert.equal(c.view().personal[0].enabled,false);assert.equal(calls[1].changes[0].enabled,false);calls[1].resolve();await c.flush();assert.equal(c.view().personal[0].enabled,false);});
test('failure retains intent and supports retry',async()=>{const {c,calls}=fixture();c.toggle('company','company');await tick();calls[0].reject(Error('offline'));await tick();assert.equal(c.state().error,'offline');assert.deepEqual(c.view().enabledCompany,['company']);const retry=c.flush();await tick();calls[1].resolve();assert.equal(await retry,true);assert.equal(c.state().pending,0);assert.equal(c.state().error,'');});
test('account switch drops queued changes and ignores old results',async()=>{const {c,calls}=fixture();c.toggle('personal','a');await tick();c.toggle('personal','b');c.reset();calls[0].resolve();await tick();assert.equal(calls.length,1);assert.deepEqual(c.view().personal,[]);assert.equal(c.state().pending,0);});
test('refresh preserves intentions and rejects unknown ids',async()=>{const {c,calls}=fixture();c.toggle('personal','a');c.replace(initial());c.toggle('personal','missing');await tick();assert.equal(c.view().personal[0].enabled,true);assert.equal(calls[0].changes.length,1);calls[0].resolve();await c.flush();});
test('identity change before dispatch never sends old selections',async()=>{const {c,calls}=fixture();c.toggle('personal','a');c.reset();await tick();assert.equal(calls.length,0);assert.equal(c.state().pending,0);});

test('name and tag edits survive a pending selection save without changing the selected account', async () => {
  const {c, calls} = fixture();
  c.toggle('personal', 'b');
  await tick();
  c.applyName('a', 'First name');
  c.applyTags('personal', 'a', ['old']);
  c.applyTags('personal', 'a', ['design', 'east']);
  c.applyName('a', 'Reports');
  assert.deepEqual(c.view().personal[0].tags, ['design', 'east']);
  calls[0].resolve();
  assert.equal(await c.flush(), true);
  assert.deepEqual(c.view().personal, [
    {id:'a', enabled:false, name:'Reports', tags:['design', 'east']},
    {id:'b', enabled:true},
  ]);
  c.replace(initial());
  assert.equal(c.view().personal[0].tags, undefined);
});

test('tag changes stay within the matching catalog and account scope', async () => {
  const {c, calls} = fixture();
  c.replace({...initial(), company:[{id:'a', name:'company'}]});
  c.toggle('personal', 'b');
  await tick();
  c.applyTags('company', 'a', ['support']);
  assert.deepEqual(c.view().company[0].tags, ['support']);
  assert.equal(c.view().personal[0].tags, undefined);
  c.reset(initial());
  calls[0].resolve();
  await tick();
  assert.deepEqual(c.view(), initial());
});
