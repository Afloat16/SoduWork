/* Shared early warning for creator inputs. Never return a matched credential. */
(function (root) {
  'use strict';
  const credential = /(?:\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|glpat-[\w-]{16,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w-]{8,}\.[\w-]{8,})|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s/:@]+:[^\s/@]+@)/i;
  // A delimiter can be the first character of an opaque password. Preserve
  // that signal even when the usual token scanner would stop immediately.
  const assignment = /(?:(?<![\w-])(?:[\w-]+[_-])?(?:(?:api|mcp)[ _-]?key|pgpassword|password|passwd|pass|pwd|auth|(?:access|auth|refresh|id|bot)?[_-]?token|(?:client[_-]?)?secret|private[_-]?key|authorization|cookie)\b|密码|口令|密钥|令牌)["']?\s*[:=：]\s*["']?(?:(?:Bearer|Basic)\s+)?([^\s"'<>;,}\]]+|[<>;,}\]])/gi;
  const passwordField = /^(?:(?:[\w-]+[_-])?(?:pgpassword|password|passwd|pass|pwd)\b|密码|口令)/i;
  const setupContext = /连接|接入|连上|授权|配置|插件|技能|\b(?:connect|connector|jdbc|mcp|plugin|skill)\b/i;
  const databaseAddress = /\b(?:jdbc:[a-z][\w.+-]{0,63}:(?:\/\/)?|[a-z][\w.+-]{0,63}:\/\/)([^\s<>`，。！？、]+)/gi;
  // A partial or unsupported address must still stay out of drafts and chat.
  // Do not require a valid port, path or query to recognize private userinfo.
  const compactPrefix = /(?<![\w.-])(?!(?:url:)?jdbc:[\w.+-]+:\/\/|url:[\w.+-]+:\/\/)[\w.-]+:(?!\/\/)/i;
  function hasCompactCredential(value, html = false) {
    if (!value.includes('@')) return false;
    // Never join an inline style and the email address in the next text node.
    const tokens = html ? /[^\s<>]+/g : /\S+/g;
    for (const [token] of value.matchAll(tokens)) {
      if (!token.includes('@')) continue;
      if (html && /^href=["']?mailto:[\w.+-]+@[\w.-]+["']?$/i.test(token)) continue;
      const prefix = compactPrefix.exec(token);
      if (prefix && token.indexOf('@', prefix.index + prefix[0].length + 1) >= 0) return true;
    }
    return false;
  }
  const databaseSecret = /^(?:pass(?:word[123]?|wd)?|pwd|(?:ssl|sslkey|keystore|truststore)password|(?:(?:access|auth|refresh|id)[_-]?)?token|(?:api|private)[_-]?key|(?:client[_-]?)?secret|authorization)=./is;
  // Decode ASCII option names and delimiters even if another escape is malformed.
  const unescapeAscii = text => text.replace(/%([0-7][\da-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  function hasDatabaseCredential(address) {
    // Redis permits an empty username. Handle account-only URLs separately from passwords.
    const authority = unescapeAscii(address.split(/[/?#]/, 1)[0]);
    const at = authority.lastIndexOf('@');
    if (at >= 0 && /:./s.test(authority.slice(0, at))) return true;
    // Split before decoding so an escaped separator can itself be the password.
    for (const option of address.split(/[?&;]/).slice(1)) {
      if (databaseSecret.test(unescapeAscii(option))) return true;
    }
    return false;
  }
  function sensitiveAddress(value) {
    if (typeof value !== 'string' || !value.includes(':')) return false;
    for (const [, address] of value.matchAll(databaseAddress)) {
      if (hasDatabaseCredential(address)) return true;
    }
    return false;
  }
  // Check documents for concrete database and account settings without
  // rejecting public protocol descriptions and ordinary HTTPS references.
  const databaseUri = /\b(?:jdbc:[\w.+-]{1,64}:|(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|mysql|clickhouse):\/\/)\S/i;
  const postgresEnv = /\bPG(?:HOST(?:ADDR)?|PORT|DATABASE|USER|PASSWORD)["']?\s*[:=：]\s*\S/i;
  function privateDocument(value, html = false) {
    return databaseUri.test(value) || postgresEnv.test(value) || hasCompactCredential(value, html) ||
      /(?:用户名|账号|帐号|数据库名|主机地址|\b(?:[a-z0-9]+_)*(?:username|user|login|dbname|host|hostname|client[_ -]?id))["']?\s*[:=：]\s*["']?(?!null\b|true\b|false\b|example\b|placeholder\b)[\p{L}\d_]/iu.test(value);
  }
  function configuration(value, setup = false) {
    if (typeof value !== 'string' || !value) return false;
    if (databaseUri.test(value) || postgresEnv.test(value)) return true;
    // A pasted endpoint assignment stays local even before a creator is selected.
    // Limit this to literal fields so ordinary documentation links remain usable.
    if (/(?:^|[\s{,，;；、])["']?(?:(?:[a-z0-9]+_)*(?:host(?:name)?|ip)|主机(?:名|地址)?|服务器地址)["']?[ \t]*[:=：][ \t]*["']?[\p{L}\d_[]/iu.test(value)) return true;
    if (!setup && !/^\s*(?:(?:请|麻烦)?(?:帮我|给我|为我|我想|我要)?再?(?:连接|接入|连上|配置|(?:新增|添加|创建|新建).{0,32}连接器)|connect\b)/i.test(value)) return false;
    return privateDocument(value) || /\b[a-z][\w.+-]{0,63}:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|[\w.-]{1,253}:\d{2,5}\b|[\w.+-]{1,128}@[\w.-]{1,253}\.[a-z]+/i.test(value) ||
      /(?:主机(?:名|地址)?|服务器地址|地址|端口号?|用户名?|账号|帐号|库名|数据库(?:名(?:称)?)?|租户|域名|\b(?:host(?:name)?|ip|port|user(?:name)?|account|login|dbname|database|db|endpoint|client[_ -]?id|url))["']?(?:\s*[：:=]\s*["']?[\p{L}\d_.@/-]|(?:\s*[为是]\s*|[ \t]+)["']?[\w.@/-])/iu.test(value) ||
      /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\s*[:=：]\s*\S/.test(value);
  }
  // A guide may contain literal or HTML-escaped credential placeholders.
  // Validate the complete label before skipping that one assignment.
  function placeholderLabel(text, match, html) {
    const escaped = html && match[1] === '&lt';
    if (!escaped && match[1] !== '<') return false;
    const start = match.index + match[0].length;
    const pattern = escaped ? /^;([^&<>\r\n]{1,64})&gt;(?=$|[\s"'<>;,}\]，。；、])/ :
      /^([^&<>\r\n]{1,64})>(?=$|[\s"'<>;,}\]，。；、])/;
    const label = pattern.exec(text.slice(start, start + 72))?.[1];
    if (!label) return false;
    return /^(?:YOUR[_-])?(?:(?:API|MCP|CLIENT|ACCESS|REFRESH)[_-])?(?:KEY|TOKEN|SECRET|PASSWORD|JWT)$/.test(label) ||
      /^(?:系统|应用|服务|用户|客户端|访问|登录|授权|最终用户|当前用户){0,3}(?:密钥|令牌|密码)$/.test(label) ||
      /^(?:(?:最终用户|当前用户|用户) )?[A-Za-z]{2,20} (?:JWT|令牌)$/.test(label);
  }
  function detect(value, ordinary, html = false) {
    if (typeof value !== 'string' || !value) return false;
    if (credential.test(value) || /\b(?:ya29\.[\w.-]{16,}|GOCSPX-[\w-]{16,}|xox[baprs]-[\w-]{12,})/.test(value)) return true;
    if (setupContext.test(value) && hasCompactCredential(value, html)) return true;
    let blocked = false;
    const prose = value.replace(databaseAddress, (uri, address) => {
      if (hasDatabaseCredential(address)) blocked = true;
      // Avoid treating the next option in "?password=&user=..." as a password.
      return uri.replace(/[?&;](?:password|passwd)=(?=[&;]|$)/gi, ' ');
    });
    if (blocked) return true;
    const setup = setupContext.test(value) || privateDocument(value, html);
    if (/(?:密码|口令|令牌|密钥|\b(?:api[_ -]?key|password|passwd|pwd|token|secret)\b)\s*[是为]\s*["']?(?!什么|否|如何|怎么|啥|用于|用来|一种|了|必需|可选)[^\s，,。；;!?？"']+/i.test(prose)) return true;
    if (setup || !ordinary) {
      // A field on its own line or an explicit assignment is stronger evidence
      // than a word like "token" in public authorization instructions.
      if (/\bbearer\s+[\w./+=-]{12,}/i.test(prose) ||
          /(?:^|[\s，,])(?:密码|密钥|令牌|口令)\s+["']?[a-z0-9_./+=-]{4,}/i.test(prose) ||
          /(?:^|[\s，,])(?:password|passwd|pwd|api[_ -]?key|token|secret)\s+["']?[\w./+=-]{4,}\s*$/im.test(prose) ||
          /\b(?:password|passwd|pwd|api[_ -]?key|token|secret)\s+is\s+["']?(?!(?:required|needed|optional|valid|invalid|expired)\b)[\w./+=-]{4,}/i.test(prose)) return true;
    }
    for (const match of prose.matchAll(assignment)) {
      const field = /(?:^|[\r\n{,])[ \t]*["']?$/.test(prose.slice(Math.max(0, match.index - 64), match.index));
      // The composer must keep even placeholder-like passwords local. In
      // documents, preserve explicit redaction syntax for public examples.
      const password = passwordField.test(match[0]);
      if (ordinary && password && (setup || field || configuration(value, true))) return true;
      if (placeholderLabel(prose, match, html)) continue;
      const token = match[1];
      if (setup && password && !token.startsWith('$')) return true;
      if (/^(?:\$\{?[\w.-]+|null|true|false|none|undefined|redacted|x{3,}|\*+|your[_-][\w-]+|placeholder|example|bearer|basic)$/i.test(token)) continue;
      // A pasted field can contain a short password. Avoid treating inline
      // examples in ordinary prose as a request to configure a connection.
      if ((setup || field || !ordinary && token.length >= 4) && !token.startsWith('${')) return true;
    }
    return false;
  }
  const contains = value => detect(value, false);
  const containsHtml = value => detect(value, false, true);
  // A password on its own line is private even if it looks like a placeholder
  // or starts with punctuation. Apply this to drafts as well as to sends.
  const sensitiveSubmission = value => detect(value, true) || typeof value === 'string' &&
    (hasCompactCredential(value) ||
      /^[^\S\r\n]*(?:password|passwd|pwd|密码)[^\S\r\n]*[:=：][^\S\r\n]*\S/im.test(value));
  function sensitiveFile(name) {
    return /(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pgpass|id_(?:rsa|ed25519|ecdsa)|credentials\.json|[^\\/]+\.(?:pem|p12|pfx|key))$/i.test(String(name || ''));
  }
  const api = Object.freeze({ contains, containsHtml, configuration, privateDocument, sensitiveFile, sensitiveAddress, sensitiveSubmission });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CreationCredentials = api;
})(typeof window === 'object' ? window : globalThis);
