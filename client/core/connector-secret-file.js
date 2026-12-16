/* One marker is shared by the local editor, the upload APIs and attachment admission. */
(function (root) {
  'use strict';
  const marker = '# SODUWORK_CONNECTOR_SECRET_V1';
  const warning = '本机凭据文件不能作为附件或消息发送。请保存文件后回到连接引导继续。';
  const named = name => /(?:^|[\\/])soduwork-connector-secret(?:s?[-. ]|$)/i.test(String(name || ''));
  function marked(value) {
    if (typeof value === 'string') return value.includes(marker);
    if (!value || !value.byteLength) return false;
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
    if (typeof bytes.subarray !== 'function') return false;
    const head = bytes.subarray(0, 1024);
    const encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le' :
      head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : 'utf-8';
    return new TextDecoder(encoding).decode(head).includes(marker);
  }
  async function assertUpload(file) {
    if (named(file?.name) || (file?.slice && marked(await file.slice(0, 1024).arrayBuffer())))
      throw Error(warning);
  }
  const api = Object.freeze({ marker, warning, named, marked, assertUpload });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ConnectorSecretFile = api;
})(typeof window === 'object' ? window : globalThis);
