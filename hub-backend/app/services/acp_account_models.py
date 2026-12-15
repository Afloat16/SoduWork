"""Read the installed CLI account's model options in a disposable ACP session."""
import json
import tempfile

from . import acp_agents, agent_execution_options, agent_setup, local_base


def list_models(agent, model=""):
    result = {"adapterId": agent, "ok": False, "models": [], "catalogAvailable": False,
              "nativeDefaultAvailable": False, "retryable": True}
    if not isinstance(agent, str) or not acp_agents.CATALOG.get(agent, {}).get("vendorModels"):
        return result
    result.update(vendorModels=True)
    cfg = {"agentModelSource": "vendor", "agentExecution": {"model": model}}
    try:
        agent_execution_options.vendor_options(agent, cfg)
        executable = acp_agents.find_bin(agent)
        if not executable:
            return result
        with tempfile.TemporaryDirectory(prefix="soduwork-acp-models-") as workspace:
            argv = acp_agents.command_argv(agent, executable, [], workspace, cfg)
            argv.insert(argv.index("--"), "--catalog-only")
            env = local_base._env_for(local_base._PROFILES[agent], cfg)
            code, output = agent_setup._stream("", argv, cwd=workspace, env=env, timeout=22)
        if code:
            return result
        for line in reversed(output.splitlines()):
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if isinstance(item, dict) and item.get("type") == "model_catalog":
                return {**result, "ok": True, "retryable": False, "models": item["models"],
                        "defaultModel": item["defaultModel"],
                        "nativeDefaultAvailable": True, "catalogAvailable": item.get("catalogAvailable") is True}
    except (OSError, ValueError, RuntimeError):
        pass
    return result
