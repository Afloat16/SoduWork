/* Place trusted plugin drafts beside the final reply that produced this revision. */
(function (global) {
  'use strict';
  const epoch = value => Number(value) || Date.parse(value || '') || 0;
  const userTime = message => message?.role === 'user' ? epoch(message.sentAt || message.timestamp) : 0;
  // Provider assistant.timestamp is generation start, never completion.
  const completion = message => message?.role === 'assistant' && message.done !== false ? epoch(message.completedAt) : 0;
  const messageIndex = node => {
    const match = /^message:(\d+)$/.exec(node.dataset.chatNode || '');
    return match ? Number(match[1]) : -1;
  };
  // message:N is window-local; only the snapshot's original index can identify cards across windows.
  function ownerIndex(node, snapshot) {
    const index = messageIndex(node);
    if (index < 0) return '';
    const absolute = snapshot?.history?.messageIndices?.[index];
    return String(Number.isInteger(absolute) ? absolute : (Number(snapshot?.history?.messageStart) || 0) + index);
  }
  function matchesOwner(card, message, snapshot) {
    const owner = card.dataset?.pluginDraftOwner;
    return owner == null || owner === '' || owner === ownerIndex(message, snapshot);
  }
  function target(file, snapshot, messages) {
    const at = epoch(file.pluginRevisionAt || file.at), history = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
    const starts = history.flatMap((message, index) => message?.role === 'user' ? [index] : []);
    const leadingTime = epoch(snapshot?.history?.leadingUserSentAt);
    if (leadingTime && history[0]?.role === 'assistant') starts.unshift(-1);
    if (!starts.length) return history.length ? null : undefined; // Pre-snapshot callers retain the legacy fallback.
    const clocks = history.map(message => userTime(message) || completion(message));
    const turns = starts.map((index, position) => {
      const next = starts[position + 1] ?? history.length;
      const lastReply = history.slice(index + 1, next).filter(message => message?.role === 'assistant').at(-1);
      const before = clocks.slice(0, index).filter(time => time > 0);
      const after = clocks.slice(next).filter(time => time > 0);
      return { index, next, lastReply,
        lower: (index === -1 ? leadingTime : userTime(history[index])) || (before.length ? Math.max(...before) : -Infinity),
        upper: completion(lastReply) || (after.length ? Math.min(...after) : Infinity),
      };
    });
    // Preserve every user boundary. Unknown intervals overlap instead of
    // silently assigning their files to the preceding dated user.
    const possible = turns.filter(turn => !at || (at >= turn.lower && at <= turn.upper));
    const belongs = (node, turn) => messageIndex(node) > turn.index && messageIndex(node) < turn.next;
    let owner = possible.length === 1 ? possible[0] : null;
    if (!owner) {
      const key = String(file.artifactId || file.path || '');
      const mentioned = possible.filter(turn => messages.some(node => belongs(node, turn) &&
        [...node.querySelectorAll('[data-open-app]')].some(link => link.dataset.openApp === key)));
      if (mentioned.length === 1) owner = mentioned[0];
    }
    if (owner?.lastReply?.done === false) return false; // Known unfinished work waits for its final reply.
    // No unique evidence: retain a standalone session entry, never label it
    // as the latest unrelated reply's output.
    return owner ? messages.filter(node => belongs(node, owner) && node.dataset.deliveryFinal === 'true').at(-1) || null : null;
  }
  function installChecksum(file) {
    if (file?.pluginDraft && !file.pluginSuperseded && !file.versionId && !file.taskId &&
        file.pluginValidation?.state === 'ready' && file.pluginInstallable !== false) return file.pluginValidation.checksum;
  }
  async function installedPlugins(plugins) {
    // The host checksum includes key, version and resources. A changed draft with the
    // same version must still reach the conflict check when the user reviews it.
    const installed = new Set();
    try {
      const catalog = await plugins.list({ includeDisabled: true, versionChecksumsOnly: true });
      if (catalog?.ok === false || !Array.isArray(catalog?.items)) return;
      for (const row of catalog.items) if (row?.checksum && !row.builtIn) installed.add(row.checksum);
      return installed;
    } catch { return undefined; } // A failed refresh is not evidence of removal.
  }
  async function withInstallState(files, plugins, api) {
    const catalog = plugins?.list && files.some(file => installChecksum(file) && !file.skillPackage)
      ? installedPlugins(plugins) : undefined;
    return Promise.all(files.map(async file => {
      const checksum = installChecksum(file);
      if (!checksum) return file;
      if (!file.skillPackage) {
        const installed = await catalog;
        return installed ? { ...file, pluginInstalled: installed.has(checksum) } : file;
      }
      if (!api?.mySkills || !file.pluginName) return file;
      try {
        // Verify the actual local files, including resources, even for a disabled skill.
        const { skills } = await api.mySkills({ deviceOnly: true, verifyName: file.pluginName });
        if (!Array.isArray(skills)) return file;
        const match = skills.find(row => row?.name === file.pluginName && row.scope === 'personal' &&
          !row.builtIn && row.installed !== false && row.checksum === checksum);
        return { ...file, pluginInstalled: !!match, skillEnabled: match?.enabled };
      } catch { return file; }
    }));
  }
  global.ChatPluginDraftPlacement = { target, ownerIndex, matchesOwner, installChecksum, withInstallState };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.ChatPluginDraftPlacement;
})(typeof window !== 'undefined' ? window : globalThis);
