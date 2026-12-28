"""Versioned interpreters and per-Agent package directories on a single Runner."""
from __future__ import annotations

import json
import platform
import re
import shutil
import sys
import tarfile
import tempfile
import threading
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

from ..agent_catalog import PINNED_TOOLCHAINS, valid_runtime_id

_PREPARE_LOCKS: dict[tuple[str, str, str], threading.Lock] = {}
_PREPARE_GUARD = threading.Lock()
_INSTALLING = ContextVar("agent_install_environment", default=None)


def _base():
    from .local_base import _data_root
    return Path(_data_root()).resolve() / "agent-runtimes"


def agent_root(key):
    if not valid_runtime_id(key):
        raise ValueError("Invalid Agent id")
    directory = _base() / "by-agent" / key
    if directory.resolve() != directory:
        raise ValueError("Unexpected Agent environment directory")
    return directory


def install_lock(key):
    return package_lock(agent_root(key))


@contextmanager
def package_lock(root):
    from .runner_admission_journal import acquire_owner_lock, release_owner_lock
    root.mkdir(parents=True, exist_ok=True)
    try:
        handle = acquire_owner_lock(root / "install.lock", uuid.uuid4().hex)
    except BlockingIOError as exc:
        raise RuntimeError("此底座正在另一安装任务中，请稍后重新探测。") from exc
    try:
        yield
    finally:
        release_owner_lock(handle)


def target():
    arch = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(platform.machine().lower(), "")
    return sys.platform + "-" + arch


def recipe(key):
    from ..agent_catalog import AGENTS
    spec = (AGENTS.get(key) or {}).get("install", {})
    if spec.get("installer") == "npm":
        return "node", spec.get("nodeVersion", "22.23.3")
    if spec.get("pythonPackage"):
        return "python", spec["pythonVersion"]
    return "", ""


def description(key, *, executable=""):
    from ..agent_catalog import AGENTS
    spec = (AGENTS.get(key) or {}).get("install", {})
    family, version = recipe(key)
    if family:
        host = target()
        result = {"scope": "agent", "runtime": family, "version": version,
                  "supported": host in PINNED_TOOLCHAINS.get(family, {}).get(version, {})
                  and (not spec.get("platforms") or host in spec["platforms"])}
        # A CLI can stay at the same version across Node upgrades. An external
        # override must not inherit the private installation's update status.
        if family == "node" and executable and (binding := _binding(key, executable=executable)):
            result["installedVersion"] = binding["version"]
        elif family == "python" and executable:
            from .agent_python_packages import interpreter_version
            if installed := interpreter_version(key, executable):
                result["installedVersion"] = installed
        return result
    return {"scope": ("service" if key == "museapp" else "native" if spec.get("nativeRelease")
                      or spec.get("installer") == "managed" else "external")}


def _paths(root, family):
    if family == "node":
        if sys.platform == "win32":
            return root / "node.exe", root / "node_modules/npm/bin/npm-cli.js"
        return root / "bin/node", root / "lib/node_modules/npm/bin/npm-cli.js"
    return (root / ("python.exe" if sys.platform == "win32" else "bin/python3"),)


def _release(family, version, host):
    asset = PINNED_TOOLCHAINS.get(family, {}).get(version, {}).get(host)
    if not asset:
        raise ValueError(f"没有适用于 {host} 的 {family} {version} 发行包。")
    if family == "python":
        name = f"cpython-{version}%2B20261009-{asset['target']}-install_only_stripped.tar.gz"
        return (f"https://github.com/astral-sh/python-build-standalone/releases/download/20261009/{name}",
                asset["sha256"], "python")
    folder = f"node-v{version}-{host.replace('win32-', 'win-')}"
    name = folder + (".zip" if host.startswith("win32-") else ".tar.gz")
    return f"https://nodejs.org/dist/v{version}/{name}", asset, folder


def version_for(key, *, installed=False):
    if installed and installing_key() != key and (binding := _binding(key)):
        return binding["version"]
    return recipe(key)[1]


def interpreter(key, *, installed=False):
    family, _ = recipe(key)
    if not family:
        return ()
    version = version_for(key, installed=installed)
    root = _base() / "toolchains" / family / version / target()
    try:
        record = json.loads((root / "active.json").read_text(encoding="utf8"))
        if re.fullmatch(r"dist-[0-9a-f]{32}", record["directory"]):
            folder = _release(family, version, target())[2]
            return _paths(root / record["directory"] / folder, family)
    except (OSError, KeyError, ValueError, TypeError):
        pass
    return _paths(root, family)


def ensure(key, say):
    """Publish only a complete distribution; interpreter paths also back Python venvs."""
    from .managed_agents import _atomic_json, _download
    family, version = recipe(key)
    host = target()
    url, digest, folder = _release(family, version, host)
    root = _base() / "toolchains" / family / version / host
    # Locks are scoped to a pinned distribution. A cold Python install must
    # not stall another provider that needs Node, or another version of Node.
    with _PREPARE_GUARD:
        lock = _PREPARE_LOCKS.setdefault((family, version, host), threading.Lock())
    with lock:
        existing = interpreter(key)
        if all(p.is_file() for p in existing):
            return existing
        root.mkdir(parents=True, exist_ok=True)
        stage = root / ("dist-" + uuid.uuid4().hex)
        stage.mkdir()
        try:
            # Install directly at its permanent path. On Windows antivirus may
            # hold mapped executables open; publish only the small JSON receipt.
            with tempfile.TemporaryDirectory(prefix="download-", dir=root) as tmp:
                archive = Path(tmp) / "distribution"
                say(f"正在准备 {family} {version}（{host}）和底座独立依赖目录。")
                _download(url, archive, digest, say, name=family, max_bytes=256 * 1024 * 1024)
                if url.endswith(".zip"):
                    from .acp_native_packages import _unpack
                    _unpack(archive, stage)
                else:
                    with tarfile.open(archive, "r:gz") as package:
                        package.extractall(stage, filter="data")
            paths = _paths(stage / folder, family)
            if not all(p.is_file() for p in paths):
                raise ValueError("运行时发行包缺少解释器或包管理器。")
            _atomic_json(root / "active.json", {"directory": stage.name})
            return paths
        except BaseException:
            shutil.rmtree(stage)
            raise


def _binding(key, *, executable=""):
    try:
        root = agent_root(key) / "npm"
        record = json.loads((root / "active.json").read_text(encoding="utf8"))
        if (isinstance(record, dict) and isinstance(record.get("directory"), str)
                and re.fullmatch(r"release-[a-f0-9]{32}", record["directory"])
                and isinstance(record.get("version"), str) and re.fullmatch(r"\d+\.\d+\.\d+", record["version"])):
            if not executable or under(executable, root / record["directory"]):
                return record
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def prefix(key):
    current = _INSTALLING.get()
    if current and current[0] == key:
        return current[1]
    record = _binding(key)
    return agent_root(key) / "npm" / (record["directory"] if record else "uninstalled")


def under(path, directory):
    return bool(path) and Path(path).absolute().is_relative_to(directory)


@contextmanager
def staging_npm(key):
    from .managed_agents import _atomic_json, _atomic_write
    base = agent_root(key) / "npm"
    directory = base / ("release-" + uuid.uuid4().hex)
    directory.mkdir(parents=True)
    published = False
    receipt = base / "active.json"

    def read_receipt() -> bytes | None:
        # A damaged receipt must not block repair. Keep its exact bytes for
        # change detection and rollback, even when it cannot be decoded.
        try:
            return receipt.read_bytes()
        except FileNotFoundError:
            return None

    def publish(*, verify=None):
        nonlocal published
        record = {"directory": directory.name, "version": recipe(key)[1]}
        if verify and read_receipt() != previous:
            raise RuntimeError("安装选择已更改，请重新探测。")
        _atomic_json(receipt, record)
        published = True
        if verify:
            # Still under install_lock. Resolve via the actual receipt, without
            # the stage override. Never delete a possibly active release.
            reset = _INSTALLING.set(None)
            try:
                verify()
                if _binding(key) != record:
                    raise RuntimeError("安装选择已更改，请重新探测。")
            except BaseException:
                if _binding(key) == record:
                    if previous is None:
                        receipt.unlink()
                    else:
                        _atomic_write(receipt, previous)
                    published = False
                raise
            finally:
                _INSTALLING.reset(reset)

    token = _INSTALLING.set((key, directory))
    try:
        previous = read_receipt() if key == "codex" else None
        yield publish
    finally:
        _INSTALLING.reset(token)
        if not published:
            shutil.rmtree(directory)


def owns_npm(key):
    return bool(_binding(key))


def remove_npm(key):
    base = agent_root(key) / "npm"
    active = prefix(key)
    for directory in sorted(base.glob("release-*"), key=lambda path: path == active):
        if re.fullmatch(r"release-[a-f0-9]{32}", directory.name) and directory.resolve() == directory:
            shutil.rmtree(directory)
    (base / "active.json").unlink(missing_ok=True)


def installing_key():
    value = _INSTALLING.get()
    return value[0] if value else ""
