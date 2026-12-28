"""Native Node/npm pairs and writable, Runner-owned Agent installations.

Discovery is read-only. Installation never changes the system npm configuration,
Node executable or permissions; its prefix/cache live beside the Runner data.
"""
from __future__ import annotations

import functools
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from contextlib import nullcontext
from pathlib import Path

from . import agent_environments
from .agent_version_probe import probe as cached_probe

NODE_MINIMUMS = {
    "pi": (22, 19, 0),
    "qwen": (22, 15, 0),
    "codex-harness": (20, 0, 0),
    "dsh": (22, 15, 0),
    "codex": (20, 0, 0),
    "kimi": (22, 19, 0),
}
_INSTALL_LOCK = threading.RLock()
# Reuse successful Node/npm metadata across the default two-minute sweeps.
# The probe key still tracks executables, CLI scripts, environment and npmrc.
_RUNTIME_PROBE_TTL = 300
_NODE_IDENTITY = """(() => {
  const identity = {node:process.versions.node, electron:!!process.versions.electron,
                    platform:process.platform, arch:process.arch, libc:''};
  if (process.platform === 'linux') {
    try {
      process.report.excludeNetwork = true;
      const report = process.report.getReport();
      identity.libc = report.header.glibcVersionRuntime ? 'glibc' :
        (report.sharedObjects || []).some(p => /(?:libc\\.musl-|ld-musl-)/.test(p)) ? 'musl' : '';
    } catch (_) {}
  }
  return JSON.stringify(identity);
})()"""


def serial_install(fn):
    @functools.wraps(fn)
    def run(*args, **kwargs):
        # Staged installs hold their own provider lock. Legacy installs still
        # share one npm tree and must serialize mutations to that tree.
        if agent_environments.installing_key():
            return fn(*args, **kwargs)
        with _INSTALL_LOCK:
            return fn(*args, **kwargs)
    return run


def version_tuple(value: str) -> tuple[int, int, int]:
    match = re.search(r"(?:^|\s)v?(\d+)(?:\.(\d+))?(?:\.(\d+))?", str(value or ""))
    return tuple(int(match.group(i) or 0) for i in (1, 2, 3)) if match else (0, 0, 0)


def private_prefix(data_root: str = "", *, key: str = "", shared: bool = False) -> str:
    if owner := (key or (not shared and not data_root and agent_environments.installing_key())):
        return str(agent_environments.prefix(owner))
    if not data_root:
        from .local_base import _data_root
        data_root = _data_root()
    return os.path.join(os.path.abspath(data_root), "agent-runtimes", "npm")


def private_root(*, key: str = "", shared: bool = False) -> str:
    prefix = private_prefix(key=key, shared=shared)
    if not prefix:
        return ""
    return os.path.join(prefix, *(('node_modules',) if sys.platform == 'win32' else ('lib', 'node_modules')))


def private_bin_dir(prefix: str = "") -> str:
    prefix = prefix or private_prefix()
    return (prefix if sys.platform == "win32" else os.path.join(prefix, "bin")) if prefix else ""


def package_roots(legacy_root: str = "", *, key: str = "") -> list[str]:
    roots = [private_root(key=key)]
    if key and key != agent_environments.installing_key():
        roots.append(private_root(shared=True))
    return list(dict.fromkeys(p for p in (*roots, legacy_root) if p))


def package_entry(package: str, command: str, legacy_root: str = "", *, key: str = "") -> str:
    for root in package_roots(legacy_root, key=key):
        directory = Path(root).joinpath(*package.split("/"))
        try:
            info = json.loads((directory / "package.json").read_text(encoding="utf-8"))
            bins = info.get("bin") or {}
            entry = bins.get(command) if isinstance(bins, dict) else bins
            target = (directory / str(entry or "")).resolve()
            if entry and target.is_relative_to(directory.resolve()) and target.is_file():
                return str(target)
        except (OSError, ValueError, TypeError):
            pass
    return ""


def package_engine(package: str, legacy_root: str = "") -> str:
    for root in package_roots(legacy_root):
        try:
            info = json.loads(Path(root).joinpath(*package.split("/"), "package.json").read_text(encoding="utf-8"))
            return str((info.get("engines") or {}).get("node") or "")
        except (OSError, ValueError, TypeError):
            continue
    return ""


def private_bin(names, *, key: str = "") -> str:
    directories = [private_bin_dir(private_prefix(key=key))]
    if key and key != agent_environments.installing_key():
        directories.append(private_bin_dir(private_prefix(shared=True)))
    for directory in dict.fromkeys(directories):
        if found := _in_bin(directory, names):
            return found
    return ""


def isolated_bin(key, names):
    return _in_bin(private_bin_dir(private_prefix(key=key)), names)


def _in_bin(directory, names):
    if directory:
        for name in names:
            # npm's Windows shim without an extension is a POSIX shell script.
            # Only select a Windows executable or npm's Windows launcher here.
            suffixes = (".exe", ".cmd") if sys.platform == "win32" and not os.path.splitext(name)[1] else ("",)
            for suffix in suffixes:
                candidate = os.path.join(directory, name + suffix)
                if os.path.isfile(candidate) and (sys.platform == "win32" or os.access(candidate, os.X_OK)):
                    return candidate
    return ""


def clean_env() -> dict:
    env = dict(os.environ)
    env.pop("NODE_OPTIONS", None)
    env.pop("NODE_PATH", None)
    env.pop("ELECTRON_RUN_AS_NODE", None)
    return env


def _stamp(path: str):
    try:
        stat = os.stat(path)
        return stat.st_mtime_ns, stat.st_size
    except OSError:
        return 0, 0


def _run_probe(executable: str, args: list[str], timeout: int = 8) -> str:
    try:
        env = clean_env()
        is_npm = bool(args and Path(args[0]).name == "npm-cli.js")
        with tempfile.TemporaryDirectory(prefix="soduwork-npm-probe-") if is_npm else nullcontext() as cache:
            if cache:
                # Even npm root and --version can rotate a user's debug logs.
                for key in list(env):
                    if key.lower() in {"npm_config_cache", "npm_config_logs_dir"}:
                        env.pop(key)
                env.update(npm_config_cache=cache, npm_config_logs_dir=os.path.join(cache, "_logs"))
            result = subprocess.run(
                [executable, *args], env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
                text=True, encoding="utf-8", errors="replace",
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return result.stdout.strip()[:300] if result.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


def _probe(argv: tuple[str, ...], _stamps: tuple) -> str:
    return cached_probe(argv[0], list(argv[1:]), run=_run_probe, timeout=8, ttl=_RUNTIME_PROBE_TTL)


def _npm_cli(node: str, path_value: str) -> str:
    base = Path(node).parent
    candidates = [base / "node_modules/npm/bin/npm-cli.js",
                  base.parent / "lib/node_modules/npm/bin/npm-cli.js",
                  base.parent / "share/nodejs/npm/bin/npm-cli.js"]
    # The selected Node's own npm takes precedence. Avoid enumerating PATH ×
    # PATHEXT for every installed agent when this pair is already complete.
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    for name in ("npm.cmd", "npm") if os.name == "nt" else ("npm",):
        npm = shutil.which(name, path=path_value)
        if npm:
            real = Path(os.path.realpath(npm))
            if real.name == "npm-cli.js" and real.is_file():
                return str(real)
            candidate = Path(npm).parent / "node_modules/npm/bin/npm-cli.js"
            if candidate.is_file():
                return str(candidate)
    return ""


def resolve(*, minimum: tuple[int, int, int] = (22, 19, 0),
            fallback_minimum: tuple[int, int, int] = (0, 0, 0)) -> dict:
    """Find real Node, ignoring the Electron-backed desktop command shim.

    npm is always invoked as ``selected-node npm-cli.js``. A shebang or .cmd
    launcher must not silently select a different (possibly obsolete) Node.
    """
    path_value = os.environ.get("PATH", "")
    bundled = os.path.normcase(os.path.abspath(os.environ.get("SODUWORK_BUNDLED_NODE") or "."))
    candidates, seen = [], set()
    name = "node.exe" if os.name == "nt" else "node"
    from .agent_installation import known_bin_dirs
    for directory in [*path_value.split(os.pathsep), *known_bin_dirs()]:
        if not directory:
            continue
        node = os.path.abspath(os.path.join(directory.strip('"'), name))
        if not os.path.isfile(node):
            continue
        identity = os.path.normcase(os.path.realpath(node))
        if identity in seen or identity == bundled:
            continue
        seen.add(identity)
        # The POSIX shim is a script named node, not a native executable.
        try:
            with open(node, "rb") as stream:
                if stream.read(2) == b"#!":
                    continue
        except OSError:
            continue
        raw = _probe((node, "-p", _NODE_IDENTITY),
                     (_stamp(node),))
        try:
            info = json.loads(raw)
        except (ValueError, TypeError):
            continue
        if not isinstance(info, dict) or info.get("electron") or not info.get("node"):
            continue
        npm = _npm_cli(node, path_value)
        npm_version = _probe((node, npm, "--version"), (_stamp(node), _stamp(npm))) if npm else ""
        pair = {"nodePath": node, "node": "v" + str(info["node"]),
                "npmPath": npm, "npm": npm_version,
                "platform": str(info.get("platform") or ""), "arch": str(info.get("arch") or ""),
                "libc": str(info.get("libc") or "")}
        candidates.append(pair)
        if npm_version and version_tuple(pair["node"]) >= minimum:
            return pair
    # Preserve PATH precedence among suitable native pairs; a later modern
    # installation can rescue an obsolete Node at the front of PATH.
    compatible = [p for p in candidates if p["npm"] and version_tuple(p["node"]) >= fallback_minimum]
    return next(iter(compatible or [p for p in candidates if p["npm"]] or candidates), {})


def runtime_target(pair: dict | None = None, *, key: str = "") -> tuple[str, str]:
    """Native npm dependencies must match Node, including Rosetta installations."""
    if pair is None and key and (agent_environments.installing_key() == key or agent_environments.owns_npm(key)):
        system, _, arch = agent_environments.target().partition("-")
        return system, arch
    pair = resolve() if pair is None else pair
    system, arch = str(pair.get("platform") or ""), str(pair.get("arch") or "")
    if system == sys.platform and arch in {"x64", "arm64"}:
        return system, arch
    machine = platform.machine().lower()
    arch = "x64" if machine in {"amd64", "x86_64", "x64"} else "arm64" if machine in {"arm64", "aarch64"} else ""
    return sys.platform, arch


def configured_global_root() -> str:
    """Ask the installer's npm for its tree, including user/global npmrc prefixes."""
    pair = resolve()
    node, npm = pair.get("nodePath"), pair.get("npmPath")
    if not node or not npm:
        return ""
    # Reuse bounded, short-lived probes; npmrc edits must invalidate the cache.
    config_files = [str(Path.home() / ".npmrc"),
                    str(Path(node).parent / "etc/npmrc"),
                    str(Path(npm).parent.parent / "npmrc")]
    for key, value in os.environ.items():
        if key.lower() in ("npm_config_userconfig", "npm_config_globalconfig") and value:
            config_files.append(value)
    root = cached_probe(node, [npm, "root", "--global"], run=_run_probe,
                        files=config_files, timeout=8, ttl=_RUNTIME_PROBE_TTL)
    if not root or "\n" in root or "\r" in root or not os.path.isabs(root):
        return ""
    return os.path.normpath(root)


def environment(pair: dict, *, install: bool = False) -> dict:
    env = clean_env()
    node = str(pair.get("nodePath") or "")
    prefix = private_prefix()
    paths = ([os.path.dirname(node)] if node else [])
    if prefix:
        paths.append(private_bin_dir(prefix))
    elif os.name == "nt":
        from .local_base import _npm_root
        # npm installs .cmd launchers beside node_modules. A custom prefix (or
        # a desktop launched before PATH refresh) must still be usable at once.
        paths.append(os.path.dirname(_npm_root()))
    env["PATH"] = os.pathsep.join(dict.fromkeys(paths + env.get("PATH", "").split(os.pathsep)))
    if install and prefix:
        # A developer's cross-compilation settings must not select a foreign
        # native package for an installation on this execution machine.
        for key in list(env):
            if key.lower() in {"npm_config_arch", "npm_config_cpu", "npm_config_platform",
                               "npm_config_os", "npm_config_libc", "npm_config_target_arch",
                               "npm_config_target_platform"}:
                env.pop(key)
        # Explicit per-command config overrides inherited read-only/global
        # prefixes without persisting a user npmrc or touching system packages.
        env["NPM_CONFIG_PREFIX"] = prefix
        env["npm_config_prefix"] = prefix
        env["NPM_CONFIG_CACHE"] = os.path.join(prefix, "cache")
        env["npm_config_cache"] = env["NPM_CONFIG_CACHE"]
        system, arch = runtime_target(pair)
        if system in {"win32", "darwin", "linux"} and arch:
            # Environment precedence also overrides foreign targets in npmrc.
            for name, value in (("OS", system), ("CPU", arch)):
                env["NPM_CONFIG_" + name] = value
                env["npm_config_" + name.lower()] = value
            # A user npmrc can also request a foreign Linux libc. Prefer the
            # selected Node's observed loader without guessing unknown hosts.
            if system == pair.get("platform") == "linux" and pair.get("libc") in {"glibc", "musl"}:
                env["NPM_CONFIG_LIBC"] = env["npm_config_libc"] = pair["libc"]
    if install:
        from . import managed_agent_network
        proxies = managed_agent_network._proxies()
        # npm honors HTTP(S)_PROXY but cannot discover Windows Internet Options
        # by itself. npmrc's own proxy settings retain their normal precedence.
        for scheme in ("http", "https", "no"):
            name = scheme.upper() + "_PROXY"
            if not any(key.lower() == name.lower() for key in env) and proxies.get(scheme):
                env[name] = proxies[scheme]
        source = {key.lower(): value for key, value in env.items()}
        # An empty HTTPS_PROXY otherwise falls through to HTTP_PROXY in npm.
        if source.get("https_proxy") == "" and "npm_config_https_proxy" not in source:
            env["NPM_CONFIG_HTTPS_PROXY"] = "false"
    return env


def activate_environment(data_root: str = "") -> None:
    """Restore installed CLI visibility on Runner startup; no IO mutations."""
    if agent_environments.installing_key():
        # Per-agent prefixes are selected at launch and never go on the Runner's PATH.
        return
    prefix = private_prefix(data_root)
    if prefix:
        path = private_bin_dir(prefix)
        if os.path.isdir(path):
            os.environ["PATH"] = os.pathsep.join(dict.fromkeys([path, *os.environ.get("PATH", "").split(os.pathsep)]))
    pair = resolve()
    if pair.get("nodePath") and pair.get("npm"):
        os.environ["PATH"] = environment(pair)["PATH"]


def bind_agent_environment(env: dict, key: str, executable: str) -> None:
    if not key or not executable or agent_environments.recipe(key)[0] != "node":
        return
    prefix = agent_environments.prefix(key)
    if not agent_environments.under(executable, prefix):
        return
    node, _npm = agent_environments.interpreter(key, installed=True)
    if not node.is_file():
        raise RuntimeError("此底座绑定的 Node.js 环境缺失，请修复安装。")
    for name in list(env):
        if name.upper() in {"NODE_PATH", "NPM_CONFIG_CACHE", "NPM_CONFIG_PREFIX"}:
            env.pop(name)
    paths = [str(node.parent), private_bin_dir(str(prefix)), *env.get("PATH", "").split(os.pathsep)]
    env.update(PATH=os.pathsep.join(dict.fromkeys(paths)), NPM_CONFIG_PREFIX=str(prefix),
               NPM_CONFIG_CACHE=str(prefix / "cache"))


def node_env(key: str = "", *, engine: str = "", executable: str = "") -> dict:
    import socket
    required = NODE_MINIMUMS.get(key, (0, 0, 0))
    # Existing package versions can legitimately support an older runtime than
    # today's install target. Only accept the simple official minimum form;
    # npm itself evaluates the complete semver range during installation.
    if re.fullmatch(r">=\d+(?:\.\d+){0,2}", engine.strip()):
        required = version_tuple(engine.strip()[2:])
    # These adapters also load reviewed host modules via registerHooks. An
    # older package's engines field cannot lower the host API requirement.
    if key in {"qwen", "dsh", "kimi"}:
        required = max(required, NODE_MINIMUMS[key])
    # During installation, only npm itself and commands in the staged prefix
    # use its Node. External overrides must work with their post-install runtime.
    scoped = bool(key and agent_environments.recipe(key)[0] == "node" and (
        agent_environments.under(executable, agent_environments.prefix(key)) if executable
        else agent_environments.installing_key() == key))
    if scoped:
        node, npm = agent_environments.interpreter(key, installed=True)
        version = agent_environments.version_for(key, installed=True)
        pair = {"nodePath": str(node), "node": "v" + version, "npmPath": str(npm),
                "platform": sys.platform, "arch": agent_environments.target().split("-")[-1],
                "npm": _probe((str(node), str(npm), "--version"), (_stamp(str(node)), _stamp(str(npm)))) if node.is_file() and npm.is_file() else ""}
    else:
        # Prefer a modern pair while allowing packages to require a newer one.
        pair = resolve(minimum=max(required, (22, 19, 0)), fallback_minimum=required)
    actual = version_tuple(pair.get("node", ""))
    has_runtime = bool(pair.get("nodePath") and pair.get("npm"))
    compatible = not any(required) or actual >= required
    why = ""
    if not has_runtime:
        why = ("独立 Node.js 环境缺失或损坏，请在底座管理中修复安装。" if scoped else
               "Runner 需要可独立运行的 Node.js 和 npm；客户端内置 Electron 不能替代 npm 运行环境。")
    elif not compatible:
        why = f"Node.js {pair.get('node', 'unknown')} 不满足 {key} 要求，需要 >= {'.'.join(map(str, required))}。"
    from .local_base import _npm_root
    return {**pair, "node": pair.get("node", ""), "npm": pair.get("npm", ""),
            "nodePath": pair.get("nodePath", ""), "npmRoot": private_root() or _npm_root(),
            "nodeMajor": actual[0], "requiredNode": ".".join(map(str, required)) if any(required) else "",
            "ok": has_runtime and compatible, "why": why, "host": socket.gethostname()}
