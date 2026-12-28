const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const css=fs.readFileSync(path.join(__dirname,'../components/panels/chat-collaboration.css'),'utf8').replace(/\r\n/g,'\n');
const chatCss=fs.readFileSync(path.join(__dirname,'../components/panels/panels-chat.css'),'utf8').replace(/\r\n/g,'\n');
const pickerSource=fs.readFileSync(path.join(__dirname,'../components/panels/chat-collaboration.js'),'utf8');
const picker=css.slice(css.indexOf('.ncollab-picker{\n'),css.indexOf('.ncollab-session-notice{z-index:'));
test('task picker shares semantic foreground, surface and theme accent tokens',()=>{
 for(const rule of ['--task-ink:var(--ink)','--task-muted:var(--ink-3)','--task-line:var(--line)','--task-wash:var(--bg-1)','--task-accent:var(--accent)','--picker-soft:var(--accent-soft)'])assert.ok(css.includes(rule),rule);
 assert.doesNotMatch(picker,/#(?!fff(?:[;}]|\b))[0-9a-f]{3,8}\b/i);
});
test('task picker uses product font families, never local Windows font overrides',()=>{
 assert.match(css,/var\(--font-ui,system-ui\)/);assert.match(picker,/var\(--font-display,var\(--font-ui,system-ui\)\)/);
 assert.doesNotMatch(css,/Segoe UI|Microsoft YaHei/);
});
test('task picker uses the shared UI scale with a 12px readable floor',()=>{
 assert.match(picker,/--task-text-xs:var\(--ui-font-12,\s*12px\)/);assert.match(picker,/--task-text-sm:var\(--ui-font-13,\s*13px\)/);
 assert.match(picker,/--task-text-base:var\(--ui-font-14,\s*14px\)/);assert.match(picker,/--task-text-title:var\(--ui-font-18,\s*18px\)/);
 assert.doesNotMatch(picker,/--task-text-(?:xs|sm|base|title):[^;]*var\(--font-scale/);
 assert.doesNotMatch(picker,/font-size:\s*\d+px/);assert.doesNotMatch(picker,/font-size:[^;}]+!important/);
});
test('search focus, hover, checked and disabled states use theme tokens',()=>{
 for(const text of ['border-color:var(--accent)','background:var(--picker-soft)','border-color:var(--line);background:transparent;color:var(--ink-4)'])assert.ok(picker.includes(text),text);
 assert.match(picker,/\.ncollab-picker-row\[aria-checked=true\]\{border-color:transparent;background:transparent/);
 assert.match(picker,/--picker-line:color-mix\(in srgb,var\(--accent\)/);
});
test('task picker inherits shared radii, shadows and scrollbar without local chrome',()=>{
 assert.match(picker,/border-radius:var\(--r-xl\)/);assert.match(picker,/box-shadow:var\(--shadow-xl\)/);
 assert.doesNotMatch(picker,/scrollbar-width|scrollbar-color/);
 assert.match(css,/prefers-reduced-motion:reduce/);
});
test('task picker stays concise and keeps its own 12px readable floor',()=>{
 assert.match(picker,/--font-min-readable:var\(--ui-font-12,\s*12px\)/);
 assert.doesNotMatch(pickerSource,/保留当前会话的上下文、Agent、模型与工作目录/);
 assert.doesNotMatch(pickerSource,/带入说明与材料，按当前会话顺序执行/);
 assert.match(pickerSource,/暂无需求/);
 assert.doesNotMatch(pickerSource,/data-collab-selection-title/);
 assert.doesNotMatch(pickerSource,/data-collab-match-count/);
 assert.doesNotMatch(pickerSource,/ncollab-picker-caption/);
 assert.doesNotMatch(pickerSource,/data-collab-project-scope/);
 assert.match(pickerSource,/placeholder="搜索需求名称或项目名称"/);
 assert.match(pickerSource,/关联项目：/);
 assert.match(pickerSource,/ncollab-picker-submit-head/);
 assert.doesNotMatch(pickerSource,/在本会话执行'\s*\+\s*icon\('arrow'\)/);
 assert.match(pickerSource,/ncollab-picker-radio.*ncollab-picker-copy/s);
 assert.match(picker,/min-height:40px/);
 assert.match(picker,/\.ncollab-picker-radio\{[^}]*width:16px;height:16px/);
 assert.match(picker,/\.ncollab-picker-mark\{[^}]*width:30px;height:30px/);
 assert.match(picker,/\.ncollab-picker-mark svg\{width:16px;height:16px\}/);
 assert.match(picker,/\.ncollab-picker-head h2\{[^}]*font-size:var\(--ui-font-16, 16px\)/);
 assert.match(pickerSource,/ncollab-picker-empty-state.*icon\('inbox'\)/s);
 assert.match(picker,/\.ncollab-picker-empty-state>svg\{color:var\(--ink-4\)\}/);
 assert.match(picker,/\.ncollab-picker-empty-state>b\{color:var\(--ink-3\);font-weight:500\}/);
 assert.match(chatCss,/\.cp-requirement-picker \.ncollab-picker\{bottom:0;height:auto;min-height:250px;max-height:min\(520px,calc\(100% - 8px\)\)/);
});
