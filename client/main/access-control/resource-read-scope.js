'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { canonical, within, protectedPath } = require('./policy');
const SECRET = /(?:^|[\\/])(?:credentials?(?:\.[^\\/]+)?|auth\.json|tokens?\.json|id_(?:rsa|dsa|ecdsa|ed25519))(?:$|[\\/])|\.(?:pem|key|p12|pfx)$/i;

// Runtime-only capability, built from the trusted resource loader/materializer.
// Never restore these roots from a transcript, tool arguments or accessPolicy.
const pinnedRoots = new WeakMap();
const rootKey = dir => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
function stillPinned(root) {
  if (!root || canonical(root.source) !== root.target || canonical(root.target) !== root.target) return false;
  const stat = fs.statSync(root.target);
  return stat.dev === root.dev && stat.ino === root.ino;
}

function create(roots = [], previousScope) {
  const entries = new Map();
  const previous = pinnedRoots.get(previousScope);
  for (const input of roots) {
    try {
      if (typeof input !== 'string' || !path.isAbsolute(input)) continue;
      const source = path.resolve(input);
      const key = rootKey(source);
      if (entries.has(key)) continue;
      if (previous?.has(key)) {
        entries.set(key, previous.get(key));
        continue;
      }
      const target = canonical(source);
      const stat = fs.statSync(target);
      if (!stat.isDirectory()) continue;
      entries.set(key, { source, target, dev: stat.dev, ino: stat.ino });
    } catch { /* Missing resources cannot grant access. */ }
  }
  const pins = [...entries.values()];
  function contains(source, target) {
    return pins.some(root => [source, target].some(file =>
      within(root.source, file) || within(root.target, file)));
  }
  function allows(source, target) {
    return pins.some(root => {
      try {
        if (!within(root.target, target)) return false;
        const base = within(root.source, source) ? root.source
          : within(root.target, source) ? root.target : null;
        if (!base) return false;
        // Pin both the installed directory and each resolved read target. A
        // junction replaced after loading must not expand a running grant.
        if (!stillPinned(root)) return false;
        if ([path.relative(base, source), path.relative(root.target, target)]
          .some(relative => protectedPath(relative, false) || SECRET.test(relative))) return false;
        const stat = fs.statSync(target);
        return stat.isFile() || stat.isDirectory();
      } catch { return false; }
    });
  }
  const scope = Object.freeze({ contains, allows, hasRoot(dir) {
    try { return stillPinned(entries.get(rootKey(dir))); } catch { return false; }
  } });
  pinnedRoots.set(scope, entries);
  return scope;
}

function fromSkills(skills = [], previousScope) {
  const previous = pinnedRoots.get(previousScope);
  const byTarget = new Map();
  for (const pin of previous?.values() || []) byTarget.set(rootKey(pin.target), pin.source);
  return create(skills.flatMap(skill => {
    try {
      const file = skill.filePath;
      if (!path.isAbsolute(file || '') || path.basename(file).toLowerCase() !== 'skill.md') return [];
      const root = path.dirname(file);
      const key = rootKey(root);
      if (previous?.has(key)) return [root];
      // SDK discovery can switch from the original junction to its native path.
      // Keep the grant tied to the originally approved installation in both cases.
      if (byTarget.has(key)) return [byTarget.get(key)];
      return within(canonical(root), canonical(file)) && fs.statSync(file).isFile() ? [root] : [];
    } catch { return []; }
  }), previousScope);
}

function combine(...scopes) {
  return Object.freeze({
    contains: (source, target) => scopes.some(scope => scope?.contains(source, target)),
    allows: (source, target) => scopes.some(scope => scope?.allows(source, target)),
  });
}
module.exports = { create, fromSkills, combine };
