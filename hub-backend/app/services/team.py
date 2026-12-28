"""Inbox permissions, coworker directory, task assignment, handoff and messages."""
from datetime import datetime, timezone

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models
from ..schemas import task_to_api
from . import rbac, task_assignment

# Permissions that confer team-management capability.
TEAM_MANAGE_PERMS = {"task.dispatch", "user.manage"}


def _aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _humanize(dt: datetime | None, now: datetime) -> str:
    dt = _aware(dt)
    if dt is None:
        return "—"
    sec = (now - dt).total_seconds()
    if sec < 60:
        return "刚刚"
    if sec < 3600:
        return f"{int(sec // 60)} 分钟前"
    if sec < 86400:
        return f"{int(sec // 3600)} 小时前"
    return f"{int(sec // 86400)} 天前"


async def _can_manage(session: AsyncSession, user) -> bool:
    """Check whether the user can manage the team through assignment or subordinate-management
    permissions.
    """
    if user is None or not user.is_active:
        return False
    if user.is_super:
        return True
    if not user.role_id:
        return False
    role = await session.get(models.Role, user.role_id)
    if role is None:
        return False
    return bool(set(role.permissions or []) & TEAM_MANAGE_PERMS)


async def team_capability(session: AsyncSession, client: models.Client) -> dict:
    """Return identity and permissions for the inbox and coworker collaboration."""
    me = await session.get(models.User, client.user_ref) if client.user_ref else None
    if me is not None and not me.is_active:
        me = None
    org_name = ""
    if me and me.org_id:
        org = await session.get(models.OrgUnit, me.org_id)
        org_name = org.name if org else ""
    from . import inbox as inbox_svc   # Defer the import to avoid the inbox/team dependency cycle.
    inbox_n = await inbox_svc.inbox_count(session, client)
    can_manage = await _can_manage(session, me)
    return {
        "assigned": bool(me and me.org_id),
        "canManage": can_manage,
        "orgName": org_name,
        "meName": (me.display_name or me.username) if me else "",
        "meId": me.id if me else None,
        "inboxCount": inbox_n,
    }


async def inbox_assignees(session: AsyncSession, me: models.User | None) -> list[dict]:
    """Only managers may select active assignees in their own department subtree."""
    if not (me and me.org_id and await _can_manage(session, me)):
        return []
    scope = await rbac.subtree_org_ids(session, me.org_id)
    has_box = select(models.Client.id).where(
        models.Client.user_ref == models.User.id,
        models.Client.auth_state == "active",
        models.Client.revoked_at.is_(None),
    ).exists()
    rows = (await session.execute(
        select(models.User.id, models.User.display_name, models.User.username, has_box).where(
            models.User.org_id.in_(scope or set()),
            models.User.is_active.is_(True),
        )
    )).all()
    members = [{"userId": uid, "name": display or username, "hasBox": bool(has_device)}
               for uid, display, username, has_device in rows]
    members.sort(key=lambda item: (item["userId"] != me.id, item["name"]))
    return members


async def _company_members(session: AsyncSession, me) -> list:
    """Return active coworkers for interpersonal handoffs and mentions, with self first."""
    if not (me and me.is_active):
        return []
    res = await session.execute(select(models.User).where(
        models.User.is_active.is_(True),
        models.User.org_id.is_not(None),
    ))
    members = list(res.scalars().all())
    members.sort(key=lambda u: (
        u.id != me.id, str(u.org_id or ""), u.display_name or u.username,
    ))
    return members


async def _move_task_to_user(session: AsyncSession, t, target_uid: str, members_u: list,
                             actor_name: str, note: str = "",
                             actor_user_id: str = "") -> dict:
    """Move a task to another user's client, recording history and notifying both sides. The caller
    validates authorization and scope.
    """
    from ..realtime import hub
    from .tasks import task_to_api_live

    from . import task_assignment_notifications
    target_box = await task_assignment.pick_device(
        session, target_uid, project_id=t.project_id)
    if target_box is None:
        return {"ok": False, "reason": "no_box"}
    new_owner = target_box.id
    old_owner = t.owner_client_id
    old_owner_user = t.owner_user_id
    if new_owner == old_owner and t.owner_user_id == target_uid:
        return {"ok": True, "task": await task_to_api_live(session, t)}
    _names = {u.id: (u.display_name or u.username) for u in members_u}
    to_name = _names.get(target_uid, "")
    moved = await session.execute(update(models.Task).where(
        models.Task.id == t.id, models.Task.owner_client_id == old_owner,
        models.Task.owner_user_id == t.owner_user_id
    ).values(owner_client_id=new_owner, owner_user_id=target_uid,
             assignee_user_id=target_uid).execution_options(synchronize_session=False))
    if not moved.rowcount:
        await session.rollback()
        return {"ok": False, "reason": "not_found"}
    from .cloud_sync_notifications import mark
    mark(session, t.id)
    await session.refresh(t)
    # The transfer note is part of the requirement context, not only an audit
    # event.  Persist it on the task before publishing the updated projection
    # so the new owner can see it in the detail panel and the execution prompt
    # (task-turn renders Task.note for both native and Runner dispatch).
    transfer_note = str(note or "").strip()
    if transfer_note:
        label = actor_name or "转交人"
        addition = "转交补充说明（" + label + "）：\n" + transfer_note
        existing_note = str(t.note or "").rstrip()
        t.note = (existing_note + "\n\n" + addition).strip() if existing_note else addition
        # Migrated or shared requirements expose a frozen public projection from
        # requirement_content rather than Task.note. Keep that projection in sync
        # without dropping the original note, so the recipient sees the same
        # supplement in the detail drawer.
        frozen = dict(getattr(t, "requirement_content", None) or {})
        if frozen:
            frozen_note = str(frozen.get("note") or "").rstrip()
            frozen["note"] = (frozen_note + "\n\n" + addition).strip() if frozen_note else addition
            t.requirement_content = frozen
    assignment_notice = await task_assignment_notifications.transition(
        session, t, actor_user_id, "reassign",
        {"from": actor_name, "to": to_name, "note": note}, actor_name)
    await session.commit()
    await session.refresh(t)
    previous_client = await session.get(models.Client, old_owner) if old_owner else None
    if previous_client and str(previous_client.user_ref or "") == str(old_owner_user or ""):
        await hub.publish(old_owner, {"type": "task.deleted", "id": t.id}, user_id=old_owner_user or "")
    # An AI-running task can transfer to a colleague. Include execution state in the first created event
    # so the recipient immediately sees that execution is still in progress.
    api = await task_to_api_live(session, t)
    from . import task_access
    await task_access.publish_task(session, t, "task.updated", api,
                                    arrival="assign", by=actor_name,
                                    notification_id=assignment_notice.id if assignment_notice else "")
    await task_assignment_notifications.publish(session, assignment_notice)
    return {"ok": True, "task": api}


async def handoff_my_task(session: AsyncSession, client: models.Client, tid: str,
                          target_uid: str, note: str = "") -> dict:
    """Allow users to transfer their own tasks to an eligible colleague without management
    permission.
    """
    me = await session.get(models.User, client.user_ref) if client.user_ref else None
    t = await session.get(models.Task, tid)
    from . import task_access
    if t is None or not task_access.is_owner(t, client):
        return {"ok": False, "reason": "not_found"}
    if t.status == "done":
        return {"ok": False, "reason": "already_done"}
    if me is None or not me.is_active:
        return {"ok": False, "reason": "no_user"}
    members_u = await _company_members(session, me)
    if target_uid not in {u.id for u in members_u} or target_uid == me.id:
        return {"ok": False, "reason": "target_out_of_scope"}
    who = me.display_name or me.username
    return await _move_task_to_user(session, t, target_uid, members_u, who, note, actor_user_id=me.id)


async def create_assigned_task(session: AsyncSession, client: models.Client,
                               data: dict) -> dict:
    """Create one task directly on a coworker's device.

    Every active employee may hand work to a coworker. taskId is a
    client-generated idempotency key, so retries never create duplicates.
    """
    from . import task_access
    from . import tasks as task_service

    me = await session.get(models.User, client.user_ref) if client.user_ref else None
    if me is None or not me.is_active:
        return {"ok": False, "reason": "no_user"}
    title = str(data.get("title") or "").strip()
    if not title:
        return {"ok": False, "reason": "no_title"}
    target_uid = str(data.get("assigneeUserId") or "").strip()
    members = await _company_members(session, me)
    target = next((row for row in members
                   if row.id == target_uid and row.id != me.id), None)
    if target is None:
        return {"ok": False, "reason": "target_out_of_scope"}
    sender_id, sender_client_id = me.id, client.id
    target_name = target.display_name or target.username

    task_id = str(data.get("taskId") or "").strip()
    if task_id and (len(task_id) > 36 or
                    any(not (char.isalnum() or char in "-_") for char in task_id)):
        return {"ok": False, "reason": "bad_task_id"}

    def same_request(row: models.Task | None) -> bool:
        return bool(row and row.origin == "dispatch" and
                    row.created_by == sender_id and
                    row.assignee_user_id == target_uid)

    existing = await session.get(models.Task, task_id) if task_id else None
    if existing is not None and not same_request(existing):
        return {"ok": False, "reason": "id_conflict"}

    reused = existing is not None
    if existing is None:
        box = await task_assignment.pick_device(
            session, target_uid, project_id=data.get("projectId"))
        if box is None:
            return {"ok": False, "reason": "no_box"}
        creator_name = me.display_name or me.username
        payload = dict(data or {})
        payload.pop("taskId", None)
        payload.update({
            "title": title,
            "status": payload.get("status") or "todo",
            "assigneeUserId": target_uid,
            "source": payload.get("source") or ("同事交办 · " + creator_name),
        })
        try:
            api = await task_service.create_task(
                session, box.id, payload, origin="dispatch",
                creator=(me.id, creator_name), task_id=task_id or None,
                arrival="assign", by=creator_name)
        except IntegrityError:
            await session.rollback()
            existing = await session.get(models.Task, task_id) if task_id else None
            if not same_request(existing):
                return {"ok": False, "reason": "id_conflict"}
            client = await session.get(models.Client, sender_client_id)
            reused = True
        else:
            existing = await session.get(models.Task, api["id"])

    base = task_to_api(existing)
    tracking = (await task_access.decorate_many(
        session, [existing], [base], client))[0]
    return {
        "ok": True,
        "task": tracking,
        "targetName": target_name,
        "reused": reused,
    }


async def my_teammates(session: AsyncSession, client: models.Client) -> dict:
    """Return colleague display and delivery-readiness metadata, excluding self and sensitive
    fields.
    """
    me = await session.get(models.User, client.user_ref) if client.user_ref else None
    if me is None or not me.is_active:
        return {"mates": [], "reason": "本 SoduWork 还没绑定用户，请让管理员分配归属"}
    members_u = await _company_members(session, me)
    unit_ids = {u.org_id for u in members_u if u.org_id}
    units = (await session.execute(select(models.OrgUnit).where(models.OrgUnit.id.in_(unit_ids)))).scalars().all() if unit_ids else []
    org_units = [{"id": row.id, "name": row.name, "parentId": row.parent_id or ""} for row in units]
    org_units.sort(key=lambda row: (row['name'], row['id']))
    ids = {u.id for u in members_u if u.id != me.id}
    if not ids:
        return {"mates": [], "orgUnits": org_units, "reason": "当前企业还没有其他已启用同事"}
    boxes = (await session.execute(
        select(models.Client).where(
            models.Client.user_ref.in_(ids),
            models.Client.auth_state == "active",
            models.Client.revoked_at.is_(None),
        ))).scalars().all()
    boxes_by_user = {}
    for box in boxes:
        boxes_by_user[box.user_ref] = boxes_by_user.get(box.user_ref, 0) + 1
    has_box = set(boxes_by_user)
    orgs = {}
    for u in members_u:
        if u.org_id and u.org_id not in orgs:
            o = await session.get(models.OrgUnit, u.org_id)
            orgs[u.org_id] = o.name if o else ""
    mates = [{"id": u.id, "name": u.display_name or u.username,
              "orgId": u.org_id or "", "org": orgs.get(u.org_id, ""), "hasBox": u.id in has_box,
              "canReceive": u.id in has_box, "deviceCount": boxes_by_user.get(u.id, 0)}
             for u in members_u if u.id != me.id]
    mates.sort(key=lambda m: (not m["canReceive"], m["org"] or "未分组",
                              m["name"] or "", m["id"]))
    return {"mates": mates, "orgUnits": org_units, "reason": "" if any(m["hasBox"] for m in mates) else "其他同事尚无可接收需求的 SoduWork"}


async def message_mate(session: AsyncSession, client: models.Client,
                       target_uid: str, text: str, payload: dict | None = None) -> dict:
    """Persist an @ teammate notification and its delivery/read state."""
    from . import mate_message_files, mate_messages

    me = await session.get(models.User, client.user_ref) if client.user_ref else None
    if me is None or not me.is_active:
        return {"ok": False, "reason": "no_user"}
    body = str(text or "").strip()[:500]
    if not body:
        return {"ok": False, "reason": "empty"}
    members_u = await _company_members(session, me)
    target = next((u for u in members_u if u.id == str(target_uid or "") and u.id != me.id), None)
    if target is None:
        return {"ok": False, "reason": "target_out_of_scope"}
    boxes = await task_assignment.active_devices(session, target.id)
    if not boxes:
        return {"ok": False, "reason": "no_box"}
    shared = await mate_message_files.save(session, client, me, target, payload or {}, body)
    row = await mate_messages.create(session, me, target, payload or {}, body, shared)
    who = me.display_name or me.username
    await session.commit()
    from .client_domain_events import account_changed
    for uid in {row.sender_id, row.recipient_id}:
        await account_changed(session, uid, "team-messages")
    public_website = mate_messages.public(row, me, target).get("website") or {}
    message = "\U0001f4ac %s\uff1a%s" % (who, body)
    for box in boxes:
        await mate_messages.publish_event(box.id, {"type": "notice", "text": message, "kind": "mate_message",
            "attachments": shared, "messageId": row.client_message_id,
            "serverMessageId": row.id, "senderId": me.id, "senderName": who,
            # Include recipient identity so account switches can discard delayed notices for another user.
            "recipientId": target.id, "recipientName": target.display_name or target.username,
            "website": public_website, "sentAt": row.created_at.timestamp() * 1000 if row.created_at else None}, user_id=target.id)
    from . import audit
    await audit.log(session, me, "team.message", "user", target.id,
                    target.display_name or target.username,
                    {"chars": len(body), "files": len(shared), "messageId": row.id})
    await mate_messages.publish_state(session, row, "mate_message_accepted", recipients=False)
    return {"ok": True, "delivered": bool(row.delivered_at), "messageId": row.id,
            "status": row.status, "targetName": target.display_name or target.username,
            "attachments": shared, "website": public_website}
