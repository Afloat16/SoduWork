(function (global) {
  'use strict';
  const MAX_FILES = 20, MAX_BYTES = 90 * 1024 * 1024, MAX_SCOPE_BYTES = 256 * 1024 * 1024;
  function create() {
    let opening;
    const request = value => new Promise((resolve, reject) => {
      value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error);
    });
    const complete = tx => new Promise((resolve, reject) => {
      tx.oncomplete = resolve; tx.onabort = () => reject(tx.error || Error('草稿保存已中断'));
      tx.onerror = () => {};
    });
    function open() {
      if (!global.indexedDB) return Promise.reject(Error('当前浏览器无法保存附件草稿'));
      if (!opening) opening = new Promise((resolve, reject) => {
        const operation = global.indexedDB.open('soduwork-mobile-drafts-v1', 1);
        let failed = false;
        operation.onupgradeneeded = () => {
          operation.result.createObjectStore('drafts', {keyPath: ['scope', 'key']});
          operation.result.createObjectStore('meta', {keyPath: ['scope', 'key']}).createIndex('activeScope', 'activeScope');
        };
        operation.onerror = () => {failed = true; opening = null; reject(operation.error);};
        operation.onblocked = () => {failed = true; opening = null; reject(Error('请关闭旧的对话页面后重试保存草稿'));};
        operation.onsuccess = () => {
          const db = operation.result;
          if (failed) {db.close(); return;}
          db.onversionchange = () => {db.close(); opening = null;};
          db.onclose = () => {opening = null;}; resolve(db);
        };
      }).catch(error => {opening = null; throw error;});
      return opening;
    }
    function validate(value) {
      if (value === null) return 0;
      if (!value || typeof value.text !== 'string' || value.text.length > 200000 ||
          !Array.isArray(value.files) || value.files.length > MAX_FILES) throw Error('草稿内容超出保存范围');
      let bytes = 0;
      for (const file of value.files) {
        if (!file || typeof file.name !== 'string' || !file.name || file.name.length > 1024 ||
            !(file.blob instanceof global.Blob)) throw Error('附件草稿内容不完整');
        bytes += file.blob.size;
      }
      if (bytes > MAX_BYTES) throw Error('附件合计不能超过90MB');
      if (value.pending) {
        if (typeof value.pending.messageId !== 'string' || !value.pending.messageId ||
            !(value.pending.fingerprintBlob instanceof global.Blob)) throw Error('发送回执草稿不完整');
        bytes += value.pending.fingerprintBlob.size;
      }
      return bytes;
    }
    function identity(scope, key) {
      if (typeof scope !== 'string' || !scope || typeof key !== 'string' || !key) throw Error('草稿身份不完整');
    }
    async function read(scope, key) {
      identity(scope, key);
      const db = await open(), tx = db.transaction(['drafts', 'meta'], 'readonly'), finished = complete(tx);
      const [row, body] = await Promise.all([request(tx.objectStore('meta').get([scope, key])),
        request(tx.objectStore('drafts').get([scope, key])), finished]);
      if (row) {
        if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw Error('草稿版本不正确');
        if (row.value) {
          const files = body?.files?.map(file => {
            if (!ArrayBuffer.isView(file?.bytes)) return file;
            const {bytes, ...fields} = file;
            return {...fields, blob: new global.Blob([bytes], {type: fields.type || ''})};
          });
          row.value = {...row.value, files};
          if (row.value.pending) {
            const fingerprintBlob = typeof body?.fingerprintText === 'string'
              ? new global.Blob([body.fingerprintText], {type: 'application/json'}) : body?.fingerprintBlob;
            row.value.pending = {...row.value.pending, fingerprintBlob};
          }
        }
        validate(row.value);
      }
      return row || {scope, key, revision: 0, value: null};
    }
    async function write(scope, key, value, revision) {
      identity(scope, key);
      const bytes = validate(value);
      if (!Number.isSafeInteger(revision) || revision < 0) throw Error('草稿版本不正确');
      const db = await open();
      // The receipt is JSON text even for a send with no attachments. Some WebKit
      // stores accept strings and typed arrays, but reject persistent Blob values.
      const fingerprintText = value?.pending ? await value.pending.fingerprintBlob.text() : undefined;
      async function commit(portableFiles) {
        const tx = db.transaction(['drafts', 'meta'], 'readwrite'), finished = complete(tx);
        const store = tx.objectStore('drafts'), meta = tx.objectStore('meta');
        let failure;
        const currentRequest = meta.get([scope, key]), rows = meta.index('activeScope').getAll(scope);
        let remaining = 2;
        const ready = () => {
          if (--remaining) return;
          try {
            const current = currentRequest.result;
            if ((current?.revision || 0) !== revision) throw Error('此草稿已在另一页面更新，当前内容仍保留，请核对后重新打开');
            const others = rows.result.filter(row => row.key !== key && row.value !== null);
            if (value !== null && (others.length >= 30 || others.reduce((sum, row) => sum + (row.bytes || 0), bytes) > MAX_SCOPE_BYTES)) {
              throw Error('本机未发送草稿较多，请先处理已有草稿再保存附件');
            }
            let header = null;
            if (value !== null) {
              const {files, pending, ...fields} = value;
              header = {...fields, ...(pending ? {pending: {messageId: pending.messageId, taskId: pending.taskId || ''}} : {})};
              // Text edits reuse the immutable attachment batch.
              if (!value.filesVersion || value.filesVersion !== current?.value?.filesVersion ||
                  pending?.messageId !== current?.value?.pending?.messageId) {
                store.put({scope, key, files: portableFiles || files, fingerprintText});
              }
            } else store.delete([scope, key]);
            // Keep a revision tombstone outside the active index. Late writers
            // cannot revive it, and typing never scans old conversations or Blobs.
            meta.put({scope, key, revision: revision + 1, value: header, bytes,
              ...(value !== null ? {activeScope: scope} : {}), updatedAt: Date.now()});
          } catch (error) {failure = error; tx.abort();}
        };
        rows.onsuccess = ready; currentRequest.onsuccess = ready;
        rows.onerror = () => {failure = rows.error;};
        currentRequest.onerror = () => {failure = currentRequest.error;};
        try {await finished;} catch (error) {throw failure || error;}
      }
      try {
        await commit();
      } catch (error) {
        if (!value?.files.length || !String(error?.message).includes('Error preparing Blob/File data to be stored in object store')) throw error;
        // The failed transaction has rolled back. Recheck revision and quota in
        // a new transaction, preserving all attachment bytes and metadata.
        const files = await Promise.all(value.files.map(async ({blob, ...metadata}) => ({
          ...metadata, type: metadata.type ?? blob.type, bytes: new Uint8Array(await blob.arrayBuffer()),
        })));
        await commit(files);
      }
      return revision + 1;
    }
    return {read, write};
  }
  global.SoduWorkMobileDraftStore = {create};
})(window);
