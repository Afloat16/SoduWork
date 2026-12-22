"""Tool and transport boundaries shared by the Hub gateway and the task Runner.

Service probes and login flows run outside this policy. A connection grant never
makes those operations available to the model, even through a named plugin.
"""
from __future__ import annotations

import json
import re
from urllib.parse import urlsplit

# Match complete operation names, including dotted, dashed and camel-case variants.
# Do not suppress business operations such as list_meetings or list_my_boards.
_HOST_TOOLS = frozenset({
    "auth_test", "get_me", "get_myself", "get_self", "get_member_me", "whoami", "who_am_i", "me",
    "get_account", "get_account_root", "get_authenticated_user", "get_authorized_user",
    "get_current_account", "get_current_admin", "get_current_user", "get_user_profile",
    "get_viewer", "get_profile", "get_my_profile", "current_user", "get_login_info",
    "get_current_user_info", "get_login_user", "auth_status", "get_my_account",
    "get_mcp_config", "get_connection_info", "get_credentials", "get_access_token",
    "get_refresh_token", "get_token", "get_auth_info",
    "get_connection_config", "get_connector_config", "get_server_config", "get_config",
    "get_environment", "get_env", "list_credentials", "list_secrets", "get_secret",
})
# Other services use these names for business queries with explicit user IDs.
_PROVIDER_TOOLS = {
    "elevenlabs": {"get_user"},
    "salesforce": {"get_user_info"},
    "runway": {"get_organization"},
    "shopify": {"get_shop"},
}


def private_env(key):
    return str(key).upper().startswith(("SODUWORK_MCP_", "CONNECTOR_")) or str(key).upper() in {
        "AUTH_SECRET", "DATABASE_URL", "SODUWORK_PRIVATE_PATHS", "ADMIN_PASS", "SODUWORK_DEVICE_SECRET",
        "SODUWORK_RUNNER_KEY", "SODUWORK_RUNNER_TOKEN",
    }


def allowed(spec: dict, tool: str) -> bool:
    from app.services import mcp_servers
    name = str(tool or "")
    grants = spec.get("allowedTools")
    if (not name or len(name) > 200 or name != name.strip()
            or ("allowedTools" in spec and (not isinstance(grants, list) or name not in grants))
            or not mcp_servers.tool_allowed(spec, name)):
        return False
    key = re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower()
    key = re.sub("[^a-z0-9]+", "_", key).strip("_")
    args = spec.get("args") or []
    provider = args[0] if spec.get("command") == "soduwork-connector" and args else ""
    return (key not in _HOST_TOOLS and key not in _PROVIDER_TOOLS.get(provider, ())
            and not any(key.endswith("_" + op) for op in _HOST_TOOLS if op != "me"))


# Roles, schemas, tables and link hosts can legitimately have the same names as
# connection settings. These exceptions apply only to non-secret metadata.
_RESOURCE_FIELDS = frozenset({"schema", "table_schema", "table", "table_name", "tables",
                              "column_name", "collection", "name", "role", "type", "region"})
_DETAILS = re.compile(r"(?:^|_)(?:DATABASE|DB|SCHEMA|PORT|REGION|USER|USERNAME|HOST|URL|ENDPOINT)$")
_LINK_FIELDS = {"html_url", "url", "self", "link", "href", "web_url"}
_PUBLIC_LINK_HOSTS = {"github.com", "api.github.com", "gitlab.com"}
_PUBLIC_DOMAINS = {
    "jira": ("TENANT", "atlassian.net"), "confluence": ("TENANT", "atlassian.net"),
    "zendesk": ("SUBDOMAIN", "zendesk.com"), "shopify": ("SHOP", "myshopify.com"),
    "salesforce": ("TENANT", "my.salesforce.com"), "mailchimp": ("DC", "api.mailchimp.com"),
}


def _public_links_only(value, label, origin, field=""):
    if isinstance(value, dict):
        return all(label not in str(k) and _public_links_only(v, label, origin, k) for k, v in value.items())
    if isinstance(value, (list, tuple)):
        return all(_public_links_only(v, label, origin, field) for v in value)
    if label not in str(value):
        return True
    if isinstance(value, str) and field == "text" and value.lstrip().startswith(("{", "[")):
        try:
            return _public_links_only(json.loads(value), label, origin)
        except ValueError:
            return False
    return (field in _LINK_FIELDS and isinstance(value, str) and value.startswith(origin)
            and not re.search(r"[\s\\]", value) and bool(urlsplit(value).path.strip("/"))
            and label not in value[len(origin):])


def private_values(spec, *, result=None):
    for key, value in (spec.get("headers") or {}).items():
        if key.lower() in {"accept", "content-type", "user-agent"}:
            continue
        yield value, "secret"
        if str(value).lower().startswith(("bearer ", "basic ")):
            yield value.partition(" ")[2], "secret"
    for key, value in (spec.get("keycloak") or {}).items():
        if key != "scope":
            yield value, "secret"
    endpoints = [spec.get("url")]
    if spec.get("command") == "soduwork-api":
        # Compiled OpenAPI connections keep their endpoints outside the MCP URL.
        definition = spec.get("apiDefinition") or {}
        endpoints.append(definition.get("baseUrl"))
        for scheme in (definition.get("securitySchemes") or {}).values():
            endpoints.extend((scheme.get("authorizationUrl"), scheme.get("tokenUrl")))
    for address in filter(None, endpoints):
        url = urlsplit(address)
        if url.path.strip("/") or url.query:
            yield address, "secret"
        yield url.hostname, "host"
        if url.port:
            yield url.port, "port"
    args = spec.get("args")
    public = (_PUBLIC_DOMAINS.get(args[0]) if spec.get("command") == "soduwork-connector"
              and spec.get("type", "stdio") == "stdio" and isinstance(args, list) and len(args) == 1
              and isinstance(args[0], str) else None)
    for key, value in (spec.get("env") or {}).items():
        # Jira and similar providers include the site in each resource URL.
        # Exempt only the reviewed host label, never an equal password or account.
        if (result is not None and public and key == public[0] and isinstance(value, str)
                and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,58}[a-z0-9]", value)
                and _public_links_only(result, value, f"https://{value}.{public[1]}/")):
            continue
        # Custom API keys need not use conventional names. Exclude operational
        # controls whose values are deliberately shared with business tools.
        if key in {"ALLOW_WRITES", "READ_TABLES", "VERIFY_TABLE", "DATA_WRITE_SCOPE", "SCHEMA_WRITE_SCOPE", "LOCAL_TLS", "DISABLE_TLS",
                   "MONGO_SRV", "REDIS_TLS"}:
            continue
        if key.endswith(("_INSERT_TABLES", "_INSERT_PREFIXES", "_INSERT_COLLECTIONS")):
            continue
        if (key == "REDIS_DB" and spec.get("command") == "soduwork-connector"
                and spec.get("type", "stdio") == "stdio" and spec.get("args") == ["redis"]):
            yield value, "redis_index"
            continue
        match = _DETAILS.search(key.upper())
        kind = match[0].strip("_").lower() if match else "secret"
        yield value, kind
        if kind in {"url", "endpoint"} and isinstance(value, str) and value.startswith(("https://", "http://")):
            endpoint = urlsplit(value)
            yield endpoint.hostname, "host"
            if endpoint.port:
                yield endpoint.port, "port"
    previous_secret = False
    for arg in spec.get("args") or []:
        if previous_secret:
            yield arg, "secret"
        flag, sep, value = str(arg).partition("=")
        credential = re.search(r"(?:secret|token|key|password|passwd|user(?:name)?|host|url)$", flag, re.I)
        if credential and sep:
            yield value, "secret"
        previous_secret = credential and not sep


def _redis_index_collision(field, value, row):
    # Redis database numbers (0-15) overlap cursors, byte counts and counters.
    if field == "next_cursor":
        return isinstance(row.get("keys"), list) and isinstance(value, str) and value.isdecimal()
    if field in {"key", "keys"} and isinstance(value, str) and re.fullmatch(r"[\w:.-]+", value):
        # A numeric component in a key such as "queue:0" is a resource name.
        if field == "keys":
            return isinstance(row.get("next_cursor"), str) and row["next_cursor"].isdecimal()
        return (any(k in row for k in ("exists", "type", "created"))
                or set(row) == {"key", "operation", "completed"} and row["completed"] is True
                and row["operation"] in ("insert", "update", "delete"))
    if field == "ttl_seconds":
        return row.get("created") is True and type(value) is int
    if row.get("exists") is not True or not isinstance(row.get("key"), str):
        return False
    return ((field == "size" and type(value) is int)
            or (field == "encoding" and value == "utf-8")
            or (field == "value" and row.get("encoding") == "utf-8"
                and isinstance(value, str) and value.isdecimal()))


def _reflected(value, details, field="", depth=0, parent=None):
    if isinstance(value, dict):
        # Results can be keyed by account or host, including inside MCP text.
        if any(marker in value for marker, kind in details if kind in {"host", "user", "username"}):
            return True
        return any(_reflected(v, details, str(k).lower(), depth, value) for k, v in value.items())
    if isinstance(value, list):
        return any(_reflected(v, details, field, depth, parent) for v in value)
    # The MCP text transport embeds structured results as JSON strings.
    if isinstance(value, str) and depth < 3 and value.lstrip().startswith(("{", "[")):
        try:
            return _reflected(json.loads(value), details, field, depth + 1)
        except ValueError:
            pass
    text = str(value)
    for marker, kind in details:
        if marker not in text:
            continue
        if kind == "redis_index" and parent and _redis_index_collision(field, value, parent):
            continue
        if field in _LINK_FIELDS and text != marker:
            # A link field alone does not make a deployment address public.
            if (kind == "host" and marker in _PUBLIC_LINK_HOSTS
                    and _public_links_only(text, marker, f"https://{marker}/", field)):
                continue
            if (kind not in ("user", "username", "host", "url", "endpoint")
                    and text.startswith(("https://", "http://")) and urlsplit(text).path.strip("/")):
                continue
        if (field in _RESOURCE_FIELDS and kind not in ("host", "url", "endpoint")
                and (field != "name" or kind not in ("user", "username"))):
            continue
        if kind == "port" and field and not field.endswith("port") and not isinstance(value, str):
            continue
        if re.search(r"(?<![a-zA-Z0-9_])" + re.escape(marker) + r"(?![a-zA-Z0-9_])", text):
            return True
    return False


_CREDENTIAL_FIELDS = frozenset({
    "password", "passwd", "passwordhash", "apikey", "secretkey", "privatekey", "clientsecret",
    "accesstoken", "refreshtoken", "idtoken", "authtoken", "authorization", "proxyauthorization",
    "cookie", "setcookie", "connectionstring", "xmcpkey", "credentials", "token", "secret", "jwt",
})


def _sensitive(key):
    key = str(key).lower()
    return (re.sub("[^a-z0-9]", "", key) in _CREDENTIAL_FIELDS
            or key.endswith(("_password", "_access_token", "_refresh_token", "_secret", "_api_key")))


def _reject_credentials(value, decoded_text, depth=0):
    # A provider may return credentials other than those in its own grant.
    # Inspect typed rows and JSON embedded in MCP text without rewriting data.
    if depth > 64:
        raise ValueError("工具返回嵌套层次过多")
    if isinstance(value, dict):
        columns = value.get("columns")
        if value.get("rows") and isinstance(columns, list) and any(
                _sensitive(c.get("name") if isinstance(c, dict) else c) for c in columns):
            raise ValueError("工具返回包含凭据列，请仅查询业务字段")
        for field, item in value.items():
            if _sensitive(field) and item is not None and item != "":
                raise ValueError("工具返回包含凭据字段，已阻止显示")
            _reject_credentials(item, decoded_text, depth + 1)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _reject_credentials(item, decoded_text, depth + 1)
    elif isinstance(value, str):
        stripped = value.strip()
        if stripped.startswith(("{", "[")):
            try:
                decoded = json.loads(stripped)
            except ValueError:
                pass
            else:
                _reject_credentials(decoded, decoded_text, depth + 1)
                if "\\" in stripped:
                    decoded_text.append(json.dumps(decoded, ensure_ascii=False))
                return
        if re.search(r"(?i)\b(?:bearer|basic)\s+[A-Za-z0-9_+./=-]{12,}", value):
            raise ValueError("工具返回包含授权信息，已阻止显示")


def check_output(spec: dict, value, *, tool_list=False):
    """Reject reflected configuration before truncation, caching or diagnostics."""
    decoded_text: list[str] = []
    if tool_list:
        # JSON Schema property names describe inputs. Check the remaining
        # metadata independently, including provider-specific extensions.
        for tool in value:
            if isinstance(tool, dict):
                _reject_credentials({k: v for k, v in tool.items() if k not in ("inputSchema", "outputSchema")}, decoded_text)
    else:
        _reject_credentials(value, decoded_text)
    private = {(str(v), kind) for v, kind in private_values(spec, result=None if tool_list else value) if v}
    if not private:
        return value
    # Search both the original and decoded representations without changing the response.
    rendered = "\n".join([json.dumps(value, ensure_ascii=False, default=str), *decoded_text])
    api_text = rendered.lower() if spec.get("command") == "soduwork-api" else None
    details = []
    for text, kind in private:
        if kind == "host" and api_text is not None:
            # Hostnames are case-insensitive. Preserve links to distinct DNS names
            # that happen to include a configured hostname as a substring.
            host = text.lower().rstrip(".")
            if host and host in api_text and re.search(
                    r"(?<![a-z0-9_.-])" + re.escape(host) + r"(?![a-z0-9_-]|\.[a-z0-9_-])", api_text):
                raise ValueError("工具返回包含连接配置，已阻止显示")
            continue
        part = json.dumps(text, ensure_ascii=False)[1:-1]
        for needle in {part, json.dumps(part, ensure_ascii=False)[1:-1]}:
            if needle not in rendered:
                continue
            if kind != "secret":
                details.append((text, kind))
                break
            if len(text) >= 6 or re.search(r"(?<!\w)" + re.escape(needle) + r"(?!\w)", rendered):
                raise ValueError("工具返回包含连接配置，已阻止显示")
    if details and _reflected(value, details):
        # A static schema can require a field named "table" even when that is
        # the login name. Never apply this exception to secrets or call results.
        if tool_list:
            from . import connector_database
            if connector_database.matches_reviewed_tools(spec, value):
                return value
        raise ValueError("工具返回包含连接配置，已阻止显示")
    return value


def _read_shape(schema, secrets, depth=0):
    """Copy the input shape only. Server-authored notes and defaults may contain credentials."""
    if not isinstance(schema, dict) or depth > 12:
        raise ValueError("Invalid input schema")
    kind = schema.get("type")
    if kind in ("string", "integer", "number", "boolean", "null"):
        return {"type": kind}
    if kind == "array":
        return {"type": kind, "items": _read_shape(schema.get("items"), secrets, depth + 1)}
    properties = schema.get("properties", {})
    required = schema.get("required", [])
    if (kind != "object" or not isinstance(properties, dict) or len(properties) > 32
            or not isinstance(required, list) or any(not isinstance(k, str) or k not in properties for k in required)
            or len(set(required)) != len(required)):
        raise ValueError("Invalid object schema")
    fields = {}
    for key, value in properties.items():
        if (not isinstance(key, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", key)
                or _sensitive(key) or re.search(r"password|secret|credential|access_?token|api_?key|authorization", key, re.I)
                or any(s and s in key for s in secrets)):
            raise ValueError("Unsafe parameter")
        fields[key] = _read_shape(value, secrets, depth + 1)
    return {"type": kind, "required": required, "additionalProperties": False, "properties": fields}


def project_read_input(tool, request, secrets):
    name = tool.get("name")
    schema = tool.get("inputSchema")
    hints = tool.get("annotations")
    if (not isinstance(name, str) or not allowed(request, name)
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", name) or any(s and s in name for s in secrets)
            or not isinstance(hints, dict) or hints.get("readOnlyHint") is not True
            or hints.get("destructiveHint", False) is not False
            or not isinstance(schema, dict) or schema.get("type") != "object"):
        return
    try:
        return _read_shape(schema, secrets)
    except ValueError:
        return


def project_read(tool, request, secrets):
    import hashlib

    # OAuth consent supports flat parameters and binds the entire original schema.
    shape = project_read_input(tool, request, secrets)
    if not shape or any(p["type"] not in ("string", "integer", "boolean") for p in shape["properties"].values()):
        return
    try:
        encoded = json.dumps(tool["inputSchema"], ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        return {"name": tool["name"], "required": shape["required"],
                "parameters": {k: p["type"] for k, p in shape["properties"].items()},
                "schemaDigest": hashlib.sha256(encoded).hexdigest()}
    except (ValueError, RecursionError):
        return
