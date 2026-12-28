/* Mounted only by the desktop capability dialog. Package code, network access and
   install decisions stay in the main process. Never treat index data as UI. */
(function (global) {
  'use strict';
  const pageSize = 20;
  const defaultIndex = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json';

  function indexUrl(input) {
    let url;
    try { url = new URL(input.trim()); } catch { return null; }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) return null;
    return url.href;
  }

  function mount(root, runtime, api, escape, { compose, pluginId } = {}) {
    const layer = root.closest('#capModalLayer');
    const active = () => root.isConnected && !layer.hidden;
    const locale = () => global.SoduWorkI18n?.getLocale?.() || 'zh-CN';
    const value = text => '<bdi data-user-content>' + escape(String(text ?? '').replace(/[\u202a-\u202e\u2066-\u2069]/g, '')) + '</bdi>';
    let status, page, source = '', query = '', offset = 0, tab = 'installed', pending = false, removing = -1;
    let detail, installedTop = 0, panels = new Map(), marketData;
    function setStatus(next) {
      status = next;
      panels = new Map((status.panels || []).map(panel => [panel.key, panel]));
      if (!panels.has(detail)) detail = undefined;
    }
    const button = (action, label, variant = '', disabled = false, attrs = '') =>
      '<button type="button" class="sw-btn ' + variant + '" data-dsh="' + action + '"' +
      (disabled ? ' disabled' : '') + attrs + '>' + label + '</button>';
    const origin = source => source?.type === 'git'
      ? 'Git · ' + [source.url, source.commit, source.path].filter(Boolean).map(value).join(' · ')
      : 'npm · ' + (source?.registry ? value(source.registry) : '<span>pnpm 配置的默认源</span>');
    root.innerHTML = '<div class="dsh-bar"></div><div class="dsh-controls"></div>' +
      '<div class="dsh-feedback" aria-live="polite" role="status"></div><div class="dsh-scroll"></div><div class="dsh-pager"></div>';
    const bar = root.querySelector('.dsh-bar'), controls = root.querySelector('.dsh-controls');
    const feedback = root.querySelector('.dsh-feedback'), scroll = root.querySelector('.dsh-scroll');
    const pager = root.querySelector('.dsh-pager');

    function renderInstalled() {
      const rows = status.installed.map((item, i) => {
        const panel = panels.get(item.name);
        const label = panel ? global.SoduWorkExtensionPanel.stateLabel(panel.state) : item.enabled ? '已启用' : '已停用';
        const actions = removing === i
          ? '<span>确认卸载？</span>' + button('cancel', '取消') + button('remove', '确认卸载')
          : (panel ? button('details', '使用说明', 'sw-btn-subtle') : '') +
            (panel?.action && compose ? button('compose', '在会话中使用', 'sw-btn-primary') : '') +
            button('toggle', item.enabled ? '停用' : '启用', item.enabled ? '' : 'sw-btn-subtle', status.running) +
            button('review', '卸载', '', status.running);
        return '<article data-row="' + i + '"><div><b>' + value(item.name) + '</b><div class="dsh-meta">' +
          value(item.version) + ' · <span>' + label + '</span>' +
          (panel?.tools.length ? ' · <span>可用工具</span> ' + panel.tools.length : '') +
          '</div></div><div class="dsh-actions">' + actions + '</div></article>';
      }).join('');
      const tools = (status.tools || []).filter(t => !panels.has(t.pluginName));
      const toolSummary = tools.length ? '<details><summary><span>' + (panels.size ? '未确认归属的工具' : '已注册工具') +
        '</span> · ' + tools.length + '</summary>' +
        tools.map(t => '<div class="dsh-meta">' + value(t.name) + ' ' + value(t.description) + '</div>').join('') + '</details>'
        : status.running && !status.tools?.length ? '<div class="dsh-meta">扩展已运行，未提供兼容的会话工具。</div>' : '';
      scroll.innerHTML =
        (rows || '<div class="dsh-empty"><b>尚未安装 DSH 扩展</b><span>从市场选择可信扩展，安装后再启用。</span>' +
          (global.SoduWorkMarketPanel ? button('market', 'DSH Market', 'sw-btn-primary') +
            '<span>首次打开将下载市场界面及社区索引。</span>' : button('discover', '浏览扩展', 'sw-btn-subtle')) + '</div>') + toolSummary;
    }

    function renderDetail(panel) {
      bar.innerHTML = button('back', '返回已安装') + button('retry', '刷新状态');
      scroll.innerHTML = global.SoduWorkExtensionPanel.render(panel, escape);
      if (panel.state === 'disabled') {
        runtime.innerHTML = status.running ? '<span>请先停止扩展运行，再修改已安装的组合包。</span>' :
          button('toggle', '启用', 'sw-btn-primary');
      } else if (panel.state === 'idle') {
        runtime.innerHTML = '<span>仅运行可信扩展。原生代码可能访问本机文件和网络。</span>' +
          button('start', '运行已启用的扩展', 'sw-btn-primary');
      } else {
        runtime.innerHTML = panel.action && compose ? button('compose', '在会话中使用', 'sw-btn-primary') : '';
      }
    }

    function renderMarket() {
      controls.innerHTML = '<form data-form="source"><label for="dshSource">索引地址</label>' +
        '<input id="dshSource" type="url" required maxlength="2048" spellcheck="false" autocomplete="off">' +
        '<button class="sw-btn" type="submit">刷新索引</button></form>';
      controls.querySelector('#dshSource').value = source;
      if (!page) {
        scroll.innerHTML = '<div class="dsh-empty"><b>连接 DSH 市场</b>' +
          '<span>填写可信的 HTTPS 索引地址，点击刷新索引加载扩展。</span></div>';
        return;
      }
      controls.insertAdjacentHTML('beforeend', '<form data-form="search"><input id="dshQuery" type="search" ' +
        'aria-label="搜索扩展" placeholder="搜索扩展" maxlength="120" autocomplete="off">' +
        '<button type="submit" class="sw-btn sw-btn-subtle">搜索</button></form>');
      controls.querySelector('#dshQuery').value = query;
      const installed = new Map(status.installed.map(p => [p.name, p]));
      scroll.innerHTML = page.items.map((item, i) => {
        const current = installed.get(item.name);
        const change = current && current.version !== item.version;
        const action = current && !change ? button('installed', '已安装') :
          change && current.enabled ? button('installed', '先停用再更换') :
          button('install', !item.compatible ? '版本不兼容' : change ? '更换版本' : '安装',
            'sw-btn-subtle', !item.compatible || status.running);
        return '<article data-row="' + i + '"><div><b>' + value(item.title || item.name) + '</b>' +
          '<div class="dsh-meta">' + (item.title && item.title !== item.name ? value(item.name) + ' · ' : '') + value(item.version) +
          (item.engines?.dsh ? ' · DSH ' + value(item.engines.dsh) : '') +
          (change ? ' · <span>已安装</span> ' + value(current.version) : '') + '</div>' +
          (item.description ? '<p>' + value(item.description) + '</p>' : '') +
          '<div class="dsh-meta">' + origin(item.source) + '</div></div><div class="dsh-actions">' + action +
          (!current && item.compatible && item.source?.type === 'npm'
            ? button('installAndStart', '安装并启用', 'sw-btn-primary') : '') + '</div></article>';
      }).join('') || '<div class="dsh-empty">没有匹配的扩展</div>';
      pager.innerHTML = '<span class="dsh-meta">' + value(page.title) + '</span><span>' +
        (page.total ? offset + 1 + '–' + (offset + page.items.length) : '0') + ' / ' + page.total + '</span>' +
        button('previous', '上一页', '', offset === 0) +
        button('next', '下一页', '', offset + page.items.length >= page.total);
    }

    function render() {
      layer.dshMarketCleanup?.(); layer.dshMarketCleanup = null;
      layer.classList?.toggle('cap-hub-drawer', Boolean(detail));
      controls.replaceChildren(); pager.replaceChildren();
      scroll.hidden = pager.hidden = false;
      if (!status?.available) {
        bar.replaceChildren(); runtime.replaceChildren();
        scroll.innerHTML = '<div class="dsh-empty"><span>' + (status ? '请先在本机安装兼容版本的 DSH。' : '无法读取扩展状态。') +
          '</span>' + button('retry', '重试') + '</div>';
        return;
      }
      if (detail) return renderDetail(panels.get(detail));
      const selected = key => ' aria-pressed="' + (tab === key) + '"';
      bar.innerHTML = button('installed', '<span>已安装</span> · ' + status.installed.length, '', false, selected('installed')) +
        (global.SoduWorkMarketPanel ? button('market', 'DSH Market', '', false, selected('market')) : '') +
        button('discover', '索引与手动安装', '', false, selected('discover')) +
        '<span class="dsh-meta">DSH ' + value(status.version) + '</span>' +
        (tab === 'installed' ? button('retry', '刷新状态') : '');
      if (tab === 'market' && marketData) {
        feedback.textContent = '正在打开 DSH Market…';
        const note = document.createElement('span');
        note.textContent = '安装将由桌面端确认并启用。停用和卸载请前往「已安装」。';
        runtime.replaceChildren(note);
        layer.dshMarketCleanup = global.SoduWorkMarketPanel.mount(scroll, marketData, status, {
          active, feedback, install: pin => run('installAndStart', null, pin),
          fail(message) {
            tab = 'discover';
            render();
            feedback.textContent = message;
          },
        });
        marketData = null;
        return;
      }
      if (tab === 'installed') renderInstalled(); else renderMarket();
      runtime.innerHTML = '<span>' + (status.running && tab === 'installed' ? '运行中，请先停止再更改扩展。' :
        '仅运行可信扩展。原生代码可能访问本机文件和网络。') + '</span>' +
        (status.running ? button('stop', '停止运行') : button('start', '运行已启用的扩展', 'sw-btn-primary',
          !status.installed.some(p => p.enabled)));
    }

    async function request(action, payload = {}) {
      const result = await api.request(action, payload);
      if (!result?.ok) throw Object.assign(new Error(result?.error || '请求失败'), { cancelled: result?.cancelled === true });
      return result.data;
    }

    async function search(text, start) {
      const result = await request('search', { query: text, offset: start, limit: pageSize, locale: locale() });
      if (result.source) source = result.source;
      page = result; query = text; offset = start;
    }

    async function run(action, index, input) {
      if (pending || !active()) return;
      if (action === 'market' && tab === 'market') return;
      pending = true;
      feedback.textContent = '';
      const top = scroll.scrollTop;
      const preserve = ['toggle', 'review', 'cancel', 'remove'].includes(action);
      const progress = ['start', 'stop', 'refresh', 'install', 'remove', 'retry', 'toggle'].includes(action);
      if (progress) feedback.textContent = action === 'refresh' ? '正在加载索引…' : '处理中…';
      if (action === 'market') feedback.textContent = '正在打开 DSH Market…';
      if (action === 'installAndStart') feedback.textContent = '正在安装并启动扩展…';
      root.setAttribute('aria-busy', 'true');
      let focus = action, keepMarket = false;
      try {
        if (action === 'retry') {
          setStatus(await request('status'));
          if (pluginId) {
            detail = status.panels?.find(p => p.action?.pluginId === pluginId)?.key;
            pluginId = null;
            if (!detail) throw Error('扩展状态已变化，请重新选择。');
          }
          source = status.source || defaultIndex;
          tab = global.SoduWorkMarketPanel || status.installed.length || status.running ? 'installed' : 'discover';
          page = null;
          if (tab === 'discover' && status.revision) await search('', 0);
        } else if (action === 'market') {
          setStatus(await request('status'));
          marketData = await global.SoduWorkMarketPanel.load(request, status, locale(), active);
          if (!active()) return;
          status.revision = marketData.revision;
          tab = 'market';
        } else if (action === 'details') {
          const name = status.installed[index]?.name;
          installedTop = top;
          if (panels.has(name)) detail = name;
          focus = 'back';
        } else if (action === 'back') {
          index = status.installed.findIndex(item => item.name === detail);
          detail = undefined;
          focus = 'details';
        } else if (action === 'compose') {
          const key = detail || status.installed[index]?.name;
          const selected = panels.get(key)?.action;
          if (!compose || selected?.type !== 'compose') return;
          setStatus(await request('status'));
          if (!active()) return;
          if (panels.get(key)?.action?.pluginId !== selected.pluginId) throw Error('扩展状态已变化，请重新选择。');
          compose(selected.pluginId);
        } else if (action === 'installed' || action === 'discover') {
          tab = action;
          if (tab === 'discover' && !page && status.revision) await search('', 0);
        } else if (action === 'refresh') {
          const url = indexUrl(input);
          if (!url) throw Error('请使用不含账号、密码、参数或片段的 HTTPS 索引地址。');
          page = null;
          source = url;
          page = await request('refresh', { source, locale: locale() });
          if (page.source) source = page.source;
          status.revision = page.revision;
          query = ''; offset = 0;
        } else if (action === 'search') {
          await search(input.trim(), 0);
        } else if (action === 'next' || action === 'previous') {
          await search(query, offset + (action === 'next' ? pageSize : -pageSize));
        } else if (action === 'review' || action === 'cancel') {
          focus = action === 'review' ? 'cancel' : 'review';
        } else {
          if (action === 'installAndStart') {
            const item = input || page.items[index];
            if (!input && (!item.compatible || item.source?.type !== 'npm')) return;
            const pin = { name: item.name, version: item.version, revision: input ? input.revision : page.revision };
            const started = await request(action, pin);
            global.dispatchEvent?.(new global.CustomEvent('soduwork:plugins-changed', { detail: { dshChanged: true } }));
            if (!active()) return;
            setStatus(await request('status'));
            tab = 'installed';
            const panel = panels.get(item.name);
            if (panel?.action) {
              detail = item.name;
              focus = 'compose';
            } else {
              focus = 'installed';
              if (!started.tools?.some(row => row.pluginName === item.name)) {
                feedback.textContent = '扩展已启动，未检测到可独立调用的会话工具。';
                return;
              }
            }
          } else if (action === 'install') {
            const item = page.items[index];
            if (!item.compatible || status.running) return;
            // The native confirmation resolves the exact package from the pinned index.
            await request('install', { name: item.name, version: item.version, revision: page.revision });
            tab = 'installed'; focus = 'installed';
          } else if (action === 'toggle' || action === 'remove') {
            const item = detail ? status.installed.find(row => row.name === detail) : status.installed[index];
            if (action === 'toggle') await request('enable', { name: item.name, enabled: !item.enabled });
            else if (removing === index) { await request('remove', { name: item.name }); focus = 'installed'; }
          } else if (action === 'start' || action === 'stop') {
            await request(action);
            global.dispatchEvent?.(new global.CustomEvent('soduwork:plugins-changed', { detail: { dshChanged: true } }));
            focus = detail ? 'compose' : action === 'start' ? 'stop' : 'start';
          } else return;
          if (!active()) return;
          if (action !== 'installAndStart') setStatus(await request('status'));
          if (detail && action === 'toggle') focus = 'start';
        }
        feedback.textContent = '';
      } catch (error) {
        // Native cancellation happens before any write. Keep the search,
        // scroll and focus intact and resolve the panel's pending request.
        if (action === 'installAndStart' && tab === 'market' && error.cancelled) {
          keepMarket = true;
          feedback.textContent = error.message;
          throw error;
        }
        if (action === 'installAndStart') {
          // A failed activation may still have installed a disabled package.
          try { setStatus(await request('status')); } catch { status = null; }
          if (tab === 'market') tab = 'installed';
          global.dispatchEvent?.(new global.CustomEvent('soduwork:plugins-changed', { detail: { dshChanged: true } }));
        }
        feedback.textContent = error.message || '请求失败';
      } finally {
        pending = false;
        removing = action === 'review' ? index : -1;
        if (active()) root.removeAttribute('aria-busy');
        if (active() && !keepMarket) {
          const restore = root.contains(document.activeElement) || runtime.contains(document.activeElement);
          if (tab === 'market' && !marketData) tab = 'discover';
          render();
          scroll.scrollTop = action === 'back' ? installedTop : preserve ? top : 0;
          if (restore) {
            const target = action === 'search' ? controls.querySelector('#dshQuery') :
              action === 'refresh' ? controls.querySelector('#dshSource') :
                layer.querySelector((!detail && (preserve || action === 'back') && focus !== 'installed' ? '[data-row="' + index + '"] ' : '') +
                  '[data-dsh="' + focus + '"]:enabled');
            (target || bar.querySelector('[data-dsh="back"],[aria-pressed="true"]') || layer.querySelector('#capModalClose')).focus({ preventScroll: true });
          }
        }
      }
    }

    function click(event) {
      const el = event.target.closest('[data-dsh]');
      if (el && !el.disabled) run(el.dataset.dsh, Number(el.closest('[data-row]')?.dataset.row));
    }
    root.addEventListener('click', click);
    runtime.addEventListener('click', click);
    controls.addEventListener('submit', event => {
      event.preventDefault();
      run(event.target.dataset.form === 'source' ? 'refresh' : 'search', null, event.target.querySelector('input').value);
    });
    // Never leave install buttons bound to a different index than the visible URL.
    controls.addEventListener('input', event => {
      if (event.target.id !== 'dshSource') return;
      const dirty = event.target.value !== source;
      scroll.hidden = pager.hidden = dirty;
      const searchForm = controls.querySelector('[data-form="search"]');
      if (searchForm) searchForm.hidden = dirty;
    });
    return run('retry');
  }

  global.SoduWorkDshExtensions = { mount };
})(globalThis);
