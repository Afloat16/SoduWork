"""Fixed native mutations for non-transactional and document stores."""
from __future__ import annotations

from urllib.parse import quote, urlencode

from . import connector_database_extra as db
from .connector_database_change import TYPES, ddl, fields, readback, same_value, scalar
from .connector_database_extra import InputError, _identifier, _json


def _redis(env, args, timeout, *, allow_read):
    op, key = args["operation"], args["key"]
    with db._redis_connection(env, timeout) as conn:
        if op == "insert":
            from .connector_document_insert import create_text
            create_text(conn, key, args["text"], args.get("ttl_seconds", 86400), allow_read=allow_read)
            return
        # A concurrent change must abort the operation, never retry it.
        with conn.pipeline() as pipe:
            pipe.watch(key)
            if pipe.type(key) != b"string":
                raise InputError("只能修改或删除已存在的字符串")
            pipe.multi()
            if op == "update":
                pipe.set(key, args["text"], xx=True, keepttl=True)
            else:
                pipe.delete(key)
            if pipe.execute() != [1]:
                raise InputError("未确认 Redis 键变更")
        if op == "delete":
            return readback(allow_read, lambda: conn.type(key) == b"none")
        value = args["text"].encode("utf-8")
        return readback(allow_read, lambda: conn.getrange(key, 0, len(value)) == value and conn.type(key) == b"string")


def _mongo(env, args, timeout, *, allow_read):
    from bson import ObjectId

    op, name = args["operation"], args["collection"]
    with db._mongo_connection(env, timeout) as client:
        database = client[env["MONGO_DATABASE"]]
        if op == "create_collection":
            database.create_collection(name)
            return
        if name not in database.list_collection_names(filter={"name": name, "type": "collection"}):
            raise InputError("需要已存在的普通集合")
        collection = database[name]
        if op == "drop_collection":
            database.drop_collection(name)
        elif op == "create_index":
            collection.create_index([(args["column"], 1)])
        elif op == "drop_index":
            if args["column"] == "_id":
                raise InputError("不能删除主键索引")
            collection.drop_index([(args["column"], 1)])
        elif op == "insert":
            from .connector_document_insert import insert_document
            return insert_document(database, name, dict(args["values"]), allow_read=allow_read)
        else:
            key = args["where"]["_id"]
            if isinstance(key, dict):
                key = ObjectId(key["$oid"])
            options = db.mongo_id_options(key)

            def check():
                expected = args.get("values", {})
                document = collection.find_one({"_id": key}, {"_id": 1, **dict.fromkeys(expected, 1)}, **options)
                if op == "delete":
                    return document is None
                return (document is not None and same_value(document.get("_id"), key)
                        and all(k in document and same_value(document[k], v) for k, v in expected.items()))

            if op == "update":
                result = collection.update_one({"_id": key}, {"$set": args["values"]}, **options)
                if result.matched_count != 1:
                    raise InputError("没有匹配的文档")
                modified = result.modified_count
                if type(modified) is not int or modified not in (0, 1):
                    raise InputError("无法确认实际修改数量，请核对原文档，不要重复提交")
                return {"matchedCount": 1, "modifiedCount": modified, **readback(allow_read, check)}
            if collection.delete_one({"_id": key}, **options).deleted_count != 1:
                raise InputError("没有匹配的文档")
            return readback(allow_read, check)


def _elastic(env, args, timeout, *, allow_read):
    op, index = args["operation"], args["index"]
    headers = {**db._es_headers(env), "Content-Type": "application/json"}

    def request(method, suffix="", body=None):
        data = db._http(env, "ES_URL", method, "/" + index + suffix,
                        None if body is None else _json(body).encode(), headers, timeout)
        if not isinstance(data, dict) or data.get("error") or data.get("_shards", {}).get("failed"):
            raise InputError("索引操作未确认")
        return data

    if op != "create_index":
        # Reject aliases, wildcards and missing indices before a write can auto-create a target.
        if set(request("GET", "?filter_path=*.settings.index.uuid")) != {index}:
            raise InputError("请指定已存在的具体索引")
    if op in ("create_index", "add_column", "drop_index"):
        properties = {key: {"type": TYPES["elasticsearch"][kind]} for key, kind in args.get("columns", {}).items()}
        if op == "create_index":
            reply = request("PUT", body={"mappings": {"dynamic": "strict", "properties": properties}})
        elif op == "add_column":
            reply = request("PUT", "/_mapping", {"properties": properties})
        else:
            reply = request("DELETE")
        if reply.get("acknowledged") is not True:
            raise InputError("索引变更未确认")
        return
    method, segment, accepted = {
        "insert": ("PUT", "/_create/", {"created"}),
        "update": ("POST", "/_update/", {"updated", "noop"}),
        "delete": ("DELETE", "/_doc/", {"deleted"}),
    }[op]
    data = args.get("values")
    reply = request(method, segment + quote(args["id"], safe="") + "?refresh=wait_for",
                    {"doc": data} if op == "update" else data)
    if reply.get("result") not in accepted or reply.get("_id") != args["id"] or reply.get("_index") != index:
        raise InputError("文档变更未确认")
    if op in ("update", "delete"):
        def check():
            path = "/" + index + "/_doc/" + quote(args["id"], safe="")
            path += "?_source=false" if op == "delete" else "?_source_includes=" + ",".join(data)
            current = db._http(env, "ES_URL", "GET", path, None, headers, timeout, allow_not_found=True)
            if (current.get("error") or current.get("_id") != args["id"] or current.get("_index") != index
                    or type(current.get("found")) is not bool):
                return None
            if op == "delete":
                return not current["found"]
            if not current["found"]:
                return False
            source = current.get("_source")
            if isinstance(source, dict):
                return all(k in source and same_value(source[k], v) for k, v in data.items())

        detail = readback(allow_read, check)
        if op == "update":
            detail["modifiedCount"] = int(reply["result"] == "updated")
        return detail


def _bind(settings, value):
    if value is None:
        return "NULL"
    name = "v" + str(len(settings))
    kind = {str: "String", bool: "UInt8", int: "Int64", float: "Float64"}[type(scalar(value))]
    if isinstance(value, str):
        value = value.replace("\\", "\\\\").replace("\n", "\\n").replace("\t", "\\t").replace("\r", "\\r")
    settings["param_" + name] = int(value) if type(value) is bool else value
    return "{" + name + ":" + kind + "}"


def clickhouse_where(settings, args):
    if "where" not in args:
        return ""
    return " WHERE " + " AND ".join(
        chr(96) + key + chr(96) + (" IS NULL" if value is None else " = " + _bind(settings, value))
        for key, value in fields(args["where"]).items())


def _clickhouse(env, args, timeout):
    op, table = args["operation"], args["table"]
    settings = dict(database=env["CH_DATABASE"], max_execution_time=timeout, wait_end_of_query=1, mutations_sync=1)
    headers = {"Authorization": db._basic(env["CH_USER"], env["CH_PASSWORD"])}
    target = chr(96) + _identifier(table) + chr(96)

    def request(sql, *, write=False):
        return db._http(env, "CH_URL", "POST", "/?" + urlencode(settings), sql.encode(),
                        headers, timeout, empty_clickhouse=write)

    if op != "create_table":
        info = request("SELECT engine,sorting_key FROM system.tables WHERE database=currentDatabase() AND "
                       "name=" + _bind(settings, table) + " FORMAT JSON")["data"]
        if len(info) != 1 or info[0]["engine"] not in ("MergeTree", "ReplicatedMergeTree"):
            raise InputError("仅支持普通 MergeTree 表")
    if op == "insert":
        cols = ", ".join(chr(96) + key + chr(96) for key in args["values"])
        sql = f"INSERT INTO {target} ({cols}) FORMAT JSONEachRow\n" + _json(args["values"])
    elif op in ("update", "delete"):
        if {s.strip() for s in info[0]["sorting_key"].split(",")} != set(args["where"]):
            raise InputError("请提供完整的普通排序键")
        clause = clickhouse_where(settings, args)
        matches = request(f"SELECT 1 FROM {target}" + clause + " LIMIT 2 FORMAT JSON")["data"]
        if len(matches) != 1:
            raise InputError("排序键未匹配唯一记录")
        action = "DELETE"
        if op == "update":
            action = "UPDATE " + ", ".join(chr(96) + key + chr(96) + " = " + _bind(settings, val)
                                           for key, val in args["values"].items())
        sql = f"ALTER TABLE {target} {action}" + clause
    else:
        sql = ddl("clickhouse", target, args)
    request(sql, write=True)
    if op in ("update", "delete"):
        # The earlier SELECT and the mutation do not share a snapshot.
        return {"affectedRows": None, "notice": "变更已执行，排序键不保证唯一，实际影响行数未知。请核对结果，不要重复提交。"}


def execute(kind, env, args, timeout, *, allow_read=False):
    if kind == "clickhouse":
        return _clickhouse(env, args, timeout)
    return {"redis": _redis, "mongodb": _mongo, "elasticsearch": _elastic}[kind](
        env, args, timeout, allow_read=allow_read)
