'use strict';

// A bundled Cordis 4 plugin. Input is inline CSV only. Cells stay strings,
// including spreadsheet formulas, and this service never opens files or URLs.
function invalid() {
  throw Object.assign(Error('Invalid or oversized CSV'), { code: 'DSH_INVALID_REQUEST' });
}

function read(text) {
  if (typeof text !== 'string' || text.length > 65536 || Buffer.byteLength(text) > 65536 ||
      text.includes('\0') || !/[,\r\n]/.test(text)) invalid();
  const rows = [];
  let row = [], field = '', quoted = false, closed = false, cells = 0;
  for (let i = text.startsWith('\uFEFF') ? 1 : 0; i <= text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === undefined) invalid();
      if (char !== '"') field += char;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (char === ',' || char === '\n' || char === '\r' || char === undefined) {
      if (char === undefined && !row.length && !field && !closed) break;
      if (++cells > 8192 || row.length >= 256) invalid();
      row.push(field);
      field = '';
      closed = false;
      if (char !== ',') {
        if (rows.length >= 2048) invalid();
        rows.push(row);
        row = [];
        if (char === '\r' && text[i + 1] === '\n') i++;
      }
    } else if (closed) invalid();
    else if (char === '"') {
      if (field) invalid();
      quoted = true;
    } else field += char;
  }
  return { rows };
}

module.exports = {
  name: 'soduwork-table',
  apply(ctx) { ctx.provide('soduWorkTable', Object.freeze({ read })); },
};
