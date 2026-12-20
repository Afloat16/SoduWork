"""A single offline npm re-layout for a staged Windows Codex CreateProcess error."""
from __future__ import annotations

import json
import re
import time
from pathlib import Path

from . import agent_environments
from . import agent_npm_runtime as npm
from . import agent_setup_runtime as runtime
from .agent_installation import selected_manifest
from .codex_account_acp import PACKAGE

_NATIVE = "@openai/codex-win32-x64"
_BINARY = Path("vendor/x86_64-pc-windows-msvc/bin/codex.exe")


def _version(directory, expected):
    manifest = directory / "package.json"
    if manifest.resolve(strict=True) != manifest:
        raise ValueError("不能确认安装包的真实位置。")
    info = json.loads(manifest.read_text(encoding="utf8"))
    version = info.get("version") if isinstance(info, dict) and info.get("name") == expected else None
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?", version, re.ASCII):
        raise ValueError("不能确认安装包的准确版本。")
    return version


def _layout(key, executable):
    from . import agent_setup, codex_account_acp
    stage = agent_environments.prefix(key)
    root = stage / "node_modules"
    if (root != Path(npm.private_root(key=key)) or root.resolve(strict=True) != root
            or not re.fullmatch(r"release-[0-9a-f]{32}", stage.name)):
        raise ValueError("无法确认本次安装目录。")
    adapter = root / PACKAGE
    own = npm.isolated_bin(key, ["codex-acp"])
    selected = codex_account_acp.adapter_bin() if key == "codex" else agent_setup._bin_of(key)
    if (not own or own != selected or Path(own).resolve(strict=True) != Path(own)
            or Path(selected_manifest(PACKAGE, own)) != adapter / "package.json"):
        raise ValueError("权限适配器未指向本次安装。")
    if key == "codex":
        package = root / "@openai/codex"
        binary = Path(agent_setup._bin_of(key))
    else:
        package = Path(runtime._codex_package_dir())
        binary = Path(runtime._codex_native_binary())
        if package not in (root / "@openai/codex", adapter / "node_modules/@openai/codex"):
            raise ValueError("Codex 依赖来自其他安装。")
    candidates = [package / "node_modules" / _NATIVE, root / _NATIVE]
    if key == "codex-harness":
        candidates.append(adapter / "node_modules" / _NATIVE)
    if (binary != Path(executable) or binary.resolve(strict=True) != binary or not binary.is_file()
            or binary not in [base / _BINARY for base in candidates]):
        raise ValueError("原生程序不属于本次安装。")
    version = _version(package, "@openai/codex")
    if _version(binary.parents[3], "@openai/codex") != version + "-win32-x64":
        raise ValueError("原生程序和 Codex 的版本不匹配。")
    return version, _version(adapter, PACKAGE)


def recover(key, executable, deadline, install):
    """No registry fallback, script execution, version change or second attempt."""
    from . import agent_setup
    if (not runtime._WIN or key not in {"codex", "codex-harness"}
            or agent_environments.installing_key() != key or npm.runtime_target(key=key) != ("win32", "x64")):
        raise ValueError("仅支持本次 Windows x64 安装。")
    version, adapter = _layout(key, executable)
    spec = runtime._codex_native_spec(version, key=key)
    if not spec.startswith(_NATIVE + "@npm:"):
        raise ValueError("当前平台不匹配。")
    args = ["install", "-g", "--include=optional", "--engine-strict", "--offline", "--ignore-scripts"]
    if key == "codex":
        args.append("@openai/codex@" + version)
    remaining = int(deadline - time.monotonic())
    if remaining < 1:
        raise RuntimeError("已达到安装时限。")
    code, _ = install([*args, PACKAGE + "@" + adapter, spec], min(remaining, 90))
    if code:
        raise RuntimeError(f"请检查离线缓存和目录权限（npm 退出码 {code}）。")
    shorter = Path(npm.private_root(key=key)) / _NATIVE / _BINARY
    if len(str(shorter)) >= len(str(executable)) or _layout(key, shorter) != (version, adapter):
        raise RuntimeError("调整后路径或版本不符合预期。")
    if issue := agent_setup._runtime_issue(key):
        raise RuntimeError(issue)
    reported = agent_setup._selected_cli_version(key, cached=False)
    if not reported.strip() or reported.split()[-1] != (version if key == "codex" else adapter):
        raise RuntimeError("调整后启动自检失败，请使用较短的安装路径。")
    return reported
