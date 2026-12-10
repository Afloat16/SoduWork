"""Offline Kimi outcome contracts; no installed agent or model is required."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from app.services import acp_agents, kimi_runtime, runner_sources


class KimiModelBudgetTests(unittest.TestCase):
    def test_selected_model_limits_replace_inherited_limits_without_mutating_inputs(self):
        inherited = {
            "KIMI_MODEL_MAX_CONTEXT_SIZE": "262144",
            "KIMI_MODEL_MAX_OUTPUT_SIZE": "65536",
            "KIMI_MODEL_MAX_COMPLETION_TOKENS": "65536",
            "KIMI_MODEL_API_KEY": "stale-synthetic-key",
        }
        llm = {"base": "http://127.0.0.1:1/v1", "model": "synthetic-small-model",
               "key": "fresh-synthetic-key", "contextWindow": 32768, "maxOutputTokens": 4096}
        original = dict(llm)
        with patch.dict(os.environ, inherited):
            env = dict(os.environ)
            acp_agents.inject_llm_env("kimi", env, llm)
            self.assertEqual(env["KIMI_MODEL_MAX_CONTEXT_SIZE"], "32768")
            self.assertEqual(env["KIMI_MODEL_MAX_OUTPUT_SIZE"], "4096")
            self.assertEqual(env["KIMI_MODEL_MAX_COMPLETION_TOKENS"], "4096")
            self.assertEqual(env["KIMI_MODEL_API_KEY"], "fresh-synthetic-key")
            for name, value in inherited.items():
                self.assertEqual(os.environ[name], value)
        self.assertEqual(llm, original)

    def test_context_uses_shared_catalog_and_safe_default_without_an_output_override(self):
        for model, expected in (("deepseek-chat", 64000), ("synthetic-model", 128000)):
            with self.subTest(model=model):
                env = {"KIMI_MODEL_MAX_OUTPUT_SIZE": "1024",
                       "KIMI_MODEL_MAX_COMPLETION_TOKENS": "1024"}
                acp_agents.inject_llm_env("kimi", env, {
                    "base": "http://127.0.0.1:1/v1", "model": model,
                    "localOnly": True,
                })
                self.assertEqual(env["KIMI_MODEL_MAX_CONTEXT_SIZE"], str(expected))
                self.assertNotIn("KIMI_MODEL_MAX_OUTPUT_SIZE", env)
                self.assertNotIn("KIMI_MODEL_MAX_COMPLETION_TOKENS", env)
                self.assertEqual(env["KIMI_MODEL_API_KEY"], "soduwork-anonymous-local")

    def test_output_cap_is_validated_and_never_exceeds_the_model_window(self):
        for limit, expected in ((16384, "8192"), (True, None), (-1, None), ("4096", None)):
            with self.subTest(limit=limit):
                env = {}
                acp_agents.inject_llm_env("kimi", env, {
                    "base": "http://127.0.0.1:1/v1", "model": "synthetic-model",
                    "key": "synthetic-key", "contextWindow": 8192,
                    "maxOutputTokens": limit,
                })
                self.assertEqual(env["KIMI_MODEL_MAX_CONTEXT_SIZE"], "8192")
                self.assertEqual(env.get("KIMI_MODEL_MAX_OUTPUT_SIZE"), expected)
                self.assertEqual(env.get("KIMI_MODEL_MAX_COMPLETION_TOKENS"), expected)


class KimiOutcomeTests(unittest.TestCase):
    def test_environment_is_isolated_and_packaged(self):
        env = {"NODE_OPTIONS": "--require=unrelated.cjs"}
        with tempfile.TemporaryDirectory() as root:
            acp_agents.home_env("kimi", env, root)
            self.assertEqual(env["KIMI_CODE_HOME"], str(Path(root) / ".kimi-code"))
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        self.assertEqual(env["NODE_OPTIONS"], "--import=" + loader.resolve().as_uri())
        self.assertEqual(env["SODUWORK_KIMI_ACP_OUTCOME"], "1")
        self.assertIn(loader, runner_sources.runtime_resources(Path(__file__).parent))
        self.assertIn('"kimi_acp_outcome.mjs"', Path(__file__).with_name("runner.spec").read_text())

    def test_native_outcomes_and_strict_source_guard(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {settleTurnOutcome, stepUsage, transformSource} = await import(process.argv[1]);
const driver = {};
const receipt = {step: 1, usage: {inputOther: 120, inputCacheCreation: 0, output: 8}};
assert.deepEqual(stepUsage(driver, receipt), {
  inputTokens: 120, outputTokens: 8, totalTokens: 128, cachedWriteTokens: 0
});
assert.equal(stepUsage(driver, receipt), undefined);
assert.equal(stepUsage(driver, {step: 2, usage: {...receipt.usage, inputCacheRead: -1}}), undefined);
assert.equal(stepUsage(driver, {step: 2, usage: {...receipt.usage, inputOther: 100, inputCacheRead: 20}}).totalTokens, 128);
assert.equal(stepUsage(driver, {step: 3, usage: {inputOther: 0, inputCacheCreation: 0, output: 0}}), undefined);
const RequestError = {
  authRequired: (_, message) => ({kind:'auth', message}),
  internalError: (_, message) => ({kind:'internal', message}),
};
const map = reason => ({completed:'end_turn', failed:'refusal', cancelled:'cancelled', blocked:'refusal'})[reason];
function outcome(reason, last, error) {
  const driver = {soduworkFinishReason:last, resolve:value=>driver.result=value, reject:value=>driver.error=value};
  settleTurnOutcome(driver, {reason,error}, error=>error?.code==='auth', RequestError, map);
  return driver;
}
assert.equal(outcome('completed','max_tokens').result.stopReason, 'max_tokens');
assert.equal(outcome('completed','end_turn').result.stopReason, 'end_turn');
assert.equal(outcome('completed',undefined).result.stopReason, 'end_turn');
assert.equal(outcome('cancelled','max_tokens').result.stopReason, 'cancelled');
assert.equal(outcome('blocked','max_tokens').result.stopReason, 'refusal');
assert.equal(outcome('failed','max_tokens',{code:'provider.filtered'}).result.stopReason, 'refusal');
const failed = outcome('failed','max_tokens',{code:'provider.error',message:'SECRET_REQUEST_BODY'});
assert.equal(failed.error.kind,'internal');
assert.ok(!failed.error.message.includes('SECRET'));
assert.equal(outcome('failed','max_tokens',{code:'context.overflow',message:'SECRET_CONTEXT_BODY'}).error.message,
  'Kimi context length exceeded; existing progress was preserved.');
assert.equal(outcome('failed','max_tokens',{code:'provider.error',message:'context length exceeded'}).error.message,
  'Kimi model turn failed; existing progress was preserved.');
assert.equal(outcome('failed','end_turn',{code:'auth',message:'auth required'}).error.kind,'auth');
for (const version of ['2.6.2','2.6.3','']) {
  assert.throws(()=>transformSource('unreviewed source',version), /unsupported/);
}
console.log('Kimi outcome contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_typed_context_overflow_reaches_the_real_recovery_path(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
const {settleTurnOutcome} = await import(process.argv[1]);
const driver = {resolve:()=>{throw Error('Unexpected success')},reject:error=>console.log(JSON.stringify({error}))};
settleTurnOutcome(driver, {reason:'failed',error:{code:'context.overflow',message:'PRIVATE_PROVIDER_BODY'}},
  ()=>false, {internalError:(_,message)=>({name:'AcpBridgeError',message})}, ()=> 'end_turn');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        event = json.loads(result.stdout)
        self.assertNotIn("PRIVATE_PROVIDER_BODY", result.stdout)
        with (
            tempfile.TemporaryDirectory(prefix="kimi-context-outcome-") as root,
            patch.dict(
                os.environ,
                {"DATABASE_URL": "sqlite+aiosqlite:///:memory:", "SODUWORK_DATA_ROOT": root},
            ),
        ):
            from app.services import local_base, local_ctx, local_stream

            ref = "isolated-kimi-context-overflow"
            run = {
                "state": "running",
                "cli": "kimi",
                "ws": root,
                "seq": 0,
                "lines": [],
                "cfg": {},
                "cliSid": "retained-native-session",
            }
            terminal = {"outputTruncated": True}
            local_base._RUNS[ref] = run
            try:
                with (
                    patch.object(local_base, "_STORE", root),
                    patch.object(local_ctx, "_recover_overflow", return_value=True) as recover,
                ):
                    local_stream._on_line(ref, json.dumps(event), terminal)
                    self.assertTrue(terminal.get("overflow"))
                    self.assertTrue(terminal.get("isError"))
                    self.assertNotIn("outputTruncated", terminal)
                    local_stream._finish(ref, 2, terminal, "")
                recover.assert_called_once_with(ref)
                self.assertEqual(run["cliSid"], "retained-native-session")
                self.assertNotEqual(run["state"], "done")
            finally:
                local_base._RUNS.pop(ref, None)

    def test_started_tools_settle_before_the_prompt_with_bounded_owned_cleanup(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {ToolSettlement,settleTurnOutcome} = await import(process.argv[1]);
const tick = () => new Promise(resolve => setImmediate(resolve));
function projected(f) {
  let result;
  settleTurnOutcome({...f.driver,resolve:value=>result=value,reject:()=>{}}, f.results[0].outcome,
    ()=>false, {internalError:()=>({})}, reason=>({completed:'end_turn',cancelled:'cancelled'})[reason]);
  return result;
}
function fixture(options = {}) {
  const driver = {turnId: 7}, results = [], stops = [];
  const session = {driver, agent:{soduworkFlushHistory:async()=>{},stopTask: async input => { stops.push(input); }}};
  const state = new ToolSettlement(session, driver, {joinMs:20, stopMs:30, ...options});
  let resolve;
  const done = new Promise(r => resolve=r);
  const end = (event={turnId:7,reason:'completed'}) => state.end(event,
    value => { results.push({outcome:value}); driver.settled=true; resolve(); },
    message => { results.push({error:message}); driver.settled=true; resolve(); });
  const event = (toolCallId, extra={}) => ({turnId:7,toolCallId,...extra});
  return {state,driver,session,results,stops,end,event,done};
}
{
  const f=fixture({joinMs:1000});
  f.state.start(f.event('a')); f.state.start(f.event('b'));
  f.end();
  let deliver;
  const receipt=new Promise(resolve=>deliver=resolve);
  f.state.result(f.event('b'), true);
  f.state.result(f.event('a'), receipt);
  await tick(); assert.equal(f.results.length,0,'ACP write must precede completion');
  deliver(true); await f.done;
  assert.equal(f.results[0].outcome.reason,'completed');
  assert.deepEqual(f.stops,[]);
  assert.deepEqual(projected(f),{stopReason:'end_turn'});
}
for (const reason of ['failed','blocked','cancelled']) {
  const f=fixture({joinMs:1000});
  f.state.start(f.event('a'));
  const native={turnId:7,reason,error:reason==='failed'?{code:'provider.error'}:undefined};
  f.end(native); f.state.result(f.event('a'),true); await f.done;
  assert.deepEqual(f.results[0].outcome,native);
}
{
  const f=fixture({joinMs:1000});
  f.driver.soduworkFinishReason='max_tokens';
  f.state.start(f.event('a')); f.end(); f.state.result(f.event('a'),true); await f.done;
  assert.equal(f.results[0].outcome.reason,'completed');
  assert.equal(f.driver.soduworkFinishReason,'max_tokens');
}
{
  const f=fixture(); f.state.start(f.event('a'));
  f.state.update(f.event('a',{taskId:'owned-deadline-task'}));
  f.session.agent.stopTask=async input=>{
    f.stops.push(input); f.state.result(f.event('a'),true);
  };
  f.end(); await f.done;
  assert.equal(f.stops[0].taskId,'owned-deadline-task');
  assert.equal(f.results[0].outcome.reason,'cancelled');
  assert.deepEqual(projected(f),{stopReason:'cancelled',
    _meta:{soduworkToolSettlement:{version:1,outcome:'deadline-stopped'}}});
}
{
  const f=fixture();
  f.state.start(f.event('a'));
  f.state.update(f.event('a',{taskId:'native-owned-task'}));
  f.state.update({turnId:8,toolCallId:'a',taskId:'other-turn-task'});
  f.end();
  assert.equal(f.state.cancel(),true);
  await tick();
  assert.equal(f.stops.length,1); assert.equal(f.stops[0].taskId,'native-owned-task');
  assert.equal(f.results.length,0,'stop acknowledgement is not a terminal receipt');
  f.state.result(f.event('a'),true); await f.done;
  assert.equal(f.results[0].outcome.reason,'cancelled');
  assert.deepEqual(projected(f),{stopReason:'cancelled'});
}
for (const original of ['failed','blocked','output-limit']) {
  const f=fixture(); f.state.start(f.event('a'));
  f.state.update(f.event('a',{taskId:'known-task'}));
  if(original==='output-limit') f.driver.soduworkFinishReason='max_tokens';
  f.session.agent.stopTask=async()=>f.state.result(f.event('a'),true);
  f.end({turnId:7,reason:original==='output-limit'?'completed':original}); await f.done;
  assert.notEqual(f.driver.soduworkDeadlineStopped,true,'Native failures and limits have priority');
}
{
  const f=fixture(); f.state.start(f.event('a'));
  f.state.update(f.event('a',{taskId:'known-task'})); f.end();
  f.state.deadline=true; f.state.stop(); f.state.cancel();
  f.state.result(f.event('a'),true); await f.done;
  assert.deepEqual(projected(f),{stopReason:'cancelled'},'User cancel supersedes deadline classification');
}
{
  const f=fixture({stopMs:100}); f.state.start(f.event('a')); f.end();
  let sent; f.state.result(f.event('a'),new Promise(resolve=>sent=resolve));
  await new Promise(resolve=>setTimeout(resolve,30)); sent(true); await f.done;
  assert.deepEqual(f.stops,[]);
  assert.deepEqual(projected(f),{stopReason:'end_turn'},'A slow ACP write is not a stopped task');
}
for (const failure of ['synchronous','asynchronous']) {
  const f=fixture({stopMs:100}); f.state.start(f.event('a'));
  f.state.update(f.event('a',{taskId:'known-task'}));
  f.session.agent.stopTask=()=>{
    if(failure==='synchronous') throw Error('stop was not admitted');
    return Promise.reject(Error('stop was rejected'));
  };
  f.end(); await new Promise(resolve=>setTimeout(resolve,30));
  f.state.result(f.event('a'),true); await f.done;
  assert.deepEqual(projected(f),{stopReason:'end_turn'},'Known rejected stops must not relabel natural completion');
}
for (const stopBehavior of ['reject','never-settles','no-task-id','conflicting-task-id']) {
  const f=fixture();
  f.state.start(f.event('a'));
  if (stopBehavior!=='no-task-id') f.state.update(f.event('a',{taskId:'known-task'}));
  if (stopBehavior==='conflicting-task-id') f.state.update(f.event('a',{taskId:'different-task'}));
  f.session.agent.stopTask=input=>{
    f.stops.push(input);
    return stopBehavior==='reject'?Promise.reject(Error('PRIVATE_STOP_DETAIL')):new Promise(()=>{});
  };
  f.end(); await f.done;
  assert.match(f.results[0].error,/cleanup could not be verified/);
  assert.ok(!f.results[0].error.includes('PRIVATE'));
  assert.equal(f.state.pending.size,1,'No fabricated terminal receipt');
  assert.notEqual(f.driver.soduworkDeadlineStopped,true,'Unverified cleanup has no verified marker');
  assert.equal(f.stops.length,['no-task-id','conflicting-task-id'].includes(stopBehavior)?0:1);
}
{
  const f=fixture(); f.state.start(f.event('a')); f.end();
  f.state.result(f.event('a'),false); await f.done;
  assert.match(f.results[0].error,/could not be verified/);
  assert.equal(f.state.pending.size,1);
  assert.notEqual(f.driver.soduworkDeadlineStopped,true);
}
{
  const f=fixture(); f.state.start(f.event('a'));
  f.state.update(f.event('a',{taskId:'old-turn-task'})); f.end();
  f.session.driver={turnId:8};
  f.state.result({turnId:8,toolCallId:'a'},true);
  await new Promise(r=>setTimeout(r,75));
  assert.deepEqual(f.results,[]); assert.deepEqual(f.stops,[]);
  f.state.close();
}
{
  const f=fixture(); f.end(); await f.done;
  assert.equal(f.results[0].outcome.reason,'completed','Unstarted previews do not block settlement');
}
console.log('Kimi tool settlement contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_stop_acknowledgement_and_real_receipt_order_share_one_deadline(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {ToolSettlement,settleTurnOutcome} = await import(process.argv[1]);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
for(const mode of ['reject-after-receipt','resolve-after-receipt','pending-with-receipt','pending-without-receipt']) {
  const driver={turnId:7}; let outcome,error,resolveStop,rejectStop;
  const stopPromise=new Promise((resolve,reject)=>{resolveStop=resolve;rejectStop=reject;});
  const session={driver,agent:{soduworkFlushHistory:async()=>{},stopTask:()=>stopPromise}};
  const state=new ToolSettlement(session,driver,{joinMs:1000,stopMs:35});
  const event={turnId:7,toolCallId:'a'};
  state.start(event); state.update({...event,taskId:'real-task'});
  state.end({turnId:7,reason:'completed'},value=>{outcome=value;driver.settled=true;},
    message=>{error=message;driver.settled=true;});
  state.deadline=true; state.stop();
  const originalDeadline=state.timer;
  if(mode!=='pending-without-receipt') state.result(event,true);
  await tick();
  assert.equal(driver.settled,undefined,'A real receipt does not confirm a still-pending stop RPC');
  assert.equal(state.timer,originalDeadline,'Receiving a terminal result must not restart the stop budget');
  if(mode==='reject-after-receipt') rejectStop(Error('PRIVATE_REJECTION'));
  if(mode==='resolve-after-receipt') resolveStop();
  if(mode.startsWith('pending-')) await new Promise(resolve=>setTimeout(resolve,60));
  else await tick();
  assert.equal(driver.settled,true,'The original stop budget bounds receipt/ack settlement');
  if(mode==='pending-without-receipt') {
    assert.match(error,/cleanup could not be verified/);
    assert.equal(state.pending.size,1);
  } else {
    assert.equal(error,undefined,'An acknowledged real tool result never becomes unknown');
    let result;
    settleTurnOutcome({...driver,resolve:value=>result=value,reject:()=>{}},outcome,
      ()=>false,{internalError:()=>({})},reason=>({completed:'end_turn',cancelled:'cancelled'})[reason]);
    assert.deepEqual(result,mode==='resolve-after-receipt'
      ? {stopReason:'cancelled',_meta:{soduworkToolSettlement:{version:1,outcome:'deadline-stopped'}}}
      : {stopReason:'end_turn'});
  }
  assert.equal(driver.soduworkDeadlineStopped===true,mode==='resolve-after-receipt');
}
console.log('Kimi stop acknowledgement ordering contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_ended_prompt_completion_gate_is_exact_once_and_survives_the_next_prompt(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {ToolSettlement,deferCompletion,queueCompletion,scheduleCompletions,releaseCompletions,releaseSettlement} = await import(process.argv[1]);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(sessionId='session-a',turnId=7) {
  const driver={turnId};
  const session={sessionId,driver,agent:{soduworkFlushHistory:async()=>{},stopTask:async()=>{}}};
  const state=new ToolSettlement(session,driver,{joinMs:1000,stopMs:1000});
  const event=(id,extra={})=>({turnId,toolCallId:id,...extra});
  const start=(id,taskId='task-'+id)=>{
    state.start(event(id)); state.update(event(id,{taskId,detached:true}));
  };
  const end=()=>state.end({turnId,reason:'completed'},()=>{driver.settled=true;},()=>{driver.settled=true;});
  return {session,driver,state,event,start,end};
}
const scope={sessionId:'session-a',agentId:'main'};
const slot={turnId:7,detached:true,toolCall:{id:'a'},handler:{taskId:'task-a'}};
const entry={message:{role:'user',content:[]},meta:{source:'async-tool',toolCallId:'a',
  origin:{kind:'task',taskId:'task-a'}}};
{
  const f=fixture(); f.start('a');
  assert.equal(deferCompletion(scope,slot,entry),false,'Running turns keep their native notifications');
  f.end();
  for (const [s,t,e] of [
    [{...scope,sessionId:'other'},slot,entry],
    [{...scope,agentId:'child'},slot,entry],
    [scope,{...slot,turnId:8},entry],
    [scope,{...slot,detached:false},entry],
    [scope,{...slot,toolCall:{id:'other'}},entry],
    [scope,{...slot,handler:{taskId:'other'}},entry],
    [scope,slot,{...entry,meta:{...entry.meta,source:'user'}}],
    [scope,slot,{...entry,meta:{...entry.meta,toolCallId:'other'}}],
    [scope,slot,{...entry,meta:{...entry.meta,origin:{kind:'user',taskId:'task-a'}}}],
    [scope,slot,{...entry,meta:{...entry.meta,origin:{kind:'task',taskId:'other'}}}],
  ]) assert.equal(deferCompletion(s,t,e),false,'Unrelated tasks and ordinary user prompts remain runnable');
  f.state.result(f.event('a'),true); await tick();
  assert.notEqual(f.driver.settled,true,'Native completion durability must also precede prompt settlement');
  // An explicitly failed/closed old driver may leave a genuinely late native
  // notification. Its exact tombstone must still protect a later user turn.
  f.state.close(); f.driver.settled=true; releaseSettlement(f.driver);
  // An immediate explicit next prompt must remain runnable, while an old native
  // completion arriving afterwards must not wake a third unsolicited turn.
  const next=fixture('session-a',8); next.start('a','new-task');
  assert.equal(deferCompletion(scope,{...slot,turnId:8,handler:{taskId:'new-task'}},entry),false);
  const queued=[], recorded=[];
  let schedules=0;
  const actor={soduworkCompletionScope:scope,turn:{id:8},completionHandoff:false,held:true,
    mailbox:{queue:items=>queued.push(...items)},schedule:()=>schedules++,record:event=>recorded.push(event)};
  const enqueued=queueCompletion(actor,slot,entry);
  assert.equal(enqueued,false,'Late notification remains scoped to the ended old turn');
  scheduleCompletions(actor,enqueued);
  assert.equal(actor.completionHandoff,false,'An old completion cannot interrupt the new explicit turn');
  assert.equal(actor.held,true,'A gated old completion cannot release a newly held user turn');
  assert.equal(schedules,1,'Native completion processing still schedules task/waiter settlement');
  assert.deepEqual(queued,[]);
  assert.equal(recorded[0].type,'message.appended');
  assert.equal(recorded[0].source,'notify');
  assert.equal(recorded[0].entry,entry,'The actual native notification is retained in context');
  assert.equal(deferCompletion(scope,slot,entry),false,'A completion identity is consumed exactly once');
  const user={message:{role:'user',content:[]},meta:{source:'user'}};
  assert.equal(queueCompletion(actor,{...slot,turnId:8},user),true);
  scheduleCompletions(actor,true);
  assert.deepEqual(queued,[user],'An explicit user message retains the native enqueue behavior');
  assert.equal(actor.completionHandoff,true);
  assert.equal(actor.held,false,'Unrelated notifications retain native unhold behavior');
  next.state.close();
}
{
  const f=fixture(); f.start('a');
  let deliver; f.state.result(f.event('a'),new Promise(resolve=>deliver=resolve)); f.end();
  assert.equal(deferCompletion(scope,slot,entry),false,'Already received native results must not create tombstones');
  deliver(true); await tick();
}
{
  const f=fixture(); f.state.start(f.event('a')); f.end();
  assert.equal(deferCompletion(scope,slot,entry),false,'A task id is never inferred from a tool call');
  f.state.update(f.event('a',{taskId:'task-a',detached:true}));
  assert.equal(deferCompletion(scope,slot,entry),true,'A genuine same-turn late binding is accepted');
  f.state.close();
}
for(const mode of ['foreground','conflict','preview']) {
  const f=fixture();
  if(mode!=='preview') f.start('a');
  if(mode==='foreground') f.state.update(f.event('a',{taskId:'task-a',detached:false}));
  if(mode==='conflict') f.state.update(f.event('a',{taskId:'different',detached:true}));
  f.end(); assert.equal(deferCompletion(scope,slot,entry),false,mode);
  f.state.close(); releaseCompletions();
}
{
  const f=fixture(); f.start('a'); f.start('b'); f.end();
  assert.equal(deferCompletion(scope,slot,entry),true);
  const secondSlot={...slot,toolCall:{id:'b'},handler:{taskId:'task-b'}};
  const secondEntry={...entry,meta:{...entry.meta,toolCallId:'b',origin:{kind:'task',taskId:'task-b'}}};
  assert.equal(deferCompletion(scope,secondSlot,secondEntry),true,'Every exact owned completion is consumed');
  f.state.close();
}
{
  const f=fixture(); f.start('a'); f.end(); releaseCompletions();
  assert.equal(deferCompletion(scope,slot,entry),false,'Closing native ACP loops releases residual identities');
  f.state.close();
}
console.log('Kimi exact completion gate contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_native_completion_delivery_is_durable_before_prompt_settlement(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {ToolSettlement,queueCompletion,nativeCompletion,releaseCompletions} = await import(process.argv[1]);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
for(const mode of ['native-first','receipt-first','receipt-rejected','flush-rejected','flush-pending','missing-native','wrong-native-identity']) {
  releaseCompletions();
  const driver={turnId:7}; const results=[],records=[],saved=[];
  const session={sessionId:'durable-session',driver,agent:{soduworkFlushHistory:async()=>{},stopTask:async()=>{}}};
  const state=new ToolSettlement(session,driver,{joinMs:15,stopMs:25});
  const event={turnId:7,toolCallId:'a'};
  state.start(event); state.update({...event,taskId:'task-a',detached:true});
  state.end({turnId:7,reason:'completed'},value=>{results.push(value);driver.settled=true;},
    error=>{results.push({error});driver.settled=true;});
  let resolveFlush,rejectFlush;
  const flush=new Promise((resolve,reject)=>{resolveFlush=resolve;rejectFlush=reject;});
  const scope={sessionId:session.sessionId,agentId:'main',persist:identity=>{saved.push(identity);return flush;}};
  const entry={message:{role:'user',content:[]},meta:{source:'async-tool',toolCallId:'a',
    origin:{kind:'task',taskId:'task-a',status:'completed',notificationId:'task:task-a:completed'}}};
  const ended={type:'tool.async_ended',taskId:'task-a',toolCallId:'a',entry};
  if(mode==='receipt-first') state.result(event,true);
  // Be robust even if a future pinned interface delivers the real async event
  // synchronously before the actor reaches its completion queue operation.
  if(mode==='native-first') nativeCompletion(scope,ended);
  const actor={soduworkCompletionScope:scope,record:e=>records.push(e)};
  assert.equal(queueCompletion(actor,{turnId:7,step:1,detached:true,toolCall:{id:'a'},handler:{taskId:'task-a'}},entry),false);
  assert.equal(records.length,1); assert.equal(records[0].entry,entry);
  if(mode!=='missing-native' && mode!=='native-first') nativeCompletion(scope,
    mode==='wrong-native-identity'?{...ended,taskId:'other-task'}:ended);
  nativeCompletion(scope,records[0]);
  await tick();
  if(mode!=='receipt-first') {
    assert.equal(saved.length,0,'No delivery acknowledgement precedes the real ACP write');
    state.result(event,mode!=='receipt-rejected');
  }
  await tick();
  if(mode==='receipt-rejected') {
    assert.equal(saved.length,0,'A failed ACP write cannot acknowledge native delivery');
    assert.match(results[0].error,/cleanup could not be verified/);state.close();continue;
  }
  assert.equal(results.length,0,'A pending/missing native durability barrier cannot settle the prompt');
  if(['missing-native','wrong-native-identity'].includes(mode)) {
    assert.equal(saved.length,0,'A different or missing native terminal identity cannot acknowledge delivery');
    await new Promise(resolve=>setTimeout(resolve,65));
    assert.match(results[0].error,/cleanup could not be verified/);
  } else {
    assert.deepEqual(saved,[{taskId:'task-a',status:'completed',notificationId:'task:task-a:completed',toolCallId:'a'}]);
    if(mode==='flush-pending') {
      await new Promise(resolve=>setTimeout(resolve,65));
      assert.match(results[0].error,/cleanup could not be verified/,'A hung native flush uses the original cleanup budget');
      state.close();continue;
    }
    if(mode==='flush-rejected') rejectFlush(Error('PRIVATE_FLUSH_FAILURE'));
    else resolveFlush();
    await tick();
    if(mode==='flush-rejected') assert.match(results[0].error,/cleanup could not be verified/);
    else assert.equal(results[0].reason,'completed');
  }
  state.close();
}
releaseCompletions();
console.log('Kimi native completion durability contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_native_durable_evidence_and_both_flush_stages_are_required(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {persistNativeCompletion} = await import(process.argv[1]);
const identity={taskId:'task-a',toolCallId:'call-a',status:'killed',notificationId:'task:task-a:killed'};
for(const mode of ['success','first-flush-failed','ack-flush-failed','missing-terminal','wrong-call','wrong-status','wrong-origin','wrong-notification']) {
  const order=[],written=[];
  const terminal={type:'task.terminated',agentId:'main',info:{kind:'process',taskId:'task-a',status:'killed',parentToolCallId:'call-a'}};
  const context={type:'context.append_message',agentId:'main',message:{origin:{kind:'task',taskId:'task-a',status:'killed',notificationId:'task:task-a:killed'}}};
  const records=mode==='missing-terminal'?[context]:[terminal,context];
  if(mode==='wrong-call') terminal.info.parentToolCallId='other-call';
  if(mode==='wrong-status') terminal.info.status='completed';
  if(mode==='wrong-origin') context.message.origin.taskId='other-task';
  let flushes=0;
  const service={scopeContext:{agentId:'main'},journal:{
    settled:async()=>order.push('settled'),write:record=>{order.push('ack');written.push(record);}},wire:{
    flush:async()=>{flushes++;order.push('flush-'+flushes);
      if(mode==='first-flush-failed'&&flushes===1 || mode==='ack-flush-failed'&&flushes===2)throw Error('disk failed');},
    readRestoreChains:async()=>{order.push('read');return {journal:records};}}};
  const result=persistNativeCompletion(service,mode==='wrong-notification'?{...identity,notificationId:'other'}:identity);
  if(mode==='success') {
    await result;
    assert.deepEqual(order,['settled','flush-1','read','ack','flush-2']);
    assert.deepEqual(written,[{type:'task.waitDelivered',agentId:'main',keys:['task-a\\0killed\\0task:task-a:killed']}]);
  } else {
    await assert.rejects(result);
    assert.equal(written.length,mode==='ack-flush-failed'?1:0,'No acknowledgement precedes verified native terminal evidence');
    if(mode==='first-flush-failed') assert.deepEqual(order,['settled','flush-1']);
    if(mode==='ack-flush-failed') assert.deepEqual(order,['settled','flush-1','read','ack','flush-2']);
  }
}
console.log('Kimi native evidence and flush-stage contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_queued_acp_launch_waits_for_its_one_exact_prompt_and_cancels_only_that_prompt(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {queueAcpLaunch,cancelAcpLaunch,newAcpPromptId} = await import(process.argv[1]);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function controlled(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function fixture() {
  const submitted=[],cancelled=[],handles=new Map();
  const loop={
    submit:entry=>{
      const id=entry.meta.promptId,launch=controlled();
      submitted.push(entry); handles.set(id,{state:'pending',launched:launch.promise,launch}); return {id};
    },
    promptHandle:id=>handles.get(id),
    launchResult:async id=>{
      const turn=await handles.get(id).launched;
      if(turn===undefined)return undefined;
      await turn.ready;return {turn_id:turn.id};
    },
    cancel:target=>{
      assert.deepEqual(Object.keys(target),['promptId']);cancelled.push(target);
      const h=handles.get(target.promptId);assert.ok(h,'Only an admitted owned prompt can be cancelled');
      if(h.state==='pending'){h.state='cancelled';h.launch.resolve(undefined);}
    },
  };
  const launch=(id,turnId,ready=Promise.resolve())=>{
    const h=handles.get(id);h.state='running';h.launch.resolve({id:turnId,ready});
  };
  return {loop,submitted,cancelled,handles,launch};
}
const payload=id=>({soduworkAcpLaunch:true,promptId:id,input:[{type:'text',text:'one explicit user message'}]});
assert.notEqual(newAcpPromptId(),newAcpPromptId());
{
  const f=fixture();let settled=false;
  const result=queueAcpLaunch(f.loop,payload('own-user'),async()=>{},{timeoutMs:200}).then(x=>{settled=true;return x;});
  await tick();assert.equal(f.submitted.length,1);
  // An independently restored notification never supplies our launch identity.
  await tick();assert.equal(settled,false);
  f.launch('own-user',42);assert.deepEqual(await result,{turn_id:42});
  assert.equal(f.submitted.length,1);assert.deepEqual(f.cancelled,[]);
  cancelAcpLaunch(f.loop,'other-notification');assert.deepEqual(f.cancelled,[]);
}
{
  const f=fixture(),meta=controlled();
  const result=queueAcpLaunch(f.loop,payload('before-metadata'),()=>meta.promise,{timeoutMs:200});
  cancelAcpLaunch(f.loop,'before-metadata');meta.resolve();
  assert.equal(await result,undefined);assert.deepEqual(f.submitted,[]);assert.deepEqual(f.cancelled,[]);
}
{
  const f=fixture();
  const result=queueAcpLaunch(f.loop,payload('queued-cancel'),async()=>{},{timeoutMs:200});
  await tick();cancelAcpLaunch(f.loop,'queued-cancel');
  assert.equal(await result,undefined);
  assert.deepEqual(f.cancelled,[{promptId:'queued-cancel'}]);assert.equal(f.submitted.length,1);
}
{
  const f=fixture(),meta=controlled();
  await assert.rejects(queueAcpLaunch(f.loop,payload('metadata-timeout'),()=>meta.promise,{timeoutMs:15}),/startup was not confirmed/);
  meta.resolve();await tick();assert.deepEqual(f.submitted,[]);assert.deepEqual(f.cancelled,[]);
}
{
  const f=fixture();
  await assert.rejects(queueAcpLaunch(f.loop,payload('queue-timeout'),async()=>{},{timeoutMs:15}),/startup was not confirmed/);
  assert.deepEqual(f.cancelled,[{promptId:'queue-timeout'}]);assert.equal(f.submitted.length,1);
}
{
  const f=fixture(),ready=controlled();let settled=false;
  const result=queueAcpLaunch(f.loop,payload('launch-before-ready'),async()=>{},{timeoutMs:15}).then(x=>{settled=true;return x;});
  await tick();f.launch('launch-before-ready',43,ready.promise);
  await new Promise(resolve=>setTimeout(resolve,35));
  assert.equal(settled,false);assert.deepEqual(f.cancelled,[],'Startup deadline ends at the exact launch, not native readiness');
  cancelAcpLaunch(f.loop,'launch-before-ready');
  assert.deepEqual(f.cancelled,[{promptId:'launch-before-ready'}],'Launch/cancel race still addresses only the owned prompt');
  ready.resolve();assert.deepEqual(await result,{turn_id:43});
}
{
  const f=fixture();
  await assert.rejects(queueAcpLaunch(f.loop,{...payload('bad'),soduworkAcpLaunch:false},async()=>{}),/identity is invalid/);
  assert.deepEqual(f.submitted,[]);
}
console.log('Kimi exact queued prompt contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_own_prompt_flush_is_required_and_has_the_existing_cleanup_deadline(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        loader = Path(kimi_runtime.__file__).with_name("kimi_acp_outcome.mjs")
        script = """
import assert from 'node:assert/strict';
const {ToolSettlement,flushOwnHistory} = await import(process.argv[1]);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
for(const mode of ['success','flush-failed','missing-prompt','wrong-turn','wrong-prompt','missing-context']) {
  const records=[{type:'turn.prompt',agentId:'main',turnId:7,promptId:'own-user',origin:{kind:'user'}},
    {type:'context.append_message',agentId:'main',message:{id:'own-user',origin:{kind:'user'}}}];
  if(mode==='missing-prompt')records.shift();
  if(mode==='wrong-turn')records[0].turnId=8;
  if(mode==='wrong-prompt')records[0].promptId='other-user';
  if(mode==='missing-context')records.pop();
  const service={scopeContext:{agentId:'main'},journal:{settled:async()=>{}},wire:{
    flush:async()=>{if(mode==='flush-failed')throw Error('disk failure');},readRestoreChains:async()=>({journal:records})}};
  const result=flushOwnHistory(service,7,'own-user');
  if(mode==='success')await result;else await assert.rejects(result);
}
for(const mode of ['delayed','missing-interface','rejected','pending']) {
  const driver={turnId:7,soduworkPromptId:'own-user'},results=[];
  let resolveFlush;
  const flush=new Promise(resolve=>resolveFlush=resolve);
  const agent={soduworkFlushHistory:input=>{
    assert.deepEqual(input,{turnId:7,promptId:'own-user'});
    return mode==='rejected'?Promise.reject(Error('PRIVATE_FLUSH_DETAIL')):flush;
  }};
  if(mode==='missing-interface')delete agent.soduworkFlushHistory;
  const state=new ToolSettlement({driver,agent},driver,{joinMs:12,stopMs:20});
  state.end({turnId:7,reason:'completed'},result=>{results.push(result);driver.settled=true;},
    error=>{results.push({error});driver.settled=true;});
  if(mode==='delayed') {
    await tick();assert.deepEqual(results,[],'Prompt completion waits for native own-history durability');
    resolveFlush();await tick();assert.equal(results[0].reason,'completed');
  } else {
    await new Promise(resolve=>setTimeout(resolve,55));
    assert.match(results[0].error,/cleanup could not be verified/);
    assert.ok(!results[0].error.includes('PRIVATE'));
  }
  state.close();
}
console.log('Kimi own prompt durability contracts passed');
"""
        result = subprocess.run(
            [node, "--input-type=module", "-e", script, loader.as_uri()],
            text=True, capture_output=True, timeout=15, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_preload_is_consumed_before_any_tool_process(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is unavailable")
        with tempfile.TemporaryDirectory(prefix="kimi loader space ") as root:
            copied = Path(root) / "kimi_acp_outcome.mjs"
            shutil.copyfile(Path(kimi_runtime.__file__).with_name(copied.name), copied)
            env = {
                "PATH": os.defpath,
                "SODUWORK_KIMI_ACP_OUTCOME": "1",
                "NODE_OPTIONS": "--import=" + copied.as_uri(),
            }
            if os.name == "nt":
                # Node's Windows crypto initialization needs the system directory.
                env["SystemRoot"] = os.environ["SystemRoot"]
            script = "console.log(JSON.stringify({flag:process.env.SODUWORK_KIMI_ACP_OUTCOME, options:process.env.NODE_OPTIONS}))"
            result = subprocess.run(
                [node, "-e", script],
                env=env,
                text=True,
                capture_output=True,
                timeout=15,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {})


if __name__ == "__main__":
    unittest.main()
