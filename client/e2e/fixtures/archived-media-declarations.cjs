'use strict';

// Isolated native chat snapshots and workspaces, with real Markdown, artifact IPC,
// per-turn archives, raster decoding, and an independent Electron process for restart.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { nativeImage } = require('electron');
const journal = require('../../main/conversation/file-change-journal');
const history = require('../../main/conversation/device-history-artifacts.cjs');
const storage = require('../../main/conversation/device-artifact-archive.cjs');
const versions = require('../../main/conversation/artifact-versions.cjs');
const artifacts = require('../../main/conversation/artifact-runtime');
const scans = require('../../main/pi-session/outputs');

const scrolls = [
  '清明上河图/00_张择端原作_完整长卷_拼接.jpg',
  '清明上河图/段3%23原作分段高清.jpg',
  '清明上河图/03#原作细节.jpg',
  '清明上河图/05#清院本局部.jpg',
];
const previews = ['harp-desktop-6.png', 'harp-mobile-500.png'];
const temporary = previews.map(name => '.soduwork/tmp/' + name);
const evidence = ['.soduwork/evidence/harp-desktop.png', '.soduwork/evidence/harp-mobile.png'];
const pi = 'pi-museum', harp = 'opencode-harp';
const delayed = 'opencode-late-images', laterFiles = ['later-a.png', 'later-b.png'];
const initialWidths = [321, 112, 113, 114], revisedWidth = 219;
function declare(paths) {
  return ['\x60\x60\x60soduwork-media', JSON.stringify({ type: 'image', items: paths.map(url => ({ url })) }), '\x60\x60\x60'].join('\n');
}
function picture(width, jpeg) {
  const height = 45, bitmap = Buffer.alloc(width * height * 4, Buffer.from([50, width % 256, 160, 255]));
  const image = nativeImage.createFromBitmap(bitmap, { width, height });
  return jpeg ? image.toJPEG(85) : image.toPNG();
}

async function run({ ipcMain, sessions, root, phase, win, js, until, screenshot }) {
  const fixtureFile = path.join(root, 'media-sessions.json');
  const records = phase === 'restart' ? JSON.parse(fs.readFileSync(fixtureFile, 'utf8')) : {};
  let serial = 0, current;
  const cwd = id => path.join(root, id);
  const snapshot = id => ({ adapterId: records[id].adapterId, messages: records[id].messages,
    ...(id === delayed ? { fileChanges: records[id].journal } : {}),
    tools: [], status: 'idle', execution: { running: false } });
  async function record(id, prompt, answer, files, submittedId) {
    const artifactRoot = cwd(id);
    fs.mkdirSync(artifactRoot, { recursive: true });
    const row = records[id] ||= { adapterId: id === pi ? 'pi' : 'opencode', messages: [] };
    const userMessageIndex = row.messages.length, turnId = submittedId || id + '-' + userMessageIndex;
    const before = await journal.snapshot(artifactRoot, { includeEvidence: true });
    for (const [name, bytes] of files) {
      const file = path.join(artifactRoot, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
    row.messages.push({ role: 'user', text: prompt, submissionId: turnId },
      { role: 'assistant', done: true, blocks: [{ kind: 'text', text: answer }] });
    const changes = journal.compare(before, await journal.snapshot(artifactRoot, { includeEvidence: true }), { turnId });
    changes.userMessageIndex = userMessageIndex;
    if (id === delayed) row.journal = changes;
    const captured = await history.capture({ row: { id, adapterId: row.adapterId, cwd: artifactRoot },
      previous: row.saved, journal: changes, verifiedTurn: true, snapshot: snapshot(id) });
    row.saved = await storage.preserve(root, id, captured, row.saved, () => {});
    fs.writeFileSync(fixtureFile, JSON.stringify(records));
  }
  const revised = 'Update only the long scroll.';
  const createLater = 'Create the two missing images now.';
  if (phase === 'live') {
    const gallery = [scrolls[0], scrolls[1].replace('/', '\\'), scrolls[2], scrolls[3].replace('#', '%23')];
    await record(pi, 'Show the four Qingming scrolls.', 'The complete scroll is \x60' + path.basename(scrolls[0]) + '\x60.\n\n' + declare(gallery),
      [...scrolls.map((name, i) => [name, picture(initialWidths[i], true)]),
        [scrolls[1].replace('%23', '#'), picture(277, true)]]);
    assert.ok(records[pi].saved.archive.versions.every(item => item.metadata.primary === false),
      'a gallery can reference indexed supporting files without promoting them to primary deliveries');
    await record(harp, 'Make a harp site with desktop and mobile screenshots.',
      '[Open the harp website](index.html)\n\n' + declare(temporary), [
        ['index.html', '<!doctype html><meta charset="utf-8"><h1>Verified harp website</h1>'],
        ...temporary.map((name, i) => [name, picture(150 + i, false)]),
      ]);
    assert.deepEqual(records[harp].saved.archive.versions.map(item => item.relative), ['index.html'],
      'the historical archive holds the website alone, even though the private temporary PNGs exist');
    await record(harp, 'Publish the verified screenshots.', declare(evidence), evidence.map((name, i) => [name, picture(208 + i, false)]));
    assert.ok(evidence.every(name => records[harp].saved.archive.versions.some(item => item.relative === name && item.metadata.processEvidence)));
    await record(harp, 'Show the remaining images.', ['\x60\x60\x60soduwork-media', '{ "type": "image", "items": [] }',
      '\x60\x60\x60', '', declare(['damaged.jpg'])].join('\n'), [['damaged.jpg', Buffer.from('Not a JPEG')]]);
    await record(delayed, 'Show the two proposed images.', declare([laterFiles[0], path.join(cwd(delayed), laterFiles[1])]), []);
  }
  const privateFiles = new Set(temporary.map(name => path.resolve(cwd(harp), name)));
  const privateReads = [], restore = [];
  for (const [api, method] of [[fs, 'open'], [fs, 'openSync'], [fs, 'readFile'], [fs, 'readFileSync'], [fs.promises, 'open'], [fs.promises, 'readFile']]) {
    const original = api[method];
    api[method] = function (file, ...args) {
      if (typeof file === 'string' && privateFiles.has(path.resolve(file))) privateReads.push(method);
      return original.call(this, file, ...args);
    };
    restore.push(() => { api[method] = original; });
  }
  const network = [];
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (request, done) => {
    if (decodeURI(request.url).includes('/.soduwork/tmp/')) network.push(request.url);
    done({});
  });
  ipcMain.handle('pi-session-open', (_event, options) => {
    const id = options.chatId, row = records[id]; assert.ok(row);
    const handle = { sessionId: id, ref: 'media-' + ++serial, adapterId: row.adapterId, cwd: cwd(id),
      snapshot: () => snapshot(id), outputSnapshot: () => scans.scan(cwd(id), 0, Date.now(), row.journal) };
    // A live index can reach the renderer before the per-turn backups are available.
    if (id !== delayed || phase === 'restart')
      artifacts.bindTurnArchives(handle, () => versions.readers(root, id, row.saved?.archive, () => {}));
    sessions.set(handle.ref, handle); current = handle;
    return { ok: true, ref: handle.ref, sessionId: id, adapterId: row.adapterId, cwd: cwd(id),
      model: { id: 'fixture', label: 'Fixture' }, snapshot: handle.snapshot() };
  });
  ipcMain.handle('pi-session-send', async (_event, ref, text, _files, options) => {
    assert.equal(ref, current?.ref);
    const id = current.sessionId;
    if (id === delayed) {
      assert.equal(text, createLater);
      await record(id, text, declare(laterFiles), laterFiles.map((name, i) => [name, picture(240 + i, false)]), options.submissionId);
    } else {
      assert.equal(id, pi); assert.equal(text, revised);
      await record(id, revised, declare([scrolls[0]]), [[scrolls[0], picture(revisedWidth, true)]], options.submissionId);
    }
    const state = snapshot(id);
    win.webContents.send('pi-session-event', { kind: 'settled', ref, sessionId: id, snapshot: state });
    return { ok: true, accepted: true, snapshot: state };
  });
  async function enter(id) {
    const accepted = await js('NativeChat.enter("",' + JSON.stringify(id) + ',{adapterId:' + JSON.stringify(records[id].adapterId) + '})');
    assert.equal(accepted, true, 'open ' + id);
    await until(() => js('NativeChat.sessionInfo()?.sessionId===' + JSON.stringify(id)), 'opening ' + id);
  }
  function mediaState() {
    return js('Array.from(document.querySelectorAll("#nchatList .nmsg.ai"), message => ({' +
      'text:message.querySelector(".ntext")?.innerText, cards:[...message.querySelectorAll("[data-output-image]")].map(n=>[n.querySelector("img")?.naturalWidth||0,n.dataset.outputImage]),' +
      'galleries:[...message.querySelectorAll(".noutput-gallery.nmedia-grid")].map(group=>[...group.querySelectorAll("[data-output-image] img")].map(img=>img.naturalWidth)),' +
      'statuses:[...message.querySelectorAll("[role=status]")].map(node=>node.innerText),' +
      'diagnostics:[...message.querySelectorAll("[data-media-diagnostic]")].map(node=>node.dataset.mediaDiagnostic),' +
      'errors:message.querySelectorAll(".nmedia-item[data-media-state=error]").length}))');
  }
  async function inspectImages() {
    // Only visible cards start decoding. A restored conversation may open at
    // either end, so visit each pending image, including the damaged JPEG.
    await js('document.querySelector("#nchatList .nmsg.ai [data-output-image] .nmedia-item[data-media-state=loading]")?.scrollIntoView({block:"center"})');
    return mediaState();
  }
  async function checkScrolls(revisedPresent) {
    let state;
    try {
      await until(async () => {
        state = await inspectImages();
        return state[0]?.galleries.some(group => JSON.stringify(group) === JSON.stringify(initialWidths)) &&
          (!revisedPresent || state[1]?.cards.some(card => card[0] === revisedWidth));
      }, 'the four scrolls in declaration order and the new revision in its own turn');
    } catch (error) { throw Error(error.message + ': ' + JSON.stringify(state)); }
    assert.deepEqual(state[0].cards.map(card => card[0]).sort((a,b)=>a-b), [...initialWidths].sort((a,b)=>a-b));
    assert.equal(new Set(state[0].cards.map(card => card[1])).size, 4);
    if (revisedPresent) {
      assert.deepEqual(state[1].cards.map(card => card[0]), [revisedWidth]);
      assert.notEqual(state[1].cards[0][1], state[0].cards.find(card => card[0] === initialWidths[0])[1]);
    }
    await js('document.querySelector(".nmsg.ai .noutput-gallery [data-output-image]").click()');
    await until(() => js('document.querySelector(".ncw-image img")?.naturalWidth===321'), 'original scroll opens with its original bytes');
  }
  async function checkHarp() {
    let state;
    try {
      await until(async () => {
        state = await inspectImages();
        return state[0]?.statuses.some(status => status.includes(previews[0])) &&
          state[1]?.galleries.some(group => JSON.stringify(group) === '[208,209]');
      }, 'indexed-only screenshot status and two verified evidence previews');
      await until(async () => {
        state = await inspectImages();
        return state[2]?.errors === 1;
      }, 'the damaged image reports a load error when scrolled into view');
    } catch (error) { throw Error(error.message + ': ' + JSON.stringify(state)); }
    assert.deepEqual(state[0].cards, []);
    assert.ok(state[0].diagnostics.includes('unindexed'));
    assert.ok(state[2].diagnostics.includes('invalid'));
    assert.equal(state[2].diagnostics.includes('unindexed'), false);
    for (const relative of temporary) {
      assert.ok(state[0].statuses.some(status => status.includes(path.basename(relative)) && status.includes('索引')), relative);
      const guessedId = require('../../main/conversation/delivery-contract')._artifactId('image', relative);
      const result = await js('soduWorkAPI.conversationSession.artifactAction(NativeChat.sessionInfo().ref,' + JSON.stringify(guessedId) + ',"image")');
      assert.equal(result.ok, false, 'a guessed artifact ID must not authorize a temporary screenshot');
    }
    assert.deepEqual(state[1].cards.map(card => card[0]), [208,209]);
    await js('Array.from(document.querySelectorAll(".nmsg.ai .ntext [data-open-app]")).find(n=>n.textContent.includes("harp website")).click()');
    await until(async () => {
      for (const view of win.contentView.children) {
        const page = view.webContents;
        if (page && !page.isDestroyed() && page.getURL().endsWith('/index.html') &&
            await page.executeJavaScript('document.querySelector("h1")?.innerText') === 'Verified harp website') return true;
      }
      return false;
    }, 'real native website view opens independently of its missing temporary previews');
  }
  async function send(text) {
    await js('(()=>{const input=document.querySelector("#nchatInput");input.value=' + JSON.stringify(text) +
      ';input.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("#nchatSend").click()})()');
  }
  async function checkDelayed(created) {
    let state;
    try {
      await until(async () => {
        state = await inspectImages();
        return state[0]?.diagnostics.length && (!created ||
          state[1]?.galleries.some(group => JSON.stringify(group) === '[240,241]'));
      }, 'newly produced screenshots load on their own reply');
    } catch (error) { throw Error(error.message + ': ' + JSON.stringify(state)); }
    assert.deepEqual(state[0].cards, [], 'a later live file cannot fill an earlier missing declaration');
    assert.deepEqual(state[0].diagnostics, ['unindexed', 'unindexed']);
    await js('document.querySelector("#nchatList .nmsg.ai [data-media-diagnostic]").scrollIntoView({block:"center"})');
    await until(async () => {
      const [first] = await mediaState();
      return laterFiles.every(name => first.statuses.some(status => status.includes(name)));
    }, 'both unavailable image names are visible when their original reply is in view');
  }
  try {
    await js('SoduWorkAPI.myModels=async()=>({usable:[{name:"fixture", label:"Fixture"}]});void 0');
    await enter(pi); await checkScrolls(phase === 'restart');
    await enter(harp); await checkHarp();
    await enter(pi); await checkScrolls(phase === 'restart');
    if (phase === 'live') {
      await send(revised);
      await checkScrolls(true);
      await enter(harp); await checkHarp(); await enter(pi); await checkScrolls(true);
    }
    await enter(delayed); await checkDelayed(phase === 'restart');
    if (phase === 'live') { await send(createLater); await checkDelayed(true); }
    await enter(harp); await checkHarp(); await enter(delayed); await checkDelayed(true);
    await enter(pi); await checkScrolls(true);
    await screenshot(phase);
    if (phase === 'live') {
      // On restart only the turn archives can supply the delivered bytes.
      for (const name of scrolls) fs.unlinkSync(path.join(cwd(pi), name));
      for (const name of ['index.html', ...evidence, 'damaged.jpg']) fs.unlinkSync(path.join(cwd(harp), name));
      for (const name of laterFiles) fs.unlinkSync(path.join(cwd(delayed), name));
    }
    assert.deepEqual(privateReads, [], 'private screenshot bytes must not be opened by Electron main');
    assert.deepEqual(network, [], 'the renderer must not request a private screenshot URL');
    assert.deepEqual(await js('window.errors'), []);
    console.log('Media declarations: ' + phase + ' passed for Pi and OpenCode.');
  } finally {
    for (const undo of restore.reverse()) undo();
  }
}
module.exports = { run };
