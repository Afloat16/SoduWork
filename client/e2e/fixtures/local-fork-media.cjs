'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = async ({ win, js, click, wait, key, fill, shot, mark, opened, openMenu, delay, report, root, electron }) => {
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const events = [];
  const record = (action, file) => {
    assert.ok(fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep));
    events.push({ action, name: path.basename(file), sha: fs.statSync(file).isFile() ? hash(file) : null });
  };
  let track;
  electron.shell.openPath = async file => {
    record('open', file);
    if (path.extname(file) === '.mp3') track = fs.readFileSync(file).toString('base64');
    return '';
  };
  electron.shell.showItemInFolder = file => record('reveal', file);
  electron.shell.openExternal = async () => { throw Error('Unexpected external URL'); };
  report.media = { events };
  const enabled = kind => !process.env.SODUWORK_FORK_MEDIA_ONLY || process.env.SODUWORK_FORK_MEDIA_ONLY.split(',').includes(kind);
  const press = async selector => {
    await wait(`!!document.querySelector(${JSON.stringify(selector)})`, selector, 5000);
    if (await js(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().top < 92`)) {
      win.webContents.sendInputEvent({type:'mouseWheel', x:540, y:340, deltaY:650, deltaX:0, canScroll:true});
      await delay(300);
    }
    await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center',behavior:'instant'})`);
    await delay(350);
    try { await click(selector); } catch (error) { await shot('obscured'); throw error; }
  };
  const media = name => path.join(root, 'media', name);
  const toolbar = async (label, name) => {
    await js(`window.copiedLocation = ''; Object.defineProperty(navigator.clipboard, 'writeText',
      {configurable:true,value: async value => { window.copiedLocation = value; }})`);
    await click('[data-wb-copy-location]');
    await wait('!!window.copiedLocation', label + ' copy file location ' + name, 6500);
    const location = await js('window.copiedLocation');
    assert.ok(location.endsWith(name) && location.includes('delivery-archives'), label + ' copy verified location: ' + name);
    assert.equal(hash(location), hash(media(name)), label + ' copied path content');
    report.media[label + ':' + name + ':location'] = 'delivery-archives';
    await click('[data-wb-reference]');
    await wait(`document.querySelector('#nchatInput').value.includes('${name}')`, label + ' reference ' + name, 3000);
    await click('#nchatInput');
    key('A', ['control']);
    key('Backspace');
    await wait("!document.querySelector('#nchatInput').value", 'clear reference', 3000);
    mark(label + ' referenced and copied location of ' + name);
  };
  const close = async () => {
    if (await js('ChatWorkbench.state().open')) {
      await click('[data-wb-close]');
      await wait('!ChatWorkbench.state().open', 'close preview');
    }
  };
  await click('.ws-chat[data-chat-id="' + opened.sessionId + '"]');
  win.setContentSize(1280, 1090);
  await wait('NativeChat.sessionInfo().sessionId === ' + JSON.stringify(opened.sessionId), 'source active');
  const sessions = new Set([opened.sessionId]);
  for (const label of ['source', 'fork', 'grandchild']) {
    const scope = label === 'source' ? '#nchatList' : '.ws-fork-page';
    if (label === 'fork') {
      await openMenu(opened.sessionId);
      await click('.ws-chat-menu:popover-open .ws-fork-trigger');
    } else if (label === 'grandchild') {
      await press(scope + ' [data-local-fork]');
      await click('.ws-chat-menu:popover-open [data-fork-reply]');
    }
    if (label !== 'source') {
      await wait(`!!NativeChat.sessionInfo().sessionId &&
        !${JSON.stringify([...sessions])}.includes(NativeChat.sessionInfo().sessionId) &&
        !!document.querySelector('.ws-fork-page [data-output-image]')`, label + ' independent chat and media');
      sessions.add(await js('NativeChat.sessionInfo().sessionId'));
    }
    await delay(800);
    await shot(label);
    // Saving the source changes this action's caption. Verify each receipt separately below.
    report.media[label] = await js(`[...document.querySelector('${scope}').querySelectorAll('[data-open-app],[data-output-image],[data-output-video],.ndelivery-action')]
      .map(el => el.hasAttribute('data-delivery-retry') ? 'data-delivery-retry' :
        el.dataset.openApp || el.dataset.outputImage || el.dataset.outputVideo || el.title)`);
    if (label !== 'source') assert.deepEqual(report.media[label], report.media.source);
    await close();
    const inline = name => scope + ' .noutput-inline[title$="' + name + '"]';
    const row = name => scope + ' .ndelivery-files [data-open-app="' + report.media[label][['tone.mp3', 'orbit.mp4', 'proof.pdf'].indexOf(name)] + '"]';
    if (enabled('audio')) {
      for (const selector of [inline('tone.mp3'), row('tone.mp3')]) {
        const index = events.length;
        await press(selector);
        for (let i = 0; i < 40 && !events[index]; ++i) await delay(100);
        assert.equal(events[index]?.action, 'open', label + ': MP3 did not reach the player');
        assert.equal(events[index].sha, hash(media('tone.mp3')));
        const sample = await js(`(async()=>{const player = new Audio('data:audio/mpeg;base64,${track}');
          player.muted=true; await player.play(); await new Promise(resolve=>setTimeout(resolve,320));
          player.pause();return [player.duration,player.currentTime]})()`);
        assert.ok(Math.abs(sample[0] - 2) < 0.2 && sample[1] > 0, JSON.stringify(sample));
        report.media[label + 'Audio'] = sample;
        mark(label + ' MP3 player received the original bytes via ' + (selector.includes('inline') ? 'link' : 'row'));
      }
    }
    if (enabled('video')) {
      const inlineMovie = scope + ' [data-output-video] video';
      await wait(`document.querySelector('${inlineMovie}')?.videoWidth === 320`, label + ' video thumbnail', 6500);
      for (const [key, selector] of [['link', inline('orbit.mp4')], ['thumbnail', inlineMovie], ['row', row('orbit.mp4')]]) {
        await press(selector);
        await wait("ChatWorkbench.state().open && !!document.querySelector('.ncw-video video')", label + ' open video ' + key, 6000);
        const frame = await js(`(async()=>{const v = document.querySelector('.ncw-video video'); v.muted=true; await v.play();
          await new Promise(resolve=>setTimeout(resolve,350)); v.pause(); return [v.currentTime, v.duration, v.videoWidth, v.videoHeight, v.getVideoPlaybackQuality().totalVideoFrames]})()`);
        assert.ok(frame[0] > 0 && Math.abs(frame[1]-2) < 0.15 && frame[2] === 320 && frame[3] === 180 && frame[4] > 1, JSON.stringify(frame));
        report.media[label + key] = frame;
        if (key === 'thumbnail') await shot(label + '-video');
        if (key === 'row') {
          const index = events.length;
          await click('[data-wb-file-open]');
          for (let i = 0; i < 30 && !events[index]; ++i) await delay(100);
          assert.equal(events[index]?.sha, hash(media('orbit.mp4')), label + ' native video');
          await toolbar(label, 'orbit.mp4');
        }
        mark(label + ' MP4 decoded and played via ' + key);
        await close();
      }
    }
    if (enabled('pdf')) {
      for (const [kind, selector] of [['link', inline('proof.pdf')], ['row', row('proof.pdf')]]) {
        await press(selector);
        await delay(1800);
        const tabs = electron.webContents.getAllWebContents().filter(c => !c.isDestroyed() && c !== win.webContents);
        report.media[label + kind + 'Pdf'] = tabs.map(c => [c.getType(), c.getURL().split('?')[0].slice(-86),c.getTitle()]);
        await shot(label + '-pdf-' + kind);
        const preview = tabs.find(c => /pdf/i.test(c.getTitle() + c.getURL()));
        assert.ok(preview, label + ' PDF viewer ' + JSON.stringify(report.media[label + kind + 'Pdf']));
        const url = new URL(preview.getURL());
        assert.equal(url.hostname, '127.0.0.1');
        const response = await fetch(url, { redirect: 'error' });
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
        const sha = crypto.createHash('sha256').update(bytes).digest('hex');
        assert.equal(hash(media('proof.pdf')), sha);
        if (report.media.pdfSha) assert.equal(sha, report.media.pdfSha);
        report.media.pdfSha = sha;
        report.media[label + kind + 'Document'] = await preview.executeJavaScript("document.querySelector('embed')?.type || document.contentType");
        assert.equal(report.media[label + kind + 'Document'], 'application/pdf');
        if (win.isVisible()) fs.writeFileSync(path.join(root, label + '-' + kind + '-native.png'), (await preview.capturePage()).toPNG());
        mark(label + ' PDF viewer via ' + kind);
        await close();
      }
    }
    if (enabled('image')) {
      const selector = scope + ' [data-output-image] img';
      await wait(`document.querySelector('${selector}')?.naturalWidth === 320`, label + ' image thumbnail', 6000);
      await press(selector);
      await wait("document.querySelector('.ncw-image img')?.naturalWidth === 320", label + ' image preview', 6000);
      await shot(label + '-image');
      report.media[label + 'ImageButtons'] = await js("[...document.querySelectorAll('.ncw-dochead button')].map(b=>b.title)");
      mark(label + ' generated image opens from the transcript');
      let copied;
      const capture = image => { copied = image.toBitmap(); };
      electron.clipboard.writeImage = capture;
      electron.clipboard.write = async items => {
        const blob = await items[0].getType('image/png');
        capture(electron.nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())));
      };
      await click('[data-wb-image-copy]');
      for (let i = 0; i < 30 && !copied; ++i) await delay(100);
      assert.ok(copied?.equals(electron.nativeImage.createFromPath(media('sun.png')).toBitmap()), label + ' clipboard pixels');
      mark(label + ' copy full image');
      const index = events.length;
      await click('[data-wb-file-open]');
      for (let i = 0; i < 30 && !events[index]; ++i) await delay(100);
      assert.equal(events[index]?.sha, hash(media('sun.png')), label + ' open image in native app');
      mark(label + ' image sent to native viewer');
      await toolbar(label, 'sun.png');
      await close();
    }
    if (enabled('delivery')) {
      const box = scope + ' .ndelivery';
      assert.equal(await js(`document.querySelectorAll('${box} .ndelivery-files [data-delivery-export-version],${box} .ndelivery-more').length`), 0);
      // The member rows only preview. Verify their archived bytes through
      // the same save API still used by the separate file workbench.
      const prefix = label + '-export-';
      for (const name of ['tone.mp3', 'orbit.mp4', 'proof.pdf']) {
        const filename = path.join(root, prefix + name);
        electron.dialog.showSaveDialog = async () => ({ canceled: false, filePath: filename });
        const saved = await js(`(() => {
          const member = document.querySelector(${JSON.stringify(row(name))});
          const ref = window.LocalChatFork?.pageFor(member)?.ref || NativeChat.sessionInfo().ref;
          return soduWorkAPI.conversationSession.saveDelivery(ref, [member.dataset.openApp]);
        })()`);
        assert.ok(saved.ok, label + ' save ' + name + ': ' + saved.reason);
        for (let i = 0; i < 80 && fs.statSync(filename, { throwIfNoEntry: false })?.size !== fs.statSync(media(name)).size; ++i) await delay(100);
        assert.equal(hash(filename), hash(media(name)), label + ' export ' + name);
        mark(label + ' exported exact ' + name);
      }
      for (const [key, action] of [['reveal', 'reveal'], ['archive', 'open']]) {
        const index = events.length;
        await press(box + ' .ndelivery-actions [data-delivery-' + key + ']');
        for (let i = 0; i < 60 && !events[index]; ++i) await delay(100);
        assert.equal(events[index]?.action, action, label + ' ' + key);
        mark(label + ' package ' + key);
      }
      const save = box + ' [data-delivery-retry]';
      if (label === 'source' && process.env.SODUWORK_FORK_SAVE_FIRST === '1') {
        mark('source left unsaved for independent fork save');
        continue;
      }
      if (!await js(`document.querySelector('${save}')?.classList.contains('is-saved')`)) await press(save);
      await wait(`document.querySelector('${save}')?.classList.contains('is-saved')`, label + ' library receipt', 8000);
      report.media[label + 'Save'] = await js(`document.querySelector('${save}')?.title`);
      if (label !== 'source' && report.media.sourceSave) assert.equal(report.media[label + 'Save'], report.media.sourceSave);
      await shot(label + '-save');
      assert.ok(await js(`document.querySelector('${save}')?.classList.contains('is-saved')`), label + ' library save: ' + report.media[label + 'Save']);
      mark(label + ' saved to local library');
    }
    mark(label + ' media actions');
  }
  if (!process.env.SODUWORK_FORK_MEDIA_ONLY) {
    await fill('#nchatInput', 'Continue independently.');
    await click('#nchatSend');
    await wait("!!document.querySelector('#nchatList .nmsg.ai [data-local-fork]')", 'sent fork', 24000);
    const child = await js('NativeChat.sessionInfo().sessionId');
    assert.ok(child && child !== opened.sessionId);
    await click('.ws-chat[data-chat-id="' + opened.sessionId + '"]');
    await wait("!document.querySelector('.ws-fork-page')", 'left child');
    await click('.ws-chat[data-chat-id="' + child + '"]');
    await wait("document.querySelector('.ws-fork-page [data-output-image] img')?.naturalWidth === 320", 'restored generated image');
    const panel = '.ws-fork-page';
    const ids = await js(`[...document.querySelectorAll('${panel} [data-open-app],${panel} [data-output-image],${panel} [data-output-video]')].map(el=>el.dataset.openApp||el.dataset.outputImage||el.dataset.outputVideo)`);
    assert.deepEqual(ids, report.media.source.filter(id=>id.startsWith('version:')));
    await press(panel + ' [data-output-video] video');
    await wait("!!document.querySelector('.ncw-video video')?.videoWidth", 'reopened movie metadata');
    await shot('reopened');
    mark('sent grandchild retains all four version IDs and reopens the video');
  }
};
