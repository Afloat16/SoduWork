'use strict';

// Display only. The Runner binds the original arguments and resolves table metadata
// (including insertion order and PostgreSQL RETURNING) inside the transaction.
const columnTypes = {
  mysql: { integer: 'BIGINT', text: 'VARCHAR(255)', real: 'DOUBLE', date: 'DATE' },
  postgres: { integer: 'BIGINT', text: 'TEXT', real: 'DOUBLE PRECISION', date: 'DATE' },
  sqlite: { integer: 'INT', text: 'TEXT', real: 'REAL', date: 'DATE' },
  clickhouse: { integer: 'Int64', text: 'String', real: 'Float64', date: 'Date' },
};
const parameters = {
  insert: ['values'], update: ['values', 'where'], delete: ['where'],
  create_table: ['columns', 'primary_key'], add_column: ['columns'], drop_column: ['column'], drop_table: [],
};

const record = value => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const identifier = name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name);
const scalar = value => value === null || typeof value === 'boolean' ||
  typeof value === 'string' && !/[\0\p{Cs}\p{Cf}]/u.test(value) ||
  Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));

function fields(object, legacy) {
  if (!record(object)) return false;
  const names = Object.keys(object);
  // insert_row supports quoted column names from the actual table definition.
  if (!names.length || names.length > (legacy ? 100 : 64)) return false;
  return names.every(name => {
    const valid = legacy ? name && !/[\p{C}\p{Zl}\p{Zp}]/u.test(name) : identifier(name);
    return valid && scalar(object[name]);
  });
}

function structure(provider, target, quote, { operation, columns, primary_key: key, column }) {
  if (operation === 'drop_table') return `DROP TABLE ${target};`;
  if (operation === 'drop_column') {
    if (identifier(column)) return `ALTER TABLE ${target}\nDROP COLUMN ${quote(column)};`;
    return;
  }
  const types = columnTypes[provider];
  if (!fields(columns) || !Object.values(columns).every(type => typeof type === 'string' && Object.hasOwn(types, type))) return;
  const definitions = Object.entries(columns).map(([name, type]) =>
    `${quote(name)} ${types[type]}` + (provider === 'sqlite' && name === key ? ' NOT NULL' : ''));
  if (operation === 'add_column') {
    if (definitions.length === 1) return `ALTER TABLE ${target}\nADD COLUMN ${definitions[0]};`;
    return;
  }
  if (!identifier(key) || !Object.hasOwn(columns, key)) return;
  if (provider !== 'clickhouse') definitions.push(`PRIMARY KEY (${quote(key)})`);
  const suffix = provider === 'mysql' ? ' ENGINE=InnoDB' :
    provider === 'clickhouse' ? ` ENGINE = MergeTree ORDER BY ${quote(key)}` : '';
  return `CREATE TABLE ${target} (\n  ${definitions.join(',\n  ')}\n)${suffix};`;
}

// Keep each binding on one line, including characters JSON normally leaves unescaped.
const jsonLine = value => JSON.stringify(value).replace(/[\x7f-\x9f\u2028\u2029]/g,
  char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));

function sqlPreview(provider, tool, input) {
  if (typeof provider !== 'string' || !Object.hasOwn(columnTypes, provider) || !record(input)) return;
  const legacy = tool === 'insert_row';
  const clickhouse = provider === 'clickhouse';
  if (legacy ? clickhouse : tool !== 'database_change') return;
  const operation = legacy ? 'insert' : input.operation;
  if (typeof operation !== 'string' || !Object.hasOwn(parameters, operation)) return;

  // Match the exact operation shape so no argument disappears from the preview.
  const required = ['table', ...parameters[operation]];
  if (!legacy) required.push('operation');
  const hasSchema = provider === 'postgres' && Object.hasOwn(input, 'schema');
  if (hasSchema) required.push('schema');
  if (Object.keys(input).length !== required.length || !required.every(key => Object.hasOwn(input, key))) return;
  const { table, values, where } = input;
  const sqlite = provider === 'sqlite';
  if (!identifier(table) || hasSchema && !identifier(input.schema) || sqlite && /^sqlite_/i.test(table)) return;
  const mark = provider === 'mysql' || clickhouse ? '`' : '"';
  const quote = name => mark + name.replaceAll(mark, mark + mark) + mark;
  const prefix = provider === 'postgres' ? quote(input.schema ?? 'public') + '.' : sqlite ? 'main.' : '';
  const target = prefix + quote(table);
  if (!['insert', 'update', 'delete'].includes(operation)) return structure(provider, target, quote, input);
  if (operation !== 'delete' && !fields(values, legacy)) return;
  if (operation !== 'insert') {
    if (!fields(where) || Object.values(where).includes(null)) return;
    if (provider === 'mysql' && Object.values(where).some(v => typeof v !== 'string' && !Number.isSafeInteger(v))) return;
    const keys = new Set(Object.keys(where).map(name => name.toLowerCase()));
    if (Object.keys(values || {}).some(name => keys.has(name.toLowerCase()))) return;
  }

  const bindings = [];
  function literal(value) {
    if (value === null) return 'NULL';
    // ClickHouse mutations bind booleans as UInt8. JSONEachRow keeps them as JSON.
    if (clickhouse && typeof value === 'boolean') return value ? '1 /* true */' : '0 /* false */';
    if (typeof value !== 'string') return String(value).toUpperCase();
    // Named preview parameters avoid relying on a particular SQL escaping mode.
    if (!/[\\';#\p{Cc}\p{Zl}\p{Zp}]|--|\/\*|\*\//u.test(value)) return `'${value}'`;
    const name = `p${bindings.length + 1}`;
    const param = clickhouse ? `{${name}:String}` : ':' + name;
    bindings.push(`-- ${param} = ${jsonLine(value)}`);
    return param;
  }
  const pair = ([key, value]) => `${quote(key)} = ${literal(value)}`;
  // Render both checks from the Runner's exact primary key predicate. Reuse
  // the same displayed binding when the key needs a preview parameter.
  function conditions([key, value]) {
    const column = quote(key), bound = literal(value);
    const checks = [`${column} = ${bound}`];
    if (typeof value !== 'string' || clickhouse) return checks;
    if (provider === 'mysql') checks.push(`CAST(CONVERT(${column} USING utf8mb4) AS BINARY) = CAST(${bound} AS BINARY)`);
    if (provider === 'postgres') {
      const rendered = value.endsWith(' ') ? `pg_catalog.concat(${column})` : `CAST(${column} AS text)`;
      checks.push(`${rendered} COLLATE "C" = ${bound}`);
    }
    if (sqlite) checks.push(`CAST(${column} AS TEXT) COLLATE BINARY = ${bound}`);
    return checks;
  }
  const conflict = sqlite ? ' OR ABORT' : '';
  let sql;
  if (operation === 'insert') {
    const columns = Object.keys(values).map(quote).join(', ');
    sql = `INSERT${conflict} INTO ${target} (${columns})`;
    if (clickhouse) return `${sql}\nFORMAT JSONEachRow\n${jsonLine(values)}`;
    sql += `\nVALUES (${Object.values(values).map(literal).join(', ')})`;
  } else {
    if (operation === 'update') {
      sql = clickhouse ? `ALTER TABLE ${target}\nUPDATE ` : `UPDATE${conflict} ${target}\nSET `;
      sql += Object.entries(values).map(pair).join(',\n    ');
    } else {
      sql = clickhouse ? `ALTER TABLE ${target}\nDELETE` : `DELETE FROM ${target}`;
    }
    sql += '\nWHERE ' + Object.entries(where).flatMap(conditions).join('\n  AND ');
  }
  return [sql + ';', ...bindings].join('\n');
}

module.exports = { sqlPreview };
