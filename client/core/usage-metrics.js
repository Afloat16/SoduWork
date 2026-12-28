'use strict';

(function (global) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

  function runtimeName(row, overview) {
    const key = row.agent;
    if (!key || key === 'unknown' || key === 'app-ai') return '';
    const names = overview.agentNames || {};
    if (Object.hasOwn(names, key) && names[key]) return names[key];
    // Older summaries may lack the display-name map. Match known IDs exactly.
    const labels = global.AgentBrand?.LABELS || {};
    return key !== 'custom' && Object.hasOwn(labels, key) ? labels[key] : '';
  }

  function agentKind(row, overview) {
    if (row.agent === 'app-ai') return 'direct';
    return runtimeName(row, overview) ? 'runtime' : 'unidentified';
  }

  function otherAgentTokens(overviews) {
    const totals = {direct: 0, unidentified: 0};
    for (const overview of overviews) {
      for (const row of overview.byAgent || []) {
        const kind = agentKind(row, overview);
        if (kind !== 'runtime') totals[kind] += count(row.tokens) || 0;
      }
    }
    return totals;
  }

  function rank(overviews, dimension) {
    const groups = new Map();
    for (const overview of overviews.filter(Boolean)) {
      const scene = dimension === 'scene';
      for (const row of (scene ? overview.bySource : overview.byAgent) || []) {
        let key, label;
        if (scene) {
          key = row.key;
          label = row.label;
        } else if (dimension === 'model') {
          key = JSON.stringify([row.provider || '', row.modelRef || row.model || '']);
          label = row.model || '未知模型';
        } else {
          if (agentKind(row, overview) !== 'runtime' || !count(row.tokens)) continue;
          key = row.agent;
          label = runtimeName(row, overview);
        }
        const group = groups.get(key);
        const tokens = count(row.tokens) || 0;
        if (group) {
          group.tokens += tokens;
          // One conversation may span models, runtimes or funding sources.
          // The grouped rows do not carry session IDs for deduplication.
          group.sessions = undefined;
        } else {
          groups.set(key, { key, label, tokens, sessions: count(row.sessions) });
        }
      }
    }
    return [...groups.values()].sort((a,b) => b.tokens - a.tokens || String(a.label).localeCompare(String(b.label)));
  }

  // Each source has its own identity space. Older responses can be truncated
  // mid-operation, so never infer a group from time, title or model.
  function recentWork(rows, source, complete) {
    if (!complete) return rows;
    const groups = new Map();
    for (const row of rows) {
      const id = source === 'local' ? row.sourceId : row.eventId;
      const key = id ? JSON.stringify([row.sourceType, id]) : row;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return Array.from(groups.values(), parts => {
      const first = parts[0]; // Both readers deliver newest first.
      if (parts.length === 1) return first;
      const result = { ...first, parts };
      const measured = parts.filter(row => count(row.tokens) !== undefined &&
        !(row.tokens === 0 && row.quality === 'unknown'));
      result.incomplete = measured.length !== parts.length;
      for (const field of ['tokens','input','output','cacheRead','cacheWrite','reasoning','requests','durationMs','costMicrousd']) {
        const values = ['requests','durationMs','costMicrousd'].includes(field) ? parts : measured;
        result[field] = values.length && values.every(row => count(row[field]) !== undefined)
          ? values.reduce((total,row) => total + row[field], 0) : null;
      }
      result.costKnown = parts.every(row => row.costKnown && row.currency === first.currency);
      if (parts.some(row => row.quality !== first.quality)) result.quality = 'mixed';
      result.multipleModels = parts.some(row => row.model !== first.model || row.modelRef !== first.modelRef || row.provider !== first.provider);
      result.multipleAgents = parts.some(row => row.agent !== first.agent);
      return result;
    });
  }

  function quotaPeriods(quota) {
    if (!quota || typeof quota.enabled !== 'boolean') return [];
    const period = { period: quota.period, resetAt: quota.resetsAt, expiresAt: quota.expiresAt };
    const unlimited = quota.totalLimited === false || quota.enabled === false;
    const rows = [{ ...period, label: quota.planName || '总额度',
      limit: unlimited ? null : count(quota.limit), used: count(quota.used),
      remaining: unlimited ? null : count(quota.remaining) }];
    for (const model of quota.models || []) {
      rows.push({ ...period, label: [model.provider, model.model].filter(Boolean).join(' · '),
        limit: count(model.limit), used: count(model.used), remaining: count(model.remaining) });
    }
    return rows;
  }

  const metrics = { recentWork, rank, quotaPeriods, runtimeName, agentKind, otherAgentTokens };
  if (typeof module !== 'undefined' && module.exports) module.exports = metrics;
  else global.SoduWorkUsageMetrics = metrics;
})(globalThis);
