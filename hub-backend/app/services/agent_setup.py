"""Agent discovery, explicit installation/configuration and bounded live probes.

Installation metadata comes from the shared catalog. A version probe only proves
that an executable starts; model readiness is tested by a separate explicit job.
Background jobs preserve progress without blocking the HTTP connection.
"""
from __future__ import annotations

import json
import logging
import os
import platform
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from typing import NamedTuple

from ..agent_catalog import AGENTS, install_specs, managed_provider
from . import (
    acp_agents,
    acp_native_packages,
    agent_environments,
    agent_npm_network,
    agent_npm_runtime,
    agent_python_packages,
    dsh_runtime,
    managed_agents,
)
from .acp_agents import runtime_issue as _acp_runtime_issue
from .agent_account_command import account_command, profile_variables
from .agent_messages import decorate as _decorate_agent
from .agent_npm_runtime import node_env
from .agent_setup_probe import (
    _clean as _probe_console_text,
)
from .agent_setup_probe import (
    _why_failed,
    vendor_login_required,
)
from .agent_setup_probe import (
    probe_succeeded as _probe_succeeded,
)
from .agent_setup_runtime import (
    _codex_dependency_version,
    _codex_native_binary,
    _codex_native_matches,
    _codex_native_name,
    _codex_native_spec,  # noqa: F401  re-exported for smoke_acp_team_admin
    _codex_native_version,
    _short,
    bundled_pi_issue,
)
from .agent_version_probe import probe as _cached_version_probe
from .cli_account_auth import probe as _account_auth_probe
from .local_base import (
    _PROFILES,
    _WIN,
    _bundled_pi_cli_js,
    _bundled_pi_node,
    _command_argv,
    _data_root,
    _npm_root,
    _pi_cli_js,
    bind_command_environment,
)

_CODEX_LOOKUP_ISSUE = "暂时无法读取 Codex 安装信息，请检查目录权限后重新探测。"

log = logging.getLogger("uvicorn.error")

# The probe marker must demonstrate an actual model response.
# Prompt echo alone must not satisfy the probe.
# Pi and OpenCode JSON output can echo the user's prompt.
# For example: {"type":"message_start","message":{"role":"user",...}}.
# An echoed prompt does not prove the model responded.
# Construct the expected answer by joining two separately supplied marker halves.
# Only an actual answer should contain the joined marker.
_TOK_A = "SODUWORK_"
_TOK_B = "AGENT_OK"
_TOKEN = _TOK_A + _TOK_B                    # Keep the complete expected marker absent from the prompt.
_PROMPT = (f"请把下面两段原样拼成一个词回复，中间不要有空格、不要换行，也不要说别的："
           f"第一段是 {_TOK_A} ，第二段是 {_TOK_B} 。"
           f"不要调用任何工具，不要写文件。")

_SPECS: dict[str, dict] = install_specs()

# Persist the latest probe result.
# Retain the previous successful probe across restarts.
_PROBE_FILE = os.path.join(_data_root(), "agent-probe.json")
_PROBE_LOCK = threading.Lock()
_ACP_PROBE_GENERATION = uuid.uuid4()

# Keep strong references to background jobs.
_JOBS: dict[str, dict] = {}
_JOB_LOCK = threading.Lock()
_JOB_THREADS: set = set()
_LOG_CAP = 400                      # Bound log history, including verbose npm output.


# Shared helpers.
def _package_files(pkg: str, *, executable: str | None = None) -> list[str]:
    if not pkg:
        return []
    files = []
    key = next((key for key, spec in _SPECS.items() if spec.get("pkg") == pkg), "")
    if key == "pi":
        selected = _pi_cli_js()
    else:
        selected = executable if executable is not None else _bin_of(key)
    if selected:
        from .agent_installation import selected_manifest
        manifest = selected_manifest(pkg, selected)
        return [manifest] if manifest else []
    if pkg == "@earendil-works/pi-coding-agent":
        bundled_cli = _bundled_pi_cli_js()
        if bundled_cli:
            files.append(os.path.join(os.path.dirname(os.path.dirname(bundled_cli)), "package.json"))
    for root in agent_npm_runtime.package_roots(_npm_root(), key=key):
        if pkg:
            files.append(os.path.join(root, *pkg.split("/"), "package.json"))
    return files


def _pkg_version(pkg: str, *, root: str | None = None, executable: str | None = None) -> str:
    """Read live package metadata without launching npm or caching availability."""
    files = (_package_files(pkg, executable=executable) if root is None
             else [os.path.join(root, *pkg.split("/"), "package.json")])
    for package_file in files:
        try:
            with open(package_file, encoding="utf-8") as f:
                metadata = json.load(f)
                if root is not None and metadata.get("name") != pkg:
                    continue
                version = str(metadata.get("version") or "")
            if version:
                return version
        except Exception:  # noqa: BLE001
            continue
    return ""


def _verified_version(key: str) -> str:
    # These host compatibility modules are reviewed against exact native source.
    # Other agents retain their existing installation and upgrade policy.
    return str((_SPECS.get(key) or {}).get("version") or "") if key in {"kimi", "qwen", "dsh"} else ""


def _install_platform_issue(spec: dict) -> str:
    platforms = spec.get("platforms") or []
    if not platforms:
        return ""
    machine = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64", "i386": "ia32",
            "i686": "ia32", "x86": "ia32", "armv7l": "arm"}.get(machine, machine)
    host = f"{sys.platform}-{arch}"
    return "" if host in platforms else f"官方安装包不支持当前执行机（{host}）。"


def _private_acp_package(key: str) -> bool:
    spec = _SPECS[key]
    return any(os.path.isdir(os.path.join(root, *name.split("/")))
               for root in agent_npm_runtime.package_roots(key=key)
               for name in (spec["pkg"], *spec.get("previousPackages", ())))


def _account_acp_probe_revision(key: str, executable: str) -> str:
    """Identify the installed launch files and account profile without storing their paths."""
    spec = _SPECS.get(key) or {}
    if not executable or spec.get("probe") != "acp" or _PROFILES[key].get("needs_llm") or key == "museapp":
        return ""
    from .agent_installation import selected_node_entry
    package = spec.get("pkg")
    entry = selected_node_entry(package, executable)[0] if package else ""
    stamps = []
    for path in dict.fromkeys(filter(None, [executable, entry])):
        try:
            info = os.stat(path)
        except OSError:
            return ""
        stamps.append((os.path.realpath(path), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))
    profile = [(name, os.environ.get(name, "")) for name in profile_variables(key)]
    return "opaque-acp-" + uuid.uuid5(uuid.NAMESPACE_URL, repr((key, stamps, profile))).hex


def _account_setup(key: str, executable: str) -> dict:
    spec = _SPECS.get(key) or {}
    if "accountArgs" not in spec or not executable:
        return {}
    try:
        command = [*acp_agents.executable_command(key, executable), *spec["accountArgs"]]
    except RuntimeError:
        return {}
    return account_command(key, command)


def _verified_version_issue(key: str, actual: str) -> str:
    expected = _verified_version(key)
    if expected and actual != expected:
        return (f"需要 SoduWork 已验证版本 {expected}，实际为 {actual or '未找到有效安装记录'}。"
                "请点「更新」切换至已验证版本。")
    return ""


def _verified_cli_issue(key: str, reported: str, *, expected: str = "") -> str:
    expected = expected or _verified_version(key)
    if not expected:
        return ""
    package = str((_SPECS.get(key) or {}).get("pkg") or "")
    prefixes = {key, package, package.rsplit("/", 1)[-1], str((_PROFILES.get(key) or {}).get("name") or "")}
    prefix = "|".join(re.escape(value) for value in sorted(prefixes) if value)
    semver = r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?"
    # Match a version response, not a number quoted in an error or warning.
    # Kimi/Qwen print the version alone; DSH prefixes its scoped package name.
    match = re.fullmatch(rf"(?:(?:{prefix})(?:\s+(?:version\s+)?|@))?v?({semver})",
                         str(reported or "").strip(), re.I)
    actual = match.group(1) if match else ""
    if actual != expected:
        return (f"需要 SoduWork 已验证版本 {expected}，当前选中的执行程序版本为 {actual or '无法确认'}。"
                "请检查该底座的执行程序路径，并点「更新」切换至已验证版本。")
    return ""


class _SelectedRuntimeError(RuntimeError):
    """A user-facing runtime issue for the selected command, before activation."""


def _cli_command(key: str, executable: str, *, require_runtime: bool = False) -> list[str]:
    if not executable:
        return []
    prefix = list(((_PROFILES.get(key) or {}).get("argv_prefix") or (lambda: []))())
    if (_PROFILES.get(key) or {}).get('acp_key'):
        from .acp_agents import executable_command
        try:
            command = executable_command(key, executable)
        except RuntimeError as exc:
            if require_runtime:
                raise _SelectedRuntimeError(str(exc)) from exc
            return []
        executable, prefix = command[0], [*command[1:], *prefix]
    return [executable, *prefix]


def _selected_cli_version(key: str, *, cached: bool = True, executable: str | None = None, probe=None) -> str:
    entry = _bin_of(key) if executable is None else executable
    command = _cli_command(key, entry)
    if not command:
        return ""
    executable, *prefix = command
    if not cached:
        return (probe or _short)(executable, [*prefix, "--version"])
    return _cached_version_probe(executable, [*prefix, "--version"], run=_short,
                                 files=_package_files((_SPECS.get(key) or {}).get("pkg", ""), executable=entry))


class _InstallCommands(NamedTuple):
    entry: str
    staged: list[str]
    selected: list[str]
    identities: tuple


def _install_commands(key: str, node: str) -> _InstallCommands:
    """Bind verification to the staged prefix even when selection uses an override."""
    from .agent_installation import selected_manifest
    from .agent_version_probe import _file_identity

    package = _SPECS[key]["pkg"]
    root = Path(agent_npm_runtime.private_root(key=key))
    manifest = root.joinpath(*package.split("/"), "package.json")
    selected = _bin_of(key)
    current = _cli_command(key, selected, require_runtime=True)
    if not current or (key == "pi" and not all(current[1:])):
        raise RuntimeError("找不到当前选中的执行程序，请检查底座路径配置。")
    if key == "pi":
        entry = agent_npm_runtime.package_entry(package, "pi", key=key)
        candidate = [node, entry]
    else:
        entry = agent_npm_runtime.isolated_bin(key, acp_agents.CATALOG[key]["bins"])
        candidate = _cli_command(key, entry)
    if (not entry or not candidate or manifest.resolve() != manifest
            or not Path(entry).resolve().is_relative_to(agent_environments.prefix(key))
            or Path(selected_manifest(package, entry)) != manifest):
        raise RuntimeError("找不到本次安装包对应的启动入口，请重新安装。")
    files = (str(manifest), entry, selected, *candidate, *current)
    identities = tuple(_file_identity(p) for p in dict.fromkeys(files) if os.path.isabs(p))
    return _InstallCommands(entry, candidate, current, identities)


def _runtime_issue(key: str, *, package_version: str | None = None, native_probe=None) -> str:
    if key == "pi":
        return bundled_pi_issue()
    if _verified_version(key):
        if package_version is None:
            package_version = _pkg_version((_SPECS.get(key) or {}).get("pkg", ""))
        issue = _verified_version_issue(key, package_version)
        if issue:
            return issue
    if key == "opencode":
        return managed_agents.runtime_issue()
    if key == "codex":
        from .codex_account_acp import runtime_issue
        try:
            return runtime_issue()
        except OSError:
            return _CODEX_LOOKUP_ISSUE
    if key == "dsh":
        return _acp_runtime_issue("dsh")
    if key != "codex-harness":
        return ""
    native = _codex_native_name()
    if not native:
        return "当前操作系统或 CPU 架构暂不受 Codex Harness 官方包支持。"
    codex_version = _codex_dependency_version()
    native_version = _codex_native_version()
    if not _codex_native_matches(codex_version, native_version):
        expected = ("（需要 " + codex_version + "）") if codex_version else ""
        return ("Codex Harness 安装不完整：缺少与适配器匹配的官方执行包 "
                + native + expected + "。请点一次“更新”自动补齐。")
    reported = _cached_version_probe(_codex_native_binary(), ["--version"], run=native_probe or _short, timeout=8)
    if not reported or reported.split()[-1] != codex_version:
        return "Codex Harness 原生执行包启动自检失败，请检查系统运行库、目录权限或重新安装。"
    return ""


# Installation detection.
def _load_probes() -> dict:
    try:
        with open(_PROBE_FILE, encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception:  # noqa: BLE001
        return {}


def _save_probe(key: str, rec: dict) -> None:
    with _PROBE_LOCK:
        cur = _load_probes()
        if rec.get("ok") is False and AGENTS.get(key, {}).get("modelMode") == "account":
            prior = cur.get(key) or {}
            rejected_revision = prior.get("rejectedAccountRevision")
            if prior.get("ok") is False and vendor_login_required(key, prior.get("detail")):
                rejected_revision = prior.get("runtimeRevision") or rejected_revision
            if rec.get("runtimeRevision") and vendor_login_required(key, rec.get("detail")):
                rejected_revision = rec["runtimeRevision"]
            if rejected_revision:
                # A timeout on the next explicit test does not demonstrate a successful login.
                rec = {**rec, "rejectedAccountRevision": rejected_revision}
        cur[key] = rec
        try:
            managed_agents._atomic_json(Path(_PROBE_FILE), cur)
        except Exception as e:  # noqa: BLE001
            log.warning("探活结果没存下来: %s", type(e).__name__)


def _bin_of(key: str, *, errors: list[Exception] | None = None) -> str:
    try:
        return ((_PROFILES.get(key) or {}).get("bin") or (lambda: None))() or ""
    except Exception as exc:  # noqa: BLE001
        if errors is not None:
            errors.append(exc)
        return ""


def _owns_update_target(key: str, spec: dict, executable: str, managed_install) -> bool:
    """An external override can point elsewhere even when a managed receipt exists."""
    if not executable:
        return False
    if managed_install:
        return os.path.normcase(os.path.realpath(executable)) == os.path.normcase(os.path.realpath(managed_install[0]))
    if key == "opencode":
        binary = managed_agents.managed_binary()
        return bool(binary and os.path.normcase(os.path.realpath(executable)) == os.path.normcase(os.path.realpath(binary)))
    if spec.get("installer") != "npm":
        return False
    entry = _pi_cli_js() if key == "pi" else executable
    if not entry:
        return False
    selected = Path(entry).resolve()
    return any(selected.is_relative_to(Path(prefix).resolve()) for prefix in (
        agent_npm_runtime.private_prefix(key=key), agent_npm_runtime.private_prefix(shared=True)) if prefix)


def is_bundled(key: str) -> bool:
    """Whether this agent is shipped and lifecycle-managed by SoduWork."""
    if key == "pi":
        return bool(_bundled_pi_cli_js() and _bundled_pi_node())
    return False


def _version_of(key: str, *, executable: str | None = None) -> tuple[str, str, str]:
    """Read the package version first, falling back to the CLI. An executable-only installation is
    also valid.
    """
    binp = _bin_of(key) if executable is None else executable
    spec = _SPECS.get(key) or {}
    if spec.get("installer") == "managed":
        if key == "opencode" and (issue := managed_agents._cpu_compatibility_issue()):
            return managed_agents._read_active(), "managed-record", issue
        ver = (_cached_version_probe(binp, ["--version"], run=_short,
                                     files=_package_files(spec.get("pkg", ""), executable=binp)) if binp else "")
        if ver:
            source = "bundled" if is_bundled(key) else (
                "managed" if managed_agents.managed_binary() else "cli")
            return ver, source, ""
        # Preserve installation evidence when the registered executable is gone
        # or fails to start. A record must never count as a successful probe.
        recorded = managed_agents._read_active() if key == "opencode" else ""
        source = "managed-record" if recorded else "pkg"
        recorded = recorded or _pkg_version(spec.get("pkg", ""), executable=binp)
        warning = ("找得到程序，但版本自检失败。建议重装。" if binp else
                   "保留了安装记录，但找不到执行程序。请点「重装」补齐。" if recorded else "")
        return recorded, source if recorded else "", warning
    if key == "codex" and binp:
        from .agent_installation import macos_codex_cli
        if binp == macos_codex_cli():
            version = _cached_version_probe(binp, ["--version"], run=_short)
            return version, "cli", "" if version else "Codex 版本自检失败"
    ver = _pkg_version(spec.get("pkg", ""), executable=binp)
    if ver:
        return ver, "bundled" if is_bundled(key) else "pkg", (
            "保留了安装记录，但找不到执行程序。请点「重装」补齐。" if not binp else "")
    if not binp:
        return "", "", ""
    argv0 = list(((_PROFILES.get(key) or {}).get("argv_prefix") or (lambda: []))())
    ver = _cached_version_probe(binp, [*argv0, "--version"], run=_short,
                                files=_package_files(spec.get("pkg", ""), executable=binp))
    if ver:
        if (_SPECS.get(key) or {}).get("installer") != "npm":
            return ver, "cli", ""
        return ver, "cli", ("它自己报的版本是 " + ver + "，但 npm 那边没有这个包的记录"
                            "（全局包目录里只剩可执行文件）。这样升级、卸载都不会干净，"
                            "建议点一次「重装」把它补回来。")
    return "", "", "找得到可执行文件，却问不出版本——多半是装到一半。建议「重装」。"


def _auth_probe(key: str, *, executable: str | None = None) -> tuple[str, str]:
    """Probe native account status in the same scope used by execution."""
    if key == "codex":
        from . import codex_account_home, codex_login_flow
        try:
            env = codex_login_flow.environment(_data_root())
            if not os.path.isdir(env["CODEX_HOME"]):
                return "unauthed", "还没登录：请在 Agent 管理中连接 Codex"
            return codex_account_home.status(executable or _bin_of(key), env)
        except Exception:
            return "", "Codex 独立登录设置无法读取，请检查 Runner 数据目录后重新登录"
    if (_SPECS.get(key) or {}).get("probe") == "acp":
        from .enterprise_acp import vendor_environment
        return _account_auth_probe(key, executable or _bin_of(key), env=vendor_environment(os.environ, key))
    return _account_auth_probe(key, executable or _bin_of(key))


def _private_codex_present() -> bool:
    """Only the personal package and its launchers establish a private installation."""
    # An empty scope directory or the shared Harness package can survive uninstall.
    # Propagate access errors so they cannot be mistaken for missing files.
    launchers = ("codex", "codex.cmd", "codex.ps1", "codex.exe") if _WIN else ("codex",)
    for key in ("codex", ""):
        package = os.path.join(agent_npm_runtime.private_root(key=key), "@openai", "codex")
        try:
            with open(os.path.join(package, "package.json"), "rb"):
                return True
        except FileNotFoundError:
            pass
        directory = agent_npm_runtime.private_bin_dir(agent_npm_runtime.private_prefix(key=key))
        paths = [os.path.join(directory, name) for name in launchers]
        for path in [os.path.join(package, "bin", "codex.js"), *paths]:
            try:
                os.lstat(path)
                return True
            except FileNotFoundError:
                continue
    return False


def detect(key: str, *, has_model: bool = True, probes: dict | None = None) -> dict:
    """The caller supplies model_catalog.usable as has_model; this status check does not query the
    database.
    """
    if key not in _PROFILES:
        raise ValueError("该执行底座已不可用，请选择其他底座")
    prof, spec = _PROFILES[key], _SPECS.get(key) or {}
    lookup_errors: list[Exception] = []
    binp = _bin_of(key, errors=lookup_errors) if key == "codex" else _bin_of(key)
    pkg = spec.get("pkg", "")
    needs_llm = bool(prof.get("needs_llm"))
    bundled = is_bundled(key)
    # Resolve PATH once per detection. Version, login and runtime checks must
    # refer to the same selection, even if the installation changes mid-scan.
    ver, ver_from, warn_now = ("", "", "") if spec.get("probe") == "acp" else _version_of(key, executable=binp)
    native_asset = acp_native_packages.asset_for(spec)
    managed_install = (agent_python_packages.current(key, spec) if spec.get("pythonPackage") else
                       acp_native_packages.current(key, spec))
    if managed_install and managed_install[0] == binp:
        ver, ver_from = managed_install[1], "managed"
    npm_acp = spec.get("probe") == "acp" and spec.get("installer") == "npm"
    private_command = (agent_npm_runtime.private_bin(acp_agents.CATALOG[key]["bins"], key=key) if npm_acp else
                       managed_install[0] if managed_install else "")
    owns_install = (can_uninstall(key) if npm_acp or spec.get("nativeRelease") or spec.get("pythonPackage") else False)
    override = os.environ.get("SODUWORK_AGENT_" + key.upper().replace("-", "_") + "_BIN") if owns_install else ""
    if npm_acp and binp:
        ver = _pkg_version(pkg, executable=binp)
        ver_from = "npm" if ver else ""
    # Runtimes can leave package metadata behind after an incomplete removal.
    present = bool(binp or ver or bundled or owns_install)
    platform_issue = managed_agents._cpu_compatibility_issue() if key == "opencode" else ""
    # A CLI banner is not proof that the reviewed package is installed.
    package_version = ver if ver_from in {"pkg", "npm"} else ""
    runtime_issue = platform_issue or (_runtime_issue(key, package_version=package_version) if binp else "")
    # npm accepts unsupported engine versions with a warning. Treat an
    # installed CLI on an incompatible Node runtime as unavailable so the
    # Runner never advertises a seat that immediately crashes on dispatch.
    if binp and npm_acp:
        from .agent_installation import selected_node_entry
        entry, engine = selected_node_entry(pkg, binp)
        if entry:
            runtime_issue = node_env(key, engine=engine, executable=binp).get("why") or runtime_issue
        if private_command and binp == private_command and ver != spec.get("version"):
            runtime_issue = f"私有执行程序与管理页指定的 {pkg}@{spec['version']} 不匹配，请重新安装。"
        if not ver and any(_pkg_version(previous, executable=binp) for previous in spec.get("previousPackages", ())):
            runtime_issue = f"已找到旧版启动器，请重新安装完整的 {pkg}@{spec['version']}。"
    elif binp and not bundled and (spec.get("installer") == "npm"):
        engine = ""
        for manifest in _package_files(pkg, executable=binp):
            try:
                with open(manifest, encoding="utf8") as stream:
                    engine = str((json.load(stream).get("engines") or {}).get("node") or "")
                break
            except (OSError, ValueError, TypeError, AttributeError):
                continue
        runtime_entry = _pi_cli_js() if key == "pi" else binp
        node_issue = node_env(key, engine=engine, executable=runtime_entry or "").get("why") or ""
        if node_issue:
            runtime_issue = node_issue
        elif not runtime_issue:
            reported = _selected_cli_version(key, executable=binp)
            if not reported:
                runtime_issue = "Agent 启动自检失败，请检查 Node 版本、系统架构和原生依赖。"
            else:
                runtime_issue = _verified_cli_issue(key, reported)
    if binp and not runtime_issue and spec.get("installer") == "managed" and spec.get("probe") != "acp":
        if ver_from not in {"managed", "cli", "bundled"}:
            runtime_issue = "Agent 启动自检失败，请检查系统运行库、目录权限或重新安装。"
    if not binp and present and not platform_issue:
        runtime_issue = ("已安装私有底座，但执行机指定的覆盖路径无效。请修正或移除该路径，再重新探测。"
                         if override else "保留了安装记录，但找不到执行程序。请点「重装」补齐。")
    installed = bool(binp) and not runtime_issue
    if runtime_issue:
        warn_now = runtime_issue
    install_issue = _install_platform_issue(spec)
    dependency = {"scope": "bundled"} if bundled else agent_environments.description(key, executable=binp)
    if dependency.get("supported") is False and not install_issue:
        install_issue = "此执行机没有匹配的独立运行时发行包。"
    # Installation alone does not imply readiness; preserve the four distinct states.
    if not installed:
        state = "missing"
        why = ("还没装。点「装上」，SoduWork 会安装已校验的官方版本，"
               "不需要 Node/npm 或管理员权限。"
               if spec.get("installer") == "managed" else
               "还没装。点「装上」，SoduWork 替你完成安装。")
        install_how = str(spec.get("install_how") or "")
        if install_how:
            why = install_how
        if runtime_issue:
            why = runtime_issue
        elif install_issue:
            why = install_issue
    elif needs_llm and not has_model:
        state, why = "nollm", "装好了，但 SoduWork 这边一个模型都用不了——去「我的模型」配一把 key。"
    elif bundled:
        name = str(prof.get("name") or key)
        state, why = "ready", (name + " 已随 SoduWork 内置，可以直接派活。"
                               "点「测一下」确认模型连接。")
    elif spec.get("probe") == "acp":
        state, why = "ready", (spec["config_how"] if key == "freehand" else
                               "当前使用执行机指定的外部程序。卸载只会移除 SoduWork 的私有安装。"
                               if override and binp != private_command else
                               "已安装 OpenClaw。请配置并启动所选 Gateway，再点「测一下」验证模型对话。" if key == "openclaw" else
                               "已找到执行程序。请点「测一下」验证它能用所选模型完成一轮对话。" if needs_llm else
                               "已找到执行程序。请点「测一下」验证 ACP 连接和底座账号。")
    else:
        state, why = "ready", ("装好了，可以派活。建议点一次「测一下」确认真能跑通。"
                               if needs_llm else
                               "装好了。它用自己的账号，没登录过的话第一次跑会让你登录。")
    auth, auth_detail = ("", "")
    auth_status = ""
    requires_account = AGENTS.get(key, {}).get("modelMode") == "account" and not AGENTS[key].get("cliModelConfig")
    # Older agy versions have no non-interactive login --status command.
    if requires_account and key == "antigravity":
        match = re.match(r"^(\d+)\.(\d+)\.(\d+)\b", ver or "")
        requires_account = bool(match and tuple(map(int, match.groups())) >= (1, 5, 28))
    if installed and not needs_llm and not bundled and (spec.get("probe") != "acp" or requires_account):
        auth, auth_detail = _auth_probe(key, executable=binp)
        auth_status = auth
        if auth == "unknown":
            auth = ""
        if key == "codex" and not auth:
            # Older Hubs only understand authed/unauthed. Fail closed for
            # dispatch while preserving uncertainty for current clients.
            auth, auth_status = "unauthed", "unknown"
            auth_detail = "暂时无法确认 Codex 登录状态，请重新检查或使用独立授权。"
        if auth == "authed" and state == "ready":
            why = auth_detail + "，可以直接派活。它用自己的模型，不占共享模型。"
        elif auth == "unauthed":
            state, why = "unauthed", auth_detail + "。它用自己的账号和模型，SoduWork 不会给它配共享模型。"
    # Keep the legacy state vocabulary for older desktop clients, which index
    # it directly. New clients use setupState without changing dispatch gates.
    setup_state = state
    if auth_status == "unknown":
        setup_state = "unknown"
        why = auth_detail
    if not installed:
        setup_state = "broken" if present or runtime_issue else "missing"
        if key == "codex":
            from .codex_account_acp import MISSING_ADAPTER
            try:
                private_install = _private_codex_present()
            except OSError as exc:
                lookup_errors.append(exc)
                private_install = False
            if lookup_errors or runtime_issue == _CODEX_LOOKUP_ISSUE:
                setup_state = "unknown"
                why = warn_now = runtime_issue = _CODEX_LOOKUP_ISSUE
            elif private_install and not binp:
                present, setup_state = True, "broken"
                why = warn_now = runtime_issue = "保留了安装记录，但找不到执行程序。请点「重装」补齐。"
            elif not private_install and binp and runtime_issue == MISSING_ADAPTER:
                # Package metadata alone cannot establish a healthy, standalone external CLI.
                if ver_from == "cli" and ver:
                    setup_state = "missing"
                    why = warn_now = runtime_issue = "检测到系统 Codex，点「装上」安装 SoduWork 所需的权限适配器。"
                else:
                    setup_state = "unknown"
                    why = warn_now = runtime_issue = "暂时无法确认系统 Codex 的安装状态，请重新探测。"
    p = (probes if probes is not None else _load_probes()).get(key) or {}
    revision = ""
    if installed:
        revision = _account_acp_probe_revision(key, binp)
    if key == "codex" and installed:
        from . import codex_account_home, codex_login_flow
        try:
            revision = codex_account_home.probe_revision(codex_login_flow.environment(_data_root())["CODEX_HOME"], binp)
        except (OSError, RuntimeError):
            pass
    if p:
        same_installation = bool(revision and revision == p.get("runtimeRevision"))
        current = same_installation
        if current and revision.startswith("opaque-acp-"):
            current = p.get("probeGeneration") == _ACP_PROBE_GENERATION.hex
        if current and revision.startswith("opaque-"):
            # Only a recent test can describe an account that may rotate outside the Runner.
            at = p.get("at")
            current = isinstance(at, (int, float)) and not isinstance(at, bool) and 0 <= time.time() - at < 60
        p = {**p, "historical": not current}
        previous_rejection = bool(revision and revision == p.get("rejectedAccountRevision"))
        if (same_installation or previous_rejection) and setup_state in {"ready", "unknown"} and p.get("ok") is False:
            auth_failure = (same_installation and AGENTS.get(key, {}).get("modelMode") == "account" and
                            vendor_login_required(key, p.get("detail")))
            if (auth_failure or previous_rejection) and auth != "authed":
                if current and auth_failure:
                    p["failureKind"] = "account_auth_required"
                    auth = auth_status = state = "unauthed"
                    setup_state = "bad"  # Keep the explicit execution test available after configuration.
                    auth_detail = why = "当前执行机的底座在实际测试中要求登录，请在 Agent 管理完成授权后重新检测。"
                else:
                    # Expiry means the account might have changed. It does not
                    # prove that a previously rejected execution route recovered.
                    auth_status, setup_state = "unknown", "ready"  # Installed and eligible for an explicit retest.
                    p["requiresAccountVerification"] = True
                    auth_detail = why = "上次测试需要账号授权，请在 Agent 管理中重新测试。"
            elif current and not auth_failure:
                setup_state, why = "bad", p.get("detail") or "已安装，实际测试未通过。"

    agent = {
        "key": key,
        "name": prof.get("name") or key,
        "dependencyEnvironment": dependency,
        "pkg": pkg,
        "installer": "managed" if native_asset else spec.get("installer", ""),
        **({"installSupported": False} if install_issue or (spec.get("nativeRelease") and not native_asset) else {}),
        "installHow": install_issue or spec.get("install_how", ""),
        "source": spec.get("source", ""),
        "blurb": spec.get("blurb", ""),
        "warn": spec.get("warn", ""),
        "installed": installed,
        "present": present,
        "setupState": setup_state,
        **({"runtimeRevision": revision} if revision else {}),
        "runtimeIssue": runtime_issue,
        "bundled": bundled,
        "canUpdate": bool(installed and not bundled and not install_issue and
                          _owns_update_target(key, spec, binp, managed_install)),
        "catalogVersion": (managed_agents.OPENCODE_VERSION if key == "opencode" else
                           (spec.get("nativeRelease") or {}).get("version") or
                           (spec.get("pythonPackage") or {}).get("version") or spec.get("version") or ""),
        "canUninstall": can_uninstall(key),
        "bin": binp,
        # Display Pi's actual Node and cli.js entry point.
        # Showing node.exe alone would hide which CLI is installed.
        "entry": (_pi_cli_js() or "") if key == "pi" else "",
        "auth": auth,
        "authStatus": auth_status,
        "authDetail": auth_detail,
        **({"accountSetup": account_setup} if installed and (account_setup := _account_setup(key, binp)) else {}),
        "loginAvailable": key == "codex" and bool(binp),
        "loginFlowVersion": 1 if key == "codex" and binp else 0,
        "isolatedLoginAvailable": key == "codex" and bool(binp),
        "managedLoginHome": key == "codex" and bool(binp),
        "version": ver,
        "verFrom": ver_from,        # Distinguish package metadata from CLI fallback version detection.
        "warnNow": warn_now,        # Separate this machine's issue from general runtime requirements.
        "needsLlm": needs_llm,
        **({"configurationRequirement": "gateway"} if key == "openclaw" else {}),
        **({"managedProvider": provider} if (provider := managed_provider(key)) else {}),
        **{field: AGENTS[key]["runner"][field] for field in ("vendorModels", "managedReasoning", "managedReasoningModels")
           if field in AGENTS.get(key, {}).get("runner", {})},
        "configHow": spec.get("config_how", ""),
        "configPath": spec.get("config_path", ""),
        "configReady": _config_ready(key),
        "state": state,
        "why": why,
        "probe": p,                 # {ok, detail, at, steps:[...]}
    }
    if key == "dsh" and setup_state == "missing":
        from .agent_installation import dsh_desktop_detected
        agent["desktopAppDetected"] = dsh_desktop_detected()
    return _decorate_agent(agent)


def _config_ready(key: str) -> bool:
    """Check Pi configuration; other runtimes pass this gate because they do not use that
    configuration contract.
    """
    path = (_SPECS.get(key) or {}).get("config_path") or ""
    if not path:
        return True
    return os.path.isfile(os.path.expanduser(path))


def management_inventory(rows) -> list[dict]:
    """Show installable Agents and existing installations the owner can inspect or remove."""
    return [row for row in rows
            if (row.get("installer") != "manual" and row.get("installSupported") is not False)
            or row.get("present") or row.get("installed") or row.get("canUninstall")
            or ("present" not in row and (row.get("bin") or row.get("version")))]


def retired_cleanup_row():
    # This shape is management-only. Never add the key to the execution catalog,
    # heartbeat inventory, model picker, or executable search.
    return {"key": agent_python_packages.RETIRED_QWENPAW, "name": "QwenPaw", "cleanupOnly": True,
            "present": False, "installed": False, "installSupported": False, "canUninstall": True,
            "setupState": "retired", "installer": "managed", "modelPick": False}


def management_agents(*, has_model: bool) -> list[dict]:
    rows = detect_all(has_model=has_model)
    if agent_python_packages.owns_install(agent_python_packages.RETIRED_QWENPAW):
        return [*rows, retired_cleanup_row()]
    return rows


def detect_all(*, has_model: bool = True) -> list[dict]:
    """List all supported agents, including missing agents that the user can install."""
    probes = _load_probes()
    # Discovery can release the GIL while the private desktop pipe adds an ACP
    # declaration. Snapshot identities so that scan remains a coherent batch.
    keys = list(_SPECS)
    # Each detect() runs independent read-only CLI probes and subprocesses;
    # run them concurrently so the slowest probe bounds the whole discovery
    # instead of their sum (measured 38s serial on Windows). _cached_version_probe
    # coalesces concurrent same-key calls under its lock, and detect() only reads
    # shared module state, so this is thread-safe.
    with ThreadPoolExecutor(max_workers=min(len(keys), 8)) as pool:
        return management_inventory(pool.map(lambda k: detect(k, has_model=has_model, probes=probes), keys))


# Installation, version-check, and probe jobs.
def _new_job(key: str, action: str, *, private: bool = False) -> str:
    jid = uuid.uuid4().hex[:12]
    with _JOB_LOCK:
        _JOBS[jid] = {"id": jid, "key": key, "action": action, "state": "running",
                      "lines": [], "ok": None, "detail": "", "code": None,
                      "startedAt": time.time(), "endedAt": None, "_private": private}
        if action in {"install", "update"} and not private:
            _JOBS[jid].update(phase="prepare", _activity=_JOBS[jid]["startedAt"])
        # Retain active jobs so a live login can always be cancelled by its ID.
        if len(_JOBS) > 30:
            finished = [j for j in _JOBS.values() if j["state"] == "done"]
            for old in sorted(finished, key=lambda j: j["startedAt"])[:len(_JOBS) - 30]:
                _JOBS.pop(old["id"], None)
    return jid


def _phase(jid: str, phase: str) -> None:
    with _JOB_LOCK:
        j = _JOBS.get(jid)
        if j and "phase" in j and j["state"] == "running":
            j.update(phase=phase, _activity=time.time())


def _say(jid: str, line: str) -> None:
    with _JOB_LOCK:
        j = _JOBS.get(jid)
        if j is None or j.get("_private"):
            return
        j["lines"].append(line[:400])
        if "phase" in j:
            j["_activity"] = time.time()
        if len(j["lines"]) > _LOG_CAP:
            del j["lines"][:len(j["lines"]) - _LOG_CAP]


def _done(jid: str, ok: bool, detail: str, code: int | None = None, *, failure: str = "") -> None:
    with _JOB_LOCK:
        j = _JOBS.get(jid)
        if j is None:
            return
        if j.get("_private"):
            detail = "本地 Agent 实际测试通过" if ok else "本地 Agent 实际测试失败，请检查本机模型和执行底座"
        j.update(state="done", ok=ok, detail=detail, code=code, endedAt=time.time())
        if not ok and failure and "phase" in j:
            j["failureKind"] = failure


def job(jid: str, *, owner_id: str | None = None, include_private: bool = False) -> dict | None:
    with _JOB_LOCK:
        j = _JOBS.get(jid)
        if j and j.get("_private"):
            if not include_private:
                return None
            return {"id": j["id"], "key": j["key"], "action": "probe", "state": j["state"],
                    "ok": j["ok"], "detail": j["detail"] or "正在本机实际测试 Agent", "lines": [],
                    "private": True, "startedAt": j["startedAt"], "endedAt": j["endedAt"]}
        if (j and owner_id is not None and j.get("action") in {"login", "login-reuse", "login-isolated"}
                and j.get("_owner", "") != owner_id):
            return None
        if not j:
            return None
        result = {k: v for k, v in j.items() if not k.startswith("_")}
        if "phase" in j and j["state"] == "running":
            now = time.time()
            result.update(elapsedSeconds=max(0, int(now - j["startedAt"])),
                          idleSeconds=max(0, int(now - j["_activity"])))
        return result


def _spawn(jid: str, fn, *args) -> None:
    th = threading.Thread(target=_guard, args=(jid, fn, *args), daemon=True)
    _JOB_THREADS.add(th)                     # Retain a strong reference to the background task.
    th.start()


def _guard(jid: str, fn, *args) -> None:
    try:
        fn(jid, *args)
    except Exception as e:  # noqa: BLE001
        with _JOB_LOCK:
            private = bool((_JOBS.get(jid) or {}).get("_private"))
        if not private:
            log.exception("agent 作业炸了")
            _say(jid, f"[异常] {type(e).__name__}: {e}")
        _done(jid, False, "" if private else f"没跑成（{type(e).__name__}）：{str(e)[:120]}")
    finally:
        with _JOB_LOCK:
            j = _JOBS.get(jid)
            unfinished = j is not None and j["state"] != "done"
        if unfinished:
            _done(jid, False, "作业没有正常收尾")


def _stream(jid: str, argv: list[str], *, cwd: str | None = None, env: dict | None = None,
            timeout: int = 600, quiet_re: str = "",
            stdin_text: str | None = None) -> tuple[int, str]:
    """Stream subprocess progress and return the exit code plus full output. quiet_re hides display
    lines while retaining raw output for checks.
    """
    _say(jid, "$ " + " ".join(argv))
    from .local_stream import _kill_pid_tree
    proc = subprocess.Popen(
        argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,






        stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        cwd=cwd, env=env,
        text=True, encoding="utf-8", errors="replace", bufsize=1,
        start_new_session=not _WIN)
    buf: list[str] = []
    quiet = re.compile(quiet_re) if quiet_re else None
    deadline = time.monotonic() + timeout
    timed_out = threading.Event()
    def expire() -> None:
        if proc.poll() is None:
            timed_out.set()
            _kill_pid_tree(proc.pid, proc)
    killer = threading.Timer(max(1, timeout), expire)
    killer.daemon = True
    killer.start()
    if stdin_text is not None:
        def _feed() -> None:
            try:
                assert proc.stdin is not None
                proc.stdin.write(stdin_text)
                proc.stdin.close()
            except Exception:  # noqa: BLE001
                pass
        threading.Thread(target=_feed, daemon=True).start()

    try:
        for line in proc.stdout:                       # type: ignore[union-attr]
            line = line.rstrip("\r\n")
            buf.append(line)
            if line.strip() and not (quiet and quiet.search(_probe_console_text(line))):
                _say(jid, line)
    finally:
        try:
            # stdout EOF is not process completion. Keep the original deadline
            # armed until the owned command exits, including its final wait.
            proc.wait(timeout=max(0.1, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            expire()
            proc.wait(timeout=5)
        finally:
            killer.cancel()
            if proc.stdout is not None:
                proc.stdout.close()
    code = proc.returncode if proc.returncode is not None else 1
    if timed_out.is_set() or time.monotonic() > deadline:
        code = 124
        _say(jid, "[超时] 跑太久，已经把它收掉了")
    return code, "\n".join(buf)


# ---- Install / uninstall / update ----
_SHARED_NPM_AGENTS = {"codex", "codex-harness", "kimi", "qwen", "dsh"}


def _shared_npm_targets(key: str) -> tuple[Path, ...]:
    """Capture only the package names and shims owned by this shared-prefix operation."""
    spec = _SPECS[key]
    root = Path(agent_npm_runtime.private_root(shared=True))
    directory = Path(agent_npm_runtime.private_bin_dir(agent_npm_runtime.private_prefix(shared=True)))
    names = ["codex"] if key == "codex" else acp_agents.CATALOG[key]["bins"]
    commands = {Path(name).stem for name in names}
    suffixes = ("", ".cmd", ".ps1", ".exe") if _WIN else ("",)
    packages = [root / pkg for pkg in (spec["pkg"], *spec.get("previousPackages", ()))]
    shims = [directory / (command + suffix) for command in commands for suffix in suffixes]
    return tuple(packages + shims)


def _shared_npm_present(key: str, targets: tuple[Path, ...]) -> bool:
    for target in targets:
        try:
            info = target.lstat()
        except FileNotFoundError:
            continue
        # Removing the personal Codex wrapper can leave an empty directory beside the shared native package.
        if key == "codex" and stat.S_ISDIR(info.st_mode) and not getattr(info, "st_reparse_tag", 0):
            with os.scandir(target) as entries:
                if next(entries, None) is None:
                    continue
        return True
    return False


def can_uninstall(key: str) -> bool:
    """Pi is required even when its bundled payload is absent or being repaired."""
    spec = _SPECS.get(key) or {}
    if spec.get("pythonPackage") or key == agent_python_packages.RETIRED_QWENPAW:
        return agent_python_packages.owns_install(key)
    if spec.get("nativeRelease"):
        return acp_native_packages.owns_install(key)
    if key in _SHARED_NPM_AGENTS:
        try:
            return agent_environments.owns_npm(key) or _shared_npm_present(key, _shared_npm_targets(key))
        except OSError:
            return False
    if spec.get("installer") == "npm" and spec.get("probe") == "acp":
        return _private_acp_package(key)
    return key in _SPECS and key != "pi" and spec.get("installer") != "manual" and not is_bundled(key)


def _check_bundled_pi(jid: str) -> None:
    issue = bundled_pi_issue(refresh=True)
    if issue:
        _done(jid, False, issue, 2)
        return
    version = _version_of("pi")[0]
    label = f"Pi {version}" if version else "Pi"
    _done(jid, True, f"内置 {label} 启动检查通过。升级 SoduWork 时会一起升级。")


def start_install(key: str, action: str, *, owner_id: str = "", repair: bool = False) -> str:
    """Start an explicit lifecycle or account-login job and return its polling ID."""
    if key not in _SPECS:
        if key == agent_python_packages.RETIRED_QWENPAW and action == "uninstall" and can_uninstall(key):
            jid = _new_job(key, action)
            _spawn(jid, _uninstall_retired, key)
            return jid
        raise ValueError("该执行底座已不可用，请选择其他底座")
    if action not in {"install", "update", "uninstall", "check", "login", "login-reuse", "login-isolated"}:
        raise ValueError("Unsupported Agent installation action")
    if action.startswith("login") and key != "codex":
        raise ValueError("Account login is supported only for Codex")
    jid = _new_job(key, action)
    if action in {"install", "update"} and (issue := _install_platform_issue(_SPECS[key])):
        _done(jid, False, issue)
        return jid
    if action == "uninstall" and not can_uninstall(key):
        external = key in _SHARED_NPM_AGENTS or _SPECS[key].get("probe") == "acp"
        detail = ("未确认受管安装，外部底座请通过原安装渠道卸载。" if external
                  else "该底座是 SoduWork 必需组件，不能单独卸载。")
        _done(jid, False, detail)
        return jid
    if action.startswith("login"):
        from . import codex_login_flow
        with _JOB_LOCK:
            _JOBS[jid].update(_owner=owner_id, auth={"state": "checking"})
        if not codex_login_flow.reserve(jid, _data_root()):
            with _JOB_LOCK:
                _JOBS[jid]["auth"] = {"state": "failed", "reason": "login_busy"}
            _done(jid, False, "这台电脑已有 Codex 授权正在进行，请先完成或取消", 409)
            return jid
        _spawn(jid, _run_codex_login)
        return jid
    if is_bundled(key):
        _spawn(jid, _check_bundled_pi)
        return jid
    spec = _SPECS.get(key) or {}
    if acp_native_packages.asset_for(spec) or (spec.get("nativeRelease") and action == "uninstall"):
        _spawn(jid, _run_managed, key, action)
        return jid
    if spec.get("installer") == "manual":
        _done(jid, False, str(spec.get("install_how") or
                              "Install this Agent in an isolated Runner environment, then retry detection."))
        return jid


    if spec.get("installer") == "managed":
        _spawn(jid, _run_managed, key, action)
    elif key == "codex" and action == "update" and repair:
        _spawn(jid, _run_npm_installation, key, action, True)
    else:
        _spawn(jid, _run_npm_installation, key, action)
    return jid


def _run_codex_login(jid: str) -> None:
    from . import codex_login_flow
    def publish(auth):
        with _JOB_LOCK:
            if jid in _JOBS:
                _JOBS[jid]["auth"] = dict(auth)
    with _JOB_LOCK:
        action = (_JOBS.get(jid) or {}).get("action")
    ok, detail, code = codex_login_flow.run(jid, _bin_of("codex"), _data_root(),
                                         publish=publish, isolated=action == "login-isolated", reuse=action == "login-reuse")
    _done(jid, ok, detail, code)


def cancel_login(jid: str, *, owner_id: str = "") -> dict:
    """Cancel only the requested login, never the machine's newest job."""
    from . import codex_login_flow
    with _JOB_LOCK:
        current = _JOBS.get(jid)
        if (not current or current.get("key") != "codex" or current.get("action") not in {"login", "login-reuse", "login-isolated"}
                or current.get("_owner", "") != owner_id):
            raise ValueError("没有这个 Codex 授权任务，或任务不属于当前账号")
        if current["state"] == "done":
            return {"jobId": jid, "cancelled": False, "state": "done"}
    cancelled = codex_login_flow.cancel(jid, _data_root())
    return {"jobId": jid, "cancelled": cancelled, "state": "cancelling"}


def _run_managed(jid: str, key: str, action: str) -> None:
    try:
        _phase(jid, "install")
        def say(line):
            _say(jid, line)
        spec = _SPECS[key]
        if spec.get("nativeRelease") or spec.get("pythonPackage"):
            def verify(exe):
                _phase(jid, "verify")
                return _acp_install_issue(jid, key, exe)
            if spec.get("pythonPackage"):
                ok, detail = agent_python_packages.manage(key, spec, action, say,
                    lambda args, **opts: _stream(jid, args, quiet_re=r".", **opts), verify)
                active = agent_python_packages.current(key, spec)
            else:
                ok, detail = acp_native_packages.manage(key, spec, action, say, verify)
                active = acp_native_packages.current(key, spec)
            if ok and action in {"install", "update"}:
                if not active or os.path.normcase(_bin_of(key)) != os.path.normcase(active[0]):
                    ok, detail = False, "已安装私有底座，但执行机选中了其他路径。请检查底座路径覆盖配置。"
        else:
            ok, detail = managed_agents.install(action, say)
        _done(jid, ok, detail)
    except Exception as exc:  # noqa: BLE001
        _done(jid, False, f"{(_PROFILES.get(key) or {}).get('name') or key} 安装失败：" + str(exc)[:220])




def _uninstall_retired(jid: str, key: str) -> None:
    ok, detail = agent_python_packages.uninstall(key)
    _done(jid, ok, detail)


def _acp_install_issue(jid: str, key: str, executable: str) -> str:
    """Negotiate the actual ACP transport without opening a session or contacting a model."""
    from .local_base import _env_for
    _say(jid, "正在检查 ACP 初始化握手…")
    try:
        with tempfile.TemporaryDirectory(prefix="soduwork-acp-install-") as workspace:
            prof = _PROFILES[key]
            cfg: dict = {"local_cli": key, "local_workspace_root": workspace}
            if key == "codex":
                cfg["accessPolicy"] = {"mode": "readonly"}
            args = prof["start"]("", "work", workspace, cfg)
            if key == "codex":
                from . import codex_account_acp
                keep = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "LANG"}
                env = {k: v for k, v in os.environ.items() if k.upper() in keep}
                env.update(HOME=workspace, USERPROFILE=workspace, APPDATA=workspace, LOCALAPPDATA=workspace,
                           CODEX_HOME=workspace, TMP=workspace, TEMP=workspace, TMPDIR=workspace)
                codex_account_acp.prepare_env(env, cfg, executable, runtime_root=workspace)
                env.pop("OPENAI_API_KEY", None)
            elif managed_provider(key):
                env = _env_for(prof, cfg, require_model=False, runtime_root=workspace)
            else:
                env = _env_for(prof, cfg, require_model=False)
            argv = _command_argv(executable, args, workspace, cfg, prof)
            argv.insert(argv.index("--"), "--initialize-only")
            code, _ = _stream(jid, argv, cwd=workspace, env=bind_command_environment(env, argv),
                              timeout=60, quiet_re=r".")
            if not code:
                return ""
    except (OSError, RuntimeError, ValueError):
        pass
    return "ACP 初始化失败。请检查该执行机上的底座依赖、账号配置和启动路径后重试。"


def _openclaw_install_issue(jid: str, executable: str, version: str) -> str:
    """The ACP bridge connects to its Gateway before initialize. Check its installed CLI offline."""
    try:
        command = acp_agents.executable_command("openclaw", executable)
        if len(command) != 2:
            return "找不到 OpenClaw 固定 npm 包声明的 ACP 程序入口，请重新安装。"
        with tempfile.TemporaryDirectory(prefix="soduwork-openclaw-install-") as root:
            keep = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
                    "PROGRAMFILES", "PROGRAMFILES(X86)", "LANG"}
            env = {key: value for key, value in os.environ.items() if key.upper() in keep}
            env.update(HOME=root, USERPROFILE=root, LOCALAPPDATA=root, APPDATA=root,
                       TMP=root, TEMP=root, TMPDIR=root, XDG_CONFIG_HOME=root,
                       OPENCLAW_STATE_DIR=root, OPENCLAW_CONFIG_PATH=os.path.join(root, "openclaw.json"),
                       NO_COLOR="1")
            bind_command_environment(env, command)
            _say(jid, "正在检查 OpenClaw 版本和本机 ACP 子命令…")
            code, reported = _stream(jid, [*command, "--version"], cwd=root, env=env, timeout=30, quiet_re=r".")
            if code or not re.search(r"(?m)^OpenClaw\s+" + re.escape(version) + r"(?:\s|$)", _probe_console_text(reported)):
                return "OpenClaw 实际版本与所安装的固定版本不一致，请重新安装。"
            code, help_text = _stream(jid, [*command, "acp", "--help"], cwd=root, env=env, timeout=45, quiet_re=r".")
            if code or not re.search(r"(?m)^Usage:\s+openclaw acp\b", _probe_console_text(help_text)):
                return "OpenClaw 的 ACP 子命令未能启动，请检查安装完整性。"
    except (OSError, ValueError, RuntimeError):
        return "无法启动 OpenClaw 固定版本的命令行程序，请检查运行环境。"
    return ""


def _codex_repair_cli() -> str:
    """Pin a working external CLI only for an explicit adapter repair, before staging."""
    from . import codex_account_acp as account
    errors: list[Exception] = []
    executable = _bin_of("codex", errors=errors)
    issue = _runtime_issue("codex")
    if errors or issue == _CODEX_LOOKUP_ISSUE:
        raise RuntimeError(_CODEX_LOOKUP_ISSUE)
    if executable and not issue and _selected_cli_version("codex", cached=False, executable=executable):
        raise RuntimeError("Codex 当前已可启动，请重新探测后再决定是否更新。")
    if not executable or issue != account.BROKEN_ADAPTER:
        return ""
    path = Path(executable).resolve(strict=True)
    root = Path(agent_npm_runtime.private_prefix(shared=True)).parent.resolve()
    if path.is_relative_to(root) or _private_codex_present():
        return ""
    if not _selected_cli_version("codex", cached=False, executable=executable):
        raise RuntimeError("无法确认系统 Codex 是否可运行，请重新探测。")
    return str(path)


def _shared_dsh_present() -> bool:
    root = Path(agent_npm_runtime.private_root(shared=True))
    directory = Path(agent_npm_runtime.private_bin_dir(agent_npm_runtime.private_prefix(shared=True)))
    names = [*acp_agents.CATALOG["dsh"]["bins"], "dsh-acp.ps1"]
    for path in [root / _SPECS["dsh"]["pkg"], *(directory / name for name in names)]:
        try:
            path.lstat()
            return True
        except FileNotFoundError:
            continue
    return False


def _finish_dsh_uninstall(jid: str, *, shared: bool) -> None:
    detail = "已卸载共享适配器。" if shared else "已卸载此底座的独立安装。"
    try:
        legacy = _shared_dsh_present()
        if shared and legacy:
            _done(jid, False, "受管目录中仍有适配器文件，请重新卸载。", 2)
            return
        errors: list[Exception] = []
        if legacy or agent_environments.owns_npm("dsh") or _bin_of("dsh", errors=errors):
            detail += "仍有其他适配器，已保留运行时。"
        elif (errors or os.environ.get("SODUWORK_AGENT_DSH_BIN") or os.environ.get("SODUWORK_DSH_ACP_MANIFEST")
              or os.path.lexists(agent_environments.agent_root("dsh") / "npm" / "active.json")):
            detail += "无法核实其他适配器，已保留运行时。"
        else:
            detail += dsh_runtime.remove_host(_data_root())
    except (OSError, RuntimeError):
        _done(jid, False, "适配器卸载后无法完成运行时清理，请检查目录和权限。", 2)
        return
    _done(jid, True, detail)


def _run_npm_installation(jid: str, key: str, action: str, repair: bool = False) -> None:
    # Previous installations remain usable. Only explicit setup creates a new
    # toolchain and prefix; removing an old copy uses its original prefix.
    try:
        if action in {"install", "update"}:
            with agent_environments.install_lock(key):
                external = _codex_repair_cli() if key == "codex" and repair else ""
                agent_environments.ensure(key, lambda line: _say(jid, line))
                with agent_environments.staging_npm(key) as publish:
                    _run_npm(jid, key, action, publish=publish, **({"external": external} if external else {}))
        elif action == "uninstall":
            with agent_environments.install_lock(key), (
                dsh_runtime.lock_host(dsh_runtime.host_root(_data_root()), exclusive=True)
                if key == "dsh" else nullcontext()
            ):
                if not agent_environments.owns_npm(key):
                    if key == "dsh" and not _shared_dsh_present():
                        _done(jid, False, "没有找到受管适配器，未清理运行时。", 2)
                        return
                    _run_npm(jid, key, action)
                    return
                agent_environments.remove_npm(key)
                if key == "dsh":
                    _finish_dsh_uninstall(jid, shared=False)
                    return
                if _SPECS[key].get("previousPackages") and _private_acp_package(key):
                    # A Runner upgraded from the shared prefix can also own a legacy launcher.
                    _run_npm(jid, key, action)
                    return
            _done(jid, True, "已卸载此底座的独立安装。")
        else:
            _run_npm(jid, key, action)
    except Exception as exc:
        if action == "uninstall" and key == "dsh":
            _done(jid, False, "卸载未完成，运行时已保留。请确认没有运行中的任务或安装，并检查目录权限。", 2)
            return
        phase = (job(jid) or {}).get("phase", "prepare")
        stage = {"install": "安装软件包", "supplement": "补齐依赖", "verify": "校验安装",
                 "activate": "启用新版本"}.get(phase, "准备独立依赖环境")
        _done(jid, False, f"{stage}失败：{str(exc)[:220]}")


@agent_npm_runtime.serial_install
def _run_npm(jid: str, key: str, action: str, *, publish=None, external: str = "") -> None:
    targets: tuple[Path, ...] = ()
    if action == "uninstall" and key in _SHARED_NPM_AGENTS:
        targets = _shared_npm_targets(key)
        try:
            if not _shared_npm_present(key, targets):
                _done(jid, False, "未找到受管安装，外部程序请通过原安装渠道卸载。", 2)
                return
        except OSError:
            _done(jid, False, "无法核实受管安装，请检查目录权限后重试。", 2)
            return
    elif action == "uninstall" and not can_uninstall(key):
        _done(jid, False, "该底座是 SoduWork 必需组件，不能单独卸载。")
        return
    spec = _SPECS.get(key) or {}
    pkg = spec.get("pkg") or ""
    version = str(spec.get("version") or "").strip()
    verified = _verified_version(key)
    npm_acp = spec.get("probe") == "acp"
    target_pkg = pkg + ("@" + version if version else "")
    if not pkg:
        _done(jid, False, "该 Agent 缺少安装包定义")
        return
    check_entry = (_pi_cli_js() if key == "pi" else _bin_of(key)) if action == "check" else ""
    env = node_env(key if action in {"install", "update", "check"} else "", executable=check_entry or "")
    if not env.get("ok"):
        _done(jid, False, env.get("why") or "Node.js 版本不满足该 Agent 的要求")
        return
    npm = [env["nodePath"], env["npmPath"]]
    process_env = agent_npm_runtime.environment(env, install=True)
    _phase(jid, "install")
    if publish:
        commit = publish

        def publish(**kwargs):
            _phase(jid, "activate")
            commit(**kwargs)

    failure = ""

    def run(args, **kwargs):
        nonlocal failure
        code, output = agent_npm_network.run(npm, args, env=process_env,
            execute=lambda argv, **opts: _stream(jid, argv, **opts),
            say=lambda line: _say(jid, line), **kwargs)
        if code and action in {"install", "update"}:
            failure = agent_npm_network.failure_kind(code, output)
        return code, output

    def check_install(code, step="安装"):
        if code:
            _done(jid, False, f"{step}失败（npm 退出码 {code}），请查看安装日志。", code, failure=failure)
            return False
        _phase(jid, "verify")
        return True

    if action == "check":
        # Registry version checks are read-only.
        # Checking a version does not modify installed software.
        code, out = run(["view", target_pkg, "version"], timeout=90)
        latest = (out.strip().splitlines() or [""])[-1].strip()
        # Use package metadata with CLI fallback, matching installation detection.
        # Executable-only installations remain valid.
        if code != 0 or not latest:
            _done(jid, False, "查不到版本（多半是这台机器连不上 npm registry）", code)
            return
        if npm_acp:
            exe = _bin_of(key) or ""
            cur = _pkg_version(pkg, executable=exe)
            if latest != version:
                _done(jid, False, f"版本查询不一致：需要 {version}，实际返回 {latest}", 2)
            else:
                current = f"当前版本 {cur}" if cur else ("已找到外部执行程序" if exe else "尚未安装")
                _done(jid, True, f"{current}。管理页安装版本为 {version}。", code)
            return
        cur = _version_of(key)[0]
        if verified:
            if latest != verified:
                _done(jid, False, f"版本查询不一致：需要已验证版本 {verified}，实际返回 {latest}", 2)
            elif not cur:
                _done(jid, True, f"已验证版本是 {verified}，这台设备尚未安装", code)
            elif cur != verified:
                _done(jid, True, f"当前为 {cur}；SoduWork 已验证版本为 {verified}，请点「更新」切换。", code)
            elif issue := (_runtime_issue(key) or _verified_cli_issue(key, _selected_cli_version(key))):
                _done(jid, False, f"已安装已验证版本 {cur}，但{issue}", 2)
            else:
                _done(jid, True, f"已安装 SoduWork 已验证版本 {cur}", code)
            return
        if not cur:
            _done(jid, True, f"最新是 {latest}，你这台还没装", code)
        elif cur == latest:
            issue = _runtime_issue(key)
            if issue:
                _done(jid, False, f"适配器已经是最新的 {cur}，但{issue}", 2)
            else:
                _done(jid, True, f"已经是最新的 {cur}", code)
        else:
            _done(jid, True, f"有新版：{cur} → {latest}", code)
        return
    if action == "uninstall":
        packages = [pkg, *spec.get("previousPackages", ())]
        # Codex's native package is shared with personal-account execution.
        # Removing an adapter must not remove another runtime's dependency.
        code, _ = run(["uninstall", "-g", *packages], timeout=300)
        if npm_acp and code == 0:
            if _private_acp_package(key) or agent_npm_runtime.private_bin(acp_agents.CATALOG[key]["bins"]):
                _done(jid, False, "私有安装目录仍有此底座的文件，请重新卸载。", 2)
            else:
                detail = "已卸载私有安装。"
                if _bin_of(key):
                    detail += "这台执行机仍可使用外部安装的执行程序。"
                _done(jid, True, detail, code)
            return
        if targets and code == 0:
            try:
                if _shared_npm_present(key, targets):
                    _done(jid, False, "受管目录中仍有此底座的文件，请重新卸载。", 2)
                    return
            except OSError:
                _done(jid, False, "无法核实卸载结果，请检查目录权限后重试。", 2)
                return
        if code == 0 and key == "dsh":
            try:
                _finish_dsh_uninstall(jid, shared=True)
                return
            except Exception as exc:  # noqa: BLE001
                _done(jid, False, "适配器已卸载，但 SoduWork 运行时清理失败：" + str(exc)[:220], 2)
                return
        if code:
            _done(jid, False, f"卸载失败（npm 退出码 {code}）", code)
        elif targets:
            detail = "已卸载受管安装。"
            if _bin_of(key):
                detail += "执行机上仍有其他安装的执行程序。"
            _done(jid, True, detail, code)
        elif left := _bin_of(key):
            _done(jid, False, "npm 说卸掉了，但可执行文件还在：" + left, code)
        else:
            _done(jid, True, "卸干净了", code)
        return
    # Install and update use the catalog pin when one is declared; other
    # packages retain their existing latest-version behavior.
    install_deadline = time.monotonic() + 900
    runtime_detail = ""
    reported = ""
    options = ["--include=optional", "--engine-strict"]
    if pkg == "openclaw" and agent_npm_runtime.version_tuple(env.get("npm", "")) >= (11, 16, 0):
        options.append("--allow-scripts=openclaw")
    code = 0
    if not external:
        code, _ = run(["install", "-g", *options, target_pkg], timeout=900)
        agent_npm_runtime.activate_environment()
    if npm_acp:
        if not check_install(code):
            return
        exe = agent_npm_runtime.private_bin(acp_agents.CATALOG[key]["bins"])
        if not exe or _pkg_version(pkg, executable=exe) != version:
            _done(jid, False, f"找不到 {target_pkg} 对应的私有执行程序，请重新安装。", 2)
            return
        selected = _bin_of(key)
        if not selected or os.path.normcase(os.path.abspath(selected)) != os.path.normcase(os.path.abspath(exe)):
            _done(jid, False, f"已安装 {target_pkg}，但当前执行程序路径被覆盖。请检查执行机的底座路径配置。", 2)
            return
        if key == "openclaw":
            issue = _openclaw_install_issue(jid, exe, version)
            completed = f"已安装 {target_pkg} 并检查了 ACP 子命令。请配置并启动 Gateway，再点「测一下」验证模型对话。"
        else:
            issue = _acp_install_issue(jid, key, exe)
            completed = f"已安装 {target_pkg} 并通过 ACP 握手。请点「测一下」验证模型连接。"
        if not issue and publish:
            publish()
        _done(jid, not issue, issue or completed, 2 if issue else 0)
        return
    if not check_install(code):
        return
    if verified:
        # Inspect the tree npm was asked to install. Legacy/global metadata
        # must not hide a missing or wrong private installation, particularly
        # before DSH activates a runtime derived from that adapter.
        actual = _pkg_version(pkg, root=agent_npm_runtime.private_root())
        if issue := _verified_version_issue(key, actual):
            _done(jid, False, issue, 2)
            return
        if key == "dsh" and not publish and (issue := _verified_cli_issue(key, _selected_cli_version(key, cached=False))):
            _done(jid, False, issue, 2)
            return
    checked = None

    def publish_checked():
        if checked and checked != _install_commands(key, env["nodePath"]):
            raise RuntimeError("校验期间底座启动入口已改变，请重新探测。")
        if publish:
            publish()

    if publish and (verified or key == "pi"):
        try:
            checked = _install_commands(key, env["nodePath"])
        except _SelectedRuntimeError as exc:
            _done(jid, False, str(exc), 2)
            return
        if key == "pi" and _pkg_version(pkg, root=agent_npm_runtime.private_root(key=key)) != version:
            _done(jid, False, "本次安装的 Pi 版本与指定版本不一致。", 2)
            return
        commands = [checked.selected]
        if checked.staged != checked.selected:
            commands.append(checked.staged)
        for command in commands:
            reported = _short(command[0], [*command[1:], "--version"])
            if issue := _verified_cli_issue(key, reported, expected=version):
                if command != checked.selected:
                    issue = f"本次安装的 {target_pkg} 启动自检失败，请重新安装。"
                _done(jid, False, issue, 2)
                return

        if key != "dsh":
            if issue := _runtime_issue(key):
                _done(jid, False, issue, 2)
                return
            publish_checked()
            _done(jid, True, f"装好了：{target_pkg}", code)
            return
    if key == "codex":
        from .codex_account_acp import PACKAGE
        _phase(jid, "supplement")
        _say(jid, "正在补齐 Codex 安全权限适配器，保留个人账号登录…")
        code, _ = run(["install", "-g", "--include=optional", "--engine-strict", PACKAGE], timeout=900)
        agent_npm_runtime.activate_environment()
        if not check_install(code, "权限适配器安装"):
            return
    if code == 0 and key == "dsh":
        stage = ""
        try:
            adapter = checked.entry if checked else _bin_of(key)
            _say(jid, "正在校验并准备 DeepSeek Harness 固定版本运行时…")
            plan = dsh_runtime.stage_bundled_runtime(
                _data_root(), adapter, agent_npm_runtime.private_root() or _npm_root())
            stage = str(plan["path"])
            for native in plan.get("nativePackages") or []:
                _phase(jid, "supplement")
                label = f"{native['name']}@{native['version']}"
                _say(jid, "正在补齐当前系统原生组件：" + label)
                pack_argv = dsh_runtime.native_pack_argv(env["npmPath"], stage, native)
                if not pack_argv:
                    raise RuntimeError("无法生成原生组件下载命令：" + label)
                native_code, _ = run(pack_argv[1:], timeout=300)
                if native_code != 0:
                    code = native_code
                    raise RuntimeError("原生组件下载失败：" + label)
                dsh_runtime.install_native_pack(stage, native)
            _phase(jid, "verify")
            _say(jid, "正在启动临时运行时，验证完整插件树…")
            # A freshly extracted Windows plugin tree can exceed 20 seconds on
            # its first boot. Keep the complete ACP handshake and a bounded
            # cold-start budget; ordinary runtime probes retain their deadline.
            stage_issue = dsh_runtime.stage_boot_issue(
                adapter, stage, str(plan["version"]), timeout=60)
            if stage_issue:
                raise RuntimeError(stage_issue)

            def commit_adapter():
                if checked:
                    issue = dsh_runtime.boot_issue(adapter, _data_root(), str(plan["version"]), force=True)
                    if issue:
                        raise RuntimeError(issue)
                if not checked or checked.selected != checked.staged:
                    issue = _runtime_issue(key) or _acp_runtime_issue(key, probe=True)
                    if issue:
                        raise RuntimeError(issue)
                publish_checked()

            dsh_runtime.activate_stage(
                stage, _data_root(), str(plan["version"]),
                str(plan.get("sha256") or ""), executable=adapter, commit=commit_adapter)
            stage = ""
            _done(jid, True, f"已安装 {pkg}@{version} 并验证 DeepSeek Harness 执行运行时。", code)
            return
        except Exception as exc:  # noqa: BLE001
            runtime_detail = "DeepSeek Harness 运行时准备失败：" + str(exc)[:300]
            _say(jid, runtime_detail)
            code = code or 2
        finally:
            dsh_runtime.discard_stage(stage)
    recoverable = (_WIN and publish and key in {"codex", "codex-harness"}
                   and agent_environments.installing_key() == key)
    if code == 0 and key == "codex-harness" and not _codex_native_matches(
            _codex_dependency_version(), _codex_native_version()):
        from .agent_codex_install import repair_native
        recoverable = False
        _say(jid, "正在补齐当前平台的 Codex 官方执行包…")
        _phase(jid, "supplement")
        code, runtime_detail = repair_native(run)
        if not code:
            _phase(jid, "verify")
        if runtime_detail:
            _say(jid, runtime_detail)
    # Only the call that actually attempted CreateProcess may request a retry.
    # In particular, cache waiters cannot infer a path error from an empty result.
    long_paths = []

    def on_launch_error(executable, exc):
        if getattr(exc, "winerror", None) == 206:
            long_paths.append(executable)

    def probe(executable, args, **kwargs):
        return _short(executable, args, on_launch_error=on_launch_error, **kwargs)

    ver = _pkg_version(pkg, root=agent_npm_runtime.private_root()) if verified else _pkg_version(pkg)
    issue = _verified_version_issue(key, ver)
    if not issue:
        issue = (_runtime_issue(key, native_probe=probe) if recoverable and key == "codex-harness"
                 else _runtime_issue(key))
    if code == 0 and not issue:
        if recoverable and key == "codex":
            reported = _selected_cli_version(key, cached=False, probe=probe)
        else:
            reported = _selected_cli_version(key, cached=False)
    if code == 0 and long_paths:
        from .agent_codex_paths import recover
        _say(jid, "Windows 启动路径过长，正在离线调整本次 Codex 安装目录…")
        try:
            reported = recover(key, long_paths[0], install_deadline, lambda args, timeout:
                               _stream(jid, [*npm, *args], env=process_env, timeout=timeout))
            ver = _pkg_version(pkg, root=agent_npm_runtime.private_root())
            issue = ""
        except (OSError, ValueError, RuntimeError) as exc:
            _done(jid, False, f"Windows 启动路径过长（206），离线调整失败：{str(exc)[:180]}", 2)
            return
    if code == 0 and not issue:
        if not reported:
            issue = "安装包已写入，但 Agent 启动自检失败；请检查 Node 版本、系统架构和原生依赖。"
        else:
            issue = _verified_cli_issue(key, reported)
    if key == "codex" and publish and not code and not issue:
        from .agent_codex_install import verify_account
        try:
            version = verify_account(external, reported, publish, lambda exe: _acp_install_issue(jid, key, exe))
        except (OSError, ValueError, RuntimeError) as exc:
            _done(jid, False, f"Codex 安装校验失败：{str(exc)[:220]}", 2)
            return
        _done(jid, True, f"Codex {version} 已通过启动和权限通道自检。", 0)
        return
    runtime_ready = not issue
    if code == 0 and ver and runtime_ready:
        if publish:
            publish()
        _done(jid, True, f"装好了：{pkg}@{ver}", code)
    else:
        # A zero exit code is insufficient unless the package is actually installed.
        detail = (runtime_detail or issue or
                  f"没装上（npm 退出码 {code}）。日志里搜 npm ERR! 看原因。")
        _done(jid, False, detail, code)


# Runtime probes.
def start_probe(key: str, llm: dict, *, private: bool = False) -> str:
    """The caller resolves llm base, key, and model using the dispatch credentials. An empty
    configuration selects runtime-managed authentication.
    """
    if key not in _PROFILES:
        raise ValueError("该执行底座已不可用，请选择其他底座")
    llm = dict(llm or {})
    if llm.get("localOnly") is True and not private:
        raise ValueError("本地模型测试只允许通过本机私有通道执行")
    if private and (llm.get("localOnly") is not True or
                    AGENTS.get(key, {}).get("modelMode") != "managed"):
        raise ValueError("本地模型测试只支持本机受管型执行底座")
    jid = _new_job(key, "probe", private=private)
    _spawn(jid, _run_probe, key, llm or {})
    return jid


def _probe_ws() -> str:
    """Use a temporary probe directory under LOCALAPPDATA, avoiding repository or home-directory
    pollution.
    """
    d = os.path.join(_data_root(), "agent-probe")
    os.makedirs(d, exist_ok=True)
    return d


def _probe_args(key: str, args: list[str]) -> list[str]:
    """Run a minimal real probe without user sessions or extensions."""
    out = list(args)
    if key == "pi":
        out += ["--no-session", "--no-tools", "--no-extensions", "--no-skills",
                "--no-prompt-templates", "--no-themes", "--no-context-files"]
    return out


def _run_probe(jid: str, key: str, llm: dict) -> None:
    with _JOB_LOCK:
        private = bool((_JOBS.get(jid) or {}).get("_private"))
    if private or managed_provider(key):
        # MiniMax's SQLite backup appends a long filename beneath the scoped
        # model home; short probe roots leave room on Windows.
        with tempfile.TemporaryDirectory(prefix="sw-") as root:
            workspace = os.path.join(root, "workspace")
            os.makedirs(workspace)
            _run_probe_once(jid, key, llm, workspace=workspace, runtime_root=root, private=private)
        if private:
            with _JOB_LOCK:
                outcome = (_JOBS.get(jid) or {}).pop("_privateOutcome", False)
            _done(jid, outcome, "")
        return
    _run_probe_once(jid, key, llm)


def _run_probe_once(jid: str, key: str, llm: dict, *, workspace=None,
                    runtime_root=None, private=False) -> None:
    prof = _PROFILES.get(key) or {}
    steps: list[dict] = []

    revision = ""

    def _fin(ok: bool, detail: str) -> None:
        if private:
            # Do not expose completion before the private configuration is removed.
            with _JOB_LOCK:
                if jid in _JOBS:
                    _JOBS[jid]["_privateOutcome"] = bool(ok)
            return
        rec = {"ok": ok, "detail": detail, "at": time.time(), "steps": steps}
        if revision:
            rec["runtimeRevision"] = revision
            if revision.startswith("opaque-acp-"):
                rec["probeGeneration"] = _ACP_PROBE_GENERATION.hex
        _save_probe(key, rec)
        _done(jid, ok, detail)

    binp = _bin_of(key)
    if not binp:
        steps.append({"name": "装了吗", "ok": False, "detail": "找不到可执行文件"})
        _fin(False, (_SPECS.get(key) or {}).get("install_how") or "还没装。先点「装上」。")
        return

    # First check process startup without spending model tokens.
    revision = _account_acp_probe_revision(key, binp)
    ver = ""
    if key == "freehand":
        # Even a one-word prompt could invoke Bash. Never manufacture an
        # unrestricted session for the management page's connection check.
        issue = _acp_install_issue(jid, key, binp)
        detail = issue or "ACP 握手通过。未调用模型，实际对话需明确授权完全访问。"
        steps.append({"name": "ACP 握手", "ok": not issue, "detail": detail})
        _fin(not issue, detail)
        return
    if (_SPECS.get(key) or {}).get("probe") != "acp":
        argv0 = list((prof.get("argv_prefix") or (lambda: []))())      # Pi uses its cli.js entry point.
        _say(jid, "① 先看它跑不跑得起来…")
        ver = _short(binp, [*argv0, "--version"], timeout=25)
        if not ver:
            steps.append({"name": "跑得起来吗", "ok": False, "detail": "问它版本，没有回话"})
            _fin(False, "装是装了，但它跑不起来（问版本都不吭声）。多半是装坏了——试试「重装」。")
            return
        steps.append({"name": "跑得起来吗", "ok": True, "detail": ver})
        _say(jid, "   版本：" + ver)

    # Then perform a minimal model request.
    if prof.get("needs_llm") and not (llm.get("base") and llm.get("model") and
                                       (llm.get("key") or llm.get("localOnly") is True)):
        steps.append({"name": "能干活吗", "ok": False, "detail": "还没有能用的模型"})
        _fin(False, "它跑得起来，但 SoduWork 这边没有能用的模型——先去「我的模型」配一把 key。")
        return

    from .local_base import _env_for
    cfg: dict = {"llm": llm, "local_cli": key}
    # _env_for writes models.json and prepares environment variables.
    # Reuse the execution configuration logic.
    try:
        ws = workspace or _probe_ws()
        sid = str(uuid.uuid4())
        start: Callable[..., list] = prof.get("start") or (lambda *a, **k: [])
        if key == "codex":
            from . import access_policy
            # The chat path selects account ACP before building its environment.
            # Use that same path in a private readonly workspace; legacy exec
            # success does not prove the installed permission adapter works.
            cfg["accessPolicy"] = access_policy.normalize({
                "schema": access_policy.SCHEMA, "mode": "readonly", "revision": 1,
                "workspaceRoot": os.path.abspath(ws)})
            args = _probe_args(key, start(sid, "plan", ws, cfg))
            env = _env_for(prof, cfg, runtime_ref="probe-" + sid)
            from . import codex_account_home
            revision = codex_account_home.probe_revision(env.get("CODEX_HOME", ""), binp)
        else:
            if private:
                from . import access_policy
                if key == "opencode" and managed_agents.managed_binary() == binp:
                    from .opencode_dependencies import copy_for_probe
                    copy_for_probe(_data_root(), runtime_root, ver)
                cfg["local_workspace_root"] = ws
                cfg["accessPolicy"] = access_policy.normalize({
                    "schema": access_policy.SCHEMA, "mode": "readonly", "revision": 1,
                    "workspaceRoot": os.path.abspath(ws)})
                args = _probe_args(key, start(sid, "plan", ws, cfg))
                env = _env_for(prof, cfg, runtime_ref="probe-" + sid, runtime_root=runtime_root)
            else:
                if managed_provider(key):
                    env = _env_for(prof, cfg, runtime_ref="probe-" + sid, runtime_root=runtime_root)
                else:
                    env = _env_for(prof, cfg)
                args = _probe_args(key, start(sid, "work", ws, cfg))
    except Exception as e:  # noqa: BLE001
        from .codex_runtime_home import CodexLoginError
        from .enterprise_acp import ModelRouteError
        # These typed errors contain credential-free public diagnostics.
        detail = (str(e) if isinstance(e, (CodexLoginError, ModelRouteError)) else
                  f"准备 CLI 运行环境失败（{type(e).__name__}），请检查依赖、配置与目录权限后重试")
        steps.append({"name": "能干活吗", "ok": False, "detail": detail})
        _fin(False, detail)
        return
    _say(jid, "② 让它真干一轮最小的活（要它把两段拼成一个词说回来）…")
    # Hide raw JSON protocol lines from user-facing logs.
    # Machine-readable JSON is not progress text.
    # Display progress and the final verdict.
    # _why_failed extracts errors while raw output remains available for validation.
    try:
        argv = _command_argv(binp, args, ws, cfg, prof)
        bind_command_environment(env, argv)
        options = {"timeout": 180}
        code, out = _stream(jid, argv, cwd=ws, env=env, **options,
                            quiet_re=r"." if managed_provider(key) else r"^\s*\{", stdin_text=_PROMPT)
    except Exception as e:  # noqa: BLE001 - keep persisted probe and job outcome consistent
        detail = f"CLI 测试进程未能正常运行（{type(e).__name__}），请检查依赖、可执行文件与目录权限后重试"
        steps.append({"name": "能干活吗", "ok": False, "detail": detail})
        _fin(False, detail)
        return
    # Determine success from response content, not only the exit code.
    # OpenCode can exit successfully after an authentication failure.
    # Require the joined marker in the response.
    # An echoed prompt cannot satisfy this check.
    hit = _probe_succeeded(out, code, _TOKEN)
    why = "" if hit else _why_failed(out, code, enterprise=bool(managed_provider(key)))
    if not hit and key == "openclaw":
        if any(error in out.lower() for error in ("econnrefused", "gateway closed", "gateway connect failed")):
            why = "OpenClaw 未能连接 Gateway。请检查所选执行机上的 Gateway 地址、认证和运行状态，再重新测试。"
    steps.append({"name": "能干活吗", "ok": hit,
                  "detail": ("通过" if hit else why)})
    if hit:
        label = " ".join(filter(None, (prof.get("name"), ver)))
        _fin(True, f"通了 —— {label} 真跑了一轮，口令对上了。")
    else:
        # Include recognized failure reasons in the log.
        # Otherwise filtering JSON could hide the actual failure.
        _say(jid, "   没通：" + why)
        _fin(False, why)


def configure(key: str, llm: dict) -> dict:
    """Rewrite configuration without starting execution."""
    prof = _PROFILES.get(key) or {}
    if not prof:
        return {"ok": False, "detail": "该执行底座已不可用，请选择其他底座"}
    if not prof.get("needs_llm"):
        return {"ok": True, "detail": (_SPECS.get(key) or {}).get("config_how", "这个不用配")}
    if not (llm.get("base") and llm.get("model") and
            (llm.get("key") or llm.get("localOnly") is True)):
        return {"ok": False, "detail": "还没有能用的模型——先去「我的模型」配一把 key"}
    from .local_base import _env_for
    if managed_provider(key):
        from .enterprise_acp import ModelRouteError, validate_route
        try:
            validate_route(llm)
        except ModelRouteError as exc:
            return {"ok": False, "detail": str(exc)}
        return {"ok": True, "detail": "模型配置已检查，执行时会使用所选服务和模型。"}
    _env_for(prof, {"llm": llm, "local_cli": key})
    return {"ok": True, "detail": (_SPECS.get(key) or {}).get("config_how", "配好了")}


__all__ = ["node_env", "detect", "detect_all", "is_bundled", "start_install",
           "start_probe", "job", "configure", "_SPECS"]
