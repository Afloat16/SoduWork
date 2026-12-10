(function (global) {
  'use strict';
  // A local shelf of explicit picker selections, isolated by login and device.
  // The original file is kept separately from the small view sent to Flutter.
  const maxCount = 8, maxBytes = 32 * 1024 * 1024;
  let owner = '', db, rows = [], writes = Promise.resolve(), revision = 0;
  let transient = [];
  const notify = () => global.dispatchEvent(new Event('soduwork:recent-photos'));
  const request = op => new Promise((resolve,reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error);
  });
  function open() {
    if (!db) {
      const op = global.indexedDB.open('soduwork-mobile-recent-photos',1);
      op.onupgradeneeded = () => {
        op.result.createObjectStore('photos',{keyPath:['owner','id']}).createIndex('owner','owner');
      };
      db = request(op).then(connection => {
        connection.onversionchange = () => { connection.close(); db = null; };
        return connection;
      }).catch(error => { db = null; throw error; });
    }
    return db;
  }
  function publish(items) {
    rows = items.map(({id,name,thumbnail}) => ({id,label:name,thumbnail}));
    notify();
  }
  async function initialize(scope) {
    const version = ++revision;
    owner = scope;
    transient = [];
    publish([]);
    if (!owner) return;
    try {
      const connection = await open();
      const store = connection.transaction('photos').objectStore('photos');
      const items = await request(store.index('owner').getAll(scope));
      if (version === revision) publish(items.sort((a,b) => b.order-a.order));
    } catch (_) { /* A private browser may not permit persistent selections. */ }
  }
  async function preview(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      const edge = 90, side = Math.min(img.naturalWidth,img.naturalHeight);
      if (!side) return '';
      canvas.width = canvas.height = Math.min(side,edge);
      canvas.getContext('2d').drawImage(img,(img.naturalWidth-side)/2,(img.naturalHeight-side)/2,
        side,side,0,0,canvas.width,canvas.height);
      return canvas.toDataURL('image/png');
    } finally { URL.revokeObjectURL(url); }
  }
  async function rememberOne(file,scope,version) {
    const thumbnail = await preview(file);
    if (!thumbnail || thumbnail.length > 65536 || version !== revision) return;
    const item = {owner:scope,id:global.crypto.randomUUID(),name:file.name,type:file.type,
      modified:file.lastModified,size:file.size,thumbnail,blob:await file.arrayBuffer()};
    if (version !== revision) return;
    try {
      await persist(item,scope,version);
    } catch (_) {
      if (version !== revision) return;
      // Some WebKit/private contexts can pick a photo but cannot persist it.
      let total = 0;
      transient = [item,...transient.filter(row => row.name !== item.name || row.thumbnail !== item.thumbnail)]
        .slice(0,maxCount).filter(row => (total += row.size) <= maxBytes);
      publish(transient);
    }
  }
  async function persist(item,scope,version) {
    const connection = await open();
    if (version !== revision) return;
    const tx = connection.transaction('photos','readwrite');
    const store = tx.objectStore('photos'), query = store.index('owner').getAll(scope);
    let kept;
    await new Promise((resolve,reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || Error('Local photo store unavailable'));
      query.onsuccess = () => {
        if (version !== revision) {tx.abort(); return;}
        const previous = query.result.sort((a,b) => b.order-a.order);
        item.order = (previous[0]?.order || 0)+1;
        store.put(item);
        kept = [item];
        let bytes = item.size;
        for (const row of previous) {
          const duplicate = row.name === item.name && row.size === item.size && row.thumbnail === item.thumbnail;
          if (duplicate || kept.length >= maxCount || bytes + row.size > maxBytes) store.delete([scope,row.id]);
          else {kept.push(row);bytes += row.size;}
        }
      };
    });
    if (version === revision) publish(kept);
  }
  function remember(files) {
    const scope = owner, version = revision;
    if (!scope) return;
    for (const file of files) {
      if (!file.size || file.size > maxBytes ||
          !(/^(image\/(png|jpeg|gif|webp|avif|bmp|heic|heif))$/i.test(file.type) ||
          ((!file.type || file.type === 'application/octet-stream') && /\.(png|jpe?g|gif|webp|avif|bmp|heic|heif)$/i.test(file.name)))) continue;
      writes = writes.then(() => version === revision && rememberOne(file,scope,version))
        .catch(() => {}); // An optional recent must never block the original attachment.
    }
  }
  async function file(id) {
    const scope = owner, version = revision;
    if (!scope || !rows.some(row => row.id === id)) return null;
    const cached = transient.find(row => row.id === id);
    if (cached) return new File([cached.blob],cached.name,{type:cached.type,lastModified:cached.modified});
    const connection = await open();
    const tx = connection.transaction('photos');
    const row = await request(tx.objectStore('photos').get([scope,id]));
    if (version !== revision) return null;
    if (!row) {
      rows = rows.filter(entry => entry.id !== id);
      notify();
      return null;
    }
    return new File([row.blob],row.name,{type:row.type,lastModified:row.modified});
  }
  global.addEventListener('pagehide',() => { ++revision; owner = ''; rows = []; transient = []; },{once:true});
  global.SoduWorkRecentPhotos = {initialize,remember,file,list:() => rows};
})(window);
