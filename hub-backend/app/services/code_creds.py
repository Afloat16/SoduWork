"""Public module behavior and service contracts."""
from __future__ import annotations

import hashlib
import logging
import os
import re
import signal
import subprocess
import tempfile
import uuid
from urllib.parse import urlsplit

from .repo_urls import git_probe_url, validate_git_url

log = logging.getLogger("uvicorn.error")

_WIN = os.name == "nt"
_TIMEOUT = 40
_ACL_TIMEOUT = 10


class KeyFileError(RuntimeError):
    """The requested SSH identity could not be prepared safely."""


_KEY_FILE_ERROR = "无法安全准备 SSH 私钥文件，请检查当前系统账号的文件权限后重试。"

# Secret fields must never be returned in plaintext.
SECRETS = ("token", "key", "gerrit_token")



CORE_FIELDS = ("name", "email", "user", "token", "key")
FIELDS = (*CORE_FIELDS, "gerrit_user", "gerrit_token")


def _store_dir() -> str:
    """Store SSH keys under LOCALAPPDATA to avoid home-directory rename restrictions and
    transparent encryption of private-key files.
    """
    from .local_base import _data_root
    d = os.path.join(_data_root(), "git-keys")
    os.makedirs(d, exist_ok=True)
    return d


# Credential persistence and retrieval.
def api_view(client) -> dict:
    """Return masked credential status, including presence, length, and type only."""
    g = dict(getattr(client, "git_creds", None) or {})
    tok = str(g.get("token") or "")
    key = str(g.get("key") or "")
    gerrit_tok = str(g.get("gerrit_token") or "")
    return {
        "name": str(g.get("name") or ""),
        "email": str(g.get("email") or ""),
        "user": str(g.get("user") or ""),
        "tokenSet": bool(tok), "tokenLen": len(tok),
        "keySet": bool(key), "keyType": _key_type(key), "keyFp": _key_fp(key),
        # Gerrit uses its own HTTP credentials, distinct from GitLab tokens.
        # Repository synchronization, refs/for pushes, and review votes use that independently configured account.
        "gerritUser": str(g.get("gerrit_user") or ""),
        "gerritTokenSet": bool(gerrit_tok), "gerritTokenLen": len(gerrit_tok),
        **_readiness(g),
    }


def _key_type(key: str) -> str:
    m = re.search(r"BEGIN (?:(RSA|DSA|EC|OPENSSH) )?PRIVATE KEY", key or "")
    if not m:
        return ""
    return (m.group(1) or "PKCS8").upper()


def _key_fp(key: str) -> str:
    """Return a short content digest for recognizing a pasted key. This is not an SSH public-key
    fingerprint and must be labeled accordingly.
    """
    k = (key or "").strip()
    return hashlib.sha256(k.encode("utf-8")).hexdigest()[:12] if k else ""


def _readiness(g: dict) -> dict:
    """Report commit identity and authentication readiness separately; a configured name does not
    prove push access.
    """
    ident = bool(str(g.get("name") or "").strip() and str(g.get("email") or "").strip())
    has_tok = bool(str(g.get("token") or "").strip())
    has_key = bool(str(g.get("key") or "").strip())
    push_ready = has_tok or has_key
    why = []
    if not ident:
        why.append("还没填提交人姓名和邮箱——不填的话代码库里这行改动是谁做的就看不出来")
    if not push_ready:
        why.append("还没配推送凭据（GitLab 的令牌或 SSH 私钥，配一种就行）")
    return {
        "identityReady": ident,
        "pushReady": push_ready,
        "ready": ident and push_ready,
        # Avoid repeating the configured-state heading in the status description.
        "why": "；".join(why) or "这台 SoduWork 派出去的代码活，都会用这个身份提交、用这套凭据推。",
    }


def save(client, body: dict) -> str | None:
    """Save supplied fields only. Omitted token/key fields remain unchanged; explicit null deletes
    them. Return an error message or None on success.
    """
    cur = dict(getattr(client, "git_creds", None) or {})
    b = body or {}
    for f in ("name", "email", "user", "gerrit_user"):
        if f in b:
            cur[f] = str(b.get(f) or "").strip()[:120]
    email = cur.get("email") or ""
    if email and not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        return "邮箱格式不对（git 会把它原样写进每一条提交里）"
    for f in SECRETS:
        if f not in b:
            continue                       # Omitted fields remain unchanged.
        v = b.get(f)
        if v is None or str(v).strip() == "":
            cur.pop(f, None)               # Explicitly remove the secret.
            continue
        val = str(v).strip() if f in ("token", "gerrit_token") else str(v)
        if f in ("token", "gerrit_token"):
            if len(val) < 8:
                return "令牌太短（至少 8 个字符），请检查是否复制完整"
        if f == "key":
            val = _normalize_key(val)
            if not _key_type(val):
                # Use plain text because this message is displayed without Markdown rendering.
                return ("这不像一把私钥（认不出 BEGIN … PRIVATE KEY 那一行）。"
                        "要贴的是私钥全文，不是 .pub 公钥。")
            if "ENCRYPTED" in val[:400]:
                return ("这把私钥带口令。AI 是在没有终端的后台进程里跑的，输不了口令——"
                        "请改用不带口令的密钥（部署密钥最合适），或者改配 HTTPS 的 token。")
        cur[f] = val[:8000]
    client.git_creds = cur
    return None


def _normalize_key(k: str) -> str:
    """Ensure a private key ends with a newline so SSH can parse pasted content."""
    k = (k or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    return k + "\n" if k else ""


def resolve(client) -> dict:
    """Resolve plaintext credentials only when preparing execution."""
    g = dict(getattr(client, "git_creds", None) or {})
    if not g:
        return {}
    return {k: g.get(k, "") for k in CORE_FIELDS}


def for_repo(client, repo_url: str) -> dict:
    """Bind the execution payload to the Hub-selected repository before dispatch."""
    git = resolve(client)
    if git.get("token"):
        git["httpsHost"] = https_host(repo_url)
        if not git["httpsHost"]:
            git["token"] = ""
    return git


def probe_fingerprint(client) -> str:
    """Return a non-reversible identity for the exact credentials used by a probe."""
    g = dict(getattr(client, "git_creds", None) or {})
    material = "\0".join(
        f"{field}={str(g.get(field) or '')}" for field in FIELDS
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()




# Git subprocess environment.
def _helper_script() -> str:
    """Git asks the helper again for each authentication target."""
    return (
        '!f(){ [ "$1" = get ] || return 0; protocol=; host=; '
        'while IFS= read -r field && [ -n "$field" ]; do case "$field" in '
        'protocol=*) protocol=${field#protocol=};; host=*) host=${field#host=};; esac; done; '
        '[ "$protocol" = https ] && [ -n "$host" ] && [ -n "$SODUWORK_GIT_ALLOWED_HOSTS" ] || return 0; '
        'host=$(printf "%s" "$host" | tr "A-Z" "a-z"); '
        '[ "${host%:443}" = "$SODUWORK_GIT_ALLOWED_HOSTS" ] || return 0; '
        'printf "username=%s\\npassword=%s\\n" "$SODUWORK_GIT_USER" "$SODUWORK_GIT_TOKEN"; }; f'
    )


def https_host(url: str) -> str:
    """Return the single HTTPS authority, including any non-default port."""
    if not url or any(c.isspace() or ord(c) < 32 or c == "\\" for c in url):
        return ""
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.password is not None:
            return ""
        host = parsed.hostname
        if not re.fullmatch(r"[a-z0-9._:-]+", host, re.ASCII):
            return ""
        if ":" in host:
            host = f"[{host}]"
        port = parsed.port
        return host if port in (None, 443) else f"{host}:{port}"
    except ValueError:
        return ""


def _https_operation(git: dict, url: str = "") -> bool:
    """An explicit URL takes precedence over the Hub's no-URL origin binding."""
    bound_host = str(git.get("httpsHost") or "")
    return bool(https_host(url)) if url else bool(
        bound_host and https_host("https://" + bound_host) == bound_host)


def uses_ssh_key(git: dict, *, url: str = "") -> bool:
    """Whether env_for prepares the supplied SSH identity for this operation."""
    return bool(git.get("key")) and not _https_operation(git, url)


def env_for(env: dict, git: dict, *, ref: str = "", url: str = "") -> dict:
    """Inject resolved Git identity and credentials into env in place. Empty credentials preserve
    executor defaults.
    """
    if not git:
        return env
    name = str(git.get("name") or "").strip()
    email = str(git.get("email") or "").strip()
    token = str(git.get("token") or "").strip()
    key = str(git.get("key") or "")

    # Always disable terminal prompting to prevent unattended Git commands from waiting for input.
    env["GIT_TERMINAL_PROMPT"] = "0"

    pairs: list[tuple[str, str]] = []
    if name and email:
        pairs += [("user.name", name), ("user.email", email)]
        # Set author and committer environment variables to override repository-local identity settings.
        env["GIT_AUTHOR_NAME"] = env["GIT_COMMITTER_NAME"] = name
        env["GIT_AUTHOR_EMAIL"] = env["GIT_COMMITTER_EMAIL"] = email
    if token or "httpsHost" in git:
        requested = https_host(url)
        allowed = git.get("httpsHost", "")
        if url and requested != allowed:
            allowed = ""
        env["SODUWORK_GIT_USER"] = str(git.get("user") or name or "git")
        env["SODUWORK_GIT_TOKEN"] = token if allowed else ""
        env["SODUWORK_GIT_ALLOWED_HOSTS"] = allowed
        # The empty credential.helper entry must precede the custom helper.
        # It clears inherited helpers such as Git Credential Manager.
        # Otherwise interactive credential handling can stall an unattended command.
        pairs += [("credential.helper", ""), ("credential.helper", _helper_script())]
    # An HTTPS operation never consumes the SSH identity. Some execution paths
    # pass only the Hub's origin binding, so honor that when no URL is supplied.
    # A supplied SSH/unknown URL takes precedence; a token alone proves nothing.
    if _https_operation(git, url):
        # An old remote or insteadOf rule must not switch this execution to a
        # default SSH identity. Append to Git's higher-priority parameters while
        # preserving existing restrictions and the credential config below.
        inherited = str(env.get("GIT_CONFIG_PARAMETERS") or "")
        env["GIT_CONFIG_PARAMETERS"] = (inherited + " 'protocol.ssh.allow=never'").strip()
        if "GIT_ALLOW_PROTOCOL" in env:
            # This whitelist overrides config. Only narrow it; an empty list
            # must remain empty rather than restoring Git's default protocols.
            env["GIT_ALLOW_PROTOCOL"] = ":".join(
                value for value in env["GIT_ALLOW_PROTOCOL"].split(":") if value != "ssh")
    if uses_ssh_key(git, url=url):
        # Name private-key files by a short content digest so identical keys share a stored file.
        # This avoids rewriting keys for every dispatch.
        path = _write_key(key, ref or _key_fp(key))
        if not path:
            raise KeyFileError(_KEY_FILE_ERROR)
        ssh = _ssh_bin()
        # IdentitiesOnly restricts SSH to this key instead of trying unrelated agent keys.
        # accept-new accepts first-seen host keys but rejects changed keys.
        env["GIT_SSH_COMMAND"] = (
            f'"{ssh}" -i "{path}" -o IdentitiesOnly=yes '
            f'-o StrictHostKeyChecking=accept-new -o BatchMode=yes')
    if pairs:
        # Build the execution's GIT_CONFIG_* entries from index zero.
        env["GIT_CONFIG_COUNT"] = str(len(pairs))
        for i, (k, v) in enumerate(pairs):
            env[f"GIT_CONFIG_KEY_{i}"] = k
            env[f"GIT_CONFIG_VALUE_{i}"] = v
    return env


def _ssh_bin() -> str:
    import shutil
    return (shutil.which("ssh") or ("C:\\Windows\\System32\\OpenSSH\\ssh.exe" if _WIN else "ssh"))


def _write_key(key: str, ref: str) -> str:
    """Write an SSH key file with access restricted to the current user. OpenSSH rejects overly
    permissive private-key files.
    """
    path = ""
    created = writing = False
    try:
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(ref or "default"))[:60]
        path = os.path.join(_store_dir(), safe + ".key")
        # Set permissions before writing any secret. Existing files may have an
        # empty DACL or a read-only grant left by an older Windows installation.
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except (FileExistsError, PermissionError):
            pass
        else:
            created = True
            os.close(fd)
        _lock_down(path)
        if _WIN:
            os.chmod(path, 0o600)  # Clear a legacy DOS read-only attribute after restoring access.
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            writing = True
            f.write(_normalize_key(key))
        return path
    except Exception as e:  # noqa: BLE001
        log.warning("私钥落盘失败: %s", type(e).__name__)
        # Another execution can still depend on an existing digest-named key.
        # A permission/preparation failure must not delete its untouched file.
        if path and (created or writing):
            try:
                _remove_key_file(path)
            except Exception as cleanup_error:  # noqa: BLE001
                log.warning("私钥清理失败: %s", type(cleanup_error).__name__)
        # Do not fall back to an inherited SSH command, agent, or default key.
        raise KeyFileError(_KEY_FILE_ERROR) from None


def _windows_user_sid() -> str:
    result = subprocess.run(["whoami", "/user", "/fo", "csv", "/nh"],
                            capture_output=True, check=True, timeout=_ACL_TIMEOUT,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    # Parse only the ASCII SID; account names use the Windows system code page.
    match = re.search(rb'"(S-\d+(?:-\d+)+)"\s*$', result.stdout.strip())
    if not match:
        raise KeyFileError(_KEY_FILE_ERROR)
    return match.group(1).decode("ascii")


def _lock_down(path: str) -> None:
    if _WIN:
        sid = _windows_user_sid()
        # Apply both changes in one checked call: never remove inheritance
        # without granting the actual process user access. F permits retries
        # and deletion; read-only grants left key files unusable on the next run.
        subprocess.run(["icacls", path, "/inheritance:r", "/grant:r", f"*{sid}:F"],
                       capture_output=True, check=True, timeout=_ACL_TIMEOUT,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    else:
        os.chmod(path, 0o600)


def _remove_key_file(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        return
    except PermissionError:
        # Repair only this managed key, including older empty/read-only ACLs.
        _lock_down(path)
        os.chmod(path, 0o600)
        os.remove(path)


def forget_key(ref: str) -> bool:
    """Remove an execution's private-key file during cleanup."""
    try:
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(ref or "default"))[:60]
        p = os.path.join(_store_dir(), safe + ".key")
        _remove_key_file(p)
        return True
    except Exception as error:  # noqa: BLE001
        log.warning("私钥清理失败: %s", type(error).__name__)
        return False


# Credential verification.
def _kill_probe_tree(proc: subprocess.Popen) -> None:
    """Stop this probe's descendants before its launcher, with bounded cleanup."""
    try:
        if _WIN:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=5, check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except Exception:  # noqa: BLE001 - cleanup must not mask the original probe failure
        pass
    try:
        if proc.poll() is None:
            proc.kill()
    except Exception:  # noqa: BLE001
        pass
    try:
        proc.wait(timeout=2)
    except Exception:  # noqa: BLE001
        pass


def _run_probe_git(command: list[str], *, env: dict, timeout: float = _TIMEOUT) -> subprocess.CompletedProcess[str]:
    """Run a read-only probe without inherited output pipes defeating its deadline."""
    options = {"creationflags": (getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                                 | getattr(subprocess, "CREATE_NO_WINDOW", 0))} if _WIN else {"start_new_session": True}
    # A Git launcher can leave descendants holding stdout/stderr. Regular files
    # have no reader threads or pipe EOF to wait for after the deadline expires.
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=output,
                                stderr=errors, env=env, **options)
        try:
            returncode = proc.wait(timeout=timeout)
        except BaseException:
            # Kill the tree before the launcher disappears. Do not use Popen's
            # context manager or communicate(), either of which can wait again.
            _kill_probe_tree(proc)
            raise
        output.seek(0)
        errors.seek(0)
        return subprocess.CompletedProcess(command, returncode,
                                           output.read().decode("utf-8", errors="replace"),
                                           errors.read().decode("utf-8", errors="replace"))


def probe_sync(git: dict, url: str) -> dict:
    """Verify credentials with a real, read-only git ls-remote request, exercising authentication
    without modifying the remote repository.
    """
    url = (url or "").strip()
    if not url:
        return {"ok": False, "detail": "先给一个仓库地址（挑一个工程，或者自己贴一个）"}
    kind = "ssh" if (url.startswith("ssh://") or re.match(r"^[^/]+@[^/]+:", url)) else "https"
    try:
        validate_git_url(url)
    except ValueError as error:
        return {"ok": False, "detail": str(error)}
    # First check that the credential type matches the repository URL.
    if kind == "https" and not str(git.get("token") or "").strip():
        return {"ok": False, "kind": kind,
                "detail": "这是个 HTTPS 地址，但你还没配 token。要么配 token，要么换用 SSH 地址。"}
    if kind == "ssh" and not str(git.get("key") or "").strip():
        return {"ok": False, "kind": kind,
                "detail": "这是个 SSH 地址，但你还没配私钥。要么贴私钥，要么换用 HTTPS 地址。"}
    if kind == "https":
        host = https_host(url)
        if not host or host != git.get("httpsHost"):
            return {"ok": False, "kind": kind,
                    "detail": "请选择当前账号可见的已登记 HTTPS 仓库，或输入同一主机和端口的仓库地址。"}
    url = git_probe_url(url)
    if not url:
        return {"ok": False, "detail": "仓库地址无效"}
    # Then perform the actual authentication check.
    env = dict(os.environ)
    for k in ("SODUWORK_GIT_USER", "SODUWORK_GIT_TOKEN", "SODUWORK_GIT_ALLOWED_HOSTS"):
        env.pop(k, None)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env.pop(k, None)                 # Validate credentials by connecting directly to the repository service.
    probe_ref = "probe-" + uuid.uuid4().hex
    credentials = dict(git)
    credentials.pop("key" if kind == "https" else "token", None)
    cleaned = True
    try:
        env = env_for(env, credentials, ref=probe_ref, url=url)
        env["GIT_ALLOW_PROTOCOL"] = kind
        p = _run_probe_git(["git", "-c", "http.proxy=", "-c", "https.proxy=", "-c", "http.followRedirects=false",
                            "ls-remote", "--heads", "--", url], env=env, timeout=_TIMEOUT)
        out = ((p.stdout or "") + (p.stderr or "")).strip()
        if p.returncode == 0:
            n = len([ln for ln in (p.stdout or "").splitlines() if ln.strip()])
            who = str(git.get("name") or "") + " <" + str(git.get("email") or "") + ">"
            result = {"ok": True, "kind": kind,
                    "detail": f"通了 —— 读到 {n} 个分支。提交时会署名 {who}"
                              if str(git.get("name") or "") else f"通了 —— 读到 {n} 个分支"}
        else:
            result = {"ok": False, "kind": kind, "detail": _why_failed(out, kind)}
    except KeyFileError:
        result = {"ok": False, "kind": kind, "detail": _KEY_FILE_ERROR}
    except subprocess.TimeoutExpired:
        result = {"ok": False, "kind": kind,
                "detail": f"超过 {_TIMEOUT} 秒没反应——多半是连不上那台服务器（内网地址？要不要挂代理？）"}
    except FileNotFoundError:
        result = {"ok": False, "kind": kind, "detail": "这台执行机上没有 git"}
    finally:
        if kind == "ssh":
            cleaned = forget_key(probe_ref)
    if cleaned is False:
        return {"ok": False, "kind": kind, "detail": "SSH 私钥临时文件清理失败，请检查当前系统账号的文件权限后重试。"}
    return result


# Translate recognized failures into actionable messages rather than returning only an exit code.
_HINTS = [
    ("could not read username", "没拿到用户名/密码——token 没配上，或者被这台机器的凭据管理器截胡了"),
    ("authentication failed", "账号或 token 不对（GitLab 上常见的是要用 access token 而不是登录密码）"),
    ("invalid username or password", "账号或 token 不对"),
    ("unprotected private key", "私钥文件权限太松，ssh 拒绝用它——SoduWork 会自动收紧，"
                                "还报这个说明这台机器的权限设置拦住了"),
    ("permission denied (publickey", "远端不认这把私钥——对应的公钥加到账号上了吗？"),
    ("enter passphrase", "这把私钥带口令，后台进程输不了——请换一把不带口令的"),
    ("bad passphrase", "这把私钥带口令，后台进程输不了——请换一把不带口令的"),
    ("host key verification failed", "主机指纹对不上（服务器换过钥匙？）"),
    ("repository not found", "地址不对，或者这个账号看不到这个仓库"),
    ("access denied", "这个账号没有这个仓库的权限"),
    ("403", "这个账号没有这个仓库的权限"),
    ("404", "地址不对，或者这个账号看不到这个仓库"),
    ("could not resolve host", "这个地址解析不了（内网域名？这台执行机连得到吗）"),
    ("connection refused", "连不上那台服务器（端口不通）"),
    ("connection timed out", "连那台服务器超时"),
    ("ssl certificate problem", "证书校验没过（自签证书的内网服务器常见）"),
]


def _why_failed(out: str, kind: str) -> str:
    low = (out or "").lower()
    for k, msg in _HINTS:
        if k in low:
            return msg
    tail = " ".join([ln for ln in (out or "").splitlines() if ln.strip()][-2:])[:200]
    return tail or "没通，但 git 什么也没说"
