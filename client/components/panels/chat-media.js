/* Explicit conversation media; ordinary URLs and raw HTML remain inert. */
(function (global) {
  'use strict';
  const tr = value => global.SoduWorkI18n?.translateText(value) || value;
  const { url, spec, declaration, localDeclaration } = global.SoduWorkMediaDeclaration ||
    (typeof require === 'function' ? require('../../core/media-declaration.js') : {});
  // Reserve the same space before an artifact ID exists as during decoding.
  // No src, file path or interactive target until the index confirms a match.
  function placeholder(doc) {
    const frame = doc.createElement('span');
    frame.className = 'nmedia-frame nmedia-placeholder';
    frame.dataset.mediaDiagnostic = 'pending';
    frame.setAttribute('role', 'status');
    frame.setAttribute('aria-label', tr('正在读取图片…'));
    return frame;
  }
  function card(doc, type, title) {
    const figure = doc.createElement('figure'); figure.className = 'nmedia-item nmedia-' + type;
    figure.dataset.mediaState = 'idle';
    const frame = doc.createElement('div'); frame.className = 'nmedia-frame';
    const media = doc.createElement(type === 'video' ? 'video' : 'img');
    media.setAttribute('aria-label', title || (type === 'video' ? 'Video' : 'Image'));
    media.referrerPolicy = 'no-referrer';
    if (type === 'video') {
      media.muted = true; media.defaultMuted = true; media.autoplay = true; media.loop = true;
      media.playsInline = true; media.preload = 'metadata'; media.setAttribute('muted', '');
      media.setAttribute('autoplay', ''); media.setAttribute('loop', ''); media.setAttribute('playsinline', '');
    } else { media.alt = title; media.decoding = 'async'; }
    const status = doc.createElement('span'); status.className = 'nmedia-status'; status.setAttribute('role', 'status');
    const retry = doc.createElement('button'); retry.type = 'button'; retry.className = 'sw-btn nmedia-retry';
    retry.textContent = tr('重新加载'); retry.hidden = true;
    frame.append(media, status, retry); figure.append(frame);
    return figure;
  }
  function remoteGroup(doc, data, scope, shown = new Set()) {
    const items = data.items.filter(item => {
      const identity = (data.type === 'video' ? 'video ' : 'image ') + item.url;
      if (shown.has(identity)) return false;
      shown.add(identity);
      return true;
    });
    const group = doc.createElement('div'); group.className = 'nmedia-group';
    if (data.type === 'gallery' && items.length > 1) group.classList.add('nmedia-grid');
    group.dataset.chatMedia = JSON.stringify([String(scope || ''), { type: data.type, items }]);
    items.forEach(item => {
      const figure = card(doc, data.type === 'video' ? 'video' : 'image', item.title);
      figure.dataset.mediaUrl = item.url;
      group.append(figure);
    });
    return group;
  }
  function prepare(html, scope) {
    if (!html.includes('soduwork-media')) return html;
    // The Markdown owner has already sanitized this HTML. Parse it in an inert
    // document; construct every new media node with DOM/text APIs below.
    const root = new DOMParser().parseFromString(html, 'text/html').body;
    const shown = new Set();
    root.querySelectorAll('code').forEach(code => {
      const fenced = code.parentElement.tagName === 'PRE';
      const pre = fenced && code.parentElement;
      const label = pre && pre.previousElementSibling;
      const split = label && label.matches('p,h1,h2,h3,h4,h5,h6') &&
        label.textContent.trim() === 'soduwork-media' &&
        (!code.className || code.classList.contains('language-json'));
      if (fenced && !split && !code.classList.contains('language-soduwork-media')) return;
      const inline = !fenced && code.textContent.match(/^soduwork-media\s+([\s\S]+)$/);
      if (!fenced && !inline) return;
      // JSON only: never execute markup, scripts or model-provided styles.
      const source = fenced ? code.textContent : inline[1];
      const data = declaration(source);
      const local = !data && localDeclaration(source, true);
      if (split && !data && !local) return;
      if (split) label.remove();
      if (!data) {
        const notice = local ? placeholder(document) : document.createElement('span');
        if (local) notice.dataset.localMediaDeclaration = source;
        else {
          notice.className = 'noutput-image-missing';
          notice.setAttribute('role', 'status');
          notice.dataset.mediaDiagnostic = 'invalid';
          notice.textContent = tr('媒体声明格式无效');
        }
        (pre || code).replaceWith(notice);
        return;
      }
      const group = remoteGroup(document, data, scope, shown);
      if (!group.childElementCount) { (pre || code).remove(); return; }
      if (fenced) code.parentElement.replaceWith(group);
      else if (code.parentElement.tagName === 'P') {
        // Keep block media outside the surrounding paragraph and preserve both
        // prose sides; a div inside p would be rearranged on the next DOM parse.
        const paragraph = code.parentElement, tail = paragraph.cloneNode(false);
        while (code.nextSibling) tail.append(code.nextSibling);
        code.remove(); paragraph.after(group);
        if (tail.hasChildNodes()) group.after(tail);
        if (!paragraph.hasChildNodes()) paragraph.remove();
      } else code.replaceWith(group);
    });
    return root.innerHTML;
  }
  // Input attachments and output galleries use independent slots so a backlog
  // of thumbnails cannot delay the visible reply. Recheck visibility until a
  // slot is available, including during scroll jumps across a long history.
  function createImageQueue(host = global) {
    const waiting = new Map(), nearby = new Set();
    let active = 0;
    const observer = host.IntersectionObserver && new host.IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!waiting.has(target)) continue;
        if (!target.isConnected) remove(target).resolve('');
        else if (isIntersecting) nearby.add(target);
        else nearby.delete(target);
      }
      drain();
    }, { rootMargin: '320px' });
    function remove(node) {
      const task = waiting.get(node);
      waiting.delete(node); nearby.delete(node);
      observer?.unobserve(node);
      return task;
    }
    function drain() {
      for (const node of nearby) {
        if (active >= 4) break;
        const { read, resolve } = remove(node);
        active++;
        resolve(read().finally(() => { active--; drain(); }));
      }
    }
    return {
      enqueue(node, read) {
        return new Promise(resolve => {
          if (waiting.has(node)) remove(node).resolve('');
          waiting.set(node, { read, resolve });
          if (observer) observer.observe(node);
          else { nearby.add(node); drain(); }
        });
      },
      sweep() {
        for (const node of waiting.keys()) if (!node.isConnected) remove(node).resolve('');
      },
      reset() {
        observer?.disconnect();
        for (const task of waiting.values()) task.resolve('');
        waiting.clear(); nearby.clear();
      },
    };
  }
  const bindings = new WeakMap();
  const videos = new Set();
  let observer, monitor;
  function play(video) {
    if (!video.isConnected || document.hidden || !bindings.get(video)?.visible) { video.pause(); return; }
    if (!video.src || video.closest('[data-media-state="error"]')) return;
    if (!video.paused) return;
    const pending = video.play();
    pending?.catch(() => {
      if (!video.isConnected) return;
      const figure = video.closest('.nmedia-item');
      figure.dataset.mediaState = 'paused';
      figure.querySelector('.nmedia-retry').hidden = false;
    });
  }
  function track(video) {
    videos.add(video);
    if (!observer && global.IntersectionObserver) observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        const state = bindings.get(entry.target); if (state) state.visible = entry.isIntersecting;
        play(entry.target);
      });
    }, { threshold: 0.01 });
    if (observer) observer.observe(video);
    if (!monitor) {
      const sweep = () => videos.forEach(item => {
        if (!item.isConnected) { item.pause(); observer?.unobserve(item); videos.delete(item); }
        else play(item);
      });
      monitor = new MutationObserver(sweep); monitor.observe(document.body, { childList: true, subtree: true });
      document.addEventListener('visibilitychange', sweep);
    }
  }
  function load(figure, source) {
    const media = figure.querySelector('img,video');
    if (!media || bindings.has(media)) return;
    const state = { visible: !global.IntersectionObserver }; bindings.set(media, state);
    const status = figure.querySelector('.nmedia-status'), retry = figure.querySelector('.nmedia-retry');
    const failed = () => {
      if (!figure.isConnected) return;
      const address = url(figure.dataset.mediaUrl);
      figure.dataset.mediaState = 'error';
      status.removeAttribute('aria-label');
      status.textContent = tr('媒体加载失败') + (address ? ' · ' + new URL(address).host : '');
      retry.hidden = false;
    };
    const ready = () => {
      if (!figure.isConnected) return;
      figure.dataset.mediaState = 'ready'; status.textContent = ''; retry.hidden = true;
      status.removeAttribute('aria-label');
      if (media.tagName === 'VIDEO') play(media);
    };
    media.addEventListener(media.tagName === 'VIDEO' ? 'loadeddata' : 'load', ready);
    if (media.tagName === 'VIDEO') media.addEventListener('play', () => {
      if (document.hidden || !state.visible || !media.isConnected) media.pause();
    });
    media.addEventListener('error', failed);
    retry.onclick = event => {
      event.preventDefault(); event.stopPropagation();
      if (figure.dataset.mediaState === 'paused') { figure.dataset.mediaState = 'ready'; retry.hidden = true; play(media); }
      else { media.removeAttribute('src'); assign(); }
    };
    const assign = () => {
      figure.dataset.mediaState = 'loading'; status.textContent = ''; retry.hidden = true;
      if (media.tagName === 'IMG') status.setAttribute('aria-label', tr('正在读取图片…'));
      return Promise.resolve().then(source).then(src => {
        if (!figure.isConnected) return;
        if (!src) throw Error('Unavailable media');
        media.src = src;
        if (media.tagName === 'VIDEO') { media.load(); play(media); }
      }).catch(failed);
    };
    if (media.tagName === 'VIDEO') track(media);
    assign();
  }
  function open(figure) {
    const target = url(figure.dataset.mediaUrl);
    if (target) global.ChatWorkbench?.openLink(target, { mediaType: figure.querySelector('video') ? 'video' : 'image' });
  }
  function openReference(event) {
    const link = event.currentTarget;
    const target = url(link.getAttribute('href'));
    if (!target || !global.ChatWorkbench) return;
    event.preventDefault(); event.stopPropagation();
    global.ChatWorkbench.openLink(target, { mediaType: link.dataset.mediaReference === 'video' ? 'video' : 'image' });
  }
  function hydrate(root) {
    root.querySelectorAll('a[data-media-reference]').forEach(link => { link.onclick = openReference; });
    root.querySelectorAll('.nmedia-group .nmedia-item').forEach(figure => {
      const src = url(figure.dataset.mediaUrl); if (!src) return;
      load(figure, () => src);
      const media = figure.querySelector('img,video');
      if (media && !media.dataset.mediaBound) {
        media.dataset.mediaBound = 'true'; media.tabIndex = 0; media.setAttribute('role', 'button');
        media.onclick = event => { event.preventDefault(); event.stopPropagation(); open(figure); };
        media.onkeydown = event => { if (['Enter', ' '].includes(event.key)) { event.preventDefault(); event.stopPropagation(); open(figure); } };
      }
    });
  }
  // Keep loaded pixels/playback while Markdown text around the declaration grows.
  function same(current, next) {
    return current?.dataset?.chatMedia && current.dataset.chatMedia === next?.dataset?.chatMedia;
  }
  const api = { url, spec, declaration, localDeclaration, placeholder, card, remoteGroup, prepare, hydrate, load, same, createImageQueue };
  global.ChatMedia = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
