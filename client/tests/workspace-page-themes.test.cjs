const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
test('workspace business pages opt into the same compact single-title layout',()=>{
  for(const file of ['requirements/requirements-board.js','panels/panels-schedules.js','panels/panels-capabilities.js','reports/work-briefs.js','panels/panels-desk.js'])
    assert.match(read('components/'+file),/ws-page-head/,file);
  for(const entry of ['desk.html','index.html'])assert.match(read(entry),/theme\/workspace-page-heads\.css/);
  const css=read('theme/workspace-page-heads.css');
  assert.match(css,/#schPanel,#historyBoard,#capPanel,#briefPanel,#aiDeskPanel/);
  assert.match(css,/\.dk-title-name/);
  assert.match(css,/--ws-head-height:60px/);
  assert.match(css,/display:none!important/);
  assert.match(css,/font:\s*650\s+var\(--ui-font-18,\s*18px\)\/1\.4\s+var\(--font-display\)/);
  assert.match(css,/prefers-reduced-motion/);
  assert.match(css,/:focus-visible/);
});
test('requirement and action controls use skin tokens instead of a fixed blue',()=>{
  for(const file of ['requirements-board.css']){
    const css=read('components/requirements/'+file);
    assert.doesNotMatch(css,/#(?:397fe9|246fe5|4384f6|3d8bff|edf4ff|fafdff|91b8ec)\b/i,file);
    assert.match(css,/var\(--accent\)/);
    assert.match(css,/var\(--bg-0\)/);
    assert.match(css,/var\(--s-done(?:,|\))/);
    assert.doesNotMatch(css,/\d+\.\d{10,}%/);
  }
});

test('workspace colors distinguish characters that share a palette or material',()=>{
  const css=read('theme/variables.css');
  for(const [character,accent] of Object.entries({soduwork:'245dcc',bear:'116894',box:'365778',diamond:'6944b5'})){
    const selector='html[data-theme="vivid"][data-character="'+character+'"]';
    const rule=css.split(selector+'{')[1]?.split('}')[0]||'';
    assert.ok(rule.includes('--accent:#'+accent+';'),selector);
    assert.ok(rule.includes('--ws-main-bg:'),selector);
    assert.equal(rule.includes('--action-primary:linear-gradient'),character==='box');
    assert.doesNotMatch(rule,/--s-(todo|doing|done|cancel):/);
  }
});
// A selector can occur in multiple rules, including grouped declarations.
function declarations(css,selector){
  return [...css.replace(/\/\*[\s\S]*?\*\//g,'').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([,selectors])=>selectors.trim()===selector || selectors.split(',').some(s=>s.trim()===selector))
    .map(([, ,body])=>body).join(';');
}
test('app actions consume skin colors',()=>{
  const apps=read('components/panels/panels-apps.css');
  assert.match(apps,/\.appsx-pill\s*\{[^}]*var\(--action-primary,[^}]*var\(--action-on-primary,/);
  for(const selector of ['.appsx-card-open','.appsx-create-install','.appsx-create-opt.selected b']){
    const rule=declarations(apps,selector);
    assert.match(rule,/var\(--action-subtle,/,selector);
  }
  assert.match(apps,/\.appsx-fav\.is-fav\s*\{[^}]*color:\s*var\(--accent\)/);
});

test('sent messages and work prompts share a neutral rounded background across skins',()=>{
  const chat=read('components/panels/panels-chat.css');
  for(const selector of ['.nmsg.user .nbubble','#cpChat .pui-turn-prompt-bubble']){
    const sent=declarations(chat,selector);
    assert.match(sent,/background:color-mix\(in srgb,var\(--ink-2\) \d+%,var\(--bg-0\)\)/);
    assert.match(sent,/border-radius:22px/);
    assert.doesNotMatch(sent,/border-inline-end|--accent/);
    assert.match(sent,/overflow-wrap:anywhere/);
  }
  assert.match(declarations(chat,'.nuser-long summary:focus-visible'),/outline:/);
});

test('the creation receipt and running engine probe use the current skin',()=>{
  const receipt=declarations(read('components/workspace/workspace-shell.css'),'.cp-ok .cp-okh');
  assert.match(receipt,/color:var\(--accent\)/);
  assert.match(receipt,/background:var\(--action-subtle,/);
  const agents=read('components/panels/panels-agents.css');
  const busy=declarations(agents,'.ag-ops .btn-mini.primary.ag-test[aria-busy="true"]');
  assert.match(busy,/background:var\(--action-primary,/);
  assert.match(busy,/color:var\(--action-on-primary,/);
  assert.match(declarations(agents,'.ag-test svg'),/stroke:currentColor/);
});

test('pickers inherit the active palette instead of choosing a local box color',()=>{
  const picker=read('components/panels/panels-compose-model-picker.css');
  const composer=read('components/panels/work-composer.css');
  const approval=read('components/panels/access-controls.css');
  for(const css of [picker,composer,approval]){
    assert.doesNotMatch(css,/--box-ui-blue|--(?:runtime|access|model)-blue|--accent\s*:/);
  }
  assert.match(picker,/\.nmodel-switch\.is-on\{background:var\(--control-track,var\(--accent\)\)/);
  assert.match(picker,/aria-selected="true"\]\{background:var\(--action-subtle,/);
  assert.match(composer,/\.cp-runtime-row\.on\{background:var\(--action-subtle,/);
});

test('filled primary actions use matching text',()=>{
  for(const [file,selector] of [
    ['panels/panel-forms','.hub-save'],
    ['panels/access-controls','.access-request .nask-btn.primary'],
    ['panels/panels-schedules','.btn-mini.primary'],
    ['shared/app-confirm-dialog','.app-confirm-submit:not(.app-confirm-danger):not(:disabled)']
  ]){
    const css=read('components/'+file+'.css');
    const rule=css.split(selector+'{')[1]?.split('}')[0]||'';
    assert.match(rule,/background:var\(--action-primary,var\(--accent\)\)/,file);
    assert.match(rule,/color:var\(--action-on-primary,#fff\)/,file);
  }
});

test('both composers share an outlined send action, including attachment-only drafts',()=>{
  const composer=read('components/panels/work-composer.css');
  const send=declarations(composer,'.work-composer .wc-send');
  assert.match(send,/background:transparent/);
  assert.match(send,/color:var\(--send-ink,var\(--accent\)\)/);
  assert.match(composer,/:placeholder-shown\):not\(:has\(> \.catt-tray\.show\)\)\{[^}]*--send-ring:var\(--ink-5\)/);
  assert.match(composer,/\.wc-send:not\(\.stop\):not\(:disabled\):not\(\[aria-busy="true"\]\)::before\{[^}]*--action-outline[^}]*mask-composite:exclude/);
  assert.match(declarations(composer,'.work-composer .wc-send:not(:disabled):hover'),/--action-subtle/);
  for(const state of ['.stop',':disabled']){
    assert.ok(composer.includes('.wc-send'+state+'{background:var(--bg-2)'));
  }
});

test('one joined frame supplies the conversation tint and the multicolor skin supplies gradient paint',()=>{
  const navigation=read('components/workspace/workspace-navigation.css');
  const frame='html[data-desk-panel="workspace"][data-workspace-layout="conversation"]';
  assert.match(declarations(navigation,frame+' .workspace-shell'),/--ws-joined-bg:var\(--conversation-surface,color-mix\(in srgb,var\(--accent\)/);
  assert.match(declarations(navigation,frame+' #composePanel'),/background:transparent/);
  assert.match(declarations(navigation,frame+' #cpChat :is(.nchat,.nchat-main,.nchat-head,.nchat-content-area)'),/background:transparent/);
  assert.match(declarations(navigation,'.ws-task:hover'),/--ws-row-hover/);
  assert.match(declarations(navigation,'.ws-chat-actions'),/--chat-actions-bg:var\(--ws-row-hover\)/);
  assert.match(declarations(navigation,'.ws-chat.is-active'),/--ws-active/);
  assert.match(declarations(read('components/workspace/workspace-sidebar-projects.css'),'.ws-project-toggle:hover'),/--ws-row-hover/);
  const box=declarations(read('theme/variables.css'),'html[data-theme="vivid"][data-character="box"]');
  assert.match(box,/--action-outline:linear-gradient/);
  assert.match(box,/--conversation-surface:linear-gradient/);
});

test('business page actions pair the current skin fill and foreground',()=>{
  for(const [file,selector] of [
    ['panels/panels-chat','.nchat-rename-form .nchat-rename-save'],
    ['panels/panels-chat','.nts-dispatch-start'],
    ['panels/panels-schedules','#schPanel .sch-create-trigger'],
    ['panels/plugin-debug-card','.pdebug-button.is-primary'],
    ['panels/plugin-input-sheet','.pis-foot .pis-primary'],
    ['requirements/requirements-board','.rq-empty button'],
    ['requirements/requirement-confirm','.rq-action-confirm .rq-action-submit']
  ]){
    const rule=declarations(read('components/'+file+'.css'),selector);
    assert.match(rule,/background:var\(--action-primary,/,selector);
    assert.match(rule,/color:var\(--action-on-primary,/,selector);
  }
});
test('catalog interactions stay scoped and Gantt keys share the corresponding bar color',()=>{
  const apps=read('components/panels/panels-apps.css');
  assert.match(apps,/#appsPanel \.appsx-card:not\(\.appsx-cover-card\):is\(:hover,:focus-within\)/);
  const gantt=read('components/gantt/gantt.css');
  for(const status of ['run','done','over']){
    assert.ok(gantt.includes('.gv-dot.gv-'+status+',.gv-bar.gv-'+status+'{background:'));
  }
});
test('preferences, library and team actions pair skin backgrounds with matching text',()=>{
  for(const [file,selector] of [
    ['settings/settings','#settingsPanel .hub-save'],
    ['settings/shortcut-settings','#shortcutsPanel .shortcut-btn-primary'],
    ['client-auth/personal-account','#personalAccountPanel .hub-save'],
    ['client-auth/client-auth','.soduwork-auth-submit'],
    ['panels/panels-library','.library-create'],
    ['panels/panels-connections','#mdPanel .md-test.primary'],
    ['panels/cloud-environments','.ce-dialog button.ce-primary'],
    ['panels/panels-aidesk-office','.aio-empty-actions .aio-empty-primary'],
    ['reports/work-briefs','.br-primary'],
    ['team/team','.tt-send']
  ]){
    const rule=declarations(read('components/'+file+'.css'),selector);
    assert.match(rule,/background:\s*var\(--action-primary,/,selector);
    assert.match(rule,/color:\s*var\(--action-on-primary,/,selector);
  }
});
test('page canvas and selected tabs use different skin tokens, with destructive actions kept separate',()=>{
  for(const [file,selector,token] of [
    ['workspace/workspace-settings-dialog','html[data-desk-panel="workspace"] #wsSettingsContent > .workspace-hosted[id]','ws-main-bg'],
    ['panels/panels-usage','.usage-body','ws-main-bg'],
    ['panels/notice-surface','.notice-panel .np-body','ws-main-bg'],
    ['panels/notice-surface','.notice-panel .np-tabs button.is-active','action-subtle'],
    ['reports/work-briefs','.br-switch button.is-active','action-subtle'],
    ['panels/panels-connections','#caPanel .ca-nav-item.is-selected','action-subtle']
  ]){
    assert.ok(declarations(read('components/'+file+'.css'),selector).includes('var(--'+token+','),selector);
  }
  const danger=declarations(read('components/panels/panels-library.css'),'.library-confirm-submit.library-confirm-danger');
  assert.match(danger,/background:#/);
  assert.doesNotMatch(danger,/--action-primary/);
});

test('the active skin badge and project actions use theme fills and matching text',()=>{
  const css=read('components/skin-manager/skin-manager.css');
  const badge=css.split('.skin-in-use{')[1]?.split('}')[0]||'';
  assert.match(badge,/background:var\(--action-primary,var\(--accent\)\)/);
  assert.match(badge,/color:var\(--action-on-primary,#fff\)/);
  const projects=read('components/workspace/workspace-sidebar-projects.css');
  assert.match(read('components/workspace/workspace-sidebar-projects.js'),/ws-project-save sw-btn sw-btn-primary/);
  assert.doesNotMatch(projects,/\.ws-project-save[^{]*\{[^}]*background:var\(--ink/);
  assert.match(projects,/\.ws-project-link option:checked\{[^}]*var\(--action-subtle,/);
  assert.match(projects,/\.ws-project-link select:focus\{[^}]*border-color:var\(--accent\)/);
});
