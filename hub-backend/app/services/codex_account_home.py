"""Explicit native Codex login without reading or copying account credentials."""
from __future__ import annotations

import json
import os
import queue
import re
import stat
import subprocess
import threading
import time
import uuid

from . import durable_file

_MODE = b"native-account-v1\n"
_CONNECTED = b"connected-account-v1\n"
_LOCK = threading.RLock()
_LOGINS: set[str] = set()
_PROBE_GENERATION = uuid.uuid4()
_DESKTOP_SCOPE: str | None = None
_ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def start_desktop(scope) -> None:
    """Only the private startup pipe may designate this process as desktop-owned."""
    global _DESKTOP_SCOPE
    with _LOCK:
        _DESKTOP_SCOPE = ""
        if scope:
            bind_desktop(scope)


def bind_desktop(scope) -> bool:
    """A running process may acquire its initial owner, never switch owners."""
    global _DESKTOP_SCOPE
    with _LOCK:
        if _DESKTOP_SCOPE is None or not isinstance(scope, str) or not re.fullmatch(r"[0-9a-f]{64}", scope):
            return False
        if _DESKTOP_SCOPE and _DESKTOP_SCOPE != scope:
            _DESKTOP_SCOPE = "blocked"
            return False
        _DESKTOP_SCOPE = scope
        return True


def _safe(path: str) -> None:
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0):
        raise RuntimeError("Codex 独立登录目录包含链接，请检查 Runner 数据目录")


def _directory(data_root: str, *parts: str, create: bool = False) -> str:
    path = os.path.abspath(data_root)
    scope = _DESKTOP_SCOPE
    if scope is not None:
        if scope in {"", "blocked"}:
            raise RuntimeError("请先登录 SoduWork 后再连接个人 Codex 账号")
        parts = ("codex-accounts", scope, *parts)
    for part in parts:
        path = os.path.join(path, part)
        _safe(path)
        if create:
            os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def _selection_file(data_root: str) -> str:
    return os.path.join(_directory(data_root, "agents"), ".codex-account-mode")


def _read_mode(path: str, *, binding=False) -> bytes:
    _safe(path)
    _safe(path + ".wal")
    try:
        value = durable_file.read_bytes(path)
    except FileNotFoundError:
        return b""
    if value != _MODE and not (binding and value == _CONNECTED):
        raise RuntimeError("Codex 独立登录设置无法读取，请在 Agent 管理中重新登录")
    return value


def account_home(data_root: str, *, create: bool = False) -> str:
    return _directory(data_root, "agents", "codex-account", create=create)


def connected_home(data_root: str, *, create: bool = False) -> str:
    """The ordinary connection owns its auth, native cache and refresh writes."""
    return _directory(data_root, "agents", "codex-connected", create=create)


def selected_home(data_root: str) -> str:
    """Only a successful explicit host login can select the account home."""
    with _LOCK:
        return account_home(data_root) if _read_mode(_selection_file(data_root)) else ""


def activate(data_root: str, *, connected: bool = False) -> None:
    """Select a private profile only after its native login has been verified."""
    global _PROBE_GENERATION
    with _LOCK:
        marker = _selection_file(data_root)
        _safe(marker)
        _safe(marker + ".wal")
        if connected:
            durable_file.remove(marker)
        else:
            durable_file.write_bytes(marker, _MODE)
        _PROBE_GENERATION = uuid.uuid4()


def model_catalog_home(data_root: str, ref: str, *, require_binding: bool = False) -> str:
    """Resolve the runtime's account binding without creating a home or importing login data."""
    with _LOCK:
        if ref:
            conversation = conversation_dir(data_root, ref)
            if os.path.isdir(conversation):
                binding = os.path.join(conversation, ".soduwork-account-home")
                mode = _read_mode(binding, binding=True)
                if mode:
                    return (account_home if mode == _MODE else connected_home)(data_root)
                return "" if os.path.lexists(binding + ".wal") else conversation
        if require_binding:
            return ""
        return selected_home(data_root) or connected_home(data_root)


def runtime_home(data_root: str, conversation_home: str) -> str:
    """Bind only new conversations; never relocate an existing native journal."""
    with _LOCK:
        parent = _directory(data_root, "agents", "codex", create=True)
        if os.path.normcase(os.path.dirname(conversation_home)) != os.path.normcase(parent):
            raise RuntimeError("Codex 会话目录不属于当前 Runner")
        _safe(conversation_home)
        binding = os.path.join(conversation_home, ".soduwork-account-home")
        mode = _read_mode(binding, binding=True)
        if mode:
            return (account_home if mode == _MODE else connected_home)(data_root, create=True)
        if os.path.lexists(binding) or os.path.lexists(binding + ".wal"):
            raise RuntimeError("Codex 会话登录目录设置尚未完成，请检查数据目录后新建对话")
        if os.path.exists(conversation_home):
            return ""
        independent = bool(selected_home(data_root))
        home = (account_home if independent else connected_home)(data_root, create=True)
        os.mkdir(conversation_home, mode=0o700)
        try:
            durable_file.write_bytes(binding, _MODE if independent else _CONNECTED)
        except BaseException:
            # Only roll back an empty directory created by this attempt.
            try:
                os.rmdir(conversation_home)
            except OSError:
                pass
            raise
        return home


def conversation_dir(data_root: str, ref: str) -> str:
    from .codex_runtime_home import _folder
    return _directory(data_root, "agents", "codex", _folder(ref))


def environment(data_root: str, *, create: bool = False, connected: bool = False) -> dict:
    """Build native account process settings without inspecting any auth file."""
    env = dict(os.environ)
    for key in ("NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "CODEX_CONFIG",
                "DEFAULT_AUTH_REQUEST", "MODEL_PROVIDER", "OPENAI_BASE_URL",
                "OPENAI_MODEL", "SODUWORK_LLM_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"):
        env.pop(key, None)
    env["CODEX_HOME"] = (connected_home if connected else account_home)(data_root, create=create)
    env["CODEX_SQLITE_HOME"] = env["CODEX_HOME"]
    env["TMPDIR"] = env["TEMP"] = env["TMP"] = env["CODEX_HOME"]
    return env


def probe_revision(home: str, executable: str) -> str:
    """Bind explicit execution evidence to this process, profile and installed binaries."""
    from . import codex_account_acp
    if not home or not executable:
        return ""
    auth = os.path.join(home, "auth.json")
    prefix = ""
    identity: list[str | tuple[str, int, int, int, int, int]] = []
    for path in (auth, executable, codex_account_acp.adapter_bin()):
        try:
            info = os.stat(path)
        except FileNotFoundError:
            if path != auth:
                return ""
            # The CLI can authenticate through the OS keychain without a file.
            prefix = "opaque-"
            identity.append(os.path.realpath(auth))
            continue
        except OSError:
            return ""
        identity.append((os.path.realpath(path), info.st_dev, info.st_ino,
                         info.st_size, info.st_mtime_ns, info.st_ctime_ns))
    return prefix + uuid.uuid5(_PROBE_GENERATION, repr(identity)).hex


READ_TIMEOUT = "Codex 登录状态读取超时"


def status(executable: str, env: dict) -> tuple[str, str]:
    """Check the same local account/read response used by codex-acp before opening a session."""
    from .acp_process import OwnedProcessGroup, close_process
    flags = ({"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
             if os.name == "nt" else {"start_new_session": True})
    try:
        proc = subprocess.Popen([executable, "app-server"], env=env, cwd=env["CODEX_HOME"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **flags)
    except (OSError, ValueError):
        return "", ""
    ownership = OwnedProcessGroup(proc.pid) if os.name != "nt" else None
    result = ("", "")
    awaiting_response = threading.Event()

    def send(frame):
        proc.stdin.write(json.dumps(frame).encode("ascii") + b"\n")
        proc.stdin.flush()

    def inspect():
        nonlocal result
        try:
            send({"id": 1, "method": "initialize", "params": {
                "clientInfo": {"name": "soduwork-runner", "version": "1"}}})
            expected = 1
            for _ in range(64):
                awaiting_response.set()
                line = proc.stdout.readline(65537)
                awaiting_response.clear()
                if not line.endswith(b"\n") or len(line) > 65536:
                    return
                frame = json.loads(line)
                if not isinstance(frame, dict) or type(frame.get("id")) is not int or frame["id"] != expected:
                    continue
                data = frame.get("result")
                if not isinstance(data, dict) or "error" in frame:
                    return
                if expected == 1:
                    send({"method": "initialized"})
                    send({"id": 2, "method": "account/read", "params": {"refreshToken": False}})
                    expected = 2
                    continue
                if isinstance(data.get("account"), dict) and data["account"].get("type"):
                    result = ("authed", "已用自己的 OpenAI/ChatGPT 账号登录")
                elif "account" in data and data["account"] is None and data.get("requiresOpenaiAuth") is True:
                    result = ("unauthed", "还没登录：请在 Agent 管理中连接 Codex")
                return
        except (OSError, ValueError, RecursionError):
            return

    reader = threading.Thread(target=inspect, daemon=True, name="codex-account-status")
    reader.start()
    try:
        reader.join(timeout=6)
        if reader.is_alive():
            return "", READ_TIMEOUT if awaiting_response.is_set() else ""
        return result
    finally:
        close_process(proc, [reader], ownership)


def login_progress(line: str, say) -> None:
    """Expose only the official verification URL and bounded one-time code."""
    value = _ANSI.sub("", str(line)).strip()
    if value in {"https://auth.openai.com/codex/device", "https://auth.openai.com/device"}:
        say(value)
    elif re.fullmatch(r"[A-Z0-9]{4,6}-[A-Z0-9]{4,6}", value):
        say(value)


def _execute(argv: list[str], env: dict, emit, timeout: int, *, cancel_event=None) -> int:
    from .acp_process import OwnedProcessGroup, close_process
    flags = ({"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
             if os.name == "nt" else {"start_new_session": True})
    process = subprocess.Popen(argv, env=env, cwd=env["CODEX_HOME"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace", bufsize=1, **flags)
    ownership = OwnedProcessGroup(process.pid) if os.name != "nt" else None
    lines = queue.Queue(maxsize=64)
    stopped = threading.Event()
    def publish(value):
        while not stopped.is_set():
            try:
                lines.put(value, timeout=0.1)
                return
            except queue.Full:
                pass
    def read():
        try:
            while not stopped.is_set():
                line = process.stdout.readline(4096)
                if not line:
                    break
                publish(line)
        finally:
            publish(None)
    reader = threading.Thread(target=read, daemon=True, name="codex-device-login")
    reader.start()
    deadline = time.monotonic() + timeout
    expired, cancelled, eof, exited_at = False, False, False, None
    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                cancelled = True
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                expired = True
                break
            try:
                line = lines.get(timeout=min(remaining, 0.1))
                if line is None:
                    eof = True
                else:
                    emit(line)
            except queue.Empty:
                pass
            if process.poll() is not None:
                exited_at = exited_at or time.monotonic()
                if eof or time.monotonic() - exited_at >= 0.5:
                    break
    finally:
        stopped.set()
        # The shared lifecycle helper bounds reader shutdown even if a failed
        # child or inherited pipe outlives the original process.
        close_process(process, [reader], ownership)
    return 130 if cancelled else 124 if expired else int(process.returncode or 0)


def login(executable: str, data_root: str, *, say, execute=None,
          status=None, timeout: int = 300) -> tuple[bool, str, int]:
    """Run an explicitly requested device login; activate only after verification."""
    identity = os.path.normcase(os.path.realpath(data_root))
    with _LOCK:
        if identity in _LOGINS:
            return False, "Codex 登录正在进行，请完成已有授权后重试", 409
        _LOGINS.add(identity)
    try:
        if not executable:
            return False, "请先安装 Codex，再登录账号", 1
        env = environment(data_root, create=True)
        # A device login must be confirmed by its own persisted account, not
        # by an unrelated environment API key already available to the host.
        env.pop("OPENAI_API_KEY", None)
        env.pop("CODEX_API_KEY", None)
        argv = [executable, "login", "--device-auth"]
        say("请在下方官方地址输入设备码，完成 Codex 授权。五分钟内未完成会结束本次登录。")
        code = (execute or _execute)(argv, env,
            lambda line: login_progress(line, say), max(1, min(300, timeout)))
        if code:
            return False, ("Codex 登录超时，尚未切换账号目录；可重新点击登录" if code == 124 else
                           "Codex 官方登录未完成，请确认网络和授权后重试；账号目录未切换"), code
        checker = status or globals()["status"]
        if checker(executable, env)[0] != "authed":
            return False, "Codex 登录尚未通过本机验证，账号目录未切换", 1
        activate(data_root)
        return True, "Codex 独立账号已登录。请新建对话使用；已有对话保留原登录目录。", 0
    except Exception:
        # Never forward a credential decoder context or raw child stderr.
        return False, "Codex 独立登录未完成，请检查本机访问权限与网络后重试；账号目录未切换", 1
    finally:
        with _LOCK:
            _LOGINS.discard(identity)
