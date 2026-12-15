"""Select the Runner's assigned Chat Completions model in Oh My Pi's private registry."""
from pathlib import Path

from .runtime_images import model_fields

PROVIDERS = {"omp": "omp-openai"}


def configure_native_cache(env: dict, root: str) -> None:
    from .enterprise_acp import ModelRouteError

    # The compiled CLI extracts its bundled add-on by version and content hash,
    # then atomically publishes it. Only that directory is shared between refs.
    path = Path(root).resolve() / "agent-runtimes" / "natives" / "omp"
    if path.resolve() != path:
        raise ModelRouteError("受管底座缓存目录指向了其他位置，请检查执行机的数据目录。")
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    env["PI_NATIVES_DIR"] = str(path)


def configure(key: str, env: dict, llm: dict, home: Path) -> None:
    from .enterprise_acp import write_config

    if key not in PROVIDERS:
        raise ValueError("Unsupported Oh My Pi adapter")
    model = llm["model"]
    env["PI_CODING_AGENT_DIR"] = str(home)
    # OMP actively probes undeclared thinking controls with several billed
    # completions. Register an ordinary chat model unless reasoning is declared.
    mode = llm.get("thinkingMode")
    declared_reasoning = mode != "none" and (llm.get("reasoning") is True or mode in ("always", "controllable"))
    configured = {"id": model, "name": model, "reasoning": declared_reasoning}
    if declared_reasoning:
        dialect = llm.get("thinkingFormat")
        supported = ("openai", "openrouter", "zai", "kimi", "qwen", "qwen-chat-template", "chat-template")
        configured["compat"] = {"thinkingFormat": dialect if dialect in supported else "openai"}
    capabilities = model_fields(llm)
    if capabilities.get("input"):
        configured["input"] = capabilities["input"]
    if "maxOutputTokens" in capabilities:
        configured["maxTokens"] = capabilities["maxOutputTokens"]
    provider = {"api": "openai-completions", "baseUrl": llm["base"], "models": [configured]}
    if llm["key"]:
        # OMP resolves this name from the child environment for each request.
        provider["apiKey"] = "SODUWORK_OMP_MODEL_KEY"
        env["SODUWORK_OMP_MODEL_KEY"] = llm["key"]
    else:
        provider["auth"] = "none"
        env.pop("SODUWORK_OMP_MODEL_KEY", None)
    write_config(home, "models.yml", {"providers": {"soduwork": provider}})
    selected = "soduwork/" + model
    write_config(home, "config.yml", {"modelRoles": {"default": selected}, "enabledModels": [selected]})
