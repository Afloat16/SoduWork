/* Inline art inherits the live accent even when the current screen is not re-rendered. */
(function () {
  'use strict';

  let serial = 0;
  const miniShapes = {
    chart: '<rect x="2" y="10" width="5.4" height="12" rx="1.6" opacity=".62"/><rect x="9.3" y="2" width="5.4" height="20" rx="1.6"/><rect x="16.6" y="6" width="5.4" height="16" rx="1.6" opacity=".8"/>',
    slides: '<rect x="1" y="3" width="22" height="15" rx="2.7"/><path d="M12 18v3M7 22l5-2 5 2" stroke="currentColor" stroke-width="1.6" fill="none"/><path fill="white" d="M9 7v8l6-4z"/>',
    page: '<path d="M4 3q0-2 2-2h8l6 6v14q0 2-2 2H6q-2 0-2-2Z"/><path fill="white" opacity=".55" d="M14 1v6h6Z"/><path d="M8 11h8m-8 4h5" stroke="white" stroke-linecap="round" stroke-width="1.8"/>',
  };

  function image(kind) {
    // Multiple cards and a drawer can share the same document.
    const id = 'cap-illustration-' + (++serial) + '-';
    const svg = (box, content) => '<svg aria-hidden="true" viewBox="0 0 ' + box + '" fill="none">' + content + '</svg>';
    const mix = (base, weight, tint) => 'color-mix(in srgb, ' + base + ' ' + weight + '%, ' + tint + ')';
    const primary = 'var(--cap-primary)';
    const green = mix('var(--s-done)', 82, primary);
    const orange = mix('var(--s-doing)', 85, primary);
    const c = [primary, green, orange, primary, primary][kind] || primary;
    const a = mix(c, 38, 'white'), b = mix(c, 70, 'white');
    const d = mix(c, 77, 'black'), e = mix(c, 10, 'white');
    const paint = key => 'url(#' + id + key + ')';
    const gradient = (key, from, mid, to) =>
      `<linearGradient id="${id}${key}" x2=".9" y2="1"><stop stop-color="${from}"/>
        <stop offset=".5" stop-color="${mid}"/><stop offset="1" stop-color="${to}"/></linearGradient>`;
    const defs = '<defs>' + gradient('a', e, a, b) + gradient('b', a, b, c) + gradient('c', b, c, d) +
      gradient('d', 'white', e, a) + gradient('e', a, 'white', e) +
      `<filter id="${id}s" x="-60%" y="-60%" width="220%" height="220%">
        <feDropShadow dx="0" dy="8" stdDeviation="6" flood-color="${d}" flood-opacity=".18"/></filter></defs>`;
    const shine = (x, y, scale) => `<path transform="translate(${x} ${y}) scale(${scale})"
      d="M0-10Q1-1 9 0Q1 1 0 10Q-1 1-9 0Q-1-1 0-10" fill="${b}"/>`;
    const shadow = 'filter="' + paint('s') + '"';
    const small = content => svg('180 140', defs + shine(35, 43, .68) + shine(157, 33, .85) + shine(137, 123, .42) + content);

    if (kind === 0) return small(`<g transform="translate(94 62) rotate(-14)" ${shadow}>
      <rect x="-7" y="23" width="15" height="53" rx="7.5" fill="${paint('c')}" transform="rotate(-38)"/>
      <ellipse rx="35" ry="38" cx="-7" fill="${paint('c')}"/>
      <ellipse rx="35" ry="38" fill="${paint('a')}" stroke="${e}" stroke-width=".9"/>
      <ellipse rx="27" ry="30" fill="${paint('d')}" stroke="${c}" stroke-width="2"/>
      <ellipse rx="24" ry="27" fill="${paint('a')}" opacity=".64"/>
      <path d="M-22-2Q-20-20-5-23" stroke="white" stroke-linecap="round" stroke-width="4"/>
      <path d="M-12 15 14-12 22-5-4 22Z" fill="white" opacity=".55"/>${shine(3, -2, 1.12)}</g>`);

    const bar = (x, y, h, face) => `<g transform="translate(${x} ${y})">
      <path d="m0 7 16-8 16 8-16 8Z" fill="${paint('d')}"/>
      <path d="M0 7 16 15v${h}L0 ${h + 7}Z" fill="${paint(face)}"/>
      <path d="M16 15 32 7v${h}l-16 8Z" fill="${paint('c')}"/></g>`;
    if (kind === 1) return small(`<g ${shadow}>
      <path d="M21 97 110 57l56 29-89 45z" fill="${a}" opacity=".42"/>${bar(108, 16, 65, 'b') + bar(78, 46, 51, 'a') + bar(48, 77, 35, 'b')}</g>
      <path d="m38 76 18-29 18 4 21-32m-12 3 12-3 2 13" stroke="${b}" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>`);

    if (kind === 2) return small(`<g transform="translate(46 30) rotate(-10 50 40)" ${shadow}>
      <rect x="16" y="-5" rx="10" width="90" height="73" fill="${paint('a')}"/>
      <rect x="7" y="4" rx="10" width="90" height="73" fill="${paint('d')}" stroke="white"/>
      <rect y="12" rx="10" width="89" height="72" fill="${paint('c')}"/>
      <rect x="-4" y="9" rx="10" width="89" height="72" fill="${paint('b')}"/>
      <path d="M27 27A18 18 0 1 0 46 47H27Z" fill="${paint('e')}"/>
      <path d="M31 24v19h19a19 19 0 0 0-19-19" fill="${e}"/>
      <path d="M56 39h17m-17 9h13m-13 9h9" stroke="white" stroke-width="3" opacity=".84" stroke-linecap="round"/></g>`);

    if (kind === 3) return small(`<g transform="translate(90 70) rotate(10)" ${shadow}>
      <rect x="-32" y="-52" width="61" height="107" rx="13" fill="${paint('c')}"/>
      <rect x="-28" y="-52" width="61" height="105" rx="13" fill="${paint('b')}"/>
      <rect x="-24" y="-48" width="53" height="97" rx="10" fill="${paint('d')}"/>
      <rect x="-6" y="-44" width="18" height="4" rx="2" fill="${c}"/>
      <path d="M-3 44h13" stroke="${c}" stroke-width="3" stroke-linecap="round"/></g>
      <g ${shadow} transform="rotate(-7 72 60)">
      <path d="M36 38h50q9 0 9 9v25q0 9-9 9H55L42 92V81h-5q-9 0-9-9V47q0-9 8-9Z" fill="${paint('c')}"/>
      <path d="M43 60h.1m18 0h.1m18 0h.1" stroke="white" stroke-width="7" stroke-linecap="round"/></g>`);

    const plane = `<g ${shadow} transform="translate(306 99) rotate(-8)">
      <path d="m-70-6 148-51-62 118-36-36-13 19-1-31Z" fill="${paint('c')}"/>
      <path d="m-74-11 152-46-111 68Z" fill="${paint('b')}"/>
      <path d="M-32 10 78-57-16 20l-17 25Z" fill="${paint('c')}"/>
      <path d="M-16 20 78-57 20 59Z" fill="${paint('b')}" stroke="${a}"/>
      <path d="M-33 11 78-57-18 19Z" fill="${e}"/>
      <path d="M-33 45-7 30-18 19Z" fill="${b}"/></g>`;
    const tile = (x, y, r, glyph, col) => `<g transform="translate(${x} ${y}) rotate(${r})" ${shadow}>
      <rect x="-25" y="-23" width="51" height="51" rx="13" fill="${a}"/>
      <rect x="-25" y="-26" width="51" height="51" rx="13" fill="${paint('e')}" stroke="white"/>
      <g fill="${col}" transform="translate(-16 -16) scale(1.32)">${miniShapes[glyph]}</g></g>`;
    return svg('580 211', defs + `<g transform="rotate(-12 292 102)">
      <ellipse cx="292" cy="105" rx="241" ry="78" stroke="${a}" opacity=".72"/>
      <ellipse cx="292" cy="105" rx="185" ry="59" stroke="white" stroke-width="2"/>
      <ellipse cx="292" cy="105" rx="286" ry="105" stroke="${a}" opacity=".45"/></g>
      <path d="M10 177Q157 48 204 123T313 104" stroke="${b}" stroke-dasharray="4 6" stroke-width="1.5"/>` +
      shine(126, 46, 1.1) + shine(434, 124, 1.3) + shine(328, 185, .6) + shine(527, 54, .65) +
      tile(159, 94, -14, 'chart', green) + tile(447, 52, 13, 'page', primary) +
      tile(401, 167, 10, 'slides', orange) + plane);
  }

  window.SoduWorkCapabilityArt = Object.freeze({ image });
})();
