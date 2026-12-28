/* Pure helpers shared by the Pi session loader and history projection. */
const path = require('path');
const attachmentContract = require('./attachment-contract');
const inputContext = require('./input-context.cjs');
const clientRoot = path.dirname(path.dirname(__dirname));
const localEntry = path.join(clientRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');

function entryCandidates(app) {
  const out = [];
  if (app && app.isPackaged) {
    out.push(path.join(require('../agent-runtime/process-context').current()?.resourcesPath || process.resourcesPath, 'pi', 'node_modules', '@earendil-works',
      'pi-coding-agent', 'dist', 'index.js'));
  }
  out.push(localEntry);
  if (process.env.APPDATA) {
    out.push(path.join(process.env.APPDATA, 'npm', 'node_modules',
      '@earendil-works', 'pi-coding-agent', 'dist', 'index.js'));
  }
  return out;
}

function openArchive(sdk, file) {
  // Since Pi 1.8, omitting sessionDir redirects new branches to the cwd-based
  // default instead of keeping them alongside the account's existing archive.
  return sdk.SessionManager.open(file, path.dirname(file));
}

function explain(error) {
  const message = String((error && error.message) || error || '');
  if (message.includes('markAsUncloneable')) {
    return '\u0041\u0049 \u5bf9\u8bdd\u9700\u8981 Electron 35 \u6216\u66f4\u65b0\u7684\u7248\u672c\uff08\u5f53\u524d Node ' + process.versions.node +
      '\uff0cpi \u4f9d\u8d56\u7684 undici \u8981 Node 22 \u7684 API\uff09\u3002\u539f\u8bdd\uff1a' + message;
  }
  if (message.includes('Cannot find module') || message.includes('ERR_MODULE_NOT_FOUND')) {
    return '\u8fd9\u53f0\u673a\u5668\u4e0a\u6ca1\u627e\u5230 pi\uff08AI \u5bf9\u8bdd\u7684\u5185\u6838\uff09\u3002\u539f\u8bdd\uff1a' + message;
  }
  return '\u52a0\u8f7d AI \u5185\u6838\u5931\u8d25\uff1a' + message;
}

function lastAssistantText(snapshot) {
  const rows = snapshot && Array.isArray(snapshot.messages) ? snapshot.messages : [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const item = rows[index];
    if (!item || item.role !== 'assistant') continue;
    const text = (item.blocks || []).filter((block) => block && block.kind === 'text')
      .map((block) => String(block.text || '')).join('\n').trim();
    if (text) return text;
  }
  return '';
}

function truncatedAttachmentTail(value) {
  const match = String(value || '').match(/^\{\s*"([a-z]*)/i);
  if (!match || !match[1]) return false;
  return 'files'.startsWith(match[1].toLowerCase());
}

function stripMaterialContext(value) {
  let text = String(value || '').trimEnd();
  while (text.endsWith(inputContext.END)) {
    const start = text.lastIndexOf(inputContext.START);
    if (start < 0 || (start > 0 && !/\r?\n\r?\n$/.test(text.slice(0, start)))) break;
    const stripped = inputContext.strip(text);
    if (stripped === text) break;
    text = stripped;
  }
  return text;
}

function visibleTitleText(value) {
  let text = stripMaterialContext(value);
  const contexts = [require('./connector-context.cjs'), require('./plugin-context')];
  let changed = true;
  while (changed) {
    const before = text;
    for (const context of contexts) {
      if (!text.endsWith(context.END)) continue;
      const start = text.lastIndexOf(context.START);
      if (start < 0 || (start > 0 && !/\r?\n\r?\n$/.test(text.slice(0, start)))) continue;
      try {
        const payload = JSON.parse(text.slice(start + context.START.length, -context.END.length));
        const internal = context === contexts[0] ? typeof payload?.runtimeGuide === 'string' :
          Array.isArray(payload?.plugins);
        if (internal) text = text.slice(0, start).trimEnd();
      } catch (_) { /* Literal tag examples are ordinary title text. */ }
    }
    // Attachment metadata is an internal transport envelope and must not become
    // part of a conversation title shown to users. Complete envelopes require the
    // full trailing marker; a separately guarded partial `{"files"` prefix covers
    // titles persisted after an older length limit cut off the closing marker.
    if (text.endsWith(attachmentContract.END)) {
      const start = text.lastIndexOf(attachmentContract.START);
      if (start >= 0 && (start === 0 || /\r?\n\r?\n$/.test(text.slice(0, start)))) {
        const parsed = attachmentContract.parse(text);
        if (parsed.files.length) text = parsed.text;
      }
    }
    // Older versions could persist a title after truncating the attachment
    // envelope itself, leaving only the marker and a partial `{"files"` key.
    // Treat that reserved prefix as transport metadata, while keeping literal
    // markers such as `{"example":true}` visible.
    if (text.includes(attachmentContract.START) && !text.endsWith(attachmentContract.END)) {
      const start = text.lastIndexOf(attachmentContract.START);
      const before = text.slice(0, start);
      const tail = text.slice(start + attachmentContract.START.length).trimStart();
      if (start >= 0 && (start === 0 || /\s$/.test(before)) && truncatedAttachmentTail(tail)) {
        text = before.trimEnd();
      }
    }
    changed = text !== before;
  }
  return text;
}

const automationHeader = '【执行已有自动化的本轮工作】\n这条自动化已由 SoduWork 保存，现在是一次实际运行。';
const legacyAutomationTitle = automationHeader.replace('\n', ' ').slice(0, 40);

// Pi archives only contain the dispatch message. Match the complete Hub
// envelope and keep the schedule's local time, even after a device zone change.
function automationTitle(message) {
  if (!message.startsWith('【执行已有自动化的本轮工作】')) return '';
  const text = message.replace(/\r\n/g, '\n');
  if (!text.startsWith(automationHeader)) return '';
  const name = text.match(/\n\n【已保存的工作说明】\n([\s\S]{1,200}?)\n\n/u)?.[1].replace(/\s+/g, ' ').trim();
  const time = text.match(/\n\n自动化触发时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}):\d{2}（(?:北京时间|UTC[+-]\d{2}:\d{2})）$/)?.[1];
  if (!name || !time) return '';
  const prefix = '自动化 · ', suffix = ' · ' + time;
  return prefix + Array.from(name).slice(0, 200 - prefix.length - suffix.length).join('') + suffix;
}

function repairPersistedTitle(value, reference) {
  const text = String(value || '').trim();
  if (text === legacyAutomationTitle && reference) {
    const source = String(reference).trim();
    if (/^自动化 · .+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(source)) return source;
    return automationTitle(visibleTitleText(source)) || text;
  }
  const internalMarkers = [
    attachmentContract.START,
    require('./connector-context.cjs').START,
    require('./plugin-context').START,
    inputContext.START,
  ];
  const marker = internalMarkers.reduce((position, candidate) => {
    const at = text.indexOf(candidate);
    return at >= 0 && (position < 0 || at < position) ? at : position;
  }, -1);
  if (!text || marker < 0) return text;
  const source = String(reference || '').trim();
  if (source) {
    const canonical = title({ firstMessage: source });
    const prefix = text.slice(0, marker).replace(/\s+/g, ' ').trim();
    if (canonical && (!prefix || canonical.startsWith(prefix) || prefix.startsWith(canonical))) return canonical;
  }
  const visible = visibleTitleText(text);
  return visible !== text ? visible : text;
}

function title(session) {
  const value = session || {};
  const raw = value.userTitle || value.customTitle || value.firstMessage || value.name;
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (Array.isArray(raw)) {
    text = raw.filter((item) => item && (item.type === 'text' || typeof item.text === 'string'))
      .map((item) => item.text || '').join(' ');
  } else if (raw && typeof raw === 'object') {
    text = String(raw.text || raw.content || raw.message || '');
  }
  // Clean only appended runtime envelopes in automatic titles, before truncation.
  // Explicit names and the original transcript remain untouched.
  if (!value.userTitle && !value.customTitle && value.firstMessage) {
    text = visibleTitleText(text);
    const scheduled = automationTitle(text);
    if (scheduled) return scheduled;
  }
  text = String(text).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 40) : '\u672a\u547d\u540d\u5bf9\u8bdd';
}

module.exports = { clientRoot, localEntry, entryCandidates, openArchive, explain, lastAssistantText, title, visibleTitleText,
  repairPersistedTitle, legacyAutomationTitle };
