"""Personal connection labels. They never confer access to a connector."""
from __future__ import annotations

import re
import unicodedata

COMPANY_KEY = "mcpCompanyTags"
_SENSITIVE = re.compile(
    r"password|token|secret|密码|密钥|令牌|^sk-|^gh[pousr]_|^akia[A-Z0-9]{16}|^ya29\.|^eyJ.{8,}\.", re.I)


def normalize(value) -> list[str]:
    if not isinstance(value, list) or len(value) > 64:
        raise ValueError("连接标签应为最多 10 项的数组")
    labels, seen = [], set()
    for raw in value:
        if (not isinstance(raw, str) or len(raw) > 128
                or any(unicodedata.category(ch).startswith("C") for ch in raw)
                or len(raw.encode("utf-16-le")) > 256):
            raise ValueError("连接标签必须是简短文字")
        label = " ".join(unicodedata.normalize("NFKC", raw).split())
        if (not 1 <= len(label) <= 24 or not label[0].isalnum() or not label[-1].isalnum()
                or any(not ch.isalnum() and ch not in " _.-" for ch in label)):
            raise ValueError("连接标签限 1–24 个字母、数字、空格、下划线、点或短横线，首尾须为字母或数字")
        if _SENSITIVE.search(label):
            raise ValueError("连接标签不能包含凭据")
        key = label.lower()
        if key not in seen:
            labels.append(label)
            seen.add(key)
    if len(labels) > 10:
        raise ValueError("每个连接最多 10 个标签")
    return labels


def company_view(client, rows):
    """Overlay device-private labels without mutating the administrator's catalog."""
    cfg = getattr(client, "config", None) or {}
    prefs = cfg.get(COMPANY_KEY)
    if (not isinstance(prefs, dict) or not getattr(client, "user_ref", None)
            or prefs.get("owner") != client.user_ref or prefs.get("device") != client.id
            or not isinstance(prefs.get("entries"), dict)):
        prefs = {}
    result = []
    for row in rows:
        entry = prefs.get("entries", {}).get(row["id"])
        tags = []
        if isinstance(entry, dict) and entry.get("name") == row["name"]:
            try:
                tags = normalize(entry.get("tags"))
            except ValueError:
                pass
        result.append({**row, "tags": tags})
    return result


def store_company(client, rows):
    """Keep preferences bounded to existing IDs, even across catalog replacements."""
    entries = {row["id"]: {"name": row["name"], "tags": row["tags"]} for row in rows if row.get("tags")}
    config = dict(client.config or {})
    if entries:
        config[COMPANY_KEY] = {"owner": client.user_ref, "device": client.id, "entries": entries}
    else:
        config.pop(COMPANY_KEY, None)
    client.config = config


# Keep the service vocabulary and matching rules aligned with client/core/connector-tags.js.
_ALIASES = {
    "feishu": ("飞书", "feishu", "lark"), "wecom": ("企业微信", "wecom"),
    "dingtalk": ("钉钉", "dingtalk"), "postgres": ("postgresql", "postgres", "pg"),
    "mongodb": ("mongodb", "mongo"), "google-drive": ("google drive", "google-drive", "谷歌云盘", "谷歌硬盘", "谷歌云端硬盘"),
    "ga4": ("ga4", "google analytics"), "microsoft-teams": ("microsoft-teams", "microsoft teams", "teams"),
    **{key: (key,) for key in ("mysql", "redis", "sqlite", "elasticsearch", "clickhouse", "gmail", "outlook")},
}
_HASH = re.compile(r"(?<![a-z0-9_/=])#(?:\[([^\]\n]+)\]|([\w.-]+))")
_REFERENCE = re.compile(
    r"(?:^|[^a-z0-9_])(?:prs?|pull requests?|issues?|mrs?|merge requests?|工单|议题|合并请求|拉取请求)\s*:?\s*$")
_NEGATED = re.compile(r"不要用|别用|不用|排除|不要选|除了|不要使用|不使用|别选|do not use|don't use|except |exclude ")


class SelectionRequired(ValueError):
    """Withhold connector access until the user specifies a single permitted instance."""


def _fold(value):
    return unicodedata.normalize("NFKC", value).lower()


def _kind(row):
    name = _fold(row["name"])
    if name == "feishu" or name.startswith("feishu-"):
        return "feishu"
    template = row.get("templateKey", "").removeprefix("connector-")
    if not template and row.get("command") == "soduwork-connector" and row.get("args"):
        template = row["args"][0]
    return _fold(template) if template else re.sub(r" \([0-9]+\)$", "", name)


def _mentions(text, label):
    if not label or label not in text:
        return False
    left = r"(?<![a-z0-9_])" if re.match("[a-z0-9_]", label[0]) else ""
    right = r"(?![a-z0-9_])" if re.match("[a-z0-9_]", label[-1]) else ""
    return bool(re.search(left + re.escape(label) + right, text))


def _database_provider(row):
    """A generic database request must not match a user-chosen display name."""
    if (row.get("apiDefinition") or row.get("type") not in (None, "", "stdio")
            or row.get("command") not in (None, "", "soduwork-connector")):
        return None
    args = row.get("args") or []
    if not isinstance(args, list) or len(args) > 1:
        return None
    key = row.get("templateKey")
    if not key:
        return args[0] if args and row.get("command") == "soduwork-connector" else None
    if not key.startswith("connector-") or args and args != [key.removeprefix("connector-")]:
        return None
    return key.removeprefix("connector-")


def match(text: str, rows: list[dict]) -> dict | None:
    """Match against the visible catalog before intersecting with authorized instances."""
    if not text:
        return None
    text = _fold(text)
    explicit = set()
    reference_end = -1
    for hit in _HASH.finditer(text):
        bracketed, simple = hit.groups()
        if simple and re.match("[0-9]", simple):
            in_list = reference_end >= 0 and re.fullmatch(
                r"[\s,、&]*(?:and|or|和|及|与|或)?", text[reference_end:hit.start()].strip())
            if in_list or _REFERENCE.search(text[max(0, hit.start() - 48):hit.start()]):
                reference_end = hit.end()
                continue
        reference_end = -1
        explicit.add((bracketed or simple).removesuffix("."))
    prose = _HASH.sub(" ", text)
    candidates = [(_kind(row), row) for row in rows]
    # Keep absent providers in the vocabulary so an explicit service request
    # cannot fall through to a different service with the same label.
    from . import capability_catalog, connector_catalog
    aliases = dict(_ALIASES)
    databases = set()
    for template in capability_catalog.MCP_TEMPLATES:
        key = template.get("providerId") or template["key"]
        if connector_catalog.database_template(template):
            databases.add(key)
        aliases[key] = (*aliases.get(key, (key, key.replace("-", " "))), _fold(template["name"]))
    providers = {key for key in set(aliases).union(key for key, _ in candidates)
                 if any(_mentions(prose, alias) for alias in aliases.get(key, (key, key.replace("-", " "))))}
    database = not providers and ("数据库" in prose or _mentions(prose, "database"))
    if database:
        candidates = [(key, row) for key, row in candidates if _database_provider(row) in databases]
    pool = [(row, {_fold(label) for label in row.get("tags", [])})
            for key, row in candidates if not providers or key in providers]
    needed = explicit
    if not needed:
        found = {label for _, labels in pool for label in labels if _mentions(prose, label)}
        needed = {tag for tag in found if not any(tag != longer and tag in longer for longer in found)}
    if len(providers) > 1 and needed:
        raise SelectionRequired()
    choice = re.sub(r"^(?:请)?(?:使用|用|选择|选|use )\s*", "", prose.strip())
    named = []
    for row, labels in pool:
        label, key = _fold(row["name"]), _kind(row)
        if not label or label in aliases.get(key, ()):
            continue
        if label in (choice, prose.strip()) or (len(providers) == 1 and label != key and _mentions(prose, label)):
            named.append((row, labels))
    negative = _NEGATED.search(prose)
    if len(named) > 1 or (negative and (named or providers or database or needed)):
        raise SelectionRequired()
    if named and not explicit:
        return named[0][0]
    if not needed:
        if len(pool) > 1 and (len(providers) == 1 or database):
            raise SelectionRequired()
        return None
    hits = [row for row, labels in named or pool if needed <= labels]
    if len(hits) != 1 or negative:
        raise SelectionRequired()
    return hits[0]
