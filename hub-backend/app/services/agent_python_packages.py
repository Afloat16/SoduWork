"""Install a reviewed Python ACP wheel into a private, versioned virtual environment."""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import uuid
from pathlib import Path
from urllib.parse import urlsplit

_ENV_NAME = re.compile(r"env-[0-9a-f]{32}")
RETIRED_QWENPAW = "qwenpaw"
_QWENPAW_RECEIPT = {
    "version": "2.3.0.post1", "pythonVersion": "3.12.15",
    "sha256": "dffb8d4cd548eeea0e91fe9abaf761b8162bb94c95556659b4b91688409727ac",
}


def validate_package(spec, bins):
    pkg = spec.get("pythonPackage")
    if not isinstance(pkg, dict):
        raise ValueError("Expected a Python wheel declaration")
    name, version, command = (pkg.get(field) for field in ("name", "version", "command"))
    if (not isinstance(name, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name)
            or not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:\.post\d+)?", version)
            or not isinstance(command, str) or command not in bins or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", command)
            or not re.fullmatch(r"3\.\d+\.\d+", str(spec.get("pythonVersion", "")))):
        raise ValueError("Invalid pinned Python wheel or console command")
    extras = pkg.get("extras", [])
    if not isinstance(extras, list) or any(not isinstance(v, str) or not re.fullmatch(r"[a-z0-9-]+", v) for v in extras):
        raise ValueError("Invalid Python wheel extras")
    filename = f"{name.replace('-', '_')}-{version}-py3-none-any.whl"
    url = urlsplit(str(pkg.get("url", "")))
    if (url.scheme != "https" or url.netloc != "files.pythonhosted.org" or url.query or url.fragment
            or not re.fullmatch(r"/packages/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{60}/" + re.escape(filename), url.path)
            or not re.fullmatch(r"[0-9a-f]{64}", str(pkg.get("sha256", "")))):
        raise ValueError("Invalid Python wheel source or digest")


def _root(key):
    from . import agent_environments
    expected = agent_environments.agent_root(key) / "python"
    if expected.resolve() != expected:
        raise ValueError("Python 环境目录存在路径重定向。")
    return expected


def _scripts(venv):
    return venv / ("Scripts" if sys.platform == "win32" else "bin")


def _binary(venv, name):
    return _scripts(venv) / (name + (".exe" if sys.platform == "win32" else ""))


def _receipt(root):
    try:
        path = root / "active.json"
        if path.resolve() != path:
            return {}
        data = json.loads(path.read_text(encoding="utf8"))
        if (isinstance(data, dict) and _ENV_NAME.fullmatch(str(data.get("env", "")))
                and isinstance(data.get("version"), str)):
            return data
    except (OSError, ValueError, RuntimeError):
        pass
    return {}


def current(key, spec):
    pkg = spec.get("pythonPackage")
    if not pkg:
        return None
    try:
        root = _root(key)
        record = _receipt(root)
        if record:
            exe = _binary(root / record["env"], pkg["command"])
            if exe.resolve() == exe and exe.is_file() and (sys.platform == "win32" or os.access(exe, os.X_OK)):
                return str(exe), record["version"]
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def interpreter_version(key, executable):
    """Only the selected environment's own receipt identifies its Python version."""
    try:
        venv = Path(executable).absolute().parent.parent
        if not _ENV_NAME.fullmatch(venv.name) or venv.parent != _root(key):
            return ""
        record = _receipt(venv.parent)
        version = record.get("pythonVersion")
        if record.get("env") == venv.name and re.fullmatch(r"3\.\d+\.\d+", str(version)):
            return version
    except (OSError, RuntimeError, ValueError):
        pass
    return ""


def owns_install(key):
    try:
        root = _root(key)
        record = _receipt(root)
        if key == RETIRED_QWENPAW:
            if not all(record.get(k) == v for k, v in _QWENPAW_RECEIPT.items()):
                return False
            env = root / record["env"]
            return env.resolve() == env
        return bool(record)
    except (OSError, RuntimeError, ValueError):
        return False


def _clean_environment(env):
    previous = env.get("VIRTUAL_ENV")
    if previous:
        old_bins = {os.path.normcase(str(Path(previous) / folder)) for folder in ("bin", "Scripts")}
        env["PATH"] = os.pathsep.join(part for part in env.get("PATH", "").split(os.pathsep)
                                      if os.path.normcase(part.strip('"')) not in old_bins)
    for name in list(env):
        if name.upper().startswith("PYTHON") or name.upper() in {"VIRTUAL_ENV", "__PYVENV_LAUNCHER__"}:
            env.pop(name)
    env.update(PYTHONNOUSERSITE="1", PYTHONUTF8="1", PYTHONIOENCODING="utf-8")


def bind_environment(env, key, executable):
    """Only SoduWork-managed console scripts inherit their own venv and child PATH."""
    exe = Path(executable).absolute()
    venv = exe.parent.parent
    if not _ENV_NAME.fullmatch(venv.name) or venv.parent != _root(key) or exe.parent != _scripts(venv):
        return
    if exe.resolve() != exe:
        return
    _clean_environment(env)
    env["VIRTUAL_ENV"] = str(venv)
    env["PATH"] = os.pathsep.join([str(exe.parent), env.get("PATH", "")])


def uninstall(key):
    from .runner_admission_journal import acquire_owner_lock, release_owner_lock

    root = _root(key)
    if not owns_install(key):
        return False, "找不到该执行机的受管安装记录。"
    try:
        lock = acquire_owner_lock(root / "install.lock", uuid.uuid4().hex)
    except BlockingIOError:
        return False, "此底座已有安装任务正在运行，请等待后重新探测。"
    try:
        if not owns_install(key):
            return False, "找不到该执行机的受管安装记录。"
        active_name = _receipt(root)["env"]
        for directory in sorted(root.glob("env-*"), key=lambda path: path.name == active_name):
            if _ENV_NAME.fullmatch(directory.name) and directory.resolve() == directory and directory.is_dir():
                shutil.rmtree(directory)
        (root / "active.json").unlink(missing_ok=True)
        return True, "已卸载该底座的私有 Python 环境。"
    finally:
        release_owner_lock(lock)


def manage(key, spec, action, say, run, probe):
    from . import agent_environments
    from .managed_agents import _atomic_json, _download
    from .runner_admission_journal import acquire_owner_lock, release_owner_lock
    if action == "uninstall":
        return uninstall(key)
    root, pkg = _root(key), spec["pythonPackage"]
    version = pkg["version"]
    if action == "check":
        active = current(key, spec)
        return True, f"管理页版本 {version}，当前私有安装为 {active[1] if active else '未安装'}。"
    if action not in {"install", "update"}:
        raise ValueError("Unsupported Python Agent action")
    root.mkdir(parents=True, exist_ok=True)
    try:
        lock = acquire_owner_lock(root / "install.lock", uuid.uuid4().hex)
    except BlockingIOError:
        return False, "此底座已有安装任务正在运行，请等待后重新探测。"
    try:
        (python,) = agent_environments.ensure(key, say)
        active = current(key, spec)
        record = _receipt(root)
        if active and record.get("sha256") == pkg["sha256"] and record.get("pythonVersion") == spec["pythonVersion"]:
            if not probe(active[0]):
                return True, f"已安装 {pkg['name']} {version} 并通过 ACP 握手。"
        # Console entry points embed the absolute interpreter path. Build at the final
        # location and publish only the small receipt after checking the complete venv.
        venv = root / ("env-" + uuid.uuid4().hex)
        venv.mkdir()
        try:
            env = dict(os.environ)
            _clean_environment(env)
            for name in list(env):
                if name.upper().startswith("PIP_"):
                    env.pop(name)
            env["PIP_CONFIG_FILE"] = os.devnull
            with tempfile.TemporaryDirectory(prefix="wheel-", dir=root) as work:
                wheel = Path(work) / urlsplit(pkg["url"]).path.rsplit("/", 1)[1]
                say(f"正在校验 {pkg['name']} {version} 并创建独立 Python 环境。")
                _download(pkg["url"], wheel, pkg["sha256"], say, name=pkg["name"], max_bytes=256 * 1024 * 1024)
                def execute(args, timeout, issue):
                    if run(args, cwd=work, env=env, timeout=timeout)[0] != 0:
                        raise RuntimeError(issue)
                execute([str(python), "-I", "-m", "venv", str(venv)], 180, "无法建立底座独立 Python 环境。")
                exe = _binary(venv, pkg["command"])
                bind_environment(env, key, exe)
                pip = [str(_binary(venv, "python")), "-I", "-m", "pip", "--isolated", "--require-virtualenv",
                       "--no-input", "--disable-pip-version-check", "--no-cache-dir"]
                name = pkg["name"] + ("[" + ",".join(pkg["extras"]) + "]" if pkg.get("extras") else "")
                say("正在私有环境安装并检查 Python 依赖。")
                execute([*pip, "install", "--no-user", "--prefix", str(venv), "--index-url", "https://pypi.org/simple",
                         name + " @ " + wheel.as_uri()], 1200, "Python 依赖安装失败，请检查执行机网络和平台兼容性。")
                execute([*pip, "check"], 90, "Python 依赖版本冲突，请重新检查安装。")
            if not exe.is_file() or exe.resolve() != exe:
                raise RuntimeError("找不到安装包声明的 Python 执行程序。")
            if issue := probe(str(exe)):
                raise RuntimeError(issue)
            _atomic_json(root / "active.json", {"env": venv.name, "version": version, "sha256": pkg["sha256"],
                                                "pythonVersion": spec["pythonVersion"]})
        except BaseException:
            shutil.rmtree(venv)
            raise
        return True, f"已安装 {pkg['name']} {version} 并通过 ACP 握手。"
    finally:
        release_owner_lock(lock)
