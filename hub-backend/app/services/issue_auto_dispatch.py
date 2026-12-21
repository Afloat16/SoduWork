"""Opt-in dispatch of one imported Issue to one project workflow."""
from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from types import SimpleNamespace

from sqlalchemy import select, true, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from .. import automation_models as am
from .. import models
from ..agent_catalog import DISPATCH_AGENTS, supports_standard_dispatch
from ..connectors.github import GitHubConnectionError, GitHubHTTPError
from ..connectors.gitlab_repository_issues import GitLabConnectionError, GitLabHTTPError
from ..repository_issue_models import (
    RepositoryIssueLink,
    RepositoryIssueMember,
    RepositoryIssueSync,
)
from . import (
    access_policy,
    ai_remote,
    code_creds,
    plugin_bindings,
    project_issue_contract,
    rbac,
    repository_issue_access,
    resource_leases,
    runner_hub,
    task_assignment,
    task_events,
    workflow_runs,
)

_BATCH_SIZE = 20
ENROLLED_EVENT = "issue.auto_dispatch_enrolled"
MANUAL_ASSIGNMENT_EVENT = "issue.assignment_required"
_PENDING = {
    "ASSIGNEE_REQUIRED": "需要项目承办人认领或由管理员安排。",
    "DEVICE_UNAVAILABLE": "承办人的执行机未就绪，恢复后会继续派发。",
    "WORKFLOW_UNAVAILABLE": "项目尚未配置可运行的人工验收合并流程。",
    "SOURCE_UNAVAILABLE": "执行机暂时无法读取工程分支，恢复后会继续派发。",
    "PREFLIGHT_FAILED": "工作流运行前检查未通过，请检查项目的流程和底座设置。",
}


_CLAIM_DETAILS = {
    **_PENDING,
    "NOT_READY": "需求已开始处理或不满足自动执行条件",
    "BUSY": "这条需求正在派发",
    "DEVICE_STARTING": "执行机正在扫描底座，稍后将继续派发。",
    "CLAIM_FORBIDDEN": "请检查本机 Runner 的仓库和终端授权。",
    "ISSUE_CLOSED": "来源 Issue 已关闭",
    "ISSUE_UNAVAILABLE": "服务端暂时无法查询来源 Issue，恢复后会继续派发。",
    "ISSUE_FORBIDDEN": "服务端无权读取来源 Issue，请检查仓库集成授权。",
    "ISSUE_NOT_FOUND": "来源 Issue 或仓库不存在，或当前授权不可见。",
    "ISSUE_INVALID": "来源 Issue 或仓库配置无法核实，请检查项目绑定。",
    "BRANCH_UNAVAILABLE": _PENDING["SOURCE_UNAVAILABLE"],
    "BRANCH_FORBIDDEN": "执行机无法通过仓库认证，请检查代码账号和仓库权限。",
    "BRANCH_INVALID": "执行机无法确认仓库或目标分支，请检查项目配置。",
}


def _preflight(code: str, detail: str = "", *, reason: str = "") -> dict:
    """Only known, read-only failures can be retried by the claim bot."""
    retry = code in {"DEVICE_STARTING", "DEVICE_UNAVAILABLE", "ISSUE_UNAVAILABLE", "BRANCH_UNAVAILABLE"}
    return {"state": "pending" if retry else "skipped", "reason": reason or code,
            "preflightCode": code, "retryable": retry, "detail": detail or _CLAIM_DETAILS[code]}


class _ClaimRejected(ValueError):
    """Only controlled local explanations may be returned to the caller."""

    def __init__(self, code: str, detail: str):
        self.code = code
        super().__init__(detail)


@dataclass(frozen=True)
class ClaimedIssue:
    user_id: str
    client_id: str
    project_id: str
    repo_id: str
    catalog_id: str
    requirement_version: int
    agent_id: str = ""
    require_claim: bool = False
    access_mode: str = ""

    def matches(self, task: models.Task) -> bool:
        return bool(self.user_id and self.client_id and task and task.status == "todo" and not task.archived_at
                    and task.triage_stage == "ready" and task.origin in repository_issue_access.ISSUE_ORIGINS
                    and task.owner_client_id == self.client_id and task.assignee_user_id == self.user_id
                    and task.owner_user_id == self.user_id and task.requirement_version == self.requirement_version
                    and task.project_id == self.project_id and task.repo_id == self.repo_id
                    and not task.reviewed_at and not (task.work_routing or {}).get("conversationTurn"))


@dataclass(frozen=True)
class IssueProject:
    project_id: str
    owner_id: str | None
    repo_id: str
    git_url: str
    base_branch: str
    target_branch: str
    settings: dict
    config: dict
    binding_id: str

    @property
    def auto_run(self) -> bool:
        return self.settings.get("autoRun") is True

    @property
    def member_ids(self) -> set[str]:
        members = self.settings.get("memberUserIds")
        ids = {uid for uid in members if isinstance(uid, str)} if isinstance(members, list) else set()
        return ids | ({self.owner_id} if self.owner_id else set())


async def project_mapping(session: AsyncSession, catalog: am.ScmRepository) -> tuple[IssueProject | None, bool]:
    """Resolve one explicit same-company subscription. Ambiguity disables automation."""
    company = await rbac.company_org_ids_for_org(session, catalog.org_id)
    if not company:
        return None, False
    profiles = (await session.execute(
        select(am.ProjectAutomationProfile, models.Project)
        .join(models.Project, models.Project.id == am.ProjectAutomationProfile.project_id)
        .where(models.Project.org_id.in_(company), models.Project.status == "active",
               models.Project.is_archived.is_(False),
               am.ProjectAutomationProfile.config["issueDelivery"]["catalogId"].as_string() == catalog.id)
        .execution_options(populate_existing=True)
    )).all()
    if len(profiles) != 1:
        return None, bool(profiles)
    profile, project = profiles[0]
    config = dict(profile.config or {})
    settings = dict(config.get("issueDelivery") or {})
    repo_id = str(settings.get("repoId") or "")
    query = select(models.Repo).where(
        models.Repo.project_id == project.id, models.Repo.source_repository_id == catalog.id,
        models.Repo.is_archived.is_(False), models.Repo.org_id.in_(company))
    if repo_id:
        query = query.where(models.Repo.id == repo_id)
    repos = (await session.scalars(query.limit(2).execution_options(populate_existing=True))).all()
    if len(repos) != 1:
        return None, True
    binding_id = str(settings.get("bindingId") or profile.binding_id or "")
    repo = repos[0]
    return IssueProject(project.id, project.owner_user_id, repo.id, repo.git_url,
                        repo.default_branch, repo.merge_branch, settings, config, binding_id), True


async def _eligible_users(session: AsyncSession, catalog: am.ScmRepository, mapping: IssueProject) -> set[str]:
    source_users = (repository_issue_access.github_user_ids(catalog.id) if catalog.provider == "github"
                    else repository_issue_access.member_user_ids(catalog.id))
    company = await rbac.company_org_ids_for_org(session, catalog.org_id)
    return set(await session.scalars(select(models.User.id).where(
        models.User.org_id.in_(company or set()),
        models.User.id.in_(mapping.member_ids), models.User.id.in_(source_users),
        models.User.is_active.is_(True), models.User.account_deleted_at.is_(None))))


async def import_assignees(session: AsyncSession, catalog: am.ScmRepository,
                           mapping: IssueProject, issues: list[dict],
                           github_assignees: dict[int, tuple[str, str]]) -> dict[int, str]:
    """Accept one verified assignee, or the explicitly enabled unassigned-Issue fallback."""
    allowed = await _eligible_users(session, catalog, mapping)
    by_member: dict[str, str] = {}
    if catalog.provider == "gitlab":
        candidates = await session.execute(select(
            RepositoryIssueMember.external_user_id, RepositoryIssueMember.user_id).where(
            RepositoryIssueMember.catalog_id == catalog.id,
            RepositoryIssueMember.active.is_(True), RepositoryIssueMember.user_id.in_(allowed)))
        by_member = {member_id: user_id for member_id, user_id in candidates if user_id}
    owners = {}
    for issue in issues:
        if issue.get("state") != "opened":
            continue
        iid = int(issue["iid"])
        assignees = issue.get("assignees") or []
        if len(assignees) == 1:
            user_id = (github_assignees.get(iid, ("", ""))[1] if catalog.provider == "github"
                       else by_member.get(str(assignees[0].get("id") or ""), ""))
        elif not assignees and mapping.settings.get("fallbackToOwner") is True:
            user_id = mapping.owner_id or ""
        else:
            user_id = ""
        if user_id in allowed:
            owners[iid] = user_id
    return owners


def pending_route(user_id: str = "") -> dict:
    reason = "DEVICE_UNAVAILABLE" if user_id else "ASSIGNEE_REQUIRED"
    return {"state": "pending", "reason": reason, "detail": _PENDING[reason]}


def execution_run_id(task_id: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"soduwork:repository-issue:{task_id}"))


def enroll(session: AsyncSession, task: models.Task, catalog_id: str, user_id: str) -> None:
    """Record the import-time opt-in with the source link in the same transaction."""
    task_events.record(session, task.id, ENROLLED_EVENT,
        {"catalogId": catalog_id, "projectId": task.project_id,
         "repoId": task.repo_id, "sourceAssigneeUserId": user_id}, actor="SoduWork")


def _set_route(task: models.Task, **values) -> None:
    routing = dict(task.work_routing or {})
    route = {**dict(routing.get("issueDelivery") or {}), **values}
    routing["issueDelivery"] = route
    task.work_routing = routing


async def _pending(session: AsyncSession, task: models.Task, reason: str) -> str:
    _set_route(task, state="pending", reason=reason, detail=_PENDING[reason])
    # Rotate attempted tasks behind older pending tasks even if the reason is unchanged.
    task.updated_at = datetime.now(timezone.utc)
    await session.commit()
    return "pending"


async def _devices(session: AsyncSession, task: models.Task, mapping: IssueProject,
                   user_id: str, routes: list[dict]) -> list[tuple[models.Client, runner_hub._Runner]]:
    issue_device = str(mapping.settings.get("executionClientId") or mapping.config.get("executionClientId") or "")
    pinned_id = task.owner_client_id or (issue_device if user_id == mapping.owner_id else "")
    candidates = []
    for client in await task_assignment.active_devices(session, user_id):
        if pinned_id and client.id != pinned_id:
            continue
        runner = runner_hub.for_client(client.id)
        if (runner is None or not runner_hub.can_dispatch(runner) or not runner_hub.has_capacity(runner)
                or not runner_hub.supports_capabilities(runner, ["repository", "terminal"])):
            continue
        usable_agents = {item.get("key") for item in runner.agents if ai_remote._agent_usable(item)}
        tags = set(runner.tags)
        if all(route["agentKind"].removeprefix("local:") in usable_agents
               and tags.issuperset(tag.lower() for tag in route["runnerTags"])
               for route in routes):
            candidates.append((client, runner))
    return candidates


async def import_devices(session: AsyncSession, mapping: IssueProject, assignees: dict[int, str]) -> dict[str, str]:
    """Assign a human immediately while preserving automatic selection for multiple devices."""
    devices = {}
    for user_id in set(assignees.values()):
        rows = await task_assignment.active_devices(session, user_id)
        preferred = str(mapping.settings.get("executionClientId") or mapping.config.get("executionClientId") or "")
        if preferred and user_id == mapping.owner_id:
            match = next((row for row in rows if row.id == preferred), None)
        elif rows and (not mapping.auto_run or len(rows) == 1):
            match = rows[0]
        else:
            match = None
        if match is not None:
            devices[user_id] = match.id
    return devices


def _probe_failure(check: dict) -> str:
    """Git stderr may contain private URLs. Return a fixed code only."""
    from .git_ops import _TRANSIENT_NETWORK_ERRORS
    from .runner_quality import _CONFIGURATION_HINTS

    if not isinstance(check, dict) or check.get("uncertain"):
        return "PREFLIGHT_FAILED"
    if check.get("capabilityPreflight"):
        return "CLAIM_FORBIDDEN"
    data = check.get("data", {})
    if not isinstance(data, dict):
        return "PREFLIGHT_FAILED"
    if check.get("ok") is True and data.get("ok") is True:
        return ""
    if check.get("ok") is not False and data.get("ok") is not False:
        return "PREFLIGHT_FAILED"
    error = f"{check.get('error', '')} {data.get('error', '')}".lower()
    if any(hint in error for hint in (*_CONFIGURATION_HINTS, "returned error: 401", "returned error: 403",
                                      "access denied", "permission denied")):
        return "BRANCH_FORBIDDEN"
    if any(hint in error for hint in ("couldn't find remote ref", "returned error: 404", "目标分支名不合法",
                                      "远端目标分支不存在", "与所选仓库不一致")):
        return "BRANCH_INVALID"
    if any(hint in error for hint in (*_TRANSIENT_NETWORK_ERRORS, "failed to connect", "could not resolve",
                                      "connection refused", "network is unreachable", "timed out", "timeout",
                                      "returned error: 429", "returned error: 5", "超时")):
        return "BRANCH_UNAVAILABLE"
    return "PREFLIGHT_FAILED"


async def _probe_source(mapping: IssueProject, client: models.Client, runner) -> str:
    branches = list(dict.fromkeys([mapping.base_branch, mapping.target_branch]))
    if not mapping.git_url or not all(branches):
        return "BRANCH_INVALID"
    credentials = code_creds.for_repo(client, mapping.git_url)
    for branch in branches:
        try:
            check = await asyncio.to_thread(runner_hub.call_sync, runner, "git.probe", {
                "payload": {"gitUrl": mapping.git_url, "git": credentials, "target": branch,
                            "taskId": mapping.repo_id},
            }, timeout=45)
        except (ConnectionError, OSError, TimeoutError):
            return "BRANCH_UNAVAILABLE"
        if failure := _probe_failure(check):
            return failure
    return ""


def _enabled_catalog(catalog_id: str):
    return select(am.ScmRepository).join(
        models.Integration, models.Integration.id == am.ScmRepository.integration_id).join(
        RepositoryIssueSync, RepositoryIssueSync.catalog_id == am.ScmRepository.id).where(
        am.ScmRepository.id == catalog_id, am.ScmRepository.active.is_(True),
        am.ScmRepository.archived.is_(False), models.Integration.enabled.is_(True),
        models.Integration.type == am.ScmRepository.provider, RepositoryIssueSync.enabled.is_(True))


async def _delivery_workflow(session, mapping):
    binding = await session.get(am.PluginBinding, mapping.binding_id) if mapping.binding_id else None
    version = await session.get(am.PluginVersion, binding.version_id) if binding else None
    if (not binding or not binding.enabled or binding.project_id != mapping.project_id or not version
            or not version.enabled or version.trust_state != "approved"
            or not project_issue_contract.allows_issue_delivery(version.workflow)):
        return None
    return binding, version


def _personal_pickup(project_id):
    """Only the current ownership period is reserved for a personal bot."""
    task, event = models.Task, models.TaskEvent
    newer = aliased(event)
    return select(event.id).where(
        event.task_id == task.id, event.kind == "claim",
        event.detail["projectAutomation"].as_string() == project_id,
        event.detail["clientId"].as_string() == task.owner_client_id,
        event.detail["userId"].as_string() == task.owner_user_id,
        task.owner_user_id == task.assignee_user_id,
        ~select(newer.id).where(
            newer.task_id == event.task_id, newer.at > event.at,
            newer.kind.in_(("claim", "release", "assign", "unassign", "reassign", "task.handoff")),
        ).exists(),
    ).exists()


def _execution_routes(mapping, binding, version, agent_id):
    """Check the same project node pins and Runner tags before claiming and starting."""
    agent = str(mapping.settings.get("agentKind") or mapping.config.get("agentKind") or "")
    execution = {"agentKind": agent} if agent else None
    if agent_id:
        execution = {"agentKind": "local:" + agent_id, "fallbackMode": "strict"}
    route_config = workflow_runs.normalize_binding_execution(binding.config, version.workflow)
    route_context = {"execution": execution,
                     "executionOverrides": workflow_runs.issue_execution_overrides(
                         version.workflow, route_config, execution)}
    routes = [workflow_runs.execution_route(route_context, route_config, node.get("config") or {}, node["key"])
              for node in version.workflow.get("nodes", []) if node.get("type") in {"ai", "ai_review"}]
    return execution, [route for route in routes if route["fallbackMode"] == "strict"
                       and route["agentKind"].startswith("local:")]


async def pickup_allowed(session, task, device, catalog_id, agent_id, access_mode):
    """Source visibility alone never entitles a member to automate delivery."""
    catalog = await session.scalar(_enabled_catalog(catalog_id))
    if not catalog or task.integration_id != catalog.integration_id or task.origin != f"{catalog.provider}_issue":
        return False
    mapping, _ = await project_mapping(session, catalog)
    if (not mapping or not mapping.binding_id or task.project_id != mapping.project_id
            or task.repo_id != mapping.repo_id or device.user_ref not in await _eligible_users(session, catalog, mapping)):
        return False
    if await session.scalar(select(models.TaskEvent.id).where(
            models.TaskEvent.task_id == task.id, models.TaskEvent.kind == MANUAL_ASSIGNMENT_EVENT).limit(1)):
        return False
    # A source assignment already enrolled with the project belongs to its scheduler.
    if mapping.auto_run and task.assignee_user_id and (task.work_routing or {}).get("issueDelivery"):
        return False
    workflow = await _delivery_workflow(session, mapping)
    if not workflow:
        return False
    try:
        _check_agent(device.id, agent_id, access_mode)
        _, routes = _execution_routes(mapping, *workflow, agent_id)
        # Resolve the workflow's audience for the prospective owner without
        # changing the shared task or its assignment while checking eligibility.
        prospective = SimpleNamespace(project_id=task.project_id, repo_id=task.repo_id, owner_client_id=device.id)
        await plugin_bindings.resolve_binding(session, prospective, binding_id=mapping.binding_id)
    except ValueError:
        return False
    return any(client.id == device.id for client, _ in await _devices(session, task, mapping, device.user_ref, routes))


async def _dispatch_one(session: AsyncSession, task: models.Task, mapping: IssueProject, catalog_id: str,
                        allowed: set[str], probes: dict[tuple[str, str], str],
                        lease: resource_leases.LeaseHandle, claim: ClaimedIssue | None = None) -> str:
    if task.status != "todo" or task.archived_at:
        return "skipped"
    if task.project_id != mapping.project_id or task.repo_id != mapping.repo_id:
        return "skipped"
    if task.triage_stage not in ("intake", "ready"):
        return "skipped"
    prior_run = await session.scalar(select(am.WorkflowRun.id).where(
        am.WorkflowRun.task_id == task.id).limit(1))
    if prior_run:
        if claim:
            return "skipped"
        _set_route(task, state="started", reason="", detail="", runId=prior_run)
        await session.commit()
        return "skipped"
    if not claim:
        # A personal project bot has claimed this Issue with its own Agent and
        # permission settings. Never race it with project defaults on the next sync.
        if await session.scalar(select(models.Task.id).where(
                models.Task.id == task.id, _personal_pickup(mapping.project_id))):
            return "skipped"
        evidence = await session.scalar(select(models.TaskEvent.detail).where(
            models.TaskEvent.task_id == task.id, models.TaskEvent.kind == ENROLLED_EVENT).limit(1))
        if not evidence or (evidence.get("catalogId"), evidence.get("projectId"), evidence.get("repoId")) != (
                catalog_id, mapping.project_id, mapping.repo_id):
            return "skipped"
    issue_number = await session.scalar(select(RepositoryIssueLink.issue_iid).where(
        RepositoryIssueLink.catalog_id == catalog_id, RepositoryIssueLink.task_id == task.id))
    if issue_number is None:
        return "skipped"
    source = await session.scalar(_enabled_catalog(catalog_id))
    if source is None:
        return "skipped"
    # Import-time evidence is historical. Returning an Issue clears its assignment
    # and must leave it in the pool until someone claims or assigns it again.
    user_id = str(task.assignee_user_id or task.owner_user_id or "")
    if user_id not in allowed:
        return "ASSIGNEE_REQUIRED"
    workflow = await _delivery_workflow(session, mapping)
    if not workflow:
        devices = await _devices(session, task, mapping, user_id, [])
        return "WORKFLOW_UNAVAILABLE" if devices else "DEVICE_UNAVAILABLE"
    binding, version = workflow
    try:
        execution, strict_local_routes = _execution_routes(mapping, binding, version, claim.agent_id if claim else "")
    except ValueError:
        return "PREFLIGHT_FAILED"
    devices = await _devices(session, task, mapping, user_id, strict_local_routes)
    if not devices:
        return "DEVICE_UNAVAILABLE"
    for client, runner in devices:
        probe_key = (client.id, runner.id)
        if probe_key not in probes:
            # Each remote branch probe can wait up to 45 seconds. Renew between devices.
            if not await resource_leases.heartbeat(session, lease, ttl_seconds=180):
                return "skipped"
            probes[probe_key] = await _probe_source(mapping, client, runner)
        if not probes[probe_key]:
            break
        if claim:
            # A claim can only use its pinned client. Catalog dispatch can
            # still try another device and keeps its existing queue reason.
            return probes[probe_key]
    else:
        return "SOURCE_UNAVAILABLE"
    result = await session.execute(update(models.Task).where(
        _enabled_catalog(catalog_id).exists(),
        # The same device can release and reclaim while a branch probe is in flight.
        true() if claim is not None else ~_personal_pickup(mapping.project_id),
        models.Task.id == task.id, models.Task.status == "todo", models.Task.archived_at.is_(None),
        models.Task.project_id == mapping.project_id, models.Task.repo_id == mapping.repo_id,
        models.Task.requirement_version == task.requirement_version,
        models.Task.triage_stage == task.triage_stage,
        models.Task.owner_user_id == task.owner_user_id,
        models.Task.owner_client_id == task.owner_client_id,
        models.Task.assignee_user_id == task.assignee_user_id,
        select(models.Client.id).where(models.Client.id == client.id, models.Client.user_ref == user_id,
                                       models.Client.auth_state == "active",
                                       models.Client.revoked_at.is_(None)).exists()).values(
            owner_client_id=client.id, owner_user_id=user_id, assignee_user_id=user_id,
            pool_org_id=None, triage_stage="ready").returning(models.Task.id))
    if result.scalar_one_or_none() is None:
        await session.rollback()
        return "skipped"
    await session.refresh(task)
    run_id = execution_run_id(task.id)
    try:
        binding = await plugin_bindings.resolve_binding(session, task, binding_id=binding.id)
        await workflow_runs.start_with_id(session, task, binding, {}, run_id=run_id,
            execution=execution, repo_id=mapping.repo_id,
            instruction=f"本次需求来自 {source.provider} 仓库 {source.full_name} 的 Issue #{issue_number}。",
            **({"claimed_issue": claim, "actor_id": user_id} if claim else {}),
            new_issue_delivery=True)
    except resource_leases.LeaseBusy:
        await session.rollback()
        return "skipped"
    except ValueError as exc:
        await session.rollback()
        await session.refresh(task)
        if await session.get(am.WorkflowRun, run_id) is not None:
            return "started"
        if task.status != "todo":
            return "skipped"
        if isinstance(exc, _ClaimRejected):
            raise
        return "PREFLIGHT_FAILED"
    return "started"


async def check_claim(session: AsyncSession, task: models.Task, claim: ClaimedIssue) -> IssueProject:
    """Recheck device, membership and original source under the workflow starter's task lock."""
    if not claim.matches(task):
        raise _ClaimRejected("NOT_READY", "需求版本或负责人已变化，请在认领的设备上重试")
    catalog = await session.scalar(_enabled_catalog(claim.catalog_id).execution_options(populate_existing=True))
    link = await session.scalar(select(RepositoryIssueLink).where(
        RepositoryIssueLink.catalog_id == claim.catalog_id, RepositoryIssueLink.task_id == task.id)
        .execution_options(populate_existing=True))
    if (not catalog or not link or task.origin != f"{catalog.provider}_issue"
            or task.integration_id != catalog.integration_id or task.external_id != f"{catalog.external_id}:{link.issue_iid}"):
        raise _ClaimRejected("ISSUE_INVALID", "Issue 来源不可用或已更换")
    mapping, _ = await project_mapping(session, catalog)
    if not mapping or mapping.project_id != claim.project_id or mapping.repo_id != claim.repo_id:
        raise _ClaimRejected("WORKFLOW_UNAVAILABLE", "请先在项目中绑定此 Issue 的交付仓库和流程")
    await check_device(session, catalog, mapping, claim.client_id, claim.user_id)
    # An explicit bot policy belongs only to this device's verified claim.
    # A missing requireClaim flag must never extend it to an assigned task.
    if claim.require_claim or claim.access_mode:
        from . import requirement_edit_policy, task_execution_claim
        client = await session.get(models.Client, claim.client_id)
        # This check also runs under our own workflow-start lease. It blocks
        # editing but is not proof of a previous execution.
        facts = await requirement_edit_policy.facts_many(session, [task])
        if (link.started_at is not None or facts[task.id][0]
                or task.id not in await task_execution_claim.current_claim_ids(session, client, [task.id])):
            raise _ClaimRejected("NOT_READY", "需求已启动或已不属于本机主动认领的需求")
    _check_agent(claim.client_id, claim.agent_id, claim.access_mode)
    return mapping


def _check_agent(client_id: str, agent_id: str, access_mode: str) -> None:
    if access_mode:
        try:
            access_policy.validate_issue_mode(agent_id, access_mode)
        except access_policy.UnsupportedPolicyError as exc:
            raise _ClaimRejected("AGENT_UNAVAILABLE", str(exc)) from exc
    if agent_id:
        if not supports_standard_dispatch(agent_id):
            raise _ClaimRejected("AGENT_UNAVAILABLE", "所选底座不支持自动执行")
        spec = DISPATCH_AGENTS[agent_id]
        runner = runner_hub.for_client(client_id)
        if runner and access_mode and access_policy.ISSUE_CAP not in runner.caps:
            raise _ClaimRejected("AGENT_UNAVAILABLE", "请更新本机 Runner 后再使用接单机器人的执行权限")
        if runner and not runner.inventory_ready:
            raise _ClaimRejected("DEVICE_STARTING", _CLAIM_DETAILS["DEVICE_STARTING"])
        if runner and runner_hub.can_dispatch(runner) and not runner_hub.supports_capabilities(
                runner, ["repository", "terminal"]):
            raise _ClaimRejected("CLAIM_FORBIDDEN", _CLAIM_DETAILS["CLAIM_FORBIDDEN"])
        needs_login = spec["modelMode"] == "account" and not spec.get("cliModelConfig")
        if runner and not any(
            seat.get("key") == agent_id and ai_remote._agent_usable(seat)
            and (not needs_login or seat.get("auth") == "authed") for seat in runner.agents
        ):
            raise _ClaimRejected("AGENT_UNAVAILABLE", "所选底座未就绪，请检查安装和登录状态")


async def check_device(session: AsyncSession, catalog: am.ScmRepository, mapping: IssueProject,
                       client_id: str, user_id: str) -> None:
    client = await session.get(models.Client, client_id, populate_existing=True)
    if (not client or client.user_ref != user_id or client.auth_state != "active" or client.revoked_at
            or user_id not in await _eligible_users(session, catalog, mapping)):
        raise _ClaimRejected("CLAIM_FORBIDDEN", "当前设备或账号无此项目的 Issue 执行权限")


async def _issue_preflight(session: AsyncSession, task: models.Task) -> str:
    from . import github_issue_pull_requests

    try:
        opened = await github_issue_pull_requests.issue_open(session, task)
    except (GitHubHTTPError, GitLabHTTPError) as exc:
        if getattr(exc, "rate_limited", False) or exc.code in {408, 429} or 500 <= exc.code < 600:
            return "ISSUE_UNAVAILABLE"
        if exc.code in {401, 403}:
            return "ISSUE_FORBIDDEN"
        if exc.code in {404, 410}:
            return "ISSUE_NOT_FOUND"
        return "ISSUE_INVALID"
    except (GitHubConnectionError, GitLabConnectionError, OSError):
        return "ISSUE_UNAVAILABLE"
    except ValueError:
        return "ISSUE_INVALID"
    if opened is False:
        return "ISSUE_CLOSED"
    return "" if opened is True else "ISSUE_INVALID"


async def _attempt_claim(session: AsyncSession, task: models.Task, claim: ClaimedIssue,
                         lease: resource_leases.LeaseHandle) -> dict:
    mapping = await check_claim(session, task, claim)
    failure = await _issue_preflight(session, task)
    if failure:
        return _preflight(failure, reason="ISSUE_CLOSED" if failure == "ISSUE_CLOSED" else "SOURCE_UNAVAILABLE")
    outcome = await _dispatch_one(session, task, mapping, claim.catalog_id, {claim.user_id}, {}, lease, claim)
    if outcome == "started":
        return {"state": outcome, "runId": execution_run_id(task.id), "reason": "", "detail": "",
                "preflightCode": "", "retryable": False}
    if outcome.startswith("BRANCH_"):
        return _preflight(outcome, reason="SOURCE_UNAVAILABLE")
    return _preflight(outcome if outcome in _CLAIM_DETAILS else "NOT_READY")


async def dispatch_claimed(session: AsyncSession, task_id: str, user_id: str, client_id: str, *,
                           project_id: str, repo_id: str, catalog_id: str, requirement_version: int,
                           agent_id: str = "", require_claim: bool = False, access_mode: str = "") -> dict:
    """One explicit claim shares the poller's lease and run ID, never its persistent auto-enrolment."""
    try:
        lease = await resource_leases.acquire(session, "repository-issue-dispatch", task_id, ttl_seconds=180)
    except resource_leases.LeaseBusy:
        return _preflight("BUSY")
    try:
        task = await session.get(models.Task, task_id, populate_existing=True)
        if not task or not user_id or not client_id:
            return _preflight("NOT_READY")
        claim = ClaimedIssue(user_id, client_id, project_id, repo_id, catalog_id, requirement_version,
                             agent_id, require_claim, access_mode)
        try:
            result = await _attempt_claim(session, task, claim, lease)
        except _ClaimRejected as exc:
            reason = "DEVICE_UNAVAILABLE" if exc.code == "DEVICE_STARTING" else "NOT_READY"
            result = _preflight(exc.code, str(exc), reason=reason)
        if result["retryable"]:
            # Manual execution can race a slow provider GET or Runner probe.
            # Never invite a retry after a start or an uncertain handoff.
            from . import requirement_edit_policy
            current = await session.get(models.Task, task_id, populate_existing=True)
            if current is None or not claim.matches(current):
                return _preflight("NOT_READY")
            if (await requirement_edit_policy.facts_many(session, [current]))[task_id][1]:
                return _preflight("NOT_READY")
        return result
    except Exception:
        await session.rollback()
        raise
    finally:
        await resource_leases.release(session, lease)


async def dispatch_for_catalog(session: AsyncSession, catalog_id: str) -> dict:
    """Retry the persisted pending queue independently of the provider's poll cursor."""
    counts = {"started": 0, "pending": 0}
    catalog = await session.scalar(_enabled_catalog(catalog_id))
    if catalog is None:
        return counts
    mapping, _ = await project_mapping(session, catalog)
    if mapping is None or not mapping.auto_run:
        return counts
    allowed = await _eligible_users(session, catalog, mapping)
    ids = list(await session.scalars(select(models.Task.id).join(
        RepositoryIssueLink, RepositoryIssueLink.task_id == models.Task.id).where(
            RepositoryIssueLink.catalog_id == catalog_id,
            models.Task.project_id == mapping.project_id, models.Task.repo_id == mapping.repo_id,
            models.Task.status == "todo", models.Task.archived_at.is_(None),
            models.Task.triage_stage.in_(("intake", "ready")),
            select(models.TaskEvent.id).where(models.TaskEvent.task_id == models.Task.id,
                                             models.TaskEvent.kind == ENROLLED_EVENT).exists(),
            ~_personal_pickup(mapping.project_id),
            ~select(am.WorkflowRun.id).where(am.WorkflowRun.task_id == models.Task.id).exists())
            .order_by(models.Task.updated_at, models.Task.id).limit(_BATCH_SIZE)))
    probes: dict[tuple[str, str], str] = {}
    for tid in ids:
        try:
            lease = await resource_leases.acquire(session, "repository-issue-dispatch", tid, ttl_seconds=180)
        except resource_leases.LeaseBusy:
            continue
        try:
            task = await session.get(models.Task, tid, populate_existing=True)
            if task is None:
                continue
            outcome = await _dispatch_one(session, task, mapping, catalog_id, allowed, probes, lease)
            if outcome in _PENDING:
                outcome = await _pending(session, task, outcome)
            if outcome in counts:
                counts[outcome] += 1
        except Exception:
            await session.rollback()
            raise
        finally:
            await resource_leases.release(session, lease)
    return counts
