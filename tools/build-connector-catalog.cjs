'use strict';
// Deterministic, credential-free authoring resources derived from reviewed definitions.
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),dir=path.join(root,'skills/mcp-tools/connectors/providers');
const providers=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).sort().map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')));
const catalog=providers.map(d=>({id:d.id,name:d.name,description:d.description,category:d.category,setup:d.setup,
 fields:[...d.fields,...(d.tools.some(t=>!t.readOnly)?[{key:'ALLOW_WRITES',label:'允许写入操作',type:'boolean',secret:false,required:false,default:'false'}]:[])],
 tools:d.tools.map(t=>({name:t.name,readOnly:t.readOnly,description:t.description})),officialDocs:[...(d.authDocs||[]),...d.officialDocs],limitations:d.limitations}));
const output='[\n'+catalog.map(d=>JSON.stringify(d)).join(',\n')+'\n]\n';
const destination=path.join(root,'skills/mcp-studio/references/connectors.json');
const configFile = path.join(root, 'client/core/connector-setup.js');
const config = require(configFile);
// Only these providers shipped before Hub templates carried setup declarations.
// New providers must supply their own metadata through the catalog.
const legacyIds = new Set(['postgres','mysql','mongodb','redis','sqlite','clickhouse','elasticsearch','s3']);
const legacyRows = [];
for (const { id, category, runtimeKind, setup, fields } of providers) {
  const database = category === '数据库';
  if (database !== (setup?.kind === 'database') || (database && runtimeKind !== id))
    throw Error('Inconsistent database setup: ' + id);
  if (setup === undefined && !legacyIds.has(id)) continue;
  const template = { key:'connector-' + id, template:{ command:'soduwork-connector', args:[id] },
    category, runtimeKind, connectionFields:fields, setup };
  if (!setup || !config.setup(template)?.kind) throw Error('Invalid connector setup: ' + id);
  if (legacyIds.has(id)) legacyRows.push('    ' + JSON.stringify(id) + ': ' + JSON.stringify(setup));
}
const source = fs.readFileSync(configFile, 'utf8');
const block = /^  const legacySetups = \{\r?\n(?:    .*\r?\n)*  \};$/m;
if (!block.test(source)) throw Error('Missing generated connector setup block');
const newline = source.includes('\r\n') ? '\r\n' : '\n';
const fallback = ['  const legacySetups = {', legacyRows.join(',' + newline), '  };'].join(newline);
// Only local, reviewed manifests may opt into an existing login adapter.
const logins = [];
for (const {id, accountLogin: login, fields, auth} of providers) {
  if (login === undefined) continue;
  if (!login || Object.keys(login).sort().join() !== 'family,pinned,scopes' ||
      !['google', 'microsoft', 'linear'].includes(login.family) || typeof login.pinned !== 'boolean' ||
      !Array.isArray(login.scopes) || !login.scopes.length || new Set(login.scopes).size !== login.scopes.length ||
      login.scopes.some(s => typeof s !== 'string' || !/^[!-~]{1,256}$/.test(s)) ||
      !fields.some(field => field.key === auth?.tokenKey && field.secret === true))
    throw Error('Invalid connector account login: ' + id);
  logins.push('    ' + JSON.stringify(id) + ': ' + JSON.stringify({...login, tokenField: auth.tokenKey}));
}
const profiles = /^  const loginProfiles = \{\r?\n(?:    .*\r?\n)*  \};$/m;
if (!profiles.test(source)) throw Error('Missing generated login profiles');
const client = source.replace(block, () => fallback).replace(profiles,
  () => ['  const loginProfiles = {', logins.join(',' + newline), '  };'].join(newline));
if (process.argv.includes('--check')) {
  if (fs.readFileSync(destination,'utf8') !== output || source !== client)
    throw Error('Connector catalog is stale. Run node tools/build-connector-catalog.cjs');
} else {
  fs.writeFileSync(destination, output);
  if (source !== client) fs.writeFileSync(configFile, client);
}
console.log(JSON.stringify({providers:providers.length,tools:providers.reduce((n,d)=>n+d.tools.length,0),credentialsIncluded:false}));
