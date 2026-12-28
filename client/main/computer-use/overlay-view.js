'use strict';
const label = document.getElementById('controlLabel'), cancel = document.getElementById('cancelLabel');
const pill = document.querySelector('.control-pill'), cursor = document.querySelector('.control-pointer');
const feedback = document.querySelector('.click-feedback'), reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let pulse;
let themeKeys = [], themeKey = '';
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
window.soduWorkComputerOverlay.onState(state => {
  const nextTheme = JSON.stringify([state.locale, state.theme]);
  if (nextTheme !== themeKey) {
    themeKey = nextTheme;
    document.documentElement.lang = state.locale || 'en-US';
    document.documentElement.style.colorScheme = state.theme?.colorScheme || 'light';
    const tokens = state.theme?.tokens || {};
    for (const name of themeKeys) if (!(name in tokens)) document.documentElement.style.removeProperty(name);
    for (const [name, value] of Object.entries(tokens)) document.documentElement.style.setProperty(name, value);
    themeKeys = Object.keys(tokens);
  }
  // Cursor ticks must not rewrite the live announcement or the theme every frame.
  setText(label, state.label); setText(cancel, state.cancelLabel);
  const stopping = String(Boolean(state.stopping));
  if (document.body.dataset.stopping !== stopping) document.body.dataset.stopping = stopping;
  if (pill.hidden === Boolean(state.primary)) {
    pill.hidden = !state.primary;
    pill.style.display = state.primary ? 'flex' : 'none';
  }
  if (state.cursor) {
    const { x, y } = state.cursor;
    // The SVG tip is (0,0). Reflect the body inward at the display edges
    // without displacing the target or interpolating behind the native mouse.
    const point = `translate3d(${x}px,${y}px,0)`;
    cursor.style.transform = point + ` scale(${x + cursor.width.baseVal.value > innerWidth ? -1 : 1},${y + cursor.height.baseVal.value > innerHeight ? -1 : 1})`;
    cursor.style.display = 'block';
    if (state.clicked && !state.stopping) {
      pulse?.cancel();
      // Pin the release point in screen space while the ring scales.
      feedback.style.left = x + 'px';
      feedback.style.top = y + 'px';
      pulse = feedback.animate(reducedMotion.matches
        ? [{ opacity: .85 }, { opacity: .85 }]
        : [{ opacity: .95, scale: .35 }, { opacity: 0, scale: 1.2 }],
        { duration: reducedMotion.matches ? 120 : 320, easing: 'ease-out' });
    }
  } else cursor.style.display = 'none';
});
window.soduWorkComputerOverlay.ready();
