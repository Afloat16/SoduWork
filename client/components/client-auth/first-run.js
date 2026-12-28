(function (global) {
  'use strict';

  const prefix = 'soduwork.personalization.v1:';
  const folderKey = 'soduwork_work_root';
  const preferencesChanged = 'soduwork-personalization-changed';
  const purposes = ['development', 'documents', 'data', 'research', 'other'];
  const sources = ['colleague', 'github', 'search', 'community', 'other'];
  const tools = ['codex', 'claude-code', 'cursor', 'kimi', 'other'];
  let setup;
  let workspaceReady = false;
  let previewRequested = false;
  let autoOpened = false;
  const previewKey = 'soduwork.onboarding.previewed';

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
    const control = node('button', className ? 'sw-btn ' + className : 'sw-btn', label);
    control.type = 'button';
    control.addEventListener('click', onClick);
    return control;
  }

  function validSelections(value, allowed) {
    return Array.isArray(value) ? Array.from(new Set(value.filter(item => allowed.includes(item)))) : [];
  }

  const paths = {
    development: 'M8 6l-6 6 6 6 M16 6l6 6-6 6 M14 3l-4 18',
    documents: 'M5 3h10l4 4v14H5z M14 3v6h5 M8 12h8 M8 16h6',
    data: 'M4 3v17h17 M8 16v-5 M13 16V5 M18 16V8',
    research: 'M3 5q4-2 9 1 5-3 9-1v15q-4-2-9-1-5-1-9 1z M12 6v13',
    other: 'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 17h6 M17 14v6',
    folder: 'M3 5h7l2 3h9v12H3z M3 11h18',
    computer: 'M3 4h18v13H3z M12 17v4 M8 21h8',
    check: 'M4 13l5 5L20 6',
    pointer: 'M3 3l6 18 3-7 6 7 3-3-7-6 7-3z',
  };

  function symbol(id) {
    const wrap = node('span', 'sw-intro-icon');
    wrap.dataset.icon = id;
    wrap.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', paths[id]);
    svg.append(path);
    wrap.append(svg);
    return wrap;
  }

  function logo() {
    const image = node('img');
    image.src = 'icon.png';
    image.alt = '';
    return image;
  }

  function decorateSuggestion(control, id) {
    control.classList.add('sw-intro-suggestion');
    control.prepend(symbol(id));
  }

  function emptyPreview(text) {
    const empty = node('div', 'sw-intro-empty');
    const illustration = node('div', 'sw-intro-examples');
    illustration.setAttribute('aria-hidden', 'true');
    illustration.append(symbol('development'), symbol('documents'), symbol('data'), symbol('pointer'));
    empty.append(node('p', '', text.customize), illustration, node('small', '', text.previewHint));
    return empty;
  }

  function brand() {
    const label = node('div', 'sw-intro-brand');
    label.append(logo(), node('span', '', 'SoduWork'));
    return label;
  }

  function scene(index, editor, text) {
    const panel = node('div', 'sw-intro-scene');
    panel.dataset.stage = index;
    panel.append(editor ? node('span', 'sw-intro-live', text.live) : brand());
    const orbit = node('div', 'sw-intro-orbit');
    orbit.setAttribute('aria-hidden', 'true');
    if (index === 0) {
      panel.append(node('span', 'sw-intro-hello'));
    } else if (index === 1) {
      orbit.append(...purposes.map(symbol));
    } else {
      const folder = node('div', 'sw-intro-pocket');
      folder.append(symbol('check'));
      orbit.append(folder);
    }
    orbit.append(logo());
    panel.append(orbit);
    if (!editor) {
      const note = node('div', 'sw-intro-caption');
      note.append(node('b', '', [text.welcome, '', text.folder][index]),
        node('span', '', [text.hints[0], text.follow, ''][index]));
      panel.append(note);
    }
    return panel;
  }

  function choices(title, ids, labels, selected, choose) {
    const field = node('fieldset');
    const options = node('div', 'sw-intro-options');
    if (ids === purposes) options.classList.add('sw-intro-uses');
    field.append(node('legend', '', title), options);
    ids.forEach((id, index) => {
      const option = button(labels[index], '', () => {
        choose(id);
        const chosen = selected();
        [...options.children].forEach((item, i) => item.setAttribute('aria-pressed', String(chosen.includes(ids[i]))));
      });
      option.setAttribute('aria-pressed', String(selected().includes(id)));
      if (ids === purposes) option.prepend(symbol(id));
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
    if (!owner || setup) return;
    // Real first use keeps its normal completion/skip behavior, even on a preview launch.
    const replay = !manual && saved?.status !== 'pending';
    if (replay && (!previewRequested || autoOpened)) return;
    const bridge = global.soduWorkAPI?.conversationSession || global.soduWorkAPI?.piSession;
    const draft = {
      name: owner.user.displayName || owner.user.username || '',
      source: sources.includes(saved?.source) ? saved.source : '',
      purposes: validSelections(saved?.purposes, purposes),
      tools: validSelections(saved?.tools, tools),
      folder: '',
    };
    let step = 0, busy = false, picking = false, editor = manual;
    let baseline = structuredClone(draft);
    let expanded = false, pending = null, status;
    const dialog = node('dialog', 'sw-intro');
    dialog.id = 'soduworkFirstRun';
    dialog.setAttribute('aria-labelledby', 'soduworkFirstRunTitle');
    setup = { owner, dialog, manual, paint };
    const current = () => setup?.dialog === dialog && scope()?.key === owner.key;
    const dirty = () => JSON.stringify(draft) !== JSON.stringify(baseline);
    const find = selector => dialog.querySelector(selector);

    function navigate(destination) {
      pending = null;
      Object.assign(draft, structuredClone(baseline));
      if (destination === 'replay' || destination === 'editor') {
        editor = destination === 'editor';
        step = 0;
        paint();
      } else {
        dismiss();
        if (destination === 'home') {
          // Resume an existing draft, but do not return to an unrelated open chat.
          const composing = document.documentElement.dataset.composeStage === 'compose';
          global.WorkspaceHost?.open('create', composing ? { resumeComposer: true } : { newSession: true });
        }
      }
    }

    function leave(destination) {
      if (busy || picking || !current()) return;
      if (editor && dirty()) {
        pending = destination;
        paint();
      } else navigate(destination);
    }

    function skip() {
      if (busy || picking || !current()) return;
      if (pending) { pending = null; paint(); return; }
      if (manual) { leave(editor ? 'close' : 'editor'); return; }
      if (replay) { dismiss(); return; }
      if (!write(owner, { status: 'skipped' })) {
        status.textContent = copy().failure;
        return;
      }
      dismiss();
    }

    async function chooseFolder() {
      if (busy || picking || !current()) return;
      picking = true;
      status.textContent = '';
      refresh();
      try {
        const result = await bridge.pickWorkdir({ defaultPath: draft.folder || localFolder(), persist: false });
        if (!current() || result?.canceled) return;
        if (!result?.ok || !result.dir) throw Error('folder selection failed');
        draft.folder = result.dir === localFolder() ? '' : result.dir;
      } catch (_) {
        if (current()) status.textContent = copy().folderFailure;
      } finally {
        picking = false;
        if (current()) refresh();
      }
    }

    async function finish() {
      if (busy || picking || !current()) return;
      busy = true;
      const controls = Array.from(dialog.querySelectorAll('button:enabled, input:enabled'));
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
          const folderField = document.getElementById('workRootPath');
          if (folderField) folderField.title = folderField.value = draft.folder;
          const note = document.getElementById('workRootNote');
          if (note) note.textContent = '';
        }
        if (!write(owner, { status: 'completed', source: draft.source, purposes: draft.purposes, tools: draft.tools })) {
          throw Error('personalization preferences were not saved');
        }
        changed();
        if (!current()) return;
        if (!manual) { dismiss(); return; }
        draft.name = displayName || baseline.name;
        draft.folder = '';
        baseline = structuredClone(draft);
        busy = false;
        navigate(pending || 'editor');
      } catch (_) {
        if (current()) status.textContent = copy().failure;
      } finally {
        busy = false;
        if (current()) controls.forEach(control => { control.disabled = false; });
      }
    }

    function refresh() {
      const text = copy();
      const name = draft.name.trim();
      const set = (selector, value) => {
        const label = find(selector);
        if (label) {
          label.setAttribute('data-user-content', '');
          label.textContent = value;
        }
      };
      const count = text.count.replace('{count}', draft.purposes.length);
      set('.sw-intro-hello', name ? text.hello.replace('{name}', () => name) : text.welcome);
      set('.sw-intro-avatar', Array.from(name)[0] || '·');
      set('.sw-intro-count', count);
      set('[data-stage="1"] .sw-intro-caption b', count);
      const path = draft.folder || localFolder() || text.folderDefault;
      set('.sw-intro-folder p', path);
      set('[data-stage="2"] .sw-intro-caption span', path);
      dialog.querySelectorAll('.sw-intro-orbit [data-icon]').forEach(item => {
        item.classList.toggle('is-picked', draft.purposes.includes(item.dataset.icon));
      });
      const save = find('.sw-intro-save');
      if (save) save.disabled = picking || (editor && (!name || !dirty()));
      const pick = find('.sw-intro-pick');
      if (pick) pick.disabled = picking || !bridge?.pickWorkdir || !bridge?.saveWorkdir;
      set('.sw-intro-state', !name ? text.required : dirty() ? text.dirty : text.saved);
    }

    function updatePreview() {
      const preview = find('.sw-intro-preview');
      if (!preview) return;
      const text = copy();
      if (editor && !draft.purposes.length) {
        preview.replaceChildren(emptyPreview(text));
        return;
      }
      preview.replaceChildren(node('b', '', text.suggested));
      if (!draft.purposes.length) preview.append(node('span', '', text.empty));
      for (const id of draft.purposes) {
        const i = purposes.indexOf(id);
        if (editor) {
          const item = node('details');
          const summary = node('summary');
          summary.append(node('span', '', text.starters[i]));
          decorateSuggestion(summary, id);
          item.append(summary, node('p', '', text.prompts[i]));
          preview.append(item);
        } else preview.append(node('span', 'sw-intro-sample', text.starters[i]));
      }
      if (editor) preview.append(node('p', '', text.promptHint));
    }

    function nameField(text) {
      const label = node('label', 'sw-intro-name');
      const caption = node('span', '', text.name);
      if (editor) caption.append(node('small', '', text.nicknameHint));
      const person = node('span', 'sw-intro-person');
      const avatar = node('span', 'sw-intro-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      const field = node('input');
      field.type = 'text';
      field.autocomplete = 'nickname';
      field.maxLength = 64;
      field.value = draft.name;
      field.addEventListener('input', () => { draft.name = field.value; refresh(); });
      person.append(avatar, field);
      label.append(caption, person);
      return label;
    }

    function sourceField(text) {
      return choices(text.source, sources, text.sources, () => [draft.source],
        id => { draft.source = draft.source === id ? '' : id; refresh(); });
    }

    function usesField(text) {
      const field = choices(text.uses, purposes, text.purposes, () => draft.purposes,
        id => { draft.purposes = toggle(draft.purposes, id); refresh(); updatePreview(); });
      if (editor) field.querySelector('legend').append(node('small', 'sw-intro-count'));
      return field;
    }

    function toolsField(text) {
      return choices(text.used, tools, text.tools, () => draft.tools,
        id => { draft.tools = toggle(draft.tools, id); refresh(); });
    }

    function deviceFields(body, text) {
      const folder = node('div', 'sw-intro-folder');
      const info = node('div', 'sw-intro-setting');
      info.append(node('b', '', text.folder), node('p'));
      folder.append(symbol('folder'), info, button(text.folderPick, 'sw-intro-pick', chooseFolder));
      const computer = node('div', 'sw-intro-computer');
      const note = node('div', 'sw-intro-setting');
      note.append(node('b', '', text.computer), node('p', '', text.computerInfo));
      computer.append(symbol('computer'), note);
      body.append(folder, computer);
    }

    function paint() {
      if (busy) return;
      const text = copy();
      const layout = node('div', 'sw-intro-layout');
      const form = node('div', 'sw-intro-form');
      const main = node('div', 'sw-intro-main');
      const heading = node('h1', '', pending ? text.dirty : editor ? text.edit : text.titles[step]);
      heading.id = 'soduworkFirstRunTitle';
      heading.tabIndex = -1;
      const actions = node('div', 'sw-intro-actions');
      const body = node('div', 'sw-intro-body');
      status = node('p', 'sw-intro-status');
      status.setAttribute('role', 'status');
      dialog.classList.toggle('is-editing', editor);
      dialog.classList.toggle('is-confirming', !!pending);
      if (pending) {
        main.append(heading);
        actions.append(button(text.keep, '', skip),
          button(text.discard, 'sw-intro-quiet', () => navigate(pending)),
          button(text.saveContinue, 'sw-btn-primary sw-intro-save', finish));
      } else if (editor) {
        const top = node('div', 'sw-intro-top');
        const close = button('×', 'sw-intro-quiet', skip);
        close.setAttribute('aria-label', text.cancel);
        top.append(brand(), button(text.home, 'sw-intro-quiet', () => leave('home')), close);
        layout.append(top);
        const preview = node('aside', 'sw-intro-live-panel');
        preview.append(scene(1, true, text), node('div', 'sw-intro-hello'), node('div', 'sw-intro-preview'));
        layout.append(preview);
        const head = node('div', 'sw-intro-editor-title');
        head.append(heading, button(text.replay, 'sw-intro-quiet', () => leave('replay')));
        main.append(head);
        body.append(nameField(text), usesField(text));
        deviceFields(body, text);
        const extra = node('details', 'sw-intro-extra');
        extra.open = expanded;
        extra.append(node('summary', '', text.extra), sourceField(text), toolsField(text),
          node('p', '', text.private));
        extra.addEventListener('toggle', () => { if (extra.isConnected) expanded = extra.open; });
        body.append(extra);
        const state = node('small', 'sw-intro-state');
        state.setAttribute('aria-live', 'polite');
        actions.append(state,
          button(text.cancel, 'sw-intro-quiet', () => navigate('editor')),
          button(text.save, 'sw-btn-primary sw-intro-save', finish));
      } else {
        layout.append(scene(step, false, text));
        const top = node('div', 'sw-intro-top');
        const progress = node('ol', 'sw-intro-steps');
        progress.setAttribute('aria-label', text.progress);
        text.steps.forEach((label, index) => {
          const item = node('li');
          if (index === step) item.setAttribute('aria-current', 'step');
          if (index < step) item.className = 'is-complete';
          item.append(node('span', '', index < step ? '✓' : String(index + 1)), node('b', '', label));
          progress.append(item);
        });
        top.append(progress, button(manual ? text.cancel : text.skip, 'sw-intro-quiet', skip));
        form.append(top);
        main.append(heading, node('p', '', text.hints[step]));
        if (step === 0) body.append(nameField(text), sourceField(text), node('p', '', text.private));
        if (step === 1) body.append(usesField(text), node('div', 'sw-intro-preview'), toolsField(text));
        if (step === 2) deviceFields(body, text);
        actions.append(node('small', '', '0' + (step + 1) + ' / 03'));
        if (step) actions.append(button(text.back, 'sw-intro-quiet', () => { if (!picking) { step--; paint(); } }));
        actions.append(step === 2 ? button(text.finish, 'sw-btn-primary sw-intro-save', finish) :
          button(text.next, 'sw-btn-primary', () => { step++; paint(); }));
      }
      if (!pending) main.append(body);
      form.append(main, status, actions);
      layout.append(form);
      dialog.replaceChildren(layout);
      refresh();
      updatePreview();
      if (dialog.open) heading.focus();
    }

    dialog.addEventListener('cancel', event => { event.preventDefault(); skip(); });
    paint();
    document.body.append(dialog);
    dialog.showModal();
    if (!manual) {
      autoOpened = true;
      if (previewRequested) markPreviewed();
    }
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
        decorateSuggestion(action, id);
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

  function markPreviewed() {
    try { global.sessionStorage.setItem(previewKey, '1'); } catch (_) { /* In-memory guard remains active. */ }
  }

  // Motion state is delivered after load and again on focus changes. Wait for both
  // authentication and workspace readiness, then consume the request once per window.
  global.soduWorkAPI?.onWorkspaceMotion?.(state => {
    if (!state.previewOnboarding || previewRequested) return;
    previewRequested = true;
    if (autoOpened) { markPreviewed(); return; }
    try { autoOpened = global.sessionStorage.getItem(previewKey) === '1'; } catch (_) {}
    startIfPending();
  });

  function startIfPending() {
    if (!workspaceReady || document.documentElement.classList.contains('soduwork-auth-pending')) return;
    // A queued auth refresh can run after sign-in but before the renderer reloads.
    // Leave the preview unconsumed for the authenticated document.
    if (global.ClientAuth?.isLoginReloadPending?.()) return;
    open();
  }

  global.addEventListener('soduwork-workspace-ready', () => {
    workspaceReady = true;
    startIfPending();
    const control = document.getElementById('firstRunEdit');
    if (control) control.textContent = copy().editButton;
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
    if (control) control.textContent = copy().editButton;
  });
  document.addEventListener('click', event => { if (event.target.closest?.('#firstRunEdit')) open(true); });

  global.SoduWorkFirstRun = Object.freeze({ mountStarter });
})(globalThis);
