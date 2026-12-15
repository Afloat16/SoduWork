"""Configure the receiver and code workflow for an Issue source."""

from sqlalchemy import select

from .. import automation_models as am
from .. import models
from . import (
    ai_exec,
    ai_remote,
    plugin_service,
    project_issue_contract,
    rbac,
    repository_catalog,
    resource_leases,
    runner_hub,
    task_assignment,
)
from . import (
    repository_issue_sync as sync,
)

_PRESET = "issue-code-delivery"


class InvalidIssueDelivery(ValueError):
    """User-correctable project configuration error."""


def _agents() -> list[dict]:
    return [{"id": item["key"], "name": item["name"]} for item in ai_exec.agent_kinds()
            if item["key"].startswith("local:")]


async def _bindings(session, project) -> list[tuple]:
    rows = (await session.execute(
        select(am.PluginBinding, am.PluginVersion, am.Plugin)
        .join(am.PluginVersion, am.PluginVersion.id == am.PluginBinding.version_id)
        .join(am.Plugin, am.Plugin.id == am.PluginBinding.plugin_id)
        .where(am.PluginBinding.project_id == project.id,
               am.PluginBinding.org_id == project.org_id,
               am.PluginBinding.enabled.is_(True), am.Plugin.enabled.is_(True),
               am.PluginVersion.enabled.is_(True), am.PluginVersion.trust_state == "approved")
        .order_by(am.Plugin.name, am.PluginBinding.id)
    )).all()
    return [(binding, version, plugin) for binding, version, plugin in rows
            if version.plugin_id == plugin.id
            and plugin.org_id in (None, project.org_id)
            and project_issue_contract.allows_issue_delivery(version.workflow or {})]


async def _baseline_preset(session, project, actor):
    row = (await session.execute(
        select(am.Plugin, am.PluginVersion)
        .join(am.PluginVersion, am.PluginVersion.plugin_id == am.Plugin.id)
        .where(am.Plugin.key == _PRESET, am.Plugin.source_kind == "builtin",
               am.Plugin.org_id.is_(None))
        .order_by(am.PluginVersion.created_at.desc()).limit(1)
    )).first()
    if row is None:
        raise InvalidIssueDelivery("内置代码验收流程暂不可用")
    plugin, version = row
    if not project_issue_contract.allows_issue_delivery(version.workflow or {}):
        raise InvalidIssueDelivery("内置代码验收流程配置无效")
    if version.trust_state == "revoked":
        raise InvalidIssueDelivery("内置代码验收流程已停用，请选择通过审批的流程")
    if not (version.enabled and plugin.enabled and version.trust_state == "approved"):
        await plugin_service.approve_version(session, version, True,
                                             actor.display_name or actor.username, commit=False)
    return await plugin_service.save_binding(
        session, plugin, {"versionId": version.id, "projectId": project.id,
                          "orgId": project.org_id, "enabled": True, "config": {}},
        commit=False, verify_readiness=False)


async def _project_repositories(session, project_id) -> list[models.Repo]:
    return list((await session.scalars(select(models.Repo).where(
        models.Repo.project_id == project_id, models.Repo.is_archived.is_(False),
    ).order_by(models.Repo.name, models.Repo.id))).all())


async def _check_member_ids(session, project, value) -> list[str]:
    if not isinstance(value, list) or len(value) > 100 or any(
        not isinstance(item, str) or not item or len(item) > 36 for item in value
    ):
        raise InvalidIssueDelivery("项目成员必须为账号列表，最多 100 人")
    if not value:
        return []
    ids = sorted(set(value))
    company = await rbac.company_org_ids_for_org(session, project.org_id) or set()
    visible = (await session.scalars(select(models.User.id).where(
        models.User.id.in_(ids), models.User.org_id.in_(company),
        models.User.is_active.is_(True), models.User.account_deleted_at.is_(None)))).all()
    if set(visible) != set(ids):
        raise InvalidIssueDelivery("项目成员必须是同公司内的有效账号")
    return ids


def _check(state, detail):
    return {"state": state, "detail": detail}


async def status(session, project) -> dict:
    profile = await session.get(am.ProjectAutomationProfile, project.id)
    config = dict(((profile.config if profile else None) or {}).get("issueDelivery") or {})
    catalog_id = str(config.get("catalogId") or "")
    source = await session.get(am.ScmRepository, catalog_id) if catalog_id else None
    summaries = await sync.summaries(session, [catalog_id]) if source else {}
    issue_sync = summaries.get(catalog_id, {})
    rows = await _project_repositories(session, project.id)
    bindings = await _bindings(session, project)
    selected = next((item for item in bindings if item[0].id == config.get("bindingId")), None)
    repo = next((row for row in rows if row.id == config.get("repoId")
                 and row.source_repository_id == catalog_id), None)
    visible_binding = selected[0].id if selected and selected[2].key != _PRESET else ""
    agent_kind = str(config.get("agentKind") or "")
    owner = await session.get(models.User, project.owner_user_id) if project.owner_user_id else None
    devices = await task_assignment.active_devices(session, owner.id) if owner else []
    device_id = str(config.get("executionClientId") or ((profile.config or {}) if profile else {}).get(
        "executionClientId") or "")
    runners = [runner for device in devices if not device_id or device.id == device_id
               if (runner := runner_hub.for_client(device.id)) is not None and runner_hub.can_dispatch(runner)]
    supported = [runner for runner in runners if runner_hub.supports_capabilities(runner, ["repository", "terminal"])
                 and (not agent_kind or any(item.get("key") == agent_kind.removeprefix("local:")
                                            and ai_remote._agent_usable(item) for item in runner.agents))]
    if not issue_sync.get("enabled"):
        sync_check = _check("disabled", "Issue 同步未开启")
    elif issue_sync.get("lastError"):
        sync_check = _check("blocked", str(issue_sync["lastError"]))
    else:
        sync_check = _check("ready", "Issue 同步已开启")
    if not runners:
        execution = _check("pending", "等待项目负责人的执行机上线")
    elif not supported:
        execution = _check("pending", "项目负责人的执行机尚未启用所选底座")
    elif not any(runner_hub.has_capacity(runner) for runner in supported):
        execution = _check("pending", "等待项目负责人的执行机有空闲容量")
    else:
        execution = _check("ready", "项目负责人的执行机在线")
    delivery = (
        _check("ready", f"已配置验收后合并至 {repo.merge_branch or repo.default_branch}，写入权限由实际交付验证")
        if repo and selected else _check("pending", "请选择仓库并保存代码验收流程")
    )
    return {
        "projectId": project.id, "catalogId": catalog_id, "repoId": str(config.get("repoId") or ""),
        "ownerUserId": project.owner_user_id or "", "ownerName": (owner.display_name or owner.username) if owner else "",
        "issueSync": {"enabled": False, **issue_sync},
        "autoRun": bool(config.get("autoRun")), "fallbackToOwner": bool(config.get("fallbackToOwner")),
        "memberUserIds": list(config.get("memberUserIds") or []),
        "agentKind": agent_kind, "bindingId": visible_binding,
        "repositories": [{"id": row.id, "catalogId": row.source_repository_id or "", "name": row.name,
                          "branch": row.default_branch, "mergeBranch": row.merge_branch} for row in rows],
        "workflows": [{"id": "", "name": "Issue 代码交付（验收后合并）", "version": ""}] + [
            {"id": binding.id, "name": plugin.name, "version": version.version}
            for binding, version, plugin in bindings if plugin.key != _PRESET],
        "agents": _agents(),
        "checks": {"sync": sync_check, "execution": execution, "delivery": delivery},
    }


async def configure(session, project, source, actor, values):
    if project.is_archived or project.status != "active":
        raise InvalidIssueDelivery("项目已停止接收新需求")
    company = await rbac.company_org_ids_for_org(session, project.org_id) or set()
    if (not source.active or source.archived or source.provider not in sync.PROVIDERS
            or source.org_id not in company):
        raise InvalidIssueDelivery("请选择当前公司已连接的 GitHub 或 GitLab 仓库")
    if values.agentKind and values.agentKind not in {row["id"] for row in _agents()}:
        raise InvalidIssueDelivery("请选择本机支持的底座")
    owner = await session.get(models.User, project.owner_user_id) if project.owner_user_id else None
    if owner is None or not owner.is_active or owner.account_deleted_at or owner.org_id not in company:
        raise InvalidIssueDelivery("请先为项目选择有效负责人")

    lease = await resource_leases.acquire(session, "project-issue-delivery", project.id, ttl_seconds=180)
    try:
        profile = await session.get(am.ProjectAutomationProfile, project.id, populate_existing=True)
        current = dict(((profile.config if profile else None) or {}).get("issueDelivery") or {})
        previous_source = str(current.get("catalogId") or "")
        if previous_source and previous_source != source.id:
            previous = (await sync.summaries(session, [previous_source])).get(previous_source, {})
            if previous.get("enabled"):
                raise InvalidIssueDelivery("请先关闭当前仓库的 Issue 同步，再更换接收来源")
        members = (await _check_member_ids(session, project, values.memberUserIds)
                   if values.memberUserIds is not None else current.get("memberUserIds") or [])
        bindings = await _bindings(session, project)
        chosen = next((item for item in bindings if item[0].id == values.bindingId), None)
        if values.bindingId and not chosen:
            raise InvalidIssueDelivery("请选择本项目已审批、包含代码验收和合并步骤的工作流")
        if not chosen:
            chosen = next((item for item in bindings if item[2].key == _PRESET
                           and item[0].id == current.get("bindingId")), None)
        rows = [row for row in await _project_repositories(session, project.id)
                if row.source_repository_id == source.id]
        repo = next((row for row in rows if row.id == (values.repoId or current.get("repoId"))), None)
        if values.repoId and repo is None:
            raise InvalidIssueDelivery("所选项目仓库与 Issue 来源不一致")
        if repo is None and len(rows) == 1:
            repo = rows[0]
        if repo is None and rows:
            raise InvalidIssueDelivery("此来源关联了多个分支，请选择一个项目仓库")
        previous_sync = (await sync.summaries(session, [source.id])).get(source.id, {})

        async def save_profile():
            other_project = await session.scalar(
                select(am.ProjectAutomationProfile.project_id)
                .join(models.Project, models.Project.id == am.ProjectAutomationProfile.project_id)
                .where(am.ProjectAutomationProfile.project_id != project.id,
                       models.Project.is_archived.is_(False), models.Project.status == "active",
                       am.ProjectAutomationProfile.config["issueDelivery"]["catalogId"].as_string() == source.id)
                .limit(1))
            if other_project:
                raise InvalidIssueDelivery("此仓库已在另一个项目配置为 Issue 接收来源")
            mapped_repo = repo or await repository_catalog.create_mapping_uncommitted(
                session, project, source, {}, actor=actor)
            binding = chosen[0] if chosen else await _baseline_preset(session, project, actor)
            settings = profile or am.ProjectAutomationProfile(project_id=project.id, enabled=False)
            settings.config = {
                **(settings.config or {}),
                "issueDelivery": {"catalogId": source.id, "repoId": mapped_repo.id, "bindingId": binding.id,
                                  "autoRun": values.autoRun and values.issueSyncEnabled,
                                  "fallbackToOwner": values.fallbackToOwner,
                                  "agentKind": values.agentKind, "memberUserIds": members},
            }
            if profile is None:
                settings.configured_by = actor.id
                session.add(settings)

        await sync.configure(session, source.id, enabled=values.issueSyncEnabled,
                             started_label=previous_sync.get("startedLabel", "处理中"), user_id=actor.id,
                             before_save=save_profile)
    finally:
        if session.in_transaction():
            await session.rollback()
        await resource_leases.release(session, lease)
