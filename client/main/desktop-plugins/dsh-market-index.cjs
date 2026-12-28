'use strict';

// Worker only. The installed DSH supplies both the format reader and the
// install-spec builder. Nothing from a market listing is imported or executed.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

function fail(code) {
  throw Object.assign(Error(code), { code });
}

async function reader(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) fail('DSH_MARKET_UNAVAILABLE');
  const file = name => {
    const absolute = path.resolve(root, name);
    const real = fs.realpathSync.native(absolute);
    const relative = path.relative(root, real);
    if (path.isAbsolute(relative) || relative.startsWith('..' + path.sep) ||
        path.relative(absolute, real) !== '') fail('DSH_MARKET_UNAVAILABLE');
    return absolute;
  };
  const pkg = dir => JSON.parse(fs.readFileSync(file(path.join(dir, 'package.json')), 'utf8'));
  const runtime = pkg('.');
  const dir = 'node_modules/@deepseek-ai/dsh-plugin-market-index';
  const parser = pkg(dir);
  if (runtime.name !== '@deepseek-ai/dsh' || parser.name !== '@deepseek-ai/dsh-plugin-market-index' ||
      runtime.version !== parser.version) fail('DSH_MARKET_UNAVAILABLE');
  const entry = file(path.join(dir, 'lib/index.js'));
  const semver = require(file(createRequire(entry).resolve('semver')));
  const { parseMarketIndex, marketInstallTarget } = await import(pathToFileURL(entry).href);
  if (!semver.valid(runtime.version) || typeof parseMarketIndex !== 'function' ||
      typeof marketInstallTarget !== 'function') fail('DSH_MARKET_UNAVAILABLE');
  return { runtime: runtime.version, semver, parseMarketIndex, marketInstallTarget };
}

function localize(text, locale) {
  if (typeof text === 'string') return text;
  if (!text) return '';
  const tag = typeof locale === 'string' ? locale.toLowerCase().replaceAll('_', '-') : '';
  for (const key of [tag, tag.split('-')[0]]) {
    if (Object.hasOwn(text, key)) return text[key];
  }
  return text.en;
}

function words(text) {
  return typeof text === 'string' ? text : Object.values(text || {}).join('\n');
}

// A label can be shared by every listing. Index its translations once instead
// of duplicating a potentially long string in thousands of search documents.
function matchingIds(declarations) {
  const keys = Object.entries(declarations).map(([id, item]) => [id, words(item.title).toLowerCase()]);
  return needle => new Set(keys.filter(([, text]) => text.includes(needle)).map(([id]) => id));
}

async function createIndex({ root, source, data }) {
  const { runtime, semver, parseMarketIndex, marketInstallTarget } = await reader(root)
    .catch(() => fail('DSH_MARKET_UNAVAILABLE'));
  const { title: catalog, metadata, plugins } = parseMarketIndex(data, source);
  const categories = matchingIds(metadata.categories), labels = matchingIds(metadata.labels);
  const rows = new Map();
  const compatible = v => !v.engines.dsh ||
    semver.satisfies(runtime, v.engines.dsh, { includePrerelease: true });
  for (const plugin of plugins) {
    // DSH sorts by descending SemVer. It recommends prereleases only for
    // packages which have never published a stable release.
    const stable = plugin.versions.some(v => !semver.prerelease(v.version));
    const choice = plugin.versions.find(v => (!stable || !semver.prerelease(v.version)) && compatible(v));
    const { name, title, description, versions } = plugin;
    const { category, labels, keywords } = plugin.metadata;
    const text = [name, plugin.author, words(title), words(description), ...keywords].join('\n').toLowerCase();
    rows.set(name, { name, title, description, versions, choice, text, category, labels });
  }
  return {
    // The original market searches locally. Send bounded pages of just the
    // compatible npm choices; install specs remain in the management worker.
    marketPage({ locale, offset = 0 }) {
      const items = [];
      let index = 0;
      for (const row of rows.values()) {
        if (index++ < offset) continue;
        const v = row.choice;
        if (v?.source.type === 'npm') items.push({
          name: row.name, version: v.version, title: localize(row.title, locale).slice(0, 150),
          description: localize(row.description, locale).slice(0, 320),
          requirement: v.engines.dsh || null, category: row.category || '',
          categoryTitle: localize(metadata.categories[row.category]?.title, locale).slice(0, 80),
        });
        if (items.length >= 400) break;
      }
      return { items, next: index < rows.size ? index : null };
    },
    search({ query, locale, offset, limit } = {}) {
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
      const start = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
      const size = Number.isSafeInteger(limit) ? Math.min(50, Math.max(1, limit)) : 20;
      const items = [];
      const matchedCategories = needle && categories(needle), matchedLabels = needle && labels(needle);
      let total = 0;
      for (const row of rows.values()) {
        if (needle && !row.text.includes(needle) && !matchedCategories.has(row.category) &&
            !row.labels.some(label => matchedLabels.has(label))) continue;
        if (total++ < start || items.length >= size) continue;
        const v = row.choice || row.versions[0];
        items.push({ name: row.name, title: localize(row.title, locale).slice(0, 200) || row.name,
          description: localize(row.description, locale).slice(0, 512), version: v.version,
          compatible: Boolean(row.choice), engines: { ...v.engines }, source: { ...v.source } });
      }
      return { title: localize(catalog, locale).slice(0, 200), total, items };
    },
    resolve(name, version) {
      // Only an exact pair from this validated snapshot can become a target.
      const v = rows.get(name)?.versions.find(candidate => candidate.version === version);
      if (!v) fail('DSH_MARKET_VERSION_NOT_FOUND');
      if (!compatible(v)) fail('DSH_MARKET_INCOMPATIBLE');
      const { spec, registry } = marketInstallTarget(name, v);
      return { name, version, spec, registry, source: { ...v.source } };
    },
  };
}

module.exports = { createIndex };
