'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const journal = require('../../main/conversation/file-change-journal');

function install(ipcMain, webContents) {
  const snapshots = new Map();
  let nextSend;
  ipcMain.handle('pi-session-send', (_event, ref, text, attachments, options) => {
    assert.ok(nextSend && nextSend.ref === ref, 'Expected a follow-up to the reopened conversation');
    nextSend.received = { text, attachments, options };
    return nextSend.reply.promise;
  });
  function publish(ref, kind, snapshot) {
    snapshots.set(ref, snapshot);
    webContents().send('pi-session-event', { ref, kind, snapshot });
  }
  return {
    snapshot: ref => snapshots.get(ref),
    async verify({ js, click, until, handle, historicalLink, releaseIndex }) {
      const { ref, cwd, adapterId } = handle;
      const visible = text => js('document.querySelector("#nchatList").innerText.includes(' + JSON.stringify(text) + ')');
      const closed = async stage => assert.equal(await js('document.querySelector(".ncw").getAttribute("aria-hidden")'), 'true', adapterId + ': ' + stage);
      let snapshot = handle.snapshot();
      for (const attached of [false, true]) {
        const text = attached ? 'Read the attached file and write the new report.' : 'Please summarize the previous answer in one sentence.';
        const answer = attached ? 'Saved [current-report.md](current-report.md).' : 'The first report is ready.';
        if (attached) {
          await js(`(() => {
            const files = new DataTransfer();
            files.items.add(new File(['# Review input'], 'source-note.md', {type:'text/markdown'}));
            const input = document.querySelector('#nchatFile');
            input.files = files.files; input.dispatchEvent(new Event('change', {bubbles:true}));
          })()`);
          await until(() => js('document.querySelector("#nchatAtts").innerText.includes("source-note.md")'));
        }
        await js('document.querySelector("#nchatInput").value=' + JSON.stringify(text) + ';document.querySelector("#nchatInput").dispatchEvent(new Event("input",{bubbles:true}));');
        nextSend = { ref, reply: Promise.withResolvers() };
        await click('document.querySelector("#nchatSend")');
        try { await until(() => nextSend.received); }
        catch (error) {
          const state = await js(`({ input: document.querySelector('#nchatInput').value, button: document.querySelector('#nchatSend').title,
            chat: document.querySelector('#nchatScroll').innerText.slice(-700), errors: window.errors, notices: window.notices })`);
          throw Error(adapterId + ': follow-up missing: ' + error.message + ' ' + JSON.stringify(state));
        }
        const admitted = nextSend.received;
        assert.equal(admitted.text, text);
        assert.deepEqual(admitted.attachments.map(file => file.name), attached ? ['source-note.md'] : []);
        if (attached) assert.equal(Buffer.from(admitted.attachments[0].data).toString(), '# Review input');
        if (!attached) {
          releaseIndex();
          await until(() => js('Boolean(' + historicalLink + ') && ChatWorkbench.state().count > 0'));
        }
        await closed('pending send opened the old report');

        const user = { role: 'user', text, sentAt: Date.now(), submissionId: admitted.options.submissionId };
        const running = { ...snapshot, status: 'streaming', messages: [...snapshot.messages, user] };
        nextSend.reply.resolve({ ok: true, snapshot: running });
        nextSend = null;
        const progress = 'Reading the ' + (attached ? 'attachment.' : 'previous message.');
        publish(ref, 'snapshot', { ...running, messages: [...running.messages,
          { role: 'assistant', done: false, blocks: [{ kind: 'text', text: progress }] }] });
        await until(() => visible(progress));
        await closed('starting the follow-up opened a historical file or the input attachment');

        snapshot = { ...running, status: 'idle', messages: [...running.messages,
          { role: 'assistant', done: true, blocks: [{ kind: 'text', text: answer }] }] };
        if (attached) {
          const before = await journal.snapshot(cwd);
          fs.writeFileSync(path.join(cwd, 'current-report.md'), '# Current report');
          snapshot.fileChanges = journal.compare(before, await journal.snapshot(cwd), { turnId: user.submissionId });
        }
        publish(ref, 'settled', snapshot);
        await until(() => visible(attached ? 'current-report.md' : answer));
        if (!attached) await closed('settling a text-only answer opened the old report');
      }
      await until(() => js('ChatWorkbench.state().open && document.querySelector(".ncw-markdown h1")?.textContent==="Current report"'));
      await click('document.querySelector("[data-wb-close]")');
      await until(() => js('!ChatWorkbench.state().open'));
      publish(ref, 'file-changes', snapshot);
      await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await closed('refreshing the same output reopened the manually closed preview');
      await click(historicalLink);
      await until(() => js('ChatWorkbench.state().open && document.querySelector(".ncw-markdown h1")?.textContent==="Markdown 交付验收"'));
      snapshots.delete(ref);
    },
  };
}

module.exports = { install };
