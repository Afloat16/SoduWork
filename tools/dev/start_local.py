"""One-command, loopback-only SoduWork source startup with isolated persistent data."""
from __future__ import annotations

import argparse
import base64
from contextlib import ExitStack, closing, contextmanager, suppress
import errno
import getpass
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener
import webbrowser

from .local_environment import (ROOT, StartupError, check_dependencies, check_desktop_session, dependency_report,
                                prepare, prepare_desktop, source_copy_targets, spawn_options, stop_child, wait_child)
from .local_path_check import check_windows_source_paths
from .windows_known_folders import isolated_paths


STATE_VERSION = 1
DEFAULT_PORT = 18989
HTTP = build_opener(ProxyHandler({}))


def check_source_checkout(root: Path) -> None:
    """Do not copy an intermediate Git checkout into the persistent runtime."""
    git_dir = root / '.git'
    if git_dir.is_file():
        pointer = git_dir.read_text(encoding='utf-8').strip()
        if not pointer.startswith('gitdir: ') or not pointer[8:].strip():
            raise StartupError('Cannot locate the source Git worktree metadata. Run git status before starting.')
        git_dir = (root / pointer[8:].strip()).resolve()
    elif not git_dir.is_dir():
        # Source archives do not require Git or inherit a parent repository.
        return
    for marker, operation in [('rebase-merge', 'rebase'), ('rebase-apply', 'rebase/apply'),
                              ('MERGE_HEAD', 'merge'), ('CHERRY_PICK_HEAD', 'cherry-pick'),
                              ('REVERT_HEAD', 'revert')]:
        if (git_dir / marker).exists():
            raise StartupError(
                f'The source checkout has an unfinished Git {operation}. Run git status in the source directory, '
                'then finish the operation or back up your work before aborting it. '
                'Restart only after your intended branch is restored; application data was not changed.')


def default_state() -> Path:
    if os.name == "nt":
        # os.environ.get() substitutes the default only for an absent variable: an empty
        # value becomes Path('.') and a relative value stays relative. The launcher then
        # resolves the default data directory beneath whatever directory it was started
        # from, and its own safety guard rejects that with advice the user cannot act on.
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local")
        if not base.is_absolute():
            base = Path.home() / "AppData/Local"
        current, previous = base / "SoduWork/source-service", base / "SoduWork/source-service"
    elif sys.platform == "darwin":
        base = Path.home() / "Library/Application Support"
        current, previous = base / "SoduWork/source-service", base / "SoduWork/source-service"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
        if not base.is_absolute():
            base = Path.home() / ".local/share"
        current, previous = base / "soduwork/source-service", base / "soduwork/source-service"
    # Preserve existing source-service data in place; only fresh installs use the new name.
    return previous if not current.exists() and (previous / "local-service.json").is_file() else current


def secure_directory(state: Path) -> None:
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == "nt":
        # Restrict newly created configuration/data to the current user and SYSTEM.
        # SIDs also work on localized Windows installations.
        result = subprocess.run(["whoami", "/user", "/fo", "csv", "/nh"],
                                capture_output=True, check=True,
                                **spawn_options())
        match = re.search(rb"S-\d+(?:-\d+)+", result.stdout)
        if not match:
            raise StartupError("Could not determine your Windows account for private data permissions.")
        sid = match.group().decode("ascii")
        subprocess.run(["icacls", str(state), "/inheritance:r", "/grant:r",
                        f"*{sid}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       **spawn_options())
    else:
        state.chmod(0o700)


def _key_file(state: Path, ref: str) -> Path:
    if not isinstance(ref, str) or not re.fullmatch("[0-9a-f]{32}", ref):
        raise ValueError("Invalid source key reference")
    root = state.parent / ".soduwork-source-keys"
    if root.is_symlink() or (root / ref).is_symlink():
        raise StartupError("Source keys must not be symbolic links.")
    return root / ref


def _store_keys(state: Path, config: dict, *, migrate=False) -> dict:
    # A source data export must not contain its own decryption key. Keep the
    # original key material during upgrades so existing grants remain readable.
    ref = secrets.token_hex(16)
    keys = {"authSecret": config["authSecret"],
            "connectorSecret": config["authSecret"] if migrate else secrets.token_urlsafe(48)}
    file = _key_file(state, ref)
    secure_directory(file.parent)
    with os.fdopen(os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w", encoding="utf-8") as output:
        json.dump(keys, output)
        output.flush()
        os.fsync(output.fileno())
    public = {**config, "keyRef": ref}
    del public["authSecret"]
    with tempfile.NamedTemporaryFile(dir=state, mode="w", encoding="utf-8", delete=False) as temp:
        json.dump(public, temp, ensure_ascii=False, indent=2)
        temp.flush()
        os.fsync(temp.fileno())
    target = state / "local-service.json"
    if migrate:
        os.replace(temp.name, target)
    else:
        # Do not replace a configuration created by a concurrent first run.
        try:
            os.link(temp.name, target)
        finally:
            Path(temp.name).unlink()
    return {**public, **keys}


def initialize(state: Path, username: str) -> dict:
    config_file = state / "local-service.json"
    if config_file.is_symlink():
        raise StartupError("Source configuration must not be a symbolic link.")
    if config_file.exists():
        try:
            config = json.loads(config_file.read_text(encoding="utf-8"))
            if (not isinstance(config, dict) or config.get("schema") != STATE_VERSION or not config.get("adminUser")):
                raise ValueError("invalid local-service configuration")
            if "keyRef" in config:
                file = _key_file(state, config["keyRef"])
                if not file.is_file() or (os.name != "nt" and (
                        file.stat().st_mode & 0o077 or file.parent.stat().st_mode & 0o077)):
                    raise ValueError("Missing or unprotected source keys")
                keys = json.loads(file.read_text(encoding="utf-8"))
                if not isinstance(keys, dict) or any(not isinstance(keys.get(k), str) or len(keys[k]) < 40
                                                     for k in ("authSecret", "connectorSecret")):
                    raise ValueError("Invalid source keys")
                return {**config, "authSecret": keys["authSecret"], "connectorSecret": keys["connectorSecret"]}
            if not isinstance(config.get("authSecret"), str) or len(config["authSecret"]) < 40:
                raise ValueError("invalid local-service configuration")
            return _store_keys(state, config, migrate=True)
        except (OSError, ValueError, TypeError) as exc:
            raise StartupError(f"Cannot read {config_file} or its private keys; restore its backup and matching "
                               ".soduwork-source-keys backup and check permissions. Existing data was not changed.") from exc
    if state.exists() and any(state.iterdir()):
        raise StartupError("The data directory is not empty and is not a SoduWork source-service directory. "
                           "Choose a new empty --data-dir; existing files were not changed.")
    secure_directory(state)
    return _store_keys(state, {"schema": STATE_VERSION, "adminUser": username,
                               "authSecret": secrets.token_urlsafe(48)})


class DataDirectoryInUse(StartupError):
    """Another source launcher holds the OS lock for this state directory."""


@contextmanager
def exclusive(state: Path):
    """OS-held lock is released on Ctrl+C, errors, or a killed launcher."""
    handle = (state / "service.lock").open("a+b")
    locked = False
    try:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            if os.fstat(handle.fileno()).st_size == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
        try:
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in {errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK}:
                raise
            raise DataDirectoryInUse("Another SoduWork launcher is using this data directory.") from exc
        locked = True
        yield
    finally:
        if locked:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)
        handle.close()


def initialized(state: Path) -> bool:
    db = state / "soduwork.db"
    if not db.exists():
        return False
    # A database file alone does not mean the first administrator was created.
    # Inspect existing users read-only so this check cannot initialize the database.
    try:
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            return bool(conn.execute("SELECT COUNT(*) FROM app_user").fetchone()[0])
    except sqlite3.DatabaseError as exc:
        # OperationalError ("no such table") is a subclass of DatabaseError, so this
        # also covers a damaged/non-SQLite file, which raises DatabaseError directly
        # (for example "file is not a database") instead of an OperationalError.
        if isinstance(exc, sqlite3.OperationalError) and "no such table" in str(exc):
            return False
        raise StartupError("Cannot inspect the local database. See the data directory; no data was reset.") from exc


def password_for_start(state: Path, config: dict, stdin: bool) -> str:
    if initialized(state):
        # Existing users are authoritative; bootstrap never changes their passwords.
        return secrets.token_urlsafe(32)
    print(f"首次创建管理员 / Create the administrator account: {config['adminUser']}", flush=True)
    if stdin:
        password = sys.stdin.readline().rstrip("\r\n")
    else:
        print("请设置并记住自己的密码；输入时不显示字符或星号，输入后按回车。\n"
              "Choose and remember your own password. Typing is hidden; press Enter when done.", flush=True)
        while True:
            password = getpass.getpass("设置密码 / Password (12-128 characters): ")
            if not 12 <= len(password) <= 128 or password.isspace():
                print("密码须为 12-128 个字符，请重试 / Use 12-128 characters; please try again.", flush=True)
                continue
            if password == getpass.getpass("再输一次 / Confirm password: "):
                break
            print("两次密码不一致，请重试 / Passwords did not match; please try again.", flush=True)
    if not 12 <= len(password) <= 128 or password.isspace():
        raise StartupError("Choose an administrator password of 12-128 characters. No default password is provided.")
    return password


def assert_available(host: str, port: int) -> None:
    address_family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(address_family) as probe:
        if os.name == "nt":
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            # Match Uvicorn's POSIX listener: closed connections in TIME_WAIT
            # must not block restart, while a live listener still rejects bind.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind((host, port))
        except (OSError, TypeError, UnicodeError) as exc:
            # bind() can fail during hostname encoding before Winsock or POSIX returns an errno.
            if getattr(exc, "errno", None) == errno.EADDRINUSE or getattr(exc, "winerror", None) == 10048:
                raise StartupError(f"Port {port} is already in use. Existing services were left running. "
                                   "Choose another port with --port.") from exc
            raise StartupError(f"Cannot bind to {host}:{port}: {exc}. "
                               "Check --host and your network configuration.") from exc


def saved_connector_routes(state: Path) -> list[list[str]]:
    """Read operator-owned routes only from the locked source instance, never the checkout."""
    path = state / "connector-routes.json"
    try:
        info = path.lstat()
    except FileNotFoundError:
        return []
    try:
        if not stat.S_ISREG(info.st_mode) or info.st_size > 16384:
            raise ValueError()
        if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o022):
            raise ValueError()
        with path.open("rb") as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                raise ValueError()
            routes = json.loads(stream.read(16385).decode("utf-8"))
        if not isinstance(routes, list) or any(
                not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(url, str) for url in pair)
                for pair in routes):
            raise ValueError()
        return routes
    except (OSError, ValueError, RecursionError):
        raise StartupError("Check connector-routes.json ownership, permissions and JSON address pairs.") from None


def connector_paths(args, state: Path) -> dict[str, str]:
    """Keep managed policy files external and restrict private routes to loopback Hubs."""
    routes = getattr(args, "connector_route", None)
    if args.connector_secrets_dir and not args.connector_bindings:
        raise StartupError("--connector-secrets-dir requires --connector-bindings.")
    if not args.connector_bindings and not routes:
        return {}
    if args.host not in {"127.0.0.1", "::1", "localhost"}:
        raise StartupError("Managed connectors require a loopback --host for source startup.")

    def external(path, option, *, directory=False):
        try:
            target = path.expanduser().resolve(strict=True)
            if (target.is_dir() if directory else target.is_file()) and not (
                    target.is_relative_to(ROOT) or target.is_relative_to(state)
                    or ROOT.is_relative_to(target) or state.is_relative_to(target)):
                return str(target)
        except (OSError, RuntimeError):
            pass
        kind = "directory" if directory else "file"
        raise StartupError(f"Use an existing private {kind} outside the checkout and data directory for {option}.")

    paths = {}
    if routes:
        paths["CONNECTOR_SELF_SERVICE_ROUTES"] = json.dumps(routes)
    if args.connector_bindings:
        paths["CONNECTOR_BINDINGS_FILE"] = external(args.connector_bindings, "--connector-bindings")
    if args.connector_secrets_dir:
        paths["CONNECTOR_BINDING_SECRETS_DIR"] = external(
            args.connector_secrets_dir, "--connector-secrets-dir", directory=True)
    return paths


def connector_environment(paths: dict, env: dict, python: Path, backend: Path) -> dict:
    # Keep the same Fernet key across restarts of this instance, separate from session signing.
    key = hmac.digest((env.get("CONNECTOR_CONFIG_KEY") or env["AUTH_SECRET"]).encode(), b"soduwork/source/connector-oauth/v1", "sha256")
    hub = {**env, **paths, "CONNECTOR_OAUTH_KEY": base64.urlsafe_b64encode(key).decode("ascii")}
    if not paths:
        return hub
    # The Hub owns policy validation. Do not echo policy contents or secret references into logs.
    check = subprocess.run([str(python), "-m", "app.services.managed_bindings"], cwd=backend, env=hub,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=60, check=False, **spawn_options())
    if check.returncode:
        raise StartupError("Managed connector validation failed. Check the routes, bindings and referenced secret files.")
    return hub


def runtime_environment(state: Path, config: dict, password: str, host: str, port: int) -> dict:
    # Deliberately do not inherit DATABASE_URL, model keys, remote stores,
    # deployment configuration, or the checkout's .env file.
    inherited = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP",
                 "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
                 "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
                 "PUBLIC", "ALLUSERSPROFILE", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
                 "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR", "LD_LIBRARY_PATH",
                 "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
                 "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"}
    env = {key: value for key, value in os.environ.items() if key.upper() in inherited}
    home = state / "home"
    for subdir in (home, home / "AppData/Roaming", home / "AppData/Local",
                   home / 'Documents', home / 'Downloads', home / 'Desktop', state / "runtime"):
        subdir.mkdir(parents=True, exist_ok=True)
    url_host = f"[{host}]" if ":" in host else host
    base = f"http://{url_host}:{port}"
    env.update({
        "HOME": str(home), "USERPROFILE": str(home),
        "APPDATA": str(home / "AppData/Roaming"), "LOCALAPPDATA": str(home / "AppData/Local"),
        "XDG_DATA_HOME": str(home / ".local/share"), "XDG_CONFIG_HOME": str(home / ".config"),
        "PYTHONUTF8": "1", "PYTHONUNBUFFERED": "1",
        "DATABASE_URL": "sqlite+aiosqlite:///" + (state / "soduwork.db").as_posix(),
        "SODUWORK_ENV": "development", "DB_MIGRATION_MODE": "auto",
        "ADMIN_USER": config["adminUser"], "ADMIN_PASS": password,
        "AUTH_SECRET": config["authSecret"], "HUB_PUBLIC_URL": base,
        **({"CONNECTOR_CONFIG_KEY": config["connectorSecret"]} if config.get("connectorSecret") else {}),
        "CORS_ORIGINS": base + ",null", "DEVICE_AUTH_COMPAT": "false",
        "SODUWORK_DATA_ROOT": str(state / "runtime"),
        "LIBRARY_STORAGE_DIR": str(state / "library"), "LIBRARY_STORAGE_BACKEND": "local",
        "CLIENT_UPDATE_DIR": str(state / "client-releases"),
        "REPORT_AUTO": "false", "REPOSITORY_SYNC_INTERVAL_SECONDS": "0",
        "SODUWORK_DEPLOY_COMMIT": "source-local",
    })
    return env


def wait_ready(child: subprocess.Popen, base: str, log: Path, timeout: float = 90) -> None:
    deadline = time.monotonic() + timeout
    last_progress = time.monotonic()
    while time.monotonic() < deadline:
        if child.poll() is not None:
            raise StartupError(f"The server stopped during initialization. See {log}; retry after fixing the reported error.")
        try:
            with HTTP.open(base + "/readyz", timeout=2) as response:
                if json.load(response).get("ready"):
                    # Readiness without a built UI is not a complete startup.
                    with HTTP.open(base + "/", timeout=2) as page:
                        if page.status == 200 and b"<html" in page.read(8192).lower():
                            return
        except (OSError, URLError, ValueError):
            pass
        if time.monotonic() - last_progress >= 15:
            print("正在等待服务就绪，首次数据库初始化可能较慢 / Waiting for the local service and database...", flush=True)
            last_progress = time.monotonic()
        time.sleep(.3)
    raise StartupError(f"The server did not become ready within {timeout:g}s. See {log}. "
                       "The failed server will be stopped; your data is retained.")


def open_management_page(base: str) -> None:
    try:
        if webbrowser.open(base):
            return
    except (webbrowser.Error, OSError):
        pass
    print(f"浏览器未自动打开，请手动访问 / Open this address in your browser: {base}", flush=True)


def serve(state: Path, config: dict, args) -> None:
    assert_available(args.host, args.port)
    initializing = not initialized(state)
    if initializing and not args.password_stdin and not sys.stdin.isatty():
        raise StartupError("Run from an interactive terminal to choose the administrator password. "
                           "Automation may explicitly pass --password-stdin.")
    log = state / "startup.log"
    python, backend = prepare(state, log)
    client = prepare_desktop(state, log) if args.desktop else None
    env = runtime_environment(state, config, "", args.host, args.port)
    hub = connector_environment(getattr(args, "connector_paths", {}), env, python, backend)
    if sys.platform == "darwin":
        private_paths = [str(state / name) for name in (
            "local-service.json", "connector-routes.json", "soduwork.db", "soduwork.db-wal",
            "soduwork.db-shm", "soduwork.db-journal", "desktop-profile/platform-connections",
            "desktop-profile/device-auth.json", "desktop-profile/runner/config.json")]
        private_paths.append(str(state.parent / ".soduwork-source-keys"))
        private_paths.extend(hub[k] for k in ("CONNECTOR_BINDINGS_FILE", "CONNECTOR_BINDING_SECRETS_DIR") if hub.get(k))
        env["SODUWORK_PRIVATE_PATHS"] = hub["SODUWORK_PRIVATE_PATHS"] = json.dumps(private_paths)
    if hub.get("CONNECTOR_SELF_SERVICE_ROUTES"):
        count = len(json.loads(hub["CONNECTOR_SELF_SERVICE_ROUTES"]))
        print(f"已加载内网连接规则 / Private connector routes loaded: {count}", flush=True)
    hub["ADMIN_PASS"] = password_for_start(state, config, args.password_stdin)
    base = env["HUB_PUBLIC_URL"]
    print("正在启动服务并准备数据库 / Starting SoduWork and applying database migrations...", flush=True)
    desktop = None
    desktop_output = None
    with log.open("ab") as output, ExitStack() as session:
        child = subprocess.Popen([str(python), str(backend / "_soduwork_source_server.py"),
                                  "--port", str(args.port), "--host", args.host],
                                 cwd=backend, env=hub, stdin=subprocess.PIPE,
                                 stdout=output, stderr=subprocess.STDOUT,
                                 **spawn_options())
        try:
            # Cold migrations need a larger bounded budget on slower filesystems.
            wait_ready(child, base, log, timeout=600 if initializing else 90)
            requests = None
            if client is None:
                try:
                    requests = session.enter_context(browser_desktop_requests(state))
                except (StartupError, OSError) as exc:
                    print(f"Desktop attachment is unavailable: {exc}", file=sys.stderr, flush=True)
            print(f"\nSoduWork is ready: {base}\nAdministrator: {config['adminUser']}"
                  f"\nData and logs: {state}\nKeep this window open. Press Ctrl+C to stop."
                  f"\n启动成功！管理页面：{base}\n登录账号：{config['adminUser']}；密码为刚才自己设置的密码。"
                  "\n请保持此窗口打开；下次仍运行同一个启动文件。"
                  "\n下一步：管理页面 → 能力配置 → 模型目录，添加自己的模型服务。"
                  "\nNext: management UI → Capabilities → Model catalog. Add your own model service before using AI.\n", flush=True)
            if not args.no_browser:
                open_management_page(base)
            if client is not None:
                desktop_output = (state / 'desktop.log').open('ab')
                options = {'preview_flow': True} if args.preview_flow else {}
                if args.preview_onboarding:
                    options['preview_onboarding'] = True
                desktop = launch_desktop(state, client, env, base, desktop_output, **options)
                print("正在打开桌面端，使用上面的同一账号密码登录。\n"
                      "Opening desktop. Sign in with the administrator account you created.\n"
                      "Quit the desktop application or press Ctrl+C here to stop this local session.", flush=True)
                wait_session(child, desktop, state)
            elif requests is not None:
                wait_browser_session(child, state, env, base, requests)
            else:
                wait_child(child)
            if child.returncode:
                raise StartupError(f"The server exited unexpectedly. See {log}.")
        finally:
            if desktop is not None:
                stop_desktop(desktop)
            if desktop_output is not None:
                desktop_output.close()
            child.stdin.close()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            stop_child(child)


def desktop_profile(state: Path) -> Path:
    profile = state / 'desktop-profile'
    if sys.platform != 'darwin':
        return profile
    app_data = Path.home() / 'Library/Application Support'
    resolved = state.resolve()
    reserved = [(app_data / name).resolve() for name in ('SoduWork', 'soduwork')]

    def inside_installed(candidate: Path) -> bool:
        parts = tuple(part.casefold() for part in candidate.resolve().parts)
        return any(parts[:len(root.parts)] == tuple(part.casefold() for part in root.parts)
                   for root in reserved)

    def validate(candidate: Path) -> None:
        # Validate before launch_desktop creates directories or writes configuration.
        if inside_installed(candidate):
            raise StartupError('The source desktop profile resolves inside installed client data. '
                               'Choose an independent --data-dir or repair the development directory link; '
                               'existing data was not changed.')
        if os.path.lexists(candidate) and not candidate.is_dir():
            raise StartupError('The source desktop profile is not an existing directory. '
                               'Repair the profile path; existing data was not changed.')

    if inside_installed(state) or inside_installed(profile):
        # Keep Hub data in place. Only the source desktop profile moves out
        # of the installed client's namespace, including custom state paths.
        default = (app_data / 'SoduWork/source-service').resolve()
        same_default = resolved == default or (
            resolved.exists() and default.exists() and resolved.samefile(default))
        if same_default:
            # Preserve the existing default profile and its enrolled credentials.
            profile = app_data / 'SoduWork Development/source-service-desktop'
        else:
            # Preserve the upstream identity, including case on sensitive volumes.
            namespace = hashlib.sha256(os.fsencode(resolved)).hexdigest()[:20]
            development = app_data / 'SoduWork Development'
            profile = development / ('source-service-desktop-' + namespace)
            validate(profile)
            legacy = development / 'source-service-desktops' / namespace
            if not os.path.lexists(profile) and os.path.lexists(legacy):
                validate(legacy)
                if legacy.is_symlink() or legacy.is_junction():
                    raise StartupError('The previous source desktop profile must be a real directory. '
                                       'Repair the profile path; existing data was not changed.')
                # Reuse a prior development profile without moving or merging files.
                profile = legacy
    validate(profile)
    return profile


def activation_record(state: Path) -> bytes:
    try:
        with (desktop_profile(state) / "source-workspace-activation.json").open("rb") as stream:
            return stream.read(513)
    except FileNotFoundError:
        return b""


def request_workspace_activation(state: Path) -> bool:
    """Ask only the running desktop for this profile to show its workspace."""
    try:
        raw = activation_record(state)
        if len(raw) > 512:
            return False
        record = json.loads(raw)
        if not isinstance(record, dict):
            return False
        port, token = record.get("port"), record.get("token")
        if type(port) is not int or not 1 <= port <= 65535:
            return False
        if not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{64}", token):
            return False
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as client:
            client.settimeout(2)
            client.connect(("127.0.0.1", port))
            client.send(b"open-workspace " + token.encode("ascii"))
            return client.recv(32) == b"opened"
    except (StartupError, OSError, ValueError):
        return False


def launch_desktop(state: Path, client: Path, env: dict, base: str, output, *,
                   preview_flow: bool = False, preview_onboarding: bool = False) -> subprocess.Popen:
    """The source session owns a separate profile and never rewrites an installed client."""
    profile = desktop_profile(state)
    profile.mkdir(parents=True, exist_ok=True, mode=0o700)
    (profile / 'hub-endpoint.json').write_text(json.dumps({'hub': base}), encoding='utf-8')
    config = profile / 'chat-config.json'
    if not config.exists():
        work = state / 'workspaces'
        work.mkdir(parents=True, exist_ok=True)
        with config.open('x', encoding='utf-8') as stream:
            json.dump({'workDir': str(work)}, stream)
    desktop_env = {key: value for key, value in env.items()
                   if key not in {'ADMIN_USER', 'ADMIN_PASS', 'AUTH_SECRET', 'DATABASE_URL'}
                   and not key.upper().startswith('CONNECTOR_')}
    codex_home = os.environ.get('CODEX_HOME', '').strip()
    if codex_home:
        desktop_env['CODEX_HOME'] = os.path.abspath(os.path.expanduser(codex_home))
    elif sys.platform == 'win32':
        # Preserve explicit and older source logins when Runner restores its isolated profile.
        legacy = state / 'home/.codex'
        desktop_env['CODEX_HOME'] = str(legacy if (legacy / 'auth.json').is_file() else Path.home() / '.codex')
    # Explicit diagnostic output is desktop-only; do not broaden the Hub environment allowlist.
    if os.environ.get('SODUWORK_LOCAL_FORK') == '1':
        for key in ('SODUWORK_LOCAL_FORK', 'SODUWORK_FORK_SHARED', 'SODUWORK_FORK_WORKTREE',
                    'SODUWORK_FORK_MEMORY', 'SODUWORK_FORK_RECALL'):
            if os.environ.get(key) == '1':
                desktop_env[key] = '1'
    if os.environ.get('SODUWORK_REQUIREMENT_DIAGNOSTICS_DIR'):
        desktop_env['SODUWORK_REQUIREMENT_DIAGNOSTICS_DIR'] = os.environ['SODUWORK_REQUIREMENT_DIAGNOSTICS_DIR']
    if sys.platform == 'win32':
        # The shell caches Known Folders per process. Capture the original application
        # paths before Electron starts with the login session used by native file pickers.
        paths = isolated_paths(desktop_env)
        if paths.get('documents'):
            desktop_env['SODUWORK_SOURCE_WINDOWS_PATHS'] = json.dumps(paths)
            desktop_env['USERPROFILE'] = str(Path.home())
            for key in ('HOMEDRIVE', 'HOMEPATH', 'HOMESHARE', 'APPDATA', 'LOCALAPPDATA',
                        'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'):
                if os.environ.get(key):
                    desktop_env[key] = os.environ[key]
        else:
            print('Could not resolve the Windows source workspace folders. '
                  'Starting with the existing isolated desktop profile.', file=sys.stderr)
    elif sys.platform == 'darwin':
        # macOS resolves the user's default Keychain through HOME. Isolate the
        # application profile, not the native desktop's operating-system home.
        desktop_env['HOME'] = str(Path.home())
    elif sys.platform.startswith('linux'):
        # Secret Service and desktop integration belong to the user's login
        # session. Keep only the application profile isolated; the service's
        # synthetic HOME/XDG paths must not select a different keyring.
        desktop_env['HOME'] = str(Path.home())
        for key in ('XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
                    'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS'):
            desktop_env.pop(key, None)
            if key in os.environ:
                desktop_env[key] = os.environ[key]
        # Electron uses these to select the secure-storage and display backends.
        # Do not inherit unrelated credentials or force Wayland on X11 sessions.
        for key in ('XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION', 'XDG_SESSION_TYPE',
                    'XDG_SESSION_DESKTOP', 'KDE_SESSION_VERSION', 'KDE_FULL_SESSION',
                    'GNOME_DESKTOP_SESSION_ID'):
            if key in os.environ:
                desktop_env[key] = os.environ[key]
    desktop_env.update(SODUWORK_USER_DATA=str(profile), VIRTUAL_ENV=str(state / 'venv'),
                       SODUWORK_SOURCE_SESSION='1')
    bin_dir = state / 'venv' / ('Scripts' if os.name == 'nt' else 'bin')
    # Bind Runner to the interpreter prepared for this exact source instance.
    # The desktop must not infer executable ownership from an inherited PATH.
    desktop_env['SODUWORK_SOURCE_RUNNER_PYTHON'] = str(bin_dir / ('python.exe' if os.name == 'nt' else 'python'))
    desktop_env['PATH'] = str(bin_dir) + os.pathsep + desktop_env.get('PATH', '')
    for key in ('DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY'):
        if key in os.environ:
            desktop_env[key] = os.environ[key]
    import shutil
    command = [shutil.which('node'), str(client / 'scripts/start-client.cjs')]
    if preview_flow:
        command.append('--preview-flow')
    if preview_onboarding:
        command.append('--preview-onboarding')
    return subprocess.Popen(command, cwd=client,
                            env=desktop_env, stdin=subprocess.PIPE, stdout=output,
                            stderr=subprocess.STDOUT, **spawn_options())


@contextmanager
def browser_desktop_requests(state: Path):
    """Only the ready browser launcher consumes requests for this run and data directory."""
    with tempfile.TemporaryDirectory(prefix=".soduwork-desktop-", dir=state, ignore_cleanup_errors=True) as temp:
        requests = Path(temp)
        with exclusive(requests):
            yield requests


def browser_session_alive(requests: Path) -> bool:
    # Ignore directories left by a crashed launcher and links outside the private state.
    lock = requests / "service.lock"
    try:
        if lock.resolve() != lock or not lock.is_file():
            return False
        with exclusive(requests):
            return False
    except DataDirectoryInUse:
        return True
    except (OSError, RuntimeError):  # Unreadable paths and symlink loops are not live owners.
        return False


def attach_to_browser_session(state: Path) -> bool | None:
    """Return None for a desktop-first session or an owner without attach support."""
    requests = next((path for path in state.resolve().glob(".soduwork-desktop-*") if browser_session_alive(path)), None)
    if requests is None:
        return None

    ticket = requests / (secrets.token_hex(16) + ".request")
    opened, failed = ticket.with_suffix(".opened"), ticket.with_suffix(".failed")
    try:
        ticket.touch(exist_ok=False)
        print("正在请求原启动器打开桌面端 / Requesting desktop from the running Hub launcher. "
              "First-time desktop setup may take several minutes.", flush=True)
        deadline = time.monotonic() + 1800  # Allow cold dependency downloads to finish.
        while time.monotonic() < deadline and browser_session_alive(requests):
            if opened.exists():
                return True
            if failed.exists() or not ticket.exists():
                return False
            time.sleep(.25)
        return False
    except OSError:
        return False
    finally:
        for marker in (ticket, opened, failed):
            with suppress(OSError):
                marker.unlink(missing_ok=True)


def wait_browser_session(server, state: Path, env: dict, base: str, requests: Path) -> None:
    desktop = None
    previous_record = b""
    try:
        while server.poll() is None:
            try:
                tickets = [ticket for ticket in requests.glob("*.request")
                           if not ticket.with_suffix(".opened").exists() and not ticket.with_suffix(".failed").exists()]
            except OSError:
                tickets = []  # Transient filesystem errors must not interrupt the Hub.
            if tickets:
                opened = False
                try:
                    if desktop is None or desktop.poll() is not None:
                        if desktop is not None:
                            desktop.stdin.close()
                            desktop = None
                        client = prepare_desktop(state, state / "startup.log")
                        if server.poll() is not None:
                            break
                        if not any(ticket.is_file() for ticket in tickets):
                            continue  # The requesting terminal cancelled during setup.
                        previous_record = activation_record(state)
                        with (state / "desktop.log").open("ab") as output:
                            desktop = launch_desktop(state, client, env, base, output)
                    # Wait for this Electron run's endpoint, including on a cold start.
                    deadline = time.monotonic() + 45
                    while server.poll() is None and desktop.poll() is None and time.monotonic() < deadline:
                        if activation_record(state) != previous_record and request_workspace_activation(state):
                            opened = True
                            break
                        time.sleep(.2)
                except (StartupError, OSError, subprocess.SubprocessError) as exc:
                    print(f"Could not open the attached desktop: {exc}", file=sys.stderr, flush=True)
                for ticket in tickets:
                    try:
                        if ticket.is_file():
                            ticket.with_suffix(".opened" if opened else ".failed").touch(exist_ok=False)
                    except OSError as exc:
                        # A sharing violation or a cancelled caller must not stop the Hub.
                        print(f"Could not acknowledge a desktop request: {exc}", file=sys.stderr, flush=True)
                        with suppress(OSError):
                            ticket.unlink(missing_ok=True)
            try:
                server.wait(timeout=.5)
            except subprocess.TimeoutExpired:
                pass
    finally:
        if desktop is not None:
            stop_desktop(desktop)


def stop_desktop(desktop: subprocess.Popen) -> None:
    desktop.stdin.close()
    with suppress(subprocess.TimeoutExpired):
        desktop.wait(timeout=5)
    stop_child(desktop)


def wait_session(server: subprocess.Popen, desktop: subprocess.Popen, state: Path) -> None:
    while server.poll() is None:
        try:
            code = desktop.wait(timeout=.5)
        except subprocess.TimeoutExpired:
            continue
        if code:
            raise StartupError(f"The desktop application exited (code {code}). See {state / 'desktop.log'}; "
                               "you can retry without --desktop to use the management page.")
        return


def main(argv=None) -> int:
    if sys.platform == "win32":
        # Redirected Windows output can use a legacy code page. Keep its encoding
        # while ensuring bilingual diagnostics and Unicode paths cannot abort startup.
        for stream in (sys.stdout, sys.stderr):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=default_state(), help="New empty directory, or this launcher's existing directory")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="HTTP port (default: 18989)")
    parser.add_argument("--host", default="127.0.0.1",
                        help="Bind address (default: loopback only; pass a LAN IP to expose on your network)")
    parser.add_argument("--admin-user", default="admin", help="Administrator username for first initialization")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--desktop", action="store_true", help="Also install and open the desktop client with an isolated profile")
    parser.add_argument("--preview-flow", action="store_true", help="Replay the flow guide on a fresh --desktop launch")
    parser.add_argument("--preview-onboarding", action="store_true",
                        help="Replay the first-use wizard after sign-in on a fresh --desktop launch")
    parser.add_argument("--connector-route", nargs=2, action="append", metavar=("MCP_URL", "OIDC_ISSUER"),
                        help="Allow this exact HTTPS MCP resource and OIDC issuer on private networks (repeatable)")
    parser.add_argument("--connector-bindings", type=Path, help="Private managed connector policy JSON for the local Hub")
    parser.add_argument("--connector-secrets-dir", type=Path, help="Private directory of files referenced by that policy")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Check prerequisites and HTTP port availability without installing or changing files")
    mode.add_argument("--prepare-only", action="store_true", help="Install dependencies and build the UI, without starting a service or asking for a password")
    mode.add_argument("--prepare-runtime", choices=("electron", "portablegit"),
                      help="Prepare only the selected desktop runtime in this instance without starting a service")
    parser.add_argument("--password-stdin", action="store_true", help="Read the first administrator password from stdin, never arguments or a file")
    args = parser.parse_args(argv)
    if args.preview_flow and not args.desktop:
        parser.error("--preview-flow requires --desktop")
    if args.preview_onboarding and not args.desktop:
        parser.error("--preview-onboarding requires --desktop")
    if not 1024 <= args.port <= 65535:
        parser.error("--port must be between 1024 and 65535")
    if not args.admin_user.strip() or len(args.admin_user) > 64:
        parser.error("--admin-user must contain 1-64 non-blank characters")
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, signal.default_int_handler)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        check_source_checkout(ROOT)
        state = args.data_dir.expanduser().resolve()
        args.connector_paths = connector_paths(args, state)
        if args.prepare_runtime == 'portablegit' and sys.platform != 'win32':
            raise StartupError('PortableGit is only available on Windows.')
        if args.desktop or args.prepare_runtime:
            check_desktop_session(require_display=not args.prepare_runtime)
        if args.check:
            profile = desktop_profile(state) if args.desktop else None
            dependency_report(desktop=args.desktop)
            check_windows_source_paths(args.data_dir.expanduser(), source_copy_targets(), probe=False)
            if profile is not None:
                print(f'Desktop profile: {profile}')
            assert_available(args.host, args.port)
            print(f"Port {args.port} is free.")
            print("Prerequisites are ready. First-time setup needs internet access; no files were changed.")
            return 0
        check_dependencies()
        # Never turn a source/runtime directory into this launcher's managed copy.
        if state.is_relative_to(ROOT) or state in ROOT.parents or state == Path.home():
            raise StartupError("Use a dedicated data directory outside the source checkout, not your home or repository root.")
        config = initialize(state, args.admin_user.strip())
        with exclusive(state):
            print(f"数据目录 / Data directory: {state}\n详细日志 / Detailed log: {state / 'startup.log'}\n"
                  "首次启动需要联网下载依赖，可能需要数分钟。已完成的步骤会复用，请勿重复启动。\n"
                  "First setup downloads dependencies and can take several minutes. Completed steps are reused.", flush=True)
            if args.prepare_runtime:
                prepare_desktop(state, state / 'startup.log', runtime=args.prepare_runtime)
                print(f"已完成运行时准备 / Finished preparing {args.prepare_runtime}.")
                return 0
            if args.prepare_only:
                prepare(state, state / 'startup.log')
                if args.desktop:
                    prepare_desktop(state, state / 'startup.log')
                print("Preparation complete. Run the same command without --prepare-only to start SoduWork.")
                return 0
            if not args.connector_route:
                args.connector_route = saved_connector_routes(state)
                if args.connector_route:
                    args.connector_paths = connector_paths(args, state)
            serve(state, config, args)
        return 0
    except DataDirectoryInUse as exc:
        if args.preview_flow or args.preview_onboarding:
            flag = '--preview-onboarding' if args.preview_onboarding else '--preview-flow'
            print(f"{flag} requires a new session. Stop the existing launcher before retrying.", file=sys.stderr)
            return 1
        if args.connector_paths:
            print("Stop the running Hub before starting it with connector settings.", file=sys.stderr)
            return 1
        if args.desktop and not (args.prepare_only or args.prepare_runtime):
            try:
                attached = attach_to_browser_session(state)
            except KeyboardInterrupt:
                print("\nDesktop request cancelled.", file=sys.stderr)
                return 130
            if attached is not None:
                if attached:
                    print("桌面端已连接到原 Hub / Opened the desktop on the running Hub.", flush=True)
                    return 0
                print("追加桌面端失败，请查看原启动终端和 desktop.log 后重试。\n"
                      "Could not open the attached desktop. Check the original launcher and desktop.log, then retry.",
                      file=sys.stderr)
                return 1
            if request_workspace_activation(state):
                print("已唤起现有桌面工作区 / Reopened the existing desktop workspace.", flush=True)
                return 0
            print("桌面端未确认打开工作区。如果首次启动仍在进行，请等待原启动终端完成后再试。"
                  "若桌面端已就绪，请点击托盘图标。如需重启，请在原启动终端按 Ctrl+C，"
                  "等待服务停止后，再用相同数据目录运行带 --desktop 的启动命令。\n"
                  "The desktop did not confirm opening the workspace. If startup is still in progress, "
                  "wait for it to finish in the original terminal and try again. If the desktop is ready, "
                  "click its tray icon. To restart, "
                  "press Ctrl+C in the original terminal, wait for shutdown, then run the launcher "
                  "with --desktop and the same data directory.", file=sys.stderr)
        else:
            print(str(exc), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nSoduWork stopped. Your data is retained.")
        return 130 if args.prepare_runtime else 0
    except (StartupError, OSError, subprocess.SubprocessError) as exc:
        print(f"\nSoduWork 启动未完成 / SoduWork could not start: {exc}\n"
              "修正上方问题后，重新运行同一个启动文件；无需删除数据或重装整个工程。\n"
              "Fix the reported issue and run the same launcher again. See docs/getting-started.md.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
