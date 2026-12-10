(function (global) {
  'use strict';
  function mount(el, options) {
    const pop = el.querySelector('#nchatMorePop');
    if (!pop) return {render() {}, destroy() {}};
    const life = new AbortController(), buttons = [];
    let busy = false, epoch = 0;
    const ref = () => options.state().ref || '';
    let lastRef = ref();
    const current = (scope, ticket) => !life.signal.aborted && ref() === scope && epoch === ticket;
    function render() {
      if (lastRef !== ref()) {lastRef = ref(); epoch++;}
      for (const button of buttons) {
        button.disabled = busy;
        const kind = button.dataset.mobileHandoff;
        button.querySelector('b').textContent = kind === 'plugin' ? '制作插件'
          : (kind === 'requirement' ? '新建需求' : '创建自动化');
        button.title = '';
        button.setAttribute('aria-busy', String(busy));
      }
    }
    async function open(kind) {
      if (busy || life.signal.aborted) return;
      const scope = ref();
      const ticket = ++epoch;
      busy = true; render(); pop.hidden = true;
      el.querySelector('#nchatMore')?.setAttribute?.('aria-expanded', 'false');
      try {
        // The plus menu is another entrance to the PC slash picker. Selecting
        // an action never submits, imports history or opens a separate form.
        await global.SoduWorkMobileComposerActions.select('work.' + kind + '.create');
      } catch (error) {
        if (current(scope, ticket)) options.say(error.message || '暂时无法选择，请稍后重试');
      } finally {
        busy = false;
        if (!life.signal.aborted) render();
      }
    }
    for (const [kind, label, path] of [
      ['requirement', '新建需求', 'M5 3h10l4 4v14H5z M9 11h6 M9 15h6'],
      ['automation', '创建自动化', 'M13 2L4 14h7l-1 8 10-13h-7z'],
      ['plugin', '制作插件', 'M12 3v18M3 12h18'],
    ]) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'wc-more-row';
      button.dataset.mobileHandoff = kind;
      button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"></path></svg><span><b></b></span>';
      button.querySelector('b').textContent = label;
      button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation(); void open(kind);
      }, {signal: life.signal});
      buttons.push(button);
      const plugins = pop.querySelector('.wc-more-section');
      if (plugins) plugins.before(button); else pop.append(button);
    }
    render();
    return {render, destroy() {epoch++; life.abort(); buttons.forEach(button => button.remove());}};
  }
  global.SoduWorkMobileHandoff = {mount};
})(window);
