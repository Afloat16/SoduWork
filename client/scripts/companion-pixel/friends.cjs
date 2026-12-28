'use strict';

// Original 48 px sprites. Each layer uses the same dark keyline to stay legible
// against both light and dark desktops. Keep all motion on the source grid.
const edge = '#292441';
const shell = {
  x: edge, d: '#544373', v: '#9582c5', l: '#c4b8ef', c: '#f3ebff',
  i: '#fff3d6', w: '#fffefa', g: '#ffbe48', a: '#ff8050', b: '#b34c56',
  y: '#fff998', t: '#66fff1', m: '#35bcd3', n: '#164666', s: '#152541'
};
const drift = [0, 0, 1, 1, 1, 0, 0, 0, -1, -1, -1, 0];
const swing = [0, 1, 2, 3, 2, 1, 0, -1, -2, -3, -2, -1];

function tile(p, x, y, rows, colors, mirror) {
  p.sprite(x, y, mirror ? rows.map(row => [...row].reverse().join('')) : rows, colors);
}

// A stepped rectangle with two-pixel chamfers, including the corners.
function panel(p, x, y, w, h, fill) {
  p.rect(x + 2, y, w - 4, h, fill);
  p.rect(x + 1, y + 1, w - 2, h - 2, fill);
  p.rect(x, y + 2, w, h - 4, fill);
}

function visor(p, s, x, y) {
  const k = shell;
  panel(p, x - 11, y, 24, 13, k.d);
  panel(p, x - 10, y, 22, 12, edge);
  panel(p, x - 10, y + 1, 22, 11, k.s);
  // Three bands of reflected light keep the glass distinct from its bezel.
  p.rect(x - 9, y + 2, 20, 3, '#1c355a');
  p.line(x - 8, y + 1, x + 8, y + 1, '#315079');
  p.line(x - 9, y + 3, x - 7, y + 1, '#45738f');
  p.line(x - 6, y + 3, x - 5, y + 2, '#407399');
  p.line(x - 7, y + 11, x + 8, y + 11, '#20405d');
  const cy = y + 6 + s.dy, cx = x + s.dx;
  for (const side of [-1, 1]) {
    const a = cx + side * 5;
    if (s.asleep || s.blink) {
      p.rect(a - 1, cy + 1, 4, 1, s.asleep ? k.m : k.t);
      if (s.asleep) p.rect(a, cy + 2, 2, 1, k.n);
    } else if (s.smile) {
      p.sprite(a - 2, cy - 2, ['..ww..', '.tttt.', 'tm..mt'], k);
    } else {
      panel(p, a - 2, cy - 3, 6, 7, k.n);
      p.rect(a - 1, cy - 1, 4, 4, k.m);
      p.rect(a - 1, cy - 2, 4, 4, k.t);
      p.rect(a, cy - 2, 2, 2, k.w);
      p.dot(a - 1, cy - 2, k.n);
      p.dot(a + 2, cy - 2, k.n);
      p.dot(a + 2, cy + 2, k.n);
      p.dot(a - 1, cy + 2, k.n);
    }
    if (s.pose !== 'working' && !s.asleep) p.rect(a - 1 + side * 2, cy + 3, 3, 1, '#ff92ac');
  }
  if (s.pose === 'working') {
    p.rect(x - 7, y + 10, 16, 1, k.n);
    p.rect(x - 7, y + 10, 2 + Math.floor(14 * s.f / 11), 1, k.t);
    p.dot(x + 9, y + 9, k.y);
  } else if (s.mouth || s.smile) {
    p.sprite(cx - 1, cy + 2, ['tttt', '.mm.'], k);
  } else {
    p.sprite(cx - 1, cy + 1, s.asleep ? ['.mm.'] : ['t..t', '.tt.'], k);
  }
}

function helmet(p, s, x, y) {
  const k = shell;
  const tilt = s.pose === 'drag' ? swing[(s.f + 9) % swing.length] : drift[s.f];
  const stalk = x + 5 + tilt;
  for (let i = -1; i <= 1; i++) {
    p.line(x + 4 + i, y, stalk + i, y - 4, i === 0 ? k.l : edge);
  }
  p.sprite(stalk - 4, y - 9, [
    '....x....', '...xyx...', '...xyx...', '.xxyyyxx.', 'xwyygyggx',
    '.xggggax.', '..xagax..', '..xgxgx..', '..xx.xx..'
  ], s.asleep ? { ...k, y: k.c, g: k.l, a: k.v } : k);
  for (const side of [-1, 1]) {
    tile(p, x + (side < 0 ? -17 : 13), y + 5, [
      '.xxxx', 'xiygx', 'xyggx', 'xggax', 'xgadx', 'xgadx', 'xaadx', '.xbxx', '..xx.'
    ], k, side > 0);
  }
  panel(p, x - 14, y, 30, 19, edge);
  panel(p, x - 13, y + 1, 28, 17, k.v);
  panel(p, x - 13, y + 1, 28, 16, k.l);
  panel(p, x - 13, y + 1, 27, 15, k.i);
  p.rect(x - 10, y + 1, 20, 1, k.w);
  p.rect(x - 12, y + 2, 4, 1, k.w);
  p.rect(x - 13, y + 4, 1, 9, k.w);
  p.rect(x + 14, y + 5, 1, 9, k.v);
  p.rect(x + 6, y + 2, 4, 1, k.v);
  p.line(x - 9, y + 17, x + 8, y + 17, k.l);
  p.dot(x + 11, y + 2, k.a);
  visor(p, s, x, y + 3);
  p.rect(x - 9, y + 16, 17, 1, k.c);
  p.dot(x + 10, y + 16, k.d);
}

function controller(p, s, x, y) {
  const k = shell;
  panel(p, x - 13, y, 28, 9, edge);
  panel(p, x - 12, y + 1, 26, 7, k.v);
  p.rect(x - 11, y + 1, 24, 1, k.c);
  p.rect(x - 11, y + 2, 24, 5, k.d);
  for (let i = 0; i < 8; i++) {
    p.rect(x - 11 + i * 3, y + 2, 2, 2, i === s.f % 8 ? k.t : k.w);
    p.rect(x - 10 + i * 3, y + 5, 2, 2, k.l);
  }
  p.rect(x - 4, y + 5, 9, 2, k.i);
  p.rect(x + 8, y + 5, 5, 2, k.a);
}

function bot(p, s) {
  const k = shell, working = s.pose === 'working', pulled = s.pose === 'drag';
  const x = 23, y = 44 - s.hop;
  const top = Math.max(10, y - 32 + s.bob + (s.asleep ? 9 : s.seated ? 6 : 0));
  if (!s.seated) {
    for (const side of [-1, 1]) {
      // Kicking feet lead the flexible antenna by a quarter of a cycle.
      const kick = pulled ? Math.max(0, side * swing[s.f]) : 0;
      const foot = y - 7 - Math.min(2, kick);
      tile(p, x + (side < 0 ? -9 : 2) + side * kick, foot, [
        '...xxxx.', '...xvdx.', '..xxxxxx', '.xwwwivx', 'xwiiicvx', 'xgaggllx', 'xdvvvvdx', '.xxxxxx.'
      ], k, side > 0);
    }
  }
  const base = y - (s.seated ? 11 : 16);
  panel(p, x - 8, base, 18, 12, edge);
  panel(p, x - 7, base + 1, 16, 10, k.v);
  panel(p, x - 6, base + 1, 14, 9, k.i);
  p.rect(x - 4, base + 2, 10, 2, k.l);
  p.sprite(x - 3, base + 4, ['.xxxxxx.', 'xssssssx', 'xsttttsx', 'xssssssx', '.xxxxxx.'], k);
  if (s.seated) p.rect(x - 1, base + 6, 1 + Math.floor(s.f / 3), 1, k.g);
  // Draw the links behind the helmet, then the two mittens in front.
  const wrists = [];
  for (const side of [-1, 1]) {
    const up = pulled ? 3 : side < 0 || s.pose === 'cheer' ? s.wave : 0;
    const typing = working && (s.f % 4 < 2) === (side < 0);
    const handX = x + (side < 0 ? 0 : 1) + side * (working ? 9 : 11 + Math.round(up * 1.75));
    const handY = working ? y - 9 - (typing ? 0 : 2) : base + 7 - up * 2;
    if (!working) {
      const elbow = x + (side > 0 ? 1 : 0) + side * (9 + up);
      for (let n = -2; n <= 2; n++) {
        const color = Math.abs(n) === 2 ? edge : n < 0 ? k.v : k.d;
        p.line(x + side * 7, base + 5 + n, elbow, base + 5 + n, color);
        p.line(elbow, base + 5 + n, handX, handY + n, color);
      }
    }
    wrists.push({ handX, handY, side });
  }
  helmet(p, s, x + s.dx, top);
  if (working) controller(p, s, x, y - 10);
  for (const { handX, handY, side } of wrists) {
    tile(p, handX - 3, handY - 3, [
      '..xxx..', '.xwwix.', 'xwwiilx', 'xiiiilx', 'xciclvx', '.xlvvx.', '..xxx..'
    ], k, side > 0);
  }
  if (s.seated) {
    p.sprite(19, y - 4, ['.xxxxxx..', 'xggggggx.', 'xgssssggx', 'xggggggx.', '.xxxxxx..'], k);
    p.rect(21, y - 2, 1 + Math.floor(s.f / 3), 1, k.t);
  }
}

const frost = {
  x: edge, d: '#48417e', p: '#6c65bb', b: '#7a98f3', l: '#96cdff',
  c: '#c7e4ff', i: '#ebf6ff', w: '#ffffff', r: '#f48294', h: '#ffb4bc',
  u: '#ffd2c6', s: '#4a3163', m: '#8e3e57', a: '#ec6841', o: '#ff973a',
  g: '#ffcd42', y: '#fff59d', t: '#70ffed'
};

function brush(p, s, x, y) {
  // The brush curls upward behind the shoulder. Anchoring the lower lobe
  // lets the tip flick independently while the fox works or waves.
  const move = drift[s.f] * (s.pose === 'cheer' ? 2 : 1);
  const rows = [
    '........xx.........', '.......xwix........', '.......xwiix.......',
    '......xwwiix.xx....', '......xwwwiixix....', '.....xwwwwwiiicx...',
    '.....xwiwwwiiiicx..', '....xiwwwwwwiiiix..', '....xiwwwwiiiicccx.',
    '....xicwwiiccicccx.', '....xlciiccclccllx.', '....xlccclclllcllx.',
    '...xplclllbllblclx.', '...xpblbbbbbbblclx.', '..xpbbbbbbbbblcllx.',
    '.xpbbbbbbbbbllclbx.', 'xppbbbbbbbbllclbbx.', 'xppbbbbbbbllclbbpx.',
    'xppbbbbbbblclbbbpx.', 'xpppbbbbblbbbbpppx.', 'xppppbbbbbbbbpppx..',
    'xdppppbbbbbppppdx..', 'xddppppppppppddx...', 'xxddpppppppdddx....',
    '.xxxdddddddddxx....', '...xxddddddxx......', '.....xxxxxx........'
  ];
  const drop = s.seated ? 3 : 0;
  for (let i = 0; i < rows.length - drop; i++) {
    const offset = Math.round(move * (1 - i / (rows.length - drop)));
    const row = rows[i >= 15 ? i + drop : i];
    p.sprite(x + offset, y - 28 + drop + i, [row], frost);
  }
}

function foxEars(p, s, x, y) {
  for (const side of [-1, 1]) {
    const low = s.seated || s.asleep;
    const twitch = !low && (side < 0 ? s.f === 3 : s.f === 8) ? 1 : 0;
    const start = side < 0 ? x - 14 - twitch : x + 3 + twitch;
    tile(p, low ? start + side * 2 : start, y - (low ? 6 : 9) + twitch, low ? [
      'xx..........', 'xixxx.......', 'xcwwixxx....', '.xlwiwccxx..',
      '.xpwhhuwccxx', '..xbrrhhuwcc', '...xdrrhwiic', '...xblwwiicc',
      '....xciiiicc', '.....xcicccc'
    ] : [
      '..xx........', '..xcx.......', '.xlwix......', '.xlwwix.....', '.xbwhwix....',
      'xplwhhwiix..', 'xplwhrhwiix.', 'xplwhrrhwicx', 'xplwhrrrhwic', 'xblwhrrshwii',
      '.xlwirrsuwwi', '.xbwihhuwiic', '.xbciiiiwicc', '..xlbccciicc', '...xbllicccc'
    ], frost, side > 0);
  }
}

function foxHead(p, s, x, y) {
  const k = frost;
  foxEars(p, s, x, y);
  // Each row runs from the left cheek through the center of the forehead.
  const half = [
    '..........xxxxxi', '.......xxxwiwwwi', '.....xxiwwwwwwww',
    '....xiwcwwwwwwww', '...xiwclciwwwwww', '...xwiillciwwwww',
    '..xiwiiicliwwwww', '..xwiwwwwwwwwwww', '..xwiwwwwwwwwwww',
    '.xiwiwwwwwwwwwww', 'xiwwwwwwwwwwwwww', 'xciwwwwwwwwwwwww',
    '.xciwwwwwwwwwwww', '..xlciwwwwwwwwww', '.xiicciwwwwwwwww',
    '..xxlccciiiiiiii', '....xxblcccccccc', '......xxxblcccll', '.........xxxxxxx'
  ];
  p.sprite(x - 15, y, half.map(row => row + [...row.slice(0, -1)].reverse().join('')), k);
  p.sprite(x - 4, y - 3, ['...xx....', '...xwxx..', '.xxxwiiix', 'xwwwwwwix', '..wwwwww.'], k);
  p.sprite(x - 2, y + 2, ['..p..', '.blb.', 'blwlb', '.blb.', '..b..'], k);
  const eyeY = y + 9 + s.dy + (s.asleep ? 1 : 0);
  for (const side of [-1, 1]) {
    const eyeX = x + side * 6 + s.dx;
    if (s.asleep || s.blink) {
      tile(p, eyeX - 2, eyeY, ['x...x', '.xxx.'], k, side > 0);
    } else if (s.smile) {
      p.sprite(eyeX - 2, eyeY - 1, ['.xxx.', 'xxxxx', 'x...x'], k);
    } else {
      p.sprite(eyeX - 2, eyeY - 2, [
        '.xxx.', 'xwwxx', 'xwwdx', 'xdppx', 'xpbld', '.dbd.'
      ], k);
      p.rect(eyeX - 1, eyeY - 3, 3, 1, k.c);
    }
    p.rect(eyeX - 1 + side * 3, eyeY + 3, 3, 1, k.h);
    p.dot(eyeX + side * 3, eyeY + 4, k.u);
  }
  p.sprite(x - 2 + s.dx, eyeY + 1, [
    '.dsx.', '..x..', 'x.x.x', '.x.x.'
  ], k);
  if (!s.asleep && (s.mouth || s.smile)) {
    p.sprite(x - 1 + s.dx, eyeY + 3, ['xmx', 'xrx', '.x.'], k);
  }
}

function scarf(p, s, x, y) {
  const k = frost;
  const flag = s.pose === 'drag' ? -3 : drift[(s.f + 2) % 12];
  p.sprite(x - 16, y + 2 + flag, [
    '.......xxx..', '.....xxggox.', '...xxgyygox.', '.xxgyyggox..', 'xgyyggooax..',
    '.xgggoxxx...', '..xoox......', '.xaxx.......', '.xx.........'
  ], k);
  p.sprite(x - 10, y, [
    '.xxxxxxxxxxxxxxxxxxx.', 'xgggggggggyyyyyyyyygx', 'xogggggggggggggggggox',
    'xaoooggggggggggooooax', '.xmaaooooogooooaaamx.', '..xxxmmmmmmmmmmmxxx..',
    '.....xxxxxxxxxxx.....'
  ], k);
  p.sprite(x - 9, y + 2, ['.xxx.', 'xyygx', 'xywox', 'xgoax', '.xxx.'], k);
}

function spellbook(p, s, x, y) {
  const k = frost;
  const page = [
    '.xxxxxxxx....', 'xwyyyyyywxx..', 'xwiwwwwwiiwxx', 'xgwwwlllwwiwx',
    'xpgwwwwwwwiix', 'xpbgcccccccix', 'xppbggggggggx', 'xdpppgpppppgg',
    'xdppgygppppgo', 'xxdppgpppppgg', '..xxdpppppppd', '....xxxxxxxxx'
  ];
  p.sprite(x - 12, y, page.map(row => row + [...row.slice(0, -1)].reverse().join('')), k);
  if (s.f >= 2 && s.f < 10) {
    const turn = [9, 7, 4, 1, -1, -4, -7, -9][s.f - 2];
    const tip = x + turn;
    const high = y - 4 + Math.floor(Math.abs(turn) / 2);
    p.poly([[x, y + 2], [tip, high], [tip, high + 2], [x, y + 5]], k.w);
    p.line(x, y + 2, tip, high, k.p);
    p.line(tip, high, tip, high + 2, k.l);
  }
  p.rect(x + 2, y + 6, 2, 7, k.r);
  p.dot(x + 2, y + 12, k.m);
  const starX = x + 19 + drift[s.f], starY = y - 11 - 2 * drift[s.f];
  p.sprite(starX - 4, starY - 4, [
    '....m....', '...mgm...', '...mym...', '.mmgygmm.', 'mgyywyogm',
    '.mmgyomm.', '...mgm...', '...mom...', '....m....'
  ], k);
  for (let i = 0; i < 3; i++) {
    const f = (s.f + i * 4) % 12;
    const a = x + 12 + Math.floor(f / 2), b = y + 1 - Math.floor(f * 0.7);
    if (f >= 4 && f <= 8) p.star(a, b, k.o);
    p.dot(a, b, k.y);
  }
}

function fox(p, s) {
  const x = s.asleep ? 22 : 20;
  const y = 44 - Math.min(4, s.hop);
  const working = s.pose === 'working', pulled = s.pose === 'drag';
  const bodyY = y - (s.asleep ? 11 : s.seated ? 15 : 17);
  // Let the head clear the scarf even at the top of a leap.
  const headY = Math.max(10, bodyY - (s.asleep ? 13 : 16) + s.bob);
  const k = frost;
  if (!s.asleep) brush(p, s, x + 6, y);
  const width = s.seated ? 13 : 10;
  const belly = bodyY + (s.asleep ? 3 : 7);
  p.oval(x, belly, width, 8, edge);
  p.oval(x, belly, width - 1, 7, k.b);
  p.oval(x, belly - 1, width - 2, 7, k.c);
  p.oval(x, belly - 1, 7, 7, k.i);
  p.oval(x, belly - 1, 5, 6, k.w);
  p.sprite(x - 4, belly + 5, ['lciiiiicl', '.lcccccl.'], k);
  p.sprite(x - 3, belly, ['...w...', '.ciwic.', '..cic..', '...c...'], k);
  if (!s.asleep) {
    for (const side of [-1, 1]) {
      tile(p, x + (side < 0 ? -10 : 3), y - 6 - (pulled && side < 0 ? 2 : 0), [
        '..xxxxx.', '..xlcix.', '.xliwix.', 'xciwwwix', 'xiwwwwwx', 'xbclclbx', '.xxxxxx.'
      ], k, side > 0);
    }
    scarf(p, s, x, Math.max(headY + 16, bodyY + 2 + s.bob));
  }
  foxHead(p, s, x + s.dx, headY);
  if (s.asleep) {
    p.sprite(x - 13, y - 8, [
      '..................xxxxxxxxxxx...', '.........xxxx..xxxllcccccclllxx.',
      '...xxxxxxwwwwxxllcccciiicccclllx', '.xxwwwwwwwwwiiicccclllllllccclbx',
      'xiwciwwwwwwiiilclllllllbbbbblbbx', '.xlbciwwiiicllblbbbbbbppppppppx.',
      '..xxpbccclblbbpbbpppppppppddxx..', '....xxpppbbbbpppppppdddddxxx....',
      '......xxxxxxxxxxxxxxxxxxx.......'
    ], k);
    return;
  }
  if (working) spellbook(p, s, x, y - 13);
  for (const side of [-1, 1]) {
    const wave = side < 0 || s.pose === 'cheer' ? s.wave : 0;
    const lift = pulled ? 2 : wave;
    const pawX = x + side * (working ? 12 : lift ? 11 + lift : s.seated ? 5 : 6);
    const pawY = working ? y - 8 + (side < 0 ? drift[s.f] : 0) : y - (s.seated ? 6 : 7) - lift * 2;
    if (lift) {
      for (let i = -2; i <= 2; i++) {
        p.line(x + side * 7, bodyY + 9 + i, pawX, pawY + i, Math.abs(i) === 2 ? edge : k.c);
      }
    }
    tile(p, pawX - 3, pawY - 2, lift ? [
      '..xxx..', '.xwihx.', 'xihrhix', 'xwrrrix', 'xiihicx', '.xlccx.', '..xxx..'
    ] : [
      '...xx..', '..xwix.', '.xiwwix', '.xwwiix', '.xcllx.', '..xxx..'
    ], k, side > 0);
  }
}

module.exports = { 'pixel-bot': bot, 'pixel-fox': fox };
