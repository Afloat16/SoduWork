'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mobile = path.resolve(__dirname, '..');
const client = path.resolve(mobile, '../client');
const scripts = ['plugin-ui-host.js', 'schedule-timing.js', 'work-automation-bindings.js',
  'work-automation-card-state.js', 'work-automation-view.js', 'work-automation-sheet.js'];
const styles = ['plugin-ui-host.css', 'work-automation-sheet.css'];
function buildSharedAutomation(target = path.join(mobile, 'build/web/shared-automation')) {
  if (!path.resolve(target).startsWith(path.join(mobile, 'build') + path.sep)) throw Error('Output must stay in mobile/build');
  fs.mkdirSync(path.join(target, 'pc'), {recursive: true});
  const sources = [];
  for (const name of [...scripts, ...styles]) {
    const file = path.join(client, 'components/panels', name);
    if (fs.lstatSync(file).isSymbolicLink()) throw Error('Unexpected desktop symlink');
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(path.join(target, 'pc', name), bytes);
    sources.push({path:'client/components/panels/' + name, sha256:crypto.createHash('sha256').update(bytes).digest('hex')});
  }
  for (const name of ['bridge.js','entry.js','mobile.css']) fs.copyFileSync(path.join(mobile,'shared-automation',name),path.join(target,name));
  for (const name of ['action-theme.css','form-select.js','form-select.css','automation-form.js','automation-form.css']) fs.copyFileSync(path.join(mobile,'shared-conversation',name),path.join(target,name));
  fs.writeFileSync(path.join(target,'sources.json'),JSON.stringify({sources},null,2));
  fs.writeFileSync(path.join(target,'index.html'),'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>SoduWork · 新建自动化</title>'+styles.map(n=>'<link rel="stylesheet" href="pc/'+n+'">').join('')+'<link rel="stylesheet" href="mobile.css"><link rel="stylesheet" href="action-theme.css"><link rel="stylesheet" href="form-select.css"><link rel="stylesheet" href="automation-form.css"></head><body><main><section id="intro"><h1>把重复工作交给 SoduWork</h1><p>说清楚要做什么、什么时候做，再确认执行计划。</p></section><section id="conversation" aria-label="自动化草稿"></section><p id="notice" role="status"></p></main><form id="composer"><label for="instruction" class="sr-only">描述自动化或补充要求</label><textarea id="instruction" placeholder="例如：每天上午9点，整理昨日工作进展" rows="2" maxlength="50000"></textarea><div class="composer-actions"><select id="model" aria-label="整理草稿使用的模型"><option value="">默认模型</option></select><button type="submit" id="send">整理计划</button></div></form><script src="bridge.js"></script>'+scripts.map(n=>'<script src="pc/'+n+'"></script>').join('')+'<script src="form-select.js"></script><script src="automation-form.js"></script><script src="entry.js"></script></body></html>');
  return {files:sources.length,target};
}
if(require.main===module) console.log(JSON.stringify(buildSharedAutomation()));
module.exports={buildSharedAutomation,scripts,styles};
