/* One themed, cancellable decision for requirement maintenance and materials. */
(function (global) {
  'use strict';
  let active = null;
  function cancel() { active?.finish(false); }
  function open(options = {}) {
    if (active) return Promise.resolve(false);
    const valid = () => {
      try { return !options.valid || options.valid(); } catch (_) { return false; }
    };
    if (!valid()) return Promise.resolve(false);
    const previous = document.activeElement;
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'rq-action-confirm';
      dialog.setAttribute('role', 'alertdialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'rqActionTitle');
      dialog.setAttribute('aria-describedby', 'rqActionName rqActionDescription');
      // Names and descriptions are text, including user-authored markup.
      const make = (tag, className, text) => {
        const node = document.createElement(tag); node.className = className;
        if (text != null) node.textContent = text;
        return node;
      };
      const header = make('header', 'rq-action-head'), title = make('h3', '', options.title || '确认删除？');
      title.id = 'rqActionTitle';
      const closeButton = make('button', 'rq-action-close', '×');
      closeButton.type = 'button'; closeButton.dataset.rqActionClose = '';
      closeButton.setAttribute('aria-label', '关闭确认弹窗');
      header.append(title, closeButton);
      const body = make('div', 'rq-action-body'), name = make('p', 'rq-action-name', options.name);
      name.id = 'rqActionName'; name.hidden = !options.name; name.dataset.userContent = '';
      const description = make('p', 'rq-action-description', options.description);
      description.id = 'rqActionDescription';
      body.append(name, description);
      const footer = make('footer', 'rq-action-foot'), cancelButton = make('button', '', '取消');
      cancelButton.type = 'button'; cancelButton.dataset.rqActionCancel = '';
      const confirmButton = make('button', options.submit ? 'rq-action-submit' : 'rq-action-danger', options.confirmLabel || '删除');
      confirmButton.type = 'button'; confirmButton.dataset.rqActionConfirm = '';
      const preview = options.delivery;
      const choices = [];
      if (options.claims) {
        dialog.classList.add('rq-claim-dialog');
        const all = make('label', 'rq-claim-all'), check = make('input', ''), count = make('span', '');
        check.type = 'checkbox'; count.setAttribute('role', 'status');
        all.append(check, make('span', '', '全选当前结果'), count);
        body.append(all);
        for (const item of options.claims) {
          const label = make('label', 'rq-claim-option'), input = make('input', '');
          input.type = 'checkbox';
          const text = make('span', '', item.title);
          text.dataset.userContent = '';
          text.append(make('small', '', item.project));
          label.append(input, text);
          body.append(label);
          choices.push({item, input});
        }
        const update = () => {
          const selected = choices.filter(row => row.input.checked).length;
          count.textContent = '已选 ' + selected + ' / ' + choices.length;
          check.indeterminate = selected > 0 && selected < choices.length;
          check.checked = selected === choices.length;
          confirmButton.disabled = !selected;
        };
        check.addEventListener('change', () => { for (const row of choices) row.input.checked = check.checked; });
        body.addEventListener('change', update);
        update();
      }
      if (preview) {
        confirmButton.className = 'rq-action-submit';
        const add = (item, category, text) => {
          const label = make('label', 'rq-delivery-option'), input = make('input', '');
          input.type = 'checkbox'; input.checked = true;
          label.append(input, document.createTextNode(text)); body.append(label);
          choices.push({item, category, input});
        };
        const categories = {primary: '主成果', supporting: '配套文件', evidence: '验证材料'};
        for (const item of preview.items) add(item.id, item.category, categories[item.category] + ' · ' + item.name);
        if (preview.url) add(null, 'url', '交付链接 · ' + preview.url);
        const required = choices.filter(choice => ['primary', 'url'].includes(choice.category));
        body.addEventListener('change', () => {
          confirmButton.disabled = required.length > 0 && !required.some(choice => choice.input.checked);
        });
      }
      footer.append(cancelButton, confirmButton); dialog.append(header, body, footer);
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        const accepted = Boolean(value && valid());
        if (dialog.open) dialog.close();
        dialog.remove(); active = null;
        const target = options.returnFocus?.() || previous;
        if (target?.isConnected && target.getClientRects().length) target.focus({preventScroll: true});
        if (accepted && options.claims) {
          resolve(choices.filter(row => row.input.checked).map(row => row.item));
        } else if (accepted && preview) {
          const selected = choices.filter(choice => choice.input.checked);
          resolve({digest: preview.digest, ids: selected.filter(choice => choice.item).map(choice => choice.item).sort(),
            includeUrl: selected.some(choice => choice.category === 'url')});
        } else resolve(accepted);
      };
      active = {finish};
      closeButton.addEventListener('click', () => finish(false));
      cancelButton.addEventListener('click', () => finish(false));
      confirmButton.addEventListener('click', () => finish(true));
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
      dialog.addEventListener('close', () => finish(false));
      dialog.addEventListener('click', event => {
        if (event.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) finish(false);
      });
      dialog.addEventListener('keydown', event => {
        // The decision owns keyboard input; Escape must not close the drawer.
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); finish(false); }
        if (event.key === 'Tab') {
          if (event.shiftKey && document.activeElement === closeButton) {
            event.preventDefault(); (confirmButton.disabled ? cancelButton : confirmButton).focus();
          } else if (!event.shiftKey && document.activeElement === (confirmButton.disabled ? cancelButton : confirmButton)) {
            event.preventDefault(); closeButton.focus();
          }
        }
      });
      document.body.appendChild(dialog);
      try { dialog.showModal(); cancelButton.focus({preventScroll: true}); }
      catch (_) { finish(false); }
    });
  }
  global.addEventListener('soduwork-data-scope-changed', cancel);
  global.addEventListener('pagehide', cancel);
  function delivery(preview, valid) {
    const hasOutputs = preview.items.length || preview.url;
    return open({title: '确认提交验收', name: preview.title,
      description: '需求版本 ' + preview.requirementVersion + (hasOutputs ? '。请选择要提交的交付物。' : '。本轮没有文件或链接，确认提交空交付。'),
      confirmLabel: '提交验收', delivery: preview, valid});
  }
  global.RequirementConfirm = {open, delivery, cancel, isOpen: () => !!active};
})(window);
