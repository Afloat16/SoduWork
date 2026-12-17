/* Shared early warning for creator inputs. Never return a matched credential. */
(function (root) {
  'use strict';
  const credential = /(?:\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|glpat-[\w-]{16,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w-]{8,}\.[\w-]{8,})|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s/:@]+:[^\s/@]+@)/i;
  const assignment = /(?:\b(?:[a-z\d]+[_-])*(?:api[ _-]?key|password|passwd|(?:access|auth|refresh|id|bot)?[_-]?token|(?:client[_-]?)?secret|private[_-]?key|authorization|cookie)\b|密码|密钥|令牌)["']?\s*[:=：]\s*["']?(?:(?:Bearer|Basic)\s+)?([^\s"'<>;,}\]]+)/gi;
  function contains(value) {
    if (typeof value !== 'string' || !value) return false;
    if (credential.test(value) || /\b(?:ya29\.[\w.-]{16,}|GOCSPX-[\w-]{16,}|xox[baprs]-[\w-]{12,})/.test(value)) return true;
    for (const [, token] of value.matchAll(assignment)) {
      if (/^(?:\$\{?[\w.-]+|null|true|false|none|undefined|redacted|x{3,}|\*+|your[_-][\w-]+|placeholder|example|bearer|basic)$/i.test(token)) continue;
      if (token.length >= 4 && !/^\$\{/.test(token)) return true;
    }
    return false;
  }
  function sensitiveFile(name) {
    return /(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pgpass|id_(?:rsa|ed25519|ecdsa)|credentials\.json|[^\\/]+\.(?:pem|p12|pfx|key))$/i.test(String(name || ''));
  }
  const api = Object.freeze({ contains, sensitiveFile });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CreationCredentials = api;
})(typeof window === 'object' ? window : globalThis);
