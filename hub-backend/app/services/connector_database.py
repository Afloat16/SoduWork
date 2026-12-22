"""Fixed database operations on the authorized Runner."""
from __future__ import annotations

import json
import re
import ssl
from contextlib import contextmanager
from functools import partial

from . import connector_database_change as changes
from . import connector_database_drivers as drivers
from . import connector_database_extra as extra
from .connector_database_drivers import definition
from .connector_database_extra import InputError, read_tables, use_database_tls
from .connector_insert_schema import authorize, insert_tables


def _provider(spec: dict) -> str:
    args = spec.get("args")
    if (spec.get("command") == "soduwork-connector" and isinstance(args, list)
            and len(args) == 1 and isinstance(args[0], str)):
        return args[0]
    return ""


def handles(spec: dict) -> bool:
    return drivers.registered(_provider(spec))


def routes_database(spec: dict) -> bool:
    """Do not fall back to the Node bridge for database providers without a loaded driver."""
    kind = _provider(spec)
    return bool(kind) and drivers.owns(kind)


def register_driver(kind, *, probe, read, validate=None, api_version=1):
    """Register trusted code for one bundled read-only provider and return its unload callback."""
    if type(api_version) is not int or api_version != 1:
        raise ValueError("数据库驱动接口版本不受支持")
    return drivers._register_readonly(kind, probe=probe, read=read, validate=validate)


def _configuration(provider, values):
    from .connector_catalog import connection_fields, validate_tls_flags
    fields = connection_fields(provider)
    if not isinstance(values, dict) or set(values) - {f["key"] for f in fields}:
        raise ValueError("数据库连接器包含未声明配置")
    values = dict(values)
    for field in fields:
        value = values.get(field["key"], str(field.get("default", "")))
        if value == "" and "default" in field:
            value = str(field["default"])
        if not isinstance(value, str) or len(value) > 16384 or re.search(r"[\x00-\x1f\x7f]", value):
            raise ValueError("数据库字段格式无效")
        if field.get("required") and not value:
            raise ValueError("请先填写数据库连接字段：" + field["label"])
        if value and field.get("pattern") and not re.fullmatch(field["pattern"], value):
            raise ValueError("数据库字段格式无效：" + field["label"])
        values[field["key"]] = value
    validate_tls_flags(values)
    return values


@contextmanager
def _configured(spec):
    kind = _provider(spec)
    with drivers.use(kind) as driver:
        provider = definition(kind)
        values = _configuration(provider, spec.get("env", {}))
        if driver.validate:
            try:
                driver.validate(dict(values))
            except InputError:
                raise
            except Exception:
                raise InputError("数据库字段格式无效") from None
        yield kind, driver, provider["tools"], values


def config(spec: dict) -> tuple[str, dict]:
    with _configured(spec) as (kind, _, _, values):
        return kind, values


def statement(kind: str, name: str, args: dict, *, values: dict | None = None) -> tuple[str, tuple, int]:
    """No user SQL; quoted identifiers and bound data parameters."""
    if not isinstance(args, dict):
        raise ValueError("参数必须为对象")
    allowed = {"list_tables": {"schema", "limit", "offset"}, "describe_table": {"schema", "table"},
               "read_rows": {"schema", "table", "limit", "offset", "order_by", "where", "columns"}}
    if name not in allowed or set(args) - allowed[name]:
        raise ValueError("数据库工具或参数无效")
    if kind == "mysql" and "schema" in args:
        raise ValueError("MySQL 只读取连接中配置的当前数据库")
    limit = args.get("limit", 20 if name == "read_rows" else 50)
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("每次最多读取 100 行")
    offset = args.get("offset", 0)
    if type(offset) is not int or not 0 <= offset <= 10000:
        raise ValueError("分页偏移必须为 0 到 10000 的整数")
    order = args.get("order_by", "")
    if not isinstance(order, str) or order and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]{0,63}", order):
        raise ValueError("排序字段格式无效")
    if name == "read_rows" and offset and not order:
        raise ValueError("分页读取需要指定稳定且唯一的 order_by 排序字段")
    suffix = " OFFSET %s" if "offset" in args else ""
    page = (limit, offset) if suffix else (limit,)
    schema = args.get("schema", "public" if kind == "postgres" else "")
    table = args.get("table", "")
    for value in (schema, table):
        if not isinstance(value, str) or (value and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]{0,63}", value)):
            raise ValueError("数据库表名或 schema 格式无效")
    if name != "list_tables" and not table:
        raise ValueError("请指定表名")
    if kind == "postgres" and not schema:
        raise ValueError("请指定 schema")
    allowed_tables = read_tables(kind, values or {}, schema=schema, table=table or None)
    # Match scoped MySQL identifiers byte-for-byte regardless of metadata collation.
    exact = kind == "mysql" and allowed_tables is not None
    marker = "CAST(%s AS BINARY)" if exact else "%s"
    scope = "table_schema = %s" if schema else "table_schema = DATABASE()"
    if exact:
        scope = "table_schema = CAST(DATABASE() AS BINARY)"
    params = (schema,) if schema else ()
    if name == "list_tables":
        if allowed_tables is not None:
            scope += " AND table_type IN ('BASE TABLE', 'VIEW') AND table_name IN (" + ", ".join(
                marker for _ in allowed_tables) + ")"
            params += allowed_tables
        else:
            scope += " AND table_type = 'BASE TABLE'"
        # MySQL's schema is the private connection database. Use it only for scoping.
        fields = "table_name AS table_name" if kind == "mysql" else "table_schema, table_name"
        return ("SELECT " + fields + " FROM information_schema.tables WHERE " + scope +
                " ORDER BY table_schema, table_name LIMIT %s" + suffix, (*params, *page), limit)
    if name == "describe_table":
        columns = "column_name, data_type, is_nullable"
        if kind == "mysql":
            from .connector_mysql_insert import COLUMN_FIELDS
            columns = COLUMN_FIELDS
        elif kind == "postgres":
            columns += (", character_maximum_length, numeric_precision, numeric_scale, column_default, is_identity, "
                        "is_generated, EXISTS (SELECT 1 FROM pg_catalog.pg_constraint pk "
                        "JOIN pg_catalog.pg_class c ON c.oid=pk.conrelid "
                        "JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace "
                        "JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=ANY(pk.conkey) "
                        "WHERE pk.contype='p' AND n.nspname=columns.table_schema AND c.relname=columns.table_name "
                        "AND a.attname=columns.column_name) AS primary_key")
        return ("SELECT " + columns + " FROM information_schema.columns WHERE " + scope +
                " AND table_name = " + marker + " ORDER BY ordinal_position LIMIT 100", (*params, table), 100)
    quote = '"' if kind == "postgres" else chr(96)
    target = (quote + schema + quote + "." if schema else "") + quote + table + quote
    ordered = " ORDER BY " + quote + order + quote if order else ""
    clause, bound = changes.predicate(args, quote, "%s")
    query = "SELECT " + changes.projection(args, quote) + " FROM " + target + clause + ordered + " LIMIT %s" + suffix
    return query, (*bound, *page), limit


def connect(kind: str, values: dict, timeout: int):
    prefix = "PG_" if kind == "postgres" else "MYSQL_"
    host = values[prefix + "HOST"]
    port = int(values.get(prefix + "PORT") or (5432 if kind == "postgres" else 3306))
    if not 1 <= port <= 65535:
        raise ValueError("数据库端口无效")
    ca = values.get("TLS_CA_PEM", "").replace("\\n", "\n")
    tls = ssl.create_default_context(cadata=ca or None) if use_database_tls(values, host, ca) else None
    kwargs = dict(host=host, port=port, database=values[prefix + "DATABASE"],
                  user=values[prefix + "USER"], password=values[prefix + "PASSWORD"])
    if kind == "postgres":
        import pg8000.dbapi
        return pg8000.dbapi.connect(**kwargs, timeout=timeout, ssl_context=tls or False)
    import pymysql

    from .connector_mysql_auth import CachingSha2Authentication
    return pymysql.connect(**kwargs, connect_timeout=timeout, read_timeout=timeout, write_timeout=timeout,
                           ssl=tls, ssl_disabled=not bool(tls), local_infile=False, autocommit=False,
                           auth_plugin_map={"caching_sha2_password": CachingSha2Authentication})


def _verify_target(cursor, kind, values):
    """Check the effective identity without exposing names or reading business rows."""
    from .connector_database_extra import AuthenticationError, _identifier
    postgres = kind == "postgres"
    prefix = "PG_" if postgres else "MYSQL_"
    cursor.execute("SELECT 1, pg_catalog.current_database(), SESSION_USER, CURRENT_USER" if postgres
                   else "SELECT 1, DATABASE(), USER(), CURRENT_USER()")
    row = cursor.fetchone()
    if (not isinstance(row, (tuple, list)) or len(row) != 4 or type(row[0]) is not int or row[0] != 1
            or not all(isinstance(cell, str) and cell for cell in row[1:])):
        raise ValueError("数据库未返回有效连接状态")
    if row[1] != values[prefix + "DATABASE"]:
        raise ValueError("数据库与连接配置不一致")
    for account in row[2:]:
        # In MySQL the login host and the host pattern used for grants can differ.
        if not postgres:
            account, _, host = account.rpartition("@")
            if not host:
                raise AuthenticationError()
        if account != values[prefix + "USER"]:
            raise AuthenticationError()

    target = values.get("VERIFY_TABLE")
    if not target:
        return "database"
    if postgres:
        schema, _, table = target.rpartition(".")
        kinds = "('r', 'p', 'v')" if values.get("READ_TABLES") else "('r', 'p')"
        cursor.execute(
            "SELECT pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND "
            "pg_catalog.has_table_privilege(c.oid, 'SELECT') "
            "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = %s AND c.relname = %s AND c.relkind IN " + kinds,
            (_identifier(schema or "public"), _identifier(table)))
        permission = cursor.fetchone()
        if not isinstance(permission, (tuple, list)) or len(permission) != 1 or permission[0] is not True:
            raise AuthenticationError()
    else:
        table = _identifier(target)
        if values.get("READ_TABLES"):
            cursor.execute("SELECT 1 FROM information_schema.tables WHERE table_schema = CAST(DATABASE() AS BINARY) "
                           "AND table_name = CAST(%s AS BINARY) AND table_type IN ('BASE TABLE', 'VIEW')", (table,))
        else:
            cursor.execute("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() "
                           "AND table_name = %s AND table_type = 'BASE TABLE'", (table,))
        visible = cursor.fetchone()
        if (not isinstance(visible, (tuple, list)) or len(visible) != 1
                or type(visible[0]) is not int or visible[0] != 1):
            raise AuthenticationError()
        # Verify read access without requesting every column.
        cursor.execute("SELECT 1 FROM `" + table + "` LIMIT 0")
        if not cursor.description or cursor.fetchone() is not None:
            raise ValueError("数据库未返回有效检查结果")
    return "table_read"


def _sql(kind, values, name, args, timeout, *, include_keys=False):
    if name is not None:
        try:
            sql, params, limit = statement(kind, name, args, values=values)
        except ValueError as exc:
            raise InputError(str(exc)) from None
    connection = None
    try:
        connection = connect(kind, values, max(3, min(30, timeout)))
        cursor = connection.cursor()
        if kind == "postgres":
            cursor.execute("SET TRANSACTION READ ONLY")
            cursor.execute("SET LOCAL statement_timeout = '15000ms'")
            cursor.execute("SET LOCAL lock_timeout = '3000ms'")
        else:
            cursor.execute("SET SESSION MAX_EXECUTION_TIME=15000")
            cursor.execute("START TRANSACTION READ ONLY")
        if name is None:
            return True, _verify_target(cursor, kind, values)
        try:
            cursor.execute(sql, params)
        except Exception as exc:
            # Narrow only an implicit MySQL wildcard rejected for column access.
            # Keep explicit projections, filters, ordering and pagination intact.
            if (kind != "mysql" or name != "read_rows" or "columns" in args
                    or not exc.args or exc.args[0] not in (1142, 1143)):
                raise
            cursor.execute("SELECT column_name FROM information_schema.columns "
                           "WHERE table_schema=CAST(DATABASE() AS BINARY) AND table_name=CAST(%s AS BINARY) "
                           "AND FIND_IN_SET('select', privileges) AND NOT INSTR(UPPER(extra), 'INVISIBLE') "
                           "ORDER BY ordinal_position LIMIT 65", (args["table"],))
            readable = [row[0] for row in cursor.fetchmany(65)]
            if not readable:
                raise
            sql, params, limit = statement(kind, name, {**args, "columns": readable}, values=values)
            cursor.execute(sql, params)
        columns = [str(c[0]) for c in cursor.description]
        rows = cursor.fetchmany(limit)
        keys = []
        if kind == "mysql" and name == "describe_table":
            # COLUMN_KEY can report PRI for a unique index on a table without a primary key.
            primary = changes.mysql_primary_key(cursor, args["table"]) if rows else {}
            if not primary.keys() <= {row[0] for row in rows}:
                primary = {}
            columns.append("primary_key")
            rows = [(*row, int(row[0] in primary)) for row in rows]
        elif include_keys and rows and kind == "mysql":
            keys = list(changes.mysql_primary_key(cursor, args["table"]))
        elif include_keys and rows:
            scope = {key: args[key] for key in ("schema", "table") if key in args}
            describe, bound, cap = statement(kind, "describe_table", scope, values=values)
            cursor.execute(describe, bound)
            metadata = cursor.fetchmany(cap)
            # The last field is the reviewed primary_key projection. An
            # incomplete schema cannot establish a composite identity.
            if len(metadata) < cap:
                keys = [row[0] for row in metadata if row[-1] in (True, 1)]
        return {**extra.page_identity(columns, keys), "columns": columns, "rows": rows, "limit": limit,
                "offset": (args or {}).get("offset", 0),
                "notice": "有界读取，非快照；分页需使用唯一排序字段，数据变动仍可能影响分页。"}
    except Exception as exc:
        first = exc.args[0] if exc.args else None
        code = first.get("C") if isinstance(first, dict) else first
        if str(code) in {"28000", "28P01", "42501", "1044", "1045", "1142", "1143", "1227", "1370", "1698"}:
            raise extra.AuthenticationError() from None
        raise
    finally:
        if connection:
            try:
                connection.rollback()
            except Exception:
                pass
            try:
                connection.close()
            except Exception:
                pass


def _insert_row(kind, values, args, timeout):
    authorize(kind, values, args)
    if kind == "mysql":
        from .connector_mysql_insert import insert_row
        return insert_row(values, args, timeout)
    from .connector_sql_insert import insert_row
    return insert_row(kind, values, args, timeout)


def _sql_driver(kind):
    return drivers.Driver(
        probe=lambda values, timeout: _sql(kind, values, None, {}, timeout),
        call=partial(_sql, kind), write_tool="insert_row",
        write_scope=partial(insert_tables, kind), write_result=partial(_insert_row, kind),
    )


drivers._install("postgres", _sql_driver("postgres"))
drivers._install("mysql", _sql_driver("mysql"))
extra.install_drivers(partial(_insert_row, "sqlite"))


def _tool_metadata(tool, kind, env):
    schema = tool["inputSchema"]
    if kind in changes.TARGET and tool["name"] == changes.TOOL:
        properties = schema["properties"]
        operation = properties["operation"]
        enum = changes.advertised(kind, env, operation["enum"])
        schema = {**schema, "properties": {**properties, "operation": {**operation, "enum": enum}}}
    return {"name": tool["name"], "description": tool["description"],
            "inputSchema": schema, "annotations": {"readOnlyHint": tool["readOnly"]}}


def matches_reviewed_tools(spec, tools):
    """Match the entire public metadata, including schemas, against the local manifest."""
    if spec.get("type", "stdio") != "stdio" or not handles(spec):
        return False
    kind = _provider(spec)
    reviewed = {tool["name"]: _tool_metadata(tool, kind, spec.get("env") or {})
                for tool in definition(kind)["tools"]
                if tool["readOnly"] is True or (tool["name"] == changes.TOOL and spec.get("_databasePreview") is True)}
    return all(tool == reviewed.get(tool["name"]) for tool in tools)


def _list(driver, spec, tools, values):
    from .mcp_servers import tool_allowed
    scope = driver.write_scope(values) if driver.write_scope else set()
    listed = []
    for tool in tools:
        if not tool_allowed(spec, tool["name"]):
            continue
        metadata = _tool_metadata(tool, _provider(spec), values)
        if tool["name"] == changes.TOOL:
            if spec.get("_databasePreview") is not True or not changes.enabled(_provider(spec), values):
                continue
        elif tool["readOnly"] is not True:
            if not scope or tool["name"] != driver.write_tool:
                continue
        listed.append(metadata)
    return json.dumps({"tools": listed}, ensure_ascii=False)


def _probe(driver, spec, kind, values, timeout):
    from .connector_health import result
    from .mcp_servers import tool_allowed
    if values.get("VERIFY_TABLE"):
        namespace, _, target = values["VERIFY_TABLE"].rpartition(".")
        try:
            read_tables(kind, values, schema=namespace or "public", table=target)
            permitted = tool_allowed(spec, "read_rows")
        except InputError:
            permitted = False
        if not permitted:
            return result("needs_auth")
    try:
        response = driver.probe(values, timeout)
        if not isinstance(response, tuple) or len(response) != 2:
            return result("error")
        authenticated, scope = response
        if type(authenticated) is not bool or scope not in (None, "database", "file", "table_read"):
            return result("error")
        return result("verified" if authenticated else "configured", authenticated,
                      connectivity_tested=True, scope=scope)
    except Exception as exc:
        return result("needs_auth" if extra._auth_error(exc) else "error")


def _can_read_back(spec, kind, values, tools, args):
    """A confirmed write never supplies an implicit read grant."""
    from .connector_model_policy import allowed
    read = {"sqlite": "read_rows", "postgres": "read_rows", "mysql": "read_rows",
            "mongodb": "find_documents", "redis": "get_value", "elasticsearch": "get_document"}.get(kind)
    if (not read or "allowedTools" not in spec or not allowed(spec, read)
            or not any(t["name"] == read and t["readOnly"] is True for t in tools)):
        return False
    if read == "read_rows":
        try:
            read_tables(kind, values, schema=args.get("schema", "public"), table=args.get("table"))
        except InputError:
            return False
    return True


def _call(driver, spec, kind, values, tools, name, args, timeout):
    from .mcp_servers import tool_allowed
    if not tool_allowed(spec, name):
        raise InputError("此连接未授权使用该工具")
    args = extra._arguments(kind, name, {} if args is None else args, tools=tools)
    tool = next(t for t in tools if t["name"] == name)
    writing = tool["readOnly"] is not True
    if not writing and values.get("READ_TABLES") and "table" in args:
        read_tables(kind, values, schema=args.get("schema", "public"), table=args["table"])
    if name == changes.TOOL and (not writing or spec.get("_databaseApproved") is not True
                                 or not changes.enabled(kind, values)):
        raise InputError("数据库变更需在对话中逐次确认")
    if writing and name != changes.TOOL:
        if name != driver.write_tool or not driver.write_scope or not driver.write_scope(values):
            raise InputError("此连接未授权新增数据")
        if driver.write_result:
            return driver.write_result(values, args, max(3, timeout))
    try:
        if name == changes.TOOL:
            data = changes.execute(kind, values, args, timeout,
                                   allow_read=_can_read_back(spec, kind, values, tools, args))
            if isinstance(data, str):
                return data
        elif writing and kind in ("mongodb", "redis"):
            data = driver.call(values, name, args, timeout,
                               allow_read=_can_read_back(spec, kind, values, tools, args))
        elif (name == "read_rows" and kind in ("sqlite", "mysql", "postgres")
              and "describe_table" in (spec.get("allowedTools") or []) and tool_allowed(spec, "describe_table")):
            data = driver.call(values, name, args, timeout, include_keys=True)
        else:
            data = driver.call(values, name, args, timeout)
        return extra._json({"content": [{"type": "text", "text": extra._bounded(data)}], "isError": False})
    except InputError:
        raise
    except ImportError:
        raise InputError("此执行机缺少数据库驱动，请升级执行机后重试") from None
    except Exception as exc:
        if name == changes.TOOL:
            raise InputError("数据库变更未确认，请先核对结果，勿自动重试") from None
        if writing:
            if extra._auth_error(exc):
                raise InputError("新增授权失败，请检查账号与目标的写入权限") from None
            raise InputError("新增操作出错，请核对目标记录和连接状态后再决定是否重试") from None
        if extra._auth_error(exc):
            raise InputError("数据库授权失败，请检查账号与只读权限") from None
        raise InputError("数据库读取失败，请检查网络、证书、资源名称及只读权限") from None


def execute(spec: dict, action: str, name: str = "", args: dict | None = None, timeout: int = 30) -> str:
    # Hold one driver through validation and execution, even when a plugin tries to unload.
    with _configured(spec) as (kind, driver, tools, values):
        timeout = max(1, min(30, timeout))
        if action == "list":
            return _list(driver, spec, tools, values)
        if action == "health":
            return extra._json(_probe(driver, spec, kind, values, timeout))
        if action == "call":
            return _call(driver, spec, kind, values, tools, name, args, timeout)
        raise ValueError("数据库工具操作无效")
