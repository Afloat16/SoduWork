/* Shared skin model for the overlay and workspace: catalog, current selection, and skin application.
   The workspace-only picker lives in skin-manager.js. Keep shared state available to startup migration,
   applyTheme(), and remote skin commands without loading the picker in the overlay. */

/* ---------- Compatibility aliases: retain TUBE_STYLES / SKINS for existing callers ---------- */
const TUBE_STYLES = (typeof SkinRegistry !== 'undefined')
  ? SkinRegistry.BUILTIN_TUBE_STYLES
  : {
      glass:   { name: '玻璃',   color: 'rgba(180,220,255,.55)', glow: 'rgba(180,220,255,.3)' },
      crystal: { name: '水晶',   color: 'rgba(200,230,255,.7)',  glow: 'rgba(220,240,255,.5)' },
      bamboo:  { name: '竹节',   color: '#c8b78a',               glow: 'rgba(200,183,138,.4)' },
      neon:    { name: '霓虹',   color: '#3a3a4a',               glow: 'rgba(255,90,180,.6)' },
      ink:     { name: '水墨',   color: '#2a2a35',               glow: 'rgba(80,80,100,.3)' }
    };

/* Proxy SKINS to the latest registry, including remote entries, and forward array methods. */
function _getSkins() {
  if (typeof SkinRegistry !== 'undefined') return SkinRegistry.getSkins();
  return [];
}
const SKINS = new Proxy({}, {
  get(_, prop) {
    const arr = _getSkins();
    if (prop === 'length') return arr.length;
    if (typeof prop === 'string' && /^\d+$/.test(prop)) return arr[Number(prop)];
    /* Forward array operations such as find, filter, map, and reduce. */
    if (typeof arr[prop] === 'function') return arr[prop].bind(arr);
    return arr[prop];
  }
});

function currentVisualStyle() {
  return cfg.visualStyle === 'minimal' ? 'minimal' : 'flow';
}

/* Current skin ID. */
function currentSkinId() {
  return typeof SkinRegistry !== 'undefined' ? SkinRegistry.resolveSkin(cfg).id : 'soduwork-logo';
}

// Old profiles chose one skin for both surfaces. Resolve that choice before
// changing a theme, or after restoring a full legacy snapshot. Do not save a
// first-paint default while a delayed Hub restore may still provide a choice.
function rememberPetStyle(config) {
  if (!config.petStyleId && typeof CompanionRegistry !== 'undefined') {
    config.petStyleId = CompanionRegistry.current(config).id;
  }
}

function refreshPetAppearance() {
  if (typeof applyPetVisible === 'function') applyPetVisible();
  if (typeof updatePet === 'function') updatePet();
  globalThis.CompanionHost?.sync?.();
  globalThis.refreshCompanionSettings?.();
}

function applyCompanionBehavior(partial) {
  // WinSync may still be delivering another window's edit to a different option.
  const stored = Store.latestPetBehavior();
  const current = CompanionBehavior.preferences({ petBehavior: stored });
  const next = CompanionBehavior.preferences({ petBehavior: { ...current, ...partial } });
  if (Object.keys(next).some(key => current[key] !== next[key])) {
    cfg.petBehavior = next;
    saveCfg('petBehavior');
  } else if (stored) {
    cfg.petBehavior = current;
  }
  globalThis.CompanionHost?.sync?.();
  globalThis.refreshCompanionSettings?.();
}

function applyPetStyle(id) {
  if (typeof CompanionRegistry === 'undefined' || !CompanionRegistry.get(id)) return false;
  if (cfg.petStyleId !== id) {
    cfg.petStyleId = id;
    saveCfg('petStyleId');
  }
  refreshPetAppearance();
  return true;
}

// Keep character and palette as theme selectors for existing CSS and older clients.
function applySkin(skinId, { remote = false } = {}) {
  const s = SkinRegistry ? SkinRegistry.getSkin(skinId) : _getSkins().find(x => x.id === skinId);
  if (!s || s.legacy) return;
  rememberPetStyle(cfg);
  const previousSkinId = cfg._lastSkinId;
  cfg.character = s.character;
  cfg.theme = s.palette;
  cfg.tube = s.tube;
  cfg._lastSkinId = s.id;
  cfg._defaultLogoVersion = 1;
  if (remote) saveCfg();
  else saveCfg('_lastSkinId', 'character', 'theme', 'tube');
  refreshSkinAppearance(previousSkinId);
}

// Local choices and remote config patches share the same visual effects without saving twice.
function refreshSkinAppearance(previousSkinId) {
  const s = SkinRegistry.getSkin(cfg._lastSkinId);
  if (previousSkinId) SkinRegistry.clearSkinCSSVars(SkinRegistry.getSkin(previousSkinId));
  /* Apply the remote skin's CSS variables. */
  if (typeof SkinRegistry !== 'undefined') SkinRegistry.applySkinCSSVars(s);
  if (typeof applyTheme === 'function') applyTheme();
  if (typeof renderPetSVG === 'function') renderPetSVG(cfg.gender);
  if (typeof updatePet === 'function') updatePet();
  if (typeof render === 'function') render();
  /* Refresh the grid only when the workspace UI is present. */
  if (typeof renderSkinGrid === 'function') renderSkinGrid();
  if (typeof refreshSkinCurName === 'function') refreshSkinCurName();   /* Synchronize the active skin name in settings. */
}
