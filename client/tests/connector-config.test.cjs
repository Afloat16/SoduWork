'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {parse,status}=require('../components/panels/connector-config.js');
test('quick configuration preserves credential headers and restrictive tools/timeouts',()=>{
 const [x]=parse(JSON.stringify({mcpServers:{service:{url:'https://example.com/mcp',headers:{Authorization:'Bearer secret'},enabled_tools:['read'],disabled_tools:['send'],startup_timeout_sec:30,tool_timeout_sec:100}}}));
 assert.deepEqual(x.enabledTools,['read']);assert.deepEqual(x.disabledTools,['send']);assert.equal(x.headers.Authorization,'Bearer secret');assert.equal(x.startupTimeoutSeconds,30);assert.equal(x.toolTimeoutSeconds,100);
});
test('multiple connections are returned for explicit selection, never silently discarded',()=>{
 const rows=parse(JSON.stringify({mcpServers:{a:{url:'https://a.example/mcp'},b:{url:'https://b.example/mcp'}}}));assert.equal(rows.length,2);assert.deepEqual(rows.map(x=>x.name),['a','b']);
});
test('unsupported permissions and conflicting aliases fail instead of widening access',()=>{
 for(const row of [{allowedTools:['read']},{enabledTools:['read'],enabled_tools:['write']},{enabledTools:['*']},{startup_timeout_sec:0},{enabledTools:['read'],disabled_tools:['read']},{env:{TOKEN:'secret'}}])
 assert.throws(()=>parse(JSON.stringify({url:'https://example.com/mcp',...row})));
});
test('tool listing is not represented as business authorization',()=>{
 assert.equal(status({ok:true,authenticationTested:false},true).state,'idle');assert.equal(status({ok:false,authenticationTested:false},true).state,'bad');assert.equal(status({ok:true,authenticationTested:true},true).state,'ok');
});

test('PEM clipboard input preserves line breaks without changing ordinary tokens',()=>{
 const {credentialPaste}=require('../components/panels/connector-config.js');
 const pem='-----BEGIN PRIVATE KEY-----\r\nabc+/123=\r\n-----END PRIVATE KEY-----\r\n';
 assert.equal(credentialPaste('GCP_PRIVATE_KEY',pem),'-----BEGIN PRIVATE KEY-----\\nabc+/123=\\n-----END PRIVATE KEY-----');
 assert.equal(credentialPaste('TLS_CA_PEM','-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----'),'-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----');
 assert.equal(credentialPaste('TOKEN',pem),null);assert.equal(credentialPaste('GCP_PRIVATE_KEY','ordinary-value'),null);
});

const config = require('../components/panels/connector-config.js');
function reviewed(id) {
  const provider = require('../../skills/mcp-tools/connectors/providers/' + id + '.json');
  return {
    key: 'connector-' + id, configurable: true, trust: 'reviewed',
    template: { type: 'stdio', command: 'soduwork-connector', args: [id] },
    category:provider.category, runtimeKind:provider.runtimeKind, connectionFields:provider.fields, setup:provider.setup,
  };
}
test('reviewed setup and the generated fallback agree, without exposing mutable defaults', () => {
  const catalog = require('../../skills/mcp-studio/references/connectors.json');
  let compatible = 0;
  for (const {id,setup} of catalog.filter(item => item.setup)) {
    const template = reviewed(id);
    assert.deepEqual(config.setup(template), setup, id);
    if (!config.setup({key:template.key})?.kind) continue;
    compatible++;
    const legacy = {...template, setup:undefined};
    const resolved = config.setup(legacy);
    assert.deepEqual(resolved, setup, id);
    if (resolved.tls) resolved.tls.key = 'OTHER';
    if (resolved.auth) resolved.auth.mode = 'other';
    if (resolved.schemes) resolved.schemes.pop();
    assert.deepEqual(config.setup(legacy), setup, id);
  }
  assert.equal(compatible,8);
});
test('only unversioned and v1 setup data can configure a reviewed connector', () => {
  const template = reviewed('postgres');
  const version = schemaVersion => config.setup({...template, setup:{...template.setup, schemaVersion}});
  assert.deepEqual(version(1), {...template.setup, schemaVersion:1});
  for (const invalid of [0, 2, -1, 1.5, '1', true, null]) assert.equal(version(invalid), null);
  assert.equal(config.setup({...template, key:'connector-invalid/key'}), null);
  assert.equal(config.setup({...template, apiDefinition:{}}), null);
  assert.deepEqual(config.setup(template), template.setup);
});
test('new database providers require an explicit matching setup and runtime', () => {
  const template = {...reviewed('postgres'),key:'connector-demo',runtimeKind:'demo',
    template:{command:'soduwork-connector',args:['demo']}};
  assert.equal(config.setup(template).kind,'database');
  for (const change of [{setup:undefined},{runtimeKind:'other'},{category:'其他'},{setup:{kind:'service'}}]) {
    assert.equal(config.setup({...template,...change}),null);
  }
  assert.deepEqual(config.setup({...template,setup:undefined,category:'其他'}),{});
});
test('reject invalid roles, command substitution, privilege switches and secret fields before setup', () => {
  const template = reviewed('postgres');
  const resolve = overrides => config.setup({...template,...overrides});
  const setup = template.setup;
  for (const change of [
    {kind:'service'}, {host:'PG_PASSWORD'}, {port:'PG_HOST'}, {user:'READ_TABLES'}, {database:'VERIFY_TABLE'},
    {user:'PG_INSERT_TABLES'}, {tls:{mode:'disable',key:'ALLOW_WRITES'}},
    {tls:{...setup.tls,key:'PG_USER'}}, {tls:{...setup.tls,ca:'PG_PASSWORD'}},
    {auth:{mode:'required',password:'PG_USER'}}, {auth:{mode:'unknown'}},
    {schemes:['postgres','postgres']}, {schemes:['postgres|http']}, {customScript:'untrusted'},
  ]) {
    assert.equal(resolve({setup:{...setup,...change},connectionFields:[...template.connectionFields,
      {key:'ALLOW_WRITES',type:'boolean',secret:false}]}), null);
  }
  assert.equal(resolve({setup:{...setup,user:'PG_API_KEY'},connectionFields:[...template.connectionFields,
    {key:'PG_API_KEY',secret:false}]}), null);
  for (const change of [{trust:'user'}, {providerId:'other'}, {template:undefined},
    {template:{command:'soduwork-connector',args:['other']}},{template:{command:'npx',args:['postgres']}}]) {
    assert.equal(resolve(change), null);
  }
  assert.deepEqual(resolve({key:'api:custom',apiDefinition:{}}), {});
  const localOnly = reviewed('s3');
  assert.equal(config.setup({...localOnly,setup:{...localOnly.setup,tls:{...localOnly.setup.tls,localOnly:false}}}), null);
});
test('scheme switching checks both protocols and preserves explicit ports and all unrelated fields', () => {
  const template = reviewed('clickhouse');
  const setup = config.setup(template);
  const env = {CH_URL:'https://db.invalid:443',CH_PASSWORD:'masked',ALLOW_WRITES:'false'};
  assert.deepEqual(config.withTls(setup,env,false), {...env,CH_URL:'http://db.invalid:443'});
  assert.equal(env.CH_URL,'https://db.invalid:443');
  assert.equal(config.canChangeTls(setup,env,{pattern:'^https://'}),false);
  for (const url of ['https://user@db.invalid','https://db.invalid/path','https://db.invalid?query',
    'https://db.invalid#fragment','https://db.invalid:0','https://db.invalid:65536','ssh://db.invalid']) {
    const raw = {CH_URL:url};
    assert.equal(config.canChangeTls(setup,raw),false);
    assert.deepEqual(config.withTls(setup,raw,false),raw);
  }
  const s3 = config.setup(reviewed('s3'));
  for (const host of ['localhost.invalid','localhost@db.invalid','127.1','db.invalid']) {
    const raw = {S3_ENDPOINT:'https://' + host};
    assert.equal(config.canChangeTls(s3,raw),false);
    assert.deepEqual(config.withTls(s3,raw,false),raw);
  }
});
test('legacy templates may omit optional TLS capabilities but never silently enable plaintext', () => {
  const template = reviewed('postgres');
  const fields = template.connectionFields.filter(field => !['LOCAL_TLS','TLS_CA_PEM'].includes(field.key));
  assert.equal(config.setup({...template, connectionFields:fields}),null);
  const plan = config.setup({...template, setup:undefined, connectionFields:fields});
  assert.equal(plan.tls.ca,undefined);
  assert.equal(plan.tls.local,undefined);
  const env = config.withTls(plan,{PG_HOST:'localhost'},true);
  assert.equal(config.tlsEnabled(plan,env),false);
  assert.equal(config.tlsEnabled(plan,{...env,PG_HOST:'db.invalid'}),true);
});
