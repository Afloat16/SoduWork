'use strict';

// Runner writes json.dumps(dict, ensure_ascii=False). Object key order does
// not affect the compact digest byte count. Count the corresponding UTF-8 JSON
// string length while retaining at most one scalar escape or number.
function create() {
  const quotedSpecial = /["\\\x00-\x1f]/g, outside = /"|[ \n\t\r]+|[-0-9]/g, number = /[-+.eE0-9]+/y;
  let quoted = false, carry = '', bytes = 0;
  function write(raw, final = false) {
    // In latin1, one JS code unit corresponds to one on-disk byte.
    const data = carry + raw.toString('latin1');
    carry = '';
    for (let pos = 0; pos < data.length;) {
      const special = quoted ? quotedSpecial : outside;
      special.lastIndex = pos;
      const match = special.exec(data);
      bytes += (match ? match.index : data.length) - pos;
      if (!match) break;
      pos = special.lastIndex;
      const token = match[0];
      if (token === '"') { quoted = !quoted; bytes++; continue; }
      if (!quoted) {
        if (!/[-0-9]/.test(token)) continue;
        number.lastIndex = match.index;
        const value = number.exec(data)[0];
        pos = number.lastIndex;
        if (value.length > 8192) throw Error('Invalid Runner number');
        if (pos === data.length && !final) { carry = value; break; }
        bytes += JSON.stringify(Number(value)).length;
        continue;
      }
      if (token !== '\\') throw Error('Invalid Runner string');
      const next = data[pos];
      if (next === undefined || next === 'u' && pos + 5 > data.length) { carry = data.slice(match.index); break; }
      if (next !== 'u') {
        if (!'"/\\bfnrt'.includes(next)) throw Error('Invalid Runner escape');
        bytes += next === '/' ? 1 : 2; pos++; continue;
      }
      // JSON.stringify emits paired surrogate escapes as one UTF-8 character.
      const hex = data.slice(pos + 1, pos + 5);
      if (!/^[0-9a-f]{4}$/i.test(hex)) throw Error('Invalid Runner escape');
      const high = parseInt(hex, 16);
      pos += 5;
      if (high >= 0xd800 && high <= 0xdbff) {
        if (pos + 6 > data.length && !final) { carry = data.slice(match.index); break; }
        if (/^\\u[dD][c-fC-F][0-9a-fA-F]{2}/.test(data.slice(pos, pos + 6))) { bytes += 4; pos += 6; continue; }
      }
      bytes += Buffer.byteLength(JSON.stringify(String.fromCharCode(high))) - 2;
    }
    if (final && (quoted || carry)) throw Error('Incomplete Runner record');
    return bytes;
  }
  return { write };
}
module.exports = { create };
