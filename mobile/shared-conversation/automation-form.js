/* Present both mobile automation mounts using the desktop form's original controls. */
(function () {
  'use strict';
  const expanded = new WeakMap();
  function explainEmptyProbe(detail) {
    if (detail?.textContent !== '先在 Agent 管理中安装并探测一个可运行底座') return;
    const form = detail.closest('form.waz-mobile');
    const select = form?.elements.namedItem('assigneeId');
    if (!select || Array.from(select.options).some(option => option.value && !option.disabled)) return;
    const reason = select.closest('.waz-field')?.querySelector(':scope > small')?.textContent?.trim();
    if (reason) detail.textContent = reason;
  }
  function present(form) {
    if (form.classList.contains('waz-mobile')) return;
    const sheet = form.closest('.waz-sheet');
    const fields = form.querySelector('.waz-fields');
    const field = name => form.elements.namedItem(name)?.closest('.waz-field');
    const title = field('title');
    const frequency = field('every');
    const agent = field('assigneeId');
    const job = title?.closest('.waz-section');
    const timing = frequency?.closest('.waz-section');
    const execution = agent?.closest('.waz-section');
    if (!sheet || !fields || !job || !timing || !execution) return;

    form.classList.add('waz-mobile');
    sheet.classList.add('waz-mobile-sheet');
    explainEmptyProbe(form.querySelector('#wazProbe small'));
    job.classList.add('waz-mobile-job');
    const note = form.elements.namedItem('note');
    if (note) note.rows = 2;
    timing.classList.add('waz-mobile-timing');
    execution.classList.add('waz-mobile-execution');
    const heading = timing.querySelector('.waz-section-title h3');
    const chooser = document.createElement('div');
    chooser.className = 'waz-mobile-when';
    const caption = document.createElement('span');
    caption.textContent = heading?.textContent || '运行时间';
    const freq = form.elements.namedItem('every');
    freq.setAttribute('aria-label', caption.textContent);
    chooser.append(caption, frequency);
    timing.prepend(chooser);
    if (heading) heading.closest('.waz-section-title').hidden = true;

    const more = document.createElement('details');
    more.className = 'waz-mobile-advanced';
    const summary = document.createElement('summary');
    summary.textContent = window.SoduWorkI18n?.translateText?.('高级规则') || '高级规则';
    more.append(summary);
    const extras = [timing.querySelector('[data-waz-range]'), field('modelName'), field('repoId'),
      form.querySelector('.waz-flow'), form.querySelector('.waz-options'), field('acceptance')];
    for (const element of extras) if (element) more.append(element);
    const pending = form.elements.namedItem('repoId')?.value === '__waz_unresolved__';
    more.open = Boolean(expanded.get(sheet) || pending);
    more.addEventListener('toggle', () => { if (more.isConnected) expanded.set(sheet, more.open); });
    fields.append(more);
    // The real select keeps focus and pointer control; the visible name can wrap.
    const device = form.elements.namedItem('assigneeId');
    const deviceRow = document.createElement('div');
    deviceRow.className = 'waz-device-value';
    const current = document.createElement('span');
    current.setAttribute('aria-hidden', 'true');
    const showDevice = () => { current.textContent = device.selectedOptions[0]?.textContent || ''; };
    device.before(deviceRow); deviceRow.append(current, device);
    showDevice();
    device.addEventListener('change', showDevice);

    const footer = form.querySelector('.waz-foot');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'waz-button waz-mobile-cancel';
    cancel.setAttribute('data-waz-close', '');
    cancel.textContent = window.SoduWorkI18n?.translateText?.('取消') || '取消';
    // Closing uses the same desktop handler as the header, including draft capture.
    cancel.disabled = Boolean(sheet.querySelector('[data-waz-close]')?.disabled);
    footer?.append(cancel);
    const enable = form.querySelector('.waz-enable');
    if (enable) execution.append(enable);
  }

  function receiptTimeZone(snapshot) {
    const receipt = snapshot?.receipt || {};
    const plan = snapshot?.proposal || {};
    const zone = String(receipt.timeZone || plan.timeZone || '').trim();
    if ((receipt.every || plan.every) === 'custom') {
      const rule = receipt.customRule || plan.customRule;
      return window.ScheduleTiming?.customTimeZone?.(rule, zone) || zone;
    }
    return zone;
  }
  window.SoduWorkMobileAutomationForm = {receiptTimeZone};
  function presentReceipt(receipt) {
    const facts = receipt.querySelector(':scope > div');
    if (!facts || facts.dataset.mobileFacts) return;
    facts.dataset.mobileFacts = 'ready';
    const snapshot = window.WorkAutomationSheet?.capture?.();
    const cardId = receipt.closest('[data-card-id]')?.dataset.cardId;
    const current = snapshot?.phase === 'succeeded' && (!cardId || snapshot.cardId === cardId);
    const zone = current ? receiptTimeZone(snapshot) : '';
    const rows = Array.from(facts.children);
    const english = (window.SoduWorkI18n?.getLocale?.() || document.documentElement.lang || '').startsWith('en');
    const labels = english ? ['Schedule','Device','Plugin'] : ['执行时间','执行设备','工作方法'];
    if (zone) {
      const item = document.createElement('span');
      item.textContent = zone;
      facts.append(item);
      rows.push(item);
      labels[rows.length - 1] = english ? 'Time zone' : '时区';
    }
    rows.forEach((item, index) => {
      const label = document.createElement('small');
      label.textContent = labels[index] || '';
      const value = document.createElement('b');
      value.textContent = item.textContent;
      item.replaceChildren(label, value);
    });
    const hint = receipt.querySelector(':scope > small');
    if (hint?.textContent === '以后每次运行都会生成可追踪的任务，并保留结果、异常与重试记录。') {
      hint.textContent = '运行结果可在自动化的运行记录中查看。';
    }
  }
  function scan(node) {
    if (node.nodeType !== 1 || !node.isConnected) return;
    if (node.matches('.waz-saved')) presentReceipt(node);
    else node.querySelectorAll('.waz-saved').forEach(presentReceipt);
    if (node.matches('form.waz-form')) present(node);
    else node.querySelectorAll('form.waz-form').forEach(present);
  }
  // Attachment, execution target and plugin changes can replace the shared form.
  const root = document.getElementById('nchatScroll') || document.getElementById('conversation') || document.body;
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.target.nodeType === 1 && record.target.matches('#wazProbe small')) {
        explainEmptyProbe(record.target);
      }
      for (const node of record.addedNodes) scan(node);
    }
  });
  scan(root);
  observer.observe(root, { childList:true, subtree:true });
})();
