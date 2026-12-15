'use strict';
// Native Codex emits this exact startup diagnostic as an assistant chunk.
// Reuse the ordinary runtime rule; never hide arbitrary warnings or model text.
const CODEX_MODEL_WARNING = /^Warning: Model metadata for `[^`]+` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.\s*/i;
const WARNING_HEAD = 'warning: model metadata for `';
const WARNING_TAIL = '` not found. defaulting to fallback metadata; this can degrade performance and cause issues.';
function cleanStream(value, final = false) {
  const text = String(value || '');
  const trimmed = text.trimStart();
  // Ordinary snapshots may contain the whole answer on every event.
  const prefix = trimmed.slice(0, WARNING_HEAD.length).toLowerCase();
  if (!WARNING_HEAD.startsWith(prefix)) return text;
  if (prefix.length < WARNING_HEAD.length) return final ? text : '';
  const warning = CODEX_MODEL_WARNING.exec(trimmed);
  if (warning) return trimmed.slice(warning[0].length);
  if (!final) {
    // Buffer only a possible exact diagnostic prefix until its identity is known.
    // Keep ordinary content and its whitespace intact once the prefix diverges.
    const end = trimmed.indexOf('`', WARNING_HEAD.length);
    if (end < 0 && !/[\r\n]/.test(trimmed)) return '';
    if (end > WARNING_HEAD.length && trimmed.length - end <= WARNING_TAIL.length &&
        WARNING_TAIL.startsWith(trimmed.slice(end).toLowerCase())) return '';
  }
  return text;
}
function clean(value) {
  return cleanStream(value, true).trim();
}
module.exports = { clean, cleanStream };
