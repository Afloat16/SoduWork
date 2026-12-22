'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sqlPreview } = require('../main/conversation/connector-sql-preview.cjs');

const change = (provider, input) => sqlPreview(provider, 'database_change', { table: 'orders', ...input });
const update = { operation: 'update', values: { del_flag: 1 }, where: { id: 42 } };

test('shows the requested MySQL update with all assignments and primary-key components', () => {
  assert.equal(change('mysql', update), 'UPDATE `orders`\nSET `del_flag` = 1\nWHERE `id` = 42;');
  const composite = { operation: 'update', values: { del_flag: '1', title: '已删除', note: null },
    where: { tenant: 4, id: '00042' } };
  assert.equal(change('mysql', composite), [
    'UPDATE `orders`', "SET `del_flag` = '1',", "    `title` = '已删除',", '    `note` = NULL',
    'WHERE `tenant` = 4', "  AND `id` = '00042'",
    "  AND CAST(CONVERT(`id` USING utf8mb4) AS BINARY) = CAST('00042' AS BINARY);",
  ].join('\n'));
});

test('reflects the Runner schema, conflict policy and dialect-specific mutation syntax', () => {
  assert.equal(change('postgres', { ...update, schema: 'sales' }),
    'UPDATE "sales"."orders"\nSET "del_flag" = 1\nWHERE "id" = 42;');
  assert.equal(change('postgres', { operation: 'delete', where: { id: 7 } }),
    'DELETE FROM "public"."orders"\nWHERE "id" = 7;');
  assert.equal(change('sqlite', update), 'UPDATE OR ABORT main."orders"\nSET "del_flag" = 1\nWHERE "id" = 42;');
  assert.equal(change('clickhouse', update), 'ALTER TABLE `orders`\nUPDATE `del_flag` = 1\nWHERE `id` = 42;');
  assert.equal(change('clickhouse', { operation: 'delete', where: { id: 7 } }),
    'ALTER TABLE `orders`\nDELETE\nWHERE `id` = 7;');
  const mutation = { operation: 'update', values: { paid: true, note: 'a\nb' }, where: { archived: false } };
  assert.equal(change('clickhouse', mutation), [
    'ALTER TABLE `orders`', 'UPDATE `paid` = 1 /* true */,', '    `note` = {p1:String}',
    'WHERE `archived` = 0 /* false */;', '-- {p1:String} = "a\\nb"',
  ].join('\n'));
});

test('renders single-row inserts, including legacy insert_row and ClickHouse JSONEachRow', () => {
  const row = { table: 'orders', values: { note: 'NULL', cost: -1.5, extra: null } };
  const expected = {
    postgres: 'INSERT INTO "public"."orders" ("note", "cost", "extra")',
    mysql: 'INSERT INTO `orders` (`note`, `cost`, `extra`)',
    sqlite: 'INSERT OR ABORT INTO main."orders" ("note", "cost", "extra")',
  };
  for (const [provider, statement] of Object.entries(expected)) {
    const sql = statement + "\nVALUES ('NULL', -1.5, NULL);";
    assert.equal(change(provider, { operation: 'insert', ...row }), sql);
    assert.equal(sqlPreview(provider, 'insert_row', row), sql);
  }
  const values = { title: 'a\nb', paid: true };
  assert.equal(change('clickhouse', { operation: 'insert', values }),
    'INSERT INTO `orders` (`title`, `paid`)\nFORMAT JSONEachRow\n{"title":"a\\nb","paid":true}');
  assert.equal(sqlPreview('clickhouse', 'insert_row', row), undefined);
  assert.equal(sqlPreview('postgres', 'insert_row', { table: 'orders', schema: 'sales', values: { 'is "new"': false } }),
    'INSERT INTO "sales"."orders" ("is ""new""")\nVALUES (FALSE);');
  const legacy = { table: 'orders', values: { '名称 `A` 10%': 'sample' } };
  assert.equal(sqlPreview('mysql', 'insert_row', legacy), "INSERT INTO `orders` (`名称 ``A`` 10%`)\nVALUES ('sample');");
  assert.equal(change('mysql', { operation: 'insert', ...legacy }), undefined);
});

test('keeps escaped values visible outside the statement and preserves arguments', () => {
  const note = "O'Brien\\folder\nWHERE id = 5; --";
  const id = 'a\u2028b\u2029c\td';
  const input = { ...update, values: { active: true, note }, where: { id } };
  const original = structuredClone(input);
  const sql = change('postgres', input);
  assert.deepEqual(input, original);
  assert.deepEqual(sql.split('\n'), [
    'UPDATE "public"."orders"', 'SET "active" = TRUE,', '    "note" = :p1', 'WHERE "id" = :p2',
    '  AND CAST("id" AS text) COLLATE "C" = :p2;',
    '-- :p1 = ' + JSON.stringify(note), '-- :p2 = "a\\u2028b\\u2029c\\td"',
  ]);
});

test('string key checks preserve padding for SQLite and PostgreSQL and leave ClickHouse unchanged', () => {
  const del = { operation: 'delete', where: { id: 'Ab ' } };
  assert.equal(change('sqlite', del), [
    'DELETE FROM main."orders"', `WHERE "id" = 'Ab '`, `  AND CAST("id" AS TEXT) COLLATE BINARY = 'Ab ';`,
  ].join('\n'));
  assert.equal(change('postgres', del), [
    'DELETE FROM "public"."orders"', `WHERE "id" = 'Ab '`, `  AND pg_catalog.concat("id") COLLATE "C" = 'Ab ';`,
  ].join('\n'));
  assert.equal(change('clickhouse', del), "ALTER TABLE `orders`\nDELETE\nWHERE `id` = 'Ab ';");
});

test('declines excess fields without truncating a row or confusing legacy limits', () => {
  const row = count => ({ table: 'orders', values: Object.fromEntries(
    Array.from({ length: count }, (_, i) => ['col' + i, i])) });
  assert.match(change('mysql', { operation: 'insert', ...row(64) }), /`col63`\)/);
  assert.equal(change('mysql', { operation: 'insert', ...row(65) }), undefined);
  assert.match(sqlPreview('mysql', 'insert_row', row(100)), /`col99`\)/);
  assert.equal(sqlPreview('mysql', 'insert_row', row(101)), undefined);
});

test('shows DDL using the Runner column types, storage engines and key semantics', () => {
  const create = { operation: 'create_table', columns: { id: 'integer', title: 'text' }, primary_key: 'id' };
  assert.equal(change('mysql', create),
    'CREATE TABLE `orders` (\n  `id` BIGINT,\n  `title` VARCHAR(255),\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB;');
  assert.equal(change('sqlite', create),
    'CREATE TABLE main."orders" (\n  "id" INT NOT NULL,\n  "title" TEXT,\n  PRIMARY KEY ("id")\n);');
  assert.equal(change('clickhouse', create),
    'CREATE TABLE `orders` (\n  `id` Int64,\n  `title` String\n) ENGINE = MergeTree ORDER BY `id`;');
  assert.equal(change('postgres', { operation: 'add_column', columns: { amount: 'real' } }),
    'ALTER TABLE "public"."orders"\nADD COLUMN "amount" DOUBLE PRECISION;');
  assert.equal(change('mysql', { operation: 'drop_column', column: 'note' }),
    'ALTER TABLE `orders`\nDROP COLUMN `note`;');
  assert.equal(change('sqlite', { operation: 'drop_table' }), 'DROP TABLE main."orders";');
});

test('declines unsupported, ambiguous or incomplete statements instead of omitting arguments', () => {
  for (const input of [
    { operation: 'delete' }, { ...update, operation: 'delete' }, { ...update, operation: 'insert' },
    { ...update, operation: 'constructor' }, { ...update, sql: 'ignored' }, { ...update, table: 'orders; --' },
    { ...update, values: {} }, { ...update, values: { ID: 3 } }, { ...update, values: { 'bad key': 1 } },
    { ...update, where: { id: null } }, { ...update, where: {} }, { ...update, where: [{ id: 2 }] },
    { ...update, schema: 'one.two' }, { ...update, schema: undefined }, { operation: 'drop_table', where: {} },
    { operation: 'create_table', columns: { id: 'text' }, primary_key: 'other' },
    { operation: 'add_column', columns: { a: 'real', b: 'date' } },
    { operation: 'add_column', columns: { a: 'constructor' } },
    { operation: 'drop_column', column: 'a"b' },
  ]) assert.equal(change('postgres', input), undefined, JSON.stringify(input));
  for (const value of [undefined, {}, [], NaN, Infinity, 2 ** 53, 'a\0b', '\u202e', '\ud800']) {
    assert.equal(change('mysql', { ...update, values: { note: value } }), undefined);
  }
  assert.equal(change('sqlite', { ...update, table: 'sqlite_master' }), undefined);
  assert.equal(change('mysql', { ...update, schema: 'sales' }), undefined);
  assert.equal(change('mysql', { ...update, where: { id: false } }), undefined);
  assert.equal(change('mysql', { ...update, where: { id: 1.5 } }), undefined);
  assert.equal(change('mongodb', update), undefined);
  assert.equal(sqlPreview('mysql', 'read_rows', { table: 'orders', ...update }), undefined);
  assert.equal(sqlPreview('mysql', 'insert_row', { table: 'orders', ...update }), undefined);
});
