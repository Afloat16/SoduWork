/* Skin manager UI, loaded only by the workspace in desk.html.
   Shared skin state and application helpers live in skin-model.js, which both windows load.
   Remote loading is asynchronous and falls back safely on failure; avoid transition:all. */

/* ---------- Group definitions ---------- */
function _getSections() {
  /*
   * Combine built-in skins into one grid group to avoid sparse per-character sections.
   */
  const builtin = [{ key: '__builtin__', title: '精选皮肤', hint: '点击切换', builtin: true }];
  /* Create separate groups for new remote characters. */
  if (typeof SkinRegistry !== 'undefined') {
    const remoteSkins = SkinRegistry.getSkins().filter(s => s._remote && s.id !== 'soduwork-signature');
    const remoteChars = Array.from(new Set(remoteSkins.map(s => s.character)));
    const known = new Set(builtin.map(b => b.key));
    remoteChars.forEach(ch => {
      if (!known.has(ch)) {
        const sample = remoteSkins.find(s => s.character === ch);
        builtin.push({ key: ch, title: sample.charName || ch, hint: '云端角色', remote: true });
      }
    });
    /* Private skins with owner=mine. */
    const mineSkins = remoteSkins.filter(s => s._owner === 'mine');
    if (mineSkins.length > 0) {
      builtin.push({ key:'__mine__', title:'我的皮肤', hint:'仅我可见', mine: true, aggregate: true });
    }
    /* Public cloud skins with owner=shared. */
    const sharedRemote = remoteSkins.filter(s => s._owner === 'shared');
    if (sharedRemote.length > 0) {
      builtin.push({ key:'__shared__', title:'公共云端', hint:'所有人共享', shared: true, aggregate: true });
    }
  }
  return builtin;
}

/* Desktop companions have their own picker. The branded companion palette remains
   available as a theme preview, while companion selection stays on its own page. */
function _appearanceSkins(skins) {
  const local = skins.filter(s => !s._remote);
  /* The branded palette can be shadowed by the companion manifest under the same ID.
     Keep a theme-only copy in this page so its artwork and palette remain available. */
  if (!local.some(s => s.id === 'soduwork-signature')) {
    const branded = skins.find(s => s.id === 'soduwork-signature');
    if (branded) local.push(Object.assign({}, branded, {
      _remote: false,
      _owner: undefined,
      shot: false,
      shotFile: undefined,
      previewType: 'soduwork'
    }));
  }
  return local;
}

function _appearanceCurrentId() {
  return currentSkinId();
}

/* Render the skin grid. */
function renderSkinGrid() {
  const body = document.getElementById('skinCatalog') || document.getElementById('skinBody');
  if (!body) return;
  const curId = _appearanceCurrentId();
  const sections = _getSections();
  const current = SkinRegistry.getSkin(curId);
  const focused = body.contains(document.activeElement) && document.activeElement.closest('.skin-card');
  const preview = document.getElementById('skinPreview');
  const hero = current ? skinHero(current) : '';
  if (preview) preview.innerHTML = hero;
  let html = preview ? '' : hero;
  sections.forEach(sec => {
    let list;
    if (sec.mine) {
      list = _getSkins().filter(s => s._owner === 'mine');
    } else if (sec.shared) {
      list = _getSkins().filter(s => s._owner === 'shared');
    } else if (sec.aggregate) {
      list = _getSkins().filter(s => s._remote);
    } else if (sec.remote) {
      list = _getSkins().filter(s => s.character === sec.key && s._remote);
    } else if (sec.builtin) {
      list = _appearanceSkins(SkinRegistry.getSelectableSkins());
    } else {
      list = _getSkins().filter(s => s.character === sec.key && !s._remote);
    }
    if (list.length === 0) return;
    html += '<div class="skin-section" data-skin-section="' + esc(sec.key) + '">';
    /*
     * Keep the separator and hint in separate text nodes so exact-node translation can resolve
     * the hint.
     */
    html += '<div class="skin-section-head"><div class="skin-section-title">' + esc(sec.title) +
      (sec.builtin ? '<span class="hint skin-count">' + list.length + '</span>' :
        '<span class="hint">· <span>' + esc(sec.hint) + '</span></span>') + '</div></div>';
    html += '<div class="skin-grid">';
    list.forEach(s => { html += renderSkinCard(s, curId); });
    html += '</div></div>';
  });
  const controls = document.getElementById('skinAppearanceControls');
  body.innerHTML = html;
  /* Keep the two appearance-only controls beside the featured skin heading. They stay in
     the static DOM so settings.js can bind them before the catalog renders, then move with
     each catalog refresh without losing their handlers or current state. */
  const builtinHead = body.querySelector('[data-skin-section="__builtin__"] .skin-section-head');
  if (controls && builtinHead) {
    builtinHead.appendChild(controls);
    controls.hidden = false;
    // Let the locale observer translate the banner, grid and controls in one pass.
    // Translating just the controls disconnects it and discards the pending grid updates.
    if (typeof _syncSeg === 'function') _syncSeg('visualStyleSeg', 'style', cfg.visualStyle);
    const motion = controls.querySelector('#titlebarMotion');
    if (motion) motion.checked = cfg.titlebarMotion !== false;
  }
  /* Bind selection handlers. */
  body.querySelectorAll('.skin-card').forEach(card => {
    if (focused && focused.dataset.id === card.dataset.id) card.focus({preventScroll:true});
    card.addEventListener('click', () => {
      applySkin(card.getAttribute('data-id'));
    });
  });
}

/* Featured themes use the same text-free artwork in the large preview and cards.
   Companion artwork stays in the separate desktop-companion picker. */
function skinScene(s, kind = 'card') {
  const src = typeof SkinArt !== 'undefined' && typeof SkinArt.source === 'function'
    ? SkinArt.source(s.id, kind) : '';
  if (!src) return '';
  const scene = '<img class="skin-scene" src="' + esc(src) + '" alt="" draggable="false">';
  /* Every featured card uses the same viewport.  Keeping the frame in the
     markup makes the artwork baseline independent from the intrinsic PNG
     dimensions and gives the alignment rules one stable target. */
  if (kind === 'card') {
    return '<span class="skin-scene-frame skin-scene-frame--' + esc(s.id) + '">' + scene + '</span>';
  }
  return scene;
}

function skinSwatches() {
  return '<span class="skin-colors" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
}

function skinHero(s) {
  const featured = !s.legacy && (!s._remote || s.id === 'soduwork-signature');
  const scene = featured ? skinScene(s, 'hero') : !s._remote && s.shotFile
    ? '<img class="skin-legacy" alt="" src="components/skin-manager/previews/' + esc(s.shotFile) + '.png">'
    : '';
  return '<div class="skin-hero" aria-live="polite" data-id="' + esc(s.id) + '">' + scene +
    '<div class="skin-copy"><span class="skin-in-use"><span>正在使用</span></span><strong' +
    (s._remote ? ' data-user-content' : '') + '>' + esc(s.name) + '</strong>' +
    (featured ? skinSwatches() : '') + '</div></div>';
}

/* Map palette IDs to display labels; show unknown values unchanged. */
const _PALETTE_LABEL = { vivid: '活力', steady: '稳重', warm: '暖调', minimal: '极简', ruby: '宝石红', azure: '扁平蓝', signature: 'SoduWork', enlarged: '放大' };

/* Render one skin card. */
function renderSkinCard(s, curId) {
  const active = s.id === curId;
  if (!s.legacy && (!s._remote || s.id === 'soduwork-signature')) {
    return '<button type="button" class="skin-card skin-choice' + (active ? ' active' : '') +
      '" aria-pressed="' + active + '" data-id="' + esc(s.id) + '">' + skinScene(s) +
      '<span class="skin-caption"><span class="skin-label">' + esc(s.name) + '</span>' + skinSwatches() + '</span></button>';
  }
  const tubeStyles = (typeof SkinRegistry !== 'undefined') ? SkinRegistry.getTubeStyles() : TUBE_STYLES;
  const ts = tubeStyles[s.tube] || tubeStyles.glass;
  const dark = s.bg && (s.bg.indexOf('#1a') >= 0 || s.bg.indexOf('#2a') >= 0);
  const darkCls = dark ? ' dark-bg' : '';
  const remoteCls = s._remote ? ' remote' : '';
  const mineCls = s._owner === 'mine' ? ' mine' : '';

  /* Distinguish owned and public cloud skins. */
  const ownerBadge = s._owner === 'mine'
    ? '<span class="sp-mine-badge">我的</span>'
    : (s._remote ? '<span class="sp-cloud-badge">☁</span>' : '');

  /*
   * Use localized PNG previews for built-in skins, falling back to the Chinese image when
   * missing. Remote or unknown characters retain the abstract preview.
   */
  const hasShot = !s._remote && !!s.shot;   /* Load the character's PNG preview and fall back on image errors. */
  const shotFile = s.shotFile || s.character;
  const locale = (typeof SoduWorkI18n !== 'undefined' && typeof SoduWorkI18n.getLocale === 'function') ? SoduWorkI18n.getLocale() : 'zh-CN';
  const shotSrc = (locale !== 'zh-CN')
    ? 'components/skin-manager/previews/' + esc(locale) + '/' + esc(shotFile) + '.png'
    : 'components/skin-manager/previews/' + esc(shotFile) + '.png';
  const shotFallback = "if(this.dataset.fallback){this.src=this.dataset.fallback;this.removeAttribute('data-fallback');}" +
    "else{this.parentElement.classList.add('shot-fail')}";
  let preview;
  if (s.previewType === 'logo') {
    preview = '<div class="skin-preview soduwork-logo-preview">' +
      '<img src="icon.png" alt="" draggable="false">' + ownerBadge + '</div>';
  } else if (s.previewType === 'soduwork') {
    preview =
    '<div class="skin-preview soduwork-card-preview" aria-label="SoduWork 品牌伙伴预览">' +
      '<div class="sp-soduwork-stage"><img class="sp-soduwork-frame" src="assets/pet-skins/soduwork-actions/working/frame-01.png" alt="" onerror="this.parentElement.classList.add(\'frame-fail\')"><b class="sp-soduwork-status"></b></div>' +
      '<span class="sp-soduwork-caption">随任务状态播放动作</span>' +
      ownerBadge +
    '</div>';
  } else if (hasShot) {
    preview =
    '<div class="skin-preview shot">' +
      '<img class="sp-shot" style="object-position:' + esc(s.shotPosition || 'center top') + '" src="' + shotSrc + '"' +
      (locale !== 'zh-CN' ? ' data-fallback="components/skin-manager/previews/' + esc(shotFile) + '.png"' : '') +
      ' onerror="' + esc(shotFallback) + '" alt="' + esc(s.name) + '">' +
      ownerBadge +
    '</div>';
  } else {
    preview =
    '<div class="skin-preview' + darkCls + '" style="background:' + s.bg + '">' +
      '<div class="sp-bear" style="background:' + s.bearColor + '"></div>' +
      '<div class="sp-tube" style="background:' + s.tubeColor + ';box-shadow:0 0 12px ' + ts.glow + '"></div>' +
      '<span class="sp-char-label">' + esc(s.character) + '</span>' +
      "<span class=\"sp-tube-label\">" + esc(ts.name) + '</span>' +
      ownerBadge +
    '</div>';
  }

  /* Skin information. */
  const tags = '<div class="skin-tags">' +
    '<span class="si-tag">' + esc(_PALETTE_LABEL[s.palette] || s.palette) + '</span>' +
    (s._owner === 'mine' ? '<span class="si-tag t-mine">我的</span>' : (s._remote ? '<span class="si-tag t-cloud">公共</span>' : '')) +
    '</div>';

  const info =
  '<div class="skin-info">' +
    "<div class=\"si-name\"" + (s._remote ? ' data-user-content' : '') + '>' + esc(s.name) + '</div>' +
    '<div class="si-desc">' + esc(s.desc || '') + '</div>' +
    tags +
  '</div>';

  return '<div class="skin-card' + (active ? ' active' : '') + remoteCls + mineCls + '" data-id="' + esc(s.id) + '">' +
  preview + info + '</div>';
}

/* Position near the pet when it exists; otherwise retain CSS centering in the workspace. */
function placeNearPet(el) {
  if (!el || !pet) return;
  const pr = pet.getBoundingClientRect();
  const ew = el.offsetWidth || 580;
  const eh = el.offsetHeight || 480;
  let left = pr.left - ew - 16;
  if (left < 12) left = pr.right + 16;
  if (left + ew > window.innerWidth - 12) left = Math.max(12, (window.innerWidth - ew) / 2);
  let top = pr.top + pr.height / 2 - eh / 2;
  if (top < 12) top = 12;
  if (top + eh > window.innerHeight - 12) top = window.innerHeight - eh - 12;
  el.style.left = left + 'px';
  el.style.top = top + 'px';
  el.style.transform = 'scale(.88)';
  el.style.transformOrigin = 'left center';
  requestAnimationFrame(() => {
  el.style.transform = 'scale(1)';
  });
}

/* Open and close. */
/* Refresh open previews on locale changes because image sources are outside text-translation observation. */
window.addEventListener('soduwork-locale-change', () => {
  const sm = document.getElementById('skinManager');
  if (sm && sm.classList.contains('show')) renderSkinGrid();
});

function openSkinManager() {
  const sm = document.getElementById('skinManager');
  if (!sm) return;
  if (typeof _syncSeg === 'function' && typeof cfg !== 'undefined') {
    _syncSeg('scaleSeg', 'scale', cfg.uiScale || 'medium');
    _syncSeg('fontSeg', 'font', cfg.fontScale || 'medium');
  }
  renderSkinGrid();
  sm.classList.add('show');
  if (typeof expandForOverlay === 'function') expandForOverlay();
  /*
   * Dock positioning applies only to the desktop overlay. Workspace windows have no pet and
   * use a no-op placement helper, retaining CSS centering.
   */
  if (typeof placeDockPopup === 'function') placeDockPopup(sm); else placeNearPet(sm);
}
function closeSkinManager() {
  const sm = document.getElementById('skinManager');
  if (!sm) return;
  sm.classList.remove('show');
  sm.style.transform = '';
  sm.style.transformOrigin = '';
  if (typeof shrinkFromOverlay === 'function') shrinkFromOverlay();
}
