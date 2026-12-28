// Incremental check for literal UI colors in desktop CSS and HTML.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
function isRendererStyle(file) {
  return /^client\/(?!node_modules\/|vendor\/|tests\/|e2e\/|examples\/|build\/).*\.(css|html)$/.test(file);
}
const literal = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\(|\b(?:white|black|red|blue|green|gray|grey|orange|purple|pink|yellow)\b/i;
const reserved = /^--(?:accent(?:-hover|-soft|-soft-2)?|ink(?:-[123])?|line|bg-[012]|ws-main-bg|workspace-surface|action-(?:primary|on-primary|subtle))$/;
function findings(source, file) {
  if (['client/theme/variables.css','client/theme/box-theme.css'].includes(file)) return [];
  const out = [];
  // Preserve offsets, including when stripping HTML outside style blocks.
  const blank = s => s.replace(/[^\n]/g,' ');
  let css = source;
  if (file.endsWith('.html')) {
    const chars = blank(source).split('');
    for (const m of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>|\bstyle\s*=\s*"([^"]*)"|\bstyle\s*=\s*'([^']*)'/gi)) {
      const body = m[1] ?? m[2] ?? m[3];
      const start = m.index + (m[1] != null ? m[0].indexOf('>') : m[0].indexOf(m[0].at(-1))) + 1;
      for (let i=0;i<body.length;i++) chars[start+i]=body[i];
      if (m[1] == null) chars[start+body.length]=';';
    }
    css = chars.join('');
  }
  css = css.replace(/\/\*[\s\S]*?\*\//g,blank);
  const normalize = s => s.trim().replace(/\s+/g,' ');
  // Scan only the immediately preceding comment, even on large stylesheets.
  const allowed = offset => /\/\*\s*theme-allow:\s*[^*\s][^*]*\*\/\s*$/.test(source.slice(Math.max(0,offset-512),offset));
  let selector = '', allowRule = false, line = 1, last = 0;
  for (const m of css.matchAll(/([^{};]*)([{};]|$)/g)) {
    if (m[2] === '{') {
      selector=normalize(m[1]);
      allowRule=allowed(m.index + m[1].search(/\S/));
      continue;
    }
    const d = /^\s*([\w-]+)\s*:\s*([\s\S]+)/.exec(m[1]);
    if (d && !allowRule) {
      const prop = d[1], value = normalize(d[2]);
      let color = value.replace(/url\([^)]*\)/gi,'');
      // A relative color derived from a theme token still follows the palette.
      color = color.replace(/\b(?:oklch|oklab|lab|lch|rgba?|hsla?|hwb|color)\(\s*from\s+(?=var\(\s*--)/gi,'');
      // A literal fallback in a token reference is allowed.
      while (/var\(\s*--[\w-]+/.test(color)) {
        const start = color.search(/var\(\s*--[\w-]+/);
        let depth = 1, end = start+4;
        while (depth && end < color.length) {
          if (color[end] === '(') depth++;
          if (color[end] === ')') depth--;
          end++;
        }
        if (depth) break;
        color = color.slice(0,start) + color.slice(end);
      }
      const fixed = /^(?:background(?:-color|-image)?|color|border(?:-.*)?|outline(?:-color)?|fill|stroke|box-shadow|--.*)$/i.test(prop) && literal.test(color);
      const invalidGradient = prop === 'background-color' && /var\(\s*--(?:ws-main-bg|workspace-surface|action-primary|action-subtle|control-track|action-outline|conversation-surface)\b/.test(value);
      if (reserved.test(prop) || fixed || invalidGradient) {
        const offset = m.index + m[1].search(/\S/);
        if (!allowed(offset)) {
          line += source.slice(last,offset).split('\n').length-1;
          last = offset;
          out.push({key:JSON.stringify([selector,prop,value]),line,prop,value});
        }
      }
    }
    if (m[2] === '}') { selector=''; allowRule=false; }
  }
  return out;
}
function added(before, after, file) {
  const counts = new Map();
  for (const {key} of findings(before,file)) counts.set(key,(counts.get(key)||0)+1);
  return findings(after,file).filter(({key})=>{
    if (!counts.get(key)) return true;
    counts.set(key,counts.get(key)-1);
    return false;
  });
}
function run(args) {
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:32*1024*1024});
  const staged = args[0]==='--staged';
  if (args.length && !(staged && args.length===1 || args[0]==='--base' && args.length===2))
    throw Error('Usage: check-theme.cjs [--staged | --base <ref>]');
  const base = git('rev-parse','--verify','--end-of-options',(args[1]||'HEAD')+'^{commit}').trim();
  const names = git('diff','--name-only','--diff-filter=ACMRT','-z','--no-renames',...(staged?['--cached']:[]),base,'--','client/').split('\0');
  if (!staged) names.push(...git('ls-files','--others','--exclude-standard','-z','--','client/').split('\0'));
  const tracked = new Set(git('ls-tree','-r','--name-only','-z',base,'--','client/').split('\0'));
  let checked=0, errors=0;
  for (const file of new Set(names)) {
    if (!isRendererStyle(file)) continue;
    const old = tracked.has(file) ? git('show',base+':'+file) : '';
    const current = staged ? git('show',':'+file) : fs.readFileSync(path.join(root,file),'utf8');
    checked++;
    for (const {line,prop,value} of added(old,current,file)) {
      console.error(file+':'+line+' '+prop+': '+value.slice(0,100));
      errors++;
    }
  }
  console.log('Desktop theme check: '+checked+' files, '+errors+' new issues.');
  if (errors) {
    console.error('Use theme tokens, background for gradients, or document an intentional exception. See client/README.md.');
    process.exitCode=1;
  }
}
if (require.main===module) run(process.argv.slice(2));
module.exports={added,isRendererStyle};
