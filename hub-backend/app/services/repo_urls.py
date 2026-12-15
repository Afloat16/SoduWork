"""Validation helpers for repository remotes accepted by execution workers."""
from __future__ import annotations

import hashlib
import os
import re
from typing import TypeGuard
from urllib.parse import urlsplit, urlunsplit

_SCP_REMOTE = re.compile(r"^[^@\s/:]+@[^\s/:]+:[^\s]+$")
_HTTP_SCHEMES = {"http", "https", "ssh", "git"}


def valid_commit_oid(value: object) -> TypeGuard[str]:
    """Approvals name complete Git object IDs (SHA-1 or SHA-256)."""
    return isinstance(value, str) and bool(re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", value, re.I))


def remote_fingerprint(value: str) -> str:
    """Identify a repository across HTTP and SSH clone URLs without persisting credentials."""
    remote = str(value or "").strip()
    if _SCP_REMOTE.fullmatch(remote):
        host, path = remote.split("@", 1)[1].split(":", 1)
        identity = host.lower() + "/" + path.strip("/").removesuffix(".git")
    else:
        parts = urlsplit(remote)
        if parts.scheme.lower() in _HTTP_SCHEMES and parts.hostname:
            port = parts.port
            defaults = {"http": 80, "https": 443, "ssh": 22, "git": 9418}
            host = parts.hostname.lower()
            if port and port != defaults.get(parts.scheme.lower()):
                host += f":{port}"
            identity = host + "/" + parts.path.strip("/").removesuffix(".git")
        else:
            identity = os.path.normcase(os.path.realpath(remote))
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()


def validate_git_url(value) -> str:
    """Return a normalized remote URL or raise ``ValueError`` for local/script URLs."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("gitUrl 必须是字符串")
    remote = value.strip()
    if not remote:
        return ""
    if _SCP_REMOTE.fullmatch(remote):
        if len(remote) > 512:
            raise ValueError("gitUrl 长度不能超过 512 个字符")
        return remote
    parsed = urlsplit(remote)
    scheme = parsed.scheme.lower()
    if scheme not in _HTTP_SCHEMES or not parsed.netloc:
        raise ValueError("gitUrl 只允许 http(s)、ssh 或 git 远程地址")
    if parsed.password or (parsed.username and not (scheme == "ssh" and parsed.username == "git")):
        raise ValueError("gitUrl 不允许携带账号或密码")
    if any(char.isspace() for char in remote):
        raise ValueError("gitUrl 不能包含空白字符")
    if len(remote) > 512:
        raise ValueError("gitUrl 长度不能超过 512 个字符")
    return remote


def git_probe_url(value: str) -> str:
    """Return a credential-free remote for device selection, including legacy stored URLs."""
    remote = (value or "").strip()
    if not remote or len(remote) > 512 or any(ord(c) < 32 or c.isspace() for c in remote) or "\\" in remote:
        return ""
    # SCP-form SSH uses a login name for routing, not HTTP userinfo.
    if _SCP_REMOTE.fullmatch(remote):
        if "?" in remote or "#" in remote or remote.startswith("-"):
            return ""
        return remote
    try:
        parts = urlsplit(remote)
        if parts.scheme not in _HTTP_SCHEMES or not parts.hostname:
            return ""
        host = parts.hostname
        if any(c in host for c in "%@/"):
            return ""
        if ":" in host:
            host = f"[{host}]"
        if parts.port is not None:
            host += f":{parts.port}"
        if parts.scheme == "ssh" and parts.username == "git":
            host = "git@" + host
        # Query strings and fragments of historical remotes may also contain credentials.
        return validate_git_url(urlunsplit((parts.scheme, host, parts.path, "", "")))
    except ValueError:
        return ""
