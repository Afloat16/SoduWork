/* One delegated drag controller for recent, pinned and project conversations. */
(function (global) {
  'use strict';
  function install({ root, find, move }) {
    const scroller = root.querySelector('#wsSideScroll');
    let source = '', target = null, marker = null, y = 0, frame = 0, suppressUntil = 0;
    function clearTarget() {
      target?.classList.remove('is-drop-target');
      marker?.classList.remove('is-drop-before', 'is-drop-after');
      target = null; marker = null;
    }
    function rowId(row) {
      const button = row.querySelector('.ws-chat');
      return button?.dataset.sidebarChatId || button?.dataset.chatId || '';
    }
    function dropPosition(event) {
      const zone = event.target.closest('[data-sidebar-section]');
      if (!zone || !root.contains(zone)) return null;
      const body = zone.querySelector('.ws-list-body');
      if (!body) return { zone, beforeId: '' };
      // Project headings add to the group; its list body selects a position.
      if (zone.dataset.sidebarSection.startsWith('project-') && !body.contains(event.target))
        return { zone, beforeId: '' };
      const rows = Array.from(body.children).filter(row =>
        row.classList.contains('ws-chat-row') && rowId(row) && rowId(row) !== source);
      if (body.hidden) return { zone, beforeId: rows[0] ? rowId(rows[0]) : '' };
      const visible = rows.map(row => ({ row, box: row.getBoundingClientRect() })).filter(item => item.box.height > 0);
      const next = visible.find(item => event.clientY <= item.box.top + item.box.height / 2);
      if (next) return { zone, beforeId: rowId(next.row), row: next.row, lower: false };
      return { zone, beforeId: body.dataset.sidebarNextChatId || '', row: visible.at(-1)?.row, lower: true };
    }
    function stop() {
      clearTarget(); source = ''; root.classList.remove('is-chat-dragging');
      root.querySelectorAll('[data-chat-dragging]').forEach(el => delete el.dataset.chatDragging);
      cancelAnimationFrame(frame); frame = 0;
    }
    function scroll() {
      if (!source) return;
      // Let Chromium capture the source before revealing an empty pinned group.
      // Changing the scroll layout inside dragstart cancels native drags on Windows.
      root.classList.add('is-chat-dragging');
      const box = scroller.getBoundingClientRect();
      if (y >= box.top && y <= box.bottom) {
        const edge = 36;
        const speed = y < box.top + edge ? -Math.ceil((box.top + edge - y) / 4)
          : y > box.bottom - edge ? Math.ceil((y - box.bottom + edge) / 4) : 0;
        if (speed) scroller.scrollTop += speed;
      }
      frame = requestAnimationFrame(scroll);
    }
    root.addEventListener('dragstart', event => {
      const row = event.target.closest('.ws-chat-row');
      if (!row || event.target.closest('.ws-chat-actions') || row.draggable !== true) return;
      const button = row.querySelector('.ws-chat');
      const id = button?.dataset.sidebarChatId || button?.dataset.chatId;
      if (!id || !find(id) || !event.dataTransfer) return;
      source = id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-soduwork-sidebar-chat', id);
      event.dataTransfer.setData('text/plain', row.querySelector('.ws-chat-title').textContent);
      row.dataset.chatDragging = '1';
      y = event.clientY; frame = requestAnimationFrame(scroll);
    });
    root.addEventListener('dragover', event => {
      if (!source) return;
      y = event.clientY;
      clearTarget();
      const position = dropPosition(event);
      if (!position) return;
      event.preventDefault(); event.dataTransfer.dropEffect = 'move';
      target = position.zone; target.classList.add('is-drop-target');
      marker = position.row;
      marker?.classList.add(position.lower ? 'is-drop-after' : 'is-drop-before');
    });
    root.addEventListener('drop', event => {
      if (!source) return;
      event.preventDefault(); event.stopPropagation();
      // Scrolling or a history refresh may have changed rows since dragover.
      const id = source, position = dropPosition(event);
      suppressUntil = Date.now() + 300; stop();
      if (position) move(id, position.zone.dataset.sidebarSection, position.beforeId);
    });
    root.addEventListener('dragend', () => { suppressUntil = Date.now() + 300; stop(); });
    root.addEventListener('dragleave', event => {
      if (!root.contains(event.relatedTarget)) { clearTarget(); y = -1; }
    });
    root.addEventListener('click', event => {
      if (Date.now() < suppressUntil && event.target.closest('.ws-chat-row')) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    }, true);
    global.addEventListener('blur', stop);
    global.addEventListener('keydown', event => { if (event.key === 'Escape' && source) stop(); });
    return { stop };
  }
  global.WorkspaceSidebarDrag = { install };
})(window);
