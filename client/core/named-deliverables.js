/* A filename in a final reply can nominate only an independently verified file. */
(function (global) {
  'use strict';
  const KINDS = Object.freeze({
    '.docx': 'document',
    '.doc': 'document',
    '.odt': 'document',
    '.rtf': 'document',
    '.pages': 'document',
    '.pptx': 'presentation',
    '.ppt': 'presentation',
    '.odp': 'presentation',
    '.xlsx': 'spreadsheet',
    '.xls': 'spreadsheet',
    '.ods': 'spreadsheet',
    '.numbers': 'spreadsheet',
    '.csv': 'spreadsheet',
    '.tsv': 'spreadsheet',
    '.pdf': 'pdf',
    '.html': 'website',
    '.htm': 'website',
    '.png': 'image',
    '.jpg': 'image',
    '.jpeg': 'image',
    '.webp': 'image',
    '.gif': 'image',
    '.svg': 'image',
    '.mp4': 'video',
    '.webm': 'video',
    '.mov': 'video',
    '.m4v': 'video',
    '.ogv': 'video',
    '.mp3': 'audio',
    '.wav': 'audio',
    '.ogg': 'audio',
    '.m4a': 'audio',
    '.aac': 'audio',
    '.flac': 'audio',
    '.zip': 'archive',
    '.skill': 'archive',
    '.7z': 'archive',
    '.tar': 'archive',
    '.gz': 'archive',
    '.md': 'document',
    '.markdown': 'document',
    '.txt': 'document',
    '.json': 'file',
  });
  const PROCESS_DIRS = new Set([
    'src', 'source', 'test', 'tests', 'spec', 'specs', 'coverage',
    'node_modules', '.git', '.pi', '.soduwork', 'log', 'logs', 'tmp', 'temp',
  ]);
  const PROCESS_FILES = new Set([
    'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
    'bun.lockb', 'pyproject.toml', 'requirements.txt', 'code-review.json',
    'delivery-review.json', 'workflow-decision.json',
    'readme.md', 'readme.txt', 'changelog.md', 'license.txt', 'agents.md', 'contributing.md',
  ]);
  const PROCESS_PREFIXES = [
    'tsconfig', 'vite.config', 'webpack.config', 'eslint.config',
    'test-result', 'coverage',
  ];
  const PROCESS_WORDS = [
    'test', 'spec', 'fixture', 'mock', 'cache', 'debug', 'trace', 'log',
    'screenshot', 'screen-shot', 'command-output', 'terminal-output',
    'browser-output', 'tool-output', '\u4e34\u65f6', '\u8349\u7a3f',
    '\u622a\u56fe',
  ];
  // A deliverable title can legitimately name a test plan or a testing tool.
  // Treat Chinese testing terms as process evidence only when
  // it names a report/result, matching the server-side delivery classifier.
  const PROCESS_PHRASES = ['\u6d4b\u8bd5\u62a5\u544a', '\u6d4b\u8bd5\u7ed3\u679c',
    '\u6d4b\u8bd5\u8bc1\u636e', '\u9a8c\u6536\u62a5\u544a', '\u9a8c\u6536\u8bc1\u636e'];

  function extension(value) {
    const name = String(value || '').replace(/\\/g, '/').split('/').pop();
    const at = name.lastIndexOf('.');
    return at > 0 ? name.slice(at).toLowerCase() : '';
  }
  function kindOf(value) {
    return KINDS[extension(value)] || '';
  }
  function isProcessName(value) {
    const text = String(value || '').toLowerCase();
    if (PROCESS_PHRASES.some((phrase) => text.includes(phrase))) return true;
    return PROCESS_WORDS.some((word) => {
      // Keep short ASCII markers boundary-aware so names like “latest.md” do
      // not become process evidence merely because they contain “test”.
      if (/^[a-z0-9-]+$/.test(word)) {
        const escaped = word.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');
        return new RegExp('(^|[^a-z0-9])' + escaped + '([^a-z0-9]|$)', 'i').test(text);
      }
      return text.includes(word);
    });
  }

  function inProcessDirectory(relative) {
    return relative.toLowerCase().split('/').slice(0, -1).some(part => PROCESS_DIRS.has(part));
  }

  function isProcess(file) {
    const rel = String(file.relative || file.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const name = rel.split('/').pop().toLowerCase();
    const stem = name.replace(/\.[^.]+$/, '');
    const configured = PROCESS_FILES.has(name) ||
      PROCESS_PREFIXES.some((prefix) => {
        return stem === prefix || stem.startsWith(prefix + '.');
      });
    // Browser verification commonly uses numbered shots. Classify them here,
    // once, so the artifact index and every runtime's UI receive the same flag.
    // A delivery manifest can still explicitly declare a requested screenshot.
    const verificationShot = kindOf(name) === 'image' &&
      /^(?:verify|verification)[-_.](?:(?:shot|frame)(?:[-_.]?\d+)?|top|bottom|desktop|mobile|after[-_]click)$/i.test(stem);
    const jsonProcess = extension(name) === '.json' && (
      name.startsWith('.') || name === 'npm-shrinkwrap.json' ||
      /(?:^|[-_.])(?:config|settings|lock|credentials?|secrets?|auth|tokens?|service[-_]account)(?:[-_.]|$)/i.test(stem) ||
      rel.split('/').slice(0, -1).some(part => part.startsWith('.') || /^(?:cache|config|configs|settings)$/i.test(part))
    );
    // A test plan is a user-facing document. Other evidence markers on the
    // same file (such as "test-plan-screenshot") still apply.
    const processStem = ['document', 'pdf'].includes(kindOf(name))
      ? stem.replace(/(?<![a-z0-9])test[-_ ]plans?(?![a-z0-9])/ig, '') : stem;
    return inProcessDirectory(rel) || configured || verificationShot || jsonProcess || isProcessName(processStem);
  }
  // A weak filename reference cannot turn build inputs, helpers or secrets
  // into a delivery. An explicit manifest can still declare custom formats.
  const supportingExtensions = new Set((
    'js jsx ts tsx mjs cjs mts cts css scss less map woff woff2 ttf otf eot vue svelte ' +
    'py pyc pyo rb php pl sh bash zsh fish cmd bat ps1 psm1 psd1 lua c cc cpp h hpp cs go rs java class kt swift ' +
    'exe dll dylib so o obj pdb log err out tmp bak lock env ini toml cfg conf pem key pfx p12 crt cer keystore sqlite sqlite3 db'
  ).split(' '));
  function generic(relative) {
    const name = String(relative || '').replace(/\\/g, '/');
    const suffix = extension(name).slice(1);
    return Boolean(name && !name.split('/').some(part => !part || part.startsWith('.')) &&
      /^[a-z\d][a-z\d_-]{0,15}$/i.test(suffix) && !supportingExtensions.has(suffix) &&
      !/(?:^|\/)(?:credentials?|secrets?|auth|tokens?|settings|configs?)(?:[._/-]|$)/i.test(name) &&
      !isProcess({ relative: name }));
  }
  function siteAsset(relative) {
    return /(?:^|\/)(?:assets?|static|images?|fonts?|styles?)\//i.test(String(relative || '').replace(/\\/g, '/'));
  }

  // Match an exact workspace-relative (or absolute) filename in visible prose.
  // A suffix of a URL, a longer filename or a path in another directory is not
  // a reference to a local file. Inline code can quote names containing spaces.
  function namesFile(prose, name) {
    if (!name) return false;
    for (let index = prose.indexOf(name); index >= 0; index = prose.indexOf(name, index + name.length)) {
      const before = prose[index - 1], end = index + name.length, after = prose[end];
      if (before && !/[\s([{<“‘「『《【，。：；、!?！？"',;:]/u.test(before)) continue;
      if (!after || /[\s)\]}>”’」』》】，。：；、!?！？"',;:]/u.test(after) ||
          after === '.' && !/[\p{L}\p{N}_.%~-]/u.test(prose[end + 1] || '')) return true;
    }
    return false;
  }
  const authoringPlugins = new Set(['local:app-developer', 'local:plugin-builder', 'local:skill-studio']);
  function packageAuthoring(plugins) {
    return Array.isArray(plugins) && plugins.some(item => authoringPlugins.has(item?.pluginId || item));
  }
  const api = { generic, siteAsset, kindOf, inProcessDirectory, isProcess, namesFile, packageAuthoring };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.ChatNamedDeliverables = api;
})(typeof window !== 'undefined' ? window : globalThis);
