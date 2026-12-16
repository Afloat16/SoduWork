"""Bind reviewed ACP providers to the model selected for this Runner execution."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import urlsplit

from . import npm_enterprise_acp, omp_enterprise, zeroclaw_enterprise
from .agent_account_command import profile_variables

# Imported by catalog validation before the Agent inventory has been initialized.
# Keep these IDs independent of executable discovery and machine state.
_MODULES = (npm_enterprise_acp, omp_enterprise, zeroclaw_enterprise)
PROVIDERS = {"hermes": "hermes-openai", "freehand": "freehand-openai",
             **{key: value for module in _MODULES for key, value in module.PROVIDERS.items()}}
UPDATE_REQUIRED = "所选执行机尚未支持这个底座的企业模型接入，请先更新并重启该 Runner。"


class ModelRouteError(ValueError):
    """Messages from this exception are suitable for display without credentials."""


def validate_route(llm: dict) -> None:
    if llm.get("kind", "openai-compat") != "openai-compat":
        raise ModelRouteError("这个底座需要 OpenAI Chat Completions 兼容模型，请重新选择模型服务。")
    if llm.get("fellBackFrom"):
        raise ModelRouteError("之前选择的模型已不可用，请重新选择模型。")
    base, model, key = (llm.get(field) for field in ("base", "model", "key"))
    if not isinstance(base, str) or not isinstance(model, str) or not model.strip():
        raise ModelRouteError("缺少所选模型的地址或模型标识。")
    try:
        url = urlsplit(base)
        valid = url.scheme in {"http", "https"} and bool(url.hostname) and url.port != 0
        valid = valid and url.username is None and url.password is None and not url.fragment and not url.query
    except ValueError:
        valid = False
    if not valid or any(ord(c) < 32 or c.isspace() for c in base) or "\\" in base:
        raise ModelRouteError("所选模型的地址无效，请使用模型服务提供的 HTTP(S) API 根地址。")
    if not isinstance(key, str) or (not key and llm.get("localOnly") is not True):
        raise ModelRouteError("缺少所选模型的访问凭据，请检查模型授权。")
    if any(ord(c) < 32 for c in model + key):
        raise ModelRouteError("所选模型的标识或访问凭据无效。")


def isolated_environment(host: Mapping[str, str], agent: str) -> dict:
    """Start with OS/runtime essentials, then let the normal launcher add task-scoped grants."""
    keep = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP",
            "TMPDIR", "LANG", "TERM", "TZ", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
            "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
            "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"}
    if agent == "hermes":
        # An administrator's Hermes-wide overrides take precedence even over HERMES_HOME.
        # Preserve their policy and require a Runner without conflicting model configuration.
        managed_dirs = {Path(host.get("HERMES_MANAGED_DIR") or "/etc/hermes"), Path("/etc/hermes")}
        if any((path / name).exists() for path in managed_dirs for name in ("config.yaml", ".env")):
            raise ModelRouteError("本机存在 Hermes 全局管理配置，无法保证使用所选模型。请选择其他执行机。")
    return {k: v for k, v in host.items() if k.upper() in keep or k.upper().startswith("LC_")}


def vendor_environment(host: Mapping[str, str], agent: str) -> dict:
    """Use the account profile selected by the CLI's login command."""
    env = isolated_environment(host, agent)
    keep = {*profile_variables(agent), "DBUS_SESSION_BUS_ADDRESS"}
    keep.update({"copilot": {"GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"},
                 "codebuddy": {"CODEBUDDY_AUTH_TOKEN"},
                 "claude-acp": {"CLAUDE_CODE_OAUTH_TOKEN"}}.get(agent, ()))
    env.update({name: value for name, value in host.items() if name.upper() in keep})
    return env


def _home(root: str, agent: str, ref: str, llm: dict) -> Path:
    # Scope native histories by execution and provider route. A resumed native
    # session must never recover another provider URL with the current credential.
    scope = [agent, ref, llm.get("base"), llm.get("model"), llm.get("provider")]
    if llm.get("thinkingLevel") and agent in {"mcode", "codebuddy"}:
        scope.append(llm["thinkingLevel"])
    base = Path(root).resolve()
    home = base / "agent-runtimes" / "models" / hashlib.sha256(json.dumps(scope).encode()).hexdigest()[:32]
    if agent == "mcode" and os.name == "nt":
        home = npm_enterprise_acp.windows_mcode_home(base, home)
    try:
        if home.resolve() != home:
            raise ModelRouteError("受管模型目录指向了其他位置，请检查执行机的数据目录。")
        home.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError as exc:
        raise ModelRouteError("无法创建受管模型目录，请确认执行机的数据目录可写。") from exc
    return home


def write_config(home: Path, filename: str, settings: dict) -> None:
    """Serialize JSON and JSON-form YAML routing settings."""
    write_config_text(home, filename, json.dumps(settings, ensure_ascii=False))


def write_config_text(home: Path, filename: str, text: str) -> None:
    """Publish a complete non-secret configuration, including format-sensitive TOML."""
    if Path(filename).name != filename:
        raise ValueError("Expected a configuration filename")
    path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=home,
                                         suffix=Path(filename).suffix, delete=False) as stream:
            path = Path(stream.name)
            stream.write(text)
        os.replace(path, home / filename)
    finally:
        if path is not None:
            path.unlink(missing_ok=True)


def configure(agent: str, env: dict, llm: dict, root: str, ref: str, *, handshake: bool = False) -> None:
    if not handshake:
        validate_route(llm)
    home = _home(root, agent, ref, llm)
    env.update(HOME=str(home), USERPROFILE=str(home), APPDATA=str(home / "config"),
               LOCALAPPDATA=str(home / "local"), XDG_CONFIG_HOME=str(home / "config"),
               XDG_DATA_HOME=str(home / "data"), XDG_CACHE_HOME=str(home / "cache"),
               XDG_STATE_HOME=str(home / "state"))
    if agent == "omp":
        omp_enterprise.configure_native_cache(env, root)
    if agent == "hermes":
        env["HERMES_HOME"] = str(home)
    if agent == "freehand":
        # No personal profile, ambient login, repository config or inherited
        # endpoint. FreeHand accepts the *name* of a key variable in config.
        for name in tuple(env):
            if name.upper().startswith("FREEHAND_") or name.upper() in {"OPENAI_API_KEY", "SODUWORK_LLM_KEY"}:
                del env[name]
        env["FREEHAND_HOME"] = str(home)
        if not handshake:
            from . import context_window, runtime_images
            if llm["key"]:
                env["SODUWORK_LLM_KEY"] = llm["key"]
            settings = {
                "provider": "openai-chat", "model": llm["model"], "api_base": llm["base"].rstrip("/"),
                "api_key_env": "SODUWORK_LLM_KEY", "context_window": context_window.resolve(llm)["contextWindow"],
                "shell_environment_policy": {"inherit": "core"},
                # SoduWork owns titles. Avoid an extra inference after the first turn.
                "session_titles": "off", "next_question": False, "progress_updates": False,
            }
            if output := runtime_images.model_fields(llm).get("maxOutputTokens"):
                settings["max_output_tokens"] = output
            write_config(home, "config.json", settings)
        return
    if handshake:
        return
    if agent == "hermes":
        env["SODUWORK_ROUTE_MODEL"] = llm["model"]
        env["SODUWORK_ROUTE_BASE"] = llm["base"]
        env["SODUWORK_LLM_KEY"] = llm["key"] or "no-key-required"
        write_config(home, "config.yaml", {
            "model": {"provider": "custom:soduwork", "default": "${SODUWORK_ROUTE_MODEL}"},
            "providers": {"soduwork": {"api_mode": "chat_completions", "base_url": "${SODUWORK_ROUTE_BASE}",
                                       "default_model": "${SODUWORK_ROUTE_MODEL}", "key_env": "SODUWORK_LLM_KEY"}}})
        return
    for module in _MODULES:
        if agent in module.PROVIDERS:
            module.configure(agent, env, llm, home)
            return
    raise ModelRouteError("执行机缺少所选底座的企业模型适配器，请更新 Runner。")
