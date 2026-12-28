'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createProcessHost } = require('../main/agent-runtime/process-host');
const { createHostAuth } = require('../main/agent-runtime/process-auth');
const access = require('../main/access-control/policy');

test('an ordinary Pi turn manages the selected Runner through the production worker RPC and replies with its result', {timeout:90000}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-setup-worker-'));
  const cwd = path.join(root, 'workspace');
  await fs.mkdir(cwd);
  const app = {isPackaged:false, getAppPath:() => path.resolve(__dirname, '..'),
    getPath:key => key === 'exe' ? process.execPath : path.join(root, key)};
  const second = 'runner-b', selected = 'runner-a', agentKey = 'codebuddy';
  const target = {runnerId:selected, agentKey};
  const actions = ['inspect','install'];
  const toolName = 'soduwork_agent_setup';
  const final = 'The requested agent is installed on Runner A. Sign in before testing.';
  const mutations = [], modelReads = [], requests = [];
  let installed = false, readOnly = false, reads = 0;
  const server = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push([req.method,url.pathname]);
    const json = (value, code = 200) => {
      res.writeHead(code, {'content-type':'application/json'}); res.end(JSON.stringify(value));
    };
    if (url.pathname === '/api/v1/ai-proxy/config') return json({ok:true, key:'test-model-ticket', model:'worker-fixture'});
    if (url.pathname === '/api/v1/agent-setup') {
      const machines = [selected,second].map(runnerId => ({runnerId, scope:'bound-runner', execution:'runner', online:true,
        canManage:runnerId === selected, agents:[{key:agentKey, installed:runnerId === selected && installed,
          state:runnerId === selected && installed ? 'ready' : 'missing', installer:'npm'}]}));
      return json({machines:machines.filter(machine => !url.searchParams.get('runnerId') || machine.runnerId === url.searchParams.get('runnerId'))});
    }
    if (url.pathname === '/api/v1/agent-setup/install') {
      mutations.push(body); return json({jobId:'runner|' + selected + '|job1'});
    }
    if (decodeURIComponent(url.pathname) === '/api/v1/agent-setup/job/runner|' + selected + '|job1') {
      if (++reads === 1) return json({id:'job1', key:agentKey, action:'install', state:'running',
        phase:'verify', elapsedSeconds:5, idleSeconds:0});
      installed = true; return json({id:'job1',key:agentKey,action:'install',state:'done',ok:true});
    }
    if (!url.pathname.endsWith('/chat/completions')) return json({detail:'Unused fixture endpoint'},404);
    const results = body.messages.filter(message => message.role === 'tool' || message.role === 'toolResult');
    const tools = (body.tools || []).map(tool => tool.function?.name);
    modelReads.push({tools,results,readOnly});
    const step = readOnly ? '' : actions[results.length];
    const delta = step ? {role:'assistant', tool_calls:[{index:0, id:'call-' + step, type:'function',
      function:{name:toolName,arguments:JSON.stringify({action:step,...target})}}]}
      : {role:'assistant', content:readOnly ? 'This conversation is read-only.' : final};
    res.writeHead(200, {'content-type':'text/event-stream'});
    for (const choice of [{delta,finish_reason:null},{delta:{},finish_reason:step ? 'tool_calls' : 'stop'}])
      res.write('data: ' + JSON.stringify({id:'worker-fixture', object:'chat.completion.chunk', model:'worker-fixture',
        choices:[{index:0,...choice}]}) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const now = Math.floor(Date.now()/1000);
  const claims = {typ:'device', uid:'test-user', cid:'test-device', iat:now-1, exp:now+3600};
  const identity = {hub:'http://127.0.0.1:' + server.address().port, clientId:claims.cid,
    session:Buffer.from(JSON.stringify(claims)).toString('base64url') + '.' + '0'.repeat(64)};
  const host = createProcessHost(app, {identityOf:async () => identity,
    authFactory:args => createHostAuth({...args, deviceAuth:{ensureSession:async () => identity.session}})});
  t.after(async () => {
    await host.stop();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  });
  async function chat(ref, mode, prompt) {
    const opened = await host.call('open', [{app,identity,cwd,ref,modelName:'worker-fixture',accessPolicy:access.create(mode,cwd)}]);
    assert.equal(opened.ok,true,opened.reason);
    const sent = opened.session.send(prompt, []);
    if (mode === 'standard') {
      const deadline = Date.now() + 15000;
      let pending;
      while (!(pending = opened.session.snapshot().pendingPermissions?.[0]) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(pending, 'standard mode requests approval for the managed install');
      assert.equal(mutations.length,0);
      const decision = await opened.session.answerUi({...pending, decision:'once'});
      assert.equal(decision.ok,true,decision.reason);
    }
    await sent;
    return opened.session;
  }
  const session = await chat('agent-setup-normal','standard','Inspect CodeBuddy on Runner A, install it there, and check the job.');
  assert.equal(modelReads.length,3);
  assert.equal(reads,2);
  assert.ok(modelReads.every(value => value.tools.includes(toolName)));
  assert.deepEqual(mutations,[{runnerId:selected,key:agentKey,action:'install'}]);
  assert.ok(requests.some(([,route]) => decodeURIComponent(route).endsWith('/runner|' + selected + '|job1')));
  function latestResult(read) {
    const content = read.results.at(-1).content;
    return JSON.parse(typeof content === 'string' ? content : content.find(block => block.type === 'text').text);
  }
  const plan = latestResult(modelReads[1]);
  assert.equal(plan.state,'inspected');
  assert.equal(plan.installed,false);
  assert.equal(plan.next,'install');
  const outcome = latestResult(modelReads[2]);
  assert.equal(outcome.state,'done');
  assert.equal(outcome.operation,'install');
  assert.equal(outcome.ok,true);
  assert.ok(JSON.stringify(session.snapshot().messages).includes(final));
  readOnly = true;
  await chat('agent-setup-readonly','readonly','Can this read-only session install the agent?');
  assert.equal(modelReads.at(-1).tools.includes(toolName),false);
  assert.equal(mutations.length,1);
});
