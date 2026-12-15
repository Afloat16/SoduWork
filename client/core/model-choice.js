/* A modality-qualified choice is never a text completion model name. */
(function (global) {
  'use strict';
  const PREFIX = 'image::';
  function imageKey(row) { return PREFIX + String(row.providerId || '') + '::' + String(row.name || ''); }
  function imageChoice(value) {
    if (typeof value !== 'string' || !value.startsWith(PREFIX)) return null;
    const split = value.indexOf('::', PREFIX.length);
    if (split < 0) return null;
    const providerId = value.slice(PREFIX.length, split), name = value.slice(split + 2);
    return providerId && name ? { providerId, name } : null;
  }
  // A local reference includes a 48-character provider and up to 160 model
  // characters, each of which may occupy nine percent-encoded ASCII bytes.
  function nameLimit(value) { return typeof value === 'string' && value.trim().startsWith('local:') ? 1500 : 300; }
  // Only the account-bound Runner can confirm an implicit native selection.
  function codexDefaultAvailable(catalog) {
    return catalog?.ok === true && catalog.catalogAvailable === false &&
      catalog.nativeDefaultAvailable === true && !catalog.upgradeState && Array.isArray(catalog.models) && !catalog.models.length;
  }
  const VENDOR_PREFIX = 'vendor::';
  function vendorModelRef(agent, id) {
    return typeof agent === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(agent) &&
      typeof id === 'string' && /^(?:[a-zA-Z0-9][a-zA-Z0-9_./:@+-]{0,159})?$/.test(id)
      ? VENDOR_PREFIX + agent + '::' + id : '';
  }
  function parseVendorModelRef(value) {
    if (typeof value !== 'string' || !value.startsWith(VENDOR_PREFIX)) return null;
    const sep = value.indexOf('::', VENDOR_PREFIX.length);
    if (sep < 0) return null;
    const agent = value.slice(VENDOR_PREFIX.length, sep), id = value.slice(sep + 2);
    return vendorModelRef(agent, id) === value ? { agent, id } : null;
  }
  function managedEfforts(row, adapterLevels, supportedModels) {
    if (!row || !Array.isArray(adapterLevels)) return [];
    const m = { ...row.config, ...row };
    const wireModel = m.wireModelId || m.modelName || m.id || m.name;
    if (supportedModels) {
      if (!Object.hasOwn(supportedModels, wireModel) || !Array.isArray(supportedModels[wireModel])) return [];
      adapterLevels = adapterLevels.filter(level => supportedModels[wireModel].includes(level));
    }
    if (m.supportsReasoningEffort === false || m.thinkingMode === 'none' || m.reasoning === false) return [];
    const available = m.thinkingLevels || m.reasoningLevels;
    const map = m.thinkingLevelMap || {};
    if (!Array.isArray(available) && !Object.keys(map).length && m.reasoning !== true &&
        !['always', 'controllable'].includes(m.thinkingMode)) return [];
    const glm = /(?:^|\/)glm[-_]?5[._]3(?:[-_]?flash)?$/i.test(wireModel || '');
    return ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].filter(level =>
      adapterLevels.includes(level) && map[level] !== null && (!glm || ['low', 'high', 'max'].includes(level)) &&
      (Array.isArray(available) ? available.includes(level) :
        map[level] !== undefined || ['low', 'medium', 'high'].includes(level)));
  }
  const api = { imageKey, imageChoice, nameLimit, codexDefaultAvailable,
    vendorModelRef, parseVendorModelRef, VENDOR_PREFIX, managedEfforts };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.SoduWorkModelChoice = api;
})(typeof window !== 'undefined' ? window : globalThis);
