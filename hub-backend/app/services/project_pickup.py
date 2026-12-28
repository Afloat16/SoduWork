"""Take one ready assignment or shared requirement for a project bot.

The caller supplies neither a task nor a target identity. Selection, consent
receipt and ownership all use the current authenticated device in one transaction.
"""
from fastapi import HTTPException
from sqlalchemy import and_, case, or_, select, update

from .. import models
from ..repository_issue_models import RepositoryIssueLink
from . import (
    inbox,
    issue_auto_dispatch,
    repository_issue_access,
    requirement_edit_policy,
    requirement_projects,
    task_access,
    task_execution_claim,
    task_requirement_projection,
)


async def _busy(session, project_id, uid):
    """An unresolved start occupies the same slot after reconnect or a lost response."""
    task, event = models.Task, models.TaskEvent
    ownership = ("claim", "release", "assign", "unassign", "reassign", "task.handoff")
    claimed_user = select(case((event.kind == "claim", event.detail["userId"].as_string()))).where(
        event.task_id == task.id, event.kind.in_(ownership)
    ).order_by(event.at.desc(), event.id.desc()).limit(1).scalar_subquery()
    rows = list(await session.scalars(select(task).where(
        task.project_id == project_id, task.assignee_user_id == uid, task.owner_user_id == uid,
        task.archived_at.is_(None), task.owner_client_id.is_not(None),
        or_(task.status.in_(("doing", "paused")), and_(task.status == "todo", claimed_user == uid)))))
    if not rows:
        return False
    projections = [{} for _ in rows]
    await task_requirement_projection.decorate_many(session, rows, projections)
    return any(api["requirementStage"] != "reviewing" for api in projections)


def _local_context(ctx, agent_id):
    """Match RequirementBotExecute.eligible before taking a shared file delivery."""
    if not ctx:
        return True
    if not isinstance(ctx, dict) or any(ctx.get(k) and not isinstance(ctx[k], dict)
                                        for k in ("repo", "runner", "location", "plugin", "agent")):
        return False
    repo, runner = ctx.get("repo") or {}, ctx.get("runner") or {}
    pinned = (ctx.get("agent") or {}).get("id")
    return (not (ctx.get("repoId") or repo.get("id") or repo.get("path") or ctx.get("workflowBindingId")
                 or ctx.get("workflowId") or (ctx.get("plugin") or {}).get("bindingId") or runner.get("remote"))
            and ctx.get("strategy") not in ("plugin", "workflow") and ctx.get("assigneeType") != "squad"
            and (runner.get("mode") or "local") == "local"
            and ((ctx.get("location") or {}).get("mode") or "local") == "local"
            and (not pinned or bool(agent_id and pinned == "local:" + agent_id)))


async def _eligible(session, task, device, scope, agent_id, access_mode):
    if task.legacy_requirements or task.automation_schedule_id or task.ms_auto or task.recur:
        return False
    routing = task.work_routing or {}
    if (routing.get("conversationTurn") or routing.get("reworkPending")
            or routing.get("workflowBindingId") or routing.get("selectedWorkflowBindingId")
            or routing.get("selectedStrategy") in ("plugin", "workflow")):
        return False
    if task.deps:
        if not isinstance(task.deps, list) or not all(isinstance(dep, str) and dep for dep in task.deps):
            return False
        finished = set(await session.scalars(select(models.Task.id).where(
            models.Task.id.in_(task.deps), models.Task.project_id == task.project_id,
            models.Task.status == "done")))
        if not finished.issuperset(task.deps):
            return False
    if task.origin in repository_issue_access.ISSUE_ORIGINS:
        catalog_id = await session.scalar(select(RepositoryIssueLink.catalog_id).where(
            RepositoryIssueLink.task_id == task.id, RepositoryIssueLink.started_at.is_(None)))
        return bool(catalog_id and await issue_auto_dispatch.pickup_allowed(
            session, task, device, catalog_id, agent_id, access_mode))
    if (task.origin not in ("local", "dispatch") or task.triage_stage != "ready"
            or task.repo_id or task.ext_repo or task.kind == "bug" or routing.get("issueDelivery")
            or (task.requirement_content or {}).get("sourceIssue")
            or not _local_context(routing.get("executionContext"), agent_id)
            or (routing.get("outputContract") or {}).get("kind") in ("repository-change", "production-release")
            or await repository_issue_access.linked(session, task.id)):
        return False
    return bool(task.owner_client_id or task.pool_org_id in scope)


async def claim_next(session, client, project_id, include_pool, agent_id, access_mode):
    uid, version = client.user_ref, client.auth_version
    if not uid:
        raise HTTPException(403, "请先登录")
    # Serialize one user's devices before checking capacity. SQLite ignores FOR UPDATE.
    if session.get_bind().dialect.name == "sqlite":
        await session.execute(update(models.User).where(models.User.id == uid)
                              .values(id=models.User.id).execution_options(synchronize_session=False))
    user = await session.get(models.User, uid, with_for_update=True, populate_existing=True)
    device = await session.get(models.Client, client.id, with_for_update=True, populate_existing=True)
    if (not user or not user.is_active or user.account_deleted_at or not device
            or device.user_ref != uid or device.auth_version != version
            or device.revoked_at or device.auth_state != "active"):
        raise HTTPException(403, "账号或设备已变化")
    projects = await requirement_projects.visible_query(session, device)
    if not await session.scalar(projects.where(models.Project.id == project_id).with_for_update(read=True)):
        raise HTTPException(404, "项目不可用")
    if await _busy(session, project_id, uid):
        return {"ok": True, "state": "busy"}
    task, event = models.Task, models.TaskEvent
    scope = await inbox.scope_for_user(session, user)
    assigned = task.assignee_user_id == uid
    # The editor initially stores assignments on the creator's device. Only
    # transfer untouched local work, never another device of the same person.
    on_creator = and_(task.origin == "local", task.owner_client_id.is_not(None),
                      task.owner_user_id == task.created_by, task.owner_user_id != uid)
    selectable = [and_(assigned, or_(and_(task.owner_client_id == device.id, task.owner_user_id == uid),
                                     task.owner_client_id.is_(None), on_creator))]
    if include_pool:
        selectable.append(and_(task.assignee_user_id.is_(None), task.owner_client_id.is_(None),
                               inbox._inbox_clause(scope, device)))
    # Leave a returned task with the team. Do not pick it straight back up.
    returned = select(event.id).where(event.task_id == task.id, event.kind == "release").exists()
    candidates = select(task).where(
        task.project_id == project_id, task.status == "todo", task.archived_at.is_(None),
        task.reviewed_at.is_(None), task.automation_schedule_id.is_(None),
        or_(task.triage_stage == "ready", and_(task.triage_stage == "intake",
            task.origin.in_(repository_issue_access.ISSUE_ORIGINS))),
        or_(*selectable), or_(assigned, ~returned),
    ).order_by(case((assigned, 0), else_=1),
               case({"critical": 0, "high": 1, "normal": 2}, value=task.priority, else_=3),
               task.created_at, task.id)
    offset = 0
    while True:
        # Lock only the winner. Locking a whole page would leave other idle
        # members with no selectable work when several desktops poll together.
        rows = list(await session.scalars(candidates.offset(offset).limit(25)))
        if not rows:
            return {"ok": True, "state": "blocked" if offset else "empty"}
        offset += len(rows)
        facts = await requirement_edit_policy.facts_many(session, rows)
        for row in rows:
            if row.id not in facts or any(facts[row.id]):
                continue
            locked = await session.scalar(candidates.where(task.id == row.id).with_for_update(
                skip_locked=True).execution_options(populate_existing=True))
            if not locked or not await _eligible(session, locked, device, scope, agent_id, access_mode):
                continue
            current = {}
            await task_requirement_projection.decorate_many(session, [locked], [current])
            if (current["requirementStage"] not in ("ready", "intake") or current.get("requirementEditBlocked")
                    or current.get("maintenanceBlocked") or current.get("hasExecutionHistory")):
                continue
            if locked.owner_client_id and not task_access.is_owner(locked, device):
                await task_execution_claim.prepare(session, device, locked.id, automation_project=project_id)
                return {"ok": True, "state": "claimed", "taskId": locked.id}
            if locked.owner_user_id not in (None, uid):
                continue
            detail = {"projectAutomation": project_id, "fromPool": not bool(locked.assignee_user_id)}
            if locked.origin in repository_issue_access.ISSUE_ORIGINS:
                detail["source"] = "repository_issue"
            locked.triage_stage = "ready"
            await inbox._take(session, locked, device.id, uid, arrival="self",
                              event=("claim", detail, user.display_name or user.username))
            return {"ok": True, "state": "claimed", "taskId": locked.id}
