"""Account-scoped cloud history and reconciliation from durable Hub records.

The directory cursor is a position within one scan, never a commit watermark.
Clients restart at the beginning after each scan, including after a crash. A
late commit behind the current position is therefore discovered next time.
"""
from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy import func, select

from .. import automation_models as am
from .. import models
from ..conversation_handoff_models import (
    ConversationHandoff,
    ConversationMessageReceipt,
)
from ..schemas import attachment_to_api
from ..timestamps import iso_utc
from . import ai_exec, conversation_handoffs, execution_sessions
from .auth_principals import active_user


async def _owned_task(session, client, row, *, user=None):
    if user is None:
        # Write/continuation callers retain the existing owner lookup. Directory
        # and detail pass their already-validated read identity explicitly.
        user = await conversation_handoffs.owner(session, client)
    task = await session.get(models.Task, row.task_id)
    if (not task or row.owner_user_id != user.id or
            task.owner_client_id != row.owner_client_id):
        raise HTTPException(404, "云端会话不存在或不属于当前账号")
    frozen_owner = str(task.owner_user_id or "")
    if not frozen_owner:
        # Legacy rows need both the durable handoff and its original device.
        # Never infer ownership from a new caller's device or request fields.
        original = await session.get(models.Client, row.owner_client_id)
        if (not original or original.user_ref != row.owner_user_id or
                task.created_by not in (None, "", row.owner_user_id)):
            raise HTTPException(404, "云端会话的原账号关联无法确认")
    elif frozen_owner != row.owner_user_id:
        raise HTTPException(404, "云端会话的账号关联不一致")
    return task


async def require_account_cloud_task(session, client, task_id, *, optional=False):
    """Authorize only a recorded cloud execution, without impersonating a device."""
    row = await conversation_handoffs.dispatch_record(session, task_id)
    if row is None:
        if optional:
            return None
        raise HTTPException(404, "云端会话不存在")
    task = await _owned_task(session, client, row)
    ref = str((row.receipt or {}).get("ref") or (row.receipt or {}).get("issueId") or "")
    if row.phase != "committed" or not ref:
        raise HTTPException(409, "请先确认会话已由当前账号的云端接管")
    event = await ai_exec.last_dispatch_event(session, task_id)
    dispatch = event.detail or {} if event else {}
    if str(dispatch.get("ref") or dispatch.get("issueId") or "") != ref:
        raise HTTPException(409, "云端执行关联已变化，请重新同步会话")
    expected = str(((row.options or {}).get("targetSnapshot") or {}).get("runnerId") or
                   (row.receipt or {}).get("runnerId") or "")
    execution = await _execution(session, row)
    actual = str(execution.runner_id if execution else dispatch.get("runnerId") or "")
    if not expected or actual != expected or (dispatch.get("runnerId") and dispatch["runnerId"] != expected):
        raise HTTPException(409, "云端执行机关联无法确认")
    return task


async def lock_history(session, client, handoff, ref):
    """Serialize hiding with dispatch and follow-up admission, including on SQLite."""
    await conversation_handoffs.lock_claim_task(session, handoff)
    task_id = handoff.task_id
    task = await session.get(models.Task, task_id, populate_existing=True)
    row = await conversation_handoffs.dispatch_record(session, task_id, lock=True)
    if not row or not task or row.owner_user_id != client.user_ref or task.origin != "cloud-conversation":
        raise HTTPException(404, "云端会话不存在或不属于当前账号")
    # A device may have switched accounts while waiting for the task lock.
    identity = await session.scalar(select(models.Client.id).join(
        models.User, models.User.id == models.Client.user_ref).where(
        models.Client.id == client.id, models.Client.user_ref == row.owner_user_id,
        models.Client.auth_state == "active", models.Client.revoked_at.is_(None), models.User.is_active.is_(True),
        models.User.account_deleted_at.is_(None)))
    if not identity:
        raise HTTPException(403, "账号状态已变化，请重新登录")
    await _owned_task(session, client, row)
    receipt = row.receipt or {}
    receipt_ref = receipt.get("ref") or receipt.get("issueId")
    if row.phase != "committed" or not ref or (receipt_ref and ref != receipt_ref):
        raise HTTPException(409, "云端执行已变化，请重新同步会话")
    return row


async def hide_history(session, client, task_id, ref):
    user = await active_user(session, client)
    row = await conversation_handoffs.dispatch_record(session, task_id)
    if not row or row.owner_user_id != user.id:
        raise HTTPException(404, "云端会话不存在或不属于当前账号")
    row = await lock_history(session, client, row, ref)
    result = {"ok": True, "taskId": task_id, "hidden": True}
    if (row.source or {}).get("entryKind") not in (None, "", "cloud"):
        raise HTTPException(409, "只可删除普通云端会话")
    if (row.options or {}).get("acceptance") is not None:
        raise HTTPException(409, "自动验收会话需要保留在原需求中")
    execution = am.ExecutionSession
    latest = await session.scalar(select(execution).where(execution.task_id == task_id)
        .order_by(func.coalesce(execution.started_at, execution.created_at).desc(),
                  execution.created_at.desc(), execution.id.desc())
        .limit(1).with_for_update().execution_options(populate_existing=True))
    if not latest or latest.ref != ref or latest.workflow_run_id or not execution_sessions.is_terminal(latest.state):
        raise HTTPException(409, "只可删除已结束的普通云端会话，请刷新执行状态")
    # Older direct conversations may lack dispatch events. Never accept a
    # different execution when any durable binding is still available.
    event = await ai_exec.last_dispatch_event(session, task_id)
    detail = (event.detail or {}) if event else {}
    event_ref = detail.get("ref") or detail.get("issueId")
    runners = {str(value) for value in (latest.runner_id, detail.get("runnerId"),
        (row.receipt or {}).get("runnerId"), ((row.options or {}).get("targetSnapshot") or {}).get("runnerId"))
        if value}
    if (event_ref and event_ref != ref) or len(runners) > 1:
        raise HTTPException(409, "云端执行关联已变化，请重新同步会话")
    if row.history_hidden:
        return result
    dispatch = await session.scalar(select(models.TaskEvent.kind).where(
        models.TaskEvent.task_id == task_id, models.TaskEvent.kind.in_(ai_exec.KINDS_DISPATCH_STATE))
        .order_by(models.TaskEvent.at.desc(), models.TaskEvent.id.desc()).limit(1))
    if dispatch in (ai_exec.EV_DISPATCH_STARTED, ai_exec.EV_DISPATCH_UNCERTAIN):
        raise HTTPException(409, "云端会话正在派发，请稍后重试")
    if await session.scalar(select(ConversationMessageReceipt.id).where(
            ConversationMessageReceipt.task_id == task_id,
            ConversationMessageReceipt.phase.in_(("queued", "sending", "uncertain"))).limit(1)):
        raise HTTPException(409, "云端会话还有待处理的消息")
    if await session.scalar(select(am.ApprovalRequest.id).where(
            am.ApprovalRequest.task_id == task_id, am.ApprovalRequest.status == "pending").limit(1)):
        raise HTTPException(409, "云端会话还有待处理的审批")
    # The ordinary handoff change notification wakes the account's other devices.
    row.history_hidden = True
    await session.commit()
    return result


async def _execution(session, row):
    ref = str((row.receipt or {}).get("ref") or (row.receipt or {}).get("issueId") or "")
    query = select(am.ExecutionSession).where(am.ExecutionSession.task_id == row.task_id)
    if ref:
        query = query.where(am.ExecutionSession.ref == ref)
    return await session.scalar(query.order_by(
        func.coalesce(am.ExecutionSession.started_at, am.ExecutionSession.created_at).desc(),
        am.ExecutionSession.created_at.desc(), am.ExecutionSession.id.desc()).limit(1))


def _public(row, task, execution):
    receipt = conversation_handoffs.public(row)
    state = execution_sessions.session_api(execution) if execution else None
    return {"id": row.id, "receipt": receipt,
            **({"hidden": True} if row.history_hidden and task.origin == "cloud-conversation" else {}),
            "title": receipt["source"]["title"], "titleFromContent": True,
            "createdAt": iso_utc(row.created_at) if row.created_at else "",
            "execution": state, "artifactUrl": task.artifact_url or ""}


async def directory(session, client, *, after="", limit=50, include_hidden=False):
    user = await active_user(session, client)
    count = min(100, max(1, int(limit)))
    query = (select(ConversationHandoff, models.Task)
        .join(models.Task, models.Task.id == ConversationHandoff.task_id)
        .where(ConversationHandoff.owner_user_id == user.id,
               ConversationHandoff.id > after))
    if not include_hidden:
        query = query.where((models.Task.origin != "cloud-conversation") |
                            ConversationHandoff.history_hidden.is_(False))
    rows = (await session.execute(query.order_by(ConversationHandoff.id).limit(count + 1))).all()
    page, more = rows[:count], len(rows) > count
    items = []
    for row, task in page:
        try:
            await _owned_task(session, client, row, user=user)
            items.append(_public(row, task, await _execution(session, row)))
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    return {"ok": True, "supportsHistoryHide": True, "mode": "reconcile", "items": items,
            "next": page[-1][0].id if more else "", "hasMore": more}


async def detail(session, client, handoff_id, *, ref="", since=0, limit=400):
    user = await active_user(session, client)
    row = await session.scalar(select(ConversationHandoff).where(
        ConversationHandoff.id == handoff_id,
        ConversationHandoff.owner_user_id == user.id))
    if row is None:
        raise HTTPException(404, "云端会话不存在或不属于当前账号")
    task = await _owned_task(session, client, row, user=user)
    execution = await _execution(session, row)
    # A client must not carry the previous execution's cursor into a new ref.
    current_ref = execution.ref if execution else ""
    if ref and ref != current_ref:
        raise HTTPException(409, "云端执行已变化，请重新同步会话")
    page = (await execution_sessions.read_task(session, task.id, current_ref, since,
                                               limit=limit, contiguous=True)
            if execution else None)
    attachments = (await session.scalars(select(models.Attachment).where(
        models.Attachment.task_id == task.id).order_by(models.Attachment.id))).all()
    approvals = (await session.scalars(select(am.ApprovalRequest).where(
        am.ApprovalRequest.task_id == task.id, am.ApprovalRequest.status == "pending")
        .order_by(am.ApprovalRequest.created_at, am.ApprovalRequest.id))).all()
    messages = (await session.scalars(select(ConversationMessageReceipt).where(
        ConversationMessageReceipt.task_id == task.id,
        ConversationMessageReceipt.phase.in_(("queued", "sending", "uncertain")))
        .order_by(ConversationMessageReceipt.created_at, ConversationMessageReceipt.id))).all()
    from .conversation_content import admission_receipt
    return {"ok": True, "supportsHistoryHide": True, "conversation": _public(row, task, execution),
            "page": page, "attachments": [attachment_to_api(item) for item in attachments],
            "messages": [{"id": item.id, "messageId": item.message_id, "phase": item.phase,
                "receipt": admission_receipt(item.receipt or {})}
                for item in messages],
            "approvals": [{"id": item.id, "taskId": task.id, "action": item.action,
                "status": item.status, "required": item.required_count,
                "createdAt": iso_utc(item.created_at) if item.created_at else ""}
                for item in approvals]}
