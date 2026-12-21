"""Manage native Codex device authorization and explicit terminal-login reuse."""
from __future__ import annotations

import os
import threading
import time

from . import codex_account_home as account

_LOCK = threading.RLock()
_PENDING: dict[str, tuple[str, threading.Event]] = {}
_SHUTTING_DOWN = threading.Event()


def _identity(data_root: str) -> str:
    return os.path.normcase(os.path.realpath(data_root))


def reserve(jid: str, data_root: str) -> bool:
    """Reserve before spawning so an immediate cancel cannot miss its job."""
    root = _identity(data_root)
    with _LOCK:
        if _SHUTTING_DOWN.is_set() or jid in _PENDING or any(item[0] == root for item in _PENDING.values()):
            return False
        _PENDING[jid] = (root, threading.Event())
    return True


def cancel(jid: str, data_root: str) -> bool:
    with _LOCK:
        current = _PENDING.get(jid)
        if current is None or current[0] != _identity(data_root):
            return False
        current[1].set()
        return True


def shutdown(timeout: float = 8) -> bool:
    """Stop accepting logins and wait briefly for owned authorization cleanup."""
    _SHUTTING_DOWN.set()
    deadline = time.monotonic() + max(0.0, min(8.0, float(timeout)))
    while True:
        # A successful login can hold this lock while committing its account
        # selection. Bound lock acquisition as well as process cleanup waits.
        if not _LOCK.acquire(timeout=max(0.0, deadline - time.monotonic())):
            return False
        try:
            pending = list(_PENDING.values())
            for _, cancelled in pending:
                cancelled.set()
            if not pending:
                return True
        finally:
            _LOCK.release()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        # run() removes its reservation only after the native process cleanup
        # has finished. Do not kill persistent conversation processes here.
        time.sleep(min(remaining, .02))


def environment(data_root: str) -> dict:
    """Use a Runner-owned profile for every status, login and refresh process."""
    return account.environment(data_root, connected=not account.selected_home(data_root))


def _reuse_revision(data_root: str, home: str, executable: str) -> tuple | None:
    """Detect account changes during a delayed status read without reading credential contents."""
    from .codex_runtime_home import login_source_home
    source = login_source_home(dict(os.environ))
    try:
        revision: list[object] = [account.selected_home(data_root)]
        for path in (executable, os.path.join(source, "auth.json"), os.path.join(home, "auth.json"),
                     os.path.join(home, ".soduwork-auth-source")):
            revision.append(os.path.realpath(path))
            try:
                info = os.lstat(path)
            except FileNotFoundError:
                revision.append(None)
            else:
                revision.append((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))
        return tuple(revision)
    except (OSError, RuntimeError):
        return None


def run(jid: str, executable: str, data_root: str, *, publish, execute=None, isolated=False, reuse=False) -> tuple[bool, str, int]:
    """Only explicit missing authentication starts an official device flow."""
    with _LOCK:
        current = _PENDING.get(jid)
    if current is None or current[0] != _identity(data_root):
        return False, "登录任务已结束，请重新检查", 409
    cancelled = current[1]

    def finish(state, detail, code, **extra):
        publish({"state": state, **extra})
        return state == "succeeded", detail, code

    def was_cancelled():
        return finish("cancelled", "已取消 Codex 授权", 130)

    def succeeded(*, reused):
        # Claim the commit point before activating the private account. A cancel
        # acknowledged before this point wins; a later one cannot undo a login.
        with _LOCK:
            aborted = cancelled.is_set()
            if not aborted:
                _PENDING.pop(jid, None)
                if isolated:
                    account.activate(data_root)
                elif reuse:
                    account.activate(data_root, connected=True)
        if aborted:
            return was_cancelled()
        return finish("succeeded", "已检测到 Codex 登录，可测试连接；独立授权请新建对话使用" if isolated else
                      "已检测到这台电脑的 Codex 登录，无需重复授权，可测试连接", 0, reused=reused)

    try:
        if cancelled.is_set():
            return was_cancelled()
        publish({"state": "checking"})
        if not executable:
            return finish("failed", "未找到 Codex，请先安装后重新检查", 1, reason="runtime_missing")
        if isolated or reuse:
            env = account.environment(data_root, create=True, connected=reuse and not isolated)
        else:
            env = environment(data_root)
        if cancelled.is_set():
            return was_cancelled()
        # Explicit connection may prepare an empty home. Native status rejects
        # a missing directory before it can distinguish an unauthenticated user.
        os.makedirs(env["CODEX_HOME"], mode=0o700, exist_ok=True)
        if cancelled.is_set():
            return was_cancelled()
        connected = reuse and not isolated and env["CODEX_HOME"] == account.connected_home(data_root)
        revision = _reuse_revision(data_root, env["CODEX_HOME"], executable) if connected else None
        state, detail = account.status(executable, env)
        if cancelled.is_set():
            return was_cancelled()
        if connected and not state and detail == account.READ_TIMEOUT:
            # status() closes the previous app-server before returning. Retry only
            # the first account read, never the import or a device authorization.
            if revision is None or revision != _reuse_revision(data_root, env["CODEX_HOME"], executable):
                return finish("failed", "登录状态已变更，请重新检查", 1, reason="status_unavailable")
            state, detail = account.status(executable, env)
            if cancelled.is_set():
                return was_cancelled()
            if revision != _reuse_revision(data_root, env["CODEX_HOME"], executable):
                return finish("failed", "登录状态已变更，请重新检查", 1, reason="status_unavailable")
            if not state and detail == account.READ_TIMEOUT:
                return finish("failed", "登录状态读取超时，请重试或使用独立授权", 1, reason="status_timeout")
        if state == "authed":
            return succeeded(reused=True)
        if state != "unauthed":
            return finish("failed", "暂时无法确认 Codex 登录状态，请重新检查程序和本机访问权限", 1,
                          reason="status_unavailable")
        if connected:
            if cancelled.is_set():
                return was_cancelled()
            # This path is reachable only from the user's explicit reuse action.
            # An already authenticated profile above keeps its own rotated token.
            from .codex_runtime_home import _sync_auth, login_source_home
            _sync_auth(login_source_home(dict(os.environ)), env["CODEX_HOME"])
            if cancelled.is_set():
                return was_cancelled()
            state, _ = account.status(executable, env)
            if state == "authed":
                return succeeded(reused=True)
            if state != "unauthed":
                return finish("failed", "暂时无法确认 Codex 登录状态，请重新检查程序和本机访问权限", 1,
                              reason="status_unavailable")
        if cancelled.is_set():
            return was_cancelled()
        expires_at = time.time() + 300
        progress = {"state": "waiting", "expiresAt": expires_at}

        def show(line):
            def accepted(value):
                field = "verificationUrl" if value.startswith("https://") else "userCode"
                progress[field] = value
                if progress.get("verificationUrl") and progress.get("userCode"):
                    publish(dict(progress))
            account.login_progress(line, accepted)

        code = (execute or account._execute)([executable, "login", "--device-auth"],
            env, show, 300, cancel_event=cancelled)
        if cancelled.is_set() or code == 130:
            return was_cancelled()
        if code == 124:
            return finish("expired", "授权等待已超时，请重试获取新的设备码", code)
        if code:
            return finish("failed", "官方授权未完成，请确认网络和授权结果后重试", code,
                          reason="authorization_failed")
        state, _ = account.status(executable, env)
        if cancelled.is_set():
            return was_cancelled()
        if state != "authed":
            return finish("failed", "尚未检测到有效登录，请重新检查", 1, reason="auth_not_verified")
        return succeeded(reused=False)
    except PermissionError:
        return finish("failed", "无法访问所选执行机的 Codex 登录目录或程序", 1, reason="access_denied")
    except FileNotFoundError:
        return finish("failed", "未找到 Codex，请先安装后重新检查", 1, reason="runtime_missing")
    except Exception:
        # Credentials and arbitrary native stderr never cross the job boundary.
        return finish("failed", "连接未完成，请检查本机访问权限与网络后重试", 1, reason="connection_failed")
    finally:
        with _LOCK:
            if _PENDING.get(jid) is current:
                _PENDING.pop(jid, None)
