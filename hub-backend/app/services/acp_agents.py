"""ACP Agent catalog and the command adapter used by SoduWork Runner.

Keep this module dependency-free.  ACP agents evolve independently from SoduWork;
the rest of the execution stack must only know the stable profile contract.
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

from ..agent_catalog import acp_specs
from . import dsh_runtime
from . import agent_npm_runtime


CATALOG: dict[str, dict] = acp_specs()


def find_bin(key: str) -> str | None:
    """Find an installed ACP agent without mistaking SoduWork itself for one."""
    if key == "freehand" and sys.platform not in {"linux", "darwin"}:
        return None
    if key == "museapp":
        from . import museapp_acp
        return sys.executable if museapp_acp.configured() else None
    spec = CATALOG.get(key) or {}
    override = os.environ.get("SODUWORK_AGENT_%s_BIN" % key.upper().replace("-", "_"))
    if override:
        path = os.path.abspath(os.path.expanduser(override))
        return path if os.path.isfile(path) else None
    if spec.get("pythonPackage"):
        from . import agent_python_packages
        if python_install := agent_python_packages.current(key, spec):
            return python_install[0]
    if spec.get("nativeRelease"):
        from .acp_native_packages import current
        if installed := current(key, spec):
            return installed[0]
    private = agent_npm_runtime.private_bin(spec.get("bins") or (), key=key)
    if private:
        return private
    if spec.get("launch") == "node":
        return None
    from .agent_installation import path_directories
    directories = path_directories(windows=sys.platform == 'win32')
    if spec.get('probe') == 'acp':
        # Desktop launchers may start before a user installer updates PATH.
        # Check standard per-user locations without invoking a package manager.
        directories.append(str(Path.home() / '.local' / 'bin'))
        if sys.platform == 'win32':
            appdata = os.environ.get('APPDATA')
            if appdata:
                directories.append(os.path.join(appdata, 'npm'))
            for directory in dict.fromkeys(directories):
                for name in spec['bins']:
                    suffixes = ('',) if os.path.splitext(name)[1] else ('.exe', '.cmd', '.bat', '.com')
                    for suffix in suffixes:
                        win_command = os.path.join(directory, name + suffix)
                        if os.path.isfile(win_command):
                            return win_command
            return None
        directories.extend(['/usr/local/bin', '/opt/homebrew/bin'])
        search_path = os.pathsep.join(dict.fromkeys(directories))
        return next((hit for name in spec['bins'] if (hit := shutil.which(name, path=search_path))), None)
    for name in spec.get("bins") or ():
        found = (shutil.which(name, path=os.pathsep.join(directories))
                 if sys.platform == 'win32' else shutil.which(name))
        if not found:
            found = next((hit for directory in directories
                          if (hit := shutil.which(name, path=directory))), None)
        if found:
            return found
    from .local_base import _npm_roots
    from .agent_installation import selected_manifest
    for root in _npm_roots():
        bin_directory = Path(root).parent if sys.platform == 'win32' else Path(root).parent.parent / 'bin'
        for name in spec.get('bins') or ():
            if sys.platform == 'win32' and not name.lower().endswith(('.cmd', '.exe')):
                continue
            candidate = bin_directory / name
            if (candidate.is_file() and (sys.platform == 'win32' or os.access(candidate, os.X_OK))
                    and selected_manifest(spec.get('pkg', ''), str(candidate))):
                return str(candidate)
    return None


def _bridge_path() -> str:
    return str(Path(__file__).with_name("acp_bridge.py"))


def run_args(session_id: str, mode: str, _ws: str | None = None,
             _cfg: dict | None = None) -> list[str]:
    """Opaque metadata consumed by :func:`command_argv`, never by the agent."""
    # `_env_for` runs inside the worker after this function has built the start
    # args, so recording the mode here lets Codex apply the same read/write gate
    # as SoduWork's outer ACP bridge without putting it on the agent command line.
    if isinstance(_cfg, dict):
        _cfg["_soduwork_agent_mode"] = str(mode or "work")
    return ["--soduwork-session", str(session_id or ""), "--soduwork-mode", str(mode or "work")]


def _metadata(args: list[str]) -> tuple[str, str]:
    session, mode = "", "work"
    for i, value in enumerate(args):
        if value == "--soduwork-session" and i + 1 < len(args):
            session = str(args[i + 1] or "")
        elif value == "--soduwork-mode" and i + 1 < len(args):
            mode = str(args[i + 1] or "work")
    return session, mode


def _agent_args(key: str, cfg: dict) -> list[str]:
    spec = CATALOG.get(key) or {}
    args = ["acp"] if key == "opencode" else list(spec.get("acp") or ())
    llm = (cfg or {}).get("llm") or {}
    if spec.get("managedProvider") == "codebuddy-openai-completions" and llm:
        args = [*args, "--setting-sources", "user"]
    if key == "qwen" and llm.get("base") and llm.get("model"):
        # The key remains in OPENAI_API_KEY; only non-secret routing values are argv.
        args = ["--auth-type", "openai", "--model", str(llm["model"]),
                "--openai-base-url", str(llm["base"]), *args]
    if key == "dsh" and llm.get("base") and llm.get("model"):
        from . import dsh_gateway
        args = [*args, *dsh_gateway.bundle_args()]
    return args


# Windows keeps an OS standard-input handle in addition to Python's sys.stdin.
# Hermes reads ACP via Python. Its Bash probe otherwise inherits that same pipe
# and can block while the Runner is waiting for the result of a tool call.
_HERMES_WINDOWS_ENTRY = """
import ctypes, msvcrt, os, sys
null_input = open(os.devnull, "rb", buffering=0)
set_input = ctypes.WinDLL("kernel32", use_last_error=True).SetStdHandle
set_input.argtypes = [ctypes.c_ulong, ctypes.c_void_p]
set_input.restype = ctypes.c_int
if not set_input(-10, msvcrt.get_osfhandle(null_input.fileno())):
    raise ctypes.WinError(ctypes.get_last_error())
shell = sys.argv.pop(1)
if shell:
    os.environ["HERMES_GIT_BASH_PATH"] = shell
sys.argv[0] = "hermes"
from hermes_cli.main import main
raise SystemExit(main())
"""


def _windows_hermes_command(executable: str) -> list[str]:
    from . import agent_python_packages

    # Do not replace externally selected launchers or borrow their interpreters.
    active = agent_python_packages.current("hermes", CATALOG["hermes"])
    if not active or Path(executable) != Path(active[0]):
        return [executable]
    python = Path(active[0]).with_name("python.exe")
    if not python.is_file() or python.resolve() != python:
        raise RuntimeError("Hermes 独立 Python 环境不可用，请在 Agent 管理中重新安装。")
    # A system MinGit may have bash but lack mv, used by Hermes for atomic saves.
    shell = ""
    root = Path(os.environ.get("SODUWORK_BUNDLED_SHELL") or "")
    if root.is_absolute():
        bash = root / "bin" / "bash.exe"
        if bash.is_file() and bash.resolve() == bash and (root / "usr" / "bin" / "mv.exe").is_file():
            shell = str(bash)
    return [str(python), "-I", "-B", "-c", _HERMES_WINDOWS_ENTRY, shell]


def executable_command(key: str, executable: str) -> list[str]:
    """Resolve the same managed runtime for probes and actual ACP launches."""
    if key == "freehand" and sys.platform not in {"linux", "darwin"}:
        raise RuntimeError("FreeHand 暂仅支持 macOS 和 Linux。")
    if key == "hermes" and sys.platform == "win32":
        return _windows_hermes_command(executable)
    if key == "museapp":
        return [sys.executable, "--museapp-acp" if getattr(sys, "frozen", False)
                else str(Path(__file__).with_name("museapp_acp.py"))]
    from .agent_installation import selected_node_entry
    spec = CATALOG.get(key) or {}
    package = spec.get('pkg', '')
    if key == "codex":
        from . import codex_account_acp
        package = codex_account_acp.PACKAGE
        key = codex_account_acp.adapter_owner(executable)
    entry, engine = selected_node_entry(package, executable)
    if not entry:
        return [executable]
    node = agent_npm_runtime.node_env(key, engine=engine, executable=executable)
    if not node.get('ok'):
        raise RuntimeError(node.get('why') or 'Agent Node runtime is unavailable')
    if key == "claude-acp" and sys.platform == "win32":
        loader = Path(__file__).with_name("claude_windows_cli.cjs")
        return [node['nodePath'], "--require", str(loader), entry]
    return [node['nodePath'], entry]


def command_argv(key: str, exe: str, args: list[str], ws: str,
                 cfg: dict | None = None) -> list[str]:
    """Wrap one installed ACP agent in SoduWork's normalized JSON event bridge."""
    session, mode = _metadata(args)
    policy = dict((cfg or {}).get("accessPolicy") or {})
    permission = "readonly" if policy.get("mode") == "readonly" or mode == "plan" else "workspace"
    from .access_policy import REQUEST_AGENTS
    if key in REQUEST_AGENTS and permission == "workspace":
        permission = "request"
    if key == "museapp" and permission == "readonly":
        raise RuntimeError("Muse receptionist v1 cannot enforce read-only execution.")
    entry = ([sys.executable, "--acp-bridge"]
             if getattr(sys, "frozen", False)
             else [sys.executable, _bridge_path()])
    bridge = [*entry, "--cwd", os.path.abspath(ws),
              "--agent-name", key, "--permission", permission]
    spec = CATALOG.get(key) or {}
    source = (cfg or {}).get("agentModelSource")
    if source == "vendor" or spec.get("probe") == "acp" and not spec.get("needs_llm"):
        bridge.append("--vendor-account")
    if source == "vendor":
        native = (cfg or {}).get("agentExecution") or {}
        if native.get("model"):
            bridge.extend(["--select-model", native["model"]])
        effort = native.get("reasoningEffort")
    else:
        from .agent_execution_options import managed_effort
        effort = managed_effort(key, (cfg or {}).get("llm") or {})
    if effort:
        bridge.extend(["--reasoning-effort", effort])
    required = {str(item or "").strip().lower()
                for item in ((cfg or {}).get("requiredCapabilities") or [])}
    if permission != "readonly" and "terminal" in required:
        bridge.append("--terminal")
    if session:
        bridge += ["--session", session]
    command = executable_command(key, exe)
    return [*bridge, "--", *command, *_agent_args(key, cfg or {})]


def runtime_issue(key: str, *, probe: bool = False) -> str:
    """Return a human-readable runtime defect before a task is created."""
    if key != "dsh":
        return ""
    exe = find_bin(key) or ""
    if not exe:
        return ""
    expected = dsh_runtime.adapter_expected_version(exe)
    if probe:
        return dsh_runtime.boot_issue(exe, expected_version=expected)
    return dsh_runtime.runtime_issue(expected_version=expected, executable=exe)


def home_env(key: str, env: dict, work_root: str, *, installation_root: str | None = None) -> None:
    """Keep private agent state under the Runner's managed data root.

    DSH's Windows encryption-filter compatibility is installed by apply_env;
    merely relocating its home does not fix same-volume staging failures.
    Private probes relocate writable state, not the installed runtime code.
    """
    spec = CATALOG.get(key) or {}
    env.update(spec.get("launchEnv") or {})
    declaration = spec.get("home") or {}
    if not declaration or not work_root:
        return
    folder = declaration["folder"]
    root = Path(work_root).expanduser().absolute()
    home = str(root / folder)
    try:
        if not Path(home).resolve().is_relative_to(root.resolve() / folder):
            raise OSError("Managed agent home redirects to another directory")
        os.makedirs(home, mode=0o700, exist_ok=True)
    except (OSError, RuntimeError):
        # A private-home failure must not launch against inherited account state.
        raise RuntimeError("执行组件的独立数据目录无法创建，请检查 Runner 数据目录权限、同名文件或磁盘空间后重试。") from None
    names = {declaration["env"].upper()}
    if key == "codex-harness":
        names.add("CODEX_SQLITE_HOME")
    if key == "qwen":
        # Qwen resolves its runtime override before its home or operator settings.
        # Keep existing explicit locations contained in this agent's managed home.
        configured = next((value for name, value in env.items()
                           if name.upper() == "QWEN_RUNTIME_DIR" and value), "")
        runtime = Path(configured).expanduser() if configured else None
        if not runtime or not runtime.is_absolute() or not runtime.resolve().is_relative_to(Path(home).resolve()):
            runtime = Path(home)
        names.add("QWEN_RUNTIME_DIR")
    for name in list(env):
        if name.upper() in names:
            del env[name]
    env[declaration["env"]] = home
    if key == "qwen":
        env["QWEN_RUNTIME_DIR"] = str(runtime)
    from . import agent_shell
    agent_shell.apply(env, key)
    if key == "codex-harness":
        env["CODEX_SQLITE_HOME"] = home
    elif key == "dsh":
        dsh_runtime.apply_env(env, installation_root or work_root)
    elif key == "kimi":
        from . import kimi_runtime
        kimi_runtime.apply_env(env)
    elif key == "qwen":
        from . import qwen_runtime
        qwen_runtime.apply_env(env)


def inject_llm_env(key: str, env: dict, llm: dict, *, mode: str = "work") -> None:
    """Inject per-run credentials; never write company keys to an agent file."""
    base = str((llm or {}).get("base") or "")
    secret = str((llm or {}).get("key") or "")
    model = str((llm or {}).get("model") or "")
    local_only = (llm or {}).get("localOnly") is True
    if not (base and model and (secret or local_only)):
        return
    if key == "kimi":
        from . import context_window, runtime_images
        # Kimi's plain KIMI_API_KEY is a config-file key, not a shell override.
        # Its temporary provider contract is the KIMI_MODEL_* environment family.
        for name in list(env):
            if name.startswith("KIMI_MODEL_"):
                env.pop(name, None)
        # Native compaction otherwise assumes 262144 tokens even for a smaller
        # managed model. Keep its threshold aligned with the Runner's window.
        window = context_window.resolve(llm)["contextWindow"]
        env["KIMI_MODEL_MAX_CONTEXT_SIZE"] = str(window)
        output = runtime_images.model_fields(llm).get("maxOutputTokens")
        if output is not None:
            # The native model limit also sizes compaction requests; the explicit
            # per-call override prevents an old native setting from winning.
            env["KIMI_MODEL_MAX_OUTPUT_SIZE"] = str(min(output, window))
            env["KIMI_MODEL_MAX_COMPLETION_TOKENS"] = str(min(output, window))
        env["KIMI_MODEL_PROVIDER_TYPE"] = "anthropic" if llm.get("kind") == "anthropic" else "openai"
        env["KIMI_CODE_NO_AUTO_UPDATE"] = "1"
        env["KIMI_DISABLE_TELEMETRY"] = "1"
        # Kimi requires a non-empty API key even when the selected local model
        # is anonymous. Satisfy its client-side validation without borrowing
        # personal credentials or modifying the saved model configuration.
        if local_only and not secret.strip():
            secret = "soduwork-anonymous-local"
    # Generic ACP Agents can describe standard environment-based model routing.
    # Custom authentication/bootstrap protocols remain explicit adapters below.
    fields = {"base": base, "key": secret, "model": model}
    for target, source in ((CATALOG.get(key) or {}).get("modelEnv") or {}).items():
        if source == "key" and not secret:
            env.pop(target, None)
        else:
            env[target] = fields[source]
    if key == "qwen":
        # Qwen's internal bootstrap markers are process-local. Inheriting them
        # from a shell or IDE can replace argv, enter the updater and exit
        # before ACP completes its first handshake.
        for name in (
            "QWEN_CODE_CPU_PROFILE", "QWEN_CODE_DEBUG", "QWEN_DEBUG",
            "QWEN_DEBUG_LOG_FILE", "QWEN_CODE_INTEGRATION_TEST",
            "QWEN_CODE_RELAUNCH_ARGS", "QWEN_CODE_MANAGED_NPM_UPDATE_VERSION",
            "QWEN_CODE_MANAGED_NPM_UPDATE", "QWEN_CODE_MANAGED_NPM_PIN",
            "QWEN_CODE_PENDING_COMPILE_CACHE", "QWEN_CODE_LAUNCHER_PATH",
            "QWEN_CODE_LAUNCHER_PID", "QWEN_CODE_STARTUP_VERSION",
        ):
            env.pop(name, None)
        env.update(OPENAI_BASE_URL=base, OPENAI_MODEL=model,
                   QWEN_MODEL=model, QWEN_CODE_NO_RELAUNCH="1",
                   QWEN_CODE_SKIP_UPDATE_CHECK_ONCE="true",
                   QWEN_ARTIFACT_NO_AUTO_OPEN="1")
        if secret:
            env["OPENAI_API_KEY"] = secret
        else:
            env.pop("OPENAI_API_KEY", None)
    elif key == "dsh":
        from . import dsh_gateway
        dsh_gateway.inject_env(env, llm)
    elif key == "codex-harness":
        from . import context_window
        context_limit = context_window.resolve(llm)["contextWindow"]
        # The managed adapter resolves its own compatible native dependency.
        # Host overrides and debug logging must not route it to a personal CLI
        # or persist the per-turn enterprise gateway credential.
        for name in ("CODEX_PATH", "CODEX_API_KEY", "OPENAI_API_KEY", "SODUWORK_CODEX_GATEWAY_AUTH"):
            env.pop(name, None)
        env.pop("APP_SERVER_LOGS", None)
        startup = Path(__file__).with_name("codex_gateway_startup.mjs")
        if not startup.is_file():
            raise RuntimeError("Codex Harness gateway startup component is missing")
        # codex-acp gateway auth keeps credentials out of argv/config files.
        # The adapter maps this gateway to Codex's Responses wire protocol.
        gateway_meta: dict[str, object] = {"gateway": {
            "baseUrl": base.rstrip("/"),
            "headers": {"Authorization": "Bearer " + secret} if secret else {},
            "providerName": "SoduWork 模型服务",
        }}
        if local_only and not secret:
            gateway_meta["soduworkAnonymousLocal"] = True
        gateway = {"methodId": "gateway", "_meta": gateway_meta}
        env.update(
            NODE_OPTIONS="--import=" + startup.resolve().as_uri(),
            NO_BROWSER="1",
            MODEL_PROVIDER="custom-gateway",
            INITIAL_AGENT_MODE=("read-only" if mode == "plan" else "agent"),
            DEFAULT_AUTH_REQUEST=json.dumps(
                gateway, ensure_ascii=False, separators=(",", ":")),
            CODEX_CONFIG=json.dumps({
                "model": model,
                "model_provider": "custom-gateway",
                # Unknown gateway model names must not inherit the native
                # default model's larger window and postpone compaction.
                "model_context_window": context_limit,
                "model_auto_compact_token_limit": context_limit * 4 // 5,
                # SoduWork owns the durable event archive; do not ask an enterprise
                # gateway to retain remote Responses state as well.
                "disable_response_storage": True,
            }, ensure_ascii=False, separators=(",", ":")),
        )


def profile(key: str, spec: dict | None = None) -> dict:
    spec = CATALOG[key] if spec is None else spec
    return {
        "name": spec["name"],
        "bin": lambda key=key: find_bin(key),
        "needs_llm": bool(spec.get("needs_llm")),
        "own_session": False,
        "start": lambda sid, mode, ws, cfg=None: run_args("", mode, ws, cfg),
        "resume": lambda sid, mode, ws, cfg=None: run_args(sid, mode, ws, cfg),
        "command": lambda exe, args, ws, cfg=None, key=key: command_argv(
            key, exe, args, ws, cfg),
        "acp_key": key,
        "session_flag": None,
        "compact": None,
        "runtime_issue": lambda key=key: runtime_issue(key),
        "runtime_probe": lambda key=key: runtime_issue(key, probe=True),
    }


def specs() -> dict[str, dict]:
    return {key: {
        "pkg": spec.get("pkg", ""),
        "installer": spec.get("installer", "manual"),
        "source": spec.get("source", ""),
        "blurb": spec["blurb"],
        "warn": spec.get("warn", ""),
        "config_how": spec.get("config_how", ""),
        "config_path": "",
        "install_how": spec.get("install_how", ""),
    } for key, spec in CATALOG.items()}


__all__ = ["CATALOG", "command_argv", "find_bin", "home_env", "inject_llm_env",
           "profile", "runtime_issue", "specs"]
