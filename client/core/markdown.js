/* Shared Markdown dialect for desktop rendering, previews and speech. */
(function (global) {
  'use strict';
  const commonjs = typeof module !== 'undefined' && module.exports;
  const marked = commonjs ? require('../vendor/markdown/marked.umd.js') : global.marked;
  const nativeEmStrong = marked.Tokenizer.prototype.emStrong;
  const nativeUrl = marked.Tokenizer.prototype.url;
  const cjkCharacter = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const nonAscii = /[^\x00-\x7f]/u;
  const punctuation = /\p{P}/u;
  const cjkStrongEnd = /[^\x00-\x7f](?=\*{2}(?!\*)[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
  function bareMediaObject(src, start) {
    // Follow object braces outside strings so indented items and escaped
    // quotes cannot end a multiline declaration early.
    const end = Math.min(src.length, start + 16384);
    let depth = 0, quoted = false;
    for (let index = start; index < end; index++) {
      const char = src[index];
      if (quoted && char === '\\') { index++; continue; }
      if (char === '"') quoted = !quoted;
      if (quoted) continue;
      if (char === '{') depth++;
      if (char !== '}') continue;
      depth--;
      if (depth !== 0) continue;
      const lineEnd = /^[ \t]*(?:\n|$)/.exec(src.slice(index + 1));
      if (lineEnd) return { raw: src.slice(0, index + 1 + lineEnd[0].length), json: src.slice(start, index + 1) };
      return;
    }
  }
  function compatibleMediaLine(src) {
    const start = /^ {0,3}(?=\{)/.exec(src);
    if (!start) return;
    const wrapped = /^ {0,3}\{soduwork-media\}[ \t]*(?:\n[ \t]*)?(\{[\s\S]{1,16382}?\})[ \t]*(?:\n[ \t]*)?\{\/soduwork-media\}[ \t]*(?:\n|$)/.exec(src);
    const declaration = wrapped ? { raw: wrapped[0], json: wrapped[1] } : bareMediaObject(src, start[0].length);
    if (!declaration) return;
    let data;
    try { data = JSON.parse(declaration.json); } catch { return; }
    if (!['image', 'gallery', 'video'].includes(data?.type) || !Array.isArray(data.items) ||
        !data.items.length || data.items.length > 100 || data.type === 'video' && data.items.length !== 1 ||
        Object.keys(data).some(key => !['type', 'items'].includes(key))) return;
    if (!data.items.every(item => typeof item?.url === 'string' && item.url.trim() &&
        (item.title === undefined || typeof item.title === 'string') && Object.keys(item).every(key => ['url', 'title'].includes(key)))) return;
    const remote = data.items.every(item => /^https?:\/\//i.test(item.url));
    if (!remote && data.items.some(({ url }) => /[:\\?#\u0000-\u001f]/.test(url) ||
        url.replace(/^\.\//, '').split('/').some(part => !part || part === '.' || part === '..'))) return;
    const presentation = remote ? (wrapped ? 'remote' : 'reference') : 'local';
    return { type: 'compatibleMediaLine', raw: declaration.raw, text: declaration.raw.trimEnd(), presentation };
  }
  marked.use({
    extensions: [{
      name: 'compatibleMediaLine',
      level: 'block',
      start(src) {
        const marker = /\n {0,3}\{(?:soduwork-media\}|[ \t\n]*"(?:type|items)"[ \t]*:)/.exec(src);
        if (marker) return marker.index + 1;
      },
      tokenizer: compatibleMediaLine,
      renderer(token) {
        // Keep the declaration literal until the chat resolves files or validates an explicit remote reference.
        const text = token.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        return '<p data-media-candidate="' + token.presentation + '">' + text + '</p>\n';
      },
    }, {
      name: 'splitMediaDeclaration',
      level: 'block',
      start(src) {
        const marker = /\nsoduwork-media[ \t]*\n/.exec(src);
        if (marker) return marker.index + 1;
      },
      tokenizer(src) {
        // A detached label can interrupt prose. Recover JSON written in the
        // fence's info string before Marked discards it, or inside its body.
        if (!src.startsWith('soduwork-media')) return;
        const match = /^soduwork-media[ \t]*\n(?:[ \t]*\n)* {0,3}```[ \t]*(?:(?:json[ \t]*)?\n[ \t]*)?(\{[\s\S]{0,16382}?\})[ \t]*\n {0,3}```[ \t]*(?:\n|$)/.exec(src);
        if (!match) return;
        let data;
        try { data = JSON.parse(match[1]); } catch (_) { return; }
        if (!['image', 'video', 'gallery'].includes(data.type) || !Array.isArray(data.items) ||
            !data.items.length || data.items.length > 100 || (data.type === 'video' && data.items.length !== 1) ||
            !data.items.every(item => typeof item?.url === 'string' && item.url.trim())) return;
        return { type: 'code', raw: match[0], lang: 'soduwork-media', text: match[1] };
      },
    }],
    hooks: {
      emStrongMask(maskedSrc) {
        // Adjust delimiter classification only in Marked's masked scan. Code,
        // links and escapes stay masked; raw text and nested tokens use src.
        // Run once per inline scan, including when strong is nested in emphasis.
        return maskedSrc.replace(cjkStrongEnd, (char) => (
          punctuation.test(char) ? 'a'.repeat(char.length) : char
        ));
      },
    },
    tokenizer: {
      url(src) {
        // A JSON delimiter following a quoted URL belongs to the surrounding
        // text. Marked otherwise consumes it and encodes it into the href.
        const raw = /^https?:\/\/[^\s"<>\\]+(?="\s*[,}\]])/i.exec(src)?.[0];
        if (!raw) return false;
        const token = nativeUrl.call(this, raw);
        if (!token || token.raw === raw) return token;
        // Quoting also disambiguates legal trailing punctuation in signed URLs.
        return { ...token, raw, href: raw, text: raw, tokens: [{ type: 'text', raw, text: raw }] };
      },
      emStrong(src, maskedSrc, prevChar) {
        if (!/^\*{2}(?!\*)/.test(src)) return false;
        const first = String.fromCodePoint(src.codePointAt(2) || 0);
        // Chinese quotation marks can also start a bold span next to CJK text.
        if (cjkCharacter.test(prevChar || '') && nonAscii.test(first) && punctuation.test(first)) {
          return nativeEmStrong.call(this, src, maskedSrc, ' ');
        }
        return false;
      },
      del(src) {
        // Single tildes commonly separate numeric ranges. Only explicit double
        // tildes delegate to GFM; returning undefined prevents single-tilde fallback.
        if (src.startsWith('~~')) return false;
      },
    },
  });
  if (commonjs) module.exports = marked;
})(globalThis);
