'use strict';
const path = require('node:path');
const categories = new Set(['file.read', 'file.write', 'command.execute', 'tool.execute']);
const executables = new Set('bash sh zsh powershell pwsh cmd python python3 node npm npx pnpm yarn git go cargo make rg'.split(' '));
const subcommands = new Set('status diff log show add commit checkout switch branch test run build install lint version --version --help'.split(' '));
const clean = value => String(value || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 140);
const valid = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
function descriptor(key, row = {}) {
  return { key, action: categories.has(row.action) ? row.action : 'tool.execute', label: clean(row.label),
    revision: Number.isSafeInteger(row.revision) ? row.revision : 0 };
}
function describe(key, operation, revision) {
  const args = operation.arguments || {};
  const command = ['command.execute', 'terminal.execute', 'native.command'].includes(operation.action) ||
    operation.kind === 'execute' && typeof args.command === 'string';
  const action = command ? 'command.execute' : operation.kind === 'edit' ? 'file.write' :
    operation.kind === 'read' ? 'file.read' : operation.action;
  let label = '';
  if (action === 'file.read' || action === 'file.write') {
    const targets = Array.isArray(args.changes) ? args.changes.map(item => item?.path) : [];
    targets.push(operation.target || args.path || args.filePath);
    label = [...new Set(targets.filter(p => typeof p === 'string' && (path.isAbsolute(p) || path.win32.isAbsolute(p)))
      .map(p => p.split(/[\\/]/).filter(Boolean).slice(-2).join('/')))].slice(0, 3).join(', ');
  } else if (command && typeof args.command === 'string') {
    // Only allowlisted executable/subcommand names are retained. Everything
    // else, including arguments, environment variables and tokens, stays private.
    const words = args.command.trim().split(/\s+/, 2);
    const exe = path.win32.basename(words[0]).replace(/\.exe$/i, '').toLowerCase();
    if (executables.has(exe)) {
      const subcommand = words[1] || (Array.isArray(args.args) ? args.args[0] : '');
      label = exe + (subcommands.has(subcommand) ? ' ' + subcommand : '');
    }
  } else if (/^[a-z][a-z0-9_.-]{0,79}$/i.test(operation.tool || '')) label = operation.tool;
  return descriptor(key, {action, label, revision});
}
module.exports = { descriptor, describe, valid };
