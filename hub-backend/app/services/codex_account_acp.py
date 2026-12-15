"""Account Codex permissions through the official ACP bridge.

New versioned-policy sessions use ACP; legacy exec journals retain their native
transport. The transport marker belongs to a saved execution, not user input.
"""
from __future__ import annotations

import json
import os

TRANSPORT_KEY = "_codexTransport"
TRANSPORT = "account-acp-v1"
PACKAGE = "@agentclientprotocol/codex-acp"
MISSING_ADAPTER = ("Codex 缺少安全权限适配器，请在 Agent 管理中更新 Codex 后重试。"
                   "个人账号和企业 Codex Harness 的模型配置保持独立。")
LEGACY_MESSAGE = ("这条 Codex 历史会话使用旧版权限通道。请先切换到其他 Agent，"
                  "再切回 Codex，以保留对话并启用新版权限。")


def adapter_bin() -> str:
    from . import acp_agents, agent_npm_runtime
    if own := agent_npm_runtime.isolated_bin("codex", acp_agents.CATALOG["codex-harness"]["bins"]):
        return own
    return acp_agents.find_bin("codex-harness") or ""


def adapter_owner(selected: str) -> str:
    from . import agent_environments
    return "codex" if agent_environments.under(selected, agent_environments.prefix("codex")) else "codex-harness"


def runtime_issue(selected: str | None = None) -> str:
    selected = adapter_bin() if selected is None else selected
    if not selected:
        return MISSING_ADAPTER
    from . import agent_npm_runtime
    issue = agent_npm_runtime.node_env(adapter_owner(selected), executable=selected)
    return str((issue or {}).get("why") or "")


def start_args(sid: str, mode: str, ws: str | None, cfg: dict | None) -> list:
    from . import acp_agents, local_base
    if cfg and cfg.get("accessPolicy"):
        cfg[TRANSPORT_KEY] = TRANSPORT
        return acp_agents.run_args("", mode, ws, cfg)
    if cfg is not None:
        cfg[TRANSPORT_KEY] = ""
    return ["exec", *local_base._codex_args(sid, mode, ws, cfg)]


def resume_args(sid: str, mode: str, ws: str | None, cfg: dict | None) -> list:
    from . import acp_agents, local_base
    cfg = cfg or {}
    if cfg.get(TRANSPORT_KEY) == TRANSPORT:
        if not cfg.get("accessPolicy"):
            raise ValueError("Codex 权限信息缺失，请重新确认本轮权限")
        return acp_agents.run_args(sid, mode, ws, cfg)
    if cfg.get("accessPolicy"):
        raise ValueError(LEGACY_MESSAGE)
    return ["exec", "resume", sid, *local_base._codex_args(sid, mode, None, cfg, resume=True)]


def command_argv(exe: str, args: list, ws: str, cfg: dict) -> list:
    if cfg.get(TRANSPORT_KEY) != TRANSPORT:
        if cfg.get("accessPolicy"):
            raise ValueError(LEGACY_MESSAGE)
        return [exe, *args]
    if not cfg.get("accessPolicy") or "--soduwork-session" not in args:
        raise ValueError("Codex 权限通道与会话启动参数不一致")
    selected = adapter_bin()
    issue = runtime_issue(selected)
    if issue:
        raise RuntimeError(issue)
    from . import acp_agents
    return acp_agents.command_argv("codex", selected, args, ws, cfg)


def prepare_env(env: dict, cfg: dict, native_bin: str, *, runtime_root: str = "") -> None:
    from . import codex_account_home, local_base
    root = runtime_root or local_base._data_root()
    home = str(env.get("CODEX_HOME") or "")
    private_account = os.path.normcase(os.path.abspath(home)) in {
        os.path.normcase(codex_account_home.account_home(root)),
        os.path.normcase(codex_account_home.connected_home(root)),
    }
    for key in list(env):
        if key != key.upper() and key.upper() in {"CODEX_HOME", "CODEX_SQLITE_HOME", "TMPDIR", "TEMP", "TMP"}:
            del env[key]
    if home:
        env["CODEX_SQLITE_HOME"] = home
    if private_account:
        # Account ownership applies to native exec as well as ACP, after plugin
        # environment mappings have been resolved by the host.
        restricted = {"OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
                      "DEFAULT_AUTH_REQUEST", "CODEX_CONFIG", "MODEL_PROVIDER",
                      "OPENAI_BASE_URL", "OPENAI_MODEL", "SODUWORK_LLM_KEY"}
        for key in list(env):
            if key.upper() in restricted:
                del env[key]
    if cfg.get(TRANSPORT_KEY) != TRANSPORT:
        return
    if not native_bin:
        raise RuntimeError("Codex 官方执行程序不可用，请在 Agent 管理中更新 Codex")
    # This adapter must never inherit the enterprise Harness gateway or secrets
    # contributed by plugin runtime env mappings. Only the original personal
    # OPENAI_API_KEY (if configured) and isolated auth.json may authenticate it.
    for key in ("DEFAULT_AUTH_REQUEST", "CODEX_CONFIG", "MODEL_PROVIDER", "INITIAL_AGENT_MODE",
                "OPENAI_BASE_URL", "OPENAI_MODEL", "SODUWORK_LLM_KEY", "OPENAI_API_KEY"):
        env.pop(key, None)
    if not private_account and os.environ.get("OPENAI_API_KEY"):
        env["OPENAI_API_KEY"] = os.environ["OPENAI_API_KEY"]
    config = {"disable_response_storage": True}
    model = str(cfg.get("codex_model") or "").strip()
    effort = str(cfg.get("codex_reasoning_effort") or "").strip()
    if model or effort:
        from . import agent_execution_options
        options = agent_execution_options.runtime_options("local:codex", model, effort)
        if options.get("model"):
            config["model"] = options["model"]
        if options.get("reasoningEffort"):
            config["model_reasoning_effort"] = options["reasoningEffort"]
    env.update(CODEX_PATH=native_bin, NO_BROWSER="1", INITIAL_AGENT_MODE="read-only",
               CODEX_CONFIG=json.dumps(config, ensure_ascii=False, separators=(",", ":")))


def retained_config(run: dict) -> dict:
    """Non-secret transport identity survives per-turn credential scrubbing."""
    if run.get("cli") != "codex" or run.get("_executionStart"):
        return {}
    marker = (run.get("cfg") or {}).get(TRANSPORT_KEY, run.get("codexTransport"))
    return {TRANSPORT_KEY: TRANSPORT} if marker == TRANSPORT else {}


def legacy_policy_issue(run: dict, value) -> str:
    if (run.get("cli") == "codex" and value and run.get("cliSid")
            and not run.get("_executionStart")
            and retained_config(run).get(TRANSPORT_KEY) != TRANSPORT):
        return LEGACY_MESSAGE
    return ""
