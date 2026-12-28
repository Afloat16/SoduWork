'use strict';

// Run "node scripts/companion-pixel/render.cjs" from client/ to refresh the
// original, transparent pixel art. No image downloads or graphics runtime.
const fs = require('node:fs');
const path = require('node:path');
const { surface } = require('./raster.cjs');

const size = 48, frames = 12;
const actions = ['ready', 'working', 'resting', 'sleep', 'complete', 'tap', 'cheer', 'drag'];
const directions = [[-1,-1], [0,-1], [1,-1], [-1,0], [1,0], [-1,1], [0,1], [1,1]];
const rows = [...actions, ...directions.map(() => 'ready'), 'ready'];
const strip = [['resting', 1], ['ready', 0], ['working', 3], ['complete', 4], ['sleep', 3]];

function frame(draw, row, f) {
  const pose = rows[row];
  const [dx, dy] = directions[row - actions.length] || [0, 0];
  const asleep = pose === 'sleep', seated = asleep || pose === 'resting';
  const smile = pose === 'complete' || pose === 'cheer';
  const wave = smile || pose === 'tap' ? [0,1,2,4,4,3,2,4,4,3,2,1][f] : 0;
  const hop = smile ? [0,0,2,4,5,4,2,0,0,1,0,0][f] : pose === 'tap' ? [0,0,1,2,3,2,1,0,0,0,0,0][f] : 0;
  const bob = hop || pose === 'drag' ? 0 : Number(f >= 4 && f <= 8);
  const blink = asleep || (!smile && f === 10 && !['tap','drag'].includes(pose));
  const p = surface(size, size);
  if (pose !== 'drag') p.oval(24, 45, (seated ? 14 : 11) - hop, 1, '#291e531e');
  draw(p, { pose, f, dx, dy, blink, smile, mouth: row === rows.length - 1, seated, asleep, hop, bob, wave });

  if (asleep) {
    const dy = Math.floor(f / 4);
    const colors = { a: '#625690', b: '#fffaff' };
    p.sprite(37, 12 - dy, ['bbbbb','baaab','bbabb','baaab','bbbbb'], colors);
    if (f > 1 && f < 11) p.sprite(40, 6 - dy, ['bbbbbb','baaaab','bbbabb','bbabbb','baaaab','bbbbbb'], colors);
  }
  if (smile && f > 0 && f < 11) {
    for (const [x, y, phase] of [[6,16,0],[40,10,5],[43,27,2],[4,31,6]]) {
      const cy = y - Math.floor(f / 2), pulse = (f + phase) % 6;
      // Never paint a celebration sparkle over the raised hands or ears.
      const radius = pulse > 3 ? 2 : 1;
      const occupied = (i, j) => p.data[((cy + j) * size + x + i) * 4 + 3];
      let clear = true;
      for (let i = -radius; i <= radius; i++) {
        if (occupied(i, 0) || occupied(0, i)) clear = false;
      }
      if (!clear) continue;
      if (pulse < 2) p.dot(x, cy, '#e89139');
      else {
        if (pulse > 3) {
          p.line(x - 2, cy, x + 2, cy, '#dc6c36');
          p.line(x, cy - 2, x, cy + 2, '#dc6c36');
        }
        p.star(x, cy, '#ffba32');
        p.dot(x, cy, '#ffffda');
      }
    }
  }
  return p;
}

function assets(draw) {
  const atlas = surface(frames * size, rows.length * size);
  rows.forEach((_, r) => {
    for (let f = 0; f < frames; f++) atlas.paste(frame(draw, r, f), f * size, r * size);
  });
  const poses = surface(strip.length * size, size);
  strip.forEach(([pose, f], i) => poses.paste(frame(draw, actions.indexOf(pose), f), i * size, 0));
  return { '.png': frame(draw, 0, 0), '-poses.png': poses, '-atlas.png': atlas };
}

if (require.main === module) {
  const people = require('./people.cjs');
  const friends = require('./friends.cjs');
  const dest = path.resolve(__dirname, '../../assets/pet-skins/companions');
  for (const [id, draw] of Object.entries({ ...people, ...friends })) {
    for (const [suffix, surface] of Object.entries(assets(draw))) {
      fs.writeFileSync(path.join(dest, id + suffix), surface.png());
    }
  }
}
module.exports = { size, frames, actions, directions, rows, frame, assets };
