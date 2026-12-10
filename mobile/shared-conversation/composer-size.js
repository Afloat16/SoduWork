(function (global) {
  'use strict';
  // Android WebViews do not all implement field-sizing: content. Keep one
  // editor (including IME selection/undo), and measure at most once per frame.
  global.SoduWorkMobileComposerSize = {
    mount(input, host) {
      if (!input) return {refresh() {}, destroy() {}};
      const life = new AbortController();
      let frame = 0, width = 0, hostHeight = 0, editing = false;
      function measure() {
        frame = 0;
        if (life.signal.aborted || !input.clientWidth) return;
        const style = global.getComputedStyle(input);
        const line = parseFloat(style.lineHeight) || 24;
        const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        const viewport = Math.min(global.innerHeight, global.visualViewport?.height || Infinity, host.clientHeight || Infinity);
        // Leave room for history, attachments and the fixed action row when
        // the keyboard opens. The normal cap is eight lines plus padding.
        const budget = Math.min(line * 8 + padding, viewport * .4);
        const limit = Math.max(line + padding, Math.floor((budget - padding) / line) * line + padding);
        const previousScroll = input.scrollTop;
        input.style.maxHeight = limit + 'px';
        input.style.height = '0px';
        const content = input.scrollHeight;
        const height = Math.max(line + padding, Math.min(content, limit));
        input.style.height = height + 'px';
        input.style.overflowY = content > height + 1 ? 'auto' : 'hidden';
        input.scrollTop = content > height + 1
          ? editing && document.activeElement === input && input.selectionEnd === input.value.length
            ? content : previousScroll
          : 0;
        editing = false;
      }
      function refresh() {
        if (!life.signal.aborted && !frame) frame = global.requestAnimationFrame(measure);
      }
      const on = (target, type) => target?.addEventListener(type, refresh, {signal: life.signal});
      input.addEventListener('input', () => { editing = true; refresh(); }, {signal: life.signal});
      on(input, 'change'); on(global, 'resize');
      on(global.visualViewport, 'resize');
      const observer = new ResizeObserver(() => {
        if (width === input.clientWidth && hostHeight === host.clientHeight) return;
        width = input.clientWidth; hostHeight = host.clientHeight; refresh();
      });
      observer.observe(input); observer.observe(host);
      document.fonts?.ready.then(refresh);
      refresh();
      return {refresh, destroy() {
        life.abort(); observer.disconnect();
        if (frame) global.cancelAnimationFrame(frame);
      }};
    }
  };
})(window);
