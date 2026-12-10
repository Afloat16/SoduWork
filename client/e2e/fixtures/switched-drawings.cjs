'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { nativeImage } = require('electron');
const journal = require('../../main/conversation/file-change-journal');
const history = require('../../main/conversation/device-history-artifacts.cjs');
const storage = require('../../main/conversation/device-artifact-archive.cjs');
const versions = require('../../main/conversation/artifact-versions.cjs');

function png(width) {
  const height = 72;
  const pixels = Buffer.alloc(width * height * 4, Buffer.from([width, 90, 160, 255]));
  return nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
}

async function create(profile, id, width) {
  const relative = 'gallery/林间航线.png';
  return createArtifact(profile, id, relative, png(width), 'Draw a flight map.');
}

async function createArtifact(profile, id, relative, bytes, prompt) {
  const cwd = path.join(profile, id);
  fs.mkdirSync(cwd);
  const file = path.join(cwd, relative);
  const before = await journal.snapshot(cwd), turnId = 'turn:' + id;
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, bytes);
  const changes = journal.compare(before, await journal.snapshot(cwd), { turnId });
  changes.userMessageIndex = 0;
  const capture = await history.capture({ row: { id, cwd }, journal: changes, verifiedTurn: true });
  const saved = await storage.preserve(profile, id, capture, null, () => {});
  assert.equal(saved.archive.files.length, 1);
  const versionsForTurn = await versions.readers(profile, id, saved.archive, () => {});
  assert.equal(versionsForTurn.length, 1);
  assert.equal(versionsForTurn[0].turnId, turnId);
  assert.equal(versionsForTurn[0].userMessageIndex, 0);
  const entries = [{ seq: 1, kind: 'user', text: prompt, at: new Date().toISOString() },
    { seq: 2, kind: 'say', text: '[' + path.basename(relative) + '](' + encodeURI(relative) + ')' }];
  // The working copy can disappear between visits. Only the producing turn's bytes may reopen.
  fs.unlinkSync(file);
  return { cwd, entries, readers: () => versions.readers(profile, id, saved.archive, () => {}) };
}

async function visit({ js, until, click }, adapter, id, width) {
  await js('NativeChat.enter("",' + JSON.stringify(id) + ',{adapterId:' + JSON.stringify(adapter) + '});void 0;');
  try {
    await until(() => js('document.querySelector(\'.nmsg.ai .noutput-image [data-media-state="ready"] img\')?.naturalWidth===' + width));
    await click('document.querySelector(".nmsg.ai .noutput-image")');
    await until(() => js('document.querySelector(".ncw-image img")?.naturalWidth===' + width));
  } catch (error) {
    const state = await js('({ widths: [...document.querySelectorAll(".noutput-image img,.ncw-image img")].map(image => image.naturalWidth), workbench: ChatWorkbench.state() })');
    throw Error(id + ': expected the ' + width + 'px archived drawing. ' + error.message + ' ' + JSON.stringify(state));
  }
}

module.exports = { create, createArtifact, visit, png };
