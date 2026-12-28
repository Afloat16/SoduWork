// Only the opaque-origin frame receives the upstream UI. It never gets an
// Electron bridge, an installation spec, or the account's profile directory.
(function (global) {
  'use strict';
  const unavailable = '无法加载 DSH Market，请检查网络和本机 DSH 版本。';

  function palette() {
    const css = getComputedStyle(document.documentElement);
    const tokens = ['--ink', '--ink-2', '--ink-3', '--bg-0', '--bg-1', '--bg-2', '--accent',
      '--accent-soft', '--line', '--action-primary', '--action-on-primary', '--font-ui'];
    const theme = Object.fromEntries(tokens.map(key => [key, css.getPropertyValue(key).trim()]));
    for (const [key, source] of Object.entries({
      '--danger': '--access-risk', '--success': '--s-done', '--warning': '--s-doing',
    })) theme[key] = css.getPropertyValue(source).trim();
    return theme;
  }

  async function load(request, status, locale, active) {
    const { revision } = status.revision ? status : await request('refresh', { source: status.source, locale });
    const items = [];
    let offset = 0;
    do {
      if (!active()) return;
      const page = await request('marketPage', { revision, offset, locale });
      if (page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= offset)) throw Error(unavailable);
      items.push(...page.items);
      offset = page.next;
    } while (offset !== null);
    if (!items.length) throw Error('当前索引没有可用的 npm 扩展。');
    if (!active()) return;
    return { scripts: await request('marketClient'), items, revision, locale };
  }

  function mount(container, data, status, { active, install, feedback, fail }) {
    const channel = new MessageChannel();
    const port = channel.port1;
    const frame = document.createElement('iframe');
    frame.title = 'DSH Market';
    frame.className = 'dsh-market-frame';
    frame.sandbox = 'allow-scripts';
    frame.referrerPolicy = 'no-referrer';
    frame.src = 'components/panels/dsh-market-frame.html';
    const revision = data.revision;
    const pins = new Map(data.items.map(row => [row.name, row.version]));
    let busy = false, ready = false, closed = false;
    const current = () => !closed && active() && frame.isConnected;
    const timer = setTimeout(() => { if (current()) fail(unavailable); }, 15000);
    const theme = new MutationObserver(() => {
      if (current()) port.postMessage({ type: 'theme', theme: palette() });
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-skin', 'data-character'] });
    port.onmessage = async ({ data: packet }) => {
      if (!current() || !packet) return;
      if (packet.type === 'error') return fail(unavailable);
      if (packet.type === 'ready') {
        clearTimeout(timer);
        ready = true;
        feedback.textContent = '';
        return;
      }
      if (!ready || busy || packet.type !== 'install') return;
      const { name, version } = packet;
      if (!pins.has(name) || pins.get(name) !== version) {
        port.postMessage({ type: 'result', ok: false, error: '扩展索引已更新，请刷新并重新选择版本。' });
        return;
      }
      busy = true;
      try {
        await install({ name, version, revision });
        if (current()) port.postMessage({ type: 'result', ok: true });
      } catch (error) {
        if (current()) port.postMessage({ type: 'result', ok: false, error: error.message });
      } finally { busy = false; }
    };
    frame.addEventListener('load', () => {
      if (!current()) return;
      frame.contentWindow.postMessage({
        type: 'soduwork:market-init', locale: data.locale, theme: palette(), scripts: data.scripts,
        items: data.items, version: status.version, installed: status.installed,
      }, '*', [channel.port2]);
      data = null;
    }, { once: true });
    container.replaceChildren(frame);
    return () => {
      closed = true;
      clearTimeout(timer);
      theme.disconnect();
      port.close();
      frame.remove();
    };
  }

  global.SoduWorkMarketPanel = { load, mount };
})(globalThis);
