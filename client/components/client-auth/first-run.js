(function (global) {
  'use strict';

  const prefix = 'soduwork.personalization.v1:';
  const folderKey = 'soduwork_work_root';
  const preferencesChanged = 'soduwork-personalization-changed';
  const purposes = ['development', 'documents', 'data', 'research', 'other'];
  const sources = ['colleague', 'github', 'search', 'community', 'other'];
  const tools = ['codex', 'claude-code', 'cursor', 'kimi', 'other'];
  const reminders = ['off', 'light', 'strong'];
  let setup;
  let workspaceReady = false;

  function scope() {
    const api = global.SoduWorkAPI;
    const snapshot = api?.clientAuthSnapshot?.();
    const hub = api?.hubBase?.();
    if (snapshot?.state !== 'active' || !snapshot.user?.id || !hub) return null;
    return { api, user: snapshot.user, key: prefix + JSON.stringify([hub, snapshot.user.id]) };
  }

  function read(owner = scope()) {
    if (!owner) return null;
    try { return JSON.parse(global.localStorage.getItem(owner.key)); }
    catch (_) { return null; }
  }

  function write(owner, value) {
    if (scope()?.key !== owner.key) return false;
    try {
      global.localStorage.setItem(owner.key, JSON.stringify(value));
      return true;
    } catch (_) { return false; }
  }

  function localFolder() {
    try { return global.localStorage.getItem(folderKey) || ''; }
    catch (_) { return ''; }
  }

  function copy() {
    return global.SoduWorkFirstRunCopy(global.SoduWorkI18n?.getLocale?.());
  }

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function button(label, className, onClick) {
    const control = node('button', className, label);
    control.type = 'button';
    control.addEventListener('click', onClick);
    return control;
  }

  function validSelections(value, allowed) {
    return Array.isArray(value) ? Array.from(new Set(value.filter(item => allowed.includes(item)))) : [];
  }

  function choices(title, ids, labels, selected, choose) {
    const field = node('fieldset');
    const options = node('div', 'sw-intro-options');
    field.append(node('legend', '', title), options);
    ids.forEach((id, index) => {
      const option = button(labels[index], '', () => {
        choose(id);
        const chosen = selected();
        [...options.children].forEach((item, i) => item.setAttribute('aria-pressed', String(chosen.includes(ids[i]))));
      });
      option.setAttribute('aria-pressed', String(selected().includes(id)));
      options.append(option);
    });
    return field;
  }

  function toggle(selected, id) {
    return selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id];
  }

  function dismiss() {
    if (!setup) return;
    const { dialog } = setup;
    setup = null;
    dialog.close();
    dialog.remove();
  }

  function changed() {
    global.dispatchEvent(new Event(preferencesChanged));
  }

  function open(manual = false) {
    const owner = scope();
    const saved = read(owner);
    if (!owner || setup || (!manual && saved?.status !== 'pending')) return;
    const bridge = global.soduWorkAPI?.conversationSession || global.soduWorkAPI?.piSession;
    const draft = {
      name: owner.user.displayName || owner.user.username || '',
      source: sources.includes(saved?.source) ? saved.source : '',
      purposes: validSelections(saved?.purposes, purposes),
      tools: validSelections(saved?.tools, tools),
      folder: '',
      remind: '',
    };
    let step = 0, busy = false;
    const dialog = node('dialog', 'sw-intro');
    dialog.id = 'soduworkFirstRun';
    dialog.setAttribute('aria-labelledby', 'soduworkFirstRunTitle');
    setup = { owner, dialog, manual, paint };
    const current = () => setup?.dialog === dialog && scope()?.key === owner.key;
    let status;
    function skip() {
      if (busy || !current()) return;
      if (!manual && !write(owner, { status: 'skipped' })) {
        status.textContent = copy().failure;
        return;
      }
      dismiss();
    }

    async function chooseFolder(control, pathLabel) {
      if (busy || !bridge?.pickWorkdir || !current()) return;
      control.disabled = true;
      status.textContent = '';
      try {
        const result = await bridge.pickWorkdir({ defaultPath: draft.folder || localFolder(), persist: false });
        if (!current() || step !== 2 || result?.canceled) return;
        if (!result?.ok || !result.dir) throw Error('folder selection failed');
        draft.folder = result.dir;
        pathLabel.textContent = result.dir;
      } catch (_) {
        if (current() && step === 2) status.textContent = copy().folderFailure;
      } finally { if (current()) control.disabled = false; }
    }

    async function finish() {
      if (busy || !current()) return;
      busy = true;
      const controls = Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled)'));
      controls.forEach(control => { control.disabled = true; });
      status.textContent = '';
      try {
        const displayName = draft.name.trim();
        if (displayName && displayName !== (scope()?.user.displayName || scope()?.user.username)) {
          const result = await owner.api.clientAccountRequest('profile', { displayName });
          if (!current()) return;
          if (!result?.user) throw Error('profile was not saved');
        }
        if (draft.folder && draft.folder !== localFolder()) {
          const result = await bridge.saveWorkdir(draft.folder);
          if (!current()) return;
          if (!result?.ok) throw Error('work folder was not saved');
          global.localStorage.setItem(folderKey, draft.folder);
          const folderField = document.getElementById('workRootInput');
          if (folderField) folderField.value = draft.folder;
        }
        if (draft.remind && typeof cfg !== 'undefined' && typeof saveCfg === 'function') {
          cfg.remind = draft.remind;
          saveCfg();
          if (typeof applyRemind === 'function') applyRemind();
          if (typeof _syncSeg === 'function') _syncSeg('remindSeg', 'remind', draft.remind);
        }
        if (!write(owner, { status: 'completed', source: draft.source, purposes: draft.purposes, tools: draft.tools })) {
          throw Error('personalization preferences were not saved');
        }
        dismiss();
        changed();
      } catch (_) {
        if (current()) status.textContent = copy().failure;
      } finally {
        busy = false;
        if (current()) controls.forEach(control => { control.disabled = false; });
      }
    }

    function paint() {
      if (busy) return;
      const text = copy();
      const layout = node('div', 'sw-intro-layout');
      const rail = node('aside', 'sw-intro-rail');
      const brand = node('div', 'sw-intro-brand');
      const mark = node('img');
      mark.src = 'icon.png';
      mark.alt = '';
      brand.append(mark, node('span', '', 'SoduWork'));
      const progress = node('ol', 'sw-intro-steps');
      progress.setAttribute('aria-label', text.progress);
      text.steps.forEach((label, index) => {
        const item = node('li');
        if (index === step) item.setAttribute('aria-current', 'step');
        item.append(node('span', '', String(index + 1)), node('b', '', label));
        progress.append(item);
      });
      rail.append(brand, progress);

      const main = node('div', 'sw-intro-main');
      const top = node('div', 'sw-intro-top');
      const heading = node('h1', '', text.titles[step]);
      heading.id = 'soduworkFirstRunTitle';
      heading.tabIndex = -1;
      top.append(heading, button(text.skip, 'sw-intro-quiet', skip));
      const body = node('div', 'sw-intro-body');
      if (step === 0) {
        const nickname = node('label', '', text.name);
        const field = node('input');
        field.type = 'text';
        field.autocomplete = 'nickname';
        field.maxLength = 64;
        field.value = draft.name;
        field.addEventListener('input', () => { draft.name = field.value; });
        nickname.append(field);
        body.append(nickname, choices(text.source, sources, text.sources, () => [draft.source],
          id => { draft.source = draft.source === id ? '' : id; }), node('p', '', text.private));
      } else if (step === 1) {
        body.append(choices(text.uses, purposes, text.purposes, () => draft.purposes,
          id => { draft.purposes = toggle(draft.purposes, id); }),
        choices(text.used, tools, text.tools, () => draft.tools,
          id => { draft.tools = toggle(draft.tools, id); }));
      } else {
        const folder = node('div', 'sw-intro-folder');
        const info = node('div', 'sw-intro-setting');
        const pathLabel = node('p', '', draft.folder || localFolder() || text.folderDefault);
        info.append(node('label', '', text.folder), pathLabel);
        const select = button(text.folderPick, '', () => chooseFolder(select, pathLabel));
        select.disabled = !bridge?.pickWorkdir || !bridge?.saveWorkdir;
        folder.append(info, select);
        const savedReminder = typeof cfg !== 'undefined' && cfg.remind || 'light';
        body.append(folder, choices(text.remind, reminders, text.reminders,
          () => [draft.remind || savedReminder], id => { draft.remind = id; }));
        const computer = node('div', 'sw-intro-setting');
        computer.append(node('label', '', text.computer), node('p', '', text.computerInfo));
        body.append(computer);
      }
      status = node('p', 'sw-intro-status', '');
      status.setAttribute('role', 'status');
      const actions = node('div', 'sw-intro-actions');
      if (step > 0) actions.append(button(text.back, 'sw-intro-quiet', () => { step -= 1; paint(); }));
      actions.append(step === 2 ? button(text.finish, 'sw-intro-primary', finish) :
        button(text.next, 'sw-intro-primary', () => { step += 1; paint(); }));
      main.append(top, node('p', '', text.hints[step]), body, status, actions);
      layout.append(rail, main);
      dialog.replaceChildren(layout);
      if (dialog.open) heading.focus();
    }

    dialog.addEventListener('cancel', event => { event.preventDefault(); skip(); });
    paint();
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('h1').focus();
  }

  function mountStarter(host, input) {
    if (!host || !input) return;
    const row = node('div', 'sw-intro-starters');
    row.setAttribute('role', 'group');
    host.after(row);
    function repaint() {
      const current = read();
      const ids = current?.status === 'completed' ? validSelections(current.purposes, purposes) : [];
      row.hidden = !ids.length;
      if (row.hidden) { row.replaceChildren(); return; }
      const text = copy();
      row.setAttribute('aria-label', text.suggested);
      const items = ids.map(id => {
        const index = purposes.indexOf(id);
        const action = button(text.starters[index], '', () => {
          if (input.value.trim()) return;
          input.value = text.prompts[index];
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        });
        action.disabled = Boolean(input.value.trim());
        return action;
      });
      row.replaceChildren(...items);
    }

    input.addEventListener('input', () => {
      [...row.children].forEach(action => { action.disabled = Boolean(input.value.trim()); });
    });
    for (const event of [preferencesChanged, 'soduwork-device-auth', 'soduwork-data-scope-changed', 'soduwork-locale-change']) {
      global.addEventListener(event, repaint);
    }
    global.addEventListener('storage', event => { if (event.key === scope()?.key) repaint(); });
    repaint();
  }

  function startIfPending() {
    if (!workspaceReady || document.documentElement.classList.contains('soduwork-auth-pending')) return;
    open();
  }

  global.addEventListener('soduwork-workspace-ready', () => {
    workspaceReady = true;
    startIfPending();
    const control = document.getElementById('firstRunEdit');
    if (control) control.textContent = copy().edit;
  });
  global.addEventListener('soduwork-device-auth', event => {
    const owner = scope();
    if (setup && setup.owner.key !== owner?.key) dismiss();
    if (event.detail?.interactiveLogin) {
      // Save the first-use signal before the authenticated renderer reload.
      if (event.detail.firstUse === true && owner && owner.user.id === event.detail.user?.id && !read(owner)) {
        write(owner, { status: 'pending' });
      }
    } else global.setTimeout(startIfPending, 0);
  });
  global.addEventListener('soduwork-data-scope-changed', () => { if (setup && scope()?.key !== setup.owner.key) dismiss(); });
  global.addEventListener('soduwork-client-auth-required', dismiss);
  global.addEventListener('storage', event => {
    if (setup && !setup.manual && event.key === setup.owner.key && read(setup.owner)?.status !== 'pending') dismiss();
  });
  global.addEventListener('soduwork-locale-change', () => {
    setup?.paint();
    const control = document.getElementById('firstRunEdit');
    if (control) control.textContent = copy().edit;
  });
  document.addEventListener('click', event => { if (event.target.closest?.('#firstRunEdit')) open(true); });

  global.SoduWorkFirstRun = Object.freeze({ mountStarter });
})(globalThis);
