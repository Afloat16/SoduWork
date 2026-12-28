'use strict';

// The two human sprites share a 48px stage. Head, coat, shoes and props have
// separate anchors so a seated character keeps both feet on the same floor.
const common = {
  '#': '#292441', '%': '#484061', W: '#fffef1', Y: '#ffe38d', G: '#ffad44',
  S: '#ffe4c4', s: '#ffc098', q: '#d4746a', p: '#f98c88', u: '#a34355',
  b: '#8a493e', B: '#be6b43', g: '#f6db9d', A: '#a9e8ff'
};
const orange = {
  ...common, F: '#572544', D: '#853244', V: '#662d40',
  h: '#5d3040', H: '#91403a', r: '#b95433', R: '#ed8043', j: '#ffc069',
  x: '#841f39', c: '#bf3236', C: '#f85830', O: '#ff852b', L: '#ffb741',
  e: '#ab4e39', i: '#ed8a40', I: '#ffe390', M: '#43cabd', m: '#1e777e'
};
const mint = {
  ...common, F: '#202343', D: '#20466a', V: '#433352',
  h: '#30315a', H: '#414875', r: '#586396', R: '#8799c0', j: '#b2c8da',
  x: '#214565', c: '#1d6a7b', C: '#1a9f9b', O: '#31d4b2', L: '#90ffe1',
  e: '#21799b', i: '#1bbdce', I: '#81ffef', M: '#fafbfe', m: '#928eb5'
};

const face = [
  '###ssssssssssssssss##',
  '#qsssssssssssssssssq#',
  '#qssSSSSSSSSSSSSSssq#',
  '#ssSSSSSSSSSSSSSSSss#',
  '#sSSSSSSSSSSSSSSSSSs#',
  '#sSSSSSSSSSSSSSSSSSs#',
  '#sSSSSSSSSSSSSSSSSSs#',
  '#sSSSSSSSSSSSSSSSSSs#',
  '#sSSSSSSSSSSSSSSSSSs#',
  '#sSSSSSSSSSSSSSSSSSs#',
  '.#sSSSSSSSSSSSSSSSs#.',
  '..#sSSSSSSSSSSSSSs#..',
  '...##sSSSSSSSSSs##...',
  '.....##sssssss##.....',
  '.......#######.......'
];

function features(p, s, colors, x, y) {
  const put = (left, top, lines) => p.sprite(x + left, y + top, lines, colors);
  // Keep a band of skin below the brim even at the highest gaze angle.
  // The highlight is on the same side of each eye, independent of direction.
  const eyeY = 20 + s.dy;
  for (const side of [-1, 1]) {
    const eye = (side < 0 ? 17 : 27) + s.dx;
    put(side < 0 ? 16 : 29, 24, ['spps', '.sp.']);
    if (s.asleep || s.blink) put(eye, eyeY + 2, ['V...V', '.FFF.']);
    else if (s.smile) put(eye, eyeY + 1, ['.FFF.', 'FV.VF']);
    else {
      put(eye, eyeY, ['.FFF.', 'FWFFD', 'FFFDD', 'DeeiD', '.iIis']);
      if (colors === orange) put(eye + (side < 0 ? -1 : 4), eyeY, ['V']);
    }
  }
  if (s.mouth) put(23 + s.dx, 24, ['###', '#u#', '.p.']);
  else if (s.asleep) put(23, 25, ['.u.', '.q.']);
  else if (s.smile) put(22 + s.dx, 24, ['#...#', '.###.']);
  else put(23 + s.dx, 24, ['V.V', '.V.']);
}

// Each leg can kick independently while being picked up or celebrating.
function shoes(p, s, colors) {
  const boot = colors === orange ? [
    '.#######', '.#WWWg#.', '.#gggg#.', '.#bBBb#.',
    '##BGGb#.', '#BBbbb#.', '#ggggg#.', '.#####..'
  ] : [
    '.#######', '.#hHHh#.', '.#HrHh#.', '.#OOCC#.',
    '##WWLM#.', '#WMMMm#.', '#CCccc#.', '.#####..'
  ];
  const sole = [
    '...####..', '..#WWgg#.', '.#OCCcc#.', '.##mmm##.',
    '#Wmm%%m#.', '#gm%%m%#.', '.######..'
  ];
  for (const side of [-1, 1]) {
    const lifted = (s.pose === 'drag' || s.pose === 'cheer') && (s.f < 6 ? side < 0 : side > 0);
    const shape = s.seated || lifted ? sole : boot;
    const x = side < 0 ? 16 - (lifted ? 3 : s.seated ? 2 : 0) : 25 + (lifted ? 2 : s.seated ? 1 : 0);
    const palette = shape === sole && colors === orange ? { ...colors, m: colors.b } : colors;
    p.sprite(x, 45 - shape.length - s.hop - (lifted ? 2 : 0),
      side < 0 ? shape : shape.map(row => row.split('').reverse().join('')), palette);
  }
}

const chestnut = [
  '....#hhhhhhhhhhhhhhhhhhh#....',
  '..##hHHHHHHHHHHHHHHHHHHHh##..',
  '..#hHHrrHHHHHHrrHrrrHHHHHh#..',
  '.#hHrrHHHrrHHHhhhhrHHHrrHHh#.',
  '.#hHRrrHHHrrrHhssshHHHrrHHh#.',
  '.#hHrrHHHrrHHhssssshHHHrrHh#.',
  '.#hHrrHhsshhssSSSSssshHrrHh#.',
  '.#hHrHhss..s.........shHrrh#.',
  '.#hRrHs...............shrrh#.',
  '.#hrrh.................hHrH#.',
  '.#hHrh.................hHHh#.',
  '..#rHh.................hHh#..',
  '...#h...................h#...'
];
const cap = [
  '.........###########.........',
  '......###YLLLLLLOOOO###......',
  '....##YYWLLLOOOOOCCCCOO##....',
  '...#LYYWLLLOOOOCCCCCCCCcc#...',
  '..#LYWLLLOOOOCCCCCCCCccccx#..',
  '.#LYLLLOOOOOCCCCCCCcccccccx#.',
  '.#LOOOOOOOCCCCCCCcccccccxxx#.',
  '.#OOOCCCCCCCcccccccccxxxxxx#.',
  '.#Cccxxxxxxxxxxxxxxxxxxxxxx#.',
  '..#xx###################xx#..',
  '..##LYYYYYYLLLLLLOOOOCcc##...',
  '.#LYYLLOOOOOCCCCCCCCcccx#....',
  '#LLOOOCCCCccccccxxxxxx##.....',
  '.###############hhh###.......'
];
const wing = [
  '.........###', '.......##WW#', '.....##WWW#.', '....#WWWAA#.',
  '..##WWAA##..', '.#YGG#WWW#..', '#YWOG#AA#...', '.#Gcc###....',
  '..###.......'
];
const braid = [
  '..####..', '.#rHHh#.', '.#HRrh#.', '..#Hh#..',
  '.#RHhh#.', '.#hHrH#.', '..#hh#..', '.#Rrrh#.',
  '.#hHHh#.', '..####..', '.#MMmm#.', '..####..',
  '..#Hrh#.', '..#hHh#.', '...##...'
];
const indigo = [
  '..........#########..........',
  '........##rrrHHHHHH##........',
  '......##rrHHHHHHHHHrr##......',
  '....##rrHHHHrrrHHHHHHHr##....',
  '...#rrrHrrHHHHHHHHHHHHHH#....',
  '..#rHrrHrHHHHHHHHrrrHHHH##...',
  '..#HrrHHHHHrRrrHHHHHHHHrrH#..',
  '.#rHHHHrrrRrrHHHHHHHHHHHHHh#.',
  '.#HHrrRRRrrHHHHHrrHHHHHrrHh#.',
  '#hHrRRrrHHHHHHHrrHHHHHrrHHHh#',
  '#hHrrHHHHHHHHHHHHHHHHHHHHHHh#',
  '#hHHHHHHHHHhhHHHHHHHHHHHHHhh#',
  '#hhHHHHHHhhsshhHHHHHHHHHHHhh#',
  '.#hHHHHhhss.SSshHHHHHHHHHhh#.',
  '.#hHHhhss......shhHhHHHHhhh#.',
  '.#hHhhs..........shsshHhhhh#.',
  '..#hhh.............s..shhh#..',
  '..#hhs.................shh#..',
  '..#hh...................hh#..',
  '...#h...................h#...',
  '....#...................#....'
];
const band = [
  '.........###########.........',
  '.......##LLLLLOOOOOO##.......',
  '.....##WLLOOOOOOOOCCCC##.....',
  '....#LLOCC#########cccCC#....',
  '...#LOCC##.........###cCC#...',
  '..#LOC##..............#cCC#..',
  '.#WOC#.................#CCc#.',
  '.#LOC#.................#CCc#.',
  '.#OC#...................#Cc#.',
  '.#OC#...................#Cc#.',
  '.#CC#...................#cc#.'
];
const earpiece = [
  '..####..', '.#WLOC#.', '#LLOOC##', '#LO##Cc#',
  '#W#xh#c#', '#O#Lx#c#', '#O#Ox#c#', '#C#Lx#c#',
  '#CC##cc#', '.#Cccx#.', '..####..'
];

function head(p, s, colors, y) {
  const x = s.dx;
  const post = (left, top, rows) => p.sprite(x + left, y + top, rows, colors);
  post(14, 14, face);
  if (colors === orange) {
    post(10, 12, chestnut);
    post(9, 5, cap);
    post(29, 8, wing);
  } else {
    post(10, 5, indigo);
    post(10, 5, band);
    post(8, 14, earpiece);
    post(33, 14, earpiece.map(row => [...row].reverse().join('')));
    post(28, 24, ['.......#', '......#.', '..####..', '.#I#....', '..#.....']);
  }
  features(p, s, colors, x, y);
}

const cloak = [
  '......#########......',
  '....##OOOCCCccc##....',
  '...#LLOOOOCcccccx#...',
  '..#LOOCCG##LCCcccx#..',
  '..#OOCc#WWWG#CCccc#..',
  '.#OOCC#xWWWGg#CCccx#.',
  '.#OCC#xWWgWggb#Cccx#.',
  '#LCC#xgWggggggb#cccx#',
  '#CC#x#GGGGGGGGG#xccx#',
  '#c#x#HrrHHHHHHhh#xxc#',
  '#x##rrrHHRrHHHhhh##x#',
  '.##WYggWWggWWggggg##.',
  '...################..'
];
const hoodie = [
  '....#############....',
  '..##LLLOOOOOOOOCC##..',
  '.#LOOCCCCCcccccCOCc#.',
  '..#OOCCccxxxccCCOc#..',
  '...#cCCOOcccCOOCc#...',
  '...#LOOWOOOOOWOCC#...',
  '...#OOOWOOOOOWOCC#...',
  '...#OOOWOCCCCWOCC#...',
  '...#OCLLOCCCCOOCC#...',
  '...#OCLLOOOOOOOCc#...',
  '...#CCcCCCCCCCccx#...',
  '...####hhhrrhhhh##...',
  '....#############....'
];
const strap = [
  '..##..........',
  '..#Bg#........',
  '...#Bg#.......',
  '....#Bg#......',
  '.....#Bg#.....',
  '......#Bg#....',
  '.......#Bg#...',
  '........#Bg#..',
  '.........#Bg#.'
];
const satchel = [
  '..#######.', '.#gGGGiBb#', '#gBBBBBbb#',
  '#Bbbbbbbb#', '#bh#YG#hh#', '#hh#GG#hh#',
  '#BRbhhbbb#', '#BBBbbbbh#', '.########.'
];
const sleeve = [
  '..###..', '.#LOO#.', '#LOOOC#', '#OOOCC#',
  '#OCCCc#', '#Ccccx#', '#Wgggg#', '.#####.'
];
const hand = [
  '.###.', '#WSs#', '#SSs#', '.#q#.', '..#..'
];
const wave = [
  '...##...', '.##SS##.', '#WSsSSs#', '#SSSSSs#',
  '.#sssq#.', '.#Wggg#.', '.#####..', '.#LOOC#.',
  '..#OCCc#', '...#ccx#', '....###.'
];

function raisedSleeve(p, s, colors, side, y) {
  const reach = s.pose === 'drag' ? 1 : s.wave;
  const shift = Math.floor(reach / 2);
  const x = side < 0 ? 5 - shift : 36 + shift;
  const top = y + 25 - reach;
  const shoulder = side < 0 ? 9 : 30;
  const bend = [
    '...#####..', '..#LOOOC#.', '.#OOOCCCc#', '#OCCCcccx#',
    '#CCCccxxx#', '.###xx###.', '....##....'
  ];
  const flip = rows => side < 0 ? rows : rows.map(row => row.split('').reverse().join(''));
  p.sprite(shoulder, y + 27, flip(bend), colors);
  p.sprite(x, top, flip(wave), colors);
}

function jacket(p, s, colors, y) {
  const girl = colors === orange;
  p.sprite(14, y + 26, girl ? cloak : hoodie, colors);
  if (girl) p.sprite(16, y + 27, strap, colors);
  const raised = s.pose === 'tap' || s.pose === 'complete' || s.pose === 'cheer';
  for (const side of [-1, 1]) {
    const lifting = raised && (side === 1 || s.pose === 'cheer' || s.pose === 'complete');
    if (!lifting && s.pose !== 'drag') {
      const x = side < 0 ? 12 : 30;
      p.sprite(x, y + 29, sleeve, colors);
      if (!s.seated && s.pose !== 'working') p.sprite(x + 1, y + 35, hand, colors);
    }
  }
  if (girl && !s.seated && s.pose !== 'working') p.sprite(27, y + 31, satchel, colors);
  if (s.seated) {
    p.sprite(17, y + 31, hand, colors);
    p.sprite(26, y + 31, hand, colors);
  }
}

function mail(p, s, y) {
  const rise = [0, 1, 2, 3, 3, 3, 3, 3, 2, 1, 0, 0][s.f];
  const top = y + 32 - rise;
  p.sprite(17, y + 31, [
    '......###......', '....##YYY##....', '..##YYWYYYY##..', '##YWWYYYYYYYG##'
  ], orange);
  p.sprite(18, top, [
    '############', '#WWWWWWWWWW#', '#WrWWbbbWWg#', '#WWWWWWWWWg#',
    '#WbbbbbbWWg#', '#WWWWWWWWWg#', '############'
  ], orange);
  p.sprite(16, y + 33, [
    '##.............##', '#YW##.......##WY#', '#WWWg##...##gWWW#', '#gWWWWCCgCCWWWWg#',
    '#gWWWWCOCCcWWWWg#', '#gWWWWgccxgWWWWg#', '#gggWWWgxgWWgggg#', '.###############.'
  ], orange);
  p.sprite(13, y + 34, hand, orange);
  p.sprite(29, top + 1, hand, orange);
}

function laptop(p, s, y) {
  const left = [0, 1, 2, 2, 1, 0, 0, 1, 2, 2, 1, 0][s.f];
  p.sprite(14, y + 34, [
    '..#################..', '.#MrrrrrrWWrrrrrrrm#.', '#LMMmmMmmMMmmMmmmMMm#', '.###################.'
  ], mint);
  p.sprite(15, y + 30 + left, hand, mint);
  p.sprite(29, y + 32 - left, hand, mint);
  p.sprite(15, y + 33, [
    '.#################.', '#jRrrrrrrrrrrrrrrh#', '#RrrHHMHHHHHHHHHhh#',
    '#rrHHHHMHHHHHHHHhh#', '.#rHHHHHMHHHHHHhh#.', '.#rHHHHMHHHHHHHhh#.',
    '.#rHHHMHHLLLLHHhh#.', '.#hhhhhhhhhhhhhxh#.', '..###############..'
  ], mint);
  p.dot(29 + (s.f % 3), y + 39, mint.L);
}

function character(p, s, colors) {
  const girl = colors === orange;
  const y = (s.seated ? 4 : 0) - s.hop;
  const tilt = Math.max(-4, y + s.bob + (s.asleep ? 1 : 0));
  if (girl) {
    const sway = s.pose === 'drag' || s.pose === 'cheer' ? 2 : Number(s.f >= 5 && s.f <= 8);
    p.sprite(9 - sway + s.dx, tilt + 18, braid, colors);
    p.sprite(32 + sway + s.dx, tilt + 18, braid, colors);
  }
  if (!s.seated) shoes(p, s, colors);
  jacket(p, s, colors, y);
  if (s.seated) shoes(p, s, colors);
  head(p, s, colors, tilt);
  if (s.smile || s.pose === 'drag') raisedSleeve(p, s, colors, -1, y);
  if (s.smile || s.pose === 'drag' || s.pose === 'tap') raisedSleeve(p, s, colors, 1, y);
  if (s.pose === 'working') {
    if (girl) mail(p, s, y);
    else laptop(p, s, y);
  }
}

function courier(p, s) { character(p, s, orange); }
function coder(p, s) { character(p, s, mint); }

module.exports = { 'pixel-courier': courier, 'pixel-coder': coder };
