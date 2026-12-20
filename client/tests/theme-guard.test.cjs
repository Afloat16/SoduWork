const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {added,isRendererStyle} = require('../scripts/check-theme.cjs');
const file = 'client/components/demo/demo.css';
test('theme guard reports only new fixed colors and token overrides',()=>{
  const old = '.legacy {color:#123;}';
  const next = '.legacy { color: #123; padding:2px }\n.new{background:white;border:1px solid rgb(0 0 0);--accent:var(--ink)}';
  assert.deepEqual(added(old,next,file).map(d=>[d.line,d.prop]),[[2,'background'],[2,'border'],[2,'--accent']]);
  assert.equal(added('',next,'client/theme/variables.css').length,0);
});
test('theme guard permits token fallbacks and scoped exceptions only',()=>{
  const css = `
    /* theme-allow: chart */ .plot{fill:red;stroke:green}
    .card{background:var(--action-primary,color-mix(in srgb,var(--accent,#123),#fff));
      /* theme-allow: status */ color:#bbb;border-color:#ccc}
    .other{background:linear-gradient(var(--bg-0),#fff)}
  `;
  assert.deepEqual(added('',css,file).map(d=>d.prop),['border-color','background']);
});
test('theme guard checks desktop style tags and inline HTML',()=>{
  const html = '<style>.page{background:#fff}</style>\n<button style="color:red">go</button>';
  assert.deepEqual(added('',html,'client/index.html').map(d=>d.line),[1,2]);
});
test('both renderers load shared controls and the rename form uses them',()=>{
  const read = f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
  for (const name of ['index.html','desk.html']) assert.match(read(name),/href="theme\/buttons.css"/);
  assert.match(read('components/workspace/workspace-chat-list.js'),/ws-chat-rename-save sw-btn sw-btn-primary/);
  const css=read('theme/buttons.css');
  for (const token of ['--action-primary','--action-on-primary','--action-subtle',':focus-visible',':disabled',':active',':hover'])
    assert.ok(css.includes(token),token);
});

test('future module directories and independent windows stay covered',()=>{
  for (const name of ['client/future/view.css','client/main/window/index.html'])
    assert.equal(isRendererStyle(name),true);
  for (const name of ['client/vendor/lib.css','client/tests/sample.html','client/e2e/page.html'])
    assert.equal(isRendererStyle(name),false);
});
test('gradient-capable tokens need the background shorthand',()=>{
  for(const token of ['action-primary','control-track','action-subtle','action-outline','conversation-surface']){
    const css='.primary{background-color:var(--'+token+',var(--accent))}';
    assert.equal(added('',css,file).length,1);
    assert.equal(added('',css.replace('background-color','background'),file).length,0);
  }
});
test('skill glyphs may derive a hue from a theme token while literal colors are still checked',()=>{
  const css='.glyph{color:oklch(from var(--cap-primary) l c calc(h + var(--skill-hue, 0)))}';
  assert.equal(added('',css,file).length,0);
  assert.equal(added('',css.replace('var(--cap-primary)','#123'),file).length,1);
  assert.equal(added('','.glyph{color:oklch(60% .12 45)}',file).length,1);
});
