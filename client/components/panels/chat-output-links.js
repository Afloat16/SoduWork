/* Trusted output index shared by ordinary and task messages. Never open an AI supplied path directly. */
(function (global) {
  'use strict';
  // Production fuse: SODUWORK_CHAT_LINKIFY_LEGACY=1 restores the pre-indexing
  // scan path (per-node mentions, no memo, no zero-hit skip) without a rollback.
  const LEGACY = (() => { try { return String(global.process?.env?.SODUWORK_CHAT_LINKIFY_LEGACY || '') === '1'; } catch (_) { return false; } })();
  const key = file => String(file && (file.artifactId || file.path) || '');
  const draftPlacement = global.ChatPluginDraftPlacement || (typeof require === 'function' ? require('./chat-plugin-draft-placement') : null);
  const asFiles = value => Array.isArray(value) ? value : [];
  const literalPath = value => String(value || '').trim().replace(/\\/g, '/')
    .replace(/^(?:file:\/+|sandbox:\/)/i, '').replace(/^\.\//, '').replace(/^\/+/, '');
  const normalize = value => {
    let text = String(value || '').trim();
    try { text = decodeURIComponent(text); } catch (_) { /* incomplete URI */ }
    return literalPath(text);
  };
  const basename = value => normalize(value).split('/').pop();
  const explicitWeb = value => /^(?:https?:)?\/\//i.test(String(value || ''));
  // A model may spell a file as an internal write path. Keep that reference
  // inert until the host supplies a matching, turn-scoped artifact receipt.
  const draftDirectory = /(?:\.[\\/])?\.soduwork-drafts[\\/][0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:[\\/]|(?=$|[\s，。；：]))/gi;
  const draftFile = /^[^\r\n<>"`|，。！？；：]*?\.[a-z0-9]{1,12}(?=$|\.(?![\w.-])|[\s,!?:;，。！？；：、）】》」”’)'\]\u3400-\u9fff])/i;
  function stagedTarget(value, files) {
    const relative = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const matches = asFiles(files).filter(file => !file.deleted && file.artifactId && file.deliveryRelativePath === relative);
    return matches.length === 1 ? matches[0] : null;
  }
  function presentDeliveryPaths(html, streaming = false) {
    if (!html.includes('.soduwork-drafts')) return html;
    const template = document.createElement('template');
    template.innerHTML = html;
    const doc = template.ownerDocument, content = template.content;
    const filename = path => path.split(/[\\/]/).pop();
    function reference(path, label) {
      const span = doc.createElement('span');
      span.dataset.stagedOutput = path;
      span.textContent = label;
      return span;
    }
    for (const anchor of content.querySelectorAll('a')) {
      if (anchor.closest('pre')) continue;
      const raw = anchor.getAttribute('data-output-href') || anchor.getAttribute('href') || '';
      if (explicitWeb(raw) || !raw.includes('.soduwork-drafts') && !anchor.textContent.includes('.soduwork-drafts')) continue;
      let path = raw;
      try { path = decodeURIComponent(raw); } catch (_) { /* literal percent */ }
      const label = anchor.textContent.includes('.soduwork-drafts') ? filename(path) : anchor.textContent;
      if (path.includes('.soduwork-drafts')) anchor.replaceWith(reference(path, label));
      else anchor.textContent = label;
    }
    const walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeValue.includes('.soduwork-drafts') && !node.parentElement?.closest('pre,a,[data-staged-output]')) nodes.push(node);
    }
    for (const node of nodes) {
      const source = node.nodeValue, fragment = doc.createDocumentFragment();
      const directories = [...source.matchAll(draftDirectory)];
      // Inline code often consists of the single filename. Preserve commands
      // and other examples whose meaning depends on the literal path.
      if (node.parentElement?.closest('code') && directories.length) {
        const before = source.slice(0, directories[0].index).trimStart();
        if (directories.length !== 1 || /\s/.test(before) || before && !before.endsWith('/') && !before.endsWith('\\')) continue;
      }
      let end = 0;
      for (const [i, directory] of directories.entries()) {
        const before = source.slice(end, directory.index);
        // Include an absolute/local prefix in the hidden reference. A different
        // project root must never gain access via the shared filename.
        const prefix = before.match(/[^\s<>"'`（(，。；：]*[\\/]$/)?.[0] || '';
        if (explicitWeb(prefix) || !prefix && /[\w.-]$/.test(before)) continue;
        const start = directory.index - prefix.length;
        const from = directory.index + directory[0].length;
        const rest = source.slice(from, directories[i + 1]?.index);
        const path = rest.match(draftFile)?.[0] || rest.match(/^[^\s，。！？；：、<>"'`()）【】]*/)?.[0] || '';
        const boundary = from + path.length;
        fragment.append(source.slice(end, start), reference(source.slice(start, boundary), filename(path) || '成果目录'));
        end = boundary;
      }
      let tail = source.slice(end);
      if (streaming) {
        // Render a partial UUID as a placeholder between provider tokens.
        tail = tail.replace(/(?<![\w./\\-])(?:\.\/)?\.soduwork-drafts(?:[\\/][\da-f-]{0,36})?$/i, '…');
      }
      if (end || tail !== source) { fragment.append(tail); node.replaceWith(fragment); }
    }
    return template.innerHTML;
  }
  // Ownership and edits require the exact workspace path. A basename fallback
  // is useful for prose links, but must never attach another directory's diff.
  function cleanWorkspacePath(value) {
    let text = String(value || '');
    if (/^file:\/\//i.test(text)) try {
      const uri = new URL(text); text = decodeURIComponent(uri.pathname);
      if (uri.hostname && uri.hostname !== 'localhost') text = '//' + uri.hostname + text;
      else if (/^\/[a-z]:\//i.test(text)) text = text.slice(1);
    } catch (_) { return ''; }
    text = text.replace(/\\/g, '/').replace(/^\.\//, '');
    return /^(?:[a-z]:)?\/$/i.test(text) ? text : text.replace(/\/$/, '');
  }
  const absolutePath = text => /^(?:[a-z]:\/|\/)/i.test(text);
  const stagedPath = target => target.split('/').includes('.soduwork-drafts');
  function workspacePaths(cwd, raw = '') {
    const root = cleanWorkspacePath(cwd);
    const prefix = root.endsWith('/') ? root : root + '/';
    const windows = /^[a-z]:\//i.test(root || raw) || (root || raw).startsWith('//');
    const fold = text => windows ? text.toLowerCase() : text;
    const relative = text => {
      text = cleanWorkspacePath(text);
      if (text.split('/').includes('..')) return '';
      if (!absolutePath(text)) return fold(text);
      return root && fold(text).startsWith(fold(prefix)) ? fold(text.slice(prefix.length)) : '';
    };
    const inScope = file => !(root && file.path && absolutePath(cleanWorkspacePath(file.path)) && !relative(file.path));
    const fileKey = file => inScope(file) ? relative(file.relative || file.path || file.name) : '';
    // Absolute paths may also match file.path directly. Staging paths need a
    // live delivery receipt. Keep both on the original exact-match path.
    const journalKey = value => {
      const path = cleanWorkspacePath(value);
      const target = relative(path);
      return absolutePath(path) || stagedPath(target) ? null : target;
    };
    return { fold, relative, inScope, fileKey, journalKey };
  }
  function workspaceFileTarget(value, files, cwd) {
    const raw = cleanWorkspacePath(value);
    const { fold, relative, inScope, fileKey } = workspacePaths(cwd, raw);
    const target = relative(raw), absolute = absolutePath(raw);
    if (!absolute && stagedPath(target)) return stagedTarget(raw, files);
    const matches = asFiles(files).filter(file => {
      if (absolute && file.path && fold(cleanWorkspacePath(file.path)) === fold(raw)) return inScope(file);
      return target && fileKey(file) === target;
    });
    return matches.length === 1 ? matches[0] : null;
  }
  function workspaceLookup(files, cwd) {
    const { journalKey, fileKey } = workspacePaths(cwd);
    const byPath = new Map();
    let scanned = 0;
    return value => {
      const target = journalKey(value);
      if (target === null) return workspaceFileTarget(value, files, cwd);
      if (!target) return null;
      // A merge only appends files. Duplicate paths stay ambiguous.
      while (scanned < files.length) {
        const file = files[scanned++], path = fileKey(file);
        if (path) byPath.set(path, byPath.has(path) ? null : file);
      }
      return byPath.get(target) || null;
    };
  }
  // Delivery checks ask whether each individual file has a journal entry.
  // Unlike a lookup across files, they do not choose among duplicate names.
  function workspaceJournalMatcher(values, cwd) {
    const { journalKey, fileKey } = workspacePaths(cwd);
    const keys = new Set(), special = [];
    for (const value of values) {
      const target = journalKey(value);
      if (target === null) special.push(value);
      else if (target) keys.add(target);
    }
    return file => keys.has(fileKey(file)) || special.some(value => workspaceFileTarget(value, [file], cwd) === file);
  }
  function fileTarget(value, files, pathOf = normalize) {
    files = asFiles(files);
    const raw = String(value || '').trim();
    if (!raw || raw[0] === '#' || explicitWeb(raw) ||
        (/^[a-z][\w+.-]*:/i.test(raw) && !/^(?:file:|sandbox:|[a-z]:[\\/])/i.test(raw))) return null;
    if (/^sandbox:\/mnt\/data\//i.test(raw) && raw.includes('%')) {
      // The legacy sandbox alias may name only a unique indexed file.
      let name;
      try { name = decodeURIComponent(raw.replace(/^sandbox:\/mnt\/data\//i, '')); }
      catch (_) { return null; }
      if (!name || name === '.' || name === '..' || /[/\\:\u0000-\u001f]/.test(name)) return null;
      const matches = files.filter(file => (file.name || String(file.relative || file.path || '').split(/[\\/]/).pop()) === name);
      return matches.length === 1 ? matches[0] : null;
    }
    const target = pathOf(raw);
    const exact = (files || []).filter(file => [file.relative, file.name, file.path]
      .filter(Boolean).some(label => pathOf(label) === target));
    if (!exact.length && target.split('/').includes('.soduwork-drafts')) {
      let href = raw;
      if (pathOf === normalize) try { href = decodeURIComponent(raw); } catch (_) { /* literal percent */ }
      return stagedTarget(href, files);
    }
    // A missing historical screenshot must not open an unrelated same-name
    // website asset. Preserve the dedicated evidence path through legacy URLs.
    const evidence = /(?:^|\/)(\.soduwork\/evidence\/.*)$/.exec(target)?.[1];
    const matches = exact.length ? exact : (files || []).filter(file => evidence
      ? [file.relative, file.path].filter(Boolean).some(label => {
        const value = pathOf(label); return value === evidence || value.endsWith('/' + evidence);
      }) : pathOf(file.relative || file.name || file.path).split('/').pop() === target.split('/').pop());
    const unique = new Map(matches.map(file => [key(file), file]));
    return unique.size === 1 ? [...unique.values()][0] : null;
  }
  // Markdown destinations use URI syntax. A space is %20 and a literal %20
  // is %2520. Leave file URLs intact for the exact matcher's own decoding.
  function markdownPath(value) {
    const raw = String(value || '').trim();
    const unsafe = target => /^(?:[/\\]{2}|#)/.test(target) || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(target) ||
      /^file:\/\/(?!\/|localhost\/)/i.test(target) ||
      /^[a-z][\w+.-]*:/i.test(target) && !/^(?:file:|sandbox:|[a-z]:[\\/])/i.test(target);
    if (!raw || unsafe(raw)) return '';
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch (_) { /* Literal percent signs are valid filenames. */ }
    const absolute = /^(?:[a-z][\w+.-]*:|[/\\])/i;
    if (unsafe(decoded) || absolute.test(decoded) && !absolute.test(raw)) return '';
    return /^file:/i.test(raw) ? raw : decoded;
  }
  function packageLink(target, files) {
    if (!target) return null;
    const relative = target.replace(/^\.\//, '');
    const members = files.filter(file => file.artifactId && !file.deleted &&
      (file.pluginRelativePath === relative || file.pluginDraft && !file.pluginSuperseded && file.name === relative));
    return members.length === 1 ? members[0] : null;
  }
  function markdownLink(value, files, strictPaths) {
    const target = markdownPath(value);
    if (!target) return null;
    const exact = workspaceFileTarget(target, files) || packageLink(target, files);
    if (exact) return { file: exact, exact: true };
    if (strictPaths) return null;
    if (value.includes('%')) {
      // Keep the decoded filename literal. The legacy sandbox alias can only
      // name a unique file already present in the current output index.
      const name = target.replace(/^sandbox:\/mnt\/data\//i, '');
      if (!name || /[/\\:]/.test(name)) return null;
      const matches = files.filter(item => (item.name || String(item.relative || '').split(/[\\/]/).pop()) === name);
      return matches.length === 1 ? { file: matches[0], exact: false } : null;
    }
    const file = fileTarget(target, files);
    return file ? { file, exact: false } : null;
  }
  // Workspace changes live in the conversation snapshot rather than the
  // persisted output index. Promote them to file entries so filenames in an
  // answer open the native editor instead of being treated as web hosts.
  /* Tool-written files are work evidence, not deliverables on their own
     (competitor pattern: Claude/Manus promote an explicit publish/declaration;
     a filesystem sweep never decides what the user consumes). A change row
     enters the trusted index so its filename still opens in the workbench,
     but it reaches the result card only when the answer names it (explicit),
     a delivery manifest declares it, or a trusted typed fallback applies.
     Compiler/telemetry noise additionally disappears from the workbench. */
  const PROCESS_DIR_RE = /(?:^|\/)(?:logs?|tmp|temp|obj|bin|coverage|\.cache)(?:\/|$)/i;
  const PROCESS_EXT_RE = /\.(?:log|err|out|cmdline|tmp|bak|pdb|obj|cache)$/i;
  const ROSLYN_TEMP_RE = /^[a-z0-9]{8,}(?:\.\d+)?\.(?:cs|dll)$/i;
  const PROCESS_WORDS = ['test', 'spec', 'fixture', 'mock', 'cache', 'debug', 'trace', 'log',
    'screenshot', 'screen-shot', 'command-output', 'terminal-output', 'browser-output', 'tool-output',
    '\u4e34\u65f6', '\u8349\u7a3f', '\u6d4b\u8bd5', '\u622a\u56fe'];
  function looksLikeProcessEvidence(rel) {
    const p = String(rel || '');
    if (PROCESS_DIR_RE.test(p) || PROCESS_EXT_RE.test(p) || ROSLYN_TEMP_RE.test(p)) return true;
    const stem = p.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
    // Separator-bounded so 'contest' does not match 'test' or 'logistic' 'log'.
    return PROCESS_WORDS.some(word => new RegExp(`(?:^|[-_.])${word}(?:[-_.]|$)`).test(stem));
  }
  function archivedJournalWebsite(file, files) {
    const journal = file?.journalOrigin, change = file?.change;
    if (!journal || !change || file.artifactId || !/\.html?$/i.test(change.path)) return null;
    const versions = asFiles(files).filter(item => item.versionId && item.artifactId && item.kind === 'website' && !item.deleted);
    const match = candidates => workspaceFileTarget(change.path, candidates, journal.cwd);
    const owned = versions.filter(item => journal.turnId && item.turnId === journal.turnId ||
      (!journal.turnId || /^(?:pi-history|turn):/.test(item.turnId)) && Number.isSafeInteger(journal.userMessageIndex) &&
      journal.userMessageIndex >= 0 && item.userMessageIndex === journal.userMessageIndex);
    const result = match(owned);
    if (result || owned.some(item => match([item]))) return result;
    // Older session backups can lack a turn index. The completed journal
    // must identify the exact relative file and its archived bytes.
    const hash = change.after?.hash;
    return /^[a-f0-9]{64}$/.test(hash || '') && change.after?.exists && change.after.path === change.path
      ? match(versions.filter(item => !Number.isSafeInteger(item.userMessageIndex) &&
          /^(?:legacy|pi)-archive:/.test(item.turnId) && item.versionHash === hash)) : null;
  }
  function mergeFileChanges(files, changeSet) {
    const current = asFiles(files).map(file => ({ ...file }));
    const changes = Array.isArray(changeSet?.files) ? changeSet.files : [];
    if (!changes.length) return current;
    const archivedSites = current.filter(file => file.versionId && file.kind === 'website');
    const workspace = current.filter(file => !file.versionId);
    const journalOrigin = { cwd: changeSet.cwd, turnId: changeSet.turnId, userMessageIndex: changeSet.userMessageIndex };
    const frozen = changeSet.turnId ? current.filter(file => file.versionId && file.turnId === changeSet.turnId)
      .map(({ artifactId, relative, deliveryRelativePath }) => ({ artifactId, relative, deliveryRelativePath })) : [];
    const lookup = rows => changes.length > 1 ? workspaceLookup(rows, changeSet.cwd)
      : value => workspaceFileTarget(value, rows, changeSet.cwd);
    const findWorkspace = lookup(workspace), findFrozen = frozen.length && lookup(frozen);
    changes.forEach(change => {
      const raw = String(change && change.path || '');
      const target = normalize(raw);
      if (!target) return;
      // The journal describes working files. Several immutable versions can
      // have the very same path. They must never receive a later edit or delete.
      let file = findWorkspace(raw);
      if (!file) {
        if (findFrozen && findFrozen(raw) || archivedSites.length && archivedJournalWebsite({ change, journalOrigin }, archivedSites)) return;
        const name = raw.split(/[\\/]/).pop() || raw;
        const after = change.after || {};
        const root = String(changeSet.cwd || '').replace(/\\/g, '/').replace(/\/$/, '');
        const absolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(raw) ? raw : root ? root + '/' + raw : raw;
        file = {
          name, relative: raw, path: absolute, kind: 'file',
          size: Number(after.size) || 0, at: Number(after.mtimeMs || change.before?.mtimeMs || changeSet.capturedAt) || 0,
          changedInTurn: true, primary: false, change,
          ...(/\.html?$/i.test(raw) ? { journalOrigin } : {}),
          processEvidence: looksLikeProcessEvidence(target),
        };
        current.push(file);
        workspace.push(file);
      } else {
        file.change = change;
        if (file.syntheticChange) file.syntheticChange = false;
        file.changedInTurn = true;
      }
      if (change.action === 'deleted') file.deleted = true;
    });
    return archivedSites.length ? current.filter(file => !file.journalOrigin || !archivedJournalWebsite(file, archivedSites)) : current;
  }
  /* Long transcripts re-scan every text node on every full render. The label
     set and its fileTarget resolution were rebuilt per node, which made the
     cost O(nodes × files). Build the resolved token list once per file set
     (per scope) and let each node do plain indexOf scans against it. */
  function tokensFor(files) {
    const labels = new Set(), exact = new Map(), byName = new Map();
    function add(index, name, file) {
      if (!index.has(name)) index.set(name, []);
      index.get(name).push(file);
    }
    for (const file of asFiles(files)) {
      const paths = [file.relative, file.name, file.path].filter(Boolean);
      const aliases = new Set(paths.map(literalPath));
      for (const alias of aliases) add(exact, alias, file);
      // Fallback matching can use the evidence path or a staged receipt.
      // Include all their basenames, but let fileTarget decide which can link.
      if (file.deliveryRelativePath) aliases.add(literalPath(file.deliveryRelativePath));
      for (const name of new Set([...aliases].map(alias => alias.split('/').pop()))) add(byName, name, file);
      for (const label of [...paths, literalPath(paths[0]).split('/').pop()]) {
        if (String(label).length >= 3 && /\.[^./\\\s]{1,12}$/.test(label)) labels.add(literalPath(label));
      }
    }
    const tokens = [];
    [...labels].sort((a,b) => b.length-a.length).forEach(label => {
      const target = literalPath(label);
      const candidates = exact.get(target) || byName.get(target.split('/').pop());
      const file = fileTarget(label, candidates, literalPath);
      if (!file) return;
      tokens.push({ label, token: label.toLocaleLowerCase(), file });
    });
    return tokens;
  }
  function buildLinkIndex(files) {
    const cache = new Map();
    return {
      __linkIndex: true,
      // Mirrors scoped(): an owned task bucket when the owner's task has its
      // own files, the shared untasked bucket otherwise, and the full index
      // when the node carries no [data-output-task] anchor at all.
      scope(scopeKey) {
        scopeKey = String(scopeKey || '');
        if (cache.has(scopeKey)) return cache.get(scopeKey);
        let bucket;
        if (!scopeKey) bucket = files;
        else {
          // Strict equality mirrors the legacy scoped() filter exactly (taskId
          // values are strings from the hub/outputs index; coercion here could
          // silently re-bucket rows the old path left in the untasked set).
          const own = files.filter(file => file.taskId === scopeKey);
          bucket = own.length ? own : files.filter(file => !file.taskId);
        }
        const tokens = tokensFor(bucket);
        cache.set(scopeKey, tokens);
        return tokens;
      },
    };
  }
  function mentions(text, filesOrIndex, scopeKey = '', strictPaths = false) {
    const tokens = filesOrIndex && filesOrIndex.__linkIndex
      ? filesOrIndex.scope(scopeKey) : tokensFor(filesOrIndex);
    const lower = String(text).replace(/\\/g, '/').toLocaleLowerCase(), hits = [];
    tokens.forEach(({ label, token, file }) => {
      for (let from=0, at; (at=lower.indexOf(token,from))>=0; from=at+token.length) {
        if (strictPaths && (lower[at - 1] === '/' || lower[at + token.length] === '/')) continue;
        if ((!text[at-1] || !/[A-Za-z0-9_.-]/.test(text[at-1])) &&
            (!text[at+label.length] || !/[A-Za-z0-9_.-]/.test(text[at+label.length])))
          hits.push({start:at,end:at+label.length,text:text.slice(at,at+label.length),file});
      }
    });
    hits.sort((a,b) => a.start-b.start || b.end-a.end);
    let end=-1;
    return hits.filter(hit => { if(hit.start<end)return false;end=hit.end;return true; });
  }
  // Each archived link names the bytes from its own user turn. A later edit of
  // the same relative path remains separately addressable in the workbench.
  function filesForTurn(files, turn, current) {
    const archived = files.filter(file => file.versionId);
    if (!archived.length) return files;
    const captured = new Set(archived.filter(file => file.turnId === turn).map(file => file.originalArtifactId));
    const recorded = new Set(archived.map(file => file.originalArtifactId));
    return files.filter(file => file.versionId ? file.turnId === turn :
      !captured.has(key(file)) && (current || !recorded.has(key(file)) && (file.artifactId || !file.change)));
  }
  function deliveryTurns(snapshot, files) {
    const recorded = new Map();
    for (const file of files) {
      if (file.versionId && Number.isSafeInteger(file.userMessageIndex)) {
        const prior = recorded.get(file.userMessageIndex);
        recorded.set(file.userMessageIndex, prior === undefined || prior === file.turnId ? file.turnId : '');
      }
    }
    // A bounded historical page can start halfway through a turn. Only the
    // indexed user boundary from the host can identify its archived files.
    let turn = recorded.get(snapshot.history?.leadingUserMessageIndex) || snapshot.history?.leadingUserSubmissionId || '';
    return (snapshot.messages || []).map((message, index) => {
      if (message?.role === 'user') {
        const absolute = snapshot.history?.messageIndices?.[index] ?? ((snapshot.history?.messageStart || 0) + index);
        const saved = recorded.get(absolute);
        // Native journals own frozen artifacts by absolute user-message index.
        // Their turn identifiers can differ from the UI submission identifier.
        turn = /^(?:pi-history|turn):/.test(saved || '') ? saved : message.submissionId || saved || '';
      }
      return turn;
    });
  }
  function assignDeliveryTurns(root, snapshot, files) {
    const turns = deliveryTurns(snapshot, files);
    const submissions = files.some(file => file.publishedTurnId) ? deliveryTurns(snapshot, []) : null;
    const prefix = snapshot.historyRecovery?.prefixMessageCount;
    const unassigned = files.filter(file => file.versionId && /^(?:legacy|pi)-archive:/.test(file.turnId) &&
      !Number.isSafeInteger(file.userMessageIndex));
    const journal = snapshot.fileChanges || snapshot.execution?.fileChanges;
    const liveBackups = [];
    let journalOwnsUser = false;
    if (!snapshot.localReplica && unassigned.length && journal?.turnId && !journal.truncated) {
      const user = (snapshot.messages || []).findLastIndex(row => row?.role === 'user');
      const absolute = snapshot.history?.messageIndices?.[user] ?? ((snapshot.history?.messageStart || 0) + user);
      journalOwnsUser = user >= 0 && journal.userMessageIndex === absolute;
      const hashes = new Map((journal.files || []).filter(change => change.after?.exists && change.path === change.after.path)
        .map(change => [change.path, change.after.hash]));
      const located = new Set(files.filter(file => file.versionId && file.turnId === journal.turnId).map(file => file.originalArtifactId));
      for (const file of unassigned) {
        if (!located.has(file.originalArtifactId) && /^[a-f0-9]{64}$/.test(file.versionHash) && hashes.get(file.relative) === file.versionHash)
          liveBackups.push(key(file));
      }
    }
    const replies = [];
    for (const message of root.querySelectorAll('.nmsg.ai')) {
      const match = /^message:(\d+)$/.exec(message.dataset.chatNode || '');
      if (!match) continue;
      const index = Number(match[1]);
      message.dataset.deliveryTurn = turns[index] || '';
      if (submissions) message.dataset.deliverySubmission = submissions[index] || '';
      else delete message.dataset.deliverySubmission;
      const absolute = snapshot.history?.messageIndices?.[index] ?? ((snapshot.history?.messageStart || 0) + index);
      const restored = Number.isSafeInteger(prefix) && absolute < prefix;
      if (restored) message.dataset.deliveryRestored = 'true';
      else delete message.dataset.deliveryRestored;
      delete message.dataset.deliveryArchiveIds;
      // A session backup can arrive before native replay locates its turn.
      // The completed turn's content receipt can already identify those bytes.
      if (liveBackups.length && !restored && message.dataset.deliveryFinal === 'true' && message.dataset.deliveryCurrent === 'true' &&
          (turns[index] === journal.turnId || !turns[index] && journalOwnsUser)) {
        message.dataset.deliveryArchiveIds = liveBackups.join(' ');
      }
      if ((restored || snapshot.localReplica && prefix == null) && message.dataset.deliveryFinal !== 'false')
        replies.push(message);
    }
    // Legacy files without a recorded turn may have only a verified session
    // copy. Attribute a unique reference within the restored transcript, never
    // a reference from the new execution segment or an incomplete page.
    const historical = liveBackups.length ? unassigned.filter(file => !liveBackups.includes(key(file))) : unassigned;
    if (!historical.length || !replies.length || root.querySelector('[data-load-older]') || snapshot.historyRecovery?.incomplete ||
        snapshot.history?.truncated || snapshot.history?.messageStart > 0 ||
        (snapshot.history?.totalMessages != null && snapshot.history.totalMessages !== turns.length)) return;
    const index = buildLinkIndex(historical);
    const byId = new Map(historical.map(file => [key(file), file]));
    const owners = new Map();
    for (const message of replies) {
      const named = new Set();
      for (const body of message.querySelectorAll('.ntext')) {
        const references = body.querySelectorAll('[data-staged-output]');
        const prose = references.length ? body.cloneNode(true) : body;
        if (references.length) {
          for (const ref of prose.querySelectorAll('[data-staged-output]')) ref.remove();
          for (const ref of references) {
            const file = stagedTarget(ref.dataset.stagedOutput, historical);
            if (file) named.add(file);
          }
        }
        for (const hit of mentions(prose.textContent || '', index, '', true)) named.add(hit.file);
        for (const anchor of body.querySelectorAll('a')) {
          const target = anchor.getAttribute('data-output-href') || anchor.getAttribute('href');
          const file = workspaceFileTarget(target, historical);
          if (file) named.add(file);
        }
        for (const link of body.querySelectorAll('[data-open-app]')) {
          const file = byId.get(link.dataset.openApp);
          if (file) named.add(file);
        }
      }
      for (const file of named) owners.set(file, owners.has(file) ? null : message);
    }
    const singleTurn = (snapshot.messages || []).slice(0, prefix).filter(message => message?.role === 'user').length === 1;
    for (const file of historical) {
      const owner = owners.has(file) ? owners.get(file) : singleTurn && replies.length === 1 && replies[0];
      if (owner && !files.some(row => row.versionId && row.turnId === owner.dataset.deliveryTurn &&
          row.originalArtifactId === file.originalArtifactId)) {
        owner.dataset.deliveryArchiveIds = [owner.dataset.deliveryArchiveIds, key(file)].filter(Boolean).join(' ');
      }
    }
  }
  function scoped(node, files) {
    files = asFiles(files);
    const owner = node.closest('[data-output-task]')?.dataset;
    const rowTask = node.closest('.noutput-library-row')?.dataset?.outputTaskId;
    const ownerTask = owner?.outputTask;
    if (rowTask && ownerTask && rowTask !== ownerTask) return [];
    if (!rowTask && owner?.deliverySubmission !== undefined) {
      files = files.filter(file => !file.publishedTurnId || file.publishedTurnId === owner.deliverySubmission);
    }
    if (!owner && !rowTask) return files;
    const taskId = rowTask || ownerTask;
    if (!taskId) {
      if (owner.deliveryTurn === undefined && !owner.deliveryRestored) return files;
      const selection = filesForTurn(files, owner.deliveryTurn, owner.deliveryCurrent !== 'false');
      const selected = owner.deliveryRestored ? selection.filter(file => file.versionId) : selection;
      if (!owner.deliveryArchiveIds) return selected;
      const archiveIds = new Set(owner.deliveryArchiveIds.split(' '));
      const inferred = files.filter(file => file.versionId && archiveIds.has(key(file)));
      const originals = new Set(inferred.map(file => file.originalArtifactId));
      return selected.filter(file => !archiveIds.has(key(file)) && !originals.has(key(file))).concat(inferred);
    }
    const own = files.filter(file => (file.taskId || file.cloudTaskId) === taskId);
    return own.length ? own : files.filter(file => !file.taskId && !file.cloudTaskId);
  }
  function button(doc, file, text, exactDestination) {
    const node = doc.createElement('button');
    node.type = 'button'; node.className = 'noutput-inline';
    node.dataset.openApp = key(file);
    if (file.versionId && file.primary === false && exactDestination !== undefined)
      node.dataset.exactDestination = String(exactDestination);
    node.title = '打开成果：' + String(file.name || text); node.textContent = text;
    return node;
  }
  /* Zero-hit scan memory. patchContent restores plain text over the link
     buttons during streaming, so hit nodes must re-linkify every pass and are
     never cached; a node is remembered only when a scan found nothing. The
     entry stores the exact nodeValue plus the (ref + files) signature, so any
     text growth or file-set change invalidates it and forces a rescan. */
  const linkScanCache = new WeakMap();
  function mediaOwnership(root, snapshot = {}) {
    const rows = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const latestUser = rows.findLastIndex(row => row?.role === 'user');
    const history = snapshot.history || {};
    const pageEnd = history.messageEnd ?? ((history.messageIndices?.at(-1) ?? ((history.messageStart || 0) + rows.length - 1)) + 1);
    let singleTurn, turns;
    const owners = new Map();
    return function owns(message, file) {
      if (!owners.has(message)) {
        const data = message.dataset, match = /^message:(\d+)$/.exec(data.chatNode || '');
        let live = !(pageEnd < history.totalMessages) && !data.deliveryRestored && data.deliveryCurrent !== 'false';
        if (live && latestUser >= 0 && match && rows[Number(match[1])]?.role === 'assistant') live = Number(match[1]) > latestUser;
        else if (live && data.deliveryCurrent !== 'true') {
          if (singleTurn === undefined) {
            const users = root.querySelectorAll('.nmsg.user').length;
            singleTurn = !history.truncated && !history.messageStart && !history.messageIndices?.some((index, i) => index !== i) &&
              users <= 1 && !rows.some((row, index) => row?.role === 'user' && index < latestUser) &&
              (users === 1 || latestUser >= 0 || root.matches?.('.nmsg.ai') || root.querySelectorAll('.nmsg.ai').length === 1);
          }
          live = singleTurn;
        }
        const turn = data.deliveryTurn || (match && (turns ||= deliveryTurns(snapshot, []))[Number(match[1])]);
        owners.set(message, { live, turn, archived: new Set((data.deliveryArchiveIds || '').split(' ')) });
      }
      const { live, turn, archived } = owners.get(message);
      if (file.versionId) return Boolean(turn && file.turnId === turn || archived.has(key(file)));
      if (file.publishedTurnId && file.attachmentId && file.taskId) return file.publishedTurnId === message.dataset.deliverySubmission;
      return live && (!file.turnId || file.turnId === turn);
    };
  }
  // A literal %23 and a literal # can name two different artifacts.
  function mediaIndexPath(path, files) {
    if (!path.includes('%23')) return path;
    const target = literalPath(path);
    const exact = files.some(file => [file.relative, file.deliveryRelativePath, file.previewOf, file.path]
      .some(name => name && literalPath(name) === target));
    return exact ? path : path.replace(/%23/g, '#');
  }
  function recoverQuotedMediaHint(node, files, owns) {
    // Older prompts could be echoed as a literal line in a finished answer.
    // Convert only an exact local declaration backed by this reply's file.
    const parent = node.parentElement;
    const message = parent?.closest('.nmsg.ai[data-delivery-final="true"]');
    if (!message || !parent.matches('.nmd p') || parent.closest('blockquote,pre,code')) return;
    const match = /^[ \t]*soduwork-media[ \t]+代码围栏内写[ \t]*[：:]?[ \t]*(\{[^\r\n]{1,16382}\})[ \t]*$/m.exec(node.nodeValue);
    if (!match) return;
    let user = message.previousElementSibling;
    while (user && !user.matches('.nmsg.user')) user = user.previousElementSibling;
    if (!user || /soduwork-media|代码围栏|媒体(?:声明|展示格式)/i.test(user.textContent)) return;
    const declaration = global.SoduWorkMediaDeclaration?.localDeclaration(match[1], false);
    if (declaration?.type !== 'image') return;
    const eligible = files.filter(item => item.artifactId && isImage(item) && !item.deleted && !item.processEvidence && owns(message, item));
    const path = mediaIndexPath(declaration.paths[0], eligible);
    const file = workspaceFileTarget(path, eligible);
    if (!file) return;
    const ref = node.ownerDocument.createElement('span');
    ref.dataset.outputImageRef = path;
    node.before(ref);
    node.deleteData(match.index, match[0].length);
  }
  const literalMediaRequest = request => /(?:不要|禁止|无需|勿|不必)[^\n。！？]{0,24}(?:渲染|转成图片|转换成图片)|\b(?:do not|don't|never)\s+render\b/i.test(request);
  function mediaExample(node, message = node.closest('.nmsg.ai'), deliveryFormat = false) {
    if (node.closest('blockquote,li,table')) return true;
    let user = message?.previousElementSibling;
    while (user && !user.matches('.nmsg.user')) user = user.previousElementSibling;
    const request = (user?.querySelector('.nbubble') || user)?.textContent || '';
    const intro = node.closest('pre,p')?.previousElementSibling?.textContent?.trim() || '';
    const syntax = /soduwork-media|代码围栏|媒体(?:声明|展示格式)|\b(?:json|schema)\b/i.test(request);
    const example = /示例|样例|解释|讲解|原样|教程|格式|语法|结构|\b(?:examples?|explain|documentation|syntax|verbatim|raw)\b/i.test(request);
    const codeExample = /(?:解释|讲解|原样(?:展示|输出|保留))(?:下面|以下)?(?:这段)?代码|代码(?:示例|样例|教程)|\b(?:explain|verbatim|raw)\b.{0,24}\bcode\b/i.test(request);
    return literalMediaRequest(request) || !deliveryFormat && syntax && example || codeExample || /(?:示例|样例|示范|example|example payload|sample json)[：:]\s*$/i.test(intro);
  }
  function verifiedPageDelivery(message, files, owns, snapshot) {
    if (message.dataset.deliveryFinal !== 'true') return false;
    let user = message.previousElementSibling;
    while (user && !user.matches('.nmsg.user')) user = user.previousElementSibling;
    const request = (user?.querySelector('.nbubble') || user)?.textContent || '';
    if (literalMediaRequest(request)) return false;
    // Output-format instructions can contain protocol examples. Use the actual
    // page/screenshot task and its verified delivery, rather than those words,
    // to distinguish such a request from a lesson about JSON or Markdown.
    const task = request.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '$1')
      .replace(/(^|\n)[ \t]*>[^\n]*/g, '$1')
      .split(/最终回复|最终答复|输出格式|展示格式|\bfinal\s+(?:reply|response)\b/i)[0];
    const pageTask = /(?:制作|创建|生成|搭建|实现|开发|做|完成)[^。！？\n]{0,96}(?:网页|网站|页面|\.html\b)|\b(?:build|create|make|generate|implement)\b[^.!?\n]{0,96}\b(?:website|webpage|page|html)\b/i.test(task);
    if (!pageTask || !/截图|截屏|\bscreen\s*(?:shots?|captures?)\b/i.test(task)) return false;
    const turn = message.dataset.deliveryTurn, inferred = (message.dataset.deliveryArchiveIds || '').split(' ');
    const pages = scoped(message, files).filter(file => file.kind === 'website' && file.artifactId && !file.deleted && owns(message, file));
    const archived = pages.filter(file => file.versionId && (turn && file.turnId === turn || inferred.includes(key(file))));
    const current = !snapshot.localReplica && message.dataset.deliveryCurrent !== 'false'
      ? pages.filter(file => !file.versionId && file.changedInTurn && (!file.turnId || file.turnId === turn)) : [];
    const available = archived.length ? archived : current;
    return [...message.querySelectorAll('.nmd a[href],.nmd [data-open-app]')].some(link => {
      if (link.closest('pre,code,blockquote,li,table')) return false;
      const id = link.dataset.openApp;
      if (id) return available.filter(file => key(file) === id || file.originalArtifactId === id).length === 1;
      const path = markdownPath(link.getAttribute('href'));
      return Boolean(path && workspaceFileTarget(path, available));
    });
  }
  const mistypedMediaSelector = '.nmsg.ai .nmd > pre > code:is(.language-image,.language-gallery,.language-video)';
  function mistypedMediaDeclaration(code) {
    const pre = code.parentElement, label = pre.previousElementSibling;
    // A model can put the type in the fence language and detach the protocol
    // label. Leave the original code intact until every local file is verified.
    if (!label?.matches('p') || label.childElementCount || !/^\.?soduwork-media$/.test(label.textContent.trim()) ||
        code.textContent.length > 16384) return null;
    const type = code.className.match(/^language-(image|gallery|video)$/)?.[1];
    if (!type) return null;
    let data;
    try { data = JSON.parse(code.textContent); } catch (_) { return null; }
    if (!data || Object.keys(data).some(key => key !== 'type' && key !== 'items') ||
        data.type !== undefined && data.type !== type) return null;
    const spec = global.SoduWorkMediaDeclaration?.localDeclaration(JSON.stringify({ ...data, type }), false);
    return spec && { spec, pre, label };
  }
  function recoverMediaLines(root, files, ref, snapshot, liveText) {
    const liveOwner = liveText?.closest('.nmsg.ai');
    const owns = mediaOwnership(liveOwner?.parentElement || root, snapshot);
    const seen = new Map();
    const remoteShown = new Map();
    const remoteKey = card => (card.querySelector('video') ? 'video ' : 'image ') + card.dataset.mediaUrl;
    function remoteItems(message) {
      if (!remoteShown.has(message)) {
        const otherBlocks = liveText ? [...message.querySelectorAll('.nmedia-item[data-media-url]')].filter(card => !liveText.contains(card)) : [];
        remoteShown.set(message, new Set(otherBlocks.map(remoteKey)));
      }
      return remoteShown.get(message);
    }
    for (const node of root.querySelectorAll('.nmsg.ai .nmd > p[data-media-candidate],.nmsg.ai .nmd .nmedia-group[data-chat-media],' + mistypedMediaSelector)) {
      const message = liveOwner || node.closest('.nmsg.ai');
      const mistyped = node.matches('pre > code');
      if (message.parentElement?.closest('.nmsg') || !mistyped && mediaExample(node, message) || node.closest('.ntool,.nthink')) continue;
      if (node.classList.contains('nmedia-group')) {
        const cards = [...node.children].filter(card => card.dataset.mediaUrl);
        if (!cards.length) continue;
        const shown = remoteItems(message), remaining = [];
        for (const card of cards) {
          const id = remoteKey(card);
          if (shown.has(id)) card.remove();
          else { shown.add(id); remaining.push(id); }
        }
        if (!remaining.length) node.remove();
        else if (remaining.length !== cards.length) {
          node.dataset.chatMedia = JSON.stringify([node.dataset.chatMedia, remaining]);
          node.classList.toggle('nmedia-grid', remaining.length > 1);
        }
        continue;
      }
      const text = node.textContent.trim();
      const wrapped = /^\{soduwork-media\}\s*([\s\S]+?)\s*\{\/soduwork-media\}$/.exec(text);
      const source = wrapped ? wrapped[1] : text;
      if (node.dataset.mediaCandidate === 'reference') {
        const media = global.ChatMedia?.declaration(source);
        if (media) {
          node.replaceChildren();
          for (const item of media.items) {
            const link = node.ownerDocument.createElement('a');
            link.href = item.url;
            link.dataset.mediaReference = media.type === 'video' ? 'video' : 'image';
            const host = new URL(item.url).host;
            link.textContent = item.title ? item.title + ' · ' + host : host;
            if (node.childNodes.length) node.append(node.ownerDocument.createElement('br'));
            node.append(link);
          }
          delete node.dataset.mediaCandidate;
        }
        continue;
      }
      if (node.dataset.mediaCandidate === 'remote') {
        const media = wrapped && global.ChatMedia?.declaration(source);
        if (media) {
          const group = global.ChatMedia.remoteGroup(node.ownerDocument, media, ref, remoteItems(message));
          if (group.childElementCount) node.replaceWith(group);
          else node.remove();
        }
        continue;
      }
      if (!files.length) continue;
      const recovered = mistyped && mistypedMediaDeclaration(node);
      const spec = recovered ? recovered.spec : global.SoduWorkMediaDeclaration?.localDeclaration(source, false);
      if (node.matches('pre > code') && !recovered) continue;
      if (!spec) continue;
      const turn = message.dataset.deliveryTurn;
      const inferred = (message.dataset.deliveryArchiveIds || '').split(' ');
      const available = scoped(message, files).filter(file => file.artifactId && !file.deleted && (!file.processEvidence || recovered) && owns(message, file) &&
        !file.previewOf && (spec.type === 'video' ? isVideo(file) : isImage(file)));
      const archived = available.filter(file => file.versionId && (turn && file.turnId === turn || inferred.includes(key(file))));
      const current = !snapshot.localReplica && message.dataset.deliveryCurrent !== 'false'
        ? available.filter(file => !file.versionId && file.changedInTurn && (!file.turnId || file.turnId === turn)) : [];
      const eligible = [...archived, ...current];
      const entries = spec.paths.map(raw => {
        const path = mediaIndexPath(raw, eligible);
        const match = file => file.relative === path || file.deliveryRelativePath === path;
        const frozen = archived.filter(match);
        if (frozen.length) return frozen.length === 1 ? frozen[0] : null;
        const live = current.filter(match);
        return live.length === 1 ? live[0] : null;
      });
      if (!entries.every(Boolean)) continue;
      if (recovered) {
        const deliveryFormat = verifiedPageDelivery(message, files, owns, snapshot);
        if (mediaExample(node, message, deliveryFormat) || mediaExample(recovered.label, message, deliveryFormat)) continue;
      }
      const group = node.ownerDocument.createElement('div');
      group.className = 'noutput-gallery nmedia-group' + (spec.type === 'gallery' && entries.length > 1 ? ' nmedia-grid' : '');
      const shown = messageMedia(seen, message, liveText);
      const revisions = [];
      for (const file of entries) {
        if (shown.has(key(file))) continue;
        shown.add(key(file));
        revisions.push([key(file), file.at, file.size, immutableMediaSource(file)]);
        group.append((spec.type === 'video' ? videoCard : imageCard)(node.ownerDocument, file, ref));
      }
      group.dataset.chatMedia = JSON.stringify([ref, global.SoduWorkAPI?.taskStorageKey?.('ops'), spec.type, revisions]);
      const target = recovered ? recovered.pre : node;
      if (group.childElementCount) target.replaceWith(group);
      else target.remove();
      if (recovered) recovered.label.remove();
    }
  }
  function linkify(root, files, filesSig = '', strictPaths = false, snapshot) {
    files = asFiles(files);
    if (!root) return 0;
    const hasTurnFiles = files.some(file => file.versionId || file.publishedTurnId || file.turnId && (isImage(file) || isVideo(file)));
    if (snapshot && (hasTurnFiles || snapshot.historyRecovery?.prefixMessageCount) &&
        root.querySelector?.('.nmsg.ai[data-chat-node]:not([data-delivery-turn])')) assignDeliveryTurns(root, snapshot, files);
    const replies = new Map();
    for (const file of snapshot?.replyFiles || []) {
      const owner = String(file.messageIndex);
      if (!replies.has(owner)) replies.set(owner, []);
      replies.get(owner).push(file);
    }
    if (!files.length && !replies.size) return 0;
    const owns = mediaOwnership(root, snapshot);
    function canLink(node, file) {
      if (!isImage(file) && !isVideo(file)) return true;
      const message = node.closest('.nmsg.ai,[data-task-stream]');
      return !message || owns(message, file);
    }
    const doc = root.ownerDocument, filter = doc.defaultView?.NodeFilter || global.NodeFilter;
    const byMessage = new Map(), versioned = hasTurnFiles || replies.size || Boolean(root.querySelector?.('[data-delivery-restored]'));
    function localFiles(node) {
      if (!versioned) return scoped(node, files);
      const owner = node.closest('[data-output-task]');
      if (!byMessage.has(owner)) {
        let available = scoped(node, files);
        const older = replies.get(owner?.dataset.messageOwner);
        if (older && (snapshot.localReplica || owner.dataset.deliveryCurrent === 'false'))
          available = available.filter(file => !file.change || file.artifactId || !older.some(row => row.relative === file.relative));
        byMessage.set(owner, available);
      }
      return byMessage.get(owner);
    }
    let count=0;
    for (const reference of root.querySelectorAll('.ntext [data-staged-output],.nmd [data-staged-output]')) {
      if (reference.closest('.user,.ntool,.nthink,pre')) continue;
      const file = stagedTarget(reference.dataset.stagedOutput, localFiles(reference));
      const owner = reference.closest('.nmsg.ai');
      if (file && canLink(reference, file) && (file.versionId || !snapshot?.localReplica && owner?.dataset.deliveryCurrent !== 'false')) {
        reference.replaceWith(button(doc, file, reference.textContent, true)); count++;
      }
    }
    root.querySelectorAll('.ntext a,.nmd a').forEach(anchor => {
      if (anchor.closest('.user,.ntool,.nthink,pre,[data-media-candidate]')) return;
      const href = anchor.getAttribute('data-output-href') || anchor.getAttribute('href') || '';
      const destination = markdownLink(href || anchor.textContent, localFiles(anchor), strictPaths);
      if (!destination) return;
      if (!canLink(anchor, destination.file)) { anchor.replaceWith(doc.createTextNode(anchor.textContent)); return; }
      anchor.replaceWith(button(doc,destination.file,anchor.textContent, destination.exact)); count++;
    });
    const index = LEGACY || versioned ? null : buildLinkIndex(files);
    const turnIndexes = new Map();
    const walker=doc.createTreeWalker(root,filter.SHOW_TEXT,{acceptNode(node){
      const parent=node.parentElement;
      // Diagnostics can abbreviate an unmatched absolute path to its basename.
      // Only the original declaration may resolve it against a refreshed index.
      return parent && !parent.closest('a,button,pre,textarea,input,[data-media-candidate],[data-staged-output],[contenteditable="true"],[data-media-diagnostic],.user,.ntool,.nthink,.ndelivery,.noutput-library,.noutput-image,.noutput-video,.nplugin-draft') &&
        String(node.nodeValue||'').trim() ? filter.FILTER_ACCEPT : filter.FILTER_REJECT;
    }});
    const nodes=[]; while(walker.nextNode())nodes.push(walker.currentNode);
    nodes.forEach(node => {
      if (node.nodeValue.includes('soduwork-media')) recoverQuotedMediaHint(node, localFiles(node.parentElement), owns);
      const text=node.nodeValue;
      let hits;
      if (LEGACY) {
        hits = mentions(text, localFiles(node.parentElement), '', strictPaths);
      } else {
        const cached = linkScanCache.get(node);
        if (cached && cached.sig === filesSig && cached.text === text) return;
        const parent = node.parentElement;
        const owner = parent && parent.closest ? parent.closest('[data-output-task]') : null;
        const scopeKey = owner && owner.dataset && owner.dataset.outputTask ? String(owner.dataset.outputTask) : '';
        let selected = index;
        if (versioned) {
          const available = localFiles(parent);
          if (!turnIndexes.has(available)) turnIndexes.set(available, buildLinkIndex(available));
          selected = turnIndexes.get(available);
        }
        hits = mentions(text, selected, scopeKey, strictPaths);
        if (!hits.length) {
          if (filesSig) linkScanCache.set(node, { sig: filesSig, text });
          return;
        }
      }
      hits = hits.filter(hit => canLink(node.parentElement, hit.file));
      if (!hits.length) return;
      const frag=doc.createDocumentFragment();let cursor=0;
      hits.forEach(hit => {frag.appendChild(doc.createTextNode(text.slice(cursor,hit.start)));
        frag.appendChild(button(doc,hit.file,hit.text));cursor=hit.end;count++;});
      frag.appendChild(doc.createTextNode(text.slice(cursor)));node.replaceWith(frag);
    });
    // Only exact, host-authorized remnants of the ordinary link pass. Keep
    // them separate from output cards, package membership and library saves.
    if (replies.size) for (const message of root.querySelectorAll('.nmsg.ai[data-message-owner][data-delivery-final="true"]')) {
      const rows = replies.get(message.dataset.messageOwner);
      if (!rows || message.dataset.outputTask || !snapshot.localReplica && message.dataset.deliveryCurrent === 'true') continue;
      for (const node of message.querySelectorAll('.ntext a,.ntext code')) {
        if (node.closest('blockquote,del,pre,button,.ntool,.nthink') || node.querySelector('a,button')) continue;
        const name = node.tagName === 'A' ? markdownPath(node.getAttribute('data-output-href') || node.getAttribute('href')) : node.textContent;
        const file = workspaceFileTarget(name, rows);
        if (!file) continue;
        const link = button(doc, { artifactId: 'reply:' + file.token, name: file.relative }, node.textContent);
        link.title = '查看当时的版本：' + file.relative;
        node.replaceWith(link);
        count++;
      }
    }
    return count;
  }
  /* Fingerprint of the live decorator cards in previousRoot. The settled carry
     clones these subtrees into the decorated HTML, so any drift in their
     interactive state (install errors, image readiness) must miss the memo. */
  function carryFingerprint(previousRoot) {
    if (!previousRoot || !previousRoot.querySelectorAll) return '';
    const cards = previousRoot.querySelectorAll('.ndelivery,.noutput-library,.noutput-image,.noutput-video,.nplugin-draft');
    if (!cards.length) return '';
    return [...cards].map(node => {
      const attrs = [];
      const raw = node.attributes;
      if (raw) {
        if (typeof raw.length === 'number') { for (let i = 0; i < raw.length; i += 1) attrs.push(raw[i].name + '=' + raw[i].value); }
        else Object.keys(raw).forEach(name => attrs.push(name + '=' + raw[name]));
      }
      return (node.dataset && node.dataset.chatNode || '') + '#' + (node.className || '') + '#' +
        attrs.sort().join(';') + '#' + (node.textContent || '');
    }).join('|');
  }
  /* Everything the settled decorate path reads from the snapshot: isSettled,
     the delivery decorators and the library fallback. messages/tools/notices
     are replaced by cheap projections. Only an unlocated backup needs the
     live journal to establish whether this turn delivered those bytes. */
  function decorateStateSignature(snapshot, files = []) {
    const s = snapshot || {};
    const messages = Array.isArray(s.messages) ? s.messages : [];
    let latestUser = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) { if (messages[i] && messages[i].role === 'user') { latestUser = i; break; } }
    const runningTools = (Array.isArray(s.tools) ? s.tools : []).filter(t => t && t.state === 'running').map(t => Number(t.after) || 0);
    const slim = { ...s, messages: undefined, tools: undefined, notices: undefined, fileChanges: undefined,
      history: s.history ? { messageStart: s.history.messageStart, messageIndices: s.history.messageIndices,
        leadingUserMessageIndex: s.history.leadingUserMessageIndex, leadingUserSubmissionId: s.history.leadingUserSubmissionId,
        leadingUserSentAt: s.history.leadingUserSentAt,
        messageEnd: s.history.messageEnd, nextIsUser: s.history.nextIsUser,
        truncated: s.history.truncated, totalMessages: s.history.totalMessages } : undefined };
    if (s.execution && typeof s.execution === 'object') slim.execution = { ...s.execution, fileChanges: undefined };
    const journal = s.fileChanges || s.execution?.fileChanges;
    const journalReceipt = !s.localReplica && journal && files.some(file => file.versionHash) && [journal.turnId, journal.userMessageIndex, journal.truncated,
      journal.files?.map(change => [change.path, change.after?.path, change.after?.exists, change.after?.hash])];
    return JSON.stringify([slim, latestUser, runningTools, journalReceipt, messages.flatMap((m, i) => m?.role === 'user'
      ? [[i, m.sentAt || m.timestamp || 0, m.submissionId || '']] : m?.role === 'assistant' && (s.localReplica || m.done !== false && m.completedAt)
        ? [[i, m.completedAt || 0, m.done !== false]] : [])]);
  }
  let decorateMemo = null;
  function decorate(html, files, ref = '', snapshot = {}, previousRoot = null) {
    files = asFiles(files);
    // A file write is not a completed result. While this turn is executing,
    // retain only already displayed cards belonging to earlier final replies.
    // This also avoids reparsing/linkifying growing text on provider tokens.
    const settled = !global.ChatDeliveries || global.ChatDeliveries.isSettled(snapshot);
    if (!settled) return html; // streaming carry moved to post-patch (chat-decorate-carry)
    // A passive history refresh must honor the newly verified file list.
    const carrySig = snapshot.localReplica ? '' : carryFingerprint(previousRoot);
    const filesSig = JSON.stringify(files);
    const stateSig = JSON.stringify([decorateStateSignature(snapshot, files), global.LibraryTransfer?.revision?.() || 0]);
    if (!LEGACY && decorateMemo && decorateMemo.ref === String(ref || '') && decorateMemo.html === html &&
        decorateMemo.filesSig === filesSig && decorateMemo.stateSig === stateSig && decorateMemo.carrySig === carrySig)
      return decorateMemo.decorated;
    const localMedia = html.includes('data-local-media-declaration') || snapshot.localReplica === true && html.includes('<pre>');
    const mediaLines = html.includes('data-media-candidate=') || html.includes('soduwork-media') && /language-(?:image|gallery|video)/.test(html);
    if (!files.length && !snapshot.replyFiles?.length && !localMedia && !mediaLines && !snapshot?.artifactUrl && !snapshot?.cloudHandoff?.artifactUrl && !snapshot?.execution?.artifactUrl && !carrySig) return html;
    const root = document.createElement('div'); root.innerHTML = html;
    const hasVersions = files.some(file => file.versionId);
    if (hasVersions || files.some(file => file.publishedTurnId || file.requirementScreenshot || file.turnId && (isImage(file) || isVideo(file))) ||
        snapshot.historyRecovery?.prefixMessageCount) assignDeliveryTurns(root, snapshot, files);
    if (carrySig) {
      const canCarry = mediaCarryCheck(files, ref);
      const messageKey = node => node.dataset.messageOwner != null
        ? 'owner:' + node.dataset.messageOwner : node.dataset.chatNode;
      [...previousRoot.children].filter(node => node.dataset?.pluginDraftHistorical === 'true' && !supersededDraftCard(node, files))
        .forEach(node => root.appendChild(node.cloneNode(true)));
      const previous = new Map([...previousRoot.querySelectorAll('[data-chat-node]')]
        .map(node => [messageKey(node), node]));
      root.querySelectorAll('[data-delivery-current="false"][data-delivery-final="true"]').forEach(message => {
        const old = previous.get(messageKey(message));
        if (!old) return;
        const frozen = message.dataset.deliveryRestored || message.dataset.deliveryArchiveIds ||
          hasVersions && files.some(file => file.versionId && file.turnId === message.dataset.deliveryTurn);
        [...old.children].filter(node => node.matches('.ndelivery,.noutput-library,.noutput-image,.noutput-video,.nplugin-draft'))
          .filter(node => !node.dataset.publishedSubmission && (!frozen || node.classList.contains('nplugin-draft')) &&
            !supersededDraftCard(node, files) && canCarry(node))
          .filter(node => !node.classList.contains('nplugin-draft') || draftPlacement?.matchesOwner(node, message, snapshot) !== false)
          .forEach(node => message.appendChild(node.cloneNode(true)));
      });
    }
    // A cloud run may return a reachable URL (preview/deployment/PR) without
    // attachments. Still run the delivery decorator so that URL-only output
    // is visible and clickable in the conversation.
    if (mediaLines) recoverMediaLines(root, files, ref, snapshot);
    if (files.length || snapshot.replyFiles?.length) linkify(root,files,(ref || '') + '\u0000' + filesSig,snapshot.localReplica === true,snapshot);
    if (files.length || localMedia) inlineImages(root, files, ref, snapshot);
    if (files.length) {
      inlineVideos(root,files,ref,snapshot);
      pluginDrafts(root,files,ref,snapshot);
    }
    connectorDrafts(root,files,ref);
    // The unified decorator owns both local and cloud file cards. A second
    // fallback must not revive a result it intentionally withheld/deduplicated.
    if (global.ChatDeliveries) {
      global.ChatDeliveries.decorate(root, files, ref, snapshot);
      // Ordinary task attachments still use the existing library action;
      // they are not cloud conversation deliveries or local output fallbacks.
      if (!snapshot.cloudHandoff?.taskId && (!snapshot.localReplica || files.some(file => file.publishedTurnId))) {
        global.LibraryTransfer?.decorateOutputs(root, files.filter(file => file.taskId && (!snapshot.localReplica || file.publishedTurnId)), ref, snapshot, files);
      }
    }
    else global.LibraryTransfer?.decorateOutputs(root,files,ref,snapshot);
    // Media belongs to its review result, including carried nodes from earlier renders.
    // Folding a handled result must also fold its evidence, without hiding ordinary deliveries.
    root.querySelectorAll('.nmsg.ai,[data-task-stream]').forEach(message => {
      const card = message.querySelector('.nacceptance-result');
      const body = card?.querySelector('.nacceptance-result-body');
      if (!body) return;
      const media = [...message.querySelectorAll('.noutput-gallery,.noutput-image,.noutput-video,.noutput-library')]
        .filter(node => node.closest('.nmsg.ai,[data-task-stream]') === message && !node.closest('.nacceptance-result') &&
          !node.parentElement.closest('.noutput-gallery'));
      if (!media.length) return;
      let evidence = body.querySelector('[data-acceptance-evidence]');
      if (!evidence) {
        evidence = document.createElement('details'); evidence.dataset.acceptanceEvidence = '';
        evidence.className = 'nacceptance-evidence';
        const summary = document.createElement('summary'); summary.textContent = '查看相关证据';
        evidence.appendChild(summary); body.appendChild(evidence);
      }
      media.forEach(node => evidence.appendChild(node));
    });
    // Package authoring has its own installation UI. Files remain addressable
    // from the reply and workbench, including any explicitly linked examples.
    for (const message of root.querySelectorAll('.nmsg.ai[data-install-only="true"]')) {
      message.querySelectorAll(':scope > .noutput-image,:scope > .noutput-video,:scope > .noutput-gallery')
        .forEach(card => card.remove());
    }
    const decorated = root.innerHTML;
    if (!LEGACY) decorateMemo = { ref: String(ref || ''), html, filesSig, stateSig, carrySig, decorated };
    return decorated;
  }
  // A frozen manifest is an exportable copy, not a second installation target.
  function connectorDrafts(root, files, ref) {
    // Never carry an old action over a refresh that revoked its receipt.
    for (const old of root.querySelectorAll('[data-connector-draft-card]')) old.remove();
    const file = files.find(row => row.connectorDraft && row.archivedReadOnly && row.turnId && !row.failedTurn &&
      !row.requirementTurn && !row.taskId && row.artifactId === 'version:' + row.versionId && row.versionHash);
    if (!file || !ref) return;
    const owner = [...root.querySelectorAll('.nmsg.ai')].findLast(message =>
      message.dataset.deliveryTurn === file.turnId && message.dataset.deliveryFinal === 'true');
    if (!owner) return;
    const draft = file.connectorDraft;
    const el = (tag, cls) => { const node = root.ownerDocument.createElement(tag); node.className = cls; return node; };
    const translate = text => global.SoduWorkI18n?.translateText?.(text) || text;
    const card = el('div', 'nplugin-draft');
    card.dataset.connectorDraftCard = file.artifactId;
    card.dataset.chatNode = 'connector-draft:' + file.artifactId;
    const mark = el('span', 'nplugin-draft-icon'); mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 3v5m8-5v5M6 8h12v4a6 6 0 0 1-6 6v3m-6-9V8m6 10a6 6 0 0 1-6-6"/></svg>';
    const copy = el('div', 'nplugin-draft-copy'), label = el('b', ''), hint = el('span', '');
    label.setAttribute('data-user-content', '');
    label.textContent = [...new Set([draft.name, draft.target])].join(' · ');
    const summary = [translate(draft.type === 'template' ? '内置连接器' : draft.type === 'api' ? '接口连接器' : '远程 MCP')];
    if (draft.type !== 'http') summary.push('Runner');
    if (draft.authentication === 'oauth') summary.push('OAuth');
    if (draft.authHint === 'login') summary.push(translate('授权登录'));
    else if (draft.requiredFields) summary.push(translate(draft.authentication === 'headers' ? '鉴权头' : '待补字段') + ' ' + draft.requiredFields);
    if (draft.reads) summary.push(translate('只读工具') + ' ' + draft.reads);
    if (draft.writes) summary.push(translate('写入默认关闭'));
    hint.textContent = summary.join(' · ');
    copy.append(label, hint);
    const action = el('button', 'btn-mini primary'); action.type = 'button';
    action.dataset.openConnectorDraft = file.artifactId; action.dataset.connectorDraftRef = ref;
    action.dataset.connectorDraftRevision = file.versionHash;
    action.textContent = translate(global.SoduWorkCreationDialogue ? '在对话中继续连接' :
      draft.type === 'template' ? '核对并连接' : '提交 Hub 预检');
    const note = el('p', 'nplugin-verification-note'); note.setAttribute('role', 'status');
    note.textContent = translate(global.SoduWorkCreationDialogue ? '核对权限后可在对话中测试并启用。' :
      draft.type === 'template' ? '静态检查通过，连接和授权待核对。' :
      '仅将无凭据配置提交给 Hub 预检。确认导入后保持停用。');
    card.append(mark, copy, action, note);
    owner.appendChild(card);
  }

  const isPluginDraft = file => !file?.taskId && !file?.versionId && (file?.pluginDraft === true ||
    !file?.matePlugin && basename(file?.relative || file?.name || file?.path).toLowerCase() === 'soduwork-plugin-draft.json');
  // One install entry per plugin; revisions belong to their own turn's final reply.
  const pluginIdentityOf = file => String(file && file.pluginIdentity || '') || key(file);
  const installedDraft = file => file.pluginInstalled === true &&
    file.pluginValidation?.state === 'ready' && file.pluginInstallable !== false;
  function supersededDraftCard(node, files) {
    if (!node.classList || !node.classList.contains('nplugin-draft')) return false;
    const identity = node.getAttribute('data-plugin-draft-identity') || '';
    if (!identity) return false;
    // Installed and unverified cards retain their file key without an install action.
    const cardKey = node.getAttribute('data-install-plugin-draft') || node.querySelector('[data-install-plugin-draft]')?.dataset.installPluginDraft ||
      node.dataset?.chatNode?.slice('plugin-draft:'.length) || '';
    const candidates = asFiles(files).filter(file => isPluginDraft(file) && !file.pluginSuperseded && pluginIdentityOf(file) === identity);
    const installed = node.dataset?.pluginInstalled === 'true';
    return candidates.length > 0 && !candidates.some(file => key(file) === cardKey && installedDraft(file) === installed);
  }
  function failedPluginDrafts(root, files, ref, snapshot) {
    const failure = snapshot.execution?.turnQueue?.failure;
    if (snapshot.status !== 'unreachable' || snapshot.deliveryPending || snapshot.execution?.running || !failure?.checkedDrafts?.length) return;
    const checked = new Map(failure.checkedDrafts.map(row => [row.relative, row]));
    const current = asFiles(files).filter(file => {
      const row = checked.get(file.relative);
      if (!row || !file.pluginDraft || file.versionId || !file.pluginRevision || file.pluginRevision === row.previousRevision) return false;
      return row.identity ? file.pluginIdentity === row.identity : file.pluginRevision === row.revision;
    });
    if (!current.length) return;
    // A failed turn has no successful delivery anchor. Its submission still owns its reply.
    const messages = snapshot.messages || [];
    const user = messages.findLastIndex(row => row.role === 'user');
    const submission = user >= 0 ? messages[user].submissionId : snapshot.history?.leadingUserSubmissionId;
    let owner = null;
    if (submission && submission === failure.submissionId) {
      const reply = messages.findLastIndex((row, index) => index > user && row.role === 'assistant' && !row.nativeStatusOnly && row.done !== false);
      if (reply >= 0) owner = root.querySelector('.nmsg.ai[data-chat-node="message:' + reply + '"]');
    }
    pluginDrafts(root, current, ref, snapshot, owner);
  }
  function pluginDrafts(root, files, ref, snapshot = {}, failedOwner) {
    if (!ref) return;
    const messages = [...root.querySelectorAll('.nmsg.ai')], seen = new Set();
    const escapeSelector = value => global.CSS?.escape ? global.CSS.escape(value)
      : String(value).replace(/["\\]/g, '\\$&');
    // Only trusted indexed candidates speak; manifest and archive share one identity.
    for (const file of files.filter(file => isPluginDraft(file) && !file.pluginSuperseded &&
        (file.pluginIdentity || file.pluginName))) {
      const identity = pluginIdentityOf(file); if (seen.has(identity)) continue; seen.add(identity);
      const owned = failedOwner === undefined ? draftPlacement?.target(file, snapshot, messages) : failedOwner;
      const old = root.querySelector('[data-plugin-draft-identity="' + escapeSelector(identity) + '"]');
      const revision = String(file.pluginRevision || file.at || 0);
      const validation = file.pluginValidation || { state: 'pending' };
      const validationKey = JSON.stringify(file.skillPackage ? [validation, file.skillEnabled] : validation);
      const installable = validation.state === 'ready' && file.pluginInstallable !== false;
      const installed = installedDraft(file);
      const reusable = old && (old.dataset.pluginInstalled === 'true') === installed;
      const sameRevision = reusable && (old.dataset.pluginDraftRevision || old.dataset.pluginDraftAt) === revision &&
        old.dataset.pluginDraftValidation === validationKey;
      if (owned === false) continue;
      if (owned) owned.dataset.installOnly = 'true';
      if (owned === null && reusable && (sameRevision || !file.pluginRevision)) {
        const previousMessage = old.closest('.nmsg.ai');
        if (previousMessage && draftPlacement?.matchesOwner(old, previousMessage, snapshot) === false) {
          root.appendChild(old); old.dataset.pluginDraftHistorical = 'true';
          old.removeAttribute('data-plugin-draft-owner');
        }
        continue;
      }
      const target = owned === null ? root : owned !== undefined ? owned : [...messages].reverse().find(message =>
        [...message.querySelectorAll('[data-open-app]')].some(node => node.dataset.openApp === key(file))) ||
        messages.at(-1) || root;
      if (!target) continue;
      if (old && sameRevision && (owned === undefined || old.dataset.pluginDraftHistorical !== 'true')) {
        if (owned) {
          target.appendChild(old);
          if (draftPlacement) old.dataset.pluginDraftOwner = draftPlacement.ownerIndex(target, snapshot);
        }
        continue;
      }
      old?.remove();
      const card = root.ownerDocument.createElement('div'); card.className = 'nplugin-draft';
      card.dataset.skillPackage = String(file.skillPackage === true);
      card.dataset.chatNode = 'plugin-draft:' + key(file);
      card.dataset.pluginDraftIdentity = identity; card.dataset.pluginDraftAt = String(file.at || 0);
      card.dataset.pluginDraftRevision = revision;
      card.dataset.pluginDraftValidation = validationKey;
      card.dataset.pluginDraftHistorical = String(owned === null);
      if (owned && draftPlacement) card.dataset.pluginDraftOwner = draftPlacement.ownerIndex(target, snapshot);
      const mark = root.ownerDocument.createElement('span'); mark.className = 'nplugin-draft-icon'; mark.setAttribute('aria-hidden', 'true');
      mark.innerHTML = file.skillPackage
        ? '<svg viewBox="0 0 24 24"><path d="m15 3 6 6-9 10-9 2 2-9zM3 21l7-7M13 5l6 6"/><circle cx="11" cy="13" r="2"/></svg>'
        : '<svg viewBox="0 0 24 24"><path d="M9 4H5a1 1 0 0 0-1 1v4h2a3 3 0 0 1 0 6H4v4a1 1 0 0 0 1 1h4v-2a3 3 0 0 1 6 0v2h4a1 1 0 0 0 1-1v-4h-2a3 3 0 0 1 0-6h2V5a1 1 0 0 0-1-1h-4V3a3 3 0 0 0-6 0z"/></svg>';
      const copy = root.ownerDocument.createElement('div'); copy.className = 'nplugin-draft-copy';
      const label = root.ownerDocument.createElement('b'); label.textContent = file.pluginName || (file.skillPackage ? '技能已生成' : '插件已生成');
      if (file.pluginName) label.setAttribute('data-user-content', '');
      const hint = root.ownerDocument.createElement('span'); hint.textContent = file.skillPackage ? '检查内容后，安装到我的技能库'
        : owned === null ? '会话中已生成的插件，可检查并安装' : '检查内容后，安装到我的 SoduWork';
      if (!installable) hint.textContent = validation.state === 'invalid' ? '\u63d2\u4ef6\u8349\u7a3f\u672a\u901a\u8fc7\u68c0\u67e5\uff0c\u8bf7\u4fee\u590d\u540e\u518d\u5b89\u88c5'
        : validation.state === 'repairing' ? '\u6b63\u5728\u4fee\u590d\u63d2\u4ef6\u8349\u7a3f' : '\u6b63\u5728\u68c0\u67e5\u63d2\u4ef6\u8349\u7a3f';
      copy.append(label, hint);
      const install = root.ownerDocument.createElement('button'); install.type = 'button';
      install.className = 'btn-mini primary';
      if (installed) {
        // Only actionable buttons participate in the creation dialogue's auto-open and hide logic.
        card.dataset.pluginInstalled = 'true';
        install.disabled = true;
        let status = '插件已安装到本机。';
        if (file.skillPackage) status = file.skillEnabled
          ? '此技能包已安装并启用，可在「技能」页管理。' : '此技能包已安装，可在「技能」页启用。';
        for (const [node, text] of [[install, '已安装'], [hint, status]]) {
          node.setAttribute('data-i18n', text);
          node.setAttribute('data-i18n-source', text);
          node.textContent = global.SoduWorkI18n?.translateText?.(text) || text;
        }
      } else {
        install.dataset.installPluginDraft = key(file);
        install.dataset.pluginDraftRef = ref; install.textContent = '检查并安装';
      }
      const error = root.ownerDocument.createElement('p'); error.className = 'nplugin-draft-error'; error.setAttribute('role', 'alert'); error.hidden = true;
      if (validation.diagnostic) {
        const issue = validation.diagnostic;
        error.textContent = [issue.file, issue.line ? issue.line + ':' + (issue.column || 1) : '', issue.field, issue.message].filter(Boolean).join(' | ');
        error.hidden = false;
      }
      card.append(mark, copy);
      if (installable) card.append(install);
      if (!file.skillPackage) {
        const note = root.ownerDocument.createElement('p'); note.className = 'nplugin-verification-note';
        const text = '安装检查仅验证包结构与声明，不代表真实 AI 或业务功能已验证。';
        note.setAttribute('data-i18n', text); note.setAttribute('data-i18n-source', text);
        note.textContent = global.SoduWorkI18n?.translateText?.(text) || text;
        note.setAttribute('role', 'note'); card.append(note);
      }
      card.append(error); target.appendChild(card);
    }
  }
  const isImage = file => /\.(?:png|jpe?g|gif|webp|ico|svg)$/i.test(String(file?.name || file?.relative || file?.path || ''));
  const isVideo = file => /\.(?:mp4|m4v|webm|mov|ogv)$/i.test(String(file?.name || file?.relative || file?.path || ''));
  function claimInlineMedia(file, shown) {
    const id = key(file);
    if (!id || file?.deleted || file?.processEvidence || shown.has(id)) return false;
    shown.add(id);
    return true;
  }
  function immutableMediaSource(file) {
    if (file?.versionId) return JSON.stringify(['version', file.versionId]);
    if (file?.attachmentId && file.taskId) return JSON.stringify(['attachment', file.taskId, file.attachmentId]);
    return '';
  }
  function mediaCarryCheck(files, ref) {
    // A workspace ID survives overwrites. Only a frozen version or an immutable
    // task attachment can continue serving an earlier reply after a new turn.
    let sources;
    return card => {
      const id = card.dataset?.outputImage || card.dataset?.outputVideo;
      if (!id) return true;
      if (!card.dataset.outputSource || ref !== undefined && card.dataset.outputScope !== ref) return false;
      if (!sources) {
        sources = new Map();
        for (const file of asFiles(files)) {
          const id = key(file), source = file.deleted ? '' : immutableMediaSource(file);
          sources.set(id, sources.has(id) && sources.get(id) !== source ? '' : source);
        }
      }
      return sources.get(id) === card.dataset.outputSource;
    };
  }
  function imageCard(doc, file, ref) {
    const card = doc.createElement(global.ChatMedia ? 'div' : 'button');
    card.type = 'button'; card.className = 'noutput-image';
    card.dataset.outputImage = key(file);
    card.dataset.outputVersion = String(file.at || 0);
    card.dataset.outputScope = ref;
    const source = immutableMediaSource(file);
    if (source) card.dataset.outputSource = source;
    card.setAttribute('aria-label', '在右侧查看图片：' + file.name);
    card.title = '在右侧查看：' + file.name;
    if (global.ChatMedia) {
      card.tabIndex = 0; card.setAttribute('role', 'button');
      card.classList.add('nmedia-local');
      card.append(global.ChatMedia.card(doc, 'image', file.name));
      card.removeAttribute('title');
      return card;
    }
    const caption = doc.createElement('span'); caption.className = 'noutput-image-caption';
    const name = doc.createElement('span'); name.textContent = file.name;
    const hint = doc.createElement('small'); hint.textContent = file.processEvidence ? '验证截图' : '右侧查看';
    caption.append(name,hint); card.append(caption);
    return card;
  }
  function localImageDeclaration(code) {
    const explicit = code.hasAttribute('data-local-media-declaration');
    if (!explicit && code.className && !code.classList.contains('language-soduwork-media') &&
        !code.classList.contains('language-json')) return null;
    const source = (explicit ? code.dataset.localMediaDeclaration : code.textContent).trim();
    return global.SoduWorkMediaDeclaration?.localDeclaration(source, explicit || code.classList.contains('language-soduwork-media'));
  }
  function messageMedia(seen, message, excluded) {
    if (!seen.has(message)) {
      const cards = message.querySelectorAll('[data-output-image],[data-output-video],[data-delivery-preview]');
      seen.set(message, new Set([...cards].filter(card => !excluded?.contains(card))
        .map(card => card.dataset.outputImage || card.dataset.outputVideo || card.dataset.deliveryPreview)));
    }
    return seen.get(message);
  }
  function restorePreviousImages(root, files, ref, snapshot, quotedHints) {
    files = asFiles(files);
    const previous = '.nmsg.ai[data-delivery-current="false"][data-delivery-final="true"]';
    const candidate = root.querySelector('[data-media-candidate],' + mistypedMediaSelector);
    if (!files.length && !candidate) return;
    const frozen = files.filter(file => file.versionId && file.artifactId && !file.deleted && isImage(file));
    if (!candidate && !root.querySelector(previous + (quotedHints || frozen.length ? ' .nmd' :
      ' :is([data-local-media-declaration],[data-output-image-ref])'))) return;
    assignDeliveryTurns(root, snapshot, files);
    if (candidate) recoverMediaLines(root, files, ref, snapshot);
    // A cold return during another turn has no carried cards. Resolve the old reply's
    // Markdown links and filename mentions against its immutable images before patching.
    if (frozen.length) {
      for (const message of root.querySelectorAll(previous)) {
        const inferred = (message.dataset.deliveryArchiveIds || '').split(' ');
        const own = scoped(message, frozen).filter(file => file.turnId && file.turnId === message.dataset.deliveryTurn || inferred.includes(key(file)));
        if (own.length) linkify(message, own, '', true);
      }
    }
    if (quotedHints) {
      const owns = mediaOwnership(root, snapshot);
      for (const paragraph of root.querySelectorAll(previous + ' .nmd p')) {
        for (const node of [...paragraph.childNodes]) {
          if (node.nodeType === 3 && node.nodeValue.includes('soduwork-media')) recoverQuotedMediaHint(node, scoped(paragraph, files), owns);
        }
      }
    }
    inlineImages(root, files, ref, snapshot, true);
  }
  function inlineImages(root, files, ref, snapshot, previousOnly = false) {
    const historyMedia = snapshot.localReplica === true, historyImagesLoading = snapshot.historyImagesLoading;
    files = asFiles(files);
    const doc = root.ownerDocument, seen = new Map();
    const outputMessage = message => !/^(?:tools|process):/.test(message.dataset.chatNode || '');
    const messages = [...root.querySelectorAll('.nmsg.ai,[data-task-stream]')].filter(message => outputMessage(message) && message.dataset.deliveryFinal !== 'false');
    const owns = mediaOwnership(root, snapshot);
    // Explicit screenshots are previewable evidence even when they are not
    // deliverables. Keep their inline image on the same turn's final reply so
    // folding the process cannot hide the only way to open the right workbench.
    // Walk back to the user boundary; task streams must not borrow another owner.
    const owners = new Map();
    [...root.querySelectorAll('.nmsg.user,.nmsg.ai,[data-task-stream]')].reverse().forEach(message => {
      if (message.classList.contains('user')) { owners.clear(); return; }
      if (!outputMessage(message) || previousOnly &&
          (message.dataset.deliveryCurrent !== 'false' || message.dataset.deliveryFinal !== 'true')) return;
      const task = message.dataset.outputTask || message.dataset.taskStream || '';
      if (message.dataset.deliveryFinal !== 'false') owners.set(task, message);
      const target = owners.get(task);
      const candidates = new Map(), available = scoped(message,files);
      if (target === message || historyMedia) {
        message.querySelectorAll('.nmd pre > code, .nmd [data-local-media-declaration]').forEach(code => {
          if (code.matches('pre > code') && mediaExample(code)) return;
          const declaration = localImageDeclaration(code);
          if (!declaration) return;
          const explicit = code.hasAttribute('data-local-media-declaration') || code.classList.contains('language-soduwork-media');
          const video = declaration.type === 'video';
          const media = available.filter(file => file.artifactId && !file.deleted && owns(message, file) && (video ? isVideo(file) : isImage(file)));
          // A basename is not proof that a screenshot belongs to this gallery.
          const entries = declaration.paths.map(raw => {
            const relative = mediaIndexPath(raw, media);
            if (/^(?:[a-z]:)?\//i.test(relative)) {
              return workspaceFileTarget(relative, media);
            }
            const originals = media.filter(file => !file.previewOf &&
              (file.relative === relative || file.deliveryRelativePath === relative));
            const captured = originals.filter(file => file.versionId && file.turnId === message.dataset.deliveryTurn);
            if (captured.length) return captured.length === 1 ? captured[0] : null;
            const previews = media.filter(file => file.versionId && file.turnId === message.dataset.deliveryTurn && file.previewOf === relative);
            if (previews.length) return previews.length === 1 ? previews[0] : null;
            // Some archived replies named the delivered HTML in an image declaration.
            // Without a recorded screenshot, the verified page can still open in the workbench.
            if (!video && historyMedia && /\.html?$/i.test(relative)) {
              const page = workspaceFileTarget(relative, available);
              if (page?.versionId && !page.deleted && (page.turnId === message.dataset.deliveryTurn ||
                  (message.dataset.deliveryArchiveIds || '').split(' ').includes(key(page)))) return page;
            }
            return originals.length === 1 ? originals[0] : null;
          });
          if (!explicit && !historyMedia && entries.every(file => !file)) return;
          const group = doc.createElement('div');
          group.className = 'noutput-gallery nmedia-group';
          if (declaration.type === 'gallery' && entries.length > 1) group.classList.add('nmedia-grid');
          const revisions = [];
          const shown = messageMedia(seen, message);
          entries.forEach((file, i) => {
            if (file && shown.has(key(file))) return;
            revisions.push([declaration.paths[i], file ? [key(file), file.at, file.size, immutableMediaSource(file)] : historyImagesLoading ? 'loading' : null]);
            if (file && !isImage(file) && !isVideo(file)) {
              group.append(button(doc, file, declaration.paths[i]));
              return;
            }
            if (file) {
              shown.add(key(file));
              group.append((video ? videoCard : imageCard)(doc, file, ref));
              if (file.previewOf) {
                const caption = doc.createElement('small');
                caption.textContent = (global.SoduWorkI18n?.translateText?.('执行时预览') || '执行时预览') + ' · ' + file.name;
                group.append(caption);
              }
            } else if (historyImagesLoading && !video && global.ChatMedia?.placeholder) {
              group.append(global.ChatMedia.placeholder(doc));
            } else {
              const missing = doc.createElement('span');
              missing.className = 'noutput-image-missing'; missing.setAttribute('role', 'status');
              missing.dataset.mediaDiagnostic = historyImagesLoading ? 'pending' : 'unindexed';
              const label = historyImagesLoading ? '正在读取图片…' : '当前会话的成果索引中未找到此媒体';
              const path = declaration.paths[i];
              const name = /^(?:[a-z]:)?\//i.test(path) ? path.split('/').pop() : path;
              missing.textContent = (global.SoduWorkI18n?.translateText?.(label) || label) + ' · ' + name;
              group.append(missing);
            }
          });
          group.dataset.chatMedia = JSON.stringify([ref, global.SoduWorkAPI?.taskStorageKey?.('ops'), declaration.type, revisions]);
          const origin = code.hasAttribute('data-local-media-declaration') ? code : code.parentElement;
          if (group.childElementCount) origin.replaceWith(group);
          else origin.remove();
        });
      }
      message.querySelectorAll('[data-output-image-ref]').forEach(node => {
        const file = markdownLink(node.dataset.outputImageRef, available, historyMedia)?.file;
        if (file && !file.deleted && isImage(file) && owns(message, file)) {
          candidates.set(key(file),file);
          if (file.processEvidence || !target) node.replaceWith(button(doc,file,node.textContent || file.name));
          else node.remove();
        }
      });
      message.querySelectorAll('[data-open-app]').forEach(node => {
        const file = available.find(item=>key(item)===node.dataset.openApp);
        if (file && isImage(file) && owns(message, file)) candidates.set(key(file),file);
      });
      candidates.forEach(file => {
        if (!target || file.deleted) return;
        const shown = messageMedia(seen, target);
        if (shown.has(key(file))) return;
        // This branch requires an explicit reference resolved in the trusted
        // index. The implicit current-turn fallback below still rejects evidence.
        shown.add(key(file)); target.appendChild(imageCard(doc,file,ref));
      });
    });
    if (previousOnly) return;
    // Earlier clients showed screenshots returned by a tool without writing an
    // image declaration in the assistant text. Only verified requirement evidence
    // can restore that preview. Keep each version at its own completed turn.
    const screenshots = files.filter(file => file.requirementScreenshot === true && file.turnId &&
      file.processEvidence && file.artifactId && !file.deleted && isImage(file));
    if (screenshots.length) {
      const archived = new Set(screenshots.filter(file => file.versionId && file.originalArtifactId)
        .map(file => JSON.stringify([file.turnId, file.originalArtifactId])));
      const owners = new Map(), byUserIndex = new Map();
      let currentUser = snapshot.history?.leadingUserMessageIndex;
      const userIndices = (snapshot.messages || []).map((row, index) => {
        if (row.role === 'user') currentUser = snapshot.history?.messageIndices?.[index] ??
          (Number(snapshot.history?.messageStart) || 0) + index;
        return currentUser;
      });
      for (const message of messages) {
        if (message.dataset.deliveryFinal !== 'true') continue;
        if (message.dataset.deliveryTurn) owners.set(message.dataset.deliveryTurn, message);
        const match = /^message:(\d+)$/.exec(message.dataset.chatNode || '');
        if (match && Number.isSafeInteger(userIndices[match[1]])) byUserIndex.set(userIndices[match[1]], message);
      }
      const groups = new Map();
      for (const file of screenshots) {
        const target = owners.get(file.turnId) || byUserIndex.get(file.userMessageIndex);
        if (!target) continue;
        const shown = messageMedia(seen, target);
        if (shown.has(key(file)) || file.versionId && shown.has(file.originalArtifactId) ||
            !file.versionId && archived.has(JSON.stringify([file.turnId, key(file)]))) continue;
        if (!groups.has(target)) groups.set(target, []);
        groups.get(target).push(file);
        shown.add(key(file));
      }
      for (const [target, evidence] of groups) {
        const gallery = doc.createElement('div');
        gallery.className = 'noutput-gallery nmedia-group' + (evidence.length > 1 ? ' nmedia-grid' : '');
        gallery.dataset.requirementEvidence = '';
        for (const file of evidence) gallery.append(imageCard(doc, file, ref));
        target.append(gallery);
      }
    }
    // Explicit, current-turn image deliverables also appear when the agent did
    // not repeat their filename. Do not dump unrelated workspace assets.
    const currentFiles = new Map();
    for (const file of files) {
      if (!isImage(file) || !file.changedInTurn || file.primary === false || file.deleted || file.processEvidence) continue;
      const target = messages.findLast(message => message.dataset.deliveryCurrent !== 'false' &&
        (!file.taskId || message.dataset.outputTask === file.taskId || message.dataset.taskStream === file.taskId));
      if (!target) continue;
      if (!currentFiles.has(target)) {
        const archiveIds = new Set((target.dataset.deliveryArchiveIds || '').split(' '));
        const available = scoped(target, files);
        const byId = new Map(available.filter(entry => !entry.versionId).map(entry => [key(entry), entry]));
        for (const entry of available) {
          if (!entry.versionId || !(entry.turnId && entry.turnId === target.dataset.deliveryTurn || archiveIds.has(key(entry)))) continue;
          byId.set(key(entry), entry);
          const original = entry.originalArtifactId;
          if (original) {
            const prior = byId.get(original);
            byId.set(original, prior === null || prior?.versionId && key(prior) !== key(entry) ? null : entry);
          }
        }
        currentFiles.set(target, byId);
      }
      // Use the same turn-owned version as an explicit filename in this reply.
      const selected = currentFiles.get(target).get(key(file));
      if (selected && isImage(selected) && owns(target, selected) && claimInlineMedia(selected, messageMedia(seen, target))) target.appendChild(imageCard(doc, selected, ref));
    }
  }
  function videoCard(doc, file, ref) {
    const card = doc.createElement('figure');
    card.className = 'noutput-video'; card.dataset.outputVideo = key(file);
    card.dataset.outputVersion = String(file.at || 0); card.dataset.outputScope = ref;
    const source = immutableMediaSource(file);
    if (source) card.dataset.outputSource = source;
    if (global.ChatMedia) {
      card.classList.add('nmedia-local');
      card.append(global.ChatMedia.card(doc, 'video', file.name));
      card.tabIndex = 0; card.setAttribute('role', 'button');
      return card;
    }
    const frame = doc.createElement('span'); frame.className = 'noutput-video-frame';
    const video = doc.createElement('video'); video.controls = true; video.preload = 'metadata';
    video.playsInline = true; video.setAttribute('aria-label', '播放视频：' + file.name);
    const loading = doc.createElement('span'); loading.className = 'noutput-video-loading'; loading.textContent = '正在准备视频…';
    frame.append(video, loading);
    const caption = doc.createElement('figcaption');
    const name = doc.createElement('span'); name.textContent = file.name;
    const open = doc.createElement('button'); open.type = 'button'; open.dataset.openApp = key(file); open.textContent = '右侧查看';
    caption.append(name, open); card.append(frame, caption);
    return card;
  }
  function inlineVideos(root, files, ref, snapshot) {
    files = asFiles(files);
    const doc = root.ownerDocument, shown = new Set([...root.querySelectorAll('[data-output-video]')].map(node => node.dataset.outputVideo));
    const messages = [...root.querySelectorAll('.nmsg.ai,[data-task-stream]')].filter(message => message.dataset.deliveryFinal !== 'false');
    const owns = mediaOwnership(root, snapshot);
    // Prefer the latest mention so a long run cannot repeat one image throughout the chat.
    [...messages].reverse().forEach(message => {
      const available = scoped(message, files);
      message.querySelectorAll('[data-open-app]').forEach(node => {
        const file = available.find(item => key(item) === node.dataset.openApp);
        if (file && isVideo(file) && owns(message, file) && claimInlineMedia(file, shown)) {
          message.appendChild(videoCard(doc, file, ref));
        }
      });
    });
    files.filter(file => isVideo(file) && file.changedInTurn && file.primary !== false && !shown.has(key(file)))
      .forEach(file => {
        const target = messages.filter(message => message.dataset.deliveryCurrent !== 'false' && (!file.taskId || message.dataset.outputTask === file.taskId ||
          message.dataset.taskStream === file.taskId)).pop();
        if (target && owns(target, file) && claimInlineMedia(file, shown)) target.appendChild(videoCard(doc, file, ref));
      });
  }
  async function taskAttachment(file, hub, pending) {
    // A visible gallery often contains several outputs from the same task.
    // Share only a pending list call. A retry always obtains fresh tickets.
    let request = pending?.get(file.taskId);
    if (!request) {
      request = Promise.resolve(hub.listAttachments(file.taskId)).finally(() => pending?.delete(file.taskId));
      pending?.set(file.taskId, request);
    }
    const rows = await request;
    const row=(rows||[]).find(item=>item.id===file.attachmentId && isOutput(item));
    if(!row || !/^\/(?:api\/v1\/)?attachments\/[^/?#]+\?/.test(row.url||'')) throw Error('这份成果暂时不可用，请刷新后重试');
    return {...row,url:hub.attachmentUrl(row)};
  }
  const imageRetryDelays = [500, 1800];
  async function readPreview(file, api, ref, mode='read', current = () => true, pending, enqueue) {
    const scope = global.SoduWorkAPI?.taskStorageKey?.('ops');
    const valid = () => current() && scope === global.SoduWorkAPI?.taskStorageKey?.('ops');
    const inline = mode === 'image' && typeof enqueue === 'function';
    const schedule = inline ? enqueue : read => read();
    if (file.cloudPending && !file.processEvidence) {
      file = await schedule(() => materialize(file, api, ref, { previewOnly: true }));
      if (!file || !valid()) return { ok: false };
    }
    // A runtime switch may reauthorize one read. Count it against the same
    // budget as transient failures, and release the queue slot during backoff.
    let reauthorized = false;
    for (let attempt = 0; ; attempt++) {
      const reply = await schedule(() => readPreviewOnce(file, api, ref, mode, valid, pending));
      if (reply?.ok !== false || !valid() || attempt >= imageRetryDelays.length) return reply;
      if (reply.code === 'ARTIFACT_SOURCE_CHANGED' && !reauthorized && file.artifactId && api?.artifactAction &&
          ['read', 'image', 'image-full', 'preview'].includes(mode)) {
        reauthorized = true;
        continue;
      }
      if (!inline || reply.code !== 'IMAGE_PREVIEW_TEMPORARY') return reply;
      await new Promise(resolve => setTimeout(resolve, imageRetryDelays[attempt]));
      if (!valid()) return { ok: false };
    }
  }
  async function readPreviewOnce(file, api, ref, mode, current, pending) {
    if (file.taskId && file.attachmentId) {
      let row;
      try { row = await taskAttachment(file, global.SoduWorkAPI, pending); }
      catch (error) {
        if (mode === 'image' && error?.retryable !== false && [408, 502, 503, 504].includes(error?.status) &&
            (error.status !== 502 || !error.detail || error.retryable === true))
          return { ok: false, code: 'IMAGE_PREVIEW_TEMPORARY', reason: error.message };
        throw error;
      }
      if (!current()) return { ok: false };
      if (mode === 'preview' && isVideo(file)) {
        const url = String(row.url || '');
        return videoUrl({ok:true,url}) ? {ok:true,url,mimeType:row.mimeType||''} :
          {ok:false,reason:'视频地址无效'};
      }
      return global.soduWorkAPI.previewAttachment({...row,inlineText:mode==='read',inlineImage:mode!=='read'});
    }
    if (file.artifactId && api?.artifactAction) return api.artifactAction(ref,file.artifactId,mode);
    if ((mode === 'image-full' || mode === 'image') && file.nativeReference && file.previewRef &&
        /\.svg$/i.test(file.name) && api?.attachmentImage)
      return api.attachmentImage(ref, file.previewRef, mode === 'image' ? 'thumbnail' : 'full');
    if (mode==='read' && file.path && api?.readOutput) return api.readOutput(ref,file.path);
    return {ok:false,reason:'当前成果暂时不能预览，请刷新后重试'};
  }
  function imageUrl(reply) {
    return reply?.ok && /^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon)$/.test(reply.mimeType||'') &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(reply.data||'') ? 'data:'+reply.mimeType+';base64,'+reply.data : '';
  }
  function videoUrl(reply) {
    const url = reply?.ok ? String(reply.url || '') : '';
    try {
      const parsed = new URL(url);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.pathname && parsed.pathname !== '/' ? url : '';
    } catch (_) { return ''; }
  }
  // Read only indexed images through the authorized preview bridge. Async
  // replies must still belong to the mounted card, account and conversation.
  const loadingImages = new WeakSet();
  function mediaOwnerCurrent(owner, options) {
    const scope = global.SoduWorkAPI?.taskStorageKey?.('ops'), version = owner.dataset.outputVersion, source = owner.dataset.outputSource;
    return () => owner.isConnected && owner.dataset.outputScope === options.ref &&
      owner.dataset.outputVersion === version && owner.dataset.outputSource === source && scope === global.SoduWorkAPI?.taskStorageKey?.('ops');
  }
  // Inline galleries need only a thumbnail. The workbench and copy action
  // request the original independently, after checking access again.
  let imageQueue;
  function hydrateImages(root, files, options = {}) {
    if (global.ChatMedia) {
      imageQueue?.sweep();
      const cards = root.querySelectorAll('[data-output-image] .nmedia-item');
      if (!cards.length) return;
      const queue = imageQueue ||= global.ChatMedia.createImageQueue(global), index = new Map();
      const pendingLists = new Map();
      for (const file of asFiles(files)) if (!index.has(key(file))) index.set(key(file), file);
      cards.forEach(node => {
        const owner = node.closest('[data-output-image]');
        const id = owner.dataset.outputImage, file = index.get(id);
        if (!file || owner.dataset.outputScope !== options.ref) return;
        const owned = mediaOwnerCurrent(owner, options);
        const current = () => imageQueue === queue && node.isConnected && node.closest('[data-output-image]') === owner &&
          owner.dataset.outputImage === id && owned();
        owner.onkeydown = event => { if (event.target === owner && ['Enter', ' '].includes(event.key)) { event.preventDefault(); owner.click(); } };
        const enqueue = read => queue.enqueue(node, async () => current() ? read() : '');
        global.ChatMedia.load(node, async () => {
          if (!current()) return '';
          const reply = await readPreview(file, options.api, options.ref, 'image', current, pendingLists, enqueue);
          return current() ? imageUrl(reply) : '';
        });
      });
      return;
    }
    const scope = global.SoduWorkAPI?.taskStorageKey?.('ops');
    root.querySelectorAll('[data-output-image]').forEach(async node => {
      if (loadingImages.has(node) || node.dataset.imageState === 'error' ||
          (node.dataset.imageState === 'ready' && node.querySelector('img'))) return;
      const file = asFiles(files).find(item => key(item) === node.dataset.outputImage);
      if (!file || !isImage(file) || node.dataset.outputScope !== options.ref) return;
      const version = node.dataset.outputVersion;
      const valid = () => node.isConnected && node.dataset.outputScope === options.ref &&
        node.dataset.outputVersion === version && scope === global.SoduWorkAPI?.taskStorageKey?.('ops');
      loadingImages.add(node);
      node.dataset.imageState = 'loading';
      const hint = node.querySelector('small');
      if (hint) hint.textContent = '正在加载图片…';
      try {
        const reply = await readPreview(file, options.api, options.ref, 'image', valid);
        const src = imageUrl(reply);
        if (!src) throw Error(reply?.reason || '图片暂时无法预览');
        if (!valid()) return;
        const image = node.ownerDocument.createElement('img');
        image.alt = file.name || '验证截图'; image.src = src; image.decoding = 'async';
        node.insertBefore(image, node.firstChild);
        node.dataset.imageState = 'ready';
        if (hint) hint.textContent = '右侧查看';
      } catch (error) {
        if (valid()) { node.dataset.imageState = 'error'; if (hint) hint.textContent = error.message || '图片暂时无法预览'; }
      } finally { loadingImages.delete(node); }
    });
  }
  function hydrateVideos(root, files, options) {
    files = asFiles(files);
    if (global.ChatMedia) {
      root.querySelectorAll('[data-output-video] .nmedia-item').forEach(node => {
        const file = files.find(item => key(item) === node.closest('[data-output-video]').dataset.outputVideo);
        if (file) {
          const owner = node.closest('[data-output-video]');
          if (owner.dataset.outputScope !== options.ref) return;
          const current = mediaOwnerCurrent(owner, options);
          owner.onkeydown = event => { if (event.target === owner && ['Enter', ' '].includes(event.key)) { event.preventDefault(); owner.click(); } };
          global.ChatMedia.load(node, async () => {
            const reply = await readPreview(file, options.api, options.ref, 'preview', current);
            return current() ? videoUrl(reply) : '';
          });
        }
      });
      return;
    }
    root.querySelectorAll('[data-output-video]').forEach(async node => {
      if (node.dataset.videoState) return;
      const file = files.find(item => key(item) === node.dataset.outputVideo);
      if (!file || !isVideo(file)) return;
      node.dataset.videoState = 'loading';
      try {
        const reply = await readPreview(file, options.api, options.ref, 'preview');
        const src = videoUrl(reply);
        if (!src) throw Error(reply?.reason || '视频暂时无法预览');
        if (!node.isConnected) return;
        const video = node.querySelector('video'); video.src = src;
        node.dataset.videoState = 'ready'; node.querySelector('.noutput-video-loading').textContent = '';
      } catch (error) {
        if (node.isConnected) { node.dataset.videoState = 'error';
          node.querySelector('.noutput-video-loading').textContent = error.message || '视频暂时无法预览'; }
      }
    });
  }
  function sanitize(html, purifier) {
    // Conversation markup shares the app DOM. DOMPurify's defaults still allow
    // nested styles and style attributes, which can hide the composer or alter
    // other chats when history is rendered. Webpage previews have their own host.
    const policy = { FORBID_TAGS: ['style', 'link', 'meta', 'base', 'video', 'audio', 'source', 'picture'], FORBID_ATTR: ['style'] };
    if (!/<img\b|href\s*=\s*["'](?:file:|sandbox:|[a-z]:[\\/])/i.test(html)) return purifier.sanitize(html, policy);
    // Retain local Markdown destinations as inert data BEFORE the sanitizer
    // strips file:/drive-letter hrefs. They still require an index match to open.
    const template=document.createElement('template');template.innerHTML=html;
    template.content.querySelectorAll('img').forEach(img=>{
      // Inert until matched against the authorized output index; do not let
      // model-authored markup load arbitrary local files or tracking URLs.
      const placeholder=document.createElement('span');
      placeholder.dataset.outputImageRef=img.getAttribute('src')||'';
      placeholder.textContent=img.getAttribute('alt')||'图片';
      img.replaceWith(placeholder);
    });
    template.content.querySelectorAll('a[href]').forEach(anchor=>{
      const href=anchor.getAttribute('href')||'';
      if (/^(?:file:|sandbox:|[a-z]:[\\/])/i.test(href)) {
        anchor.setAttribute('data-output-href',href);anchor.removeAttribute('href');
      }
    });
    return purifier.sanitize(template.innerHTML, policy);
  }
  const outputRoles = new Set(['output', 'evidence', 'supporting', 'verification']);
  const evidenceKinds = new Set(['deploy_screenshot', 'screenshot', 'screen_shot', 'screen_capture', 'preview', 'verification', 'test_evidence', 'evidence', 'internal']);
  function rowEvidenceMeta(row) {
    return row && row.evidenceMeta && typeof row.evidenceMeta === 'object' ? row.evidenceMeta : {};
  }
  function isValidationEvidence(row) {
    if (!row) return false;
    const role = String(row.role || '').toLowerCase();
    const meta = rowEvidenceMeta(row);
    const normalizeTag = value => String(value || '').toLowerCase().replace(/[\s-]+/g, '_');
    return row.processEvidence === true || ['evidence', 'verification', 'process'].includes(role) ||
      [meta.kind, meta.type, meta.category, row.category].some(tag => evidenceKinds.has(normalizeTag(tag)));
  }
  const isOutput = row => row && outputRoles.has(String(row.role || '').toLowerCase());
  function taskOutputId(taskId, attachmentId) {
    return taskId && attachmentId ? 'task-output:' + encodeURIComponent(taskId) + ':' + encodeURIComponent(attachmentId) : '';
  }
  async function load(api, ref, taskIds, previous, hub, options = {}) {
    const index = options.requirementDeliveryReceipts;
    const historyFirst = Boolean(options.historyOnly && !index && !previous?.length && options.onHistoryFiles && options.onReplyFiles);
    let local;
    try {
      local = options.onReplyFiles
        ? await api.outputs(ref, historyFirst ? { replyFiles: true, historyFirst: true } : { replyFiles: true })
        : await api.outputs(ref);
      if (historyFirst && local?.ok !== false && local?.pendingPackages === true) {
        // Only the complete index may reconcile task receipts and plugin packages.
        const first = await withTaskOutputs(local, []);
        if (options.isCurrent?.() === false) return [];
        options.onReplyFiles(asFiles(local.replyFiles));
        options.onHistoryFiles(first);
        if (options.isCurrent?.() === false) return [];
        local = await api.outputs(ref, { replyFiles: true });
      }
    } catch (error) { if (!index) throw error; }
    if (historyFirst && options.isCurrent?.() === false) return [];
    if (!local || local.ok === false) {
      // An unavailable working directory does not invalidate delivery receipts
      // already read from the selected conversation's independent local index.
      if (!index) throw Error('成果索引暂时不可用');
      local = { artifacts: [] };
    }
    if (Array.isArray(local.replyFiles)) options.onReplyFiles?.(local.replyFiles);
    if (!index) return withTaskOutputs(local, taskIds, previous, hub, options);
    const receipts = new Map(Object.entries(index.tasks || {}));
    const lookup = { listAttachments: taskId => receipts.get(taskId) || [] };
    const initial = await withTaskOutputs(local, taskIds, previous, lookup, options);
    const missing = [...new Set(taskIds)].filter(id => id && !index.indexedTaskIds?.includes(id));
    if (!missing.length || !api.requirementDeliveryReceipts || options.isCurrent?.() === false) return initial;
    // Later pulls may already display receipts recovered by this preview.
    // Avoid repainting its older opening snapshot while they are read again.
    if (!previous?.length) options.onLocal?.(initial);
    const fetched = await Promise.all(missing.map(async id => {
      try {
        const result = await api.requirementDeliveryReceipts(ref, id);
        if (!result?.ok || !Array.isArray(result.rows)) return false;
        receipts.set(id, result.rows);
        return true;
      } catch (_) { return false; }
    }));
    return fetched.some(Boolean) && options.isCurrent?.() !== false
      ? withTaskOutputs(local, taskIds, previous, lookup, options) : initial;
  }
  async function withTaskOutputs(local, taskIds, previous, hub, { conversationId = '', currentTurnId = '', historyOnly = false, onHistoryFiles } = {}) {
    // `artifacts` is intentionally a compact primary list (for example an
    // HTML entry point and an archive).  Cloud tasks can also return the
    // supporting files that make that entry point usable.  Keep those files
    // as a separate fallback and promote only rows that the Hub explicitly
    // identifies as deliverables; this avoids leaking validation screenshots
    // or arbitrary workspace files into a result card.
    // Preserve the compact-index semantics: an explicitly present `artifacts`
    // array is authoritative (including an intentionally empty array).  Older
    // sessions only expose `files`, so keep that compatibility fallback when
    // no artifact index was written at all.
    const files = Array.isArray(local.artifacts) ? local.artifacts.slice() :
      Array.isArray(local.deliverables) && local.deliverables.length ? local.deliverables.slice() :
        asFiles(local.files);
    const allLocalFiles = asFiles(local.files);
    if (local.delivery?.presentation === 'summary' || local.deliveryPresentation === 'summary' ||
        local.deliveryMode === 'git' || local.codeDelivery) {
      return files.map(file => ({ ...file, primary: false }));
    }
    const ids = [...new Set(taskIds)].filter(Boolean);
    // Local history has already been verified. Only display the compact
    // inventory here, never cloud files that still need a matching receipt.
    if (historyOnly && ids.length && !previous?.length && local.artifacts?.length &&
        !Array.isArray(local.cloudOutputs) && typeof hub?.listAttachments === 'function')
      onHistoryFiles?.(files);
    const tasks = await Promise.all(ids.map(async taskId => {
      if (!hub || typeof hub.listAttachments !== 'function') return [];
      try {
        const rows=await hub.listAttachments(taskId);
        return (rows || []).filter(row => {
          if (!isOutput(row)) return false;
          const meta = rowEvidenceMeta(row);
          if (meta.conversationId && conversationId && meta.conversationId !== conversationId) return false;
          return !historyOnly || Boolean(conversationId && meta.conversationId === conversationId && meta.identifier);
        }).map(row=>({
          // Keep the server's role/evidence metadata on the opaque client
          // entry. Cloud attachment rows predate `primary`; deriving it from
          // role prevents validation screenshots from becoming deliverables,
          // while a declared output image remains a user-visible result.
          ...(() => {
            const meta = rowEvidenceMeta(row);
            const evidence = isValidationEvidence(row);
            const role = String(row.role || '').toLowerCase();
            const publishedTurnId = conversationId && meta.conversationId === conversationId && String(meta.submissionId || meta.identifier || '');
            return {
              ...(publishedTurnId ? { publishedTurnId } : {}),
              changedInTurn: role === 'output' && (!publishedTurnId || publishedTurnId === currentTurnId),
              primary: !evidence && String(meta.category || row.category || '') !== 'supporting' &&
                (row.primary == null ? role === 'output' : row.primary !== false),
              processEvidence: evidence,
              evidenceMeta: meta,
              category: meta.category || row.category || '',
            };
          })(),
          artifactId:taskOutputId(taskId, row.id),
          taskId, attachmentId:row.id, name:row.filename, relative:row.filename,
          size:row.size, at:Number(row.createdAt)||Date.parse(row.createdAt||'')||0,
          sha256:row.sha256 || row.evidenceMeta?.sha256,
          // Task outputs are immutable remote deliverables. Mark the current
          // output explicitly so a generated HTML site is opened once in the
          // right-side workbench as soon as the cloud task settles.
          kind:'task-file', sourceRef:row.sourceRef||'', role:row.role, round: Number(row.evidenceMeta?.round) || 0,
        }));
      } catch (error) {
        if ([401, 403, 404].includes(Number(error?.status || error?.statusCode))) return [];
        return (previous || []).filter(file => file.taskId === taskId &&
          (!historyOnly || file.publishedTurnId && file.evidenceMeta?.conversationId === conversationId));
      }
    }));
    // A settled cloud task is copied into the passive view's local result
    // directory. Merge its attachment metadata without retaining taskId on
    // the local entry: openOutput must use the local artifact IPC path rather
    // than opening the Hub's attachment URL as a system download.
    const proofs = Array.isArray(local.cloudOutputs) ? local.cloudOutputs : [];
    // Cloud-session local rows require main-process proof; matching name and size alone are insufficient.
    // For local sessions, the workspace is the device's authoritative file source.
    const cloudConversation = Array.isArray(local.cloudOutputs);
    const remote = [];
    const newest = new Map();
    const claimed = new Set();
    tasks.flat().forEach(row => {
      // Native requirement uploads are immutable and a later submission
      // may publish another index.html for the same task.
      const id = JSON.stringify([row.taskId, row.publishedTurnId || '', normalize(row.relative).toLowerCase()]);
      if (!newest.has(id) || row.at >= newest.get(id).at) newest.set(id, row);
    });
    [...newest.values()].forEach(row => {
      // A filename is not proof of origin. Only the main process can attest
      // that these exact task/attachment bytes were materialized locally.
      const proof = proofs.find(item => item.taskId === row.taskId && item.attachmentId === row.attachmentId &&
        normalize(item.relative) === normalize(row.relative) && Number(item.size) === Number(row.size));
      let exact = proof && files.find(file => file.artifactId === proof.artifactId);
      // Supporting files are available from the trusted local index, but
      // should enter the visible result set only when a matching remote
      // deliverable proves that they belong to this cloud task.
      if (!exact && proof) {
        const supplemental = allLocalFiles.find(file => normalize(file.relative) === normalize(proof.relative));
        if (supplemental) {
          exact = supplemental;
          files.push(supplemental);
        }
      }
      const local = exact;
      if (local && !local.taskId) {
        local.remoteMaterialized = true;
        local.cloudTaskId = row.taskId;
        local.remoteAttachmentId = row.attachmentId;
        local.role = row.role || local.role || 'output';
        local.processEvidence = Boolean(local.processEvidence || row.processEvidence);
        local.primary = row.primary && !local.processEvidence;
        local.evidenceMeta = row.evidenceMeta;
      } else if (row.publishedTurnId) {
        // Name and size do not establish that a mutable local path still
        // contains this submission's bytes. Open the immutable attachment.
        remote.push(row);
      } else if (!local && !cloudConversation) {
        // Local-session delivery sync has no proof receipt, but its workspace is authoritative.
        // A unique name-and-size match can identify the local and remote rows for the same
        // upload. Retain attachment identity on the local row for library and task scoping,
        // then remove the remote duplicate so opening resolves to local bytes rather than a Hub URL.
        // Do not pair ambiguous local rows with identical names and sizes.
        const name = normalize(row.relative);
        const size = Number(row.size) || 0;
        const match = candidates => (candidates || []).filter(file => !file.taskId && !claimed.has(file) &&
          normalize(file.relative || file.name || file.path || '') === name &&
          (Number(file.size) || 0) === size && size > 0);
        let pair = match(files);
        if (pair.length !== 1) pair = match(allLocalFiles);
        if (pair.length === 1) {
          const found = pair[0];
          claimed.add(found);
          // A fallback match may exist only in local.files, outside the compact artifacts list.
          // Add the matched row to the result so successful pairing cannot hide the delivery.
          if (!files.includes(found)) files.push(found);
          found.remoteMaterialized = true;
          found.taskId = row.taskId;
          found.attachmentId = row.attachmentId;
          found.remoteAttachmentId = row.attachmentId;
          found.role = row.role || 'output';
          found.processEvidence = Boolean(found.processEvidence || row.processEvidence);
          found.primary = row.primary && !found.processEvidence;
          found.evidenceMeta = row.evidenceMeta;
          found.round = row.round;
        } else remote.push(row);
      } else remote.push(row);
    });
    return [...files, ...remote];
  }
  const materializePending = new Map();
  async function materialize(file, api, ref, { previewOnly = false } = {}) {
    if (!file?.cloudPending) return file;
    if (!api?.cloud?.materialize || !ref) throw Error('云端成果暂时无法保存，请重新打开会话后再试');
    const id = JSON.stringify([ref, file.taskId, file.attachmentId, previewOnly]);
    if (materializePending.has(id)) return materializePending.get(id);
    const pending = (async () => {
      const result = await api.cloud.materialize(ref, { taskId: file.taskId, attachmentId: file.attachmentId, ...(previewOnly ? { previewOnly: true } : {}) });
      if (!result?.ok || !result.artifact?.artifactId) throw Error(result?.reason || '云端成果保存失败，请重试');
      const local = { ...file, ...result.artifact, remoteMaterialized: true,
        cloudTaskId: file.taskId, remoteAttachmentId: file.attachmentId,
        materializedArtifacts: Array.isArray(result.artifacts) ? result.artifacts : [result.artifact] };
      delete local.taskId; delete local.attachmentId; delete local.cloudPending;
      return local;
    })().finally(() => materializePending.delete(id));
    materializePending.set(id, pending); return pending;
  }
  async function openTaskFile(file, hub, bridge) {
    if (!file || !file.taskId || !file.attachmentId) return false;
    if (file.cloudPending) throw Error('云端成果正在准备，请稍后重试');
    const rows=await hub.listAttachments(file.taskId);
    const row=(rows||[]).find(item=>item.id===file.attachmentId && isOutput(item));
    if(!row)throw Error('这份成果暂时不可用，请刷新后重试');
    // A fresh authorized attachment listing mints the short-lived ticket.
    // Neither ticket nor arbitrary executor paths are rendered in the message.
    if(!/^\/(?:api\/v1\/)?attachments\/[^/?#]+\?/.test(row.url||''))throw Error('成果地址无效');
    const url=hub.attachmentUrl(row);
    if(!/^https?:\/\//i.test(url))throw Error('成果地址无效');
    const filename = row.filename || file.name || '\u6210\u679c';
    // The main process owns the authorized download and system-app handoff.
    // This keeps office/archive outputs out of the right-side renderer while
    // still opening them with Excel/PowerPoint/Word or the user's configured app.
    if (bridge && typeof bridge.previewAttachment === 'function') {
      const result = await bridge.previewAttachment({ url, filename });
      if (result && result.ok === false && !result.canceled) throw Error(result.reason || '\u65e0\u6cd5\u6253\u5f00\u6210\u679c');
      return result?.canceled ? false : true;
    }
    // Older clients do not expose the handoff bridge. Keep the explicit save
    // dialog as a compatibility fallback so the file remains recoverable.
    if(!bridge || typeof bridge.downloadAttachment !== 'function') throw Error('\u8bf7\u5347\u7ea7\u5ba2\u6237\u7aef\u540e\u91cd\u8bd5');
    const result=await bridge.downloadAttachment({url,filename});
    if(result && result.ok===false && !result.canceled)throw Error(result.reason||'\u65e0\u6cd5\u4fdd\u5b58\u6210\u679c');
    return true;
  }
  const materializeTaskPending = new Map();
  async function materializeTask(file, api, ref, { previewOnly = false } = {}) {
    if (!file?.taskId || !file.attachmentId) throw Error('这份成果无法保存到本地');
    const bridge = global.soduWorkAPI;
    if (!bridge || typeof bridge.attachmentMaterialize !== 'function') throw Error('请升级客户端后重试');
    const id = JSON.stringify([ref, file.taskId, file.attachmentId, previewOnly]);
    if (materializeTaskPending.has(id)) return materializeTaskPending.get(id);
    const pending = (async () => {
      const result = await bridge.attachmentMaterialize({ ref, taskId: file.taskId, attachmentId: file.attachmentId, ...(previewOnly ? { previewOnly: true } : {}) });
      if (!result?.ok) throw Error(result?.reason || '成果保存失败，请重试');
      const mine = (result.artifacts || []).find(item => String(item.attachmentId || '') === String(file.attachmentId));
      if (!mine) throw Error('成果未完整保存，请重试');
      // Temporary attachment artifactId values such as task-output: are not local index IDs.
      // Remove them before routing to prevent lookups of nonexistent local artifacts.
      const local = { ...file, ...mine, artifactId: '', remoteMaterialized: true,
        cloudTaskId: file.taskId, remoteAttachmentId: file.attachmentId };
      delete local.cloudPending;
      return local;
    })().finally(() => materializeTaskPending.delete(id));
    materializeTaskPending.set(id, pending); return pending;
  }
  function liveFilesChanged(event, before) {
    const after = event.snapshot;
    if (!after || after.localReplica || !['tool', 'tool-end', 'changed'].includes(event.kind) ||
        !(after.status === 'streaming' || after.execution?.running)) return false;
    const user = (after.messages || []).findLastIndex(message => message?.role === 'user');
    // Unknown tools and failed commands can still leave previewable files behind.
    const completed = (after.tools || []).filter(tool => tool?.id && ['done', 'error', 'cancelled'].includes(tool.state) &&
      Number(tool.after || 0) >= user && !['read', 'search', 'think'].includes(tool.toolKind) &&
      !/^(?:read(?:_file)?|list_directory|ls|glob|grep|web_search|think|update_plan)$/i.test(tool.name));
    if (!completed.length) return false;
    const previous = new Set((before?.tools || []).filter(tool => ['done', 'error', 'cancelled'].includes(tool?.state)).map(tool => tool.id));
    return completed.some(tool => !previous.has(tool.id));
  }
  function shouldRefresh(event, before) {
    const after=event.snapshot||{}, execution=after.execution||{}, previous=before?.execution||{};
    // Delivery receipts can arrive after the session's settled publication
    // (the local writer flushes the artifact index asynchronously). Treat the
    // receipt as a first-class refresh signal so cards and automatic preview
    // see the final materialized files without relying on a later snapshot.
    if(['settled','task-message','plugin-debug','delivery-sync'].includes(event.kind)) return true;
    // The first idle scan can precede the final package check. Refresh the
    // trusted index even if the reply and conversation status did not change.
    if (event.kind === 'plugin-validation' && after.status === 'idle' && !execution.running && !after.localReplica) return true;
    // Pi publishes its completed filesystem journal after freezing this turn's files.
    // A previous idle snapshot may have indexed the workspace before that publication.
    if (event.kind === 'file-changes' || event.kind === 'turn-finished' || event.kind === 'snapshot') {
      const journal = after.fileChanges || execution.fileChanges;
      const hasChanges = value => Boolean(value?.files?.length || value?.stats?.total || value?.truncated);
      // A live view can first see the completed journal on the final event or
      // the post-attach snapshot, after its idle scan returned an empty index.
      const prior = before?.fileChanges || previous.fileChanges;
      if (hasChanges(journal) && (event.kind === 'file-changes' ||
          !after.localReplica && after.status === 'idle' && journal.turnId &&
          (event.kind === 'turn-finished' || !hasChanges(prior) || journal.turnId !== prior.turnId))) return true;
    }
    if(['streaming','running','queued'].includes(before?.status) &&
        !['streaming','running','queued'].includes(after.status))return true;
    if(previous.running && !execution.running)return true;
    // Attaching can miss every live frame of a turn. An idle catch-up read
    // can therefore contain a completed reply absent from the opening index.
    if (event.kind === 'snapshot' && after.status === 'idle') {
      const reply = after.messages?.at(-1), old = before?.messages?.at(-1);
      if (reply?.role === 'assistant' && reply.done !== false) {
        const text = message => message?.blocks?.findLast(block => block.kind === 'text')?.text || message?.text || '';
        if (old?.role !== 'assistant' || old.done === false || reply.completedAt !== old.completedAt ||
            (after.history?.messageEnd ?? after.messages.length) !== (before.history?.messageEnd ?? before.messages.length) ||
            text(reply) !== text(old)) return true;
      }
    }
    const changed=(execution.taskExecutions||[]).some(row=>
      ['completed','failed','stopped','waiting'].includes(row.status) &&
      !(previous.taskExecutions||[]).some(old=>old.taskId===row.taskId && old.runId===row.runId && old.status===row.status));
    return changed;
  }
  // Session switches reuse identical text nodes via patchList; entries are
  // keyed by (ref + files) signatures so they can never leak across sessions,
  // and the WeakMap drops entries for replaced nodes on its own.
  function resetDecorateCache() {
    decorateMemo = null;
    imageQueue?.reset();
    imageQueue = null;
  }
  const api={presentDeliveryPaths,filesForTurn,deliveryTurns,scoped,taskOutputId,fileTarget,workspaceFileTarget,workspaceJournalMatcher,markdownPath,packageLink,mergeFileChanges,archivedJournalWebsite,mentions,linkify,decorate,sanitize,load,taskAttachment,openTaskFile,materialize,materializeTask,shouldRefresh,liveFilesChanged,
    isImage,isVideo,readPreview,imageUrl,videoUrl,hydrateImages,hydrateVideos,recoverMediaLines,restorePreviousImages,
    isPluginDraft,pluginDrafts,connectorDrafts,failedPluginDrafts,mediaCarryCheck,_supersededDraftCard:supersededDraftCard,_claimInlineMedia:claimInlineMedia,
    _buildLinkIndex:buildLinkIndex,_decorateStateSignature:decorateStateSignature,resetDecorateCache};
  global.ChatOutputLinks=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);
