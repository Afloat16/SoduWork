'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const manifest = require('../shared-conversation/manifest.cjs');
const formScripts = [
  'core/requirements.js', 'components/panels/task-priority.js',
  'components/requirements/requirement-fields.js', 'components/panels/requirement-routing.js',
  'components/panels/compose-selection-position.js', 'components/panels/panels-compose-submit.js',
  'components/panels/panels-compose-draft.js', 'components/panels/work-entry-sheet.js',
  'components/panels/schedule-timing.js', 'components/panels/work-automation-bindings.js',
  'components/panels/work-automation-card-state.js', 'components/panels/work-automation-view.js',
  'components/panels/work-automation-sheet.js', 'components/panels/panels-chat-work-actions.js',
];
const scripts = [...manifest.scripts, ...formScripts];
const styles = [...manifest.styles, 'components/workspace/workspace-shell.css',
  'components/panels/work-entry-sheet.css',
  'components/panels/work-automation-sheet.css'];
const mobile = path.resolve(__dirname, '..');
const client = path.resolve(mobile, '../client');
const repository = path.resolve(mobile, '..');
const source = path.join(mobile, 'shared-conversation');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Each immutable script/stylesheet URL identifies its own emitted bytes.
// Unchanged PC dependencies then stay warm across new mobile conversations.
function versionConversationAssets(html, target) {
  return html.replace(/((?:href|src)=")([a-zA-Z0-9._/-]+\.(?:js|css))\?v=[a-f0-9]+"/g, (_, attribute, relative) => {
    const filename = path.resolve(target, relative);
    if (!filename.startsWith(path.resolve(target) + path.sep)) throw Error('Invalid conversation asset');
    return attribute + relative + '?v=' + hash(fs.readFileSync(filename)) + '"';
  });
}

function assetBytes(file) {
  const bytes = fs.readFileSync(file);
  // Git checkouts may use CRLF. Hash and emit the same canonical text bytes,
  // preserving all other content, license whitespace and binary assets.
  const text = /\.(?:js|cjs|mjs|css|json|svg|md|txt|html)$/i.test(file) || path.basename(file).startsWith('LICENSE.');
  return text ? Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n')) : bytes;
}

async function buildSharedConversation(target = path.join(mobile, 'build/web/shared-conversation')) {
  if (!path.resolve(target).startsWith(path.join(mobile, 'build') + path.sep)) throw Error('Output must stay in mobile/build');
  fs.mkdirSync(target, {recursive: true});
  const records = [];
  function copy(relative) {
    if (records.some(row => row.path === relative)) return;
    const absolute = path.resolve(client, relative);
    if (!absolute.startsWith(client + path.sep) || fs.lstatSync(absolute).isSymbolicLink()) throw Error('Invalid desktop dependency');
    const bytes = assetBytes(absolute);
    const output = path.join(target, 'pc', relative);
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.writeFileSync(output, bytes);
    records.push({path: relative, sha256: hash(bytes), bytes: bytes.length});
    if (relative.endsWith('.css')) {
      for (const match of bytes.toString('utf8').matchAll(/url\(\s*['"]?([^)'"\s]+)['"]?\s*\)/g)) {
        if (!/^(data:|https?:|#)/.test(match[1])) copy(path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1])));
      }
    }
  }
  [...scripts, ...styles, 'vendor/markdown/README.md', 'vendor/markdown/LICENSE.marked',
    'vendor/markdown/LICENSE.highlight', 'vendor/markdown/LICENSE.diff', 'vendor/markdown/LICENSE.dompurify'].forEach(copy);
  for (const file of fs.readdirSync(path.join(client, 'assets/agent-brands')).sort()) {
    copy('assets/agent-brands/' + file);
    fs.mkdirSync(path.join(target, 'assets/agent-brands'), {recursive: true});
    fs.copyFileSync(path.join(target, 'pc/assets/agent-brands', file), path.join(target, 'assets/agent-brands', file));
  }
  // This small browser bundle reuses the desktop's native Runner event parser.
  // No Electron, filesystem, process launcher, or credential code is bundled.
  const esbuild = require('esbuild');
  const runtimeCatalog = require(path.join(client, 'main/agent-runtime/runtime-catalog.js')).runtimes();
  const result = await esbuild.build({absWorkingDir: repository, plugins: [{name: 'browser-runtime-metadata', setup(build) {
    build.onResolve({filter: /\/runtime-catalog$/}, () => ({path: 'runtime-metadata', namespace: 'mobile'}));
    build.onLoad({filter: /.*/, namespace: 'mobile'}, () => ({contents:
      'const rows = ' + JSON.stringify(runtimeCatalog) + '; module.exports = { runtime: id => rows.find(row => row.id === id) || null };', loader: 'js'}));
  }}], stdin: {contents: `window.SoduWorkRunnerMessages = require('./main/agent-runtime/runner-messages');`,
    resolveDir: client}, bundle: true, platform: 'browser', format: 'iife', write: false, metafile: true});
  const authoring = require(path.join(client, 'main/plugin-builder-plugin.cjs')).body().instructions +
    '\n【移动端交付补充】手机通过当前会话的授权成果读取 soduwork-plugin-draft.json。除实际资源文件外，草稿 resources 中也应包含对应文件的 encoding（utf8 或 base64）和真实 content，形成可移植草稿；不得只留本机路径。用户先检查表单，确认后提交企业隔离区审核，不能声称已在手机安装或发布。';
  fs.writeFileSync(path.join(target, 'runner-events.js'), Buffer.concat([result.outputFiles[0].contents,
    Buffer.from('\nwindow.SoduWorkPluginAuthoringContract = ' + JSON.stringify(authoring) + ';\n')]));
  for (const dependency of ['main/plugin-builder-plugin.cjs', 'main/plugin-connection-authoring.cjs', 'main/plugin-workflow-authoring.cjs']) {
    const bytes = assetBytes(path.join(client, dependency));
    records.push({path: dependency, sha256: hash(bytes), bytes: bytes.length});
  }
  for (const input of Object.keys(result.metafile.inputs).filter(value => value !== '<stdin>' && !value.startsWith('mobile:'))) {
    const absolute = path.resolve(repository, input);
    if (!absolute.startsWith(client + path.sep)) throw Error('Unexpected runtime parser dependency');
    const relative = path.relative(client, absolute).replace(/\\/g, '/');
    if (!records.some(row => row.path === relative)) {
      const bytes = assetBytes(absolute); records.push({path: relative, sha256: hash(bytes), bytes: bytes.length});
    }
  }
  for (const file of ['draft-store.js', 'draft-adapter.js', 'access-adapter.js', 'acceptance-adapter.js', 'plugin-policy.js', 'bridge.js', 'snapshot.js', 'selection-adapter.js', 'form-select.js', 'form-select.css', 'workflow-adapter.js', 'session-adapter.js', 'delivery-preview.js', 'output-adapter.js', 'tool-viewer.js', 'tool-viewer.css', 'handoff-adapter.js', 'work-card-adapter.js', 'work-card.css', 'requirement-form.js', 'requirement-form.css', 'automation-form.js', 'automation-form.css', 'work-actions-adapter.js', 'library-picker.js', 'composer-size.js', 'composer-adapter.js', 'native-composer.js', 'native-composer.css', 'retry-adapter.js', 'read-only-adapter.js', 'locale-adapter.js', 'entry.js', 'mobile.css', 'brand-box.png', ...manifest.composerScripts, ...manifest.composerStyles]) {
    fs.writeFileSync(path.join(target, file), assetBytes(path.join(source, file)));
  }
  // Flutter's SVG renderer does not evaluate CSS media queries. Normalize only
  // these reviewed, bundled logos; desktop source bytes remain untouched.
  const nativeIcons = path.join(target, 'native-agent-brands');
  fs.mkdirSync(nativeIcons, {recursive:true});
  const agentBrands = require(path.join(client, 'components/panels/agent-brand.js'));
  for (const relative of new Set(Object.values(agentBrands.ICONS))) {
    if (!relative.endsWith('.svg')) continue;
    const name = path.posix.basename(relative);
    if (relative !== 'assets/agent-brands/' + name) throw Error('Unexpected runtime artwork path');
    let svg = assetBytes(path.join(client, relative)).toString('utf8')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/g,'');
    if (['pi.svg','chatgpt.svg'].includes(name)) svg = svg.replace(/class="(?:logo-mark|chatgpt-mark)"/g,'fill="#000"');
    fs.writeFileSync(path.join(nativeIcons,name),svg.replace(/[\t ]+$/gm,''));
  }
  const runtimeCatalogSha256 = hash(JSON.stringify(runtimeCatalog));
  const sourceHash = hash(JSON.stringify({files: records, runtimeCatalogSha256}));
  const assetHash = hash(sourceHash + ['draft-store.js', 'draft-adapter.js', 'access-adapter.js', 'acceptance-adapter.js', 'plugin-policy.js', 'bridge.js', 'snapshot.js', 'selection-adapter.js', 'form-select.js', 'form-select.css', 'workflow-adapter.js', 'session-adapter.js', 'delivery-preview.js', 'output-adapter.js', 'tool-viewer.js', 'tool-viewer.css', 'handoff-adapter.js', 'work-card-adapter.js', 'work-card.css', 'requirement-form.js', 'requirement-form.css', 'automation-form.js', 'automation-form.css', 'work-actions-adapter.js', 'library-picker.js', 'composer-size.js', 'composer-adapter.js', 'native-composer.js', 'native-composer.css', 'retry-adapter.js', 'read-only-adapter.js', 'locale-adapter.js', 'entry.js', 'mobile.css', 'brand-box.png', ...manifest.composerScripts, ...manifest.composerStyles]
    .map(file => hash(assetBytes(path.join(source, file)))).join(''));
  fs.writeFileSync(path.join(target, 'sources.json'), JSON.stringify({schema: 1, sourceHash, assetHash, runtimeCatalogSha256, files: records}, null, 2));
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="soduwork-conversation-source" content="${sourceHash}"><title>SoduWork · 对话</title>
${styles.map(file => `<link rel="stylesheet" href="pc/${file}?v=${assetHash}">`).join('\n')}
<link rel="stylesheet" href="mobile.css?v=${assetHash}"><link rel="stylesheet" href="native-composer.css?v=${assetHash}"><link rel="stylesheet" href="work-card.css?v=${assetHash}"><link rel="stylesheet" href="requirement-form.css?v=${assetHash}"><link rel="stylesheet" href="automation-form.css?v=${assetHash}"><link rel="stylesheet" href="tool-viewer.css?v=${assetHash}"><link rel="stylesheet" href="form-select.css?v=${assetHash}">${manifest.composerStyles.map(file => `<link rel="stylesheet" href="${file}?v=${assetHash}">`).join('\n')}</head><body>
<div id="conversationNotice" role="status" hidden></div>
<style>#conversationBoot:empty,html:has(#conversationBoot:empty) .nchat-opening { display:none; }</style>
<div id="conversationBoot" role="status"></div>
<main id="cpChat" aria-label="SoduWork 对话"></main>
<script src="bridge.js?v=${assetHash}"></script><script src="runner-events.js?v=${assetHash}"></script>
<script src="snapshot.js?v=${assetHash}"></script><script src="selection-adapter.js?v=${assetHash}"></script><script src="form-select.js?v=${assetHash}"></script><script src="requirement-form.js?v=${assetHash}"></script><script src="automation-form.js?v=${assetHash}"></script><script src="workflow-adapter.js?v=${assetHash}"></script><script src="session-adapter.js?v=${assetHash}"></script>
${scripts.map(file => `<script src="pc/${file}?v=${assetHash}"></script>` + (file.endsWith('/chat-plugin-mention-model.js') ? `<script src="plugin-policy.js?v=${assetHash}"></script>` : '') + (file.endsWith('/chat-draft-recovery.js') ? `<script src="draft-store.js?v=${assetHash}"></script><script src="draft-adapter.js?v=${assetHash}"></script>` : '') + (file.endsWith('/chat-session-controller.js') ? `<script src="access-adapter.js?v=${assetHash}"></script>` : '')).join('\n')}
<script src="handoff-adapter.js?v=${assetHash}"></script>
<script src="work-card-adapter.js?v=${assetHash}"></script>
<script src="work-actions-adapter.js?v=${assetHash}"></script>
<script src="library-picker.js?v=${assetHash}"></script><script src="composer-size.js?v=${assetHash}"></script><script src="composer-adapter.js?v=${assetHash}"></script>
<script src="delivery-preview.js?v=${assetHash}"></script>
<script src="output-adapter.js?v=${assetHash}"></script>
<script src="tool-viewer.js?v=${assetHash}"></script>
<script src="retry-adapter.js?v=${assetHash}"></script>
<script src="read-only-adapter.js?v=${assetHash}"></script>
<script src="locale-adapter.js?v=${assetHash}"></script>\n${manifest.composerScripts.map(file => `<script src="${file}?v=${assetHash}"></script>`).join('\n')}\n<script src="native-composer.js?v=${assetHash}"></script>
<script src="acceptance-adapter.js?v=${assetHash}"></script><script src="entry.js?v=${assetHash}"></script></body></html>`;
  fs.writeFileSync(path.join(target, 'index.html'), versionConversationAssets(html, target));
  return {sourceHash, files: records.length};
}
if (require.main === module) buildSharedConversation().then(value => console.log(JSON.stringify(value))).catch(error => {console.error(error.message); process.exitCode = 1;});
module.exports = {buildSharedConversation, formScripts, versionConversationAssets};
