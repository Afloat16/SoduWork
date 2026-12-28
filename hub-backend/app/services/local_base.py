"""Public module behavior and service contracts."""
from __future__ import annotations

import hashlib
import json
import logging
import ntpath
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections import deque
from pathlib import Path, PureWindowsPath

from . import codex_runtime_home as _codex_runtime_home
from . import local_history_tail, opencode_model_selection
from .runtime_defaults import DEFAULT_OUTPUT

log = logging.getLogger("uvicorn.error")

_ANSI = re.compile(r"\x1B\[[0-?]*[ -/]*[@-~]")

# Use silence as the primary timeout criterion, with a generous absolute limit against permanently stuck runs.
_IDLE_LIMIT_S = int(os.environ.get("SODUWORK_LOCAL_IDLE_LIMIT_S") or 15 * 60)
_HARD_LIMIT_S = int(os.environ.get("SODUWORK_LOCAL_HARD_LIMIT_S") or 8 * 3600)
_TIMEOUT_S = _HARD_LIMIT_S          # Compatibility alias for older callers.
_LAUNCH_TREE_UNCONFIRMED = "execution_launch_cleanup_unconfirmed"
_LAUNCH_TREE_UNCONFIRMED_ERROR = "执行主进程已退出，但子进程清理仍未确认，请检查这条会话的剩余执行进程"

# Use a configurable context-window estimate when the gateway cannot report the real limit.
# Label estimates in the UI and replace them with observed limits when overflow errors provide one.
_CTX_WINDOW_DEFAULT = int(os.environ.get("SODUWORK_LOCAL_CTX_WINDOW") or 128000)
_COMPACT_AT = 0.85                  # Compact before the next turn when context occupancy reaches this threshold.

_RUNS: dict[str, dict] = {}     # Execution ref to in-memory state; the archive directory holds the authoritative persisted copy.
_LOCK = threading.RLock()
_RECLAIM_LOCK = threading.Lock()
# Retain strong references to background execution workers.
_THREADS: set = set()

def _data_root() -> str:
    """Cross-platform archive root: LOCALAPPDATA on Windows, Application Support on macOS, and
    XDG_DATA_HOME or .local/share on Linux. Avoid Windows home paths where security software may
    block atomic rename.
    """
    explicit = str(os.environ.get("SODUWORK_DATA_ROOT") or "").strip()
    if explicit:
        return os.path.abspath(os.path.expanduser(explicit))
    home = os.path.expanduser("~")
    if os.name == "nt":
        return os.path.join(os.environ.get("LOCALAPPDATA") or os.path.join(home, ".soduwork"),
                            "soduwork")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", "soduwork")
    return os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share"),
                        "soduwork")


# Keep session archives outside workspaces and source repositories.
# Execution logs must not dirty the user's Git working tree.
_STORE = os.path.join(_data_root(), "local-runs")
_MEM_LINES = 4000               # Bound in-memory events; events.jsonl retains the complete history.


# CLI invocation profiles.
_WIN = os.name == "nt"


def _explicit_npm_roots() -> list[str]:
    roots = []
    for name in ("npm_config_prefix", "NPM_CONFIG_PREFIX"):
        prefix = str(os.environ.get(name) or "").strip()
        if prefix:
            roots.append(os.path.join(os.path.abspath(prefix),
                         *(("node_modules",) if _WIN else ("lib", "node_modules"))))
    return roots


def _npm_roots() -> list[str]:
    """Enumerate package trees; an unrelated first tree cannot hide an Agent."""
    from .agent_installation import known_bin_dirs
    from .agent_npm_runtime import configured_global_root
    candidates = _explicit_npm_roots()
    configured = configured_global_root()
    if configured:
        candidates.append(configured)
    if _WIN:
        candidates.append(os.path.join(os.environ.get("APPDATA", ""), "npm", "node_modules"))
    else:
        directories = []
        npm = shutil.which("npm")
        if npm:
            directories.append(os.path.dirname(os.path.abspath(npm)))
            real = os.path.realpath(npm)
            marker = os.sep + "lib" + os.sep + "node_modules" + os.sep
            if marker in real:
                candidates.append(real.split(marker, 1)[0] + marker.rstrip(os.sep))
        directories.extend(known_bin_dirs())
        candidates.extend(os.path.join(os.path.dirname(p), "lib", "node_modules") for p in directories)
    return list(dict.fromkeys(candidates))


def _npm_root() -> str:
    if _WIN:
        return next(iter(_explicit_npm_roots() or _npm_roots()), "")
    return next((root for root in _npm_roots() if os.path.isdir(root)), "")


def _real_bin(cands: list[str], names: list[str], *, exclude=None) -> str | None:
    """Find the real executable in known locations before searching PATH. Avoid Windows .cmd and
    .ps1 shims that can reparse multiline prompts; POSIX npm symlinks are safe to resolve
    normally.
    """
    def rejected(path):
        return bool((exclude and exclude(path)) or
                    (_WIN and path.lower().endswith((".ps1", ".cmd", ".bat"))))

    for p in cands:
        if p and os.path.isfile(p) and not (exclude and exclude(p)):
            return p
    from .agent_installation import path_directories
    directories = path_directories(windows=_WIN)
    for n in names:
        w = shutil.which(n, path=os.pathsep.join(directories)) if _WIN else shutil.which(n)
        # On Windows the first lookup already covered every normalized directory.
        # A second pass is only useful to look beyond a rejected shim.
        if _WIN and not w:
            continue
        if not w or rejected(w):
            w = next((hit for directory in directories
                      if (hit := shutil.which(n, path=directory)) and not rejected(hit)), None)
        if not w:
            continue
        if _WIN and w.lower().endswith((".ps1", ".cmd", ".bat")):
            continue             # Treat a Windows shim without a real executable as unavailable.
        return w
    return None




def _opencode_bin() -> str | None:
    # OpenCode is lifecycle-managed by ``managed_agents``.  Do not fall back to
    # an arbitrary executable from PATH when there is no active managed install:
    # user-level binaries can be stale or CPU-incompatible and a version probe
    # would block the Runner heartbeat (or crash with SIGILL).  The install/check
    # flow is the single source of truth for this harness.
    try:
        from .managed_agents import opencode_binary
        managed = opencode_binary()
        if managed:
            return managed
    except Exception:  # noqa: BLE001 - legacy PATH lookup remains available
        pass
    root = _npm_root()
    exe = "opencode.exe" if _WIN else "opencode"
    rels = ["bin/" + exe]
    if _WIN:
        rels += ["node_modules/opencode-windows-x64/bin/opencode.exe",
                 "node_modules/opencode-windows-x64-baseline/bin/opencode.exe"]
    elif sys.platform == "darwin":
        rels += ["node_modules/opencode-darwin-arm64/bin/opencode",
                 "node_modules/opencode-darwin-x64/bin/opencode"]
    else:
        rels += ["node_modules/opencode-linux-x64/bin/opencode",
                 "node_modules/opencode-linux-arm64/bin/opencode"]
    cands = [os.path.join(root, "opencode-ai", *r.split("/")) for r in rels] if root else []
    # Keep an already-installed PATH binary usable as a compatibility path.
    # The managed binary remains preferred, while discovery still works for
    # machines that installed OpenCode before SoduWork took over lifecycle setup.
    return _real_bin(cands, [exe, "opencode"])


def _opencode_runtime_issue() -> str:
    from .managed_agents import runtime_issue
    return runtime_issue()


def _bundled_pi_cli_js() -> str | None:
    """Pi shipped with the desktop client; never require a user-level npm install."""
    p = str(os.environ.get("SODUWORK_BUNDLED_PI_CLI") or "").strip()
    return os.path.abspath(p) if p and os.path.isfile(p) else None


def _bundled_pi_node() -> str | None:
    """The packaged SoduWork executable can act as Node via ELECTRON_RUN_AS_NODE."""
    p = str(os.environ.get("SODUWORK_BUNDLED_NODE") or "").strip()
    return os.path.abspath(p) if p and os.path.isfile(p) else None

def _pi_runtime_issue() -> str:
    from .agent_setup_runtime import bundled_pi_issue
    return bundled_pi_issue()


def _pi_cli_js() -> str | None:
    """Locate Pi's dist/cli.js in @earendil-works/pi-coding-agent and run it directly with Node. Pi
    has no native executable; similarly named npm packages are unrelated.
    """
    bundled = _bundled_pi_cli_js()
    if bundled and _bundled_pi_node():
        return bundled
    root = _npm_root()
    from . import agent_npm_runtime
    for candidate in dict.fromkeys([root, *_npm_roots()]):
        entry = agent_npm_runtime.package_entry("@earendil-works/pi-coding-agent", "pi", candidate, key="pi")
        if entry:
            return entry
    if not root:
        return None
    p = os.path.join(root, "@earendil-works", "pi-coding-agent", "dist", "cli.js")
    return p if os.path.isfile(p) else None


def _pi_bin() -> str | None:
    """Return Node only when both Node and Pi's cli.js are available; the profile supplies cli.js
    as the first argument.
    """
    entry = _pi_cli_js()
    if not entry:
        return None
    bundled = _bundled_pi_node()
    if bundled and entry == _bundled_pi_cli_js():
        return bundled
    from . import agent_npm_runtime
    from .agent_installation import selected_manifest
    manifest = selected_manifest("@earendil-works/pi-coding-agent", entry)
    engine = ""
    if manifest:
        try:
            with open(manifest, encoding="utf8") as stream:
                engine = str((json.load(stream).get("engines") or {}).get("node") or "")
        except (OSError, ValueError, TypeError, AttributeError):
            pass
    node = agent_npm_runtime.node_env("pi", engine=engine, executable=entry)
    return node.get("nodePath") if node.get("ok") else None


def _codex_bin() -> str | None:
    """Prefer owned packages and only execute a native Windows platform binary."""
    from .agent_npm_runtime import package_roots, private_bin, runtime_target
    private = private_bin(["codex"], key="codex") if not _WIN else ""
    if private:
        return private
    exe = "codex.exe" if _WIN else "codex"
    cands: list[str] = []
    system, arch = runtime_target(key="codex")
    if system == "darwin" and not _WIN:
        from .agent_installation import macos_codex_cli
        desktop = macos_codex_cli()
        if desktop:
            return desktop
    suffix = {"win32": "-pc-windows-msvc", "linux": "-unknown-linux-musl", "darwin": "-apple-darwin"}.get(system)
    if arch and suffix:
        triple = ("x86_64" if arch == "x64" else "aarch64") + suffix
        for root in dict.fromkeys([*package_roots(_npm_root(), key="codex"), *_npm_roots()]):
            package = os.path.join(root, "@openai", "codex")
            try:
                with open(os.path.join(package, "package.json"), encoding="utf-8") as stream:
                    manifest = json.load(stream)
            except (OSError, ValueError, TypeError):
                continue
            # A hoisted native package can belong only to Codex Harness. The
            # personal package must exist before its dependency is discoverable.
            if not isinstance(manifest, dict) or manifest.get("name") != "@openai/codex":
                continue
            native = os.path.join("@openai", f"codex-{system}-{arch}")
            for base in (os.path.join(package, "node_modules", native), os.path.join(root, native), package):
                # Older official npm packages put the executable in codex/ instead of bin/.
                cands.extend(os.path.join(base, "vendor", triple, directory, exe) for directory in ("bin", "codex"))
    selected = _real_bin(cands, [exe, "codex"], exclude=lambda path:
                     _WIN and "\\windowsapps\\openai.codex_" in os.path.normpath(path).replace("/", "\\").lower())
    if selected or system != "darwin":
        return selected
    # macOS GUI processes can inherit a PATH without the standalone CLI's bin directory.
    from .agent_installation import known_bin_dirs
    directories = list(known_bin_dirs())
    home = os.path.expanduser("~")
    if os.path.isabs(home):
        pnpm = os.path.join(home, "Library", "pnpm")
        directories.extend([os.path.join(pnpm, "bin"), pnpm, os.path.join(home, ".bun", "bin")])
    for directory in directories:
        candidate = os.path.join(directory, exe)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _codex_args(sid: str, mode: str, ws: str | None, cfg: dict | None = None,
                resume: bool = False) -> list:
    """Behavior and constraints for this operation."""
    args = ["--json", "--skip-git-repo-check"]
    if not resume:
        # Planning uses read-only mode; working execution uses danger-full-access.
        # The supported workspace-write mode can deny writes to .git.
        # That blocks branch operations, commits, hooks, and pushes required for delivery.
        # Do not work around those restrictions by copying Git metadata elsewhere.
        # The configured working mode permits unattended Git operations.
        # Apply the same trusted-workspace boundary as the other CLI executors.
        args += ["-s", "read-only" if mode == "plan" else "danger-full-access"]
    # Both start and resume accept -c; enforce approval policy on every turn.
    args += ["-c", "approval_policy=never",
             "-c", "sandbox_workspace_write.network_access=true"]
    model = str((cfg or {}).get("codex_model") or "").strip()
    effort = str((cfg or {}).get("codex_reasoning_effort") or "").strip().lower()
    if model or effort:
        from . import agent_execution_options
    if model:
        state = agent_execution_options.validate_native_model("local:codex", model)
        if not state["ok"]:
            raise ValueError(str(state["detail"]))
        args += ["-m", model]
    if effort:
        effort = agent_execution_options.normalize_reasoning_effort(
            effort, allow_empty=False)
        args += ["-c", 'model_reasoning_effort="%s"' % effort]
    if ws and not resume:
        args = ["-C", ws, *args]
    for img in (cfg or {}).get("images") or []:
        p = str(img or "").strip()
        if p and os.path.isfile(p):
            args.append("--image=" + p)
    # Native command-line MCP overrides would expose args and bypass the Runner lease.
    return args


def _pi_model(cfg: dict) -> str:
    return ((cfg or {}).get("llm") or {}).get("model") or ""


def _pi_args(sid: str, mode: str, cfg: dict | None, *, resume: bool = False) -> list:
    """Build Pi arguments with cli.js first because the executable is Node. Pi uses the subprocess
    working directory directly and needs no --dir flag.
    """
    # Pi's --session-id silently creates a new session when the file is absent.
    # Established turns require --session so lost history cannot be discarded.
    with _LOCK:
        established = resume and any(
            run.get("cliSid") == sid and (run.get("turnCompleted")
                or (run.get("usage") or {}).get("total")
                or any(row.get("kind") in {"say", "do"} for row in run.get("lines") or []))
            for run in _RUNS.values())
    args = [_pi_cli_js() or "", "-p", "--mode", "json", "--session" if established else "--session-id", sid,
            "--provider", "company", "--model", _pi_model(cfg),





            "--exclude-tools", "ask_question",
            # Trust the configured project files so unattended execution can load its .pi skills and settings.
            # Otherwise a trust prompt may prevent required capabilities from loading.
            "--approve"]
    # Pi supports repeatable --skill arguments for Agent Skills.
    # The orchestration layer resolves paths; the adapter only builds the command line.
    # The runtime loads matching skill instructions during execution.
    if "skillPaths" in (cfg or {}):
        args.append("--no-skills")
    for p in ((cfg or {}).get("skillPaths") or []):
        args += ["--skill", str(p)]
    if mode == "plan":
        # Planning disables write-capable tools and retains read and search tools.
        args += ["--tools", "read,list,glob,grep"]
    return args


# Each CLI profile defines start, resume, planning, and context-compaction behavior.
# Register new runtimes here without changing upper-layer orchestration.
# start and resume accept sid, mode, ws, and cfg.
# Pi needs cfg to place the selected model in its command arguments.
_NATIVE_PROFILES = {
    "opencode": {
        "name": "OpenCode",
        "bin": _opencode_bin,
        "runtime_issue": _opencode_runtime_issue,
        "runtime_probe": _opencode_runtime_issue,
        # Pass OpenCode's --dir explicitly.
        # Relying only on subprocess cwd can write outputs into the backend repository instead.
        "start": lambda sid, mode, ws, cfg=None: ["run", "--format", "json", "--thinking", "--dir", ws,
                                                  *opencode_model_selection.native_arguments(cfg)],
        # Capture OpenCode's provider-issued session ID from output and use it for resume.
        "resume": lambda sid, mode, ws, cfg=None: ["run", "--format", "json", "--thinking", "--dir", ws,
                                                   "--session", sid, *opencode_model_selection.native_arguments(cfg)],
        "needs_llm": True,          # Use the shared model service, injecting configuration through OPENCODE_CONFIG_CONTENT.
        "own_session": False,       # The CLI assigns its own session ID.
        # Session console: attach the TUI to the conversation currently associated with this task.
        "session_flag": ["--session"],
        "compact": lambda run: _compact_opencode(run),
    },











    "pi": {
        "name": "Pi",
        "bin": _pi_bin,
        "runtime_issue": _pi_runtime_issue,
        "runtime_probe": _pi_runtime_issue,
        "needs_llm": True,          # Use execution-scoped managed Pi model configuration.
        "own_session": True,
        "start": lambda sid, mode, ws, cfg=None: _pi_args(sid, mode, cfg),
        # Resume by explicit session ID rather than the most recent session.
        # This prevents concurrent tasks from continuing each other's conversations.
        "resume": lambda sid, mode, ws, cfg=None: _pi_args(sid, mode, cfg, resume=True),
        # pi --session <id> without -p opens the interactive interface for the same session.
        # argv_prefix places cli.js before other arguments because the executable is Node.
        "session_flag": ["--session"],
        "argv_prefix": lambda: [_pi_cli_js() or ""],
        # Let Pi manage its native compaction and overflow retries.
        "compact": None,
    },














    "codex": {
        "name": "Codex",
        "bin": _codex_bin,
        "needs_llm": False,
        "own_session": False,
        "start": lambda sid, mode, ws, cfg=None: _account_acp.start_args(sid, mode, ws, cfg),
        "resume": lambda sid, mode, ws, cfg=None: _account_acp.resume_args(sid, mode, ws, cfg),
        "command": lambda exe, args, ws, cfg: _account_acp.command_argv(exe, args, ws, cfg),
        # codex resume <id> opens the interactive interface for the existing session.
        "session_flag": ["resume"],
        # Let Codex manage its native compaction.
        "compact": None,
    },
}
# ACP is the stable expansion boundary. New ACP agents reuse the exact same
# run archive, task status, artifact scan and follow-up machinery as native CLIs.
from ..agent_catalog import AGENTS as _AGENT_CATALOG
from . import acp_agents as _acp_agents
from . import codex_account_acp as _account_acp

_PROFILES = {
    key: (_acp_agents.profile(key) if row["runner"]["adapter"] == "acp" else {
        **_NATIVE_PROFILES[key], "name": row["displayName"],
        "needs_llm": row["modelMode"] == "managed",
    }) for key, row in _AGENT_CATALOG.items()
}


def _command_argv(exe: str, args: list[str], ws: str, cfg: dict,
                  prof: dict) -> list[str]:
    """Build process argv, allowing protocol adapters to wrap a native CLI."""
    if cfg.get("accessPolicy") and prof is _PROFILES.get("opencode"):
        session = ""
        if "--session" in args:
            session = args[args.index("--session") + 1]
        metadata = _acp_agents.run_args(session, cfg.get("_soduwork_agent_mode") or "work", ws, cfg)
        return _acp_agents.command_argv("opencode", exe, metadata, ws, cfg)
    if prof is _PROFILES.get("opencode") and cfg.get("_inputImages"):
        args = [*args, *["--file=" + item["path"] for item in cfg["_inputImages"]]]
    builder = (prof or {}).get("command")
    return list(builder(exe, list(args), ws, cfg) if callable(builder)
                else [exe, *args])



def _compact_opencode(run: dict) -> bool:
    """Compact context with a deferred local_ctx import to avoid circular imports with local_base.

    """
    from .local_ctx import _oc_compact
    return _oc_compact(run)


def _cfg_profile(cfg: dict) -> str:
    return (cfg or {}).get("local_cli") or "opencode"


def _workspace_root(cfg: dict) -> str:
    """Behavior and constraints for this operation."""
    root = ((cfg or {}).get("local_workspace_root") or "").strip()
    return root or os.path.join(_data_root(), "workspaces")


# Persistent session archives.
def _store_dir(ref: str) -> str:
    d = os.path.join(_STORE, ref)
    os.makedirs(d, exist_ok=True)
    return d


_PERSIST_KEYS: tuple[str, ...] = ("cli", "ws", "taskId", "state", "started", "ended", "exit", "error",
                 "failureKind", "failurePath", "cliSid", "model", "pid", "seq", "segment", "round",
                 "tokens", "ctxWindow", "ctxWindowKnown", "usage", "firstStarted",
                 "detached", "mode", "title", "gitDelivery", "codeTask", "artifactMode",
                 "workspaceGuard", "workspaceManaged", "baseHead", "executionPolicy", "turnCompleted",
                 "completionRetries", "expectedOutputPaths", "expectedOutputBaseline",
                 "executionPolicyState", "executionPolicyViolation")

_PERSIST_KEYS += ("stream", "terminal", "contextSegments", "compacted", "contextRequest", "overflowTried")
_PERSIST_KEYS += ("executionStartedAt",)
_PERSIST_KEYS += ("museappTurn",)
_PERSIST_KEYS += ("accessPolicy", "nextAccessPolicy", "appliedAccessPolicy", "skillSelection", "terminalCapability")
_PERSIST_KEYS += ("conversationMode", "turnStartSeq", "admissionKey", "reasoningEffort", "codexTransport")
_PERSIST_KEYS += ("goalContract", "goalState", "goalUserPending", "goalTurnOwned")
_PERSIST_KEYS += ("turnEndIdentity", "admissionStartSeq", "answerContinuationRound")
_PERSIST_KEYS += ("usageReceipts", "modelLocalOnly", "activeUsageOwner", "modelSelectionName", "providerId", "agentModelSource")
_PERSIST_KEYS += ("eventDestination", "desktopDeliveryKey")


def _save_meta(ref: str, *, settled_pid: int | None = None) -> None:
    """Persist runtime metadata with atomic replacement to avoid partial JSON after a crash."""
    with _LOCK:
        run = _RUNS.get(ref)
        if not run:
            return
        if run.get("_historyReclaimBlocked"):
            if not settled_pid or run.get("pid") != settled_pid or run.get("state") == "running":
                return
            # A confirmed host exit survives a second restart. Leave the original
            # cursor, checkpoints and every other field untouched until repaired.
            try:
                with open(os.path.join(_STORE, ref, "meta.json"), encoding="utf-8") as source:
                    data = json.load(source)
            except (OSError, ValueError):
                return
            if not isinstance(data, dict) or data.get("state") != "running" or data.get("pid") != settled_pid:
                return
            data.update(state=run["state"], ended=run["ended"], detached=False, pid=0)
            run.update(detached=False, pid=0)
        else:
            from . import runner_usage_receipts
            if run.get("error"):
                run["error"] = runner_usage_receipts.redact_metadata(run, run["error"], diagnostic=True)
            try:
                _record_terminal(ref, run)
            except HistoryWriteError:
                # Persist the storage failure instead of publishing a successful boundary.
                pass
            if run.get("cli") == "codex":
                run["codexTransport"] = (run.get("cfg") or {}).get(_account_acp.TRANSPORT_KEY, run.get("codexTransport") or "")
            data = {k: run.get(k) for k in _PERSIST_KEYS}
            if "eventDestination" not in run:
                data.pop("eventDestination", None)
            data["ref"] = ref
        try:
            d = _store_dir(ref)
            blob = json.dumps(data, ensure_ascii=False)
            dst = os.path.join(d, "meta.json")
            tmp = dst + ".tmp"
            try:
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(blob)
                os.replace(tmp, dst)              # Prefer atomic replacement.
            except OSError:
                # Fall back to a direct write when the filesystem blocks renaming.
                # Readers tolerate malformed metadata because a direct write may be interrupted.
                with open(dst, "w", encoding="utf-8") as f:
                    f.write(blob)
                try:
                    os.remove(tmp)
                except OSError:
                    pass
        except Exception as e:  # noqa: BLE001 - Archive failures must not terminate execution.
            log.warning("本地 run 存档失败 %s: %s", ref[:8], type(e).__name__)


def _save_baseline(ref: str, seen: set) -> None:
    try:
        with open(os.path.join(_store_dir(ref), "base.json"), "w", encoding="utf-8") as f:
            json.dump([[a, b] for a, b in seen], f)
    except Exception:  # noqa: BLE001
        pass


def _load_baseline(ref: str) -> set:
    try:
        with open(os.path.join(_store_dir(ref), "base.json"), encoding="utf-8") as f:
            return {(a, b) for a, b in json.load(f)}
    except Exception:  # noqa: BLE001
        return set()


_HISTORY_FAILURE = "history_storage"
_HISTORY_ERROR = "无法保存本地会话记录，请检查磁盘空间和目录写入权限。"
_RECLAIM_ERROR = "无法核验本地会话记录的末尾，请保留原档并检查历史记录。"


def history_write_error(run):
    if run and run.get("_historyReclaimBlocked"):
        return _RECLAIM_ERROR
    if run and run.get("failureKind") == _HISTORY_FAILURE:
        return run.get("error") or _HISTORY_ERROR
    return None


class HistoryWriteError(OSError):
    """A conversation event did not reach its durable commit point."""


def _write_event_batch(ref: str, items: list[dict]) -> None:
    payload = "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in items).encode("utf-8")
    path = os.path.join(_store_dir(ref), "events.jsonl")
    with open(path, "a+b", buffering=0) as archive:
        start = archive.tell()
        if start:
            archive.seek(-1, os.SEEK_END)
            if archive.read(1) != b"\n":
                raise OSError("Incomplete event journal tail")
        try:
            if archive.write(payload) != len(payload):
                raise OSError("Incomplete event journal write")
            os.fsync(archive.fileno())
        except OSError:
            archive.truncate(start)
            os.fsync(archive.fileno())
            raise


def _append_events(ref: str, items: list[dict]) -> None:
    """Commit under the caller's sequence lock before publishing or acknowledging."""
    run = _RUNS[ref]
    if error := history_write_error(run):
        raise HistoryWriteError(error)
    lines = run.get("lines")
    if isinstance(lines, local_history_tail.PackedTail):
        # Thaw only the resumed job, before committing a new sequence to disk.
        run["lines"] = list(lines)
    try:
        _write_event_batch(ref, items)
    except (OSError, ValueError, TypeError) as exc:
        log.warning("Local event journal write failed for %s: %s", ref[:8], type(exc).__name__)
        if any(item.get("kind") != "user" for item in items):
            # Work may already have side effects. Fence native resumption and
            # keep the original spool/cursor for inspection and repair.
            run.update(state="failed", failureKind=_HISTORY_FAILURE, stopping=True,
                       error=_HISTORY_ERROR + "本轮已中断，请核对未确认的工具结果。", ended=time.time())
            _save_meta(ref)
        raise HistoryWriteError(_HISTORY_ERROR) from exc
    run["seq"] = items[-1]["seq"]
    run.setdefault("lines", []).extend(items)
    del run["lines"][:-_MEM_LINES]


def _record_event(ref: str, item: dict) -> dict | None:
    """Append one product-level event with the run's authoritative sequence."""
    if not isinstance(item, dict):
        return None
    with _LOCK:
        run = _RUNS.get(ref)
        if not run:
            return None
        stamped = dict(item)
        stamped["seq"] = int(run.get("seq") or 0) + 1
        stamped["at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        stamped["seg"] = int(run.get("segment") or 1)
        from . import turn_correlation
        turn_correlation.stamp(run, stamped)
        _append_events(ref, [stamped])
    _save_meta(ref)
    return stamped


def _record_terminal(ref: str, run: dict) -> None:
    """Caller holds the run lock; commit the boundary before another turn can start."""
    if history_write_error(run):
        return
    from . import turn_correlation
    event = turn_correlation.terminal(run)
    if event is None:
        return
    event.update(seq=int(run.get("seq") or 0) + 1, seg=int(run.get("segment") or 1),
                 at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    _append_events(ref, [event])
    run["turnEndIdentity"] = [event["admissionKey"], event["round"], event["turnState"]]



def _events_after(stream, since: int, *, strict=False):
    # readline keeps text seek cookies available, including for CRLF and multibyte UTF-8.
    for line in iter(stream.readline, ""):
        line = line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except (ValueError, RecursionError):
            if strict:
                raise
            continue
        if strict and (not isinstance(item, dict) or type(item.get("seq")) is not int or item["seq"] < 1):
            raise ValueError("Invalid native history cursor")
        if int(item.get("seq") or 0) > since:
            yield item


def _tail_signature(stream, since: int, limit: int) -> list[int]:
    stat = os.fstat(stream.fileno())
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, since, limit]


def _at_event_line_start(stream, offset: int) -> bool:
    # A damaged line may end with valid JSON. Only seek past a whole LF, CRLF
    # or legacy CR line ending so its suffix can never become a separate event.
    stream.buffer.seek(offset - 1)
    pair = stream.buffer.read(2)
    return len(pair) == 2 and (pair.startswith(b"\n") or (pair.startswith(b"\r") and pair != b"\r\n"))


def _read_event_tail(stream, directory: str, since: int, out: deque[dict]) -> None:
    # A malformed event can end the valid prefix anywhere in a legacy archive.
    # Only skip a prefix that a previous full scan validated for this exact file.
    limit = out.maxlen
    if not limit:
        return
    signature = _tail_signature(stream, since, limit)
    cache_path = os.path.join(directory, "events.tail.json")
    try:
        with open(cache_path, encoding="utf-8") as cache:
            cached_signature, offset = json.loads(cache.read(1024))
        if (cached_signature == signature and type(offset) is int and 0 < offset < signature[2]
                and _at_event_line_start(stream, offset)):
            stream.seek(offset)
            out.extend(_events_after(stream, since))
            if len(out) == limit and _tail_signature(stream, since, limit) == signature:
                return
    except (OSError, ValueError, OverflowError, TypeError, AttributeError, RecursionError):
        pass

    stream.seek(0)
    out.clear()
    offsets: deque[int] = deque(maxlen=limit)
    offset = 0
    for count, item in enumerate(_events_after(stream, since), start=1):
        out.append(item)
        offsets.append(offset)
        # Capture one cookie per block; the next restart decodes at most 127 extra events.
        if count % 128 == 0:
            offset = stream.tell()
    if not offsets or not 0 < offsets[0] < signature[2] or _tail_signature(stream, since, limit) != signature:
        return
    # Replacing a new sibling also avoids truncating an existing link target.
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory,
                                         prefix=".events.tail-", suffix=".tmp", delete=False) as cache:
            temporary = cache.name
            json.dump([signature, offsets[0]], cache)
        os.replace(temporary, cache_path)
        temporary = None
    except OSError:
        pass
    finally:
        if temporary:
            try:
                os.unlink(temporary)
            except OSError:
                pass


def _read_events(ref: str, since: int = 0, limit: int = 400, *, tail: bool = False, strict: bool = False) -> list[dict]:
    """Read a history page or recover a validated archive tail in file order."""
    out: list[dict] | deque[dict] = deque(maxlen=limit) if tail else []
    try:
        directory = _store_dir(ref)
        with open(os.path.join(directory, "events.jsonl"), encoding="utf-8") as stream:
            if isinstance(out, deque) and not strict:
                _read_event_tail(stream, directory, since, out)
            else:
                for item in _events_after(stream, since, strict=strict):
                    out.append(item)
                    if not tail and limit > 0 and len(out) >= limit:
                        break
    except Exception:  # noqa: BLE001 - Preserve the readable prefix of a missing or damaged archive.
        if strict:
            raise
    return list(out)[:limit]


# Cap raw diagnostic output to prevent excessive disk growth.
# Pi delta events can repeat the entire partial message.
# Retaining every prefix can produce quadratic log growth.
# Keep the bounded initial diagnostic record and indicate truncation.
# Structured events provide the separate audit history.
_RAW_CAP = 8 * 1024 * 1024
_RAW_SIZE: dict[str, int] = {}          # Track bytes written per execution to avoid stat calls for every line.


def _append_raw(ref: str, text: str) -> None:
    """Return raw terminal diagnostics for the console. Stop writing at _RAW_CAP and add an
    explicit truncation notice.
    """
    try:
        n = _RAW_SIZE.get(ref)
        if n is None:
            try:
                n = os.path.getsize(os.path.join(_store_dir(ref), "raw.log"))
            except OSError:
                n = 0
        if n >= _RAW_CAP:
            return
        blob = text
        hit = n + len(blob.encode("utf-8", "ignore")) >= _RAW_CAP
        if hit:
            blob += (f"\n===== 原始输出已到上限（{_RAW_CAP // 1048576}MB），后面的不再落盘 =====\n"
                     "（结构化实况仍然完整；这一段只是排障用的原文）\n")
        with open(os.path.join(_store_dir(ref), "raw.log"), "a", encoding="utf-8") as f:
            f.write(blob)
        _RAW_SIZE[ref] = _RAW_CAP if hit else n + len(blob.encode("utf-8", "ignore"))
    except Exception:  # noqa: BLE001
        pass


def raw_tail_sync(cfg: dict, ref: str, limit: int = 60000) -> dict:
    p = os.path.join(_STORE, ref, "raw.log")
    try:
        size = os.path.getsize(p)
        with open(p, encoding="utf-8", errors="replace") as f:
            if size > limit:
                f.seek(size - limit)
                f.readline()          # Discard an incomplete trailing line.
            return {"ok": True, "text": f.read(), "truncated": size > limit, "size": size}
    except FileNotFoundError:
        return {"ok": False, "text": "", "error": "这条会话没有原始输出存档"}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "text": "", "error": type(e).__name__}


def _pid_alive(pid: int | None) -> bool:
    """Check process liveness across platforms for session reclamation."""
    if not pid:
        return False
    try:
        if _WIN:
            r = subprocess.run(["tasklist", "/FI", f"PID eq {int(pid)}", "/NH"],
                               capture_output=True, timeout=15,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            # Localized tasklist emits the Windows code page even when Runner
            # enables UTF-8. PID digits are ASCII; decoding the whole response
            # could throw and incorrectly claim an existing process is gone.
            return str(pid).encode("ascii") in (r.stdout or b"")
        if sys.platform.startswith('linux'):
            from .linux_process_tree import alive, read_process
            return alive(read_process(int(pid)))
        os.kill(int(pid), 0)          # Probe without sending a signal; permission denial still indicates an existing process.
        return True
    except PermissionError:
        return True
    except Exception:  # noqa: BLE001
        return False


def _restore_stream_checkpoint(run: dict, events=None) -> None:
    """Merge durable event checkpoints into the possibly stale meta cursor."""
    stream = dict(run.get("stream") or {})
    offsets = dict(stream.get("offsets") or {})
    terminal = dict(run.get("terminal") or {})
    for item in (run.get("lines") or []) if events is None else events:
        if (item.get("kind") == "turn-end" and item.get("turnState") and item.get("admissionKey")
                and item.get("admissionKey") == run.get("admissionKey")
                and item.get("round") == run.get("round")):
            run["turnEndIdentity"] = [item["admissionKey"], item["round"], item["turnState"]]
        # Older archives may have no stream ID but still retain a launch boundary.
        if (item.get("_streamId") and item["_streamId"] != stream.get("id")
                or int(item.get("seq") or 0) <= int(run.get("turnStartSeq") or 0)
                and item.get("seq") is not None):
            continue
        source = str(item.get("_stream") or "")
        if source in ("out", "err"):
            try:
                end = int(item.get("_streamEnd") or 0)
            except (TypeError, ValueError):
                end = 0
            offsets[source] = max(int(offsets.get(source) or 0), end)
        if isinstance(item.get("_terminal"), dict):
            terminal = dict(item["_terminal"])
    if stream:
        stream["offsets"] = offsets
        run["stream"] = stream
    run["terminal"] = terminal


def compact_settled_tail() -> None:
    """Pack at most one newly settled job per collection pass, outside the run lock."""
    with _LOCK:
        for ref, run in _RUNS.items():
            lines = run.get("lines")
            if (run.get("state") in {"done", "failed", "stopped", "interrupted"}
                    and isinstance(lines, list) and len(lines) >= local_history_tail.PAGE_ROWS
                    and run.get("_compactAttemptSeq") != run.get("seq")):
                seq = run["_compactAttemptSeq"] = run["seq"]
                snapshot = lines.copy()
                break
        else:
            return
    try:
        packed = local_history_tail.compact(snapshot)
    except (ValueError, TypeError, RecursionError):
        return  # A legacy payload must not interrupt event delivery.
    with _LOCK:
        if (_RUNS.get(ref) is run and run.get("lines") is lines and run["seq"] == seq
                and run.get("state") != "running" and packed is not snapshot):
            run["lines"] = packed


def reclaim() -> dict:
    """Reclaim archived sessions at Runner startup. Resume durable spool parsing from its cursor
    and recover the exit code; monitor live legacy processes without spools as detached. Mark
    missing processes interrupted rather than silently losing them.
    """
    with _RECLAIM_LOCK:
        return _reclaim_missing()


def _reclaim_missing(only_ref: str | None = None) -> dict:
    n_live = n_dead = 0
    if only_ref is None:
        try:
            refs = [d for d in os.listdir(_STORE)
                    if os.path.isfile(os.path.join(_STORE, d, "meta.json"))]
        except FileNotFoundError:
            return {"live": 0, "ended": 0}
    else:
        refs = [only_ref]
    for ref in refs:
        with _LOCK:
            if ref in _RUNS:
                continue
        try:
            with open(os.path.join(_STORE, ref, "meta.json"), encoding="utf-8") as f:
                meta = json.load(f)
            if not isinstance(meta, dict):
                continue
            for key in ("seq", "segment", "round", "turnStartSeq", "pid"):
                if meta.get(key) is not None and (type(meta[key]) is not int or meta[key] < 0):
                    raise ValueError("Invalid native metadata counter")
        except Exception:  # noqa: BLE001
            continue
        run: dict = {k: meta.get(k) for k in _PERSIST_KEYS}
        if "eventDestination" not in meta:
            run.pop("eventDestination", None)
        from .runner_event_scope import restore_destination
        restored_destination = restore_destination(run, ref)
        # Older archives seeded this exact placeholder before the first request.
        if run.get("tokens") == {"input": 0, "output": 0, "total": 0}:
            run["tokens"] = {}
        run["proc"] = None
        run["queue"] = []
        run["cfg"] = {}
        if run.get("agentModelSource") == "vendor":
            run["cfg"].update(agentModelSource="vendor", agentExecution={
                "model": run.get("model") or "", "reasoningEffort": run.get("reasoningEffort") or ""})
        if run.get("cli") == "codex" and run.get("codexTransport") == _account_acp.TRANSPORT:
            run["cfg"][_account_acp.TRANSPORT_KEY] = _account_acp.TRANSPORT
        pending_policy = run.get("nextAccessPolicy")
        if pending_policy and pending_policy.get("mode") == "full":
            from . import access_policy
            run["nextAccessPolicy"] = access_policy.normalize({**pending_policy,
                "mode": "standard", "revision": pending_policy["revision"] + 1}, run["ws"])
        if run.get("accessPolicy"):
            run["permissionWaiting"] = False
            run["pendingPermissions"] = []
            run["accessReauthorizationRequired"] = True
            run["appliedAccessPolicy"] = {}
        run["seen"] = _load_baseline(ref)
        try:
            if meta.get("eventDestination") == "hub" and run.get("state") in {"done", "failed", "stopped"}:
                run["lines"] = _read_events(ref, 0, _MEM_LINES, tail=True)
                _restore_stream_checkpoint(run)
                run["seq"] = max(int(run.get("seq") or 0),
                                 max((row["seq"] for row in run["lines"]), default=0))
            else:
                run["lines"], run["seq"] = local_history_tail.restore(
                    os.path.join(_STORE, ref, "events.jsonl"), run, _MEM_LINES, _restore_stream_checkpoint)
            if run.get("state") != "running":
                run["lines"] = local_history_tail.compact(run["lines"])
        except (OSError, ValueError, TypeError, RecursionError):
            # Neither a stale metadata cursor nor a truncated JSONL record
            # authorizes appending to this ref or replaying its native spool.
            run["lines"] = []
            run["_historyReclaimBlocked"] = True
            run["stopping"] = True
            if run.get("failureKind") != _LAUNCH_TREE_UNCONFIRMED:
                run.update(failureKind=_HISTORY_FAILURE, error=_RECLAIM_ERROR)
        run["segment"] = int(run.get("segment") or 1)
        run["round"] = int(run.get("round") or 1)
        with _LOCK:
            # A dispatch may have registered this ref while its snapshot was being
            # read.  The live object is always newer and must win that race.
            if ref in _RUNS:
                continue
            _RUNS[ref] = run
        if restored_destination:
            _save_meta(ref)
        if run.get('state') == 'running' and run.get('failureKind') == _LAUNCH_TREE_UNCONFIRMED:
            # A dead host cannot prove that its previously unverified children
            # exited. Restart must retain this session's admission fence.
            run.update(detached=True, stopping=True, error=_LAUNCH_TREE_UNCONFIRMED_ERROR)
            n_live += 1
            _save_meta(ref)
            continue
        if run.get("_historyReclaimBlocked"):
            if run.get("state") == "running":
                # Revoked permission channels must still be closed. Retain an
                # unconfirmed host as running; never attach a replay reader.
                from .local_stream import _kill_pid_tree
                pid = int(run.get("pid") or 0)
                exit_unconfirmed = not _kill_pid_tree(pid) if run.get("accessPolicy") else _pid_alive(pid)
                if exit_unconfirmed:
                    run["detached"] = True
                    n_live += 1
                    if pid:
                        _watch_detached(ref)
                else:
                    run.update(state="interrupted", ended=time.time())
                    _save_meta(ref, settled_pid=pid)
                    n_dead += 1
            continue
        if run.get("state") == "running" and run.get("accessPolicy"):
            # The approval token and session grants deliberately die with the
            # Runner. Stop this new-contract process before offering resume;
            # never reconnect it with stale full-access or an orphaned approval.
            from .local_stream import _kill_pid_tree
            if not _kill_pid_tree(int(run.get("pid") or 0)):
                # A failed stop acknowledgement must not become proof of exit.
                # Keep the original execution active until its watcher confirms exit.
                run.update(state="running", detached=True,
                           error="Previous process cleanup is not confirmed; stop it before resuming",
                           failureKind="access_reauthorization_cleanup")
                n_live += 1
                _save_meta(ref)
                _watch_detached(ref)
                continue
            run.update(state="interrupted", detached=False, ended=time.time(),
                       error="Access session interrupted by Runner restart; confirm permissions to resume",
                       failureKind="access_reauthorization")
            n_dead += 1
            _save_meta(ref)
            continue
        if run.get("state") == "running":
            from . import local_spool
            if local_spool.recoverable(_store_dir(ref), run.get("stream") or {}):
                run["detached"] = False
                n_live += 1
                _save_meta(ref)
                from .local_stream import _recover_stream
                _recover_stream(ref)
                continue
            if _pid_alive(run.get("pid")):
                run["detached"] = True
                n_live += 1
                _watch_detached(ref)
            else:
                run["state"] = "interrupted"
                run["error"] = "后端重启时这一轮已经不在了（多半是跟着一起退了）"
                run["ended"] = time.time()
                n_dead += 1
            _save_meta(ref)
    if n_live or n_dead:
        log.info("本地会话认领：%d 个继续恢复/盯梢 · %d 个已结算", n_live, n_dead)
    return {"live": n_live, "ended": n_dead}


def _archive_link(info) -> bool:
    # Python 3.11 also exposes Windows junctions through the lstat reparse tag.
    return stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) == getattr(
        stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)


_windows_reserved_name = getattr(ntpath, "isreserved", lambda name: PureWindowsPath(name).is_reserved())


def archive_directory(ref: str) -> str | None:
    """Locate an existing local execution directory without creating it."""
    if not isinstance(ref, str) or ref in ("", ".", "..") or "/" in ref or "\x00" in ref:
        return None
    win32_alias = False
    if _WIN:
        if re.search(r'[<>:"\\|?*\x00-\x1f]', ref):
            return None
        win32_alias = ref.endswith((" ", ".")) or _windows_reserved_name(ref)
        if win32_alias and not os.fspath(_STORE).startswith("\\\\?\\"):
            return None
    try:
        # A verbatim root can contain literal names which Win32 normally aliases.
        # Resolve those only from directory entries, even for an existence check.
        if not win32_alias and not os.path.isdir(os.path.join(_STORE, ref)):
            return None
        # On a case-insensitive volume the probe can match another spelling.
        # Only the exact directory entry identifies the same ref as startup.
        with os.scandir(_STORE) as entries:
            for entry in entries:
                if entry.name == ref and entry.is_dir():
                    return entry.path
    except (OSError, ValueError):
        pass
    return None


def rehydrate(ref: str):
    """Return the current execution, reclaiming only its archive on a memory miss."""
    with _LOCK:
        if ref in _RUNS:
            return _RUNS[ref]
    directory = archive_directory(ref)
    if directory is None or not os.path.isfile(os.path.join(directory, "meta.json")):
        return None
    with _RECLAIM_LOCK:
        _reclaim_missing(ref)
    with _LOCK:
        return _RUNS.get(ref)


def dispatch_archive_is_fresh(ref: str) -> bool:
    """Check a stable dispatch UUID whose archive could not supply an existing receipt."""
    try:
        if _archive_link(os.lstat(os.path.join(_STORE, ref))):
            return False
    except FileNotFoundError:
        return True
    except OSError:
        return False
    directory = archive_directory(ref)
    if directory is None:
        return False
    # Preflight can already have staged files before creating a run. An existing
    # snapshot or event history belongs to a prior execution even if unreadable.
    try:
        for name in ("meta.json", "events.jsonl"):
            try:
                os.lstat(os.path.join(directory, name))
            except FileNotFoundError:
                continue
            return False
    except OSError:
        return False
    return True


def _watch_detached(ref: str) -> None:
    """Monitor a still-running process whose stdout cannot be reattached, then settle it when it
    exits so artifacts can return.
    """
    def _w():
        while True:
            time.sleep(5)
            with _LOCK:
                run = _RUNS.get(ref)
                pid = (run or {}).get("pid")
                if not run or run.get("state") != "running":
                    return
                observed = run
                reclaim_cleanup = bool(run.get("accessReauthorizationRequired") and
                    (run.get("failureKind") == "access_reauthorization_cleanup" or run.get("_historyReclaimBlocked")))
            if reclaim_cleanup:
                # Unknown process identity or an inconclusive probe cannot authorize resume.
                if not pid:
                    continue
                from .local_stream import _pid_alive as process_alive
                alive = process_alive(pid)
            else:
                alive = _pid_alive(pid)
            if not alive:
                with _LOCK:
                    run = _RUNS.get(ref)
                    if run is not observed or run.get("pid") != pid:
                        return
                    if run and run.get("state") == "running":
                        run["state"] = ("interrupted" if reclaim_cleanup else
                                        "stopped" if run.get("stopping") else "done")
                        run["ended"] = time.time()
                        # Describe interruption without assuming the backend restarted.
                        # Runner replacement or local process cleanup can cause the same condition.
                        # Diagnostics should identify the actual executor boundary without an unsupported cause.
                        run["error"] = ("Access session interrupted by Runner restart; confirm permissions to resume"
                                        if reclaim_cleanup else "你把它叫停了" if run.get("stopping") else
                                        "这一轮的实时输出没接回来（执行机中途断过或被重启）；"
                                        "产出以工作目录为准")
                        if reclaim_cleanup and not run.get("_historyReclaimBlocked"):
                            run["failureKind"] = "access_reauthorization"
                            run["detached"] = False
                        run["stopping"] = False
                if observed.get("_historyReclaimBlocked"):
                    _save_meta(ref, settled_pid=pid)
                else:
                    _save_meta(ref)
                return
    th = threading.Thread(target=_w, name="ai_local:watch:" + ref[:8], daemon=True)
    _THREADS.add(th)
    th.start()


def _prepare_codex_home(env: dict) -> None:
    """Backward-compatible test hook for the Codex skill-directory guard."""
    _codex_runtime_home.clean_skills(env)


def bind_command_environment(env: dict, argv: list[str]) -> dict:
    """Bind child interpreter lookup to this launch's command, without rediscovery."""
    from .agent_installation import prepend_node_path
    command = argv
    # Only unwrap our bridge. A custom wrapper may use the same option names
    # while owning its environment and launch semantics itself.
    if (len(argv) > 2 and argv[0] == sys.executable
            and argv[1] in ("--acp-bridge", _acp_agents._bridge_path())
            and "--" in argv):
        separator = argv.index("--")
        command = argv[separator + 1:]
        if command and "--agent-name" in argv[:separator]:
            key = argv[argv.index("--agent-name") + 1]
            if (key == "omp" and env.get("PI_CODING_AGENT_DIR")
                    and (_acp_agents.CATALOG.get(key) or {}).get("managedProvider") == "omp-openai"
                    and "--config" not in command):
                argv.extend(["--config", str(Path(env["PI_CODING_AGENT_DIR"]) / "config.yml")])
            if (_acp_agents.CATALOG.get(key) or {}).get("pythonPackage"):
                from . import agent_python_packages
                agent_python_packages.bind_environment(env, key, command[0])
    if command and os.path.basename(command[0]).lower() in ("node", "node.exe"):
        prepend_node_path(env, command[0])
    return env


def managed_temp_directory(scope: str, runtime_root: str | None = None) -> Path:
    root = Path(runtime_root or _data_root()).resolve()
    return root / "agent-runtimes" / "temp" / hashlib.sha256(scope.encode()).hexdigest()[:32]


def _env_for(prof: dict, cfg: dict, runtime_ref: str = "", *, require_model: bool = True,
             runtime_root: str | None = None) -> dict:
    """Build the child environment; native recovery terminals may omit model admission.

    That internal exception does not obtain credentials or authorize a managed turn.
    """
    acp_key = str(prof.get("acp_key") or "")
    managed_provider = (_acp_agents.CATALOG.get(acp_key) or {}).get("managedProvider")
    vendor = (cfg or {}).get("agentModelSource") == "vendor"
    if vendor:
        from . import agent_execution_options, enterprise_acp
        agent_execution_options.vendor_options(acp_key, cfg)
        env = enterprise_acp.vendor_environment(os.environ, acp_key)
    elif managed_provider:
        from . import enterprise_acp
        env = enterprise_acp.isolated_environment(os.environ, acp_key)
    else:
        env = dict(os.environ)
    from . import runtime_images
    env.pop(runtime_images.ENV_KEY, None)
    if cfg.get(runtime_images.CFG_KEY):
        if not runtime_ref:
            raise runtime_images.ImageInputError("图片附件缺少会话归属，请重新发送")
        if (prof.get("acp_key") or prof is _PROFILES.get("opencode")) and not runtime_images.transport_supported(cfg.get("llm")):
            raise runtime_images.ImageInputError("当前所选模型未启用图片输入，请手动选择支持图片的模型后重试；原图已保留，未自动更换模型")
        env[runtime_images.ENV_KEY] = runtime_images.environment(cfg, os.path.join(_store_dir(runtime_ref), "inputs"))
    # Agent skills may launch Python subprocesses. Keep their text boundary
    # Unicode-safe instead of inheriting Windows' locale-dependent codepage.
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    for k in ("NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"):
        env.pop(k, None)
    agent_key = (prof.get("acp_key") or ("pi" if prof is _PROFILES.get("pi") else
                 "codex" if prof is _PROFILES.get("codex") else cfg.get("local_cli")))
    if agent_key and agent_key in _PROFILES:
        from . import agent_environments, agent_npm_runtime
        if agent_environments.installing_key() == agent_key or agent_environments.owns_npm(agent_key):
            program = _pi_cli_js() if agent_key == "pi" else _PROFILES[agent_key]["bin"]()
            agent_npm_runtime.bind_agent_environment(env, agent_key, program or "")
    if prof is _PROFILES.get("pi") and _bundled_pi_cli_js() and _bundled_pi_node():
        env["ELECTRON_RUN_AS_NODE"] = "1"
    work_root = str((cfg or {}).get("local_workspace_root") or "").strip()
    if prof.get("acp_key") == "dsh":
        # DSH's restricted-token sandbox requires a separate runtime temp root.
        # Keep its existing sandbox/approval policy; isolate only host internals.
        from .dsh_runtime import apply_access_env, prepare_temp
        prepare_temp(env, runtime_root or _data_root(), runtime_ref, work_root)
        apply_access_env(env, cfg.get("accessPolicy"))
    if prof is _PROFILES.get("codex"):
        # Preserve native journal bindings while keeping all CLI writes under Runner control.
        codex_home = _codex_runtime_home.prepare(env, runtime_root or _data_root(), runtime_ref)
        codex_temp = env["TMPDIR"]
    # Only a finalized task launch can attach a short-lived connector lease.
    from .connector_model_policy import private_env
    for key in list(env):
        if private_env(key):
            del env[key]
    # Resolve plugin secrets only on the execution machine; plaintext enters only that subprocess environment.
    for target, source in dict((cfg or {}).get("runtimeSecrets") or {}).items():
        if any(private_env(key) or str(key).upper().startswith("SODUWORK_MUSEAPP_") for key in (target, source)):
            continue
        if str(target).upper() != "SODUWORK_HUB_ORIGIN" and source in os.environ:
            env[str(target)] = os.environ[str(source)]
    for name in list(env):
        if name.upper().startswith("SODUWORK_MUSEAPP_"):
            del env[name]
    if prof.get("acp_key") == "museapp":
        from . import museapp_acp
        env.update(museapp_acp.host_account())
    if (cfg.get("llm") or {}).get("localOnly") is True:
        env.pop("SODUWORK_HUB_ORIGIN", None)
    # Only the finalized host launch can provide permission and read-scope channels.
    for target in list(env):
        if target.upper() in {"SODUWORK_APPROVAL_CHANNEL", "SODUWORK_SKILL_READ_SCOPE"}:
            del env[target]
    if work_root and prof is not _PROFILES.get("codex") and prof.get("acp_key") != "dsh":
        # Scratch files are internal to a Runner execution, including during a
        # recovered terminal or probe. The project may be a user's Git checkout.
        temporary = managed_temp_directory(str(runtime_ref or work_root or "shared"), runtime_root)
        try:
            if not temporary.resolve().is_relative_to(temporary.parent):
                raise OSError("Runtime temp directory leaves the managed root")
            temporary.mkdir(mode=0o700, parents=True, exist_ok=True)
        except (OSError, RuntimeError) as exc:
            raise RuntimeError("执行组件的临时目录无法创建，请检查 Runner 数据目录") from exc
        env["TEMP"] = env["TMP"] = env["TMPDIR"] = str(temporary)
    if prof is _PROFILES.get("opencode"):
        from .opencode_runtime_config import prepare_environment
        prepare_environment(env, runtime_root or _data_root())
    # Use the task owner's Git identity and credentials.
    # Inject them before the needs_llm early return.
    # Self-authenticated runtimes still need Git credentials for code delivery.
    # Otherwise credentials would silently apply only to gateway-backed runtimes.
    if (cfg or {}).get("git"):
        from .code_creds import env_for as _git_env
        _git_env(env, cfg["git"])
    # Add repository hosts to NO_PROXY while preserving system proxies for other requests.
    # Set this before the needs_llm early return so agents using native accounts also inherit it.
    _git_host_no_proxy(env, str((cfg or {}).get("repoGitUrl") or ""))
    if vendor or not prof.get("needs_llm"):
        if prof.get("acp_key"):
            _acp_agents.home_env(prof["acp_key"], env, runtime_root or _data_root())
        if prof is _PROFILES.get("codex"):
            env["CODEX_HOME"] = codex_home
            env["TEMP"] = env["TMP"] = env["TMPDIR"] = codex_temp
            _account_acp.prepare_env(env, cfg, _codex_bin() or "", runtime_root=runtime_root or _data_root())
        return env
    llm = (cfg or {}).get("llm") or {}
    base, key, model = llm.get("base", ""), llm.get("key", ""), llm.get("model", "")
    local_only = llm.get("localOnly") is True
    kind = llm.get("kind") or "openai-compat"
    if managed_provider:
        handshake = not require_model and not llm
        enterprise_acp.configure(acp_key, env, llm, runtime_root or _data_root(), runtime_ref,
                                 handshake=handshake)
        return _no_proxy_for(env, base) if not handshake else env
    if not (base and model and (key or local_only)):
        if prof is _PROFILES.get("pi"):
            if require_model:
                raise RuntimeError("Pi 没有拿到本次派发的模型配置，请检查模型授权后重试。")
            # Recovered terminals still own the archived execution's history.
            # Binding paths does not restore or borrow a prior turn's credentials.
            from .pi_runtime_config import prepare_session_environment
            with _LOCK:
                execution = dict(_RUNS.get(runtime_ref) or {})
            prepare_session_environment(env, runtime_root or _data_root(), runtime_ref, execution)
            for name in list(env):
                if name.upper() == "SODUWORK_LLM_KEY":
                    del env[name]
        if cfg.get("accessPolicy") and prof is _PROFILES.get("opencode"):
            raise RuntimeError("OpenCode requires a managed model before applying its access policy")
        # Reject ACP runtime startup when required model configuration is absent.
        # Do not silently start an agent without credentials.
        #   「Authentication required: Use Qwen Code CLI to authenticate first.」

        if acp_key:
            raise RuntimeError(
                "%s 没有拿到模型配置：这台设备当前没有可用模型。请在管理端「模型服务」"
                "为其配置或授权模型后重试；或在执行机上登录 %s 的个人账号。"
                % (prof.get("name") or acp_key, prof.get("name") or acp_key))
        return env
    if key:
        env["SODUWORK_LLM_KEY"] = key
    else:
        env.pop("SODUWORK_LLM_KEY", None)
    if acp_key:
        _acp_agents.inject_llm_env(
            acp_key, env, llm,
            mode=str((cfg or {}).get("_soduwork_agent_mode") or "work"))
        # Keep agent state directories outside restricted home-directory locations.
        # Some security policies block the rename operations required for session archival.
        _acp_agents.home_env(acp_key, env, runtime_root or _data_root(),
                            **({"installation_root": _data_root()} if acp_key == "dsh" and runtime_root else {}))
        if acp_key == "qwen":
            from . import qwen_runtime
            qwen_runtime.configure(env, llm, runtime_root or _data_root(), runtime_ref)
        return _no_proxy_for(env, base)

    if prof.get("name") == "Pi":
        # The writer and CLI must use the same execution-scoped directory.
        from .local_context_policy import window
        from .pi_runtime_config import prepare
        with _LOCK:
            execution = dict(_RUNS.get(runtime_ref) or {})
        prepare(env, runtime_root or _data_root(), llm, window(cfg) or _CTX_WINDOW_DEFAULT, runtime_ref, execution)
        return _no_proxy_for(env, base)
    # OpenCode's default external_directory permission asks for confirmation, which unattended execution cannot provide.
    # Grant only the authorized Runner work root rather than enabling all permissions.
    # Deny the catch-all first, then allow the exact root because later matching rules take precedence.
    external = {"*": "deny"}
    if work_root:
        absolute = os.path.abspath(os.path.expanduser(work_root)).rstrip("\\/")
        external[absolute + (r"\**" if os.name == "nt" else "/**")] = "allow"
        # Cover both native and forward-slash forms of the same Windows root.
        external[absolute.replace("\\", "/") + "/**"] = "allow"
    permission = {
        "edit": "allow", "bash": "allow",
        "webfetch": "allow" if (cfg or {}).get("networkAllowed") else "deny",
        "question": "deny", "doom_loop": "deny", "external_directory": external,
    }
    if (cfg or {}).get("accessPolicy"):
        from .acp_access import opencode_permissions
        permission = opencode_permissions(cfg["accessPolicy"]["mode"])
    provider_pkg = "@ai-sdk/anthropic" if kind == "anthropic" else "@ai-sdk/openai-compatible"
    from .local_context_policy import window
    context_limit = window(cfg) or _CTX_WINDOW_DEFAULT
    output_limit = runtime_images.model_fields(llm).get("maxOutputTokens", DEFAULT_OUTPUT)
    env["OPENCODE_CONFIG_CONTENT"] = json.dumps({
        "$schema": "https://opencode.ai/config.json",
        "provider": {"company": {
            "npm": provider_pkg, "name": "SoduWork 模型服务",
            "options": {"baseURL": base, **({"apiKey": "{env:SODUWORK_LLM_KEY}"} if key else {})},
            "models": {model: {"name": "公司 coding 模型",
                "limit": {"context": context_limit, "output": min(output_limit, context_limit)},
                "modalities": {
                "input": ["text", "image"] if runtime_images.transport_supported(llm) else ["text"],
                "output": ["text"]}}}}},
        "model": f"company/{model}",
        # Working execution requires shell access to modify and verify code.
        # Restrict directory access to the authorized work root and disable unsupported interactive or looping behavior.
        "permission": permission,
    }, ensure_ascii=False)
    return _no_proxy_for(env, base)


def _no_proxy_for(env: dict, base: str) -> dict:
    """Configure direct model-service access and remove HTTP/HTTPS proxy variables."""
    host = ""
    try:
        from urllib.parse import urlparse
        host = urlparse(base).hostname or ""
    except Exception:  # noqa: BLE001
        pass
    if host:
        env["NO_PROXY"] = (host + "," + env.get("NO_PROXY", "")).strip(",")
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env.pop(k, None)
    return env


def _git_host_no_proxy(env: dict, git_url: str) -> None:
    """Add repository hosts to NO_PROXY while preserving HTTP_PROXY for other services.
    
    This setting is independent of model-credential injection and also applies to CLIs using native accounts.
    """
    url = (git_url or "").strip()
    if not url:
        return
    try:
        from urllib.parse import urlparse
        host = urlparse(url).hostname or ""
    except Exception:  # noqa: BLE001
        host = ""
    if not host:
        return
    for k in ("NO_PROXY", "no_proxy"):   # Set both uppercase and lowercase proxy-bypass variables for Git and curl compatibility.
        parts = [p for p in (env.get(k, "") or "").split(",") if p.strip()]
        if host not in parts:
            parts.insert(0, host)
        env[k] = ",".join(parts)


def _friendly(msg: str) -> str:
    """Convert recognized CLI failures into actionable messages, retaining unknown diagnostics
    rather than hiding them.
    """
    m = (msg or "").strip()
    if not m:
        return ""
    if "Not logged in" in m or "authentication_failed" in m or "/login" in m:
        return ("当前执行底座没有可用凭据（CLI 报 Not logged in）。"
                "要么在这台机器上先把 CLI 登录好，要么给它配 API Key / 共享模型服务——"
                "这一步得由人来定，SoduWork 不替你存密钥。")
    if "Incorrect API key" in m or "invalid_api_key" in m:
        return ("模型服务的密钥不对（网关退回 401）。去管理端「集成源 → 模型服务」核一下 Key。"
                "原话：" + m[:200])
    if "usage limit" in m.lower() or "rate limit" in m.lower():
        return "本机 CLI 的额度用完或被限流了：" + m[:200]
    return m[:400]


def ctx_pct(run: dict) -> float:
    """Return context usage as a percentage, explicitly labeling estimates until the model window is confirmed."""
    win = int(run.get("ctxWindow") or _CTX_WINDOW_DEFAULT) or _CTX_WINDOW_DEFAULT
    used = int((run.get("tokens") or {}).get("input") or 0)
    return max(0.0, min(100.0, used * 100.0 / win))
