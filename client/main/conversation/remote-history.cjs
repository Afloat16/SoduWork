'use strict';

// A Hub-backed view is remote even when the assigned Runner is a personal
// computer. Its local playback cache must never become a new chat's cwd.
function locationFields(target) {
  const computer = target?.runnerKind === 'work-computer';
  const name = computer ? '我的电脑' : '云端环境';
  return { cloud: true, locationMode: 'remote', location: computer ? 'work-computer' : 'cloud',
    workspaceName: name, workspaceLabel: target?.runnerName || target?.host || name, cwd: '' };
}

const terminal = new Set(['done', 'completed', 'failed', 'stopped', 'interrupted', 'cancelled', 'canceled', 'error']);
const active = new Set(['running', 'queued', 'dispatching']);
function directoryState(value, fallback = 'queued') {
  const state = String(value || '').trim().toLowerCase();
  return active.has(state) || terminal.has(state) ? state : fallback;
}

module.exports = { locationFields, directoryState, isActive: state => active.has(state), isTerminal: state => terminal.has(state) };
