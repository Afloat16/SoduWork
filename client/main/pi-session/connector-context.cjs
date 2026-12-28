'use strict';
// Keep capability context separate from plugins and hide it from message bubbles and history previews.
const START = '<soduwork-conversation-connectors>';
const END = '</soduwork-conversation-connectors>';
function neutralize(value) {
  return String(value || '').replaceAll(START, '[conversation-connectors]').replaceAll(END, '[/conversation-connectors]');
}
function augment(text, guide) {
  const visible = neutralize(text);
  if (!guide) return visible;
  return visible + '\n\n' + START + '\n' + JSON.stringify({ runtimeGuide: neutralize(guide).slice(0, 12000) }) + '\n' + END;
}
function strip(value) {
  const text = String(value || ''), start = text.lastIndexOf(START), end = text.lastIndexOf(END);
  return start >= 0 && end >= start ? text.slice(0, start).trimEnd() : text;
}
// Intent checks need an exact generated suffix. A correction or attachment
// after a literal marker must not turn into a bare "continue".
function stripGenerated(text) {
  if (!text.endsWith(END)) return text;
  const start = text.lastIndexOf('\n\n' + START);
  if (start < 0) return text;
  const visible = text.slice(0, start);
  try {
    const guide = JSON.parse(text.slice(start + 2 + START.length, -END.length));
    if (typeof guide?.runtimeGuide === 'string' && augment(visible, guide.runtimeGuide) === text) return visible;
  } catch { /* Ordinary text. */ }
  return text;
}
module.exports = { START, END, augment, strip, stripGenerated };
