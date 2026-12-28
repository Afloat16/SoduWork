'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A third-party-shaped, offline fixture. Neither the tool name nor the
// package is part of the desktop's provider registry or shipped DSH.
function writeBundle(home) {
  const name = 'soduwork-fixture-greeter';
  const dir = path.join(home, 'profiles/soduwork');
  const pkg = path.join(dir, 'node_modules', name);
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    private: true, dependencies: { [name]: '1.0.0' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', name] } },
  }));
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), '[]\n');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  fs.writeFileSync(path.join(pkg, 'cordis.patch.yml'), '- insert:\n    - id: sw-fixture-greeter\n      name: ' + name + '\n');
  fs.writeFileSync(path.join(pkg, 'index.js'), [
    "export const name = 'sw-fixture-greeter';",
    "export const inject = ['tools'];",
    'export function apply(ctx) {',
    '  ctx.tools.register({',
    "    name: 'fixture_hello', description: 'Greet the sample user',",
    "    parameters: { who: { type: 'string', required: true } },",
    "    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },",
    "    async execute({who}) { return 'Hello ' + who; },",
    '  });',
    '}',
  ].join('\n'));
  return name;
}
module.exports = { writeBundle };
