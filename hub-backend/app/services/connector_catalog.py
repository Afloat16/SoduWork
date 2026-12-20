"""Reviewed commercial connector definitions shared with the bundled MCP bridge."""
from __future__ import annotations

import json
import logging
import re
from functools import lru_cache
from pathlib import Path

COMMAND = "soduwork-connector"
# Only these bundled databases predate setup declarations. New adapters must declare their kind.
_LEGACY_DATABASES = frozenset({"postgres", "mysql", "mongodb", "redis", "sqlite", "clickhouse", "elasticsearch"})
log = logging.getLogger(__name__)


def checked_setup(provider: dict) -> dict | None:
    """Enforce a single database classification for the catalog and Runner."""
    setup = provider.get("setup")
    if "setup" in provider:
        if not isinstance(setup, dict) or setup.get("kind") not in ("database", "service"):
            raise ValueError("连接器配置声明无效")
        version = setup.get("schemaVersion", 1)
        if type(version) is not int or version != 1:
            raise ValueError("连接器配置版本不受支持")
    database = provider.get("category") == "数据库"
    legacy = isinstance(provider.get("id"), str) and provider["id"] in _LEGACY_DATABASES
    if (database != (setup["kind"] == "database" if setup else legacy)
            or legacy and not database
            or database and provider.get("runtimeKind") != provider.get("id")):
        raise ValueError("数据库连接器声明不一致")
    # Older desktop clients reject unknown keys. An omitted version also means v1.
    return {key: value for key, value in setup.items() if key != "schemaVersion"} if setup else None


def connection_fields(provider: dict) -> list[dict]:
    fields = provider.get("fields", [])
    if any(not tool.get("readOnly") for tool in provider.get("tools", [])) and not any(
            field["key"] == "ALLOW_WRITES" for field in fields):
        return [*fields, {"key": "ALLOW_WRITES", "label": "允许写入操作", "type": "boolean",
                          "secret": False, "required": False, "default": "false", "pattern": "^(true|false)$"}]
    return fields


def load_provider(path: Path) -> dict:
    """Validate one bundled definition at both the catalog and Runner boundaries."""
    try:
        provider = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        raise ValueError("内置连接器定义不可用") from None
    if (not isinstance(provider, dict) or type(provider.get("schemaVersion")) is not int
            or provider["schemaVersion"] != 1 or provider.get("id") != path.stem
            or not re.fullmatch(r"[a-z][a-z0-9-]{1,60}", path.stem)
            or not all(isinstance(provider.get(k), str) for k in ("name", "description"))):
        raise ValueError("内置连接器定义无效")
    setup = checked_setup(provider)
    if setup:
        provider["setup"] = setup
    for group, name, pattern in (("fields", "key", r"[A-Z][A-Z0-9_]{0,63}"),
                                 ("tools", "name", r"[A-Za-z0-9._-]{1,128}")):
        entries = provider.get(group)
        if not isinstance(entries, list) or not entries:
            raise ValueError("内置连接器字段或工具缺失")
        seen = set()
        for entry in entries:
            key = entry.get(name) if isinstance(entry, dict) else None
            if not isinstance(key, str) or not re.fullmatch(pattern, key) or key in seen:
                raise ValueError("内置连接器字段或工具名无效")
            seen.add(key)
    for field in provider["fields"]:
        if not isinstance(field.get("label"), str):
            raise ValueError("内置连接器字段无效")
        if "pattern" in field:
            try:
                re.compile(field["pattern"])
            except (TypeError, re.error, OverflowError, RecursionError):
                raise ValueError("内置连接器字段格式无效") from None
    for tool in provider["tools"]:
        if not isinstance(tool.get("readOnly"), bool) or not isinstance(tool.get("description"), str):
            raise ValueError("内置连接器工具无效")
        if provider.get("category") == "数据库":
            schema = tool.get("inputSchema")
            if (not isinstance(schema, dict) or schema.get("type") != "object"
                    or not isinstance(schema.get("properties"), dict)
                    or not isinstance(schema.get("required", []), list)
                    or any(not isinstance(k, str) or k not in schema["properties"] for k in schema.get("required", []))
                    or any(not isinstance(rule, dict) or rule.get("type") not in (
                        "boolean", "integer", "string", "object", "array") for rule in schema["properties"].values())):
                raise ValueError("数据库连接器工具参数定义无效")
    return provider


@lru_cache(maxsize=1)
def templates() -> tuple[dict, ...]:
    from .skills import bundled_root
    root = Path(bundled_root()) / "mcp-tools" / "connectors" / "providers"
    rows = []
    for file in sorted(root.glob("*.json")):
        try:
            value = load_provider(file)
            docs = list(dict.fromkeys([*value.get("authDocs", []), *value.get("officialDocs", [])]))
        except (TypeError, ValueError):
            # A broken provider must not prevent the Hub from serving unrelated accounts.
            log.warning("Skipping invalid connector definition %s", file.name)
            continue
        key = value["id"]
        fields, tools = connection_fields(value), value["tools"]
        setup = value.get("setup")
        rows.append({
            "key": "connector-" + key, "providerId": key, "kind": "mcp",
            "name": value["name"], "description": value["description"],
            "category": value.get("category", "其他"), "source": "SoduWork 连接器",
            "trust": "reviewed", "configurable": True,
            "risk": "write" if any(not t.get("readOnly") for t in tools) else "read",
            "permissions": ["仅调用所列平台工具", "凭据只用于当前账号连接"],
            "requires": ["平台账号授权", "本机 Runner 在线"],
            "officialDocs": docs,
            "limitations": value.get("limitations", []),
            "connectionFields": fields,
            **({"setup": setup} if setup else {}),
            "tools": [{k: t[k] for k in ("name", "description", "readOnly")} for t in tools],
            "template": {"name": value["name"], "type": "stdio", "command": COMMAND,
                         "args": [key], "env": {f["key"]: "" for f in fields},
                         "enabled": False, "description": value["description"]},
        })
    return tuple(rows)


def configurable(template: dict | None) -> bool:
    return bool(template and template.get("configurable") and
                template.get("template", {}).get("command") == COMMAND)


def database_template(template: dict) -> bool:
    """Classify only reviewed templates, including bundled definitions from older Hubs."""
    key = template.get("providerId")
    if not key or template.get("trust") != "reviewed":
        return False
    if "setup" in template:
        setup = template["setup"]
        return isinstance(setup, dict) and setup.get("kind") == "database"
    return key in _LEGACY_DATABASES and template.get("category") == "数据库"


def restore_database_options(template: dict, env: dict, previous: dict) -> None:
    """Preserve restrictions skipped by older editors while allowing explicit changes."""
    if not database_template(template):
        return
    for key in ("VERIFY_TABLE", "READ_TABLES"):
        if key not in env and previous.get(key):
            env[key] = previous[key]
    host = template.get("setup", {}).get("host")
    if (isinstance(host, str) and env.get(host) == previous.get(host) and "LOCAL_TLS" not in env
            and previous.get("LOCAL_TLS") == "true" and env.get("DISABLE_TLS") != "true"):
        env["LOCAL_TLS"] = "true"


def validate_tls_flags(values: dict) -> None:
    if values.get("LOCAL_TLS") == "true" and values.get("DISABLE_TLS") == "true":
        raise ValueError("不能同时开启本机 TLS 和关闭 TLS")


def configuration(template: dict, raw: dict) -> dict:
    """Only reviewed fields. Never inherit NODE_OPTIONS, PATH, or host secrets."""
    fields = {f["key"]: f for f in template.get("connectionFields", [])}
    if not isinstance(raw, dict) or set(raw) - set(fields):
        raise ValueError("连接器配置包含未声明字段")
    result = {}
    for key, field in fields.items():
        value = str(raw.get(key, field.get("default", "")))
        # Older Runners reject unknown fields, even when the value is empty.
        if key in {"VERIFY_TABLE", "READ_TABLES", "DATA_WRITE_SCOPE", "SCHEMA_WRITE_SCOPE"} and not value:
            continue
        if (key == "ALLOW_WRITES" and value in {"", "false"}
                and template.get("providerId") in {"clickhouse", "elasticsearch"}):
            continue
        if key == "LOCAL_TLS" and value in {"", "false"}:
            continue
        if len(value) > 16384 or re.search(r"[\x00-\x1f\x7f]", value):
            raise ValueError("连接器字段格式不正确：" + field["label"])
        if value and field.get("pattern") and not re.fullmatch(field["pattern"], value):
            raise ValueError("连接器字段格式不正确：" + field["label"])
        result[key] = value
    validate_tls_flags(result)
    return result
