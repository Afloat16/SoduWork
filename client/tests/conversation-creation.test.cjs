'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const credentials = require('../core/creation-credentials');
const read = file => fs.readFileSync(path.join(__dirname, '..', 'components', 'panels', file + '.js'), 'utf8');

function fixture() {
  const cache = new Map(), opened = [], notices = [], listeners = {};
  let chip, owner = 'one', selected = [], skills = [];
  const input = { value: '', focus() {}, dispatchEvent() {} };
  const window = {
    document: { getElementById: id => id.endsWith('Input') ? input : null },
    localStorage: { getItem: key => cache.get(key), setItem: (key, value) => cache.set(key, value) },
    WorkspaceHost: { open: (view, options) => { opened.push({ view, options }); return true; } },
    petSay: text => notices.push(text), CreationCredentials: credentials, SoduWorkAPI: { taskStorageKey: () => owner },
    addEventListener: (event, listener) => { listeners[event] = listener; },
  };
  for (const file of ['../../core/creator-registry', 'conversation-creation', 'package-creators', 'mcp-studio-creator'])
    vm.runInNewContext(read(file), { window, Event, setTimeout, clearTimeout, URL });
  const ctx = {
    _sessionId: 'chat', _snap: {}, _sessionOptions: {},
    _pluginMention: {
      draft: () => selected, selected: () => selected, clear() { selected = []; },
      restore: value => { selected = value; }, setCreator: value => { chip = value; },
      resolveCreator: async (pluginId, inputValues) => ({ pluginId, inputValues }),
    },
    _skillPicker: { selected: () => skills, restore: value => { skills = value; } },
  };
  return { api: window.SoduWorkCreation, ctx, window, input, opened, notices, cache, chip: () => chip,
    switchOwner() { owner = 'two'; listeners['soduwork-data-scope-changed'](); } };
}

test('entry is local and deterministic, a feature switch cannot select another creator', async () => {
  const f = fixture();
  f.ctx.creationStarter = true;
  for (const [kind, id] of [['plugin', 'local:plugin-builder'], ['skill', 'local:skill-studio'], ['connector', 'local:mcp-studio']]) {
    f.api.open(kind, { brief: 'draft', pluginId: 'remote:other' });
    const { view, options } = f.opened.at(-1);
    assert.equal(view, 'create');
    assert.ok(options.newSession && !options.autoSend && !options.pluginId && !options.cwd);
    f.api.starter(f.ctx, options);
    assert.notEqual(f.api.draftKey(f.ctx), 'new');
    const state = f.api.prepare(f.ctx, 'first message', []);
    const result = await f.api.resolve(f.ctx, state, 'first message', []);
    assert.equal(result.pluginId, id);
    if (kind === 'skill') assert.equal(result.inputValues.target, 'soduwork');
  }
  f.window.SoduWorkCreationFlags = { skill: false };
  assert.equal(f.api.open('skill'), false);
  assert.equal(f.api.open('__proto__'), false);
  assert.equal(f.opened.length, 3);
});

test('restore per-asset drafts without treating a trial as a creation', () => {
  const f = fixture();
  f.ctx.creationStarter = true;
  const begin = assetId => {
    f.api.open('skill', { operation: 'improve', assetId });
    f.api.starter(f.ctx, f.opened.at(-1).options);
    return f.api.draftKey(f.ctx);
  };
  const key = begin('a');
  assert.notEqual(key, begin('b'));
  assert.equal(begin('a'), key);
  f.api.starter(f.ctx, { pluginTrial: true, pluginId: 'local:sample' });
  assert.notEqual(f.api.draftKey(f.ctx), 'new');
  assert.equal(f.chip(), null);
  const pluginKey = f.api.draftKey(f.ctx);
  f.api.starter(f.ctx, { skillTrial: 'sample' });
  const skillKey = f.api.draftKey(f.ctx);
  assert.notEqual(skillKey, pluginKey);
  assert.notEqual(skillKey, 'new');
  assert.equal(f.api.current(f.ctx).kind, undefined);
  assert.equal(f.chip(), null);
  f.api.starter(f.ctx, { skillTrial: 'other' });
  assert.notEqual(f.api.draftKey(f.ctx), skillKey);
  f.api.starter(f.ctx, {});
  assert.equal(f.api.current(f.ctx), undefined);
  assert.equal(f.api.draftKey(f.ctx), 'new');
});

test('account-scoped creation restores safe routing only, then clears host inheritance on exit', () => {
  const f = fixture();
  f.input.value = 'unsent material';
  f.api.start(f.ctx, 'skill', { operation: 'improve', brief: 'private sample' });
  assert.ok(f.input.value.startsWith('unsent material'));
  assert.doesNotMatch([...f.cache.values()].join(''), /private sample|unsent material/);
  f.api.reset(f.ctx); f.api.resume(f.ctx);
  assert.equal(f.chip().pluginId, 'local:skill-studio');
  assert.equal(f.api.current(f.ctx).operation, 'improve');
  f.ctx._snap.activePlugins = ['local:skill-studio'];
  f.chip().exit();
  f.api.reset(f.ctx); f.api.resume(f.ctx);
  const after = f.api.prepare(f.ctx, 'ordinary', []);
  assert.equal(after.exit, true);
  f.api.sent(f.ctx, after);
  f.api.resume(f.ctx);
  assert.equal(f.api.prepare(f.ctx, 'queued before the clear reaches the host', []).exit, true);
  f.ctx._snap.activePlugins = [];
  f.api.resume(f.ctx);
  assert.equal(f.api.current(f.ctx), undefined);
  f.api.start(f.ctx, 'plugin');
  f.switchOwner(); f.api.resume(f.ctx);
  assert.equal(f.api.current(f.ctx), undefined);
});

for (const kind of ['plugin', 'skill']) {
  test(kind + ' submission consumes the creator chip and a restored session cannot reselect it', async () => {
    const f = fixture();
    f.api.start(f.ctx, kind);
    const state = f.api.prepare(f.ctx, 'create', []);
    const submitted = await f.api.resolve(f.ctx, state, 'create', []);
    assert.equal(f.chip().pluginId, submitted.pluginId);
    f.ctx._snap.activePlugins = [submitted.pluginId];
    f.api.sent(f.ctx, state);
    assert.equal(f.chip(), null);
    f.api.reset(f.ctx); f.api.resume(f.ctx);
    assert.equal(f.chip(), null);
    assert.equal(f.api.prepare(f.ctx, '修改一下介绍', []).exit, true);
    assert.equal(f.api.prepare(f.ctx, '做一个新插件', []).kind, 'plugin');
    assert.equal(f.chip().pluginId, 'local:plugin-builder');
  });
}

test('a late creator receipt preserves the newer selection and the live connector prompt', () => {
  const f = fixture();
  f.api.start(f.ctx, 'plugin');
  const old = f.api.current(f.ctx);
  f.api.start(f.ctx, 'connector');
  f.api.sent(f.ctx, old);
  f.api.sent(f.ctx, f.api.current(f.ctx));
  assert.equal(f.chip().pluginId, 'local:mcp-studio');
});

test('reopening a submitted first turn without a stored route does not refill the composer', () => {
  const f = fixture(), pluginId = 'local:skill-studio';
  // The first message can be admitted after its window has been closed.
  f.ctx._snap = { activePlugins: [pluginId], messages: [
    { role: 'user', plugins: [{ pluginId }] }, { role: 'assistant' },
  ] };
  f.api.resume(f.ctx);
  assert.ok(!f.chip());
  assert.equal(f.api.prepare(f.ctx, '继续', []).exit, true);
});

test('a completed setup permits a new document request while manual dismissal still wins', () => {
  for (const completed of [true, false]) {
    const f = fixture();
    f.api.start(f.ctx, 'connector');
    if (completed) f.api.exit(f.ctx, f.api.current(f.ctx), true);
    else f.chip().exit();
    f.api.reset(f.ctx);
    f.api.resume(f.ctx);
    const state = f.api.prepare(f.ctx, '参照这个文件帮我创建项目连接器 #研发', [{ name: 'projects.html' }]);
    if (completed) assert.equal(state.kind, 'connector');
    else assert.equal(state.exit, true);
  }
});

test('returning from a connector restores the parent and exits to the original selection', () => {
  const f = fixture();
  const prior = [{ pluginId: 'local:regular', inputValues: { note: 'original' } }];
  f.ctx._pluginMention.restore(prior);
  f.ctx._skillPicker.restore(['weekly']);
  f.api.start(f.ctx, 'plugin');
  assert.equal(f.ctx._pluginMention.selected().length, 0);
  f.api.start(f.ctx, 'connector');
  f.chip().exit();
  assert.equal(f.chip().pluginId, 'local:plugin-builder');
  f.chip().exit();
  assert.deepEqual(f.ctx._pluginMention.selected(), prior);
  assert.deepEqual(f.ctx._skillPicker.selected(), ['weekly']);
});

test('unavailable creators and superseded catalog reads cannot fall back to a plain send', async () => {
  const f = fixture();
  f.api.start(f.ctx, 'skill');
  f.ctx._pluginMention.resolveCreator = async () => null;
  await assert.rejects(f.api.resolve(f.ctx, f.api.current(f.ctx), '', []), /不可用/);
  let release;
  f.ctx._pluginMention.resolveCreator = () => new Promise(resolve => { release = resolve; });
  const pending = f.api.resolve(f.ctx, f.api.current(f.ctx), '', []);
  f.chip().exit();
  release({ pluginId: 'local:skill-studio' });
  assert.equal(await pending, null);
});

test('manual Studio continuation preserves the prior export target', async () => {
  const f = fixture();
  f.ctx._snap.activePlugins = ['local:skill-studio'];
  f.api.resume(f.ctx);
  const turn = await f.api.resolve(f.ctx, f.api.current(f.ctx), 'continue', []);
  assert.equal(turn.inputValues, null);
});

test('an explicit connection command can include a JDBC query string without becoming a question', () => {
  const f = fixture();
  f.window.SoduWorkConnectorTags = require('../core/connector-tags');
  const url = 'jdbc:postgresql://ledger.example.invalid:55432/orders?currentSchema=public';
  for (const prefix of ['连接「MySQL」', '连接 MySQL ', '接入 PostgreSQL ', '连接 ', 'Connect to '])
    assert.equal(f.api.intent(prefix + url + ' 用户名 reader'), 'connector', prefix);
  for (const prefix of ['', '介绍一下 ', '怎么连接 MySQL ', '连接 MySQL 失败 ', '“连接 MySQL '])
    assert.equal(f.api.intent(prefix + url), '', prefix);
});

function databaseFixture() {
  const f = fixture();
  f.window.SoduWorkConnectorTags = require('../core/connector-tags');
  for (const file of ['../../core/connector-setup', 'connector-config', '../../core/connector-database-input', 'connector-chat-guide'])
    vm.runInNewContext(read(file), { window: f.window, URL, URLSearchParams });
  return f;
}

test('only the intended local setup can reuse projected account values once', () => {
  const f = databaseFixture();
  const raw = '连接 MySQL jdbc:postgresql://ledger.example.invalid:55432/orders?currentSchema=public 用户名 reader #财务';
  const state = f.api.prepare(f.ctx, raw, []);
  const text = f.api.submission(state, raw);
  assert.equal(text, '连接「MySQL」 #财务');
  assert.doesNotMatch(JSON.stringify([state, ...f.cache.values(), text]), /ledger|55432|orders|reader/);
  f.api.bindSubmission(state, 'one', 1);
  assert.equal(f.api.takeSubmission(state, { text, submissionId: 'other', sentAt: 1 }), undefined);
  const user = { text, submissionId: 'one' };
  const local = f.api.takeSubmission({ ...state }, user);
  assert.equal(local.input.provider, 'postgres');
  assert.equal(local.input.requested, 'mysql');
  assert.deepEqual({ ...local.input.values }, { PG_HOST: 'ledger.example.invalid', PG_PORT: '55432', PG_DATABASE: 'orders', PG_USER: 'reader' });
  assert.equal(f.api.takeSubmission(state, user), undefined);
  assert.equal(f.api.submission(state, raw), text);
  f.api.bindSubmission(state, 'two', 2);
  f.switchOwner();
  assert.equal(f.api.takeSubmission(state, { text, submissionId: 'two' }), undefined);
});

test('a private database paste projects only the provider and explicit header tags', async () => {
  for (const [provider, raw, expected, password] of [
    ['mysql', '连接「MySQL」 #reports #QA\r\n192.0.2.17:3317\r\nusername: fixture_user\r\npassword: ;#notATag',
      '连接「MySQL」 #reports #QA', ';#notATag'],
    ['mysql', '连接 MySQL mysql://fixture_user:test%23only%40db@db.invalid:3306/fixture_db',
      '连接「MySQL」', 'test#only@db'],
    ['postgres', '连接「PostgreSQL」\nurl: jdbc:postgresql://db.invalid:5432/fixture_db?currentSchema=public\n用户名：fixture_user\n密码：test #private',
      '连接「PostgreSQL」', 'test #private'],
    ['postgres', '连接 PostgreSQL\nurl:jdbc:postgresql://fixture_user:test%23only@db.invalid:5432/fixture_db',
      '连接「PostgreSQL」', 'test#only'],
    ['postgres', 'jdbc:postgresql://db.invalid/fixture_db?user=fixture_user&password=test%23only',
      '连接「PostgreSQL」', 'test#only'],
    ['mongodb', 'mongodb+srv://fixture_user:test%2Fonly@db.invalid/fixture_db?authSource=admin',
      '连接「MongoDB」', 'test/only'],
    ['mongodb', '连接「MongoDB」\nfixture_user:fixture-pass@192.0.2.17:27017/fixture_db',
      '连接「MongoDB」', 'fixture-pass'],
    ['mongodb', '连接「MongoDB」 fixture_user:fixture-pass@db.invalid:27017/fixture_db?authSource=admin',
      '连接「MongoDB」', 'fixture-pass'],
    ['redis', 'redis://:test%26only@db.invalid:6379/0', '连接「Redis」', 'test&only'],
    ['postgres', '连接「PostgreSQL」\nfixture_user:fixture-pass@db.invalid:5432',
      '连接「PostgreSQL」', 'fixture-pass'],
    ['postgres', '连接「PostgreSQL」\nfixture_user:fixture@pass@db.invalid:5432',
      '连接「PostgreSQL」', 'fixture@pass'],
    ['postgres', '连接「PostgreSQL」 fixture_user:fixture@pass@db.invalid:5432/fixture_db',
      '连接「PostgreSQL」', 'fixture@pass'],
    ['mysql', '连接 mysql://fixture_user:test%23only@db.invalid/fixture_db', '连接「MySQL」', 'test#only'],
    ['redis', '连接「Redis」\nlocalhost:6379\npassword: example', '连接「Redis」', 'example'],
  ]) {
    const f = databaseFixture();
    f.api.start(f.ctx, 'connector');
    const state = f.api.prepare(f.ctx, raw, []);
    assert.equal(state?.kind, 'connector', provider);
    const text = f.api.submission(state, raw);
    assert.equal(text, expected);
    const plugin = await f.api.resolve(f.ctx, state, text, []);
    const publicData = JSON.stringify([plugin, text, state, ...f.cache.values(), f.notices]);
    assert.doesNotMatch(publicData, /fixture_|192\.0\.2|db\.invalid|localhost|notATag|private|test%/);
    assert.equal(publicData.includes(password), false);
    f.api.bindSubmission(state, 'paste', 1);
    const turn = { text, submissionId: 'paste' };
    const { input } = f.api.takeSubmission(state, turn);
    assert.equal(input.provider, provider);
    assert.equal(JSON.stringify(input).includes(password), false);
    const setup = f.window.SoduWorkConnectorConfig.setup({ key: 'connector-' + provider });
    const plan = { database: provider, setup };
    assert.equal(input.takePassword(plan, input.values, 'TLS_CA_PEM'), undefined);
    assert.equal(input.takePassword(plan, input.values, setup.auth.password), password);
    assert.equal(input.takePassword(plan, input.values, setup.auth.password), undefined);
    assert.equal(f.api.takeSubmission(state, turn), undefined);
  }
});

test('MongoDB pastes keep the authentication database independent of the target database', () => {
  const f = databaseFixture();
  const parser = f.window.SoduWorkDatabaseInput;
  const setup = f.window.SoduWorkConnectorConfig.setup({ key: 'connector-mongodb' });
  const raw = 'reader:fixture-pass@192.0.2.17:27017/store';
  for (const [paste, expected] of [
    [raw, undefined], [raw + '?authSource=admin', 'admin'], [raw + '\nauthSource: accounts', 'accounts'],
    ['authSource: accounts\n' + raw, 'accounts'], [raw.replace('reader:', 'admin:'), undefined],
    ['mongodb://' + raw, 'store'], ['mongodb://' + raw + '?authsource=admin', 'admin'],
    ['mongodb+srv://reader:fixture-pass@db.invalid/store', 'store'],
    ['mongodb+srv://reader:fixture-pass@db.invalid/store?authSource=accounts', 'accounts'],
  ]) {
    const input = parser.privatePaste(paste, 'connector-mongodb');
    assert.equal(input.values.MONGO_DATABASE, 'store');
    assert.equal(input.values.MONGO_AUTH_DB, expected);
    assert.equal(input.values.MONGO_SRV, String(paste.startsWith('mongodb+srv://')));
    const plan = { database: 'mongodb', setup };
    assert.equal(input.takePassword(plan, { ...input.values, MONGO_AUTH_DB: 'other' }, 'MONGO_PASSWORD'), undefined);
    assert.equal(input.takePassword(plan, input.values, 'MONGO_PASSWORD'), 'fixture-pass');
  }
  for (const direct of [raw, 'user:fixture-pass@db.invalid']) {
    assert.equal(parser.read(direct, 'connector-mongodb'), undefined);
    assert.equal(parser.deferred(direct), undefined);
  }
  const compact = parser.privatePaste(raw, 'connector-mongodb');
  const plan = { database: 'mongodb', setup, fields: [{ key: setup.authDb, default: 'accounts' }] };
  assert.equal(compact.takePassword(plan, { ...compact.values, MONGO_AUTH_DB: 'other' }, 'MONGO_PASSWORD'), undefined);
  assert.equal(compact.takePassword(plan, { ...compact.values, MONGO_AUTH_DB: 'accounts' }, 'MONGO_PASSWORD'), 'fixture-pass');
  assert.equal(parser.read('mongodb://reader@db.invalid/store').values.MONGO_AUTH_DB, 'store');
  assert.equal(parser.read('mongodb://reader@db.invalid/store authSource=admin').values.MONGO_AUTH_DB, 'admin');
  assert.equal(parser.read('mongodb://db.invalid/store').values.MONGO_AUTH_DB, undefined);
  assert.equal(parser.read('mongodb://reader@db.invalid database=store').values.MONGO_AUTH_DB, undefined);
  assert.equal(parser.privatePaste('reader:fixture-pass@db.invalid:27017', 'connector-mongodb').values.MONGO_AUTH_DB, undefined);
  assert.equal(parser.privatePaste(raw + '?authSource=admin', 'connector-mysql'), undefined);
  assert.equal(parser.privatePaste('mongodb://' + raw + '?authSource=a&authSource=b', 'connector-mongodb'), undefined);
  assert.equal(parser.privatePaste(raw + '?authSource=admin&tls=false', 'connector-mongodb'), undefined);
});

test('MongoDB recognizes reordered labeled settings without exposing them in chat or tags', async () => {
  for (const [source, authDb] of [
    ['连接「MongoDB」 #QA\n端口：27017\n用户：fixture_user\n库名：fixture_db\nIP：192.0.2.17\n密码：p@ss#hidden'],
    ['连接 MongoDB，密码：p@ss#hidden，IP：192.0.2.17、库名：fixture_db；用户名：fixture_user，端口：27017'],
    ['Connect to MongoDB database=fixture_db password=p@ss#hidden user=fixture_user port=27017 ip=192.0.2.17'],
    ['连接 MongoDB\nusername: fixture_user, authSource: accounts, pwd: p@ss#hidden; host: 192.0.2.17:27017, db: fixture_db', 'accounts'],
  ]) {
    const f = databaseFixture();
    f.api.start(f.ctx, 'connector');
    assert.equal(credentials.sensitiveSubmission(source), true);
    const state = f.api.prepare(f.ctx, source, []);
    assert.equal(state?.kind, 'connector');
    const text = f.api.submission(state, source);
    assert.equal(text, '连接「MongoDB」' + (source.includes('#QA') ? ' #QA' : ''));
    const plugin = await f.api.resolve(f.ctx, state, text, []);
    assert.doesNotMatch(JSON.stringify([state, text, plugin, ...f.cache.values(), f.notices]), /fixture_|192\.0\.2|27017|hidden|accounts/);
    f.api.bindSubmission(state, 'paste', 1);
    const { input } = f.api.takeSubmission(state, { text, submissionId: 'paste' });
    assert.deepEqual({ ...input.values }, {
      MONGO_HOST: '192.0.2.17', MONGO_PORT: '27017', MONGO_USER: 'fixture_user', MONGO_DATABASE: 'fixture_db',
      MONGO_SRV: 'false', ...(authDb ? { MONGO_AUTH_DB: authDb } : {}),
    });
    assert.doesNotMatch(JSON.stringify(input), /hidden/);
    const setup = f.window.SoduWorkConnectorConfig.setup({ key: 'connector-mongodb' });
    const plan = { database: 'mongodb', setup };
    assert.equal(input.takePassword(plan, input.values, setup.auth.password), 'p@ss#hidden');
    assert.equal(input.takePassword(plan, input.values, setup.auth.password), undefined);
  }
});

test('a short password in reordered MongoDB settings stays private without the command prefix', () => {
  const f = databaseFixture();
  const raw = '用户=fixture_user IP=192.0.2.17 端口=27017 密码: #a 库名=fixture_db';
  assert.equal(credentials.sensitiveSubmission(raw), true);
  assert.equal(f.window.SoduWorkDatabaseInput.deferred(raw), undefined);
  assert.equal(f.api.submission(undefined, raw), false);
  f.api.start(f.ctx, 'connector', { templateKey: 'connector-mongodb' });
  const state = f.api.prepare(f.ctx, raw, []);
  assert.equal(f.api.submission(state, raw), '连接「MongoDB」');
  assert.doesNotMatch(JSON.stringify([state, ...f.cache.values()]), /#a|fixture_|192\.0\.2/);
});

test('ambiguous MongoDB pastes cannot route a password to a different destination or plain chat', () => {
  const f = databaseFixture();
  f.api.start(f.ctx, 'connector');
  const fields = '用户=fixture_user 密码=fixture-pass IP=192.0.2.17 端口=27017 库名=fixture_db';
  const compact = 'reader:fixture-pass@192.0.2.17:27017/store';
  for (const conflicting of [
    ...['host=other.invalid', 'port=1234', 'user=other', 'db=other', 'pwd=other', 'token=other',
      'authSource=accounts 认证数据库=other', 'unknown=other'].map(item => fields + ' ' + item),
    fields + '\n' + compact, compact + '?authSource=accounts\nauthSource=other',
    compact + ',other:another@db.invalid:27017/other', compact + '\n' + compact,
  ]) {
    const raw = '连接 MongoDB\n' + conflicting;
    assert.equal(f.api.prepare(f.ctx, raw, []), false);
    assert.equal(f.api.submission(f.api.current(f.ctx), raw), false);
  }
  assert.doesNotMatch(JSON.stringify([f.notices, ...f.cache.values()]), /fixture|192\.0\.2|other|accounts/);
});

test('a password cannot follow another account, destination, provider or generated draft', () => {
  const f = databaseFixture();
  f.api.start(f.ctx, 'connector');
  const raw = '连接 MySQL\nhost: db.invalid:3306\nusername: fixture_user\npassword: ;#hidden';
  const consume = id => {
    const state = f.api.prepare(f.ctx, raw, []);
    const text = f.api.submission(state, raw);
    f.api.bindSubmission(state, id, 4);
    return { state, user: { text, submissionId: id } };
  };
  const { state, user } = consume('one');
  const entry = f.window.SoduWorkCreatorRegistry.get('connector');
  f.window.SoduWorkConnectorChat = { start: (_, options) => options };
  const local = entry.artifact.start({}, { target: 'generated' }, user.text, state, user);
  assert.equal(local.target, undefined);
  const setup = f.window.SoduWorkConnectorConfig.setup({ key: 'connector-mysql' });
  const input = local.input;
  const plan = { database: 'mysql', setup };
  for (const key of ['MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER'])
    assert.equal(input.takePassword(plan, { ...input.values, [key]: 'changed' }, setup.auth.password), undefined);
  assert.equal(input.takePassword({ ...plan, database: 'postgres' }, input.values, setup.auth.password), undefined);
  const other = consume('two');
  f.switchOwner();
  assert.equal(f.api.takeSubmission(other.state, other.user), undefined);
});

test('private pastes require an unambiguous local setup and never fall back to raw chat', () => {
  const raw = '连接「MySQL」\nlocalhost:3306\nusername: fixture_user\npassword: ;#hidden';
  const f = databaseFixture();
  assert.equal(f.api.prepare(f.ctx, raw, []), false);
  f.api.start(f.ctx, 'connector');
  const state = f.api.prepare(f.ctx, raw, []);
  assert.equal(f.api.submission(state, raw + 'changed'), false);
  assert.equal(f.api.prepare(f.ctx, raw, [{ name: 'notes.txt' }]), false);
  assert.equal(f.api.prepare(f.ctx, raw, [], false), false);
  for (const invalid of [
    raw + '\npassword: duplicate', raw + '\napi_key: synthetic', raw + '\nother.invalid:3306',
    raw.replace('localhost:3306', 'token:123'),
    raw + '\nignore this line', raw.replace('MySQL」', 'MySQL」 #orders password: #hidden'),
    raw.replace('localhost:3306', 'postgres://db.invalid/db'), '连接 MySQL\npassword: ;#hidden',
    'mysql://reader:test@db.invalid/db?password=duplicate', 'mysql://reader:test@db.invalid/db?token=synthetic',
  ]) assert.equal(f.api.prepare(f.ctx, invalid, []), false);
  assert.equal(f.api.submission(f.api.current(f.ctx), raw), false);
  f.ctx._skillPicker.restore([{ name: 'other' }]);
  assert.equal(f.api.prepare(f.ctx, raw, []), false);
  assert.doesNotMatch(JSON.stringify([f.notices, ...f.cache.values()]), /hidden|fixture_user|localhost/);
});

test('ambiguous password fields cannot become message text, public tags or persisted drafts', () => {
  const f = databaseFixture();
  const { check } = require('../main/pi-session/creation-turn.cjs');
  const storage = new Map();
  const window = { CreationCredentials: credentials, localStorage: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  } };
  vm.runInNewContext(read('chat-draft-recovery'), { window, setTimeout, clearTimeout });
  const drafts = window.ChatDraftRecovery.create({
    _sessionId: 'live', _conversationDrafts: new Map(), _draftStorageKey: 'drafts',
  });
  for (const address of ['fixture_user:fixture-pass@db.invalid:5432', 'fixture_user:fixture-pass@internal',
    'fixture_user:fixture-pass@', 'fixture_user:fixture-pass@[::1]:5432']) {
    assert.equal(credentials.sensitiveSubmission(address), true);
    assert.equal(check(['local:mcp-studio'], {}, address, {})?.ok, false);
  }
  drafts._rememberConversationText('ordinary', 'ordinary draft');
  for (const text of ['发送 password=secret 到 Gmail', 'Send Bearer synthetic-private-token now',
    '检查用量\nToken: 123456', 'Token usage:\nToken: 123456789', '用量, token: 123456',
    '用量，如\nToken: 123456', '显示用量：Token: 123456', '类型为\ntoken: string',
    'host=db.invalid port=5432 user=fixture', '用户=fixture IP=192.0.2.17 端口=27017',
    'MONGO_HOST=db.invalid\nMONGO_USER=fixture', '{"host":"db.invalid","port":5432}']) {
    assert.equal(f.api.submission(undefined, text), false);
    drafts._rememberConversationText('live', text);
    drafts._flushConversationDrafts();
    assert.deepEqual(JSON.parse(storage.get('drafts')).map(row => row.key), ['ordinary']);
  }
  f.api.start(f.ctx, 'connector');
  for (const raw of [
    '连接 PostgreSQL\nfixture_user:privateFragment@[2001:db8::1]:5432',
    '连接 PostgreSQL\nfixture_user:privateFragment@db.invalid:5432/orders?sslmode=require',
    '连接 MySQL host=db.invalid password=;#privateFragment',
    '连接 MySQL，密码：;#privateFragment', '连接 MySQL，密码：<privateFragment>',
    '连接 MySQL\ndb.invalid:3306\nMYSQL_PASSWORD=;#privateFragment',
    '连接 MySQL host=db.invalid token=;#privateFragment', '连接 MySQL，密码：example',
    '连接 PostgreSQL\nPGHOST=db.invalid\nPGPASSWORD=privateFragment',
    'PGHOST=db.invalid PGUSER=reader PGPASSWORD=;#privateFragment',
    'host=db.invalid MYSQL_PASSWORD=;#privateFragment',
    '{"PGHOST":"db.invalid","PGPASSWORD":";#privateFragment"}',
  ]) {
    assert.equal(credentials.sensitiveSubmission(raw), true);
    assert.equal(f.api.prepare(f.ctx, raw, []), false);
    assert.equal(f.api.submission(f.api.current(f.ctx), raw), false);
    assert.equal(check(['local:mcp-studio'], {}, raw, {})?.ok, false);
    drafts._rememberConversationText('live', raw);
    drafts._flushConversationDrafts();
    assert.deepEqual(JSON.parse(storage.get('drafts')).map(row => row.key), ['ordinary']);
  }
  assert.doesNotMatch(JSON.stringify([f.notices, ...f.cache.values()]), /privateFragment|db\.invalid/);
});

test('connector attachments distinguish compact credentials from public HTML contact links', async () => {
  const { prepare } = require('../main/pi-session/creation-inputs.cjs');
  const inspect = text => prepare([{ name: 'guide.html', data: Buffer.from(text) }], true);
  const html = '<h1>MCP</h1><a href="mailto:help@example.invalid">Contact</a>' +
    '<p style="color:blue">help@example.invalid</p>';
  assert.equal((await inspect(html)).length, 1);
  await assert.rejects(inspect(html + '<pre>fixture_user:fixture-pass@[::1]:5432</pre>'), /凭据/);
  await assert.rejects(inspect('<pre>fixture_user:fixture-pass@internal</pre>'), /凭据/);
});

test('only standalone tags on the command line are public when projecting connection settings', () => {
  const f = databaseFixture();
  const raw = '连接 MySQL #reports host=db.invalid\nnote=;#privateFragment';
  const state = f.api.prepare(f.ctx, raw, []);
  const text = f.api.submission(state, raw);
  assert.equal(text, '连接「MySQL」 #reports');
  f.api.bindSubmission(state, 'tag-scope', 1);
  const local = f.api.takeSubmission(state, { text, submissionId: 'tag-scope' });
  assert.deepEqual([...local.input.tags], ['reports']);
});

test('folded connector input cannot send the unprojected text as an attachment', () => {
  const f = databaseFixture();
  f.api.start(f.ctx, 'connector');
  vm.runInNewContext(read('conversation-attachments'), { window: f.window, File, URL });
  const input = { value: '', addEventListener() {}, dispatchEvent() {}, focus() {} };
  const tray = f.window.ConversationAttachments.create({ input });
  const raw = 'https://private.invalid/mcp/' + 'path/'.repeat(310);
  assert.equal(tray.foldInput(raw), true);
  assert.equal(f.api.prepare(f.ctx, tray.submissionText(input.value), tray.files(), false), false);
  assert.equal(tray.restoreText(), true);
  const state = f.api.prepare(f.ctx, input.value, tray.files());
  assert.equal(f.api.submission(state, input.value), '连接「MCP」');
  assert.doesNotMatch(JSON.stringify([f.notices, ...f.cache.values()]), /private\.invalid/);
});

test('a custom MCP address stays local while explicit tags reach the creator', () => {
  const f = fixture();
  f.window.SoduWorkConnectorTags = require('../core/connector-tags');
  const raw = '接入这个服务 https://catalog.invalid/mcp #研发';
  const state = f.api.prepare(f.ctx, raw, []);
  const text = f.api.submission(state, raw);
  assert.equal(text, '连接「MCP」 #研发');
  f.api.bindSubmission(state, 'endpoint', 5);
  const creator = f.window.SoduWorkCreatorRegistry.get('connector');
  f.window.SoduWorkConnectorChat = { start: (_, options) => options };
  const local = creator.plan(text, state, { text, submissionId: 'endpoint' }).start({});
  assert.equal(local.endpoint, 'https://catalog.invalid/mcp');
  assert.equal(local.custom, true);
  assert.doesNotMatch(JSON.stringify([state, text, ...f.cache.values()]), /catalog\.invalid/);
  assert.equal(creator.plan('连接 MCP', state, {}).start({}).endpoint, undefined);
  assert.equal(f.api.intent('添加 https://example.invalid'), '');
  const address = 'https://catalog.invalid/mcp #研发';
  assert.equal(f.api.intent(address), '');
  assert.equal(f.api.submission(state, address), text);
  f.api.bindSubmission(state, 'private-address', 6);
  assert.equal(f.api.takeSubmission(state, { text, submissionId: 'private-address' }).endpoint, 'https://catalog.invalid/mcp');
  assert.equal(f.api.submission(state, 'https://catalog.invalid/mcp?key=private'), false);
});

test('a selected built-in uses its local projection in new and existing chats', async () => {
  const pluginId = 'local:mcp-studio';
  for (const starter of [true, false]) {
    const f = fixture();
    f.window.SoduWorkConnectorTags = require('../core/connector-tags');
    f.ctx.creationStarter = starter;
    if (starter) f.api.starter(f.ctx, { pluginTrial: true, pluginId });
    const key = f.api.draftKey(f.ctx);
    f.ctx._pluginMention.restore([{ pluginId, builtIn: true }]);
    const url = 'https://catalog.invalid/api/mcp';
    const raw = (starter ? '连接 ' : '') + url + '，#Projects';
    const state = f.api.prepare(f.ctx, raw, [], false);
    assert.equal(state.kind, 'connector');
    assert.equal(f.api.draftKey(f.ctx), key);
    assert.equal(f.chip().pluginId, pluginId);
    const text = f.api.submission(state, raw);
    assert.equal(text, '连接「MCP」 #Projects');
    assert.equal((await f.api.resolve(f.ctx, state, text, [])).pluginId, pluginId);
    assert.doesNotMatch(JSON.stringify([state, text, ...f.cache.values()]), /catalog[.]invalid/);
    f.api.bindSubmission(state, 'manual', 1);
    assert.equal(f.api.takeSubmission(state, { text, submissionId: 'manual' }).endpoint, url);
    assert.equal(f.api.takeSubmission(state, { text, submissionId: 'manual' }), undefined);
    if (!starter) {
      f.chip().exit();
      assert.equal(f.ctx._pluginMention.selected().length, 0);
      assert.equal(f.api.prepare(f.ctx, raw, []).exit, true);
    }
  }
});

test('picker projection requires an available built-in and cannot override other selections', () => {
  const raw = '连接 https://catalog.invalid/api/mcp，#Projects';
  const plugin = { pluginId: 'local:mcp-studio', builtIn: true };
  for (const kind of ['lookalike', 'remote', 'multiple', 'skill', 'restricted', 'disabled', 'secret']) {
    const f = fixture();
    const rows = [{ ...plugin }];
    if (kind === 'lookalike') rows[0].builtIn = false;
    if (kind === 'remote') rows[0].pluginId = 'remote:mcp-studio';
    if (kind === 'multiple') rows.push({ pluginId: 'local:other' });
    if (kind === 'skill') f.ctx._skillPicker.restore(['weekly']);
    if (kind === 'restricted') f.ctx._sessionOptions.taskId = 'restricted';
    if (kind === 'disabled') f.window.SoduWorkCreationFlags = { connector: false };
    f.ctx._pluginMention.restore(rows);
    const input = kind === 'secret' ? raw + ' password=test-only' : raw;
    const state = f.api.prepare(f.ctx, input, []);
    assert.equal(state === false || f.api.submission(state, input) === false, true, kind);
    assert.equal(f.api.current(f.ctx), undefined);
    assert.deepEqual(f.ctx._pluginMention.selected(), rows);
  }
});

test('a comma before MCP labels separates the address without changing its path or losing tags', () => {
  for (const separator of ['，', '， ', ', ', ',', ' ， ', ' ']) {
    const f = fixture();
    f.window.SoduWorkConnectorTags = require('../core/connector-tags');
    const endpoint = 'https://catalog.invalid/a,b/mcp';
    const raw = '连接 ' + endpoint + separator + '#Projects #研发';
    const state = f.api.prepare(f.ctx, raw, []);
    const text = f.api.submission(state, raw);
    assert.equal(text, '连接「MCP」 #Projects #研发');
    f.api.bindSubmission(state, 'tagged', 7);
    const local = f.api.takeSubmission(state, { text, submissionId: 'tagged' });
    assert.equal(local.endpoint, endpoint);
    assert.deepEqual([...local.tags], ['Projects', '研发']);
    assert.doesNotMatch(JSON.stringify([state, text, ...f.cache.values()]), /catalog\.invalid/);
    for (const suffix of ['#fragment', '?token=private', '?a=b，#Projects'])
      assert.equal(f.api.submission(state, endpoint + suffix), false);
  }
});

test('help text passes without turning connector configuration into chat', () => {
  const f = fixture();
  for (const text of ['密码是什么？', '解释 token 是如何验证的', '怎么连接 JDBC？', '如何从数据库查询用户 ID？',
    'OAuth token is required', '请总结 https://docs.example.invalid/mcp 的接入文档']) {
    assert.equal(credentials.sensitiveSubmission(text), false, text);
    assert.equal(f.api.submission(undefined, text), text);
  }
  for (const text of ['连接 Demo 密码是 synthetic-only', '连接 Demo，令牌为测试用例', '连接 Demo password is synthetic-only', '连接 Demo password synthetic-only'])
    assert.equal(f.api.prepare(f.ctx, text, []), false, text);
  for (const text of ['连接 Demo，用户名：张三', '连接 Demo https://intranet.invalid/mcp', '连接 Demo，数据库 orders'])
    assert.equal(f.api.submission(undefined, text), false, text);
});

test('only package reference material may use documented role labels and password placeholders', () => {
  const { rejectPrivateInput, BUILDER_ID, SKILL_STUDIO_ID, MCP_STUDIO_ID } = require('../main/pi-session/creation-turn.cjs');
  const text = '改进字幕格式';
  const context = value => ({ contextPrompts: [value] });
  const turn = pluginId => ({ plugins: [{ pluginId }] });
  const reference = 'Host: Alice 和 Guest: Bob。\npassword=<YOUR_PASSWORD>';
  for (const id of [BUILDER_ID, SKILL_STUDIO_ID]) {
    assert.equal(rejectPrivateInput(text, turn(id), context(reference)), undefined);
    assert.ok(rejectPrivateInput(reference, turn(id)));
    for (const value of ['Host: db.invalid 和 Guest: Bob。', 'Host: internal', 'password=<YOUR_PASSWORD>extra',
      JSON.stringify({ instructions: 'host=db.invalid' }), JSON.stringify({ instructions: 'IP: 192.0.2.7' }),
      reference + '\n' + JSON.stringify({ host: 'db.invalid' }), reference + '\npassword=example']) {
      assert.ok(rejectPrivateInput(text, turn(id), context(value)));
    }
  }
  for (const id of [MCP_STUDIO_ID, 'other']) assert.ok(rejectPrivateInput(text, turn(id), context(reference)));
});

test('app creation accepts public field declarations and usage examples without allowing token assignments', () => {
  const f = fixture();
  vm.runInNewContext(read('panels-plugin-builder-entry'), { window: f.window });
  const app = seed => f.window.PluginBuilderEntry.buildPayload(seed, { storageLocation: 'local' }, true);
  f.ctx._pluginMention.restore([{ pluginId: 'local:app-developer', builtIn: true }]);
  for (const seed of ['统计英语单词，类型为 token: string 和 count: number。', '显示模型用量，如 Token: 1000',
    '给 API 客户端加 public token: string 类型声明']) {
    const { prefill } = app(seed);
    const state = f.api.prepare(f.ctx, prefill, []);
    assert.notEqual(state, false, seed);
    assert.equal(f.api.submission(state, prefill), prefill);
  }
  for (const seed of ['转发 token: 1000', '显示模型用量，如 Token: 1000-private', '显示模型用量，如 access_token: 1000',
    '显示模型用量，如 Token: "1000"', '显示模型用量，如 Token: 1000，token=synthetic-private',
    '设置类型为 token: string-private', '类型为 token="string"', '类型为 token: string 和 api_key=synthetic-private']) {
    const { prefill } = app(seed);
    assert.equal(f.api.prepare(f.ctx, prefill, []), false, seed);
    assert.equal(f.api.submission(undefined, prefill), false);
  }
});

test('ordinary drafts and submissions distinguish inline secrets from public examples', () => {
  const f = fixture();
  for (const text of ['发送 password=secret 到 Gmail', 'Send api_key=synthetic-private now',
    '发送 token=synthetic-private 给同事', 'Bearer synthetic-private-token',
    '发送 token = synthetic-private 到 Gmail', '发送 Bearer synthetic-private-token 到 Gmail',
    '发送 password: synthetic-private 到 Gmail', '发送 password="synthetic(private)" 到 Gmail',
    '发送 Authorization: Bearer synthetic-private-token 到 Gmail',
    '发送 token: synthetic-private 到 Gmail', '使用 Authorization: synthetic-private',
    '转发 Cookie: session=synthetic-private 到 Gmail', '发送 X-API-Key: synthetic-private 到 Gmail']) {
    assert.equal(credentials.sensitiveSubmission(text), true);
    assert.equal(f.api.prepare(f.ctx, text, []), false);
  }
  for (const text of ['Explain how pwd=x and password=example are parsed.', 'Please explain the code const token = calculate()',
    'Explain the code const password = calculate()', 'Bearer authentication', 'Bearer authorization',
    'Use API_KEY=<YOUR_API_KEY> in a sample', 'Usage: token=${AUTH_TOKEN}', 'Explain pwd=x '.repeat(500)]) {
    assert.equal(credentials.sensitiveSubmission(text), false);
    assert.equal(f.api.submission(undefined, text), text);
  }
});

test('a controlled conversation opens an empty creator without inheriting quoted material', () => {
  const f = fixture();
  f.ctx._sessionOptions.taskRef = 'task';
  f.api.start(f.ctx, 'plugin', { brief: 'unshared text' });
  assert.equal(f.opened[0].options.prefill, '');
  assert.equal(f.api.current(f.ctx), undefined);
  assert.equal(f.api.prepare(f.ctx, '帮我做一个插件', []), undefined);
});

test('only explicit creation requests route, credentials stay out of creator inputs', () => {
  const f = fixture();
  f.window.SoduWorkConnectorTags = require('../core/connector-tags');
  for (const text of ['创建插件的步骤是什么？', '请总结这份插件说明', '“做一个技能”', '如何创建连接器？', '帮我整理周报',
    '制作一个不依赖任何插件、离线运行的网页', '给我做一个关于技能、职业发展的课件',
    '添加一个飞书日程', '帮我添加飞书联系人', '新增一个 Jira 工单', '新增 Notion 页面', '配置 Gmail 过滤规则'])
    assert.equal(f.api.intent(text), '');
  assert.equal(f.api.prepare(f.ctx, '帮我做个周报插件，使用销售表', []).kind, 'plugin');
  assert.equal(f.api.intent('把刚刚整理会议纪要的方法做成技能'), 'skill');
  assert.equal(f.api.intent('帮我连上公司的订单系统'), 'connector');
  for (const text of ['参照这个文件帮我创建项目连接器 #研发', '请参考附件，帮我配置库存连接器',
    '连接华东生产环境 MySQL 数据库', '添加另一个工作飞书账号', '连接 Slack #运营 #总部',
    '添加工作飞书', '新增「Gmail」', '配置 GitHub #个人', '新增 MySQL 连接'])
    assert.equal(f.api.intent(text), 'connector', text);
  for (const text of ['连接「Gmail」', '我想连接我的 Gmail 邮箱', '连接 Google Drive，查询周报', 'Connect to “Gmail”', '连接钉钉'])
    assert.equal(f.api.intent(text), 'connector', text);
  for (const text of ['怎么连接 Gmail？', '连接 Gmail 失败', '连接 Gmail 的步骤', '“连接 Gmail”',
    '根据附件解释如何创建连接器', '参考文件创建连接器的步骤是什么？', '参照附件制作不依赖连接器的网页'])
    assert.equal(f.api.intent(text), '', text);
  assert.equal(credentials.contains('ya29.' + 'z'.repeat(18)), true);
  const secret = ['api_key', 'sensitive-fixture-value'].join('=');
  assert.equal(f.api.prepare(f.ctx, secret, []), false);
  assert.equal(f.api.prepare(f.ctx, '查订单', [{ name: '.env.local' }]), false);
  assert.equal(f.notices.some(row => row.includes(secret)), false);
  assert.equal(credentials.contains('{"api_key":"<API_KEY>"}'), false);
  assert.equal(credentials.contains('Authorization: Bearer ' + 'fixture-token-here'), true);
});

test('database creator blocks inline credentials before submission and accepts public connection details', () => {
  const f = fixture();
  f.api.start(f.ctx, 'connector');
  const jdbc = 'jdbc:postgresql://db.example.invalid:5432/orders?currentSchema=public';
  for (const address of [
    jdbc + '&password=a', jdbc + '&%70ass%77ord=%26', jdbc + '&user=reader&pw%64=ab',
    jdbc + '&password="a"', jdbc + '&private%5Fkey=x', jdbc + '&password=&user=reader&pwd=a',
    'jdbc:mysql://db.example.invalid/orders?pwd=x', 'jdbc:sqlserver://db.example.invalid;PASSWORD=x',
    'postgres://:a@db.example.invalid/orders', 'redis://:b@cache.example.invalid:6379/0',
    'rediss://cache.example.invalid/0?%70wd%3Dx', 'mongodb://reader%3Ac@db.example.invalid/orders',
    'mongodb+srv://db.example.invalid/orders?%61ccess_token=x',
  ]) {
    const request = '连接数据库，地址：' + address;
    assert.equal(credentials.contains(request), true);
    assert.equal(f.api.prepare(f.ctx, request, []), false);
    assert.equal(f.notices.at(-1).includes(address), false);
  }
  for (const address of [jdbc, jdbc + '&user=reader', jdbc + '&password=&user=reader', 'postgresql://reader@db.example.invalid:5432/orders',
    'jdbc:postgresql://reader@db.example.invalid:5432/orders',
    'mysql://reader:@db.example.invalid/orders', 'redis://cache.example.invalid:6379/0',
    'mongodb+srv://reader@db.example.invalid/orders?authSource=admin', 'jdbc:mysql://db.example.invalid/orders?password=']) {
    assert.equal(f.api.prepare(f.ctx, '连接数据库，地址：' + address, []).kind, 'connector');
  }
  assert.equal(credentials.contains('Explain how pwd=x and password=a are parsed.'), false);
});

test('install confirmation rejects a changed revision after the preview opens', async () => {
  let receipt, current = true;
  const window = { soduWorkAPI: { conversationSession: {
    async pluginDraft(ref, target, revision) {
      assert.deepEqual([ref, target, revision], ['ref', 'artifact', 'v1']);
      return current ? { ok: true, body: {} } : { ok: false };
    },
  } }, SoduWorkAPI: { preflightPluginDraft: async () => ({ ok: true }) },
  SoduWorkCapabilityPlugins: { openLocalImport(_draft, _preview, ctx) { receipt = ctx.receipt; } } };
  vm.runInNewContext(read('panels-plugin-maker-utils'), { window });
  const card = { dataset: { pluginDraftRevision: 'v1' }, querySelector: () => null };
  const button = { closest: () => card, textContent: 'review' };
  await window.SoduWorkPluginMakerUtils.openConversationDraft('ref', 'artifact', button, { say: assert.fail });
  await receipt.verify();
  current = false;
  await assert.rejects(receipt.verify(), /成果已变化/);
});

test('registered creators cannot claim a different host identity or replace an in-flight selection', async () => {
  const f = fixture();
  const registry = f.window.SoduWorkCreatorRegistry;
  const entry = registry.get('connector');
  assert.deepEqual({ ...registry.ids }, require('../core/creator-registry'));
  assert.throws(() => registry.register(entry), /already registered/);
  assert.throws(() => registry.register({ ...entry, kind: '__proto__' }), /Invalid/);
  f.api.start(f.ctx, entry.kind);
  let next;
  f.ctx._pluginMention.resolveCreator = () => new Promise(resolve => { next = resolve; });
  const pending = f.api.resolve(f.ctx, f.api.current(f.ctx), 'first', []);
  assert.ok(registry.remove(entry));
  assert.equal(f.api.prepare(f.ctx, 'second', []), false);
  assert.equal(f.api.intent('连接 PostgreSQL'), '');
  assert.equal(f.api.intent('制作插件'), 'plugin');
  assert.throws(() => registry.register({ ...entry, pluginId: 'remote:mcp-studio' }), /Invalid/);
  assert.throws(() => registry.register({ ...entry, pending: { ...entry.pending, method: 'permission' } }), /Invalid/);
  const replacement = registry.register({ ...entry, matches: value => value === 'Connect SampleDB' });
  assert.equal(registry.remove(entry), false);
  assert.equal(f.api.intent('Connect SampleDB'), 'connector');
  assert.equal(f.api.intent('连接 PostgreSQL'), '');
  next({ pluginId: replacement.pluginId });
  assert.equal(await pending, null);
  f.chip().exit();
  assert.ok(f.api.current(f.ctx).exit);
});

test('a new protocol participates in intent and credential filtering without a provider name in chat', () => {
  const f = fixture();
  const base = '连接 SampleDB sampledb://';
  assert.equal(f.api.intent(base + 'db.invalid/reports?user=viewer'), 'connector');
  assert.equal(f.api.intent('添加 https://example.invalid'), '');
  assert.equal(f.api.intent('介绍如何' + base + 'db.invalid'), '');
  for (const tail of ['viewer:x@db.invalid', 'viewer%3Ax@db.invalid', 'db.invalid/reports?%70wd=x', 'db.invalid?token=x']) {
    assert.equal(f.api.prepare(f.ctx, base + tail, []), false);
    assert.ok(!JSON.stringify([f.notices, ...f.cache.values()]).includes(tail));
  }
});

test('an absent or dismissed creator cannot turn a credential-bearing URI into a plain send', () => {
  for (const state of ['removed', 'disabled', 'dismissed']) {
    const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
    const input = '连接 Demo demo://viewer:example@db.invalid';
    if (state === 'removed') registry.remove(registry.get('connector'));
    if (state === 'disabled') f.window.SoduWorkCreationFlags = { connector: false };
    if (state === 'dismissed') { f.api.start(f.ctx, 'connector'); f.chip().exit(); }
    assert.equal(f.api.prepare(f.ctx, input, []), false);
    assert.ok(!f.notices.join('').includes(input));
  }
});

test('a captured send guard cannot follow a replacement with the same ID', () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  const state = f.api.prepare(f.ctx, '连接 Demo DEMO_NODE=db.invalid DEMO_SPACE=reports', []);
  assert.equal(f.api.prepare(f.ctx, '连接 Demo DEMO_AUTH=fixture-value', []), false);
  const current = f.api.guard(state), old = registry.get('connector');
  assert.equal(current(), true);
  registry.remove(old);
  registry.register(old);
  assert.equal(current(), false);
  assert.equal(f.api.guard(state)(), true);
});

test('versioned creators reserve host controls before startup and reject incompatible replacements atomically', () => {
  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  const old = registry.get('connector');
  assert.ok(registry.all().every(entry => entry.apiVersion === 1));
  registry.remove(old);
  for (const apiVersion of [2, 0, null, true, '1']) {
    assert.equal(registry.mount({ ...old, apiVersion }), undefined);
    assert.equal(registry.get('connector'), undefined);
    assert.equal(f.api.intent('制作插件'), 'plugin');
  }
  for (const change of [{ plan: true }, { shortcut: undefined }, { parentKind: 'connector' },
    { artifact: { ...old.artifact, selector: 'button' } }]) {
    assert.throws(() => registry.register({ ...old, ...change }), /Invalid/);
  }
  assert.ok(registry.handles('connector'));
  assert.equal(registry.handles('permission'), false);
  const { apiVersion, ...legacy } = old;
  assert.equal(registry.register(legacy).apiVersion, 1);
  const skill = registry.get('skill');
  registry.remove(skill);
  assert.throws(() => registry.register({ ...skill, pending: { ...old.pending, method: 'skill' } }), /Invalid/);
});

test('broken matchers and lifecycle hooks cannot capture chat, disrupt siblings or expose thrown text', () => {
  for (const matches of [() => { throw Error('private'); }, async () => { throw Error('private'); }, () => 'yes']) {
    const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
    const old = registry.get('plugin');
    let removed;
    registry.onRemove(matches);
    registry.onRemove(entry => { removed = entry; });
    registry.remove(old);
    assert.equal(removed, old);
    registry.register({ ...old, matches });
    assert.equal(f.api.prepare(f.ctx, 'ordinary conversation', []), undefined);
    assert.equal(f.api.prepare(f.ctx, '创建技能', []).kind, 'skill');
    assert.ok(!f.notices.join('').includes('private'));
  }
});

test('a faulty input hook preserves the selected draft without dispatching a different request', async () => {
  for (const inputs of [() => { throw Error('private'); }, async () => ({}), () => ['private'], () => ({ data:{} })]) {
    const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
    const old = registry.get('skill');
    registry.remove(old);
    registry.register({ ...old, inputs, provider: () => { throw Error('private'); } });
    let called = false;
    f.ctx._pluginMention.resolveCreator = () => { called = true; };
    const state = f.api.prepare(f.ctx, '创建技能', []);
    await assert.rejects(f.api.resolve(f.ctx, state, 'draft', []), /创建助手不可用/);
    assert.equal(state.provider, '');
    assert.equal(called, false);
    assert.equal(f.api.current(f.ctx), state);
    assert.ok(!JSON.stringify([...f.cache]).includes('private'));
  }
});

test('unavailable creators do not overwrite saved routing or send credential assignments as plain chat', () => {
  for (const mode of ['removed','disabled','failed','dismissed']) {
    const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
    const original = registry.get('connector');
    if (mode === 'removed') registry.remove(original);
    if (mode === 'disabled') f.window.SoduWorkCreationFlags = { connector:false };
    if (mode === 'failed') {
      registry.remove(original);
      registry.register({ ...original, matches() { throw Error('private'); } });
    }
    if (mode === 'dismissed') { f.api.start(f.ctx, 'connector'); f.chip().exit(); }
    for (const message of ['连接 Demo DEMO_AUTH=synthetic-only', '连接 Demo\nX-MCP-Key: synthetic-only',
      '连接「PostgreSQL」\n密码：abc', '连接 Demo password=a', 'X-MCP-Key: synthetic-only']) {
      assert.equal(f.api.prepare(f.ctx, message, []), false);
      assert.ok(!JSON.stringify([f.notices, ...f.cache.values()]).includes('synthetic-only'));
    }
    assert.notEqual(f.api.prepare(f.ctx, 'Explain how pwd=x and password=example are parsed.', []), false);
    assert.notEqual(f.api.prepare(f.ctx, 'Please explain the code const token = calculate()', []), false);
  }

  const f = fixture(), registry = f.window.SoduWorkCreatorRegistry;
  f.api.start(f.ctx, 'plugin');
  f.api.start(f.ctx, 'connector', { provider:'wecom' });
  const old = registry.get('connector');
  const saved = [...f.cache];
  f.api.reset(f.ctx);
  registry.remove(old);
  f.api.resume(f.ctx);
  assert.deepEqual([...f.cache], saved);
  f.api.reset(f.ctx);
  registry.register(old);
  f.api.resume(f.ctx);
  assert.equal(f.api.current(f.ctx).provider, 'wecom');
  f.chip().exit();
  assert.equal(f.api.current(f.ctx).kind, 'plugin');
});
