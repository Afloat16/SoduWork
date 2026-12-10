'use strict';

const detail = require('./tool-detail');
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 4000;
const INLINE_BYTES = 4096;
const terminal = new WeakMap();

function bound(session) {
  return Boolean(session?.taskId || session?.taskRef || session?.activeTaskId || session?.taskIds?.length ||
    session?.taskBindings?.length || session?.acceptanceSession === true);
}
function cursor(options) {
  const value = options?.toolBefore;
  if (value == null) return null;
  if (typeof value !== 'string' || !value || value.length > 4096) throw Error('工具历史游标无效');
  return value;
}

// A receipt's arguments and results remain available through toolDetail(id).
// Keep names, provenance, and the path/command excerpt needed by the cards.
function brief(tool) {
  const keys = ['id','callId','name','state','scope','after','sourceAgent','toolKind','isError','startedAt','updatedAt',
    'lastProgressAt','endedAt','cancelReason','readImageCount','readImagesTruncated','detailSummary','detailVersion'];
  const out = { detailsDeferred: true };
  for (const key of keys) if (tool[key] != null) out[key] = tool[key];
  if (tool.readImages?.length) out.readImageCount = tool.readImages.length;
  if (!out.detailVersion) out.detailVersion = String(tool.updatedAt || tool.endedAt || tool.state || '');
  const args = {};
  for (const key of ['path','filePath','file_path','command','pattern','query'])
    if (typeof tool.args?.[key] === 'string') args[key] = tool.args[key].slice(0, 320);
  out.args = args;
  return out;
}

// A Runner snapshot may shallow-copy the receipt while retaining its recorded
// arguments. Native terminal revisions and direct scalar references detect
// in-place updates without traversing or encoding historical payloads.
function encoded(tool) {
  const args = tool.args, key = args && typeof args === 'object' ? args : tool;
  const settled = tool.state !== 'running';
  let signature;
  if (settled) {
    signature = [tool.id, tool.after, tool.name, tool.state, tool.callId, tool.sourceAgent, tool.isError, tool.toolKind,
      tool.scope, tool.startedAt, tool.updatedAt, tool.lastProgressAt, tool.endedAt, tool.detailVersion, tool.detailsDeferred,
      tool.readImages, tool.readImages?.length, tool.readImageCount, tool.readImagesTruncated,
      tool.detailSummary, tool.result, tool.partial, tool.cancelReason, tool.serviceUrl, tool.previewUrl, tool.services, tool.port, tool.host, args?.edits?.length,
      ...(args && typeof args === 'object' ? Object.entries(args).flat() : [args])];
    const old = terminal.get(tool) || terminal.get(key);
    if (old && old.signature.length === signature.length && old.signature.every((v, i) => v === signature[i])) return old;
  }
  const large = [tool.result, tool.partial, args?.content, args?.text, args?.newText, args?.oldText, args?.patch]
    .some(value => typeof value === 'string' && value.length > INLINE_BYTES);
  let item = large ? brief(tool) : detail.project(tool);
  let size = Buffer.byteLength(JSON.stringify(item)) + 1;
  if (!large && size > INLINE_BYTES) { item = brief(item); size = Buffer.byteLength(JSON.stringify(item)) + 1; }
  const value = { item, size, signature };
  if (settled) { terminal.set(key, value); if (key !== tool) terminal.set(tool, value); }
  return value;
}

function page(tools, start, end, before, { retainRunning = end === null, maxBytes = MAX_BYTES } = {}) {
  const selected = [];
  let found = !before, more = false, bytes = 2;
  for (let i = tools.length - 1; i >= 0; i--) {
    const tool = tools[i];
    if (!tool) continue;
    const at = Number(tool.after) || 0;
    if ((at < start || end !== null && at >= end) && !(retainRunning && tool.state === 'running')) continue;
    if (!found) {
      if (tool.id === before) found = true;
      continue;
    }
    if (selected.length === MAX_ROWS) { more = true; break; }
    const { item, size } = encoded(tool);
    if (size + bytes > maxBytes) {
      if (!selected.length) throw Error('单条工具记录超过历史显示上限');
      more = true; break;
    }
    selected.push(item); bytes += size;
  }
  selected.reverse();
  return { tools: selected, before: more ? selected[0].id : null };
}

// Results from consecutive native execution segments form one ordered window.
// A partial later segment must finish paging before any earlier segment is sent.
function join(earlier, later) {
  const candidates = later?.before ? later.tools : [...(earlier?.tools || []), ...(later?.tools || [])];
  const result = page(candidates, 0, null, null);
  if (!result.before && (later?.before || earlier?.before)) result.before = result.tools[0]?.id || null;
  return result;
}

module.exports = { bound, cursor, page, brief, join, MAX_BYTES };
