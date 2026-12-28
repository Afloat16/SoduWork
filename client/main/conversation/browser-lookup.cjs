'use strict';

// Browser Use parses snapshots in an isolated temporary session. Only the host
// makes network requests: bind public DNS answers to HTTPS sockets and never
// navigate the browser to a search result, run page code or load subresources.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const run = require('node:util').promisify(require('node:child_process').execFile);
const { publicLookup } = require('../package-media-request.cjs');
const { publicUrl } = require('../personal-connectors/oauth-transport.cjs');
const nodeRuntime = require('../node-runtime.cjs');

const MODEL_CATALOGS = new Map([
  ['OpenAI', 'https://help.openai.com/en/articles/9624314-model-release-notes'],
  ['Anthropic Claude', 'https://www.anthropic.com/news'],
  ['Google Gemini', 'https://ai.google.dev/gemini-api/docs/changelog'],
  ['DeepSeek', 'https://api-docs.deepseek.com/updates/'],
  ['智谱 GLM', 'https://docs.bigmodel.cn/cn/update/new-releases'],
  ['Qwen', 'https://help.aliyun.com/zh/model-studio/models'],
]);
const SOFTWARE_RELEASES = new Map([
  ['Python latest stable release', 'https://www.python.org/downloads/'],
  ['Node.js latest stable release', 'https://nodejs.org/en/about/previous-releases'],
]);
const MAX_BYTES = 1024 * 1024;

async function read(url, signal, search = false) {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const response = await new Promise((resolve, reject) => {
    https.get(url, {
      lookup: publicLookup, agent: false, signal: deadline,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SoduWork/1.0; +https://github.com/mdiri-ai/SoduWork)',
        Accept: 'text/html', 'Accept-Encoding': 'identity' },
    }, resolve).once('error', reject);
  });
  try {
    const headers = response.headers;
    // Bing may send a regional redirect. Rebuild the known URL rather than
    // following a server-supplied path, parameters or other redirects.
    if (search && response.statusCode === 302 && headers.location?.startsWith('https://cn.bing.com/search?')) {
      return read(url.replace('https://www.bing.com/', 'https://cn.bing.com/'), signal);
    }
    if (response.statusCode !== 200 || !/^text\/html(?:;|$)/i.test(headers['content-type']) ||
        (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
        Number(headers['content-length']) > MAX_BYTES) return null;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      if ((bytes += chunk.length) > MAX_BYTES) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('base64');
  } finally { response.destroy(); }
}

// Fixed expression for browser.mjs eval. No page, query or URL is interpolated
// into the expression. Each detached template stays inert even for malformed HTML.
function extract() {
  return JSON.parse(document.querySelector('textarea').value).map(encoded => {
    const template = document.createElement('template');
    template.innerHTML = new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
    const page = template.content;
    if (document.body.id === 'search') {
      return [...page.querySelectorAll('li.b_algo h2 a[href]')].slice(0, 12)
        .map(a => a.getAttribute('href')).filter(url => url.length <= 2048);
    }
    const title = (page.querySelector('title, h1')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    page.querySelectorAll('script, style, nav, noscript, aside, footer, svg, template, [hidden]').forEach(el => el.remove());
    const root = page.querySelector('main, [role="main"]') || page.querySelector('article') || page;
    const text = [];
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = nodes.nextNode());) text.push(n.textContent);
    return {title, text: text.join(' ').replace(/\s+/g, ' ').trim().slice(0, 3000)};
  });
}

function resultUrls(links) {
  const sites = new Map();
  for (let link of links) {
    try {
      const target = new URL(link);
      if (target.hostname.endsWith('.bing.com') && target.pathname === '/ck/a') {
        const u = target.searchParams.get('u') || '';
        if (!u.startsWith('a1')) continue;
        link = Buffer.from(u.slice(2), 'base64url').toString('utf8');
      }
      const url = publicUrl(link.split('#')[0]);
      if (url.hostname.endsWith('.bing.com') || sites.has(url.hostname)) continue;
      sites.set(url.hostname, url.href);
      if (sites.size >= 4) break;
    } catch { /* Ignore private, insecure or malformed links. */ }
  }
  return [...sites.values()];
}

async function lookup({ skillDir, query, topic, signal }) {
  if (typeof skillDir !== 'string' || !path.isAbsolute(skillDir) || signal?.aborted || typeof query !== 'string' ||
      !/^[\p{L}\p{N} ._+-]{1,100}$/u.test(query)) return [];
  const timeout = AbortSignal.timeout(20000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const session = 'lookup-' + randomUUID();
  let dir, command, started = false;
  try {
    // The caller authorizes the installed guide. Reject symlink/junction
    // substitutions of either module in the executable chain as well.
    const scripts = path.join(await fs.realpath(path.dirname(skillDir)), path.basename(skillDir), 'scripts');
    for (const name of ['browser.mjs', 'browser-session.mjs']) {
      const file = path.join(scripts, name);
      if (path.relative(file, await fs.realpath(file)) || !(await fs.stat(file)).isFile()) return [];
    }
    const script = path.join(scripts, 'browser.mjs');
    const {node, env} = nodeRuntime.resolve({ minimum: 22 });
    const clean = Object.fromEntries(Object.entries(env).filter(([name]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|DISPLAY|ELECTRON_RUN_AS_NODE)$/i.test(name)));
    // Reuse the desktop probe, including per-user installations on Windows.
    const browser = require('./capabilities')._browserPath();
    if (browser && path.isAbsolute(browser)) clean.SODUWORK_BROWSER = browser;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soduwork-lookup-'));
    // Let Browser Use finish establishing ownership before close. Killing the
    // launcher during startup can orphan the detached browser it just started.
    command = args => run(node, [script, ...args, '--session', session], {
      cwd: dir, env: clean, timeout: args[0] === 'close' ? 4000 : 12000, maxBuffer: 128 * 1024, windowsHide: true,
    });
    async function parse(pages, mode) {
      // Only base64 data is written into the temporary file, never raw markup.
      const file = path.join(dir, mode + '.html');
      await fs.writeFile(file, '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
        '<body id="' + mode + '"><textarea>' + JSON.stringify(pages) + '</textarea>', {mode: 0o600});
      bounded.throwIfAborted();
      started = true;
      const {stdout} = await command(['eval', pathToFileURL(file).href, '(' + extract.toString() + ')()']);
      bounded.throwIfAborted();
      return JSON.parse(stdout);
    }
    const direct = SOFTWARE_RELEASES.get(query) || MODEL_CATALOGS.get(query.match(/^(.+) latest models$/)?.[1]);
    let urls = direct ? [direct] : [...MODEL_CATALOGS.values()];
    if (topic !== 'models' && !direct) {
      const results = await read('https://www.bing.com/search?q=' + encodeURIComponent(query), bounded, true);
      if (!results) return [];
      const [links] = await parse([results], 'search');
      urls = resultUrls(links);
    }
    const loaded = await Promise.all(urls.map(async url => ({url, data: await read(url, bounded).catch(() => null)})));
    const pages = loaded.filter(row => row.data);
    if (!pages.length) return [];
    const rows = await parse(pages.map(row => row.data), 'sources');
    return rows.map((row, index) => ({...row, url: pages[index].url}))
      .filter(row => row.title && row.text.length > 100 &&
        !/captcha|access denied|verify you are human|just a moment|page not found|^40[034]|验证码|安全验证/i.test(row.title));
  } catch { return []; }
  finally {
    if (started) await command(['close']).catch(() => {});
    if (dir) await fs.rm(dir, {recursive: true, force: true}).catch(() => {});
  }
}

module.exports = { lookup };
