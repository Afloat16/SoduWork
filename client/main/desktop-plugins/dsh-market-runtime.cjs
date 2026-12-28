'use strict';

// Loaded only by the dedicated native extension worker. Let the installed
// harness resolve package peers, patch order, service injection and disposal.
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

// DSH's merged tools registry drops the registering context. Observe only
// successful direct registrations while this dedicated worker boots the
// selected profile. Never guess from a tool's name, description or prefix.
async function bootWithOrigins(run, ToolsService) {
  const registrations = new Map();
  const prototype = ToolsService?.prototype;
  const method = prototype && Object.getOwnPropertyDescriptor(prototype, 'register');
  if (!method?.writable || typeof method.value !== 'function') return { ...await run(), registrations };
  prototype.register = function (tool) {
    const result = method.value.apply(this, arguments);
    // Re-registration, even after disposal, makes a name ambiguous.
    let fiber;
    try { fiber = this.ctx?.fiber; } catch { /* Unavailable on some DSH versions. */ }
    registrations.set(tool.name, registrations.has(tool.name) ? null : { tool, fiber });
    return result;
  };
  try {
    return { ...await run(), registrations };
  } finally {
    prototype.register = method.value;
  }
}

function toolOrigin(ctx, registration, tool) {
  if (registration?.tool !== tool) return;
  try {
    const { fiber } = registration;
    const entry = fiber?.entry;
    // The loader and service can see different Cordis proxies of one fiber.
    if (fiber?.uid == null || entry?.fiber?.uid !== fiber.uid) return;
    const pkg = ctx.get('pluginPackages')?.packageOf(entry.options.name, entry.parent.tree.ctx.baseUrl);
    const profile = ctx.get('profileContext');
    if (!pkg?.version || !profile?.startedBundles?.includes(pkg.name) ||
        path.relative(path.join(profile.dir, 'node_modules', pkg.name), pkg.dir)) return;
    return { pluginName: pkg.name, pluginVersion: pkg.version };
  } catch {
    // An older loader or an unsupported registration stays unscoped.
    return;
  }
}

// Check again inside the execution process. Nothing from a changed profile
// should run between the desktop confirmation and the first tool call.
function verifyBundles(boot, root, expected) {
  const profileDir = path.join(process.env.DSH_HOME, 'profiles', 'soduwork');
  const { manifest, dependencies } = boot.readProfilePlugins({
    binName: 'dsh', profileDir, installAnchor: path.join(root, 'package.json'),
  });
  const active = dependencies.filter(row => row.enabled && row.bundle);
  const names = manifest.dsh.profile.bundles.filter(name => name !== '@deepseek-ai/dsh-base');
  const pins = new Map(expected?.map(row => [row.name, row.version]));
  if (!pins.size || pins.size !== expected.length || active.length !== pins.size ||
      names.length !== pins.size || new Set(names).size !== pins.size || names.some(name => !pins.has(name)) ||
      active.some(row => !row.version || pins.get(row.name) !== row.version || !pins.delete(row.name))) {
    throw Object.assign(Error('DSH_PROFILE_CHANGED'), { code: 'DSH_PROFILE_CHANGED' });
  }
}

async function launch(root, expected) {
  const load = file => import(pathToFileURL(path.join(root, file)).href);
  const official = name => load('node_modules/@deepseek-ai/dsh-' + name + '/lib/index.js');
  const [{ runProfile }, boot, { parameterSchemaSpecToJsonSchema, ToolsService }] =
    await Promise.all([load('lib/profile-boot.js'), official('app-boot'), official('tools')]);
  const environment = boot.loadLayeredEnv('dsh');
  const run = profile => runProfile({ profile, environment, args: [], patchFiles: [] });
  // Build a clean reference with this exact DSH version. Its built-in tools
  // (shell, edits, host jobs, etc.) must never become extension grants.
  const reference = 'soduwork-reference-' + randomUUID();
  const dir = path.join(process.env.DSH_HOME, 'profiles', reference);
  await fs.mkdir(dir, { recursive: true });
  let base;
  const excluded = new Set();
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
      private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }));
    await fs.writeFile(path.join(dir, 'cordis.patch.yml'), '[]\n');
    base = await run(reference);
    for (const item of base.ctx.get('tools').getAll()) excluded.add(item.name);
  } finally {
    await base?.ctx.fiber.dispose();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }

  verifyBundles(boot, root, expected);
  const { ctx, registrations } = await bootWithOrigins(() => run('soduwork'), ToolsService);
  const dispose = () => ctx.fiber.dispose();
  try {
    const registry = ctx.get('tools');
    const bindings = new Map();
    const tools = [];
    for (const tool of registry.getAll()) {
      if (excluded.has(tool.name) || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(tool.name)) continue;
      // A bundle may also register session-only tools or change the root
      // registry. Only individually addressable JSON tools are portable.
      try {
        const inputSchema = parameterSchemaSpecToJsonSchema(tool.parameters || {});
        if (Buffer.byteLength(JSON.stringify(inputSchema)) > 16384) continue;
        bindings.set(tool.name, tool);
        tools.push({ name: tool.name, inputSchema, description: String(tool.description || '').slice(0, 512),
          ...toolOrigin(ctx, registrations.get(tool.name), tool) });
      } catch { /* Unsupported schemas remain available to native DSH consumers. */ }
    }
    return {
      tools, dispose,
      async invoke({ name, args }, signal) {
        if (!bindings.has(name) || registry.get(name) !== bindings.get(name)) throw Error('Tool changed');
        signal.throwIfAborted();
        // Go through the native execution pipeline, including its guards and
        // restrictions. No fabricated Agent or session and no direct execute().
        const batch = await registry.execute({ signal, calls: [
          { type: 'tool_call', id: randomUUID(), name, arguments: args },
        ] });
        const result = batch.results[0]?.result;
        if (!result || result.isError) throw Error('Extension rejected the call');
        return { value: result.value ?? result.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') };
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

module.exports = { launch };
