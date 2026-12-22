"""Bounded operations for interactive database grants, never arbitrary SQL."""
from __future__ import annotations

import math
import sqlite3
from contextlib import closing
from datetime import date
from decimal import Decimal

from .connector_database_extra import (
    InputError,
    _identifier,
    _sqlite_connection,
    write_scope,
)
from .connector_insert_schema import INSERT_LIST, check_postgres_scope, insert_tables

SQL = {"postgres", "mysql", "sqlite", "clickhouse"}
TARGET = {"redis": "key", "mongodb": "collection", "elasticsearch": "index",
          **dict.fromkeys(SQL, "table")}
TOOL = "database_change"
DATA = "DATA_WRITE_SCOPE"
STRUCTURE = "SCHEMA_WRITE_SCOPE"
TYPES = {
    "postgres": {"integer": "BIGINT", "text": "TEXT", "real": "DOUBLE PRECISION", "date": "DATE"},
    "mysql": {"integer": "BIGINT", "text": "VARCHAR(255)", "real": "DOUBLE", "date": "DATE"},
    "sqlite": {"integer": "INT", "text": "TEXT", "real": "REAL", "date": "DATE"},
    "clickhouse": {"integer": "Int64", "text": "String", "real": "Float64", "date": "Date"},
    "elasticsearch": {"integer": "long", "text": "text", "real": "double", "date": "date"},
}


def _insert_scope(kind, env):
    field = {"redis": "REDIS_INSERT_PREFIXES", "mongodb": "MONGO_INSERT_COLLECTIONS"}.get(kind)
    return write_scope(kind, field, env) if field else set()


def enabled(kind, env):
    return kind in TARGET and bool(write_scope(kind, DATA, env) or write_scope(kind, STRUCTURE, env)
                                  or _insert_scope(kind, env))


def advertised(kind, env, operations):
    """Only advertise actions with an active grant. Never publish private target lists."""
    data = bool(write_scope(kind, DATA, env))
    structure = bool(write_scope(kind, STRUCTURE, env))
    insert = data or bool(_insert_scope(kind, env)) or bool(insert_tables(kind, env))
    allowed = {"insert": insert, "update": data, "delete": data}
    return [op for op in operations if allowed.get(op, structure)]


def scalar(value):
    if (value is None or isinstance(value, str) and "\x00" not in value or type(value) is bool
            or type(value) is int and abs(value) <= 2**53 - 1 or type(value) is float and math.isfinite(value)):
        return value
    raise InputError("请使用普通文本、布尔值或有限数字；大整数请用字符串")


def fields(data):
    if not isinstance(data, dict) or not 1 <= len(data) <= 64:
        raise InputError("请提供 1 到 64 个字段")
    return {_identifier(key): scalar(value) for key, value in data.items()}


def projection(args, quote):
    if "columns" not in args:
        return "*"
    names = args["columns"]
    if not isinstance(names, list) or not 1 <= len(names) <= 64:
        raise InputError("请指定 1 到 64 个查询字段")
    return ", ".join(quote + _identifier(key) + quote for key in names)


def predicate(args, quote, placeholder, *, exact_key=None):
    if "where" not in args:
        return "", ()
    parts, params = [], []
    for key, value in fields(args["where"]).items():
        column = quote + key + quote
        parts.append(column + (" IS NULL" if value is None else " = " + placeholder))
        if value is not None:
            params.append(value)
        if exact_key and isinstance(value, str):
            # Keep the indexed predicate, then reject collation aliases in the
            # same statement. The readback must use the identical key.
            if exact_key == "mysql":
                parts.append(f"CAST(CONVERT({column} USING utf8mb4) AS BINARY) = CAST({placeholder} AS BINARY)")
            elif exact_key == "postgres":
                # CHAR(n) arrives padded in pg8000. A cast to text removes its
                # padding, while concat preserves the driver's representation.
                rendered = f"pg_catalog.concat({column})" if value.endswith(" ") else f"CAST({column} AS text)"
                parts.append(f'{rendered} COLLATE "C" = {placeholder}')
            elif exact_key == "sqlite":
                parts.append(f"CAST({column} AS TEXT) COLLATE BINARY = {placeholder}")
            else:
                raise InputError("不支持该数据库的主键校验")
            params.append(value)
    return " WHERE " + " AND ".join(parts), tuple(params)


def validate_proposal(spec, args):
    from .connector_database_extra import _arguments
    kind = spec["args"][0]
    if kind not in TARGET or spec.get("_databasePreview") is not True:
        raise InputError("请在对话中选择已授权的数据库连接")
    authorize(kind, spec["env"], _arguments(kind, TOOL, args))


def authorize(kind, env, args):
    """Called at approval and again by the executing Runner after schema validation."""
    op = args["operation"]
    key = TARGET[kind]
    target = args[key]
    schema = args.get("schema", "public")
    if kind == "postgres":
        _identifier(schema)
    if kind in SQL or kind == "mongodb":
        _identifier(target)
    if kind == "sqlite" and target.lower().startswith("sqlite_"):
        raise InputError("不能修改系统表")
    data = op in ("insert", "update", "delete")
    scope = write_scope(kind, DATA if data else STRUCTURE, env)
    if kind == "postgres" and "*" not in scope:
        scope = {s if "." in s else "public." + s for s in scope}
    if kind == "postgres":
        target = schema + "." + target
    if op == "insert":
        scope |= _insert_scope(kind, env)
    if op == "insert" and kind in INSERT_LIST:
        scope |= insert_tables(kind, env)
    if kind == "postgres":
        check_postgres_scope(target, scope)
    allowed = "*" in scope or (target.startswith(tuple(scope)) if kind == "redis" else target in scope)
    if not allowed:
        raise InputError("目标不在本次操作的授权范围内，请核对记录和结构权限")
    required = {"operation", key}
    if "schema" in args and kind == "postgres":
        required.add("schema")
    if kind == "redis":
        if op != "delete":
            required.add("text")
        if op == "insert" and "ttl_seconds" in args:
            required.add("ttl_seconds")
    elif data:
        if op != "delete":
            required.add("values")
        if kind == "elasticsearch":
            required.add("id")
        elif op != "insert":
            required.add("where")
    elif op == "create_table":
        required.update(("columns", "primary_key"))
    elif op == "add_column" or op == "create_index" and kind == "elasticsearch":
        required.add("columns")
    elif op == "drop_column" or kind == "mongodb" and op in ("create_index", "drop_index"):
        required.add("column")
    if set(args) != required:
        raise InputError("此操作的参数不完整或包含多余字段")
    if "columns" in args:
        cols = fields(args["columns"])
        if any(value not in TYPES[kind] for value in cols.values()) or op == "add_column" and len(cols) != 1:
            raise InputError("字段类型仅支持 integer、real、text、date，每次只添加一列")
        if op == "create_table" and args["primary_key"] not in cols:
            raise InputError("建表必须指定已定义的主键列")
    if "column" in args:
        _identifier(args["column"])
    if "values" in args:
        fields(args["values"])
    if "where" in args and kind != "mongodb":
        where = fields(args["where"])
        if None in where.values() or set(k.lower() for k in where) & set(k.lower() for k in args.get("values", {})):
            raise InputError("请指定非空主键，不能修改主键")
    if kind == "mongodb" and "where" in args:
        where = args["where"]
        ref = where.get("_id")
        if (set(where) != {"_id"} or "_id" in args.get("values", {}) or
                not (type(ref) in (int, str) or isinstance(ref, dict) and set(ref) == {"$oid"}
                     and isinstance(ref["$oid"], str))):
            raise InputError("请按单一 _id 指定文档，不能修改 _id")
    if "id" in args and ("/" in args["id"] or args["id"] in {".", ".."}):
        raise InputError("文档 ID 无效")


def ddl(kind, target, args):
    q = chr(96) if kind in {"mysql", "clickhouse"} else '"'
    op = args["operation"]
    columns = [q + name + q + " " + TYPES[kind][value] +
               (" NOT NULL" if kind == "sqlite" and name == args.get("primary_key") else "")
               for name, value in args.get("columns", {}).items()]
    if op == "create_table":
        key = q + args["primary_key"] + q
        if kind == "clickhouse":
            return f"CREATE TABLE {target} ({', '.join(columns)}) ENGINE = MergeTree ORDER BY {key}"
        suffix = " ENGINE=InnoDB" if kind == "mysql" else ""
        return f"CREATE TABLE {target} ({', '.join(columns)}, PRIMARY KEY ({key})){suffix}"
    if op == "add_column":
        return f"ALTER TABLE {target} ADD COLUMN {columns[0]}"
    if op == "drop_column":
        return f"ALTER TABLE {target} DROP COLUMN {q}{args['column']}{q}"
    if op == "drop_table":
        return f"DROP TABLE {target}"
    raise InputError("未知结构操作")


def _sqlite_guard(conn, table, operation):
    # DROP TABLE can run implicit foreign-key actions. Keep those and any
    # trigger writes from changing data outside the confirmed operation.
    def only_target(action, resource, field, database, source):
        if action in {sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE}:
            if source or database != "main":
                return sqlite3.SQLITE_DENY
            if operation == "drop_table" and resource == "sqlite_master":
                return sqlite3.SQLITE_OK
            if resource != table:
                return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK

    conn.set_authorizer(only_target)


def mysql_write_transaction(cur, table, timeout, *, create=False):
    cur.execute("SET SESSION lock_wait_timeout = %s", (timeout,))
    cur.execute("SET SESSION innodb_lock_wait_timeout = %s", (timeout,))
    if create:
        return
    cur.execute("START TRANSACTION READ WRITE")
    # Acquire a transaction-duration metadata lock without reading rows
    # or requiring SELECT from a column-only INSERT account.
    cur.execute(f"SHOW COLUMNS FROM `{table}` WHERE FALSE")
    cur.execute("SELECT engine FROM information_schema.tables WHERE table_schema=CAST(DATABASE() AS BINARY) "
                "AND table_name=CAST(%s AS BINARY) AND table_type='BASE TABLE'", (table,))
    if cur.fetchone() != ("InnoDB",):
        raise InputError("只允许修改当前库中的 InnoDB 基础表")


def mysql_primary_key(cur, table):
    # COLUMNS hides ungranted columns. Start from the table's primary index
    # and retain missing components so a visible prefix is never a row key.
    cur.execute("SELECT c.column_name, c.data_type FROM information_schema.statistics AS s "
                "LEFT JOIN information_schema.columns AS c "
                "ON c.table_schema=CAST(s.table_schema AS BINARY) AND c.table_name=CAST(s.table_name AS BINARY) "
                "AND c.column_name=CAST(s.column_name AS BINARY) AND FIND_IN_SET('select', c.privileges) "
                "WHERE s.table_schema = CAST(DATABASE() AS BINARY) AND s.table_name = CAST(%s AS BINARY) "
                "AND s.index_name=CAST('PRIMARY' AS BINARY) AND s.non_unique=0 ORDER BY s.seq_in_index", (table,))
    rows = cur.fetchall()
    return dict(rows) if all(name and kind for name, kind in rows) else {}


def _lock(kind, cur, target, args, timeout):
    table = args["table"]
    create = args["operation"] == "create_table"
    if kind == "sqlite":
        cur.execute("BEGIN IMMEDIATE")
        if create:
            return
        cur.execute("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?", (table,))
        if cur.fetchone() != ("table",):
            raise InputError("仅支持普通 SQLite 表")
        cur.execute("SELECT name, pk FROM pragma_table_info(?, 'main')", (table,))
        columns = dict(cur.fetchall())
        if args["operation"] == "update":
            # Only declared, non-key columns may be changed. An implicit
            # rowid, _rowid_ or oid can alias an INTEGER PRIMARY KEY.
            editable = {name.lower() for name, pk in columns.items() if not pk}
            if any(name.lower() not in editable for name in args["values"]):
                raise InputError("只能修改已声明的非主键列")
        if args["operation"] in ("update", "delete", "drop_table"):
            _sqlite_guard(cur.connection, table, args["operation"])
        return {name for name, pk in columns.items() if pk}
    elif kind == "postgres":
        cur.execute("SET LOCAL search_path TO pg_catalog")
        cur.execute(f"SET LOCAL statement_timeout = {int(timeout) * 1000}")
        if create:
            return
        cur.execute(f"LOCK TABLE ONLY {target} IN ROW EXCLUSIVE MODE")
        cur.execute("SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
                    "WHERE n.nspname=%s AND c.relname=%s AND c.relkind='r' "
                    "AND NOT EXISTS (SELECT FROM pg_inherits WHERE inhparent=c.oid) "
                    "AND NOT EXISTS (SELECT FROM pg_rewrite WHERE ev_class=c.oid AND ev_enabled<>'D') "
                    "AND NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal "
                    "AND tgenabled<>'D')", (args.get("schema", "public"), table))
        row = cur.fetchone()
        if not row:
            raise InputError("仅支持不含自定义触发器、继承或重写规则的普通表")
        cur.execute("SELECT a.attname FROM pg_constraint k JOIN pg_attribute a "
                    "ON a.attrelid=k.conrelid AND a.attnum=ANY(k.conkey) "
                    "WHERE k.contype='p' AND k.conrelid=%s", (row[0],))
    else:
        mysql_write_transaction(cur, table, timeout, create=create)
        if "where" not in args:
            return
        keys = mysql_primary_key(cur, table)
        # Numeric comparisons in MySQL can coerce a nonnumeric text key to zero.
        for key, value in args["where"].items():
            if key not in keys:
                continue  # The caller rejects incomplete or unknown keys.
            if keys[key] in {"tinyint", "smallint", "mediumint", "int", "bigint"}:
                if type(value) is not int and not (isinstance(value, str) and value.removeprefix("-").isascii()
                                                  and value.removeprefix("-").isdigit()):
                    raise InputError("请使用整数主键")
            elif not isinstance(value, str):
                raise InputError("非整数主键请使用精确文本")
        return set(keys)
    return {row[0] for row in cur.fetchall()}


def readback(allowed, check):
    """Compare only after a confirmed mutation. Never replace its receipt with a read error."""
    if not allowed:
        return {"readback": "not_authorized"}
    try:
        match = check()
    except Exception:
        # Read errors can contain provider diagnostics or stored field values.
        return {"readback": "unavailable"}
    if type(match) is not bool:
        return {"readback": "unavailable"}
    return {"readback": "verified" if match else "mismatch"}


def same_value(stored, expected):
    # BSON Int64 is an int subclass. Booleans must not match numeric fields.
    if type(expected) is int:
        return isinstance(stored, int) and not isinstance(stored, bool) and stored == expected
    return type(stored) is type(expected) and stored == expected


def _sql_value_matches(stored, expected):
    if isinstance(stored, Decimal) and type(expected) in (int, float):
        return stored == Decimal(str(expected))
    if isinstance(stored, (Decimal, date)):
        return str(stored) == expected
    if type(stored) in (float, int) and type(expected) in (float, int):
        return stored == expected
    return same_value(stored, expected)


def _sql_change(kind, env, args, timeout, *, allow_read):
    from .connector_database import connect

    op = args["operation"]
    quote = chr(96) if kind == "mysql" else '"'
    marker = "?" if kind == "sqlite" else "%s"
    prefix = {"sqlite": "main.", "postgres": '"' + args.get("schema", "public") + '".', "mysql": ""}[kind]
    target = prefix + quote + args["table"] + quote
    manager = (_sqlite_connection(env, timeout, writable=True) if kind == "sqlite"
               else closing(connect(kind, env, timeout)))
    with manager as conn, closing(conn.cursor()) as cur:
        keys = _lock(kind, cur, target, args, timeout)
        if op in ("update", "delete"):
            if not keys or keys != set(args["where"]):
                raise InputError("仅支持按完整主键修改或删除一行")
            clause, key_params = predicate(args, quote, marker, exact_key=kind)
            params = key_params
            if op == "update":
                values = args["values"]
                assignments = ", ".join(quote + key + quote + " = " + marker for key in values)
                # SQLite's ON CONFLICT REPLACE silently deletes the conflicting
                # row without including that deletion in total_changes.
                update = "UPDATE OR ABORT" if kind == "sqlite" else "UPDATE"
                query = f"{update} {target} SET {assignments}"
                params = (*values.values(), *params)
            else:
                query = f"DELETE FROM {target}"
            cur.execute(query + clause, params)
            if cur.rowcount != 1 or kind == "sqlite" and conn.total_changes != 1:
                raise InputError("未能精确变更一行，已取消")
            if kind == "mysql":
                cur.execute("SHOW COUNT(*) WARNINGS")
                if cur.fetchone()[0]:
                    raise InputError("数据库返回转换警告，已取消")
        else:
            # Never chain DDL with data writes. MySQL may commit DDL implicitly.
            cur.execute(ddl(kind, target, args))
        conn.commit()
        if op not in ("update", "delete"):
            return {}

        def check():
            if kind == "postgres":
                cur.execute("SET TRANSACTION READ ONLY")
                cur.execute("SET LOCAL search_path TO pg_catalog")
                cur.execute(f"SET LOCAL statement_timeout = {int(timeout) * 1000}")
            elif kind == "mysql":
                cur.execute("START TRANSACTION READ ONLY")
            else:
                cur.execute("PRAGMA query_only=ON")
            # Qualify columns so SQLite cannot interpret missing names as string literals.
            expected = args.get("values", {})
            columns = ", ".join("t." + quote + key + quote for key in expected) or "1"
            cur.execute(f"SELECT {columns} FROM {target} AS t{clause} LIMIT 2", key_params)
            row = cur.fetchone()
            if op == "delete":
                return row is None
            return (row is not None and cur.fetchone() is None and len(row) == len(expected)
                    and all(_sql_value_matches(value, wanted) for value, wanted in zip(row, expected.values())))

        return readback(allow_read, check)


def execute(kind, env, args, timeout, *, allow_read=False):
    from . import connector_document_change
    from .connector_database import _insert_row

    authorize(kind, env, args)
    op = args["operation"]
    detail = {}
    if kind in INSERT_LIST:
        if op == "insert":
            key = INSERT_LIST[kind]
            scoped = {**env, key: ",".join(filter(None, [env.get(key), env.get(DATA)]))}
            return _insert_row(kind, scoped, args, timeout)
        detail = _sql_change(kind, env, args, timeout, allow_read=allow_read)
    else:
        detail = connector_document_change.execute(kind, env, args, timeout, allow_read=allow_read) or {}
    return {"operation": op, TARGET[kind]: args[TARGET[kind]], "completed": True, **detail}
