const test=require('node:test'),assert=require('node:assert/strict');
const links=require('../components/panels/chat-output-links');
const files=[{artifactId:'local:report',name:'report.html',relative:'report.html'},
  {artifactId:'local:cn',name:'汇报 方案.pdf',relative:'交付/汇报 方案.pdf'}];

test('deleted verification images cannot reappear as inline previews from a stale mention',()=>{
  const shown = new Set();
  assert.equal(links._claimInlineMedia({artifactId:'deleted-shot',name:'verify-shot1.png',deleted:true},shown),false);
  assert.equal(shown.size,0);
  assert.equal(links._claimInlineMedia({artifactId:'live-image',name:'artwork.png'},shown),true);
});
test('known filenames beat hostnames; drive paths and file URLs resolve without raw paths',()=>{
  for(const href of ['report.html','./report.html','file:///C:/work/report.html','C:\\work\\report.html','sandbox:/mnt/data/report.html'])
    assert.equal(links.fileTarget(href,files)?.artifactId,'local:report',href);
  assert.equal(links.fileTarget('file:///C:/work/'+encodeURIComponent('汇报 方案.pdf'),files)?.artifactId,'local:cn');
});
test('untrusted protocols and explicit external links never become local files',()=>{
  for(const href of ['https://example.com/report.html','//example.com/report.html','javascript:report.html','data:report.html','#report.html'])
    assert.equal(links.fileTarget(href,files),null);
});
test('ambiguous basenames never open a different task or directory',()=>{
  const rows=[{artifactId:'a',relative:'one/report.html',name:'report.html'},{artifactId:'b',relative:'two/report.html',name:'report.html'}];
  assert.equal(links.fileTarget('report.html',rows),null);
  assert.equal(links.fileTarget('two/report.html',rows)?.artifactId,'b');
});
test('requirement card click scope follows the attachment through materialization and rejects a misplaced row', () => {
  const remote = {artifactId: 'task-output:t:a', taskId: 't', attachmentId: 'a', relative: 'index.html'};
  const local = {artifactId: 'art-1', cloudTaskId: 't', remoteAttachmentId: 'b', relative: 'result.html'};
  const other = {artifactId: 'art-2', cloudTaskId: 'other', remoteAttachmentId: 'c', relative: 'index.html'};
  const free = {artifactId: 'art-3', relative: 'index.html'};
  function source(taskId, rowTask) {
    const owner = {dataset: {outputTask: taskId}}, row = {dataset: {outputTaskId: rowTask}};
    return {closest: selector => selector === '[data-output-task]' ? owner : selector === '.noutput-library-row' ? row : null};
  }
  assert.deepEqual(links.scoped(source('t', 't'), [remote, local, other, free]), [remote, local]);
  assert.deepEqual(links.scoped(source('', 't'), [local, other]), [local]);
  assert.deepEqual(links.scoped(source('t', 'other'), [local, other]), []);
  assert.deepEqual(links.scoped(source('t'), [other, free]), [free]);
});
test('an explicit screenshot evidence path never falls back to an unrelated same-name asset',()=>{
  const shot={artifactId:'shot',name:'homepage.png',relative:'.soduwork/evidence/homepage.png'};
  const asset={artifactId:'asset',name:'homepage.png',relative:'assets/homepage.png'};
  for(const target of ['.soduwork/evidence/homepage.png','C:/work/.soduwork/evidence/homepage.png','file:///C:/work/.soduwork/evidence/homepage.png']) {
    assert.equal(links.fileTarget(target,[asset]),null,target);
    assert.equal(links.fileTarget(target,[shot,asset]),shot,target);
  }
  assert.equal(links.fileTarget('homepage.png',[asset]),asset,'bare legacy filenames retain their existing lookup');
});
test('staged links require the receipt for the exact namespace and relative path', () => {
  const root = '.soduwork-drafts/20a6cb86-e678-4633-8a27-916226538839/';
  const file = { artifactId: 'version:one', name: '春天的短文.txt', relative: '写作/春天的短文.txt' };
  file.deliveryRelativePath = root + file.relative;
  for (const resolve of [links.fileTarget, links.workspaceFileTarget]) {
    assert.equal(resolve(file.deliveryRelativePath, [file]), file);
    for (const target of [root + file.name, root + '../' + file.relative, '/' + file.deliveryRelativePath, file.deliveryRelativePath.replace('20a6', '30a6')])
      assert.equal(resolve(target, [file]), null);
    assert.equal(resolve(file.deliveryRelativePath, [file, { ...file, artifactId: 'version:two' }]), null);
  }
});
test('Chinese filenames and word boundaries',()=>{
  assert.equal(links.mentions('生成 report.html 和 汇报 方案.pdf',files).length,2);
  assert.equal(links.mentions('other-report.html.bak',files).length,0);
});
test('Markdown anchors bind encoded and literal-percent paths to exactly one archived version', () => {
  const rows = ['文件/材 料.pdf', '文件/100%20份.txt', '文件/100 份.txt', '文件/预算%zz.txt'].map((relative, index) =>
    ({ relative, name: relative.split('/').pop(), artifactId: 'version:' + index, versionId: String(index + 1), primary: false }));
  rows.push({ relative: 'one/同 名.txt', name: '同 名.txt', artifactId: 'one' },
    { relative: 'two/同 名.txt', name: '同 名.txt', artifactId: 'two' });
  const cases = [
    [encodeURI(rows[0].relative), 0], [rows[1].relative, 2], [encodeURI(rows[1].relative), 1],
    [rows[3].relative, 3], [encodeURI(rows[3].relative), 3],
    ['sandbox:/mnt/data/' + encodeURIComponent(rows[0].name), 0, true],
    ['sandbox:/mnt/data/' + encodeURIComponent(rows[1].name), 1, true],
    ['sandbox:/mnt/data/' + encodeURIComponent(rows[4].name)],
    ['sandbox:/mnt/data/%2e%2e/' + encodeURIComponent(rows[0].name)],
    ['sandbox:/mnt/other/' + encodeURIComponent(rows[0].name)],
    ['%2e%2e%2f' + encodeURI(rows[0].relative)], ['%252e%252e%252f' + encodeURI(rows[0].relative)],
    ['https://outside.test/' + encodeURI(rows[0].relative)], ['%2f%2foutside.test%2f' + encodeURI(rows[0].relative)],
    ['file%3a%2f%2f%2f' + encodeURI(rows[0].relative)],
    ['file:///elsewhere/%252e%252e%252f' + encodeURI(rows[0].relative)],
  ];
  for (const row of rows)
    assert.equal(links.mentions(row.relative, rows)[0]?.file.artifactId, row.artifactId, 'literal prose: ' + row.relative);
  for (const strict of [false, true]) {
    const anchors = cases.map(([href]) => ({ textContent: '下载', getAttribute: key => key === 'href' ? href : null,
      closest: () => null, replaceWith(node) { this.resolved = node.dataset; } }));
    const document = { defaultView: { NodeFilter: {} }, createElement: () => ({ dataset: {} }),
      createTreeWalker: () => ({ nextNode: () => false }) };
    const root = { ownerDocument: document, querySelectorAll: selector => selector === '.ntext a,.nmd a' ? anchors : [] };
    links.linkify(root, rows, '', strict);
    for (const [index, [href, expected, legacy]] of cases.entries()) {
      const resolved = anchors[index].resolved;
      if (expected === undefined || (legacy && strict)) assert.equal(resolved, undefined, href);
      else assert.deepEqual(resolved, { openApp: rows[expected].artifactId, exactDestination: String(!legacy) }, href);
    }
  }
});
test('new tool receipts refresh intermediate files even when a custom writer fails', () => {
  const live = tools => ({ status: 'streaming', messages: [{role: 'user'}], tools });
  for (const [tool, expected] of [
    [{ name: 'Tool', toolKind: 'other', state: 'done' }, true],
    [{ name: '导出表格', state: 'done' }, true],
    [{ name: 'bash', state: 'error', isError: true }, true],
    [{ name: 'bash', state: 'running' }, false],
    [{ name: '读取目录', toolKind: 'read', state: 'done' }, false],
    [{ name: 'read_file', state: 'done' }, false],
  ]) {
    const row = { id: 'receipt', after: 0, ...tool }, event = { kind: 'changed', snapshot: live([row]) };
    assert.equal(links.liveFilesChanged(event, live([])), expected, row.name);
    assert.equal(links.liveFilesChanged(event, live([row])), false);
  }
});
test('encoded sandbox aliases match a single indexed literal filename', () => {
  const rows = [
    { artifactId: 'space', name: '100 ?.txt', relative: 'source/100 ?.txt' },
    { artifactId: 'percent', name: '100%20?.txt', relative: 'other/100%20?.txt' },
  ];
  const alias = name => 'sandbox:/mnt/data/' + encodeURIComponent(name);
  for (const row of rows) assert.equal(links.fileTarget(alias(row.name), rows), row);
  const ambiguous = [...rows, { ...rows[1], artifactId: 'duplicate', relative: 'another/100%20?.txt' }];
  assert.equal(links.fileTarget(alias(rows[1].name), ambiguous), null);
  assert.equal(links.fileTarget(alias('../' + rows[0].name), rows), null);
});
test('settled and controlled completion refresh without a streaming transition',()=>{
  assert(links.shouldRefresh({kind:'settled',snapshot:{status:'idle'}},{status:'idle'}));
  assert(links.shouldRefresh({kind:'delivery-sync',snapshot:{status:'idle'}},{status:'idle'}));
  assert(links.shouldRefresh({kind:'task-execution',snapshot:{execution:{taskExecutions:[{taskId:'t',runId:'r',status:'completed'}]}}},{status:'idle'}));
  assert(!links.shouldRefresh({kind:'snapshot',snapshot:{status:'idle'}},{status:'idle'}));
  const snapshot={execution:{taskExecutions:[{taskId:'t',runId:'r',status:'completed'}]}};
  assert(!links.shouldRefresh({kind:'task-execution',snapshot},snapshot));
});
test('an idle catch-up refreshes a newly completed reply once', () => {
  const user = { role: 'user', submissionId: 'instrument' };
  const reply = { role: 'assistant', done: true, blocks: [{ kind: 'text', text: 'Ready in harp.html' }] };
  const snapshot = { status: 'idle', messages: [user, reply] };
  const refresh = before => links.shouldRefresh({ kind: 'snapshot', snapshot }, before);
  assert.equal(refresh({ status: 'idle', messages: [user] }), true);
  assert.equal(refresh({ status: 'idle', messages: [user, { ...reply, done: false }] }), true);
  assert.equal(refresh(structuredClone(snapshot)), false);
});
test('a late file journal refreshes the open reply after an earlier idle scan', () => {
  const idle = { status: 'idle' };
  const journal = { files: [{ relative: '小女孩.png', status: 'created' }] };
  assert(links.shouldRefresh({ kind: 'file-changes', snapshot: { ...idle, fileChanges: journal } }, idle));
  assert(!links.shouldRefresh({ kind: 'file-changes', snapshot: { ...idle, fileChanges: { files: [] } } }, idle));
  assert(!links.shouldRefresh({ kind: 'snapshot', snapshot: { ...idle, fileChanges: journal } }, idle));
});
test('a live terminal event or catch-up snapshot can be the first receipt for a finished website', () => {
  const idle = { status: 'idle', messages: [{ role: 'assistant', text: 'index.html', done: true }] };
  const complete = { ...idle, fileChanges: { turnId: 'website', files: [{ path: 'index.html' }] } };
  for (const kind of ['turn-finished', 'snapshot']) {
    assert(links.shouldRefresh({ kind, snapshot: complete }, idle));
    assert(!links.shouldRefresh({ kind, snapshot: idle }, idle));
    assert(!links.shouldRefresh({ kind, snapshot: { ...complete, localReplica: true } }, idle));
  }
  assert(!links.shouldRefresh({ kind: 'snapshot', snapshot: complete }, structuredClone(complete)));
});
test('task files merge with local files; inputs and tickets stay out of rendered metadata',async()=>{
  const hub={listAttachments:async taskId=>[
    {id:'out',taskId,filename:'report.html',role:'output',size:0,url:'/attachments/out?ticket=private'},
    {id:'in',filename:'input.pdf',role:'input',url:'/attachments/in?ticket=private'}]};
  const result=await links.load({outputs:async()=>({ok:true,artifacts:files,cloudOutputs:[{
    taskId:'t',attachmentId:'out',relative:'report.html',size:0,artifactId:'local:report'}]})},'ref',['t','t'],[],hub);
  // The cloud output has already been materialized into the trusted local
  // artifact index, so it is merged with the local row and never retains the
  // remote task/download identity.
  assert.equal(result.length,2);assert.equal(result[0].cloudTaskId,'t');
  assert.equal(result[0].remoteMaterialized,true);
  assert(!JSON.stringify(result).includes('private'));assert(!JSON.stringify(result).includes('input.pdf'));
});
test('reopened requirement history keeps immutable uploads per submission and excludes unrelated task files', async () => {
  const row = (id, evidenceMeta) => ({ id, filename: 'index.html', role: 'output', size: 9, evidenceMeta });
  const shared = { conversationId: 'chat', identifier: 'send-one', category: 'primary' };
  const hub = { listAttachments: async () => [row('old-site', shared), row('new-site', { ...shared, identifier: 'retry-operation', submissionId: 'send-two' }),
    row('other-site', { ...shared, conversationId: 'other' }), row('legacy', {}),
    row('no-turn', { conversationId: 'chat' })] };
  const local = { artifactId: 'local-file', relative: 'index.html', size: 9 };
  const api = { outputs: async () => ({ artifacts: [local] }) };
  const options = { conversationId: 'chat', currentTurnId: 'send-two', historyOnly: true };
  const rows = await links.load(api, 'resume', ['task'], [], hub, options);
  assert.deepEqual(rows.map(file => file.attachmentId), [undefined, 'old-site', 'new-site']);
  assert.deepEqual(rows.slice(1).map(file => [file.publishedTurnId, file.changedInTurn]), [['send-one', false], ['send-two', true]]);
  assert.equal(local.taskId, undefined, 'same filename and size cannot substitute for a published attachment');
  for (const [turn, expected] of [['send-one', 'old-site'], ['send-two', 'new-site'], ['', undefined]]) {
    const source = { closest: selector => selector === '[data-output-task]' ? { dataset: { deliverySubmission: turn } } : null };
    assert.deepEqual(links.scoped(source, rows).filter(file => file.taskId).map(file => file.attachmentId), expected ? [expected] : []);
  }
  for (const status of [401, 403, 404]) {
    const unavailable = { listAttachments: async () => { throw Object.assign(Error('denied'), { status }); } };
    assert.deepEqual(await links.load(api, 'resume', ['task'], rows, unavailable, options), [local]);
  }
});
test('a bounded turn uses the host submission until a new user message starts', () => {
  const page = { history: { leadingUserSubmissionId: 'first' },
    messages: [{ role: 'assistant' }, { role: 'user' }, { role: 'assistant' }] };
  assert.deepEqual(links.deliveryTurns(page, []), ['first', '', '']);
});
test('remote validation screenshots stay evidence while declared output images remain deliverables',async()=>{
  const hub={listAttachments:async taskId=>[
    {id:'shot',taskId,filename:'homepage.png',role:'output',evidenceMeta:{kind:'deploy_screenshot',category:'evidence'}},
    {id:'image',taskId,filename:'final-chart.png',role:'output',evidenceMeta:{category:'primary'}},
    {id:'check',taskId,filename:'check.png',role:'verification',evidenceMeta:{kind:'deploy_screenshot'}}]};
  const rows=await links.load({outputs:async()=>({ok:true,artifacts:[]})},'ref',['t'],[],hub);
  const shot=rows.find(row=>row.attachmentId==='shot');
  const image=rows.find(row=>row.attachmentId==='image');
  const check=rows.find(row=>row.attachmentId==='check');
  assert.equal(shot.processEvidence,true);
  assert.equal(shot.primary,false);
  assert.equal(shot.category,'evidence');
  assert.equal(image.processEvidence,false);
  assert.equal(image.primary,true);
  assert.equal(check.processEvidence,true);
  assert.equal(check.primary,false);
});
test('synchronized attachments preserve a locally verified preview screenshot in both matching paths', async () => {
  const source = {artifactId: 'shot', relative: 'capture.png', name: 'capture.png',
    primary: false, processEvidence: true, size: 30};
  const hub = {listAttachments: async () => [{id: 'a', filename: source.name, role: 'output',
    size: source.size, evidenceMeta: {category: 'primary'}}]};
  for (const cloud of [false, true]) {
    const artifacts = [{...source}];
    const outputs = {ok: true, artifacts};
    if (cloud) outputs.cloudOutputs = [{taskId: 't', attachmentId: 'a', artifactId: 'shot',
      relative: source.relative, size: source.size}];
    const rows = await links.load({outputs: async () => outputs}, 'ref', ['t'], [], hub);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].processEvidence, true);
    assert.equal(rows[0].primary, false);
    assert.equal(links.fileTarget('capture.png', rows).artifactId, 'shot');
  }
});
test('legacy non-array output payloads are ignored without crashing the renderer',async()=>{
  const result=await links.load({outputs:async()=>({ok:true,artifacts:{length:1,files:[]},deliverables:{length:1}})},'r',[],[],null);
  assert.deepEqual(result,[]);
});
test('transient task index failure retains known outputs',async()=>{
  const row={taskId:'t',attachmentId:'a',name:'a.pdf'};
  assert.deepEqual(await links.load({outputs:async()=>({ok:true,artifacts:[]})},'r',['t'],[row],{listAttachments:async()=>{throw Error('offline')}}),[row]);
});
test('an empty trusted artifact index never revives a stale draft from the delivery fallback',async()=>{
  const draft={artifactId:'old-draft',name:'soduwork-plugin-draft.json'};
  const result=await links.load({outputs:async()=>({ok:true,artifacts:[],deliverables:[draft],files:[draft]})},'new-session',[],[],null);
  assert.deepEqual(result,[]);
  const legacy=await links.load({outputs:async()=>({ok:true,files:[draft]})},'legacy-session',[],[],null);
  assert.deepEqual(legacy,[draft]);
});
test('tool-written files stay work evidence: no primary promotion, build/telemetry noise hidden',()=>{
  const changed={cwd:'C:/work/ws',files:[
    {path:'index.html',action:'created',after:{mtimeMs:1}},
    {path:'1ei1jbii.0.cs',action:'created',after:{mtimeMs:2}},
    {path:'1ei1jbii.dll',action:'created',after:{mtimeMs:3}},
    {path:'1ei1jbii.cmdline',action:'created',after:{mtimeMs:4}},
    {path:'4zjze31d.err',action:'created',after:{mtimeMs:5}},
    {path:'cv_debug.log',action:'created',after:{mtimeMs:6}},
    {path:'bin/Debug/app.pdb',action:'created',after:{mtimeMs:7}},
    {path:'scripts/deploy.py',action:'created',after:{mtimeMs:8}},
  ]};
  const byName=Object.fromEntries(links.mergeFileChanges([],changed).map(f=>[f.relative,f]));
  // Workbench stays addressable, but nothing is auto-promoted to a deliverable.
  for(const rel of Object.keys(byName)){
    assert.equal(byName[rel].primary,false,rel);
    assert.equal(byName[rel].changedInTurn,true,rel);
  }
  assert.equal(byName['index.html'].processEvidence,false);
  assert.equal(byName['scripts/deploy.py'].processEvidence,false);
  for(const rel of ['1ei1jbii.0.cs','1ei1jbii.dll','1ei1jbii.cmdline','4zjze31d.err','cv_debug.log','bin/Debug/app.pdb'])
    assert.equal(byName[rel].processEvidence,true,rel);
  // Existing trusted rows are only refreshed, never re-promoted.
  const again=links.mergeFileChanges([{artifactId:'x',name:'keep.md',relative:'keep.md',primary:false}],{
    cwd:'C:/work/ws',files:[{path:'keep.md',action:'modified',after:{mtimeMs:9}}]});
  assert.equal(again[0].primary,false);
  assert.equal(again[0].changedInTurn,true);
});

test('later changes find files added earlier in the batch without touching foreign or archived rows', () => {
  const relative = 'docs/Report.md';
  const rows = [
    { artifactId: 'outside', relative, path: 'C:/work-other/' + relative },
    { artifactId: 'old', relative, versionId: 'v1', turnId: 'previous' },
  ];
  const changes = [
    { path: relative, action: 'created' },
    { path: 'C:/work/other.md', action: 'created' },
    { path: '.\\docs\\REPORT.md', action: 'modified' },
    { path: 'other.md', action: 'deleted' },
  ];
  const merged = links.mergeFileChanges(rows, { cwd: 'C:/work', turnId: 'current', files: changes });
  assert.deepEqual(merged.slice(0, 2), rows);
  assert.deepEqual(merged.slice(2).map(file => file.change), changes.slice(2));
  assert.equal(merged[3].deleted, true);
});

test('a case collision stays ambiguous throughout a Windows journal but remains distinct on POSIX', () => {
  const rows = [{ relative: 'guide.md', artifactId: 'one' }, { relative: 'GUIDE.md', artifactId: 'two' }];
  const changes = rows.map(row => ({ path: row.relative, action: 'modified' }));
  const windows = links.mergeFileChanges(rows, { cwd: 'C:/work', files: changes });
  assert.deepEqual(windows.slice(0, 2), rows);
  assert.deepEqual(windows.slice(2).map(file => file.change), changes);
  const posix = links.mergeFileChanges(rows, { cwd: '/work', files: changes });
  assert.deepEqual(posix.map(file => file.change), changes);
});

test('batched draft changes require a live receipt even when a workspace path matches exactly', () => {
  const path = '.soduwork-drafts/20a6cb86-e678-4633-8a27-916226538839/report.md';
  const receipt = { artifactId: 'published', relative: 'report.md', deliveryRelativePath: path };
  const other = { artifactId: 'unrelated', relative: path };
  const deleted = { path, action: 'deleted' }, recreated = { path, action: 'created' };
  const merged = links.mergeFileChanges([receipt, other], {
    cwd: '/work', files: [{ path: 'report.md', action: 'modified' }, deleted, recreated],
  });
  assert.equal(merged[0].change, deleted);
  assert.deepEqual(merged[1], other);
  assert.equal(merged[2].change, recreated);
});

test('merging a live journal preserves the versions of a reused filename in each turn', () => {
  const live = { name: '成品.png', relative: 'outputs/成品.png', artifactId: 'workspace-art', kind: 'image' };
  const archived = turnId => ({ ...live, turnId, versionId: turnId, artifactId: 'version:' + turnId,
    originalArtifactId: live.artifactId, path: '/private/archive/' + turnId + '/' + live.relative });
  const first = archived('first'), second = archived('second');
  const change = { path: live.relative, action: 'modified', after: { exists: true, size: 120 } };
  const journal = { cwd: '/workspace', turnId: 'second', files: [change] };
  for (const rows of [[live, first, second], [first, second]]) {
    const result = links.mergeFileChanges(rows, journal);
    assert.equal(result.length, rows.length);
    for (const [turnId, current] of [['first', false], ['second', true]]) {
      const scoped = links.filesForTurn(result, turnId, current);
      assert.equal(links.fileTarget(live.name, scoped)?.artifactId, 'version:' + turnId);
      assert.equal(links.workspaceFileTarget(live.relative, scoped)?.artifactId, 'version:' + turnId);
      assert.equal(scoped[0].change, undefined);
    }
    if (rows.includes(live)) assert.equal(result.find(file => file.artifactId === live.artifactId).change, change);
  }
  const journalOnly = links.mergeFileChanges([first], journal);
  assert.equal(journalOnly.length, 2);
  assert.equal(links.fileTarget(live.name, links.filesForTurn(journalOnly, 'first', false)).artifactId, first.artifactId);
  assert.equal(links.fileTarget(live.name, links.filesForTurn(journalOnly, 'second', true)).change, change);
});

test('task file clicks refresh tickets and save via the explicit download dialog',async()=>{
  const requests=[],saved=[],file={taskId:'t',attachmentId:'a'};
  const hub={listAttachments:async id=>{requests.push(id);return[{id:'a',role:'output',filename:'tool.zip',url:'/api/v1/attachments/a?ticket=fresh'}]},
    attachmentUrl:row=>'https://hub.test'+row.url};
  const bridge={downloadAttachment:async payload=>{saved.push(payload);return {ok:true};}};
  assert.equal(await links.openTaskFile(file,hub,bridge),true);
  assert.deepEqual(requests,['t']);
  assert.deepEqual(saved,[{url:'https://hub.test/api/v1/attachments/a?ticket=fresh',filename:'tool.zip'}]);
  await assert.rejects(links.openTaskFile({...file,attachmentId:'missing'},hub,bridge),/暂时不可用/);
  await assert.rejects(links.openTaskFile(file,{...hub,listAttachments:async()=>[{id:'a',role:'output',url:'javascript:alert(1)'}]},bridge),/地址无效/);
});

test('video outputs are recognized separately from images',()=>{
  assert.equal(links.isVideo({name:'demo.mp4'}),true);
  assert.equal(links.isVideo({name:'demo.webm'}),true);
  assert.equal(links.isVideo({name:'poster.png'}),false);
  assert.equal(links.isImage({name:'poster.png'}),true);
});
test('inline media is claimed once and process evidence remains compact',()=>{
  const shown=new Set();
  const result={artifactId:'result',name:'final-result.png'};
  assert.equal(links._claimInlineMedia(result,shown),true);
  assert.equal(links._claimInlineMedia(result,shown),false);
  assert.equal(links._claimInlineMedia({artifactId:'proof',name:'04-command-output.png',processEvidence:true},shown),false);
});
test('task videos refresh their signed stream URL for inline and side preview',async()=>{
  const previous=global.SoduWorkAPI;
  const requests=[];
  global.SoduWorkAPI={
    listAttachments:async taskId=>{requests.push(taskId);return[
      {id:'video',role:'output',filename:'demo.mp4',mimeType:'video/mp4',
       url:'/api/v1/attachments/video?ticket=fresh'}]},
    attachmentUrl:row=>'https://hub.test'+row.url,
  };
  try{
    const got=await links.readPreview(
      {taskId:'task-1',attachmentId:'video',name:'demo.mp4'},null,'ref','preview');
    assert.equal(got.ok,true);
    assert.equal(links.videoUrl(got),'https://hub.test/api/v1/attachments/video?ticket=fresh');
    assert.deepEqual(requests,['task-1']);
    assert.equal(links.videoUrl({ok:true,url:'javascript:alert(1)'}),'');
  }finally{global.SoduWorkAPI=previous;}
});

test('ordinary history previews read only visible cards and discard obsolete reads on chat switches', async t => {
  const previous = { IntersectionObserver: global.IntersectionObserver, ChatMedia: global.ChatMedia, SoduWorkAPI: global.SoduWorkAPI };
  t.after(() => { links.resetDecorateCache(); Object.assign(global, previous); });
  let observer, scope = 'user';
  global.SoduWorkAPI = { taskStorageKey: () => scope };
  global.IntersectionObserver = class {
    constructor(callback) { this.notify = callback; this.observed = new Set(); observer = this; }
    observe(node) { this.observed.add(node); }
    unobserve(node) { this.observed.delete(node); }
    disconnect() { this.observed.clear(); }
    show(nodes, isIntersecting = true) { this.notify(nodes.map(target => ({target, isIntersecting})), this); }
  };
  global.ChatMedia = { createImageQueue: require('../components/panels/chat-media.js').createImageQueue, load(node, source) {
    if (!node.preview) node.preview = Promise.resolve().then(source);
  } };
  const files = Array.from({ length: 20 }, (_, i) => ({ artifactId: 'p' + i, name: i + '.png' }));
  const cards = files.map(({artifactId}) => {
    const owner = { isConnected: true, dataset: { outputScope: 'chat', outputImage: artifactId } };
    return { isConnected: true, dataset: {}, closest: selector => selector === '[data-output-image]' ? owner : null,
      querySelector: () => null };
  });
  const reads = [], flush = () => new Promise(resolve => setImmediate(resolve));
  const options = { ref: 'chat', api: { artifactAction: (ref, id, mode) =>
    new Promise(resolve => reads.push({ref, id, mode, resolve})) } };
  const hydrate = () => links.hydrateImages({ querySelectorAll: () => cards }, files, options);
  hydrate(); hydrate(); await flush();
  assert.equal(reads.length, 0);
  assert.equal(observer.observed.size, cards.length);
  observer.show(cards.slice(0, 12)); await flush();
  assert.deepEqual(reads.map(x => x.id), ['p0', 'p1', 'p2', 'p3']);
  assert.ok(reads.every(x => x.mode === 'image' && x.ref === 'chat'));
  observer.show(cards.slice(4, 7), false);
  cards[7].isConnected = false;
  cards[8].closest('[data-output-image]').dataset.outputVersion = 'replaced';
  const reply = { ok: true, mimeType: 'image/png', data: 'AA==' };
  reads[0].resolve(reply); await flush();
  assert.equal(await cards[0].preview, 'data:image/png;base64,AA==');
  assert.deepEqual(reads.slice(4).map(x => x.id), ['p9']);
  scope = 'another-user';
  reads[1].resolve(reply); await flush();
  assert.equal(await cards[1].preview, '');
  assert.equal(reads.length, 5);
  links.resetDecorateCache();
  assert.equal(observer.observed.size, 0);
  scope = 'user';
  observer.show(cards); reads.forEach(x => x.resolve(reply)); await flush();
  assert.equal(reads.length, 5);
  assert.equal(await cards[2].preview, '');
});

test('visible task pictures share an in-flight ticket list, then refresh it on retry', async t => {
  const previous = { ChatMedia: global.ChatMedia, SoduWorkAPI: global.SoduWorkAPI, soduWorkAPI: global.soduWorkAPI };
  t.after(() => { links.resetDecorateCache(); Object.assign(global, previous); });
  const files = ['A', 'B'].map(attachmentId => ({ taskId: 'task', attachmentId, artifactId: attachmentId, name: attachmentId + '.png' }));
  const cards = files.map(file => {
    const owner = { isConnected: true, dataset: { outputScope: 'chat', outputImage: file.artifactId } };
    return { isConnected: true, closest: () => owner };
  });
  global.ChatMedia = { createImageQueue: require('../components/panels/chat-media.js').createImageQueue,
    load(node, source) { node.read = source; } };
  let calls = 0;
  global.SoduWorkAPI = {
    listAttachments: async () => {
      calls++;
      return files.map(({attachmentId: id}) => ({ id, role:'output', url:'/attachments/' + id + '?ticket=' + calls }));
    },
    attachmentUrl: row => row.url,
  };
  const seen = [];
  global.soduWorkAPI = { previewAttachment(row) { seen.push(row.url); return { ok:true, mimeType:'image/png', data:'AA==' }; } };
  links.hydrateImages({ querySelectorAll: () => cards }, files, { ref: 'chat' });
  await Promise.all(cards.map(card => card.read()));
  await cards[1].read();
  assert.deepEqual(seen, ['/attachments/A?ticket=1', '/attachments/B?ticket=1', '/attachments/B?ticket=2']);
});

test('a preview interrupted by a runtime switch reauthorizes once with the same artifact identity', async () => {
  const calls = [], file = { artifactId: 'retained-image', name: 'result.png' };
  const success = { ok: true, mimeType: 'image/png', data: 'AA==' };
  const api = { artifactAction: async (...args) => {
    calls.push(args);
    return calls.length === 1 ? { ok: false, code: 'ARTIFACT_SOURCE_CHANGED' } : success;
  } };
  assert.equal(await links.readPreview(file, api, 'conversation', 'image-full'), success);
  assert.deepEqual(calls, [
    ['conversation', 'retained-image', 'image-full'],
    ['conversation', 'retained-image', 'image-full'],
  ]);
});

test('preview recovery is bounded and does not retry permission failures or file actions', async () => {
  for (const [mode, code, expected] of [
    ['image-full', 'ARTIFACT_SOURCE_CHANGED', 2],
    ['image-full', 'ACCESS_DENIED', 1],
    ['image-full', 'ARTIFACT_VERSION_CHANGED', 1],
    ['open', 'ARTIFACT_SOURCE_CHANGED', 1],
  ]) {
    let calls = 0;
    const failure = { ok: false, code, reason: 'Synthetic failure' };
    const api = { artifactAction: async () => { calls++; return failure; } };
    assert.equal(await links.readPreview({ artifactId: 'image' }, api, 'conversation', mode), failure);
    assert.equal(calls, expected, mode + ':' + code);
  }
});

test('an account change or detached preview prevents source-change recovery', async () => {
  const previous = global.SoduWorkAPI;
  try {
    for (const boundary of ['account', 'view']) {
      let account = 'account-a', mounted = true, calls = 0;
      global.SoduWorkAPI = { taskStorageKey: () => account };
      const api = { artifactAction: async () => {
        calls++;
        if (boundary === 'account') account = 'account-b'; else mounted = false;
        return { ok: false, code: 'ARTIFACT_SOURCE_CHANGED' };
      } };
      const result = await links.readPreview({ artifactId: 'image' }, api, 'conversation', 'image-full', () => mounted);
      assert.equal(result.ok, false);
      assert.equal(calls, 1);
    }
  } finally { global.SoduWorkAPI = previous; }
});

test('owner history paints indexed receipts locally and backfills only missing tasks once per load', async () => {
  const row = (id, identifier) => ({id,filename:id+'.html',role:'output',size:7,evidenceMeta:{conversationId:'chat',identifier}});
  const saved = row('saved','turn-one'), newlyFound = row('recovered','turn-two');
  let unblock, painted;
  const started = new Promise(resolve => { painted = resolve; });
  const missing = new Promise(resolve => { unblock = resolve; });
  const calls = [];
  const api = {outputs: async () => { calls.push('outputs'); return {artifacts:[]}; },
    requirementDeliveryReceipts: async (ref,id) => { calls.push(ref+':'+id); return missing; }};
  const hub = {listAttachments:()=> { calls.push('unexpected Hub call'); }};
  const options = {conversationId:'chat',historyOnly:true,currentTurnId:'turn-two',
    requirementDeliveryReceipts:{tasks:{a:[saved]},indexedTaskIds:['a']}, onLocal:painted};
  const result = links.load(api,'reader',['a','b','b'],[],hub,options);
  assert.deepEqual((await started).map(file=>file.attachmentId),['saved']);
  assert.deepEqual(calls,['outputs','reader:b']);
  unblock({ok:true,rows:[newlyFound]});
  assert.deepEqual((await result).map(file=>[file.publishedTurnId,file.attachmentId]),[['turn-one','saved'],['turn-two','recovered']]);
  calls.length = 0;
  const indexed = await links.load(api,'reader',['a','b'],[],hub,{...options,
    requirementDeliveryReceipts:{tasks:{a:[saved],b:[newlyFound]},indexedTaskIds:['a','b']}});
  assert.deepEqual(indexed.map(file=>file.attachmentId),['saved','recovered']);
  assert.deepEqual(calls,['outputs']);
  const missingWorkspace = await links.load({...api, outputs:async()=>({ok:false})}, 'reader', ['a'], [], hub, options);
  assert.deepEqual(missingWorkspace.map(file=>file.attachmentId),['saved']);
  for (const extra of [{isCurrent:()=>false},{isCurrent:()=>true}]) {
    api.requirementDeliveryReceipts= async () => {calls.push('retry');throw Error('offline');};
    calls.length=0;
    const rows=await links.load(api,'reader',['a','b'],[],hub,{...options,...extra,onLocal:()=>{}});
    assert.deepEqual(rows.map(file=>file.attachmentId),['saved']);
    assert.deepEqual(calls,extra.isCurrent()?['outputs','retry']:['outputs']);
  }
});
