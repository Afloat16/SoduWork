'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { canonical, within } = require('../access-control/policy');
const resourceReads = require('../access-control/resource-read-scope');
const { verifySkills } = require('./session-resources');

function same(left = [], right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function refresh(ctx, cancelled) {
  const { opts } = ctx;
  if (typeof opts.resolveEnabledSkills !== 'function') return;
  const catalog = await opts.resolveEnabledSkills(ctx.turnQueue?.active()?.id);
  if (cancelled()) return;
  if (![catalog?.skillDirs, catalog?.optionalSkillDirs, catalog?.capabilityIds].every(Array.isArray))
    throw Error('无法确认当前技能授权');
  const { skillDirs, optionalSkillDirs, capabilityIds } = catalog;
  if (!same(opts.skillDirs, skillDirs) || !same(opts.optionalSkillDirs, optionalSkillDirs)) {
    const { resources, piSession } = ctx;
    const loader = resources.resourceLoader;
    const previous = loader.getSkills();
    // The SDK adds extension resources during bind. Keep their original rows
    // even when an enabled package temporarily shadows an extension by name.
    const extensions = resources.extensionSkills || previous.skills.filter(row =>
      !resources.skillCatalogRoots.contains(row.filePath, row.filePath));
    const roots = resourceReads.create(skillDirs, resources.skillCatalogRoots);
    const loadable = skillDirs.filter(dir => {
      if (!roots.hasRoot(dir)) return false;
      const guide = path.join(dir, 'SKILL.md');
      try { return !fs.existsSync(guide) || within(canonical(dir), canonical(guide)); }
      catch { return false; }
    });
    const loaded = ctx.sdk.loadSkills({ cwd: ctx.effectiveCwd, agentDir: ctx.prep.agentDir,
      skillPaths: loadable, includeDefaults: false });
    const warnings = [];
    const enabled = verifySkills(skillDirs, loaded, { optionalSkillDirs, warnings });
    const byName = new Map(enabled.map(row => [row.name, row]));
    for (const row of extensions) if (!byName.has(row.name)) byName.set(row.name, row);
    const skills = [...byName.values()];
    const readScope = resourceReads.fromSkills([...enabled, ...extensions], resources.skillReadScope);
    const original = loader.getSkills;
    loader.getSkills = () => ({ skills, diagnostics: loaded.diagnostics });
    try { piSession.setActiveToolsByName(piSession.getActiveToolNames()); }
    catch (error) { loader.getSkills = original; throw error; }
    resources.extensionSkills = extensions;
    resources.skillCatalogRoots = roots;
    resources.skillReadScope = readScope;
    resources.skills = Object.freeze(skills.map(row => row.name));
    resources.skillWarnings = Object.freeze(warnings);
    opts.skillDirs = skillDirs;
    opts.optionalSkillDirs = optionalSkillDirs;
  }
  if (!same(opts.capabilityIds, capabilityIds)) opts.capabilityIds = capabilityIds;
}

module.exports = { refresh };
