/* Extract local connection fields from one user turn. The catalog still validates each field. */
(function (global) {
  'use strict';
  const names = Object.freeze({ __proto__: null, postgres: 'PostgreSQL', mysql: 'MySQL', mongodb: 'MongoDB', redis: 'Redis' });
  const uri = /\b(?:jdbc:)?([a-z][\w.+-]{0,63}):\/\/([^\s，。；、,;！“”"'<>（）()\x60]+)/gi;
  const labels = {
    host: /(?:主机(?:地址|名)?|服务器地址|地址|\bhost(?:name)?\b|\bip\b(?:地址)?)/i,
    port: /(?:端口(?:号)?|\bport\b)/i,
    database: /(?:数据库(?:名称|名)?|库名|\b(?:database|dbname|db)\b)/i,
    user: /(?:用户名?|账号|帐号|\b(?:user(?:name)?|login)\b)/i,
    authDb: /(?:鉴权数据库|认证数据库|\bauthSource\b)/i,
  };

  // Keep the scheme registry local to a single Hub response. A duplicate
  // protocol can never silently reroute a connection to a different driver.
  function registry(entries) {
    const providers = new Map(), schemes = new Map();
    const titles = Object.create(null);
    for (const { id, name, setup } of entries) {
      if (setup?.kind !== 'database' || !setup.parser) continue;
      providers.set(id, setup);
      titles[id] = name || id;
      for (const scheme of setup.schemes) schemes.set(scheme, schemes.has(scheme) ? null : id);
    }
    return Object.freeze({ names: Object.freeze(titles),
      read: (text, templateKey) => extract(text, templateKey, providers, schemes) });
  }

  function catalog(templates) {
    const entries = [];
    for (const template of templates) {
      const command = template.template;
      const id = command?.args?.[0];
      if (!template.configurable || command?.command !== 'soduwork-connector' ||
          command.args?.length !== 1 || template.key !== 'connector-' + id ||
          !Array.isArray(template.connectionFields) || !Array.isArray(template.tools)) continue;
      entries.push({ id, name: template.name, setup: global.SoduWorkConnectorConfig.setup(template) });
    }
    return registry(entries);
  }

  // The synchronous intent check runs before the current Hub's catalog is known.
  let builtins;
  function read(text, templateKey) {
    const config = global.SoduWorkConnectorConfig;
    if (!config) return;
    builtins ||= registry(config.databaseProviders.map(id => ({
      id, name: names[id], setup: config.setup({ key: 'connector-' + id }),
    })));
    return builtins.read(text, templateKey);
  }

  // Compact credentials can appear without a connection command. Never
  // retain the raw paste for a later catalog lookup or public tag extraction.
  function publicInput(text) {
    return typeof text === 'string' && text.length > 0 && text.length <= 50000 &&
      !global.CreationCredentials.contains(text) && !global.CreationCredentials.sensitiveSubmission(text);
  }

  // A catalog-only protocol may be resolved once the session has selected a
  // trusted template. Keep this input out of the serialized request and tags.
  function deferred(text) {
    if (!publicInput(text) ||
        !/[:：=]|(?:主机|地址|端口|用户名|库名|\b(?:host|ip|port|user|db|database))\s+/i.test(text)) return;
    return (adapter, templateKey) => adapter.read(text, templateKey);
  }

  function extract(text, templateKey, providers, schemes) {
    if (!publicInput(text)) return;
    const addresses = [...text.matchAll(uri)];
    if (addresses.length > 1) return;
    const [address] = addresses;
    const scheme = address?.[1].toLowerCase();
    const template = String(templateKey || '').replace(/^connector-/, '');
    const command = text.slice(0, address?.index).split(/[，,。！!\n#：:]/, 1)[0];
    const first = command.split(/\s+(?=(?:\w+_)?(?:host|ip|port|user|database|db|主机|地址|端口|用户|账号|库名|\d+\.)|[\w.-]+:\d+)/i, 1)[0];
    const labelsApi = global.SoduWorkConnectorTags;
    const named = labelsApi?.service(first);
    if (named && !providers.has(named)) return;
    const requested = named || (providers.has(template) ? template : '');
    const provider = address ? schemes.get(scheme) : requested;
    const setup = providers.get(provider);
    if (!setup) return;
    const values = Object.create(null);
    let ignored = false, pathDatabase;
    function put(part, value) {
      const key = setup[part];
      if (!key || !value || value.length > 512 || global.CreationCredentials.contains(value)) return;
      // Conflicting answers stay unresolved so the card asks for a single value.
      values[key] = Object.hasOwn(values, key) && values[key] !== value ? '' : value;
    }
    if (address) {
      // Parse a single host literally. URL normalization can turn shorthand IPs or dot paths into different targets.
      const tail = text.slice(address.index + address[0].length);
      if (/^,[\w.-]+(?::\d+)?(?:[,/]|$)/.test(tail)) return;
      const match = /^(?:([a-zA-Z0-9_.-]+)@)?([a-zA-Z0-9_.-]+|\[::1\])(?::(\d+))?(?:\/([^/?#]*))?(?:\?([^#]*))?$/.exec(address[2]);
      const srv = setup.srv && scheme.endsWith('+srv');
      if (!match || match[3] && (srv || !setup.port)) return;
      put('user', match[1]);
      put('host', match[2] === '[::1]' ? '::1' : match[2]);
      put('port', match[3]);
      pathDatabase = match[4];
      put('database', pathDatabase);
      if (setup.srv) put('srv', String(srv));
      for (const [key, value] of new URLSearchParams(match[5])) {
        if (/^(user|username)$/i.test(key) && /^[\w.-]+$/.test(value)) put('user', value);
        else if (setup.authDb && /^authSource$/i.test(key)) {
          if (!/^[\w.-]+$/.test(value) || Object.hasOwn(values, setup.authDb)) return;
          put('authDb', value);
          if (!values[setup.authDb]) return;
        } else if (setup.parser !== 'postgres' || key !== 'currentSchema' || value !== 'public') ignored = true;
      }
    }
    const rest = text.replace(uri, '，').replace(/[“”"'‘’\x60]/g, ' ')
      .replace(/数据库\s+([\w.+-]+)/gi, (phrase, token) => schemes.has(token.toLowerCase()) ? ' ' : phrase);
    for (const [part, label] of Object.entries(labels)) {
      const key = setup[part];
      if (!key) continue;
      const matcher = new RegExp('(?:\\b' + key + '\\b|(?<!认证|鉴权)' + label.source +
        ')(?:[ \\t]*(?:[:：=]|是|为)\\s*|[ \\t]+)([\\w.@-]+)' + (part === 'host' ? '(?::(\\d+))?' : '') +
        '(?=$|[\\s,，。;；、!！#])', 'gi');
      for (const hit of rest.matchAll(matcher)) {
        put(part, hit[1]);
        if (hit[2]) put('port', hit[2]);
      }
    }
    if (!address && !Object.hasOwn(values, setup.host)) {
      const hosts = [...rest.matchAll(/(?:^|[\s,，：=:])((?:\d{1,3}\.){3}\d{1,3}|[\w.-]+\.[a-z]+):(\d+)(?=$|[\s,，。;；])/gi)];
      if (hosts.length === 1) {
        put('host', hosts[0][1]);
        put('port', hosts[0][2]);
      }
    }
    // A MongoDB URI path is also the default authentication database.
    // Explicit options and separately supplied authentication fields take precedence.
    if (setup.parser === 'mongodb' && pathDatabase && values[setup.user] &&
        values[setup.database] === pathDatabase && !Object.hasOwn(values, setup.authDb)) put('authDb', pathDatabase);
    if (!Object.keys(values).length) return;
    // Keep hostnames, database names, query strings and usernames out of suggested tags.
    const explicit = labelsApi?.safe(labelsApi.setupHashtags(text)) || [];
    const tags = explicit.length ? explicit : named ? labelsApi.suggest(first, named) : [];
    return { provider, requested: requested || provider, values, ignored, uri: !!address, tags };
  }

  const fieldLabel = /^([\w\u4e00-\u9fff]+)\s*[:：=]\s*/;
  // Only break at another assignment. Keep punctuation, spaces and hashes
  // in the password, and leave unknown or duplicate fields for rejection.
  function mongoFields(line) {
    if (!fieldLabel.test(line) || /^(?:url\s*[:：=]\s*|(?:jdbc:)?[a-z][\w.+-]*:\/\/)/i.test(line)) return [line];
    return line.replace(/(^|[,，;；、]\s*|(?<!\s)\s+)([\w\u4e00-\u9fff]+\s*[:：=]\s*)/g,
      (_, separator, label) => (separator ? '\n' : '') + label).split('\n').map(field => field.trim());
  }

  // Only the selected built-in can consume a private paste. Accept a single
  // destination and keep the password out of the ordinary parser and tags.
  function privatePaste(text, templateKey) {
    if (typeof text !== 'string' || text.length > 50000) return;
    const lines = text.trim().split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
    const command = lines[0]?.match(/^(?:连接|接入|连上|connect(?: to)?)\s*(?:「([a-z]+)」|([a-z]+))(?=\s|$|[,，;；、：]|:(?!\/\/))(.*)$/i);
    const tagsApi = global.SoduWorkConnectorTags;
    const selected = String(templateKey || '').replace(/^connector-/, '');
    let provider = selected;
    let tags = [];
    const compactPattern = /^([\w.-]+):(?!\/\/)([^\s\r\n]+)@([a-zA-Z0-9_.-]+|\[::1\])(?::(\d+))?(?:\/([\w.-]+))?(?:\?authSource=([\w.-]+))?$/i;
    if (command) {
      provider = tagsApi.service(command[1] || command[2]);
      if (!names[provider] || selected && selected !== provider) return;
      lines.shift();
      const suffix = (provider === 'mongodb' ? command[3].replace(/^[,，;；、：:]/, '') : command[3]).trim();
      if (/^(?:jdbc:)?[a-z][\w.+-]*:\/\//i.test(suffix)) lines.unshift(suffix);
      else if (compactPattern.test(suffix) || provider === 'mongodb' && fieldLabel.test(suffix)) lines.unshift(suffix);
      else if (suffix) {
        tags = tagsApi.safe(tagsApi.hashtags(suffix));
        if (tagsApi.format(tags) !== suffix) return;
      }
    }
    let password, address;
    const fields = new Map();
    for (const line of provider === 'mongodb' ? lines.flatMap(mongoFields) : lines) {
      const secret = /^(?:password|passwd|pwd|密码)\s*[:：=]\s*(.+)$/i.exec(line);
      if (secret) {
        if (password) return;
        password = secret[1];
        continue;
      }
      const url = /^(?:url\s*[:：=]\s*|(?:连接|接入|连上|connect(?: to)?)\s+)?((?:jdbc:)?[a-z][\w.+-]*:\/\/)([^\s?#]+)(?:\?([^\s#]+))?$/i.exec(line);
      if (url) {
        if (address || fields.has('host') || fields.has('port')) return;
        const parts = /^(?:([\w.-]*)(?::([^@/]+))?@)?([\w.-]+|\[::1\])(?::(\d+))?(?:\/([\w.-]*))?$/.exec(url[2]);
        if (!parts) return;
        if (parts[2]) {
          if (password) return;
          try { password = decodeURIComponent(parts[2]); } catch { return; }
        }
        const params = new URLSearchParams();
        for (const [key, value] of new URLSearchParams(url[3])) {
          if (/^(password|passwd|pwd)$/i.test(key)) {
            if (password || !value) return;
            password = value;
          } else if (/^(user|username|authSource|currentSchema)$/i.test(key) && /^[\w.-]+$/.test(value)) {
            params.append(key, value);
          } else return;
        }
        address = url[1] + (parts[1] ? parts[1] + '@' : '') + parts[3] + (parts[4] ? ':' + parts[4] : '') +
          (parts[5] ? '/' + parts[5] : '') + (params.size ? '?' + params : '');
        continue;
      }
      // Accept the compact user:password@host:port form used by common
      // database consoles, while keeping the password in the one-time local
      // callback instead of reconstructing it in a public connection string.
      const compact = compactPattern.exec(line);
      if (compact) {
        if (password || address || compact[6] && provider !== 'mongodb') return;
        if (fields.size && !(fields.size === 1 && fields.has('authDb') && !compact[6])) return;
        // A second destination must not be mistaken for part of an opaque password.
        if (provider === 'mongodb' && /@[\w.-]+(?::\d+|[\/?;,，；、])/.test(compact[2])) return;
        password = compact[2];
        fields.set('user', compact[1]);
        fields.set('host', compact[3] === '[::1]' ? '::1' : compact[3]);
        if (compact[4]) fields.set('port', compact[4]);
        if (compact[5]) fields.set('database', compact[5]);
        if (compact[6]) fields.set('authDb', compact[6]);
        continue;
      }
      if (global.CreationCredentials.sensitiveSubmission(line)) return;
      const label = fieldLabel.exec(line);
      const role = label && Object.keys(labels).find(key => new RegExp('^' + labels[key].source + '$', 'i').test(label[1]));
      const key = role || 'host';
      const pair = /^([\w.@-]+)(?::(\d+))?$/.exec(role ? line.slice(label[0].length) : line);
      if (!pair || fields.has(key) || address && ['host', 'port'].includes(key) ||
          pair[2] && (key !== 'host' || fields.has('port'))) return;
      fields.set(key, pair[1]);
      if (pair[2]) fields.set('port', pair[2]);
    }
    if (!password || /[\x00\r\n]/.test(password) || !address && !names[provider]) return;
    const body = [names[provider], address, ...Array.from(fields, ([role, value]) =>
      (role === 'authDb' ? 'authSource' : role) + '=' + value)].filter(Boolean).join('\n');
    const input = read(body, provider);
    if (!input || provider && input.provider !== provider || input.provider !== input.requested) return;
    const setup = global.SoduWorkConnectorConfig.setup({ key: 'connector-' + input.provider });
    if (!input.values[setup.host] || Object.values(input.values).some(value => !value) ||
        [...fields].some(([role, value]) => input.values[setup[role]] !== value)) return;
    // A direct host and database describe the target only. Leave authentication
    // to the catalog default unless explicitly supplied. Only a URI implies SRV.
    if (!address && input.provider === 'mongodb' && setup.srv) input.values[setup.srv] = 'false';
    input.tags = tags;
    Object.freeze(input.values);
    // Recheck the reviewed template and the actual destination at the point
    // of use. A changed host, rejected field or different driver needs fresh input.
    input.takePassword = (plan, values, key) => {
      if (plan.database !== input.provider || plan.setup.host !== setup.host || plan.setup.port !== setup.port ||
          key !== setup.auth.password || key !== plan.setup.auth?.password ||
          Object.entries(input.values).some(([field, value]) => values[field] !== value)) return;
      const authDb = setup.authDb;
      if (authDb && !input.values[authDb] && values[authDb] &&
          values[authDb] !== plan.fields?.find(field => field.key === authDb)?.default) return;
      const result = password;
      password = undefined;
      return result;
    };
    return Object.freeze(input);
  }
  global.SoduWorkDatabaseInput = Object.freeze({ read, names, catalog, deferred, privatePaste });
})(window);
