/* Desktop companions are trusted data contributions. The shell owns interaction,
   task state and persistence. Manifests cannot grant executable capabilities. */
(function (host) {
  'use strict';

  const catalog = new Map();
  const base = 'assets/pet-skins/companions/';
  const states = Object.freeze(['resting', 'ready', 'working', 'complete']);

  function register(manifest) {
    const item = { width: 72, height: 72, renderer: 'static', group: 'still', ...manifest };
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(item.id) || !item.name || catalog.has(item.id) ||
        !['still', 'animal', 'assistant', 'pixel'].includes(item.group) ||
        !['static', 'three', 'pixel'].includes(item.renderer) ||
        ![item.width, item.height].every(n => Number.isInteger(n) && n > 0 && n <= 256)) {
      throw new Error('Invalid or duplicate desktop companion: ' + item.id);
    }
    item.capabilities = Object.freeze({
      gaze: item.renderer === 'static' ? 'none' : 'eyes',
      speech: item.renderer !== 'static'
    });
    catalog.set(item.id, Object.freeze(item));
  }

  // Keep the brand and multicolor artwork shared with their existing sources.
  register({ id: 'soduwork-logo', name: 'SoduWork' });
  register({ id: 'box-biz', name: '五彩盒子' });
  for (const [id, name] of [['mint-mailbox', '薄荷邮盒'], ['moonlight-box', '月光宝盒']]) {
    register({ id, name, character: 'box', portrait: base + id + '.png' });
  }

  // The picker uses short local clips rendered from the rigs. Only the
  // selection and the active overlay ever allocate WebGL contexts.
  for (const [id, name, group, width] of [
    ['soduwork-signature', '背包海獭', 'animal', 144],
    // Keep the original ID so saved and synced selections follow Pudding Tabby.
    ['red-panda', '布丁橘猫', 'animal', 136],
    ['basketball-chick', '灌篮仔', 'animal', 136],
    ['office-hamster', '加班仓鼠', 'animal', 144],
    ['tianqing', '天青', 'assistant', 96],
    ['yaochuan', '曜川', 'assistant', 96],
    ['silver-boy', '银蓝少年', 'assistant', 120],
    ['silver-girl', '银蓝少女', 'assistant', 120]
  ]) {
    register({ id, name, group, renderer: 'three', width, height: 152,
      portrait: base + id + '.png', clip: base + id + '.webp', poses: base + id + '-poses.webp' });
  }

  for (const [id, name] of [
    ['pixel-courier', '橘子邮差'], ['pixel-coder', '薄荷极客'],
    ['pixel-bot', '星屏小瓦'], ['pixel-fox', '团尾小狐']
  ]) {
    register({ id, name, group: 'pixel', renderer: 'pixel', width: 144, height: 144,
      portrait: base + id + '.png', poses: base + id + '-poses.png', atlas: base + id + '-atlas.png' });
  }

  // Resolve retired choices locally without rewriting a synced preference.
  const replacements = new Map([
    ['bear-vivid', 'soduwork-logo'], ['diamond-ice', 'soduwork-logo'],
    ['bear-ruby', 'soduwork-logo'], ['jade-orb', 'soduwork-logo'],
    ['penguin', 'soduwork-signature'], ['floating-boy', 'yaochuan'], ['floating-girl', 'tianqing'],
    ['fairy', 'tianqing'], ['robot', 'yaochuan'], ['headset', 'tianqing'], ['space-bot', 'yaochuan']
  ]);

  function legacyCompanions() {
    if (typeof SkinRegistry === 'undefined') return [];
    return SkinRegistry.getSelectableSkins().filter(s => s._remote && !catalog.has(s.id) && !replacements.has(s.id)).map(s => ({
      id: s.id, name: s.name, group: 'still', renderer: 'static', width: 72, height: 72,
      remote: true, character: s.character
    }));
  }

  function get(id) {
    return catalog.get(id) || legacyCompanions().find(c => c.id === id) || null;
  }

  function current(config) {
    const id = config.petStyleId || (typeof SkinRegistry !== 'undefined'
      ? SkinRegistry.resolveSkin(config).id : config._lastSkinId);
    return get(replacements.get(id) || id) || catalog.get('soduwork-logo');
  }

  host.CompanionRegistry = Object.freeze({
    states, get, current,
    list: () => [...catalog.values(), ...legacyCompanions()],
    mount(container, id, options = {}) {
      const item = get(id) || catalog.get('soduwork-logo');
      return host.CompanionRenderer.mount(container, item, options);
    }
  });
})(globalThis);
