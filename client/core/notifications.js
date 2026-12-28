/* Presentation only. Business records and receipt authorization remain in the notice store. */
(function (global) {
  'use strict';
  let toastTimer = null;
  const api = () => global.SoduWorkAPI;
  function scope() {
    const identity = api()?.clientAuthSnapshot?.();
    return identity?.user?.id && ['active', 'quota'].includes(identity.state)
      ? String(api()?.taskStorageKey?.('notices') || '') : '';
  }
  let presentationScope = scope(), presentationEpoch = 0;
  function scopeChanged() {
    const next = scope();
    if (next === presentationScope) return;
    presentationScope = next;
    presentationEpoch++;
    clearTimeout(toastTimer);
    toastTimer = null;
    const element = document.getElementById('deskToast');
    element?.classList.remove('show', 'actionable');
    element?.replaceChildren();
    global.hidePetBubble?.();
    global.requestOverlayShapeSync?.(0, true);
  }
  for (const event of ['soduwork-data-scope-changed', 'soduwork-device-auth', 'soduwork-client-auth-required'])
    global.addEventListener?.(event, scopeChanged);
  function localToast(message, duration, onUndo) {
    const ownerScope = scope(), ownerEpoch = presentationEpoch;
    let element = document.getElementById('deskToast');
    if (!element) {
      element = document.createElement('div');
      element.id = 'deskToast';
      element.className = 'desk-toast';
      element.setAttribute('role', 'status');
      document.body.appendChild(element);
    }
    element.replaceChildren(document.createTextNode(String(message || '')));
    element.classList.toggle('actionable', typeof onUndo === 'function');
    if (typeof onUndo === 'function') {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = global.SoduWorkI18n?.t?.('撤销') || '撤销';
      button.addEventListener('click', () => {
        if (ownerEpoch !== presentationEpoch) return;
        clearTimeout(toastTimer);
        element.classList.remove('show', 'actionable');
        element.replaceChildren();
        if (ownerScope === scope()) onUndo();
      }, { once: true });
      element.appendChild(button);
    }
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      element.classList.remove('show', 'actionable');
      element.replaceChildren();
    }, Math.max(1800, Math.min(10000, Number(duration) || 2800)));
    global.requestOverlayShapeSync?.(250, true);
    return true;
  }
  function receive(packet, channel) {
    if (!packet || typeof packet.text !== 'string') return false;
    if (packet.kind === 'business' && (!packet.scope || packet.scope !== scope())) return false;
    if (packet.scope && packet.scope !== scope()) return false;
    if (channel === 'pet') return global.showPetNotice?.(packet.text, packet.duration, packet.eventId) === true;
    return channel === 'toast' && localToast(packet.text, packet.duration);
  }
  function send(kind, message, duration, options) {
    const packet = { kind, text: String(message || ''), duration, scope: scope(),
      eventId: String(options?.eventId || '') };
    if (!packet.text || (kind === 'business' && !packet.scope)) {
      if (kind === 'business' && packet.text) console.warn('[notification-presentation] renderer-account-unavailable');
      return Promise.resolve(false);
    }
    if (global.soduWorkAPI?.presentNotification) {
      return Promise.resolve(global.soduWorkAPI.presentNotification(packet)).catch(() => {
        console.warn('[notification-presentation] presentation-ipc-failed');
        return false;
      });
    }
    // Browser previews do not have a second renderer or native window state.
    if (kind === 'business' && receive(packet, 'pet')) return Promise.resolve(true);
    return Promise.resolve(localToast(packet.text, duration));
  }
  global.SoduWorkNotifications = {
    receive, localToast,
    business: (message, duration, options) => send('business', message, duration, options),
    feedback: (message, duration) => global.__isDeskWindow
      ? Promise.resolve(localToast(message, duration)) : send('feedback', message, duration),
    // Undo remains local so its callback never crosses an IPC or account boundary.
    undo: (message, callback, duration) => localToast(message, duration || 6000, callback),
  };
})(window);
