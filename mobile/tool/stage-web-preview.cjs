'use strict';

// Stage generated web files only. Never read user profiles or deployment secrets.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');

const mobileRoot = path.resolve(__dirname, '..');
const repositoryRoot = path.resolve(mobileRoot, '..');
const webRoot = path.join(mobileRoot, 'build', 'web');
const baseHref = '/mobile-preview/';
const arguments_ = process.argv.slice(2);
const offlinePreview = arguments_.includes('--offline-preview');
const webDev = arguments_.includes('--web-dev');
if (webDev && offlinePreview) throw new Error('Choose one entry target');
const hubValue = arguments_.find(value => !['--offline-preview', '--web-dev'].includes(value)) || '';
if ((offlinePreview || webDev) && hubValue) throw new Error('Offline preview cannot have a Hub endpoint');
let hub = '';
if (hubValue) {
  const url = new URL(hubValue);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Hub must be an HTTPS origin without credentials, path or parameters');
  }
  hub = url.origin;
}

if (!offlinePreview) {
  // Built from the current desktop sources before hashing/staging the candidate.
  childProcess.execFileSync(process.execPath, [path.join(__dirname, 'build-shared-conversation.cjs')], {cwd: repositoryRoot, stdio: 'pipe'});
}
const index = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
if (!index.includes('<base href="' + baseHref + '">')) {
  throw new Error('Build with --base-href=/mobile-preview/ before staging');
}
const bootstrap = fs.readFileSync(path.join(webRoot, 'flutter_bootstrap.js'), 'utf8');
if (!/"useLocalCanvasKit"\s*:\s*true/.test(bootstrap)) {
  throw new Error('Build with --no-web-resources-cdn; preview must carry its renderer resources');
}
// The embedded Flutter loader defines this option even when unused. Check its
// actual final invocation, rather than rejecting the option's definition.
if (!/_flutter\.loader\.load\(\s*\);?\s*$/.test(bootstrap)) {
  throw new Error('Build with --pwa-strategy=none; preview must not register a service worker');
}
for (const relative of ['main.dart.js', 'canvaskit/canvaskit.wasm', 'manifest.json']) {
  if (!fs.statSync(path.join(webRoot, relative)).isFile()) throw new Error('Missing web file: ' + relative);
}

const candidateId = new Date().toISOString().replace(/[-:.]/g, '') + '-' + crypto.randomBytes(3).toString('hex');
const candidateRoot = path.join(mobileRoot, 'build', 'web-preview', candidateId);
const publicRoot = path.join(candidateRoot, 'public', 'mobile-preview');
fs.mkdirSync(publicRoot, { recursive: true });
const files = [];
function copyDirectory(source, target, relativePrefix = '') {
  for (const entry of fs.readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) throw new Error('Refusing symbolic link in web build');
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    const relative = relativePrefix + entry.name;
    if (entry.isDirectory()) {
      fs.mkdirSync(targetPath);
      copyDirectory(sourcePath, targetPath, relative + '/');
    } else if (entry.isFile()) {
      let bytes = fs.readFileSync(sourcePath);
      if (webDev && relative === 'index.html') {
        bytes = Buffer.from(bytes.toString('utf8').replace('</head>',
          '<meta name="soduwork-preview-build" content="' + candidateId + '">\n<script src="preview-refresh.js" defer></script>\n</head>'));
      }
      fs.writeFileSync(targetPath, bytes, { flag: 'wx' });
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const stagedHash = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
      if (sha256 !== stagedHash) throw new Error('Staged bytes do not match: ' + relative);
      files.push({ path: 'public/mobile-preview/' + relative, bytes: bytes.length, sha256 });
    } else {
      throw new Error('Unsupported web build entry: ' + relative);
    }
  }
}
copyDirectory(webRoot, publicRoot);
if (webDev) {
  const bytes = fs.readFileSync(path.join(mobileRoot, 'tool/preview-refresh.js'));
  fs.writeFileSync(path.join(publicRoot, 'preview-refresh.js'), bytes, {flag: 'wx'});
  files.push({path: 'public/mobile-preview/preview-refresh.js', bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')});
}
const sourceCommit = childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
const mobileChanges = childProcess.execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'mobile'], { cwd: repositoryRoot, encoding: 'utf8' });
const mobileVersion = fs.readFileSync(path.join(mobileRoot, 'pubspec.yaml'), 'utf8').match(/^version:\s*(\S+)/m)?.[1];
const metadata = {
  candidateId, builtAt: new Date().toISOString(), sourceCommit, mobileHasUncommittedChanges: Boolean(mobileChanges.trim()),
  mobileVersion, baseHref, hub: offlinePreview ? 'offline-preview-no-api' : webDev ? 'fixed-local-gateway' : hub || 'manual-entry',
  entryTarget: offlinePreview ? 'lib/preview_main.dart' : webDev ? 'lib/web_dev_main.dart' : 'lib/main.dart', rendererResources: 'local', serviceWorkerRegistration: false,
  acceptance: offlinePreview ? 'offline-interaction-only' : 'pending-full-test-and-iphone', fileCount: files.length,
  bytes: files.reduce((sum, file) => sum + file.bytes, 0)
};
fs.writeFileSync(path.join(candidateRoot, 'files.sha256.json'), JSON.stringify(files, null, 2) + '\n');
fs.writeFileSync(path.join(candidateRoot, 'candidate.json'), JSON.stringify(metadata, null, 2) + '\n');
console.log(JSON.stringify({ candidateRoot, ...metadata }, null, 2));
