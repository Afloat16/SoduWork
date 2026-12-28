/* Shared drawing surface for the picker, its isolated preview and the desktop.
   Only bundled renderers run code. Legacy SVG is decoded as an inert image. */
(function (host) {
  'use strict';

  function thumbnail(item) {
    if (item.remote) {
      const def = SkinRegistry.getCharacter(item.character);
      const svg = def?.render?.('boy', () => '');
      if (!svg) return 'icon.png';
      const wrapped = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">' + svg + '</svg>';
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(wrapped);
    }
    return item.portrait || SkinArt.source(item.id, 'pet') || 'icon.png';
  }

  // Keep input, menu and badge anchored while the artwork turns.
  function artwork(target, event) {
    if (!target) return;
    const { style, dataset } = target;
    if (event.type === 'look' || event.type === 'reset') {
      const { x = 0, y = 0 } = event;
      style.setProperty('--companion-turn', x * 7 + 'deg');
      style.setProperty('--companion-x', x * 2.5 + '%');
      style.setProperty('--companion-y', -y * 4 + '%');
    }
    if (event.type === 'tap') {
      delete dataset.gesture;
      void target.offsetWidth;
      dataset.gesture = event.repeat ? 'cheer' : 'hop';
    } else if (event.type === 'sleep') dataset.gesture = 'sleep';
    else if (event.type === 'drag' && event.active) dataset.gesture = 'drag';
    else if (event.type !== 'look') delete dataset.gesture;
  }

  function finishGesture(event) {
    const gesture = event.target.dataset.gesture;
    if ((gesture === 'hop' || gesture === 'cheer') && event.animationName === 'companion-' + gesture) {
      delete event.target.dataset.gesture;
    }
  }

  // See scripts/companion-pixel/render.cjs. Each row is a twelve-frame loop.
  // The eight gaze rows and talking row share the idle clock, so pointer
  // samples cannot restart a blink or keep the character on frame zero.
  const pixelActions = ['ready', 'working', 'resting', 'sleep', 'complete', 'tap', 'cheer', 'drag'];
  const pixelDuration = [2000, 1080, 3000, 3600, 1200, 600, 860, 1200];
  const pixelSize = 48, pixelFrames = 12, pixelRows = 17;

  function gazeRow({ x, y }) {
    const axis = n => n < -0.3 ? -1 : n > 0.3 ? 1 : 0;
    const index = (1 - axis(y)) * 3 + 1 + axis(x);
    if (index === 4) return 0;
    return pixelActions.length + (index < 4 ? index : index - 1);
  }

  function mountPixel(root, image, item, options) {
    root.dataset.renderer = 'pixel';
    if (options.thumbnail) {
      // Only the first row plays on a card. No timers or contexts per card.
      image.src = item.portrait;
      const url = new URL(item.atlas, document.baseURI).href;
      image.parentNode.style.setProperty('--pixel-atlas', 'url("' + url + '")');
      root.dataset.pixelCard = '';
      return { dispose() { root.remove(); } };
    }

    const reduced = host.matchMedia?.('(prefers-reduced-motion: reduce)');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = pixelSize;
    const ctx = canvas.getContext('2d');
    const atlas = document.createElement('img');
    let disposed = false, loaded = false, timer, start = 0;
    let state = 'ready', gesture = '', look = 0, mouth = false;
    let action = '', lastRow = -1, lastCol = -1, shape = '';
    const pose = () => gesture === 'sleep' ? 'sleep' : state;
    const stripIndex = () => pose() === 'sleep' ? 4 : CompanionRegistry.states.indexOf(state);

    function reportStrip() {
      if (!disposed && !canvas.parentNode && image.naturalWidth) {
        options.onSilhouette?.(image, { columns: 5, rows: 1, row: 0, col: stripIndex() });
      }
    }

    function draw() {
      clearTimeout(timer);
      if (disposed || document.hidden) return;
      const next = gesture || state;
      const now = performance.now();
      if (action !== next) {
        action = next;
        start = now;
      }
      if (root.dataset.pose !== pose()) root.dataset.pose = pose();
      if (!loaded || reduced?.matches) {
        canvas.remove();
        shape = '';
        image.style.left = -stripIndex() * 100 + '%';
        reportStrip();
        return;
      }

      const index = pixelActions.indexOf(action);
      const elapsed = (now - start) * pixelFrames / pixelDuration[index];
      if (elapsed >= pixelFrames && (action === 'tap' || action === 'cheer')) {
        gesture = '';
        return draw();
      }
      const hold = action === 'complete' && elapsed >= pixelFrames - 1;
      const col = hold ? pixelFrames - 1 : Math.floor(elapsed) % pixelFrames;
      const row = index || (mouth ? pixelRows - 1 : look);
      if (col !== lastCol || row !== lastRow) {
        ctx.clearRect(0, 0, pixelSize, pixelSize);
        ctx.drawImage(atlas, col * pixelSize, row * pixelSize, pixelSize, pixelSize,
          0, 0, pixelSize, pixelSize);
        lastCol = col;
        lastRow = row;
      }
      if (!canvas.parentNode) root.append(canvas);
      if (canvas.dataset.action !== action) canvas.dataset.action = action;
      // Use a stable hit region during a gesture. Never read pixels on drag.
      if (shape !== pose() && !['drag', 'tap', 'cheer'].includes(gesture)) {
        shape = pose();
        options.onSilhouette?.(atlas, { col, row, columns: pixelFrames, rows: pixelRows });
      }
      if (!hold) {
        const delay = (Math.floor(elapsed) + 1 - elapsed) * pixelDuration[index] / pixelFrames;
        timer = setTimeout(draw, Math.ceil(delay));
      }
    }

    function motionChange() {
      if (gesture !== 'sleep') gesture = '';
      look = 0;
      mouth = false;
      draw();
    }
    image.onload = reportStrip;
    image.style.width = '500%';
    image.style.height = '100%';
    image.src = item.poses;
    if (ctx) {
      ctx.imageSmoothingEnabled = false;
      atlas.onload = () => {
        loaded = atlas.naturalWidth === pixelSize * pixelFrames && atlas.naturalHeight === pixelSize * pixelRows;
        draw();
      };
      atlas.src = item.atlas;
    }
    reduced?.addEventListener('change', motionChange);
    document.addEventListener('visibilitychange', draw);
    draw();

    return {
      get state() { return state; },
      setState(value) {
        if (disposed || value === state || !CompanionRegistry.states.includes(value)) return;
        state = value;
        gesture = '';
        motionChange();
      },
      interact(event) {
        if (disposed) return false;
        if (event.type === 'look') {
          const row = gazeRow(event);
          if (look === row || reduced?.matches || state !== 'ready' || !loaded) return false;
          look = row;
        } else if (event.type === 'speech') {
          if (reduced?.matches || !loaded || state !== 'ready') return false;
          mouth = event.active && event.mouth > 0.25;
          gesture = '';
        } else {
          if (event.type === 'sleep') gesture = 'sleep';
          else if (event.type === 'tap' && !reduced?.matches) gesture = event.repeat ? 'cheer' : 'tap';
          else if (event.type === 'drag' && event.active && !reduced?.matches) gesture = 'drag';
          else gesture = '';
          if (event.type !== 'tap') look = 0;
          mouth = false;
        }
        draw();
        return true;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', draw);
        reduced?.removeEventListener('change', motionChange);
        image.onload = atlas.onload = null;
        root.remove();
      }
    };
  }

  function mount(container, item, options) {
    const root = document.createElement('span');
    root.className = 'companion-visual';
    root.dataset.characterId = item.id;
    if (item.renderer === 'three') {
      root.dataset.modelPortrait = '';
      root.style.setProperty('--model-ratio', String(item.width / item.height));
    }
    root.setAttribute('aria-hidden', 'true');
    const frame = document.createElement('span');
    frame.className = 'companion-picture';
    const image = document.createElement('img');
    image.alt = '';
    image.draggable = false;
    frame.append(image);
    root.append(frame);
    container.append(root);
    if (item.renderer === 'pixel') return mountPixel(root, image, item, options);
    const poster = thumbnail(item);
    const motion = !options.thumbnail && item.renderer !== 'static';
    if (motion) frame.addEventListener('animationend', finishGesture);
    const reduced = item.renderer === 'three' ? host.matchMedia?.('(prefers-reduced-motion: reduce)') : null;
    let actor, disposed = false, state = 'ready';
    let sheet = null, sleeping = false;

    function reportShape() {
      if (!disposed && !root.querySelector('canvas') && image.complete && image.naturalWidth) {
        options.onSilhouette?.(image, sheet);
      }
    }
    function show(url, columns = 1, rows = 1, cell = 0) {
      const col = cell % columns, row = Math.floor(cell / columns);
      sheet = { col, row, columns, rows };
      image.style.width = columns * 100 + '%';
      image.style.height = rows * 100 + '%';
      image.style.left = -col * 100 + '%';
      image.style.top = -row * 100 + '%';
      if (image.getAttribute('src') !== url) image.src = url;
      else reportShape();
    }

    image.onload = reportShape;
    image.onerror = () => {
      if (disposed || image.getAttribute('src') === 'icon.png') return;
      show(image.getAttribute('src') === poster ? 'icon.png' : poster);
    };

    function draw() {
      if (disposed) return;
      if (!motion) {
        show(item.clip && !reduced?.matches ? item.clip : poster);
        return;
      }
      root.dataset.pose = state;
      // The strip holds full poses for reduced motion and WebGL loss. Card
      // loops are independent of the live scene and never start a renderer.
      const index = sleeping ? 4 : CompanionRegistry.states.indexOf(state);
      show(item.poses, 5, 1, index);
      if (reduced?.matches) {
        actor?.dispose();
        actor = null;
        reportShape();
      } else if (!actor && host.Companion3D) {
        actor = host.Companion3D.mount(root, item.id, {
          preview: !!options.preview, onSilhouette: options.onSilhouette, onError: reportShape
        });
      }
      actor?.setState(state);
    }
    reduced?.addEventListener('change', draw);
    draw();

    return {
      get state() { return state; },
      interact(event) {
        if (!motion || disposed) return false;
        if (event.type === 'speech') return actor?.interact(event) ?? false;
        const asleep = event.type === 'sleep' || (sleeping && event.type === 'look');
        if (asleep !== sleeping) {
          sleeping = asleep;
          draw();
        }
        actor?.interact(event);
        artwork(frame, event);
        return true;
      },
      setState(value) {
        if (disposed || value === state || !CompanionRegistry.states.includes(value)) return;
        sleeping = false;
        artwork(frame, { type: 'reset' });
        state = value;
        draw();
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        frame.removeEventListener('animationend', finishGesture);
        reduced?.removeEventListener('change', draw);
        image.onload = image.onerror = null;
        actor?.dispose();
        root.remove();
      }
    };
  }
  host.CompanionRenderer = Object.freeze({ mount });
})(globalThis);
