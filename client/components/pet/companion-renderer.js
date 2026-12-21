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
