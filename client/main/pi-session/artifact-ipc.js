'use strict';
// Session-scoped artifact and attachment access, shared by every runtime.
const path = require('path');
const fs = require('fs');
const attachments = require('./attachments');
const cacheAccess = require('./task-attachment-access.cjs');
const attachmentContract = require('./attachment-contract');
const inputAttachments = require('../conversation/presented-input-attachments.cjs');
const { expandMacSystemAlias } = require('../conversation/directory-identity.cjs');
const artifactRuntime = require('../conversation/artifact-runtime');
const deliveryContract = require('../conversation/delivery-contract');
const { root: deliveryRoot } = require('../conversation/delivery-workspace.cjs');
const shareArchive = require('../conversation/zip-archive');
const mateMessageIpc = require('./mate-message-ipc');
const { readOutputText } = require('./read-output-text.cjs');
const { shell, nativeImage, dialog } = require('electron');
const imageClipboard = require('../conversation/image-clipboard');

// Project source files stay editable. Generated drafts are accessible only
// through the owning conversation, including when a project uses symlinks.
function outputRoot(handle, target) {
  const own = deliveryRoot(handle.cwd, handle.deliveryWorkspace);
  if (!handle.deliveryWorkspace) return own;
  const file = fs.realpathSync.native(target);
  const relative = path.relative(handle.deliveryWorkspace.projectRoot, file);
  return relative.split(path.sep)[0]?.toLowerCase() === '.soduwork-drafts' ? own : handle.cwd;
}

function inputError(error) {
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return '本机附件文件已不存在，请重新添加原文件';
  if (error?.syscall) return '本机附件暂时无法读取，请检查文件权限';
  return String(error?.message || error);
}

const runnerArchivePath = path.join('runner', 'data', 'local-runs');
async function runnerArchiveProfile(profile, physicalProfile, target) {
  const known = [profile, physicalProfile].find(base => base && attachments.inside(path.join(base, runnerArchivePath), target));
  if (known || !physicalProfile) return known;
  if (process.platform === 'darwin' && physicalProfile.startsWith('/private/')) {
    const alias = physicalProfile.slice('/private'.length);
    if (attachments.inside(path.join(alias, runnerArchivePath), target) &&
        expandMacSystemAlias(alias) === physicalProfile) return alias;
  }
  if (process.platform !== 'win32') return;
  // A historical path can use DOS short names even if today's profile does not.
  // Only examine a matching archive on the same volume with plausible alias components.
  const root = path.parse(physicalProfile).root;
  if (path.relative(root, path.parse(target).root)) return;
  const actual = path.relative(root, physicalProfile).split(path.sep);
  const parts = path.relative(root, target).split(path.sep);
  if (!actual.every((name, i) => parts[i]?.toLowerCase() === name.toLowerCase() ||
    /^[^~.\s]{1,6}~\d+(?:\.[^.\s]{1,3})?$/.test(parts[i] || ''))) return;
  const candidate = path.join(root, ...parts.slice(0, actual.length));
  if (!attachments.inside(path.join(candidate, runnerArchivePath), target)) return;
  const resolved = await fs.promises.realpath(candidate).catch(() => '');
  if (resolved && !path.relative(physicalProfile, resolved)) return candidate;
}

function install({ app, ipcMain, BrowserWindow, session, workDir, resolveSession = async handle => handle,
  revealInput = target => shell.showItemInFolder(target) }) {
  ipcMain.handle('pi-session-skill-failure-context', require('./skill-failure-context.cjs').handler({ session, BrowserWindow }));
  async function outputAccess(ref, target) {
    const original = session.get(ref);
    if (!original) throw Error('会话不在了');
    const handle = await resolveSession(original);
    const access = await cacheAccess.authorize(app, original, ref, target);
    if (!access && !require('./outputs').inside(outputRoot(handle, target), target)) throw Error('这个文件不在这条对话的工作目录里');
    return { handle, access };
  }
  require('./tool-detail-ipc').install({ ipcMain, session, BrowserWindow });
  require('../conversation/delivery-package-ipc').install({ ipcMain, session, BrowserWindow, dialog, resolveSession });
  function assertInputPage(event, ref, handle) {
    if (!handle || session.get(ref) !== handle || handle.detached || handle.attachedWindow?.isDestroyed?.() ||
        event.sender?.isDestroyed?.() || !event.sender?.mainFrame ||
        event.senderFrame !== event.sender.mainFrame || handle.attachedWindow?.webContents !== event.sender)
      throw Error('会话已变化，请重新打开附件');
  }

  ipcMain.handle('pi-session-connector-draft', async (event, ref, target, revision) => {
    try {
      const request = inputRequest(event, ref);
      const result = await require('../conversation/connector-draft.cjs').read(session, ref, target, revision);
      request.assertActive();
      if (result) return result;
    } catch { /* Do not expose file paths, credentials or parser errors. */ }
    return { ok: false };
  });

  function inputRequest(event, ref) {
    const handle = session.get(ref);
    if (!handle) throw Error('会话不在了');
    assertInputPage(event, ref, handle);
    const auth = require('../device-auth');
    // Reauthentication can make the same handle readable again. Keep the lifetime
    // observed at the click, before resolving paths or opening a file descriptor.
    const signal = auth.lifetimeSignal(handle.usageIdentity || auth.identity(app));
    const assertActive = () => {
      if (signal?.aborted) throw Error('账号或服务已变化，请重新打开附件');
      assertInputPage(event, ref, handle);
    };
    return { handle, ref, signal, assertActive };
  }

  function recordedInput(handle, token, size) {
    return typeof handle.hasPresentedInputAttachment === 'function'
      ? handle.hasPresentedInputAttachment(token, size)
      : inputAttachments.contains(handle.snapshot?.().messages || [], token, size);
  }

  async function _attachmentTarget(handle, ref, token, document = false) {
    const source = attachmentContract.previewPath(token);
    if (!source || !handle) return '';
    const requireRecord = document || handle.localReplica || handle.requirementPreview;
    if (requireRecord && !recordedInput(handle, token)) return '';
    const workspaceRoot = workDir(app), temp = path.join(workspaceRoot, 'temp');
    const canonicalRoot = await fs.promises.realpath(workspaceRoot).catch(() => '');
    const realTemp = canonicalRoot && path.join(canonicalRoot, 'temp');
    const stagingRef = target => {
      for (const base of [temp, realTemp].filter(Boolean)) {
        const parts = path.relative(base, target).split(path.sep);
        if (parts.length === 3 && /^[a-z0-9_-]{1,160}$/i.test(parts[0]) && parts[1] === '.soduwork-inputs') return parts[0];
      }
      return '';
    };
    let cwd = handle.cwd;
    if (handle.localReplica) {
      if (!handle.resolveInputDirectory) return '';
      // A relative input was encoded against the original cwd, never the reopened view's ref.
      if (!path.isAbsolute(source)) cwd = await handle.resolveInputDirectory('');
    } else if (!cwd && handle.requirementPreview?.cwd) {
      const workspaces = require('../conversation/workspace-binding.cjs');
      const binding = workspaces.read(app, handle.sessionId);
      if (binding && workspaces.at(binding, handle.requirementPreview.cwd)) cwd = handle.requirementPreview.cwd;
    } else if (!cwd && !handle.requirementPreview) return '';
    const target = path.isAbsolute(source) ? path.resolve(source) : cwd && path.resolve(cwd, source);
    if (!target) return '';
    // Runner retains its own copy after dispatch. Never treat a path in a
    // message as permission to browse the Runner directory or another run.
    const profile = app.getPath?.('userData');
    const physicalProfile = profile && await fs.promises.realpath(profile).catch(() => '');
    const recordedProfile = await runnerArchiveProfile(profile, physicalProfile, target);
    if (recordedProfile) {
      const parts = path.relative(path.join(recordedProfile, runnerArchivePath), target).split(path.sep);
      if (parts.length !== 3 || !/^[\w-]+$/.test(parts[0]) || parts[1] !== 'inputs' ||
          !parts[2] || parts[2].includes(':') || !recordedInput(handle, token)) return '';
      const owns = handle.localReplica ? await handle.ownsRunnerInputs?.(parts[0]) :
        inputAttachments.ownsRunnerInputs(app, handle.historyRow?.(), parts[0]);
      if (!owns || !physicalProfile) return '';
      const { assertNoLinks } = require('../plugin-resources');
      assertNoLinks(profile, path.join(profile, runnerArchivePath, ...parts));
      assertNoLinks(recordedProfile, target);
      const realTarget = await fs.promises.realpath(target);
      const expected = path.join(physicalProfile, runnerArchivePath, ...parts);
      return path.relative(expected, realTarget) ? '' : realTarget;
    }
    const originalRef = stagingRef(target);
    if (originalRef) {
      if (handle.localReplica) {
        await handle.resolveInputDirectory(originalRef, path.basename(target));
      } else if (originalRef !== ref) {
        if (!recordedInput(handle, token)) return '';
        if (document && !require('./paired-history-inputs.cjs').ownsStagingRef({ app, ref: originalRef, filename: path.basename(target),
          row: { ...handle.historyRow?.(), id: handle.sessionId, adapterId: handle.adapterId } })) return '';
      }
      const realTarget = await fs.promises.realpath(target);
      const expected = path.join(realTemp, originalRef, '.soduwork-inputs', path.basename(target));
      return !path.relative(expected, realTarget) ? realTarget : '';
    }
    // Older live image callers also preview workspace images. A passive archive
    // or a document action only gets a grant for a staged, session-owned input.
    if (document || handle.localReplica || !cwd || !attachments.inside(cwd, target)) return '';
    const [realRoot, realTarget] = await Promise.all([fs.promises.realpath(cwd), fs.promises.realpath(target)]);
    if (physicalProfile && attachments.inside(path.join(physicalProfile, runnerArchivePath), realTarget)) return '';
    return attachments.inside(realRoot, realTarget) ? realTarget : '';
  }

  async function _attachmentImage({ handle, ref, assertActive }, token) {
    const target = await _attachmentTarget(handle, ref, token);
    if (!target) throw new Error('这张图片不属于当前会话');
    const result = await attachments.readImage(target, size => !handle.localReplica && !handle.requirementPreview || recordedInput(handle, token, size));
    if (handle.localReplica) {
      if (await _attachmentTarget(handle, ref, token) !== target) throw Error('附件已变化，请重新打开');
    }
    assertActive();
    return result;
  }

  async function replyFiles(event, ref, token, opened) {
    if (!require('../access-control/preferences').isTrusted(event)) throw Error('请在会话中打开文件');
    const request = inputRequest(event, ref);
    if (opened && request.handle !== opened.original) throw Error('会话已变化，请重新打开附件');
    const handle = opened ? opened.handle : await resolveSession(request.handle);
    const result = await artifactRuntime.replyFiles(handle, token);
    request.assertActive();
    return { result, assertActive: request.assertActive };
  }
  ipcMain.handle('pi-session-read-reply-file', async (event, ref, token) => {
    try {
      if (typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)) {
        const { result: file } = await replyFiles(event, ref, token);
        if (typeof file?.text === 'string') return { ok: true, ...file };
      }
    } catch { /* Never expose archive paths or ownership details. */ }
    return { ok: false };
  });
  ipcMain.handle('pi-session-outputs', async (event, ref, options) => {
    const original = session.get(ref);
    if (!original) return { ok: false, reason: '会话不在了' };
    try {
      const handle = await resolveSession(original);
      const listedManifestRevision = options?.handoff === true && !handle.historyArtifacts && handle.cwd
        ? deliveryContract.handoffManifestRevision(deliveryContract.readManifest(deliveryRoot(handle.cwd, handle.deliveryWorkspace)))
        : undefined;
      // The history gallery and reply links share a resolved reader. Overlap
      // both reads, then recheck the window after the last authorization.
      const withLinks = options?.replyFiles === true;
      const reader = withLinks && handle.historyArtifacts;
      const historyFirst = Boolean(reader && options?.historyFirst === true && !options?.handoff);
      const inventory = artifactRuntime.viewSnapshotAsync(handle, { historyFirst });
      const pendingLinks = reader
        ? replyFiles(event, ref, undefined, { original, handle }).catch(() => null) : null;
      const { got, delivery, items, pendingPackages } = await inventory;
      const index = withLinks ? await (pendingLinks || replyFiles(event, ref).catch(() => null)) : null;
      const links = withLinks ? { replyFiles: index ? index.result : [] } : {};
      if (reader && reader !== handle.historyArtifacts) throw Error('会话已变化，请重新打开成果');
      if (handle.historyArtifacts) {
        // Until the worker has identified the packages, hide both their
        // manifests and loose pages, including copies from previous turns.
        const packages = require('../conversation/device-history-plugins.cjs');
        const ordinary = item => !item.pluginDraft && !item.matePlugin && !item.pluginRelativePath &&
          !require('./plugin-draft-candidates').SKILL_ARCHIVE.test(item.relative) &&
          !packages.candidate(item.relative) && !packages.resource(item.relative);
        const artifacts = artifactRuntime.decorate(ref, { items: pendingPackages ? items.filter(ordinary) : items }, handle);
        const primary = new Set(delivery.items.map(item => item.artifactId));
        const deliverables = artifacts.filter(item => primary.has(item.artifactId));
        await handle.historyArtifacts.authorize();
        if (reader) index?.assertActive();
        const missing = options?.handoff === true ? handle.historyArtifacts.missingOutputs?.(items) : undefined;
        return { ok: true, files: [], deliverables, artifacts, ...links, ...(pendingPackages ? { pendingPackages: true } : {}),
          ...(missing?.length ? { missing } : {}), delivery: { ...delivery, items: deliverables }, truncated: false };
      }
      const artifacts = await artifactRuntime.decorateForSharing(ref, { items }, handle);
      return { ok: true, files: got.files || [], deliverables: delivery.items || [], artifacts, delivery, ...links,
        ...(listedManifestRevision && { listedManifestRevision }),
        cloudOutputs: got.cloudOutputs, truncated: Boolean(got.truncated) };
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });

  ipcMain.handle('mate-message-prepare-output', async (event, ref, id, expected) => {
    try {
      if (!require('../access-control/preferences').isTrusted(event)) throw Error('请在 SoduWork 会话中操作成果');
      const request = inputRequest(event, ref);
      const handle = await resolveSession(request.handle);
      request.assertActive();
      const { cwd, sessionId, deliveryOwner } = handle;
      const result = await require('../conversation/mate-output.cjs').prepare(handle, id, expected, app);
      const current = await resolveSession(request.handle);
      request.assertActive();
      if (current.cwd !== cwd || current.sessionId !== sessionId || current.deliveryOwner !== deliveryOwner)
        throw Error('账号或会话已变化，请重新打开成果');
      return result;
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });
  ipcMain.handle('mate-message-pick-folder', mateMessageIpc.createPickFolderHandler({ BrowserWindow, dialog, shareArchive }));
  ipcMain.handle('pi-session-artifact-action', async (event, ref, artifactId, action) => {
    const s = session.get(ref);
    if (!s) return { ok: false, reason: '会话不在了' };
    try {
      return await artifactRuntime.action(await resolveSession(s), ref, artifactId, action, { shell, nativeImage });
    } catch (error) {
      if (action === 'image' && ['EBUSY', 'EAGAIN', 'ETIMEDOUT'].includes(error?.code))
        return { ok: false, code: 'IMAGE_PREVIEW_TEMPORARY', reason: error.message };
      return { ok: false, reason: String((error && error.message) || error),
        ...(error?.code === 'ARTIFACT_SOURCE_CHANGED' ? { code: error.code } : {}) };
    }
  });

  ipcMain.handle('pi-session-open-input-attachment', async (event, ref, token) => {
    let file;
    try {
      const request = inputRequest(event, ref);
      const { handle, signal } = request;
      const assertActive = () => {
        request.assertActive();
        if (handle.localReplica && !recordedInput(handle, token)) throw Error('会话已变化，请重新打开附件');
      };
      const target = await _attachmentTarget(handle, ref, token, true);
      if (!target) throw Error('这份附件不属于当前会话或已无法核验');
      const opened = await attachments.openInput(target, size => recordedInput(handle, token, size));
      file = opened.file;
      const verifySource = async () => {
        if (handle.localReplica && await _attachmentTarget(handle, ref, token, true) !== target)
          throw Error('附件已变化，请重新打开');
        await opened.verify();
        assertActive();
      };
      assertActive();
      if (!require('../../core/input-attachment-types.js').isDocument(target)) {
        await verifySource();
        assertActive();
        revealInput(target);
        return { ok: true, revealed: true };
      }
      return await require('../attachment-files').previewLocalDocument(event, path.basename(target), file, opened.stat, assertActive,
        { verifySource, owner: handle, signal });
    } catch (error) {
      return { ok: false, reason: inputError(error) };
    } finally { await file?.close(); }
  });

  /*
   * Load input images on demand through opaque references and revalidate session boundaries
   * on every read. Limit thumbnails to 192px to avoid repeated large IPC transfers.
   */
  ipcMain.handle('pi-session-attachment-image', async (event, ref, token, mode) => {
    try {
      const request = inputRequest(event, ref);
      const image = await _attachmentImage(request, token);
      request.assertActive();
      if (mode === 'thumbnail') {
        const source = nativeImage.createFromBuffer(image.data);
        if (source.isEmpty()) return { ok: false, reason: '图片内容无法识别' };
        const { width, height } = source.getSize();
        const scale = Math.min(1, 192 / Math.max(width, height));
        const thumb = (scale === 1 ? source : source.resize({
          width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good',
        })).toPNG();
        return { ok: true, mimeType: 'image/png', size: image.size, data: thumb.toString('base64') };
      }
      return { ok: true, mimeType: image.mimeType, size: image.size, data: image.data.toString('base64'),
        ...(image.sourceSha256 ? { sourceSha256: image.sourceSha256 } : {}) };
    } catch (error) {
      return { ok: false, reason: inputError(error) };
    }
  });

  // Unsaved composer images have no session reference yet. Only write bounded,
  // decoded PNG bytes supplied by the trusted desktop UI; never read a path.
  ipcMain.handle('conversation-copy-image', async (event, pngData) => {
    try {
      await imageClipboard.writePng(pngData);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) };
    }
  });

  ipcMain.handle('pi-session-copy-attachment-image', async (event, ref, token, pngData) => {
    try {
      const request = inputRequest(event, ref);
      const image = await _attachmentImage(request, token);
      request.assertActive();
      const value = nativeImage.createFromBuffer(image.data);
      if (value.isEmpty() && /^image\/(webp|gif)$/.test(image.mimeType)) {
        // The renderer may supply a PNG decoded by Chromium, but only after
        // rechecking the original attachment's session scope above. No paths,
        // URLs, HTML, or arbitrary clipboard formats are accepted here.
        if (pngData == null) return { ok: false, code: 'IMAGE_CONVERSION_REQUIRED',
          reason: '当前图片需要转换后复制' };
        await imageClipboard.writePng(pngData);
      } else {
        await imageClipboard.writeImage(value);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: inputError(error) };
    }
  });

  /*
   * Open outputs with the system application only within this conversation's workspace.
   */
  ipcMain.handle('pi-session-open-output', async (event, ref, target) => {
    try {
      await outputAccess(ref, target);
      const err = await shell.openPath(String(target));
      return err ? { ok: false, reason: err } : { ok: true };
    } catch (error) { return { ok: false, reason: error.message }; }
  });

  /*
   * Open outputs in isolated native preview windows for explicit or legacy entry points.
   * Enforce workspace paths and disable preload, Node access, and shared authentication for
   * model-generated pages.
   */
  ipcMain.handle('pi-session-open-in-app', async (event, ref, target) => {
    let s, access, preview;
    try {
      ({ handle: s, access } = await outputAccess(ref, target));
      if (access) {
        preview = await artifactRuntime.previewInput(s, ref, target, access);
        if (!preview.ok) return preview;
      }
    } catch (error) { return { ok: false, reason: error.message }; }
    const outputs = require('./outputs');
    const { BrowserWindow } = require('electron');
    const name = path.basename(String(target));
    const win = new BrowserWindow({
      width: 1040, height: 760, minWidth: 480, minHeight: 360,
      title: 'SoduWork · ' + name, backgroundColor: '#ffffff', show: false,
      frame: true, skipTaskbar: false, alwaysOnTop: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.setMenuBarVisibility(false);
    // Preserve the output-specific native title against document.title changes.
    win.webContents.on('page-title-updated', (e) => { e.preventDefault(); });
    function permitted(nav) {
      try { return nav.kind === 'inside' && !cacheAccess.isPrivate(app, nav.path) && outputs.inside(outputRoot(s, nav.path), nav.path); }
      catch (_) { return false; }
    }
    // Validate same-window navigation against workspace boundaries to prevent generated links from reading unrelated local files.
    win.webContents.on('will-navigate', (e, url) => {
      if (preview && url.startsWith(new URL(preview.url).origin + '/')) return;
      const nav = outputs.navigation(s.cwd, url);
      if (!preview && permitted(nav)) return;
      e.preventDefault();
      if (nav.kind === 'external') shell.openExternal(nav.url).catch(() => {});
    });
    // Open external links in the system browser while retaining workspace-local page navigation.
    win.webContents.setWindowOpenHandler(({ url }) => {
      const nav = outputs.navigation(s.cwd, url);
      if (nav.kind === 'external') shell.openExternal(nav.url).catch(() => {});
      else if (!preview && permitted(nav)) setImmediate(() => win.loadURL(nav.url));
      return { action: 'deny' };
    });
    win.once('ready-to-show', () => win.show());
    if (preview) win.loadURL(preview.url);
    else win.loadFile(String(target));
    return { ok: true };
  });

  /*
   * Read preview text only from this conversation's workspace with a bounded size.
   */
  ipcMain.handle('pi-session-read-output', async (event, ref, target) => {
    try {
      const { access } = await outputAccess(ref, target);
      if (!access) return await readOutputText(target);
      const result = await readOutputText(target, async (file, flags) => {
        const fd = await fs.promises.open(file, flags | (fs.constants.O_NOFOLLOW || 0));
        try {
          if (!access.verify(file, await fd.stat({ bigint: true }))) throw Error('成果文件已变化');
          return fd;
        } catch (error) { await fd.close(); throw error; }
      });
      await access.authorize();
      if (!access.verify(target)) throw Error('成果文件已变化');
      return result;
    } catch (error) { return { ok: false, reason: error.message }; }
  });

  // The native code editor can save only an existing text file inside the
  // current conversation workspace.  Keep this boundary in the main process;
  // the renderer never receives an arbitrary filesystem write primitive.
  ipcMain.handle('pi-session-write-output', async (event, ref, target, text) => {
    const original = session.get(ref);
    let s;
    try { s = original && await resolveSession(original); }
    catch (error) { return { ok: false, reason: String(error.message || error) }; }
    if (!s) return { ok: false, reason: '会话不在了' };
    const outputs = require('./outputs');
    const rawTarget = String(target || '');
    const candidate = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(s.cwd, rawTarget);
    let permitted = false;
    try { permitted = !cacheAccess.isPrivate(app, candidate) && outputs.inside(outputRoot(s, candidate), candidate); }
    catch (_) { /* A missing or replaced file is outside the write grant. */ }
    if (!permitted) return { ok: false, reason: '这个文件不在当前会话工作目录里' };
    const value = String(text == null ? '' : text);
    const CAP = 4 * 1024 * 1024;
    if (Buffer.byteLength(value, 'utf8') > CAP) return { ok: false, reason: '代码文件超过 4 MB，暂不支持在线保存' };
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) return { ok: false, reason: '只能保存文件，不能覆盖目录' };
      fs.writeFileSync(candidate, value, 'utf8');
      return { ok: true, size: Buffer.byteLength(value, 'utf8'), at: Date.now() };
    } catch (error) {
      return { ok: false, reason: String((error && error.message) || error) };
    }
  });

  // The library upload action needs the original bytes (including images,
  // office files, archives, and generated HTML), while the preview endpoint
  // above intentionally truncates text. Keep the same conversation-boundary
  // check and return only a typed byte payload to the renderer.
  ipcMain.handle('pi-session-read-output-binary', async (event, ref, target) => {
    try {
      const original = session.get(ref);
      const handle = original && await resolveSession(original);
      const access = await cacheAccess.authorize(app, original, ref, target);
      if (!access) return await require('../library-output.cjs').readAsync(handle, target);
      const file = require('../conversation/metadata-snapshot.cjs').read(access.root, target, { maxBytes: require('../library-binary.cjs').MAX_BYTES });
      await access.authorize();
      if (!access.verify(target, file.stat)) throw Error('成果文件已变化');
      return require('../library-output.cjs').payload(target, file.bytes);
    } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  });

  /* Reveal the output in the file manager for external editing. */
  ipcMain.handle('pi-session-reveal-output', async (event, ref, target) => {
    try {
      await outputAccess(ref, target);
      shell.showItemInFolder(String(target));
      return { ok: true };
    } catch (error) { return { ok: false, reason: error.message }; }
  });

  /* Offer one Open folder action in the delivery header rather than repeating it for every file. */
  ipcMain.handle('pi-session-open-output-folder', async (event, ref) => {
    const original = session.get(ref);
    let s;
    try { s = original && await resolveSession(original); }
    catch (error) { return { ok: false, reason: String(error.message || error) }; }
    if (!s) return { ok: false, reason: '会话不在了' };
    try {
      const dir = deliveryRoot(s.cwd, s.deliveryWorkspace);
      const st = fs.statSync(dir);
      if (!st.isDirectory()) return { ok: false, reason: '这条会话的工作目录已不存在' };
      const err = await shell.openPath(String(dir));
      return err ? { ok: false, reason: err } : { ok: true };
    } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  });

}

module.exports = { install };
