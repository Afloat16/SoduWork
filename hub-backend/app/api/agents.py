"""Device-authenticated APIs for installing and configuring local AI assistants on their actual
execution machines. Prefer the online desktop Runner, otherwise use the backend execution
machine. Long operations return a jobId for progress polling; software installation affects the
shared machine.
"""
from __future__ import annotations

from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from ..agent_catalog import AGENTS, managed_provider
from ..db import get_session
from ..deps import current_client
from ..models import Client
from ..services import agent_setup, model_catalog, runner_hub
from ..services.agent_messages import decorate_many as _decorate_agents
from ..services.agent_messages import runtime_descriptor as _runtime_descriptor
from ..services.agent_python_packages import RETIRED_QWENPAW
from ..services.cluster_bus import bus
from ..services.runner_inventory_scope import scope_for

router = APIRouter(prefix="/api/v1", tags=["agents"])


def _runner_job(rid: str, jid: str) -> str:
    return "runner|%s|%s" % (rid, jid)


def _runner_job_parts(jid: str) -> tuple[str, str]:
    parts = str(jid or "").split("|", 2)
    return (parts[1], parts[2]) if len(parts) == 3 and parts[0] == "runner" else ("", "")


async def _runner_call(r, op: str, data: dict, timeout: int = 60) -> dict:
    res = await r.call(op, data, timeout=timeout)
    if not res.get("ok"):
        if op == "agent.job" and res.get("code") == "AGENT_JOB_NOT_FOUND":
            raise HTTPException(status_code=410, detail={
                "code": "AGENT_JOB_NOT_FOUND", "message": "没有这个作业（执行机可能重启过）",
                "retryable": False, "uncertain": False, "runnerId": str(getattr(r, "id", "") or ""),
                "operation": op,
            })
        code = str(res.get("code") or "RUNNER_UNAVAILABLE")
        retryable = res.get("retryable")
        if not isinstance(retryable, bool):
            retryable = code in {"RUNNER_NOT_READY", "RUNNER_ACK_TIMEOUT", "RUNNER_CONNECTION_ERROR", "RUNNER_RECONNECTED", "RUNNER_DISCONNECTED"}
        raise HTTPException(status_code=503, detail={
            "code": code,
            "message": str(res.get("error") or "桌宠执行机没有应答"),
            "retryable": retryable,
            "uncertain": bool(res.get("uncertain")),
            "runnerId": str(getattr(r, "id", "") or ""),
            "operation": op,
        })
    return dict(res.get("data") or {})


@router.get("/agent-setup")
async def get_agent_setup(
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
    runnerId: str | None = None,
    hasLocalModel: bool = False,
):
    """Return agent installation status and model availability for this client's effective
    credentials, including personal keys.
    """
    usable = await model_catalog.usable(session, client)
    # Report installations on every machine belonging to this user.
    # runner_hub.for_client() selects one Runner by load and connection age.
    # A user may own multiple execution machines, so that single selection is insufficient here.
    # Listing only one Runner can hide agents installed on the user's desktop.
    # Installation and removal must target the selected machine to avoid modifying another computer.
    machines = await _machines(session, client, bool(usable), runner_id=runnerId,
                               has_local_model=hasLocalModel)
    data = {
        "machines": machines,
        "modelCount": len(usable),
        # Retain top-level env/agents from the first machine for older clients; newer clients use machines.
        "env": (machines[0]["env"] if machines else {}),
        "agents": (machines[0]["agents"] if machines else []),
        "execution": (machines[0]["execution"] if machines else ("runner" if bus.enabled else "backend")),
    }




    data["models"] = [{"name": m.get("selectionName") or m["name"],
                       **({"modelName": m["name"]} if m.get("selectionName") else {}),
                       "label": m.get("label") or m["name"],
                       "providerId": m.get("providerId", ""),
                       "provider": m.get("providerName") or m.get("providerId", ""),
                       "providerKind": m.get("providerKind", ""),
                       "keyFrom": m.get("keyFrom", ""), "own": m.get("own") is True} for m in usable]
    for m in machines:
        for a in m.get("agents") or []:
            if not isinstance(a, dict):
                continue
            declaration = {} if a.get("cleanupOnly") else AGENTS.get(str(a.get("key") or "")) or {}
            a["modelMode"] = declaration.get("modelMode", "account")
            a["cliModelConfig"] = declaration.get("cliModelConfig") is True
            install = declaration.get("install") or {}
            if "accountArgs" in install:
                # Use the Hub's reviewed guidance even when an older Runner lacks a login command.
                a["accountGuide"] = install.get("accountGuide") or install.get("source", "")
                a["setupCommandKind"] = install.get("setupCommandKind", "account")
                a["accountHow"] = install.get("accountHow") or install.get("config_how", "")
                a["configHow"] = install.get("config_how", "")
            a["vendorModels"] = bool(m.get("isCurrentDevice") and a.get("vendorModels") is True and
                                     (declaration.get("runner") or {}).get("vendorModels"))
            managed = declaration.get("modelMode") == "managed"
            adapter = (declaration.get("runner") or {}).get("managedProvider")
            reported_adapter = a.pop("managedProvider", "")
            if adapter and reported_adapter == adapter:
                a["managedProvider"] = adapter
            elif adapter:
                from ..services.enterprise_acp import UPDATE_REQUIRED
                managed = False
                a.update(why=UPDATE_REQUIRED, whyMessage=_runtime_descriptor(UPDATE_REQUIRED))
                if a.get("installed"):
                    a.update(state="unknown", setupState="unknown")
            a["modelPick"] = managed
            if not managed:
                # Account runtimes never inherit the Hub model directory or its defaults.
                a.update(model="", modelEffective="", modelGone=False)
                continue
            picked, provider = model_catalog.agent_choice(client, a.get("key", ""))
            a["modelProviderId"] = provider
            a["model"] = picked
            # Report unavailable selections immediately, before dispatch.
            choices = model_catalog.agent_model_rows(usable, a["key"])
            a["modelGone"] = bool(picked and not model_catalog.agent_choice_row(choices, picked, provider))
            default_model = choices[0]["name"] if choices and not (provider or (adapter and picked)) else ""
            a["modelEffective"] = picked if (picked and not a["modelGone"]) else default_model
            if adapter and not a["modelEffective"] and a.get("installed") and (
                a.get("setupState") or a.get("state")
            ) in {"ready", "ok"}:
                reason = "请选择可用的 OpenAI Chat Completions 兼容模型。"
                a.update(state="nollm", setupState="nollm", why=reason, whyMessage=_runtime_descriptor(reason))
    return data


async def _machines(session: AsyncSession, client: Client, has_model: bool,
                    *, runner_id: str | None = None, has_local_model: bool = False) -> list[dict]:
    """List agent installations on every execution machine, using the shared display-name
    precedence: custom name, host and OS, then shortened ID.
    """
    from ..services import agent_naming, execution_aliases
    aliases = await execution_aliases.load(session)
    # Personal cloud Runners authenticate without a desktop client id. They
    # still belong to the current account and must be visible for Harness
    # installation and probing.
    runners = [r for r in runner_hub.online() if scope_for(client, r)]
    if runner_id is not None:
        selected = _pick_runner(client, runner_id)
        runners = [selected] if selected is not None else []
    runners.sort(key=lambda r: (not (r.client_id == client.id and runner_hub.is_client_runtime(r)), r.connected_at))

    labels = agent_naming.unique_machine_labels([{
        "key": agent_naming.machine_key(host=r.host, runner_id=r.id),
        "alias": execution_aliases.machine_name(
            aliases, agent_naming.machine_key(host=r.host, runner_id=r.id)),
        "host": r.host, "osName": getattr(r, "os", ""), "runnerId": r.id,
        "person": getattr(r, "owner_name", ""),
    } for r in runners])

    out: list[dict] = []
    for r in runners:
        mkey = agent_naming.machine_key(host=r.host, runner_id=r.id)
        try:
            local_available = (has_local_model and r.client_id == client.id and
                               runner_hub.is_client_runtime(r))
            data = await _runner_call(r, "agent.setup", {"hasModel": has_model or local_available})
        except Exception as e:  # noqa: BLE001  A failed probe must not hide other machines.
            detail = e.detail if isinstance(e, HTTPException) else None
            structured: dict[str, object] = detail if isinstance(detail, dict) else {}
            reason = str(structured.get("message") or (detail if isinstance(detail, str) else "这台执行机没有应答（%s）" % type(e).__name__))
            out.append({"runnerId": r.id, "machineKey": mkey,
                        "scope": scope_for(client, r),
                        "label": labels.get(mkey) or r.host or r.id[:12],
                        "host": r.host, "os": getattr(r, "os", ""), "execution": "runner",
                        "isCurrentDevice": r.client_id == client.id and runner_hub.is_client_runtime(r),
                        "env": {"ok": False, "why": reason,
                                **({"whyCode": structured["code"]} if structured.get("code") else {}),
                                **({"retryable": bool(structured["retryable"])} if "retryable" in structured else {}),
                                **({"uncertain": bool(structured["uncertain"])} if "uncertain" in structured else {}),
                                "runnerId": r.id, "operation": "agent.setup",
                                "whyMessage": _runtime_descriptor(reason)},
                        "agents": []})
            continue
        reported = data.get("agents")
        rows = runner_hub.clean_agent_inventory(reported)
        # Old Runners may still advertise QwenPaw as executable. Only the explicit
        # receipt-backed management record is accepted, with no executable fields.
        if isinstance(reported, list) and any(isinstance(row, dict) and row.get("key") == RETIRED_QWENPAW
                and row.get("cleanupOnly") is True and row.get("canUninstall") is True for row in reported):
            rows.append(agent_setup.retired_cleanup_row())
        agents = _decorate_agents(agent_setup.management_inventory(rows))
        out.append({"runnerId": r.id, "machineKey": mkey,
                    "scope": scope_for(client, r),
                    "label": labels.get(mkey) or r.host or r.id[:12],
                    "host": r.host, "os": getattr(r, "os", ""), "execution": "runner",
                    "isCurrentDevice": r.client_id == client.id and runner_hub.is_client_runtime(r),
                    "env": data.get("env") or {}, "agents": agents})
    if not out and not bus.enabled:
        # Without connected Runners, use the backend machine's local executors for compatibility.
        from ..services import ai_local
        host = ai_local.local_host()
        mkey = agent_naming.machine_key(host=host)
        env = agent_setup.node_env()
        if not env.get("ok") and env.get("why"):
            env = {**env, "whyMessage": _runtime_descriptor(env["why"])}
        out.append({"runnerId": "", "machineKey": mkey,
                    "scope": "backend", "isCurrentDevice": False,
                    "label": execution_aliases.machine_name(aliases, mkey)
                    or agent_naming.auto_machine_label(host=host, fallback="服务端"),
                    "host": host, "os": "", "execution": "backend",
                    "env": env,
                    "agents": agent_setup.management_agents(has_model=has_model)})
    return out


def _pick_runner(client: Client, runner_id: str):
    """Bind mutations to an explicit Runner; an empty target only means backend."""
    want = str(runner_id or "").strip()
    if not want:
        runner = runner_hub.for_client(client.id)
        if runner is not None or any(scope_for(client, r) for r in runner_hub.online()):
            raise HTTPException(status_code=409, detail="请选择执行机后重试，不能自动切换安装目标")
        if bus.enabled:
            raise HTTPException(status_code=409,
                                detail="当前没有在线执行机，请先连接本机或远程 Runner")
        return runner
    r = runner_hub.get(want)
    if r is None or not scope_for(client, r):
        raise HTTPException(status_code=404, detail="这台执行机不在线，或者不是你的")
    return r


@router.put("/agent-setup/model")
async def put_agent_model(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Store per-agent choices in Client.agent_models. Empty model clears the override and restores
    the client's default.
    """
    key = str(body.get("key") or "").strip().lower()
    if key not in agent_setup._SPECS:
        raise HTTPException(status_code=404, detail="该执行底座已不可用，请选择其他底座")
    name = str(body.get("model") or "").strip()
    provider = str(body.get("providerId") or "").strip()
    if name and (AGENTS.get(key) or {}).get("modelMode") != "managed":
        raise HTTPException(status_code=422, detail="该底座使用独立账号模型，不能选择 Hub 模型")
    if name:
        lst = await model_catalog.usable(session, client)
        choices = model_catalog.agent_model_rows(lst, key)
        matches = [row for row in choices if model_catalog.match_choice(row, name)
                   and (not provider or row.get("providerId") == provider)]
        if len(matches) > 1:
            raise HTTPException(status_code=422, detail="同名模型对应多项配置，请在模型选择器中指定具体条目。")
        if not matches:
            if model_catalog.agent_choice_row(lst, name, provider):
                raise HTTPException(status_code=422, detail="这个底座需要 OpenAI Chat Completions 兼容模型。")
            raise HTTPException(status_code=422, detail="这个模型你现在用不了，换一个或先去「我的模型」配 key")
    table = dict(getattr(client, "agent_models", None) or {})
    if name:
        table[key] = {"name": name, "providerId": provider} if provider else name
    else:
        table.pop(key, None)
    client.agent_models = table
    await session.commit()
    from ..services.client_domain_events import device_changed
    await device_changed(client, "models")
    return {"ok": True, "key": key, "model": name}


@router.post("/agent-setup/install")
async def post_agent_install(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
):
    """Start a machine-level installation, upgrade, removal, or version check and return jobId. The
    UI confirms the target and shared-machine impact before execution.
    """
    key = str(body.get("key") or "").strip()
    action = str(body.get("action") or "install").strip()
    cleanup = key == RETIRED_QWENPAW and action == "uninstall"
    if key not in agent_setup._SPECS and not cleanup:
        raise HTTPException(status_code=404, detail="该执行底座已不可用，请选择其他底座")
    if action not in ("install", "update", "uninstall", "check", "login", "login-reuse", "login-isolated", "login-cancel") or (action.startswith("login") and key != "codex"):
        raise HTTPException(status_code=400, detail="不认识的操作")
    if action == "uninstall" and key == "pi":
        raise HTTPException(status_code=409, detail="Pi 是 SoduWork 必需组件，不能单独卸载。")
    runner = _pick_runner(client, body.get("runnerId"))
    if action == "login-cancel":
        jid = str(body.get("jobId") or "").strip()
        rid, native_jid = _runner_job_parts(jid)
        if not jid or (runner is not None and (rid != runner.id or not native_jid)) or (runner is None and "|" in jid):
            raise HTTPException(status_code=400, detail="授权任务与所选执行机不匹配，请重新检查")
        if runner is not None:
            result = await _runner_call(runner, "agent.install", {
                "key": key, "action": action, "jobId": native_jid, "ownerId": str(client.id)}, timeout=60)
            return {"jobId": jid, "cancelled": bool(result.get("cancelled")),
                    "state": result.get("state", "cancelling")}
        try:
            return agent_setup.cancel_login(jid, owner_id=str(client.id))
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from None
    repair = {"repair": True} if key == "codex" and action == "update" and body.get("repair") is True else {}
    if runner is not None:
        # Legacy Runners reject this action, even if their execution catalog
        # still includes the retired package.
        payload = {"key": key, "action": "uninstall-retired" if cleanup else action, **repair}
        if action.startswith("login"):
            payload["ownerId"] = str(client.id)
        data = await _runner_call(runner, "agent.install", payload, timeout=60)
        return {"jobId": _runner_job(runner.id, str(data.get("jobId") or ""))}
    # Installation provisions its own pinned interpreter on the target machine.
    if cleanup:
        try:
            return {"jobId": agent_setup.start_install(key, "uninstall")}
        except ValueError:
            raise HTTPException(status_code=404, detail="找不到该执行机的受管安装记录。") from None
    if repair:
        return {"jobId": agent_setup.start_install(key, action, repair=True)}
    return {"jobId": agent_setup.start_install(key, action, owner_id=str(client.id))
            if action.startswith("login") else agent_setup.start_install(key, action)}


async def _setup_model(session, client, key, name):
    llm = await model_catalog.resolve_for_agent(session, client, key, name)
    if not llm:
        selected, provider = model_catalog.agent_choice(client, key, name)
        if provider or (selected and managed_provider(key)):
            raise HTTPException(422, "所选服务商的模型已不可用，请重新选择")
        if managed_provider(key):
            raise HTTPException(422, "请先选择可用的 OpenAI Chat Completions 兼容模型。")
    return llm


@router.post("/agent-setup/probe")
async def post_agent_probe(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Probe with the runtime's own account or its selected managed model; return jobId.
    """
    key = str(body.get("key") or "").strip()
    if key not in agent_setup._SPECS:
        raise HTTPException(status_code=404, detail="该执行底座已不可用，请选择其他底座")
    # Native account runtimes choose their own model. Do not send managed keys
    # or claim that an unused company model was exercised by their probe.
    llm = (await _setup_model(session, client, key, str(body.get("model") or ""))
           if (agent_setup._PROFILES.get(key) or {}).get("needs_llm") else {})
    runner = _pick_runner(client, body.get("runnerId"))
    jid = (str((await _runner_call(runner, "agent.probe", {"key": key, "llm": llm}, timeout=60)).get("jobId") or "")
           if runner is not None else agent_setup.start_probe(key, llm))
    return {"jobId": _runner_job(runner.id, jid) if runner is not None else jid,
            "model": llm.get("model", ""),
            "fellBackFrom": llm.get("fellBackFrom", ""),
            "keyFrom": llm.get("keyFrom", "")}


@router.post("/agent-setup/configure")
async def post_agent_configure(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Rewrite configuration without executing a task, for repairing manually damaged configuration
    files.
    """
    key = str(body.get("key") or "").strip()
    if key not in agent_setup._SPECS:
        raise HTTPException(status_code=404, detail="该执行底座已不可用，请选择其他底座")
    llm = (await _setup_model(session, client, key, str(body.get("model") or ""))
           if (AGENTS.get(key) or {}).get("modelMode") == "managed" else {})
    runner = _pick_runner(client, body.get("runnerId"))
    if runner is not None:
        return await _runner_call(runner, "agent.configure", {"key": key, "llm": llm}, timeout=60)
    return agent_setup.configure(key, llm)


# Git and Gerrit credentials.
@router.get("/my-git")
async def get_my_git(
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Return the client's Git identity, masked credential metadata, and configured repository URLs
    suitable for a connection probe.
    """
    from ..services import code_creds
    return {"git": code_creds.api_view(client), "repos": await _visible_git_repos(client, session)}


async def _visible_git_repos(client: Client, session: AsyncSession) -> list[dict]:
    from sqlalchemy import or_, select

    from ..models import Project, Repo, User
    from ..services import rbac
    from ..services.repo_urls import git_probe_url

    result = []
    user = await session.get(User, client.user_ref) if client.user_ref else None
    if not user or not user.is_active or user.account_deleted_at:
        return result

    scope = await rbac.scope_org_ids(session, user)
    query = select(Repo.id, Repo.name, Repo.git_url).join(Project, Repo.project_id == Project.id)
    if scope is not None:
        # A legacy NULL repository org does not make its private parent project public.
        query = query.where(
            or_(Repo.org_id.is_(None), Repo.org_id.in_(scope)),
            or_(Project.org_id.is_(None), Project.org_id.in_(scope)),
        )
    for repo in await session.execute(query):
        url = git_probe_url(repo.git_url)
        if url:
            result.append({"id": repo.id, "name": repo.name, "url": url})
    return result


@router.put("/my-git")
async def put_my_git(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Save code credentials: omitted token/key preserves the value; null removes it."""
    from ..services import code_creds
    err = code_creds.save(client, body)
    if err:
        raise HTTPException(status_code=400, detail=err)
    await session.commit()
    await session.refresh(client)
    return {"ok": True, "git": code_creds.api_view(client)}


@router.post("/my-git/test")
async def test_my_git(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Probe credentials with read-only git ls-remote. The client must save current input before
    probing so the check uses the intended credentials.
    """
    import asyncio as _aio

    from ..services import code_creds
    url = str(body.get("url") or "").strip()
    if not url:
        raise HTTPException(status_code=400, detail="要测哪个仓库？挑一个工程，或者自己贴个地址。")
    git = code_creds.resolve(client)
    if not git:
        raise HTTPException(status_code=400, detail="还什么都没配")
    host = code_creds.https_host(url)
    if host:
        repos = await _visible_git_repos(client, session)
        match = next((repo for repo in repos if code_creds.https_host(repo["url"]) == host), None)
        if match:
            git = code_creds.for_repo(client, match["url"])
    return await _aio.to_thread(code_creds.probe_sync, git, url)


@router.get("/agent-setup/job/{jid}")
async def get_agent_job(jid: str, client: Client = Depends(current_client)):
    """Return job progress and incremental logs while the operation runs."""
    rid, remote_jid = _runner_job_parts(jid)
    if rid:
        runner = runner_hub.get(rid)
        if runner is None or not (runner.client_id == client.id or
                                  (not runner.client_id and str(getattr(runner, "owner_user_id", "")) == str(client.user_ref or ""))):
            raise HTTPException(status_code=404, detail="执行这个作业的桌宠不在线")
        return await _runner_call(runner, "agent.job", {"key": "_", "jobId": remote_jid,
                                                     "ownerId": str(client.id)}, timeout=30)
    if bus.enabled:
        raise HTTPException(status_code=409,
                            detail="这是旧后台本机作业，请在对应 Runner 上重新操作")
    j = agent_setup.job(jid, owner_id=str(client.id))
    if j is None:
        raise HTTPException(status_code=404, detail="没有这个作业（后端可能重启过）")
    return j
