// Run from a clean npm directory as documented in vendor/markdown/README.md.
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require(require.resolve('esbuild', { paths: [process.cwd()] }));
const output = path.resolve(__dirname, '../vendor/markdown');

async function build() {
  // The desktop uses only Highlights and its two built-in Pierre themes. Avoid
  // bundling the alternative Shiki runtime and every unused theme and grammar.
  const result = await esbuild.build({
    stdin: {
      contents: 'export { FileDiff, VirtualizedFileDiff, Virtualizer, parseDiffFromFile, i18n } from "@pierre/diffs"',
      resolveDir: process.cwd()
    },
    bundle: true, minify: true, platform: 'browser', target: 'chrome130',
    // Escape literal tabs and newlines inside strings for cross-platform checkouts.
    supported: { 'template-literal': false },
    format: 'iife', globalName: 'PierreDiffs', metafile: true, write: false,
    plugins: [{
      name: 'desktop-highlights',
      setup(b) {
        b.onResolve({ filter: /^(@pierre\/theming\/themes|shiki\/core|\.\/backends\/shiki\.js)$/ },
          args => ({ path: args.path, namespace: 'unused' }));
        b.onLoad({ filter: /.*/, namespace: 'unused' }, () => ({ contents: 'export {}' }));
        b.onLoad({ filter: /[\\/]highlights[\\/]dist[\\/]themes[\\/]loader\.js$/ }, args => ({
          contents: "export const themes = { 'pierre-light': () => import('@pierre/highlights/themes/pierre-light'), 'pierre-dark': () => import('@pierre/highlights/themes/pierre-dark') }",
          resolveDir: path.dirname(args.path)
        }));
      }
    }]
  });

  const packages = new Set();
  for (const [file, meta] of Object.entries(Object.values(result.metafile.outputs)[0].inputs)) {
    const dir = file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/);
    if (dir && meta.bytesInOutput) packages.add(dir[0]);
  }
  const notices = [];
  for (const dir of [...packages].sort()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json')));
    const files = fs.readdirSync(dir).filter(f => /^(license|notice)(\..*)?$/i.test(f)).sort();
    if (!files.some(f => /^license/i.test(f))) throw new Error('Missing license for ' + dir);
    notices.push(pkg.name + '@' + pkg.version + ' (' + pkg.license + ')',
      ...files.map(f => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').trimEnd()));
  }
  fs.writeFileSync(path.join(output, 'LICENSE.pierre-diffs'), notices.join('\n\n') + '\n');
  fs.writeFileSync(path.join(output, 'pierre-diffs.min.js'), result.outputFiles[0].contents);
}
build().catch(error => { console.error(error); process.exitCode = 1; });
