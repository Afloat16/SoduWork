"""Explicitly move idle assigned work to the assignee's authenticated device."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import func, select, update

from .. import models
from . import task_access, task_events, task_requirements, tasks


async def claimed_ids(session, client, pairs, *, user=None):
    """Find still-idle inbox self-claims, never an assignment or execution takeover."""
    if not client.user_ref or client.auth_state != "active" or client.revoked_at:
        return set()
    ids = [task.id for task, api in pairs
           if task_access.is_owner(task, client) and task.assignee_user_id == client.user_ref
           and task.status == "todo" and api.get("requirementStage") == "ready"
           and not (task.archived_at or task.reviewed_at or (task.work_routing or {}).get("conversationTurn")
                    or api.get("maintenanceBlocked") or api.get("requirementEditBlocked")
                    or api.get("hasExecutionHistory"))]
    return await current_claim_ids(session, client, ids, user=user)


async def current_claim_ids(session, client, ids, *, user=None):
    """Check the latest ownership event after the caller verifies the current task owner."""
    if not ids:
        return set()
    user = user or await session.get(models.User, client.user_ref)
    if not user or not user.is_active or user.id != client.user_ref:
        return set()
    claimed = set()
    event = models.TaskEvent
    for offset in range(0, len(ids), 500):
        # Ignore unrelated timeline activity. If the latest ownership change
        # is ambiguous (legacy timestamps), do not use it to start work.
        latest = select(event.task_id, event.kind, event.actor, event.detail,
            func.rank().over(partition_by=event.task_id, order_by=event.at.desc()).label("position"),
            func.count().over(partition_by=(event.task_id, event.at)).label("ties"),
        ).where(event.task_id.in_(ids[offset:offset + 500]),
                event.kind.in_(("claim", "release", "assign", "unassign", "reassign", "task.handoff"))).subquery()
        rows = await session.execute(select(latest).where(
            latest.c.position == 1, latest.c.ties == 1, latest.c.kind == "claim"))
        for row in rows:
            detail = row.detail
            if not isinstance(detail, dict) or detail.get("source") not in (None, "repository_issue"):
                continue
            if "userId" in detail or "clientId" in detail:
                matches = detail.get("userId") == user.id and detail.get("clientId") == client.id
            else:
                # Older inbox claims only recorded an actor. Require both the
                # unchanged ownership tuple above and the original actor name.
                matches = bool(row.actor and row.actor in (user.display_name, user.username))
            if matches:
                claimed.add(row.task_id)
    return claimed


def available(task, client, api):
    return bool(client.user_ref and str(client.user_ref) == str(task.assignee_user_id or "")
                and not task_access.is_owner(task, client) and task.status == "todo"
                and not task.archived_at and api.get("requirementStage") == "ready"
                and not api.get("maintenanceBlocked")
                and not task.reviewed_at
                and not (task.work_routing or {}).get("conversationTurn"))


async def prepare(session, client, tid, *, automation_project=None):
    # Lock and re-read both device identity and the task; a rendered permission
    # flag or stale assignment never authorizes a transfer.
    authenticated = (client.user_ref, client.auth_version)
    # Match login's user-before-device lock order to avoid a concurrent-login deadlock.
    user = await session.get(models.User, authenticated[0], populate_existing=True,
                             with_for_update=True) if authenticated[0] else None
    device = await session.get(models.Client, client.id, populate_existing=True, with_for_update=True)
    if (not device or (device.user_ref, device.auth_version) != authenticated
            or device.auth_state != "active" or device.revoked_at or not user or not user.is_active):
        raise HTTPException(403, "请使用已登录的负责人账号接手需求")
    task = await session.get(models.Task, tid, with_for_update=True, populate_existing=True)
    if task is None or not await task_requirements.can_read(session, device, task):
        raise HTTPException(404, "需求不存在")
    own = task_access.is_owner(task, device)
    if not own and str(task.assignee_user_id or "") != str(user.id):
        raise HTTPException(403, "只有当前负责人可以接手这条需求")
    expected = {name: getattr(task, name) for name in (
        "owner_client_id", "owner_user_id", "assignee_user_id", "requirement_version", "status",
        "archived_at", "reviewed_at", "triage_stage")}
    expected_routing = dict(task.work_routing or {})
    api = await tasks.task_to_api_live(session, task)
    if automation_project and (task.project_id != automation_project or task.origin != "local"
            or task.owner_user_id != task.created_by or task.owner_user_id == user.id or task.repo_id
            or api.get("hasExecutionHistory") or api.get("requirementEditBlocked")):
        raise HTTPException(409, "项目或需求执行条件已变化")
    if (task.status != "todo" or task.archived_at or api.get("requirementStage") != "ready"
            or api.get("maintenanceBlocked") or task.reviewed_at):
        raise HTTPException(409, "需求尚未准备好或已进入执行，请刷新后确认")
    # A previous conversation belongs to its original device. Never move its
    # private session or resume a historical turn under a new executor.
    if not own and (task.work_routing or {}).get("conversationTurn"):
        raise HTTPException(409, "需求已有执行会话，请先由原执行人处理后再转交")
    if not own:
        from . import requirement_timeline
        previous_definition = requirement_timeline.definition(task)
        previous, previous_account = task.owner_client_id, task.owner_user_id or ""
        # SQLite ignores FOR UPDATE. Compare scalar facts before taking its
        # write lock; JSON equality is not portable to PostgreSQL's JSON type.
        # Core UPDATE bypasses the ORM transfer hook, so freeze both ownership fields here.
        changed = await session.execute(update(models.Task).where(
            models.Task.id == tid,
            *(getattr(models.Task, name) == value for name, value in expected.items()),
            select(models.Client.id).where(
                models.Client.id == device.id, models.Client.user_ref == authenticated[0],
                models.Client.auth_version == authenticated[1], models.Client.auth_state == "active",
                models.Client.revoked_at.is_(None)).exists(),
            select(models.User.id).where(models.User.id == user.id,
                                         models.User.is_active.is_(True)).exists(),
        ).values(owner_client_id=device.id, owner_user_id=user.id, updated_at=datetime.now(timezone.utc),
                 requirement_version=int(expected["requirement_version"] or 1) + 1)
          .execution_options(synchronize_session=False))
        if changed.rowcount != 1:
            raise HTTPException(409, "需求已被更新，请刷新后重新接手")
        from .cloud_sync_notifications import mark
        mark(session, tid)
        # The successful UPDATE holds SQLite's write lock until commit. Recheck
        # separate execution/review records now so an insert after the first
        # projection cannot let an active dispatch move to another device.
        await session.refresh(task)
        latest = await tasks.task_to_api_live(session, task)
        if (dict(task.work_routing or {}) != expected_routing
                or latest.get("maintenanceBlocked") or latest.get("requirementStage") != "ready"):
            await session.rollback()
            raise HTTPException(409, "需求已进入执行或验收，请刷新后确认")
        detail = {"from": previous, "to": device.id}
        if automation_project:
            detail.update(projectAutomation=automation_project, fromPool=False, userId=user.id, clientId=device.id)
        else:
            detail["source"] = "requirement-assignee"
        task_events.record(session, tid, "claim", detail, user.display_name or user.username)
        await requirement_timeline.record_definition(session, task, previous_definition,
            int(expected["requirement_version"] or 1))
        await session.commit()
        await session.refresh(task)
        await task_access.publish_task(session, task, "task.updated")
        # The previous executor can lose all visibility after a transfer.
        if previous:
            previous_device = await session.get(models.Client, previous)
            if previous_device and not await task_requirements.can_read(session, previous_device, task):
                from ..realtime import hub
                await hub.publish(previous, {"type": "task.deleted", "id": tid}, user_id=previous_account)
    return await tasks.get_task(session, device.id, tid, include_related=True)
