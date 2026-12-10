(function (global) {
  'use strict';
  // A bounded cache of the sender's own attachment labels and display previews.
  // Only a subsequently authorized user event can expose a cached turn.
  const maxTurns = 64, maxBytes = 8 * 1024 * 1024, maxPreview = 160 * 1024;
  const maxAge = 30 * 24 * 60 * 60 * 1000;
  let opening;
  const request = operation => new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
  function database() {
    if (!opening) {
      const op = global.indexedDB.open('soduwork-mobile-sent-inputs', 1);
      op.onupgradeneeded = () => {
        const rows = op.result.createObjectStore('turns', {keyPath:['scope','task','key']});
        rows.createIndex('task', ['scope','task']);
        rows.createIndex('scope', 'scope');
      };
      opening = new Promise((resolve, reject) => {
        op.onblocked = () => reject(Error('Attachment storage is busy'));
        request(op).then(resolve, reject);
      }).then(db => {
        db.onversionchange = () => { db.close(); opening = null; };
        return db;
      }).catch(error => { opening = null; throw error; });
    }
    return opening;
  }
  async function preview(file) {
    if (!/^image\/(?:png|jpeg|webp|gif|bmp|avif|hei[cf])$/i.test(file.type || file.mimeType || '') &&
        !/\.(?:png|jpe?g|webp|gif|bmp|avif|hei[cf])$/i.test(file.name)) return '';
    const url = URL.createObjectURL(new Blob([file.data], {type:file.type || file.mimeType}));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      for (const side of [640, 384, 256]) {
        const factor = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * factor));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * factor));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        const value = canvas.toDataURL('image/webp', 0.74);
        if (value.length <= maxPreview && /^data:image\/(?:webp|png);base64,/.test(value)) return value;
      }
      return '';
    } finally { URL.revokeObjectURL(url); }
  }
  async function load(scope, task) {
    if (!scope || !task) return new Map();
    try {
      const db = await database();
      const rows = await request(db.transaction('turns').objectStore('turns').index('task').getAll([scope,task]));
      return new Map(rows.filter(row => Date.now() - row.at < maxAge).map(row => [row.key, row]));
    } catch (_) { return new Map(); }
  }
  async function prepare(files) {
    const inputs = [];
    for (const file of files) {
      let image = '';
      try { image = await preview(file); } catch (_) { /* Preserve the file label on decode failure. */ }
      inputs.push({name:file.name, size:file.data.byteLength, type:file.mimeType || file.type || '', image});
    }
    return inputs;
  }
  async function save(scope, task, key, inputs) {
    const row = {scope, task, key, inputs, at:Date.now()};
    row.bytes = inputs.reduce((size, item) => size + item.image.length + item.name.length * 2 + 100, 0);
    try {
      const db = await database(), tx = db.transaction('turns', 'readwrite'), store = tx.objectStore('turns');
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const previous = store.index('scope').getAll(scope);
        previous.onsuccess = () => {
          let bytes = row.bytes, count = 1;
          for (const old of previous.result.sort((a,b) => b.at-a.at)) {
            if (old.task === task && old.key === key) continue;
            if (row.at - old.at >= maxAge || count >= maxTurns || bytes + old.bytes > maxBytes) store.delete([scope,old.task,old.key]);
            else { count++; bytes += old.bytes; }
          }
          store.put(row);
        };
      });
    } catch (_) { /* Restricted browsers still show this view's accepted turn. */ }
    return row;
  }
  function recorded(handle, event) {
    const exact = handle.sentInputs?.get(event.admissionKey);
    if (exact) return exact;
    const first = handle.sentInputs?.get('first');
    if (!first || (event.seq !== 1 && event.round !== 1)) return null;
    for (const item of handle.events.values()) {
      if (item.kind === 'user' && item.seq < event.seq) return null;
    }
    return first;
  }
  function project(handle, event) {
    const remote = Array.isArray(event.attachments) ? event.attachments : [];
    const row = recorded(handle, event);
    if (!row) return remote;
    // Never borrow a preview from another file with an equal name. Slots
    // belong to this receipt, and contradictory server metadata takes priority.
    if (remote.length && (remote.length !== row.inputs.length || remote.some((file, i) =>
      (file?.name || file?.filename || file) !== row.inputs[i].name ||
      (typeof file?.size === 'number' && file.size !== row.inputs[i].size)))) return remote;
    return row.inputs.map((file, i) => {
      const original = remote[i] && typeof remote[i] === 'object' ? remote[i] : {};
      if (original.previewRef || original.kind === 'dir') return original;
      const type = file.image ? file.image.slice(5, file.image.indexOf(';')) : file.type;
      return {
        ...original,
        name: original.name || original.filename || file.name,
        size: original.size ?? file.size,
        ...(!original.type && !original.contentType ? {type} : {}),
        ...(file.image ? {previewRef:'mobile-sent:' + event.seq + ':' + i} : {}),
      };
    });
  }
  function image(handle, token) {
    const match = /^mobile-sent:(\d+):(\d+)$/.exec(token);
    if (!match) return null;
    const event = handle.events.get(Number(match[1]));
    if (event?.kind !== 'user' || project(handle,event)[Number(match[2])]?.previewRef !== token) return null;
    const row = recorded(handle,event);
    const preview = row?.inputs[Number(match[2])]?.image;
    if (!preview) return null;
    const [, mimeType, data] = /^data:(image\/(?:webp|png));base64,(.+)$/.exec(preview) || [];
    return data ? {ok:true, mimeType, data} : null;
  }
  function refreshStreamingCards(previous, snapshot, ref, api) {
    if (previous?.status !== 'streaming' || snapshot.status !== 'streaming' ||
        previous.messages === snapshot.messages || global.NativeChat?.sessionInfo?.()?.ref !== ref) return;
    // The desktop live-tail renderer can retain a user row while mobile is
    // decoding its thumbnail or receiving corrected attachment metadata.
    const cards = global.ConversationAttachments;
    for (const [index, message] of snapshot.messages.entries()) {
      const before = previous.messages[index];
      if (message.role !== 'user' || !message.taskOutputKey || before?.taskOutputKey !== message.taskOutputKey ||
          message.attachments === before.attachments || !(message.attachments?.length || before.attachments?.length)) continue;
      const markup = cards.messageHtml(message.attachments);
      if (markup === cards.messageHtml(before.attachments)) continue;
      const row = global.document.querySelector('#nchatList .nmsg.user[data-chat-node="message:' + index + '"]');
      const slot = row?.querySelector('[data-workflow-message-key]');
      if (slot?.dataset.workflowMessageKey !== message.taskOutputKey) continue;
      const current = row.querySelector('.nuser-atts');
      const anchor = current || row.querySelector('.nmessage-footer') || slot;
      if (markup) anchor.insertAdjacentHTML('beforebegin', markup);
      current?.remove();
      if (markup) cards.hydrateMessageImages(row, {ref, api});
    }
  }
  global.SoduWorkSentInputs = {load, prepare, save, project, image, refreshStreamingCards};
})(window);
