/* Adapt the desktop draft's presentation inside its mobile work card. The
 * desktop controller still owns validation, submission and attachment retries. */
(function (global) {
  'use strict';
  function attach(host) {
    const doc = host.ownerDocument;
    let previousDetails = null;
    function fitLine(field) {
      if (!field.clientWidth) return;
      const border = field.offsetHeight - field.clientHeight;
      field.style.height = 'auto';
      field.style.height = (field.scrollHeight + border) + 'px';
    }
    function adaptLine(input) {
      const field = doc.createElement('textarea');
      for (const attribute of input.attributes) {
        if (!['type', 'value'].includes(attribute.name)) field.setAttribute(attribute.name, attribute.value);
      }
      field.rows = 1;
      field.value = input.value;
      field.enterKeyHint = 'next';
      const focused = doc.activeElement === input;
      const start = input.selectionStart, end = input.selectionEnd;
      input.replaceWith(field);
      if (focused) {
        field.focus({preventScroll:true});
        field.setSelectionRange(start, end);
      }
      function normalize() {
        // Preserve the single-line draft contract while allowing visual wrapping.
        if (/[\r\n]/.test(field.value)) {
          const cursor = field.selectionStart;
          field.value = field.value.replace(/[\r\n]/g, ' ');
          field.setSelectionRange(cursor, cursor);
        }
        fitLine(field);
      }
      field.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        const next = field.id === 'cpTitle' ? host.querySelector('#cpNote')
          : field.closest('.cp-ck')?.nextElementSibling?.querySelector('[data-ck]') || host.querySelector('#cpCkAdd');
        next?.focus();
      });
      field.addEventListener('input', event => { if (!event.isComposing) normalize(); });
      field.addEventListener('compositionend', normalize);
      fitLine(field);
    }
    function layout() {
      const sheet = host.querySelector('.wes-sheet');
      const box = sheet?.querySelector('#wesTaskDraft');
      if (!box) return;
      box.querySelectorAll('input#cpTitle,input.cp-ck-t').forEach(adaptLine);
      const empty = box.querySelector('#cpCheck .cp-sec-empty');
      if (empty?.textContent.startsWith('还没有验收要点')) empty.textContent = '暂无完成标准';
      const rows = box.querySelector('#cpRows > .cp-sec');
      if (!rows) return;
      let details = rows.querySelector('.mobile-requirement-more');
      if (!details) {
        const priority = rows.querySelector('[data-selwrap="prio"]')?.closest('.cp-row');
        const date = priority?.querySelector('#cpDue');
        const label = date?.previousElementSibling;
        if (!priority || !date || !label) return;
        const due = doc.createElement('div');
        due.className = 'cp-row mobile-requirement-due';
        const dateLabel = doc.createElement('label');
        dateLabel.htmlFor = date.id; dateLabel.className = 'cp-k'; dateLabel.textContent = label.textContent;
        label.remove(); due.append(dateLabel, date); priority.before(due);
        const owner = rows.querySelector('[data-selwrap="who"]')?.closest('.cp-row');
        owner?.classList.add('mobile-requirement-owner');
        details = doc.createElement('details');
        details.className = 'mobile-requirement-more';
        details.open = Boolean(previousDetails?.open);
        const summary = doc.createElement('summary');
        const caption = doc.createElement('strong'); caption.textContent = '更多设置';
        const facts = doc.createElement('small');
        summary.append(caption, facts); details.append(summary);
        for (const row of [priority, ...rows.querySelectorAll(':scope > .cp-requirement-fields')]) details.append(row);
        rows.append(details); previousDetails = details;
      }
      const facts = details.querySelector('summary small');
      const text = [rows.querySelector('#cpKind')?.selectedOptions[0]?.textContent,
        rows.querySelector('[data-selbtn="prio"] b')?.textContent,
        rows.querySelector('#cpVisibility')?.selectedOptions[0]?.textContent].filter(Boolean).join(' · ');
      if (text !== facts.textContent) facts.textContent = text;
      if (details.querySelector('[data-rq-tag-limit]:not([hidden])') && !details.open) {
        details.open = true;
        details.querySelector('[data-rq-tag-input]')?.focus();
      }
    }
    let contentWidth = 0;
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      const width = host.clientWidth;
      if (width && width !== contentWidth) {
        contentWidth = width;
        host.querySelectorAll('textarea#cpTitle,textarea.cp-ck-t').forEach(fitLine);
      }
    }) : null;
    resize?.observe(host);
    const observer = new MutationObserver(layout);
    observer.observe(host, {childList:true, subtree:true, attributes:true, attributeFilter:['hidden']});
    host.addEventListener('change', layout); layout();
    return {disconnect() { observer.disconnect(); resize?.disconnect(); host.removeEventListener('change', layout); }};
  }
  global.SoduWorkMobileRequirementForm = {attach};
})(window);
