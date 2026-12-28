/* Shared, offline code comparison for tool details and the file workbench. */
(function (global) {
  'use strict';

  // Keep closed tool summaries cheap. The component is only connected when a
  // detail is opened, and the source remains inert even if it contains HTML.
  function html(before, after, name, action) {
    const payload = JSON.stringify([String(before ?? ''), String(after ?? ''), name || 'file', action])
      .replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return '<sw-code-diff data-user-content><template>' + payload + '</template></sw-code-diff>';
  }
  global.ChatDiff = { html };
  if (!global.customElements || global.customElements.get('sw-code-diff')) return;

  const src = new URL('../../vendor/markdown/pierre-diffs.min.js', document.currentScript?.src ||
    new URL('components/panels/chat-diff.js', document.baseURI)).href;
  let loading;
  function load() {
    if (global.PierreDiffs) return Promise.resolve(global.PierreDiffs);
    if (!loading) loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve(global.PierreDiffs);
      script.onerror = () => { loading = null; script.remove(); reject(new Error('Pierre Diffs')); };
      document.head.append(script);
    });
    return loading;
  }

  const chinese = {
    unmodifiedLines: '{count} 行未修改', expandAll: '全部展开', expandLine: '显示完整行',
    noNewlineAtEndOfFile: '文件末尾无换行', loadingUnchangedLines: '正在加载上下文…',
    failedToLoadUnchangedLines: '无法加载上下文'
  };
  let language;
  function icon(path) {
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      path + '</svg>';
  }
  function modeButton(mode, label, divider) {
    return '<button class="sw-btn sw-btn-subtle" type="button" data-layout="' + mode +
      '" title="' + label + '" aria-label="' + label + '">' +
      icon('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="' + divider + '"/>') + '</button>';
  }

  class CodeDiff extends HTMLElement {
    connectedCallback() {
      const connection = this.connection = {};
      // Wait for child parsing and skip transient nodes during keyed DOM patches.
      queueMicrotask(async () => {
        if (connection !== this.connection) return;
        if (!this.input) {
          const data = this.querySelector('template')?.content.textContent;
          if (!data) return;
          this.input = JSON.parse(data);
        }
        const [before, after, name, action] = this.input;
        const en = document.documentElement.lang.startsWith('en');
        if (before === after) {
          this.message(en ? 'No text changes' : '没有文本变更');
          return;
        }
        this.setAttribute('aria-busy', 'true');
        try {
          const lib = await load();
          if (connection !== this.connection) return;
          if (language !== en) {
            lib.i18n.set(en ? {} : { locale: 'zh-CN', messages: chinese });
            language = en;
          }
          const file = String(name).replace(/[\r\n\t]/g, ' ');
          const diff = lib.parseDiffFromFile(
            action === 'created' && !before ? null : { name: file, contents: before },
            action === 'deleted' && !after ? null : { name: file, contents: after },
            { context: 3, timeout: 100 }, true);
          if (!diff.hunks.length) {
            this.message(en ? 'No text changes' : '没有文本变更');
            return;
          }
          this.show(lib, diff, name, en);
        } catch (error) {
          console.warn('Code comparison unavailable', error);
          this.dispose();
          this.message(en ? 'Comparison unavailable. Original and revised text below.' : '暂时无法对比，以下依次为修改前和修改后的内容。');
          for (const text of [before, after]) {
            const pre = document.createElement('pre');
            pre.className = 'ncw-diff-raw';
            pre.textContent = text;
            this.append(pre);
          }
        } finally {
          if (connection === this.connection) this.removeAttribute('aria-busy');
        }
      });
    }

    message(text) {
      const note = document.createElement('div');
      note.className = 'ncw-diff-empty';
      note.textContent = text;
      this.replaceChildren(note);
    }

    show(lib, diff, name, en) {
      let added = 0, removed = 0;
      for (const hunk of diff.hunks) {
        added += hunk.additionLines;
        removed += hunk.deletionLines;
      }
      this.innerHTML = '<div class="sw-diff-bar"><span class="sw-diff-file">' +
        icon('<path d="M8 7l-5 5 5 5m8-10 5 5-5 5M14 4l-4 16"/>') + '<b></b></span>' +
        '<span class="sw-diff-stats"><span>+' + added + '</span><span>−' + removed + '</span></span>' +
        '<div class="sw-diff-modes" role="group" aria-label="' + (en ? 'Diff layout' : '对比布局') + '">' +
        modeButton('unified', en ? 'Unified' : '单栏对比', 'M3 12h18') +
        modeButton('split', en ? 'Side by side' : '双栏对比', 'M12 4v16') +
        '</div></div><div class="ncw-diff-body" tabindex="0"></div>';
      const title = this.querySelector('b');
      title.textContent = title.title = name;
      const body = this.querySelector('.ncw-diff-body');
      const buttons = this.querySelectorAll('[data-layout]');
      const options = {
        preferredHighlighter: 'highlights', themeType: 'light',
        theme: { light: 'pierre-light', dark: 'pierre-dark' },
        disableFileHeader: true, diffIndicators: 'bars', hunkSeparators: 'line-info',
        lineDiffType: 'word-alt', overflow: 'scroll', maxLineDiffLength: 1200,
        tokenizeMaxLineLength: 2000, tokenizeMaxLength: 200000
      };
      const render = width => {
        if (!width) return;
        const layout = this.preference || (width >= 740 && added && removed ? 'split' : 'unified');
        if (options.diffStyle === layout) return;
        options.diffStyle = layout;
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.layout === layout));
        if (this.viewer) {
          this.viewer.setOptions({ ...options });
          this.viewer.rerender();
          return;
        }
        if (diff.unifiedLineCount > 400) {
          this.virtualizer = new lib.Virtualizer();
          this.virtualizer.setup(body);
          this.viewer = new lib.VirtualizedFileDiff({ ...options }, this.virtualizer, { lineHeight: 23 });
        } else {
          this.viewer = new lib.FileDiff({ ...options });
        }
        this.viewer.render({ fileDiff: diff, containerWrapper: body });
        if (this.initialScroll) {
          body.scrollTo(this.initialScroll);
          this.initialScroll = null;
        }
      };
      for (const button of buttons) button.onclick = () => {
        this.preference = button.dataset.layout;
        render(this.clientWidth);
      };
      this.resize = new ResizeObserver(([entry]) => render(entry.contentRect.width));
      this.resize.observe(this);
      render(this.clientWidth);
    }

    dispose() {
      this.resize?.disconnect();
      this.viewer?.cleanUp();
      this.virtualizer?.cleanUp();
      this.viewer = this.virtualizer = this.resize = null;
    }
    disconnectedCallback() {
      this.connection = null;
      this.dispose();
    }
  }
  global.customElements.define('sw-code-diff', CodeDiff);
})(window);
