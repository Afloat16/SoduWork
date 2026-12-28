"""Fixed database adapters executed by the SoduWork Runner."""
from __future__ import annotations

import base64
import http.client
import json
import math
import os
import re
import sqlite3
import ssl
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit

MAX_BYTES = 2 * 1024 * 1024
MAX_VALUE_BYTES = 1024 * 1024
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
MONGO_OPS = {"$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists",
             "$and", "$or", "$nor", "$not", "$all", "$elemMatch", "$size"}


class InputError(ValueError):
    """Expose fixed local validation messages, never raw driver errors."""


class AuthenticationError(Exception):
    pass


def _json(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, default=_cell)


def _cell(value):
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"encoding": "base64", "value": base64.b64encode(value).decode("ascii")}
    return str(value)


def _bounded(data):
    text = _json(data)
    if len(text.encode("utf-8")) > MAX_BYTES:
        raise InputError("数据库结果超过 2 MB，请缩小范围")
    return text


def _number(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise InputError("数据库读取数量或分页范围无效")
    return value


def _identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", value):
        raise InputError("数据库表名或集合名格式无效")
    return value


def read_tables(kind, values, *, schema="public", table=None):
    """Return the exact per-schema read scope. Only unconfigured connections return None."""
    raw = values.get("READ_TABLES")
    if not raw:
        return None
    allowed = set()
    for item in raw.split(","):
        namespace, _, name = item.strip().rpartition(".")
        if kind == "postgres" and (namespace or "public") != schema:
            continue
        if namespace and kind != "postgres":
            raise InputError("此数据库只允许指定当前库中的表或视图")
        allowed.add(_identifier(name))
    if not allowed or (table is not None and table not in allowed):
        raise InputError("此连接未授权读取该表、视图或 schema")
    return tuple(sorted(allowed))


def _text(value, maximum, empty=False):
    if (not isinstance(value, str) or (not empty and not value) or len(value) > maximum
            or re.search(r"[\x00-\x1f\x7f]", value)):
        raise InputError("数据库参数格式无效")
    return value


def _pem(values, key="TLS_CA_PEM"):
    return values.get(key, "").replace("\\n", "\n")


def use_database_tls(values: dict, host: str, ca: str) -> bool:
    # Existing loopback profiles use plaintext unless they specify a CA.
    return values.get("DISABLE_TLS") != "true" and (
        host.lower() not in LOCAL_HOSTS or bool(ca) or values.get("LOCAL_TLS") == "true"
        or values.get("MONGO_SRV") == "true")


def _url(value):
    parts = urlsplit(value)
    if (parts.scheme not in {"https", "http"} or not parts.hostname or parts.username or parts.password
            or parts.path not in {"", "/"} or parts.query or parts.fragment):
        raise InputError("数据库地址须使用 HTTP 或 HTTPS，且不能包含凭据、路径或参数")
    if parts.port is not None and not 1 <= parts.port <= 65535:
        raise InputError("数据库端口无效")
    return parts


def _write_scope(key, values, *, validate=False):
    if values.get("ALLOW_WRITES") != "true":
        return set()
    raw = values.get(key, "").strip()
    if "*" in raw and raw != "*":
        if validate:
            raise InputError("全部资源请单独填写 *，不能和指定名称混用")
        return set()
    return {item.strip() for item in raw.split(",") if item.strip()}


def write_scope(kind, key, values):
    """Return the explicitly configured resource scope."""
    return _write_scope(key, values)


def _redis_scope(values):
    return write_scope("redis", "REDIS_INSERT_PREFIXES", values)


def _mongo_scope(values):
    return write_scope("mongodb", "MONGO_INSERT_COLLECTIONS", values)


def _validate_redis(values):
    _number(int(values["REDIS_PORT"]), 1, 65535)
    for item in _write_scope("REDIS_INSERT_PREFIXES", values, validate=True):
        if item != "*" and (len(item) > 256 or any(char in item for char in "*?[]")):
            raise InputError("可新增的键前缀请填写字面前缀，例如 handoff:")
    _number(int(values["REDIS_DB"]), 0, 15)
    if values["REDIS_USER"] and not values["REDIS_PASSWORD"]:
        raise InputError("Redis ACL 用户名需要同时配置密码")


def _validate_mongo(values):
    _number(int(values["MONGO_PORT"]), 1, 65535)
    for item in _write_scope("MONGO_INSERT_COLLECTIONS", values, validate=True):
        if item != "*":
            _identifier(item)
    if bool(values["MONGO_USER"]) != bool(values["MONGO_PASSWORD"]):
        raise InputError("MongoDB 用户名和密码需要同时配置")
    if values["MONGO_SRV"] == "true" and (values["MONGO_HOST"].lower() in LOCAL_HOSTS
            or re.fullmatch(r"[0-9.]+", values["MONGO_HOST"])):
        raise InputError("MongoDB SRV 需要使用集群域名")


def _validate_es(values):
    _url(values["ES_URL"])
    if values["ES_API_KEY"] and (values["ES_USERNAME"] or values["ES_PASSWORD"]):
        raise InputError("Elasticsearch API Key 与用户名密码请选择一种")
    if values["ES_PASSWORD"] and not values["ES_USERNAME"]:
        raise InputError("Elasticsearch 密码需要同时配置用户名")


def _arguments(kind, name, args, *, tools=None):
    if tools is None:
        # A Hub can validate its first approval before the Runner has loaded any drivers.
        from .connector_database import definition
        tools = definition(kind)["tools"]
    tool = next((t for t in tools if t["name"] == name), None)
    if not tool and any(t["name"] == "database_change" for t in tools):
        raise InputError("未知工具，操作未执行。请查看已授权工具清单，增删改和表结构操作需要单独授权与确认")
    if not tool or not isinstance(args, dict):
        raise InputError("数据库工具或参数无效")
    schema = tool["inputSchema"]
    if set(args) - set(schema["properties"]) or set(schema.get("required", [])) - set(args):
        raise InputError("数据库工具参数缺失或包含未声明字段")
    try:
        size = len(_json(args).encode("utf-8"))
    except (ValueError, UnicodeError, RecursionError):
        raise InputError("数据库参数须为有效 JSON，数值必须有限") from None
    if size > 32768:
        raise InputError("数据库请求参数超过 32 KiB，请缩小数据")
    for key, value in args.items():
        rule = schema["properties"][key]
        kind_ = rule["type"]
        if "enum" in rule and value not in rule["enum"]:
            raise InputError("不支持此数据库操作")
        if kind_ not in {"boolean", "integer", "string", "object", "array"}:
            raise InputError("数据库工具参数类型无效")
        if kind_ == "boolean" and type(value) is not bool:
            raise InputError("数据库工具参数须为布尔值")
        if kind_ == "integer":
            if key == "ttl_seconds" and (type(value) is not int or not 1 <= value <= rule["maximum"]):
                raise InputError("保留时间须为正整数秒，并在允许范围内")
            _number(value, rule.get("minimum", 0), rule.get("maximum", 100))
        elif kind_ == "string":
            if name == "create_text" and key == "text":
                if not isinstance(value, str) or not value:
                    raise InputError("请填写要保存的文本")
                continue
            _text(value, rule.get("maxLength", 1024), rule.get("minLength", 0) == 0)
            if "pattern" in rule and not re.fullmatch(rule["pattern"], value):
                raise InputError("数据库参数格式无效")
        elif kind_ == "object" and not isinstance(value, dict):
            raise InputError(f"{key} 必须是对象")
        elif kind_ == "array" and (not isinstance(value, list) or len(value) > rule.get("maxItems", 100)):
            raise InputError("数据库排序参数格式无效")
    return dict(args)


@contextmanager
def _sqlite_connection(values, timeout, *, writable=False):
    path = Path(values["SQLITE_PATH"])
    if not path.is_absolute() or not path.is_file():
        raise InputError("SQLite 文件不存在或不是绝对路径")
    mode = "rw" if writable else "ro"
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=" + mode, uri=True, timeout=timeout)
    try:
        conn.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, MAX_VALUE_BYTES)
        conn.execute("PRAGMA foreign_keys=ON" if writable else "PRAGMA query_only=ON")
        conn.execute("PRAGMA trusted_schema=OFF")
        deadline = time.monotonic() + timeout
        conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        yield conn
    finally:
        conn.close()


def page_identity(columns, keys):
    """Expose key names only when all components are already present in the result."""
    if keys and len(set(columns)) == len(columns) and set(keys).issubset(columns):
        return {"primaryKey": keys}
    return {}


def _sqlite(values, name, args, timeout, *, include_keys=False):
    target_name = values.get("VERIFY_TABLE") if name == "ping" else args.get("table")
    allowed = read_tables("sqlite", values, table=target_name or None)
    with _sqlite_connection(values, timeout) as conn:
        if include_keys:
            conn.execute("BEGIN")
        if allowed and target_name:
            row = conn.execute("SELECT 1 FROM pragma_table_list(?) WHERE schema='main' AND name=? "
                               "AND type IN ('table', 'view')", (target_name, target_name)).fetchone()
            if not row or target_name.lower().startswith("sqlite_"):
                raise InputError("目标表或视图不可用")
        if name == "ping":
            # SQLite opens zero-byte files as uninitialized databases even in read-only mode.
            if conn.execute("PRAGMA page_count").fetchone()[0] < 1:
                raise InputError("SQLite 文件没有有效的数据库页")
            conn.execute("SELECT name FROM sqlite_schema LIMIT 0").fetchone()
            if values.get("VERIFY_TABLE"):
                table = _identifier(values["VERIFY_TABLE"])
                if not allowed:
                    row = conn.execute("SELECT 1 FROM pragma_table_list(?) WHERE schema='main' AND type='table'",
                                       (table,)).fetchone()
                    if not row or table.lower().startswith("sqlite_"):
                        raise InputError("SQLite 目标表不可用")
                conn.execute('SELECT * FROM main."' + table + '" LIMIT 0')
            return {"ok": True}
        limit = args.get("limit", 50 if name == "list_tables" else 20)
        offset = args.get("offset", 0)
        if name == "list_tables":
            if allowed:
                markers = ", ".join("?" for _ in allowed)
                cursor = conn.execute("SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table', 'view')"
                    " AND name NOT GLOB 'sqlite_*' AND name IN (" + markers + ") ORDER BY name LIMIT ? OFFSET ?",
                    (*allowed, limit, offset))
            else:
                cursor = conn.execute("SELECT name FROM sqlite_schema WHERE type='table' "
                    "AND name NOT GLOB 'sqlite_*' AND upper(sql) NOT LIKE 'CREATE VIRTUAL%' ORDER BY name LIMIT ? OFFSET ?", (limit, offset))
        else:
            table = _identifier(args.get("table"))
            if not allowed:
                row = conn.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()
                if not row or str(row[0]).upper().startswith("CREATE VIRTUAL"):
                    raise InputError("仅支持已存在的普通数据表")
            if name == "describe_table":
                limit = 100
                cursor = conn.execute('SELECT name,type,"notnull" AS required,pk,dflt_value,hidden '
                                      'FROM pragma_table_xinfo(?) LIMIT 100', (table,))
            else:
                # Double quotes can turn a missing column into a string literal in SQLite.
                order = _row_order(args, "`")
                from .connector_database_change import predicate, projection
                clause, params = predicate(args, chr(96), "?")
                cursor = conn.execute('SELECT ' + projection(args, chr(96)) + ' FROM "' + table + '"' +
                                      clause + order + ' LIMIT ? OFFSET ?', (*params, limit, offset))
        columns = [c[0] for c in cursor.description]
        rows, total = [], 0
        for row in cursor:
            total += len(_json(row).encode("utf-8"))
            if total > MAX_BYTES:
                raise InputError("数据库结果超过 2 MB，请缩小范围")
            rows.append(row)
        keys = []
        if include_keys and rows:
            keys = [row[0] for row in conn.execute(
                "SELECT name FROM pragma_table_xinfo(?) WHERE pk > 0 ORDER BY pk", (table,))]
        return {**page_identity(columns, keys), "columns": columns, "rows": rows, "limit": limit, "offset": offset,
                "notice": "有界读取，非快照；分页需使用唯一排序字段，数据变动仍可能影响分页。"}


def _row_order(args, quote_):
    order = args.get("order_by", "")
    if args.get("offset", 0) and not order:
        raise InputError("分页读取需要指定稳定且唯一的 order_by 排序字段")
    return " ORDER BY " + quote_ + _identifier(order) + quote_ if order else ""


def _redis_connection(values, timeout):
    import redis
    from redis.backoff import NoBackoff
    from redis.retry import Retry
    tls = values["REDIS_TLS"] == "true" or bool(_pem(values, "REDIS_CA_PEM"))
    kwargs = dict(host=values["REDIS_HOST"], port=int(values["REDIS_PORT"]), db=int(values["REDIS_DB"]),
        username=values["REDIS_USER"] or None, password=values["REDIS_PASSWORD"] or None,
        socket_connect_timeout=timeout, socket_timeout=timeout, retry=Retry(NoBackoff(), 0),
        decode_responses=False, protocol=2, max_connections=1, lib_name=None, lib_version=None)
    if tls:
        kwargs.update(ssl=True, ssl_cert_reqs="required", ssl_check_hostname=True,
                      ssl_ca_data=_pem(values, "REDIS_CA_PEM") or None)
    return redis.Redis(**kwargs)


def _redis(values, name, args, timeout, *, allow_read=False):
    scope = _redis_scope(values)
    if name == "create_text" and "*" not in scope and not args["key"].startswith(tuple(scope)):
        raise InputError("此连接未授权向该键前缀新增文本")
    with _redis_connection(values, timeout) as conn:
        if name == "create_text":
            from .connector_document_insert import create_text
            return create_text(conn, args["key"], args["text"], args.get("ttl_seconds", 86400), allow_read=allow_read)
        if name == "ping":
            if conn.ping() is not True:
                raise InputError("Redis 未返回有效 PONG")
            return {"reply": "PONG"}
        if name == "scan_keys":
            cursor, keys = conn.scan(cursor=int(args.get("cursor", "0")), match=args.get("match"), count=args.get("count", 20))
            # Treat COUNT as advisory. Preserve server pages and cursors; reject oversized pages instead of truncating and skipping keys.
            items = []
            for key in keys:
                try:
                    items.append(key.decode("utf-8"))
                except UnicodeDecodeError:
                    items.append(_cell(key))
            return {"next_cursor": str(cursor), "keys": items,
                    "notice": "COUNT 是提示；next_cursor 归零时扫描结束，扫描不是快照。"}
        key = _text(args.get("key"), 4096)
        kind = conn.type(key).decode("ascii")
        if name == "get_type":
            return {"key": key, "type": kind}
        if kind == "none":
            return {"key": key, "exists": False}
        if kind != "string":
            raise InputError("此工具只读取 Redis 字符串类型，请先查看键类型")
        value = conn.getrange(key, 0, MAX_VALUE_BYTES)
        if len(value) > MAX_VALUE_BYTES:
            raise InputError("Redis 值超过 1 MiB，请缩小数据")
        try:
            return {"key": key, "exists": True, "encoding": "utf-8", "value": value.decode("utf-8"), "size": len(value)}
        except UnicodeDecodeError:
            return {"key": key, "exists": True, "size": len(value), **_cell(value)}


def _filter(value, depth=0):
    if depth > 8:
        raise InputError("MongoDB 过滤条件嵌套过深")
    if isinstance(value, dict):
        if len(value) > 50:
            raise InputError("MongoDB 过滤条件过大")
        for key, child in value.items():
            if not isinstance(key, str) or (key.startswith("$") and key not in MONGO_OPS) or (
                    not key.startswith("$") and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]{0,62}", key)):
                raise InputError("MongoDB 过滤条件包含未允许的操作符或字段")
            _filter(child, depth + 1)
    elif isinstance(value, list):
        if len(value) > 100:
            raise InputError("MongoDB 过滤条件数组过大")
        for child in value:
            _filter(child, depth + 1)
    elif isinstance(value, str):
        _text(value, 1024, True)
    elif type(value) is float and not math.isfinite(value):
        raise InputError("MongoDB 数值必须有限")
    elif value is not None and not isinstance(value, (int, float, bool)):
        raise InputError("MongoDB 过滤值类型无效")


@contextmanager
def _mongo_connection(values, timeout):
    import pymongo
    ca = _pem(values)
    temporary = None
    client = None
    host = values["MONGO_HOST"]
    tls = use_database_tls(values, host, ca)
    kwargs = dict(serverSelectionTimeoutMS=timeout * 1000, connectTimeoutMS=timeout * 1000,
                  socketTimeoutMS=timeout * 1000, timeoutMS=timeout * 1000, maxPoolSize=1,
                  retryReads=False, retryWrites=False, tls=tls, connect=False)
    if values["MONGO_USER"]:
        kwargs.update(username=values["MONGO_USER"], password=values["MONGO_PASSWORD"], authSource=values["MONGO_AUTH_DB"])
    try:
        if tls and ca:
            # PyMongo needs a file. Never copy unrelated text or key material
            # from a pasted bundle to the temporary certificate file.
            from cryptography import x509
            from cryptography.hazmat.primitives.serialization import Encoding
            certificates = x509.load_pem_x509_certificates(ca.encode("utf-8"))
            public_ca = b"".join(cert.public_bytes(Encoding.PEM) for cert in certificates)
            ssl.create_default_context(cadata=public_ca.decode("ascii"))
            fd, temporary = tempfile.mkstemp(prefix="soduwork-connector-ca-", suffix=".pem")
            with os.fdopen(fd, "wb") as file:
                file.write(public_ca)
            kwargs["tlsCAFile"] = temporary
        if values["MONGO_SRV"] == "true":
            client = pymongo.MongoClient("mongodb+srv://" + host, **kwargs)
        else:
            # Accept only validated hosts and ports, never URIs that can inject driver options.
            client = pymongo.MongoClient(host="[::1]" if host == "::1" else host, port=int(values["MONGO_PORT"]), **kwargs)
        with pymongo.timeout(timeout):
            yield client
    finally:
        try:
            if client is not None:
                client.close()
        finally:
            if temporary:
                Path(temporary).unlink(missing_ok=True)


def mongo_id_options(key):
    # A collection's default collation may equate distinct confirmed string IDs.
    return {"collation": {"locale": "simple"}} if isinstance(key, str) else {}


def _mongo(values, name, args, timeout, *, allow_read=False):
    from bson import ObjectId, json_util
    scope = _mongo_scope(values)
    if name == "insert_document" and "*" not in scope and args["collection"] not in scope:
        raise InputError("此连接未授权向该集合新增文档")
    with _mongo_connection(values, timeout) as client:
        db = client[values["MONGO_DATABASE"]]
        if name == "insert_document":
            from .connector_document_insert import insert_document
            return insert_document(db, args["collection"], args["document"], allow_read=allow_read)
        if name == "ping":
            reply = db.command("ping")
            if type(reply.get("ok")) not in (int, float) or reply["ok"] != 1 or reply.get("errmsg"):
                raise InputError("MongoDB 未返回有效连接状态")
            return {"ok": True}
        limit = args.get("limit", 50 if name == "list_collections" else 20)
        if name == "list_collections":
            prefix = args.get("name_prefix", "")
            filt = {"name": {"$regex": "^" + re.escape(prefix)}} if prefix else {}
            rows = []
            with db.list_collections(filter=filt, nameOnly=True, cursor={"batchSize": limit + 1}, maxTimeMS=timeout * 1000) as cursor:
                for row in cursor:
                    rows.append(row["name"])
                    if len(rows) > limit:
                        break
            return {"collections": rows[:limit], "has_more": len(rows) > limit, "limit": limit,
                    "notice": "有界目录，不提供跨调用游标；可使用 name_prefix 缩小范围。"}
        filt = args.get("filter", {})
        _filter(filt)
        if "object_id" in args:
            by_id = {"_id": ObjectId(args["object_id"])}
            filt = {"$and": [by_id, filt]} if filt else by_id
        order = []
        for pair in args.get("sort", []):
            if (not isinstance(pair, list) or len(pair) != 2 or not isinstance(pair[0], str)
                    or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]{0,62}", pair[0]) or pair[1] not in ("1", "-1")):
                raise InputError("MongoDB 排序参数格式无效")
            order.append((pair[0], int(pair[1])))
        docs, total = [], 0
        collection = db[_identifier(args.get("collection"))]
        with collection.find(filt, max_time_ms=timeout * 1000).sort(order or [("_id", 1)]).skip(args.get("skip", 0)).limit(limit).batch_size(limit) as cursor:
            for row in cursor:
                data = json_util.dumps(row, ensure_ascii=False)
                total += len(data.encode("utf-8"))
                if total > MAX_BYTES:
                    raise InputError("数据库结果超过 2 MB，请缩小范围")
                docs.append(json.loads(data))
                if len(docs) >= limit:
                    break
        return {"documents": docs, "limit": limit, "skip": args.get("skip", 0), "notice": "有界读取，非快照；BSON 特殊类型使用 Extended JSON。"}


def _basic(user, password):
    return "Basic " + base64.b64encode((user + ":" + password).encode("utf-8")).decode("ascii")


def _http(values, url_key, method, path, body, headers, timeout, allow_not_found=False, *, empty_clickhouse=False):
    parts = _url(values[url_key])
    if parts.scheme == "https":
        conn = http.client.HTTPSConnection(parts.hostname, parts.port or 443, timeout=timeout,
            context=ssl.create_default_context(cadata=_pem(values) or None))
    else:
        conn = http.client.HTTPConnection(parts.hostname, parts.port or 80, timeout=timeout)
    deadline = time.monotonic() + timeout
    try:
        conn.request(method, path, body=body, headers={**headers, "Accept-Encoding": "identity"})
        response = conn.getresponse()
        exception_code = response.getheader("X-ClickHouse-Exception-Code") if url_key == "CH_URL" else None
        if response.status in {401, 403} or exception_code in {"497", "516"}:
            raise AuthenticationError()
        if exception_code and exception_code != "0":
            raise InputError("ClickHouse 返回了无效或未完成的查询结果")
        if not 200 <= response.status < 300 and not (allow_not_found and response.status == 404):
            raise InputError("数据库服务返回异常状态，请检查连接与资源权限")
        if response.getheader("Content-Encoding", "identity").lower() not in {"", "identity"}:
            raise InputError("数据库响应编码不受支持")
        chunks, total = [], 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            if conn.sock:
                conn.sock.settimeout(remaining)
            block = response.read1(min(65536, MAX_BYTES + 1 - total))
            if not block:
                break
            total += len(block)
            if total > MAX_BYTES:
                raise InputError("数据库响应超过 2 MB，请缩小范围")
            chunks.append(block)
        if empty_clickhouse:
            if url_key != "CH_URL" or not response.getheader("X-ClickHouse-Query-Id") or b"".join(chunks).strip():
                raise InputError("ClickHouse 未确认变更")
            return {}
        data = json.loads(b"".join(chunks))
        if response.status == 404 and (not isinstance(data, dict) or data.get("found") is not False):
            raise InputError("Elasticsearch 索引或资源不存在")
        return data
    finally:
        conn.close()


def _clickhouse(values, name, args, timeout):
    target_name = values.get("VERIFY_TABLE") if name == "verify" else args.get("table")
    allowed = read_tables("clickhouse", values, table=target_name or None)
    settings = dict(readonly=1, max_result_rows=100, result_overflow_mode="throw", max_result_bytes=MAX_BYTES,
                    max_execution_time=timeout, timeout_overflow_mode="throw", wait_end_of_query=1,
                    database=values["CH_DATABASE"])
    limit = args.get("limit", 50 if name == "list_tables" else 20)
    offset = args.get("offset", 0)
    if name == "verify":
        query = "SELECT 1 AS connected, currentDatabase() AS db, currentUser() AS principal FORMAT JSON"
    elif name == "ping":
        query = "SELECT 1 AS connected FORMAT JSON"
    elif name == "list_tables":
        query = "SELECT name FROM system.tables WHERE database={db:String}"
        if allowed:
            # Bind exact names before pagination so unauthorized names cannot affect offsets.
            markers = []
            for idx, table in enumerate(allowed):
                markers.append("{t" + str(idx) + ":String}")
                settings["param_t" + str(idx)] = table
            query += " AND name IN (" + ", ".join(markers) + ")"
        query += " ORDER BY name LIMIT {limit:UInt64} OFFSET {offset:UInt64} FORMAT JSON"
        settings.update(param_db=values["CH_DATABASE"], param_limit=limit, param_offset=offset)
    elif name == "describe_table":
        limit = 100
        query = "SELECT name,type,is_in_sorting_key FROM system.columns WHERE database={db:String} AND table={table:String} ORDER BY position LIMIT 100 FORMAT JSON"
        settings.update(param_db=values["CH_DATABASE"], param_table=_identifier(args.get("table")))
    else:
        quote_ = chr(96)
        target = quote_ + _identifier(values["CH_DATABASE"]) + quote_ + "." + quote_ + _identifier(args.get("table")) + quote_
        from .connector_database_change import projection
        from .connector_document_change import clickhouse_where
        query = ("SELECT " + projection(args, quote_) + " FROM " + target + clickhouse_where(settings, args) +
                 _row_order(args, quote_) + " LIMIT " + str(limit) + " OFFSET " + str(offset) + " FORMAT JSON")
    path = "/?" + urlencode(settings)
    headers = {"Authorization": _basic(values["CH_USER"], values["CH_PASSWORD"])}
    payload = _http(values, "CH_URL", "POST", path, query.encode("utf-8"), headers, timeout)
    rows = payload.get("data")
    if not isinstance(rows, list) or payload.get("exception"):
        raise InputError("ClickHouse 返回了无效或未完成的查询结果")
    if name == "list_tables" and allowed and any(row.get("name") not in allowed for row in rows):
        raise InputError("ClickHouse 返回的表名不在可读范围内")
    if name == "ping" and (payload.get("error") or rows != [{"connected": 1}] or type(rows[0]["connected"]) is not int):
        raise InputError("ClickHouse 未返回有效连接状态")
    if name == "verify":
        if (payload.get("error") or len(rows) != 1 or type(rows[0].get("connected")) is not int
                or rows[0]["connected"] != 1 or rows[0].get("db") != values["CH_DATABASE"]):
            raise InputError("ClickHouse 未返回有效数据库身份")
        if rows[0].get("principal") != values["CH_USER"]:
            raise AuthenticationError()
        if values.get("VERIFY_TABLE"):
            db, table = _identifier(values["CH_DATABASE"]), _identifier(values["VERIFY_TABLE"])
            query = f"SELECT * FROM `{db}`.`{table}` LIMIT 0 FORMAT JSON"
            probe = _http(values, "CH_URL", "POST", path, query.encode("utf-8"), headers, timeout)
            if (probe.get("error") or probe.get("exception") or probe.get("data") != []
                    or not isinstance(probe.get("meta"), list) or not probe["meta"]):
                raise InputError("ClickHouse 目标表不可用")
        return {"ok": True}
    return {"columns": [c["name"] for c in payload.get("meta", [])], "rows": rows[:limit], "limit": limit, "offset": offset,
            "notice": "有界读取，非快照；分页需使用唯一排序字段，数据变动仍可能影响分页。"}


def _es_headers(values):
    headers = {}
    if values["ES_API_KEY"]:
        headers["Authorization"] = "ApiKey " + values["ES_API_KEY"]
    elif values["ES_USERNAME"]:
        headers["Authorization"] = _basic(values["ES_USERNAME"], values["ES_PASSWORD"])
    return headers


def _es(values, name, args, timeout):
    headers = _es_headers(values)
    if name == "ping":
        path = "/_security/_authenticate" if headers else "/"
        data = _http(values, "ES_URL", "GET", path, None, headers, timeout)
        identity = data.get("username") if headers else data.get("version", {}).get("number")
        if ("error" in data or not isinstance(identity, str) or not identity.strip()
                or (not headers and not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?", identity))):
            raise InputError("Elasticsearch 未返回有效身份或服务信息")
        if headers:
            expected_type = "api_key" if values["ES_API_KEY"] else "realm"
            if ((values["ES_USERNAME"] and identity != values["ES_USERNAME"])
                    or data.get("authentication_type", expected_type) != expected_type
                    or data.get("enabled") is False):
                raise AuthenticationError()
        return {"ok": True}
    if name == "list_indices":
        data = _http(values, "ES_URL", "GET", "/_cat/indices?format=json&h=health,status,index,docs.count&s=index", None, headers, timeout)
        if not isinstance(data, list):
            raise InputError("Elasticsearch 索引响应无效")
        return {"indices": data, "notice": "索引目录无服务端分页，响应上限为 2 MB。"}
    index = _text(args.get("index"), 199)
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,198}", index):
        raise InputError("Elasticsearch 索引名无效")
    if name == "search_documents":
        offset, size = args.get("from", 0), args.get("size", 20)
        if offset + size > 10000:
            raise InputError("Elasticsearch from 与 size 之和不能超过 10000")
        body = _json({"from": offset, "size": size, "query": {"match_all": {}}, "timeout": str(timeout) + "s"}).encode("utf-8")
        data = _http(values, "ES_URL", "POST", "/" + index + "/_search", body,
                     {**headers, "Content-Type": "application/json"}, timeout)
        if data.get("timed_out") or data.get("_shards", {}).get("failed", 0):
            raise InputError("Elasticsearch 查询超时或部分分片失败，请缩小范围")
        hits = data.get("hits", {})
        if not isinstance(hits.get("hits"), list):
            raise InputError("Elasticsearch 查询响应无效")
        return {"total": hits.get("total"), "documents": hits["hits"][:size], "from": offset, "size": size}
    doc_id = _text(args.get("id"), 512)
    if "/" in doc_id or doc_id in {".", ".."}:
        raise InputError("Elasticsearch 文档 ID 无效")
    data = _http(values, "ES_URL", "GET", "/" + index + "/_doc/" + quote(doc_id, safe=""), None, headers, timeout, allow_not_found=True)
    return {"found": data.get("found"), "document": data.get("_source")}


def _auth_error(exc):
    if isinstance(exc, AuthenticationError):
        return True
    try:
        from redis.exceptions import AuthenticationError as RedisAuth
        from redis.exceptions import AuthorizationError, NoPermissionError
        if isinstance(exc, (RedisAuth, AuthorizationError, NoPermissionError)):
            return True
    except ImportError:
        pass
    return type(exc).__module__.startswith("pymongo.") and getattr(exc, "code", None) in {13, 18}


def _sqlite_probe(values, timeout):
    _sqlite(values, "ping", {}, timeout)
    return False, "table_read" if values.get("VERIFY_TABLE") else "file"


def _clickhouse_probe(values, timeout):
    _clickhouse(values, "verify", {}, timeout)
    return True, "table_read" if values.get("VERIFY_TABLE") else "database"


def _redis_probe(values, timeout):
    _redis(values, "ping", {}, timeout)
    return bool(values["REDIS_PASSWORD"]), None


def _mongo_probe(values, timeout):
    _mongo(values, "ping", {}, timeout)
    return bool(values["MONGO_USER"]), None


def _es_probe(values, timeout):
    _es(values, "ping", {}, timeout)
    return bool(values["ES_API_KEY"] or values["ES_USERNAME"]), None


def install_drivers(sqlite_insert):
    from .connector_database_drivers import Driver, _install
    from .connector_insert_schema import insert_tables

    _install("sqlite", Driver(_sqlite_probe, _sqlite, write_tool="insert_row",
                              write_scope=lambda values: insert_tables("sqlite", values), write_result=sqlite_insert))
    _install("redis", Driver(_redis_probe, _redis, _validate_redis,
                             write_tool="create_text", write_scope=_redis_scope))
    _install("mongodb", Driver(_mongo_probe, _mongo, _validate_mongo,
                               write_tool="insert_document", write_scope=_mongo_scope))
    _install("clickhouse", Driver(_clickhouse_probe, _clickhouse, lambda values: _url(values["CH_URL"])))
    _install("elasticsearch", Driver(_es_probe, _es, _validate_es))
