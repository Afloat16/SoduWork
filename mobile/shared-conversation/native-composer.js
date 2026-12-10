(function (global) {
  'use strict';
  // Mobile presentation adapter. The existing composer still owns drafts,
  // permissions, selections and submission. Tokens identify controls in this
  // instance only; neither HTML nor executable callbacks cross into Flutter.
  const bridge = global.SoduWorkMobileBridge;
  const popupSelector = '.mobile-composer-catalog,#nchatMorePop,.nmodel-pop,.nchat-runtime-pop,.nchat-access-pop,.mobile-execution-menu,.nplugin-menu,.nmate-card,.wc-execution-pop';
  const controls = new Map(), tokens = new WeakMap();
  const thumbnails = new WeakMap();
  const attachmentTrays = new WeakMap();
  let serial = 0, version = 0, edit = 0, enabled = false, disposed = false;
  let root, input, observer, frame, retryTimer, last = '', inFlight = false, dirty = false;
  let composing = false, suppress = false, picking = false;
  let lastPhotoSet;
  let sentVoiceEdit = -1;
  let visibilityCache = null;
  // Hydrating an attachment repaints its DOM. Bind native actions to the
  // original File, not a transient button or an index that moves on deletion.
  const attachments = global.ConversationAttachments;
  if (attachments?.create && attachments.fileIdentity) {
    const create = attachments.create;
    attachments.create = function (options = {}) {
      const state = {controller:null, files:new Map()};
      const controller = create.call(this, {...options, onChange(files) {
        const current = new Set(files.map(attachments.fileIdentity));
        for (const file of state.files.keys()) if (!current.has(file)) state.files.delete(file);
        options.onChange?.(files);
      }});
      state.controller = controller;
      if (options.tray) attachmentTrays.set(options.tray, state);
      return controller;
    };
  }
  function attachmentToken(item, node, action) {
    const tray = item.parentElement, state = attachmentTrays.get(tray);
    const index = Number(item.querySelector('[data-catt-remove]')?.dataset.cattRemove);
    const file = state?.controller.files()[index];
    if (!file) return token(node);
    const identity = attachments.fileIdentity(file);
    let entry = state.files.get(identity);
    if (!entry) state.files.set(identity, entry = {});
    const id = entry[action] ||= String(++serial);
    controls.set(id, {attachmentAction:true, resolve() {
      if (!root.contains(tray) || attachmentTrays.get(tray) !== state || state.files.get(identity) !== entry) return null;
      const current = state.controller.files().findIndex(file => attachments.fileIdentity(file) === identity);
      if (current < 0) return null;
      const remove = tray.querySelector(`[data-catt-remove="${current}"]`);
      const card = remove?.closest('.catt-item');
      return action === 'remove' ? remove :
        card?.querySelector('.catt-openable[data-catt-open],[data-catt-restore]') ||
        (card?.matches('.catt-openable[data-catt-open]') ? card : null);
    }});
    return id;
  }
  function acceptedFiles(composer) {
    const state = attachmentTrays.get(composer.querySelector('#nchatAtts'));
    return state?.controller.files().map(file => attachments.fileIdentity(file)) || [];
  }
  function attachPickedFiles(composer, files) {
    const picker = composer.querySelector('#nchatFile');
    const previous = new Set(acceptedFiles(composer));
    picker.files = files;
    picker.dispatchEvent(new Event('change',{bubbles:true}));
    const accepted = acceptedFiles(composer);
    global.SoduWorkRecentPhotos?.remember(accepted.filter(file => !previous.has(file)));
  }
  const text = node => String(node?.textContent || '').replace(/\s+/g, ' ').trim();
  // Read visible copy, not textContent: hidden checks and decorative glyphs
  // otherwise become part of the accessible name in the native menu.
  function copy(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.textContent;
    if (!visible(node) || node.matches('svg,img,.sr-only,[aria-hidden=true]')) return '';
    return Array.from(node.childNodes).map(copy).join(' ').replace(/\s+/g, ' ').trim();
  }
  function token(node) {
    if (!tokens.has(node)) tokens.set(node, String(++serial));
    const id = tokens.get(node); controls.set(id, node); return id;
  }
  function visible(node, boundary = root) {
    if (!node?.isConnected) return false;
    if (visibilityCache?.has(node)) return visibilityCache.get(node);
    const inspected = [];
    let result = true;
    for (let item = node; item && item !== boundary?.parentElement; item = item.parentElement) {
      if (visibilityCache?.has(item)) {result = visibilityCache.get(item);break;}
      inspected.push(item);
      if (item.hidden || item.getAttribute?.('aria-hidden') === 'true') {result = false;break;}
      const style = global.getComputedStyle(item);
      if (style.display === 'none' || style.visibility === 'hidden') {result = false;break;}
    }
    // Each snapshot is synchronous. Cache ancestor results only for this
    // projection; action dispatch rechecks live styles after DOM changes.
    for (const item of inspected) visibilityCache?.set(item,result);
    return result;
  }
  function label(node) {
    return node.getAttribute('aria-label') || node.getAttribute('title') || text(node) ||
      (node.dataset.cattRemove !== undefined ? '移除附件' : '操作');
  }
  function button(node, slot) {
    if (!node || !visible(node)) return null;
    const heading = node.querySelector('.cp-runtime-head b,.nmodel-row-copy b,.cp-mtxt b,.mobile-target-copy strong,b,strong');
    const detail = node.querySelector('.nmodel-row-subtitle,.cp-runtime-mode,.mobile-target-copy small,.nplugin-option-copy > span,small,span > i');
    const title = copy(heading) || copy(node) || label(node);
    const subtitle = node.matches('[data-more-plugin]') ? '' : copy(detail), hint = node.getAttribute('title') || '';
    const brand = node.dataset.agentBrand || node.querySelector('[data-agent-brand]')?.dataset.agentBrand || node.dataset.runtime || node.dataset.sessionAgent || '';
    const registry = global.AgentBrand;
    const brandPath = brand && registry?.ICONS?.[registry.canonical(brand)];
    let icon = brand ? 'runtime' : '';
    if (node.matches('[data-model-name],[data-native-model],.mobile-model-option,[data-native-list]')) icon = 'model';
    if (node.matches('.mobile-target-choice,.mobile-execution-location-button')) {
      icon = node.dataset.runnerKind === 'cloud' ? 'cloud' : 'computer';
    }
    const icons = {nchatFilePick:'file',nchatGalleryPick:'photo',nchatCameraPick:'camera',nchatMoreGoal:'goal',nchatAbility:'capability',nchatPlugins:'plugin'};
    icon = icons[node.id] || icon;
    if (node.dataset.mobileHandoff) icon = node.dataset.mobileHandoff;
    if (node.matches('[data-more-plugin],.nplugin-item,.nplugin-option')) icon = 'plugin';
    if (node.matches('[data-effort-reset]')) icon = 'reset';
    if (node.matches('[data-native-back]')) icon = 'back';
    if (node.matches('[data-catt-remove],.nplugin-tag button')) icon = 'remove';
    return {kind: node.getAttribute('role') === 'switch' ? 'switch' : 'button', id: token(node), slot, label: label(node), title,
      ...(['model','location','runtime'].includes(slot) ? {displayLabel: text(node.querySelector(
        {model:':scope > span',location:'.mobile-location-label',runtime:'#nchatRuntimeName'}[slot]))} : {}),
      subtitle, hint: hint !== title && hint !== subtitle ? hint : '', icon, brand,
      ...(registry && brand ? {brandFile: brandPath?.split('/').pop() || ''} : {}),
      badge: copy(node.querySelector('.cp-runtime-version')), status: copy(node.querySelector('.cp-runtime-state')),
      busy: node.getAttribute('aria-busy') === 'true',
      text: text(node), disabled: node.disabled === true || node.getAttribute('aria-disabled') === 'true',
      selected: ['aria-selected','aria-checked','aria-pressed'].some(name => ['true','on'].includes(node.getAttribute(name))),
      stop: node.id === 'nchatSend' && (node.classList.contains('stop') || /停止|Stop/i.test(label(node)))};
  }
  function thumbnail(img, maxEdge = 96) {
    if (!img?.complete || !img.naturalWidth || !img.naturalHeight) return '';
    const source = img.currentSrc || img.src;
    // Only the attachment controller's local image bytes may cross the bridge.
    if (!/^(blob:|data:image\/(png|jpeg|gif|webp);base64,)/i.test(source)) return '';
    const cached = thumbnails.get(img);
    if (cached?.source === source) return cached.value;
    let value = '';
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      const encoded = canvas.toDataURL('image/png');
      if (encoded.length <= 65536) value = encoded;
    } catch (_) { /* Keep the image icon when a thumbnail cannot be decoded. */ }
    thumbnails.set(img, {source, value});
    return value;
  }
  function nodes(parent, budget = {left: 12000}) {
    const rows = [];
    for (const node of parent.childNodes) {
      if (--budget.left < 0) throw Error('操作选项过多，请缩小筛选范围');
      if (node.nodeType === 3) {
        const value = String(node.textContent || '').trim();
        if (value) rows.push({kind: 'text', text: value});
        continue;
      }
      if (node.nodeType !== 1 || !visible(node) || node.matches('svg,img,script,style,input[type=file],#nchatMoreGoal,#nchatAbility,#nchatScreenshot,[data-screenshot-hide],.wc-screenshot-row,.cp-more-title,.nmodel-header,.cp-runtime-heading,.mobile-model-head,[data-model-close]')) continue;
      if (node.matches('.catt-item')) {
        const remove = node.querySelector('[data-catt-remove]');
        const open = node.querySelector('.catt-openable[data-catt-open],[data-catt-restore]') ||
          (node.matches('.catt-openable[data-catt-open]') ? node : null);
        const img = node.querySelector('img');
        const removeAction = remove ? button(remove) : null;
        if (removeAction) removeAction.id = attachmentToken(node, remove, 'remove');
        rows.push({kind:'chip',attachment:true,id:open ? attachmentToken(node, open, 'open') : token(node),
          title:remove?.dataset.cattName || copy(node.querySelector('.catt-copy b')) || '附件',
          subtitle:copy(node.querySelector('.catt-copy small')),icon:img ? 'photo' : 'file',
          thumbnail:thumbnail(img),editable:Boolean(open),
          children:removeAction ? [removeAction] : []});
        continue;
      }
      if (node.matches('.nplugin-chip')) {
        const name = copy(node.querySelector(':scope > span,:scope > b')) || label(node);
        const remove = node.querySelector('button');
        rows.push({kind:'chip',id:token(node),title:name,railChoice:true,
          icon:node.dataset.kind === 'action' ? (/自动化/.test(name) ? 'automation' : 'requirement') : 'plugin',
          editable:node.getAttribute('role') === 'button',
          children:remove ? [{...button(remove),icon:'remove'}] : []});
        continue;
      }
      if (node.matches('.nmodel-thinking,.cp-thinking')) {
        const toggle = node.querySelector('[role=switch]'), row = button(toggle);
        if (row) rows.push({...row, title:copy(node.querySelector('b')) || '思考模式',
          subtitle:text(node.querySelector('[data-thinking-label],.cp-thinking-copy i')),
          hint:text(node.querySelector('[data-thinking-hint],.cp-thinking-copy small')), icon:'thinking'});
        continue;
      }
      if (node.matches('.cp-runtime-group')) {rows.push({kind:'heading',text:copy(node)});continue;}
      if (node.matches('button,[role=button],a[href]')) {
        rows.push(button(node));
        // Parameterised plugin chips have an outer "edit parameters" action
        // and an independent remove button. Do not swallow the nested action.
        if (node.tagName !== 'BUTTON') {
          rows.push(...Array.from(node.querySelectorAll('button')).map(child => button(child)).filter(Boolean));
        }
      } else if (node.matches('input,textarea,select')) {
        // The main editor is rendered separately and remains the sole editor.
        if (node === input || ['hidden', 'file'].includes(node.type)) continue;
        const kind = node.tagName === 'SELECT' ? 'select' : node.type === 'range' ? 'range' : ['checkbox','radio'].includes(node.type) ? 'check' : 'field';
        rows.push({kind, id: token(node), label: node.getAttribute('aria-label') || node.placeholder || node.labels?.[0]?.textContent || '',
          value: node.value, checked: node.checked === true, disabled: node.disabled === true, readOnly: node.readOnly === true,
          multiline: node.tagName === 'TEXTAREA', secret: node.type === 'password',
          search: node.type === 'search', min:Number(node.min) || 0,max:Number(node.max) || 0,step:Number(node.step) || 1,
          valueLabel:node.getAttribute('aria-valuetext') || '',
          options: kind === 'select' ? Array.from(node.options).map(o => ({value:o.value,label:o.textContent,disabled:o.disabled})) : []});
      } else {
        const children = nodes(node, budget);
        if (node.matches('[data-catt-open]')) children.unshift(button(node));
        if (children.length) rows.push({kind:'group', id:token(node), children});
      }
    }
    return rows.filter(Boolean);
  }
  function panel(node) {
    if (node.matches('.mobile-composer-catalog')) {
      const group = node.dataset.catalogGroup;
      const search = node.querySelector('.mobile-catalog-search');
      return {id:token(node),kind:'catalog',group,label:label(node),busy:node.getAttribute('aria-busy') === 'true',
        ...(search && visible(search) ? {searchId:token(search)} : {}),
        nodes:Array.from(node.querySelectorAll('[data-catalog-slot],[data-catalog-message]')).filter(row => visible(row)).map(row => {
          const slot = row.dataset.catalogSlot;
          if (!slot) return {kind:'text',text:copy(row)};
          const artwork = thumbnail(row.querySelector('.mobile-catalog-artwork'),40);
          const visual = slot === 'item' && ['skill','plugin','project'].includes(group)
            ? global.SoduWorkComposerArt?.appearance(group,row.dataset.catalogId,copy(row.querySelector('strong'))) : {};
          return {...button(row,slot),icon:slot === 'item' ? group : slot,...visual,...(artwork ? {thumbnail:artwork} : {})};
        })};
    }
    const kind = node.matches('#nchatMorePop') ? 'more' : node.matches('.nmodel-pop') ? 'model' :
      node.matches('.nchat-runtime-pop') ? 'runtime' : node.matches('.mobile-execution-menu') ? 'location' : 'suggestions';
    const header = node.querySelector('.nmodel-heading b,.cp-runtime-heading b,.mobile-model-head b,.cp-more-title');
    const pluginList = node.hasAttribute('data-mobile-plugin-list');
    return {id:token(node),kind,label:pluginList ?
      (global.SoduWorkI18n?.getLocale?.() === 'en-US' ? 'Use a plugin' : '使用插件') :
      copy(header) || node.getAttribute('aria-label') || '选择',
      subtitle:copy(node.querySelector('.nmodel-heading span,.cp-runtime-heading em')),
      back:button(node.querySelector('[data-native-back]')),
      busy:node.getAttribute('aria-busy') === 'true',nodes:nodes(node)};
  }
  function snapshot() {
    visibilityCache = new WeakMap();
    controls.clear();
    const toolbar = [
      ['more','#nchatMore'], ['location','.mobile-execution-location-button'],
      ['model','#nchatModel > button'],
      ['runtime','#nchatRuntime'], ['voice','#nchatMic'], ['send','#nchatSend'],
    ].map(([slot, selector]) => button(document.querySelector(selector), slot)).filter(Boolean);
    const panels = Array.from(document.querySelectorAll(popupSelector)).filter(node =>
      visible(node) && !node.parentElement?.closest(popupSelector));
    const chips = Array.from(root.querySelectorAll('#nchatAtts,.nplugin-strip'))
      .filter(node => visible(node)).flatMap(node => nodes(node));
    const send = toolbar.find(row => row.slot === 'send');
    const catalog = root.closest('.nchat')?.dataset;
    const modelBlockReason = catalog?.modelCatalogBlocked === 'true' && catalog.modelCatalogReason && send?.disabled &&
      !send.busy && !send.stop && !root.querySelector('#nchatSend')?.hasAttribute('data-mobile-send-blocked')
      ? send.label : '';
    const actions = global.SoduWorkComposerQuickActions?.forRoot(root);
    const quickActions = actions?.list() || [];
    const selected = new Map((actions?.selections?.() || []).map(item => [item.row.id,item.chip]));
    for (const item of quickActions) {
      const chip = selected.get(item.id);
      const image = chip && thumbnail(chip.querySelector('img'),40);
      if (image) item.thumbnail = image;
    }
    const railOwnsChips = quickActions.some(item => item.slot === 'picked');
    const value = {version: ++version, edit, text: input.value,
      selectionStart:input.selectionStart, selectionEnd:input.selectionEnd,
      placeholder: input.placeholder, disabled: input.disabled === true,
      notice: global.SoduWorkMobilePersonalConversation ? '电脑接力会话：模型、底座和附件请在原电脑调整' : '',
      ...(actions ? {quickActions,inputChips:railOwnsChips ? chips.filter(chip => !chip.railChoice) : chips,attachmentActions:actions.attachments(),
        hasSendableSelection:!send?.disabled && (Number(catalog?.annotationCount) > 0 ||
          Number(catalog?.skillCount) > 0 || chips.some(chip => chip.kind === 'chip'))} : {}),
      modelBlockReason, toolbar, chips, panels: panels.map(panel)};
    visibilityCache = null;
    return value;
  }
  function schedule() {
    dirty = true;
    if (!enabled || disposed || frame || inFlight || suppress) return;
    frame = global.requestAnimationFrame(publish);
  }
  async function publish() {
    frame = null;
    if (!enabled || disposed || !dirty) return;
    dirty = false;
    try {
      const value = snapshot();
      const photos = global.SoduWorkComposerQuickActions?.forRoot(root).recentPhotos?.() || [];
      const photoSet = JSON.stringify(photos.map(photo => photo.id));
      value.recentPhotoSet = photoSet;
      const signature = JSON.stringify({...value,version:0});
      if (signature === last) return;
      last = signature; inFlight = true;
      // Thumbnails change only on photo or permission changes. Typing a
      // message must not repeatedly transfer the image bytes to Flutter.
      if (lastPhotoSet !== photoSet) value.recentPhotos = photos;
      await bridge.call('composerView', value);
      lastPhotoSet = photoSet;
    } catch (error) {
      visibilityCache = null;last = ''; global.petSay?.(error.message);
      if (!disposed && !retryTimer) retryTimer = setTimeout(() => {retryTimer=null;schedule();},1000);
    }
    finally { inFlight = false; if (dirty) schedule(); }
  }
  function updateEditor(command) {
    if (!Number.isSafeInteger(command.edit) || typeof command.text !== 'string' || command.text.length > 200000) throw Error('输入内容超出支持范围，请缩短后重试');
    if (command.edit < edit) return;
    edit = command.edit; suppress = true;
    try {
      if (command.composing && !composing) input.dispatchEvent(new CompositionEvent('compositionstart'));
      const changed = input.value !== command.text;
      input.value = command.text;
      const start = Math.max(0, Math.min(input.value.length, Number(command.start) || 0));
      const end = Math.max(start, Math.min(input.value.length, Number(command.end) || start));
      input.setSelectionRange(start, end);
      const wasComposing = composing; composing = command.composing === true;
      // Focus/selection changes are not edits. Replaying an input event here
      // replaces menu nodes just before their native action token is clicked.
      if (changed || wasComposing !== composing) input.dispatchEvent(new InputEvent('input', {bubbles:true,isComposing:composing,inputType:'insertText'}));
      if (wasComposing && !composing) input.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}));
    } finally { suppress = false; schedule(); }
  }
  async function pickFiles(source = 'files', valid = () => true) {
    if (picking) return;
    picking = true;
    try {
      const result = await bridge.call('composerFiles', {source});
      if (!disposed && valid() && result?.files?.length) await command({event:'composer-command',action:'files',files:result.files});
    } catch (error) {if(!disposed)global.petSay?.(error.message);}
    finally {picking=false;}
  }
  async function command(message) {
    if (!enabled || disposed || message.event !== 'composer-command') return;
    let failure;
    try {
      if (message.action === 'edit') updateEditor(message);
      else if (message.action === 'send-voice') {
        if (sentVoiceEdit === edit) return;
        const send = root.querySelector('#nchatSend');
        const action = button(send, 'send');
        if (typeof message.value !== 'string' || !message.value.trim() ||
            input.value !== message.value || composing || input.disabled || input.readOnly ||
            !action || action.disabled || action.stop || action.busy) {
          throw Error('会话状态已变化，请确认输入框中的文字后发送。');
        }
        sentVoiceEdit = edit;
        send.click();
      } else if (message.action === 'attachment-home') {
        global.SoduWorkComposerQuickActions?.forRoot(root).resetAttachments();
      } else if (message.action === 'quick') {
        const actions = global.SoduWorkComposerQuickActions?.forRoot(root);
        const item = actions && [...actions.list(), ...actions.attachments(), ...(actions.recentPhotos?.() || [])]
          .find(row => row.id === message.id && !row.disabled);
        if (!item) throw Error('操作已变化，请重新选择');
        // The OS picker and navigation can outlive the bridge acknowledgement.
        void actions.activate(item.id).catch(error => { if (!disposed) global.petSay?.(error.message); });
      } else if (message.action === 'close') {
        global.SoduWorkComposerQuickActions?.forRoot(root).close();
        // Slash mentions listen on the editor, then other pickers
        // listen on the document. Start at the editor as a hardware Escape does.
        input.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true,cancelable:true}));
        document.body.dispatchEvent(new MouseEvent('click', {bubbles:true}));
      } else if (message.action === 'files') {
        if (input.disabled) throw Error('此对话暂不能添加附件');
        if (message.actionId && !global.SoduWorkComposerQuickActions?.forRoot(root).attachments()
          .some(row => row.id === message.actionId && !row.disabled)) throw Error('会话已变化，请重新选择文件。');
        if (!Array.isArray(message.files) || message.files.length > 20) throw Error('附件数量不正确');
        // Bound the whole batch before allocating decoded bytes. The Flutter
        // picker also checks sizes; this boundary must validate its own input.
        let encodedSize = 0;
        for (const file of message.files) {
          if (typeof file?.data !== 'string' || typeof file.name !== 'string' ||
              !file.data.length || file.name.length > 1024) throw Error('附件内容不正确');
          encodedSize += file.data.length;
        }
        if (encodedSize > 120 * 1024 * 1024 + 80) throw Error('附件合计不能超过90MB');
        const transfer = new DataTransfer();
        let total = 0;
        for (const file of message.files) {
          const binary = atob(file.data);
          total += binary.length;
          if (!binary.length || total > 90 * 1024 * 1024) throw Error('附件合计不能超过90MB');
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          transfer.items.add(new File([bytes], file.name, {type:file.type || 'application/octet-stream'}));
        }
        attachPickedFiles(root,transfer.files);
      } else {
        const control = controls.get(message.id);
        const node = control?.attachmentAction ? control.resolve() : control;
        if (!node || !visible(node) || node.disabled || node.getAttribute('aria-disabled') === 'true') throw Error('操作已变化，请重新选择');
        if (message.action === 'value' && node.matches('input,textarea,select') && node !== input && !node.readOnly) {
          node.value = String(message.value || '');
          node.dispatchEvent(new Event('input', {bubbles:true}));
          node.dispatchEvent(new Event('change', {bubbles:true}));
        } else if (message.action === 'click') {
          if (node.id === 'nchatSend' && composing && !node.classList.contains('stop')) throw Error('请先完成当前文字输入');
          if (['nchatFilePick','nchatGalleryPick','nchatCameraPick'].includes(node.id)) {
            document.body.dispatchEvent(new MouseEvent('click', {bubbles:true}));
            void pickFiles(({nchatGalleryPick:'gallery',nchatCameraPick:'camera'})[node.id] || 'files');
          } else node.click();
        }
      }
    } catch (error) {failure=error.message;global.petSay?.(failure);}
    finally {
      schedule();
      if(typeof message.commandId === 'string' && !disposed) {
        void bridge.call('composerAck',{commandId:message.commandId,...(failure?{error:failure}:{})}).catch(()=>{});
      }
    }
  }
  function mobileAttachments() {
    const file = root.querySelector('#nchatFilePick');
    if (!file) return;
    for (const [id, title, detail] of [['nchatGalleryPick','照片','从相册选择图片'],['nchatCameraPick','拍照','拍摄后添加到对话']]) {
      const choice = document.createElement('button');
      choice.type = 'button'; choice.id = id; choice.className = 'wc-more-row';
      const content = document.createElement('span'), name = document.createElement('b'), hint = document.createElement('i');
      name.textContent = title; hint.textContent = detail; content.append(name,hint); choice.append(content);
      file.before(choice);
    }
  }
  function start() {
    if (enabled || disposed) return;
    root = document.querySelector('.nbox.work-composer');
    input = root?.querySelector('#nchatInput');
    if (!input) throw Error('输入组件尚未就绪');
    enabled = true;
    mobileAttachments();
    // Avoid exposing a second offscreen editor to screen readers. Inert does
    // not alter programmatic handlers, unlike disabling the backing controls.
    root.inert = true;
    document.documentElement.dataset.nativeComposer = 'true';
    // Observe only the composer, never the streaming message list.
    observer = new MutationObserver(schedule);
    observer.observe(root.parentElement, {subtree:true,childList:true,characterData:true,attributes:true,
      attributeFilter:['hidden','disabled','class','title','aria-label','aria-checked','aria-selected','aria-pressed','aria-busy','aria-valuetext','placeholder','src','data-mobile-send-blocked']});
    const chat = root.closest('.nchat');
    if (chat) observer.observe(chat, {attributes:true,attributeFilter:['data-model-catalog-blocked','data-model-catalog-reason']});
    const property = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value');
    Object.defineProperty(input,'value',{configurable:true,get(){return property.get.call(this);},set(value){property.set.call(this,value);schedule();}});
    input.inputMode = 'none';
    input.focus = () => {if (!suppress) void bridge.call('composerFocus',{}).catch(() => {});};
    input.addEventListener('input',schedule); input.addEventListener('change',schedule);
    root.addEventListener('load', schedule, true);
    global.addEventListener('soduwork:recent-photos',schedule);
    global.addEventListener('soduwork:attachment-sources',schedule);
    global.addEventListener('soduwork-composer-project-changed',schedule);
    document.addEventListener('selectionchange',schedule);
    schedule();
  }
  const off = bridge.listen(command);
  global.addEventListener('pagehide', () => {disposed=true;observer?.disconnect();off();controls.clear();
    global.removeEventListener('soduwork:recent-photos',schedule);
    global.removeEventListener('soduwork:attachment-sources',schedule);
    global.removeEventListener('soduwork-composer-project-changed',schedule);
    clearTimeout(retryTimer);
    if(frame)global.cancelAnimationFrame(frame);root?.removeEventListener('load',schedule,true);document.removeEventListener('selectionchange',schedule);}, {once:true});
  global.SoduWorkNativeComposer = {start, active:() => enabled && !disposed, pickFiles,acceptedFiles,attachPickedFiles};
})(window);
