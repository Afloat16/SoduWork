"""Create a conversation directly on an authorized remote Runner."""
import json
import re
from datetime import datetime

from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
)
from sqlalchemy import and_, func, or_, select

from ..automation_models import ExecutionSession, WorkflowRun
from ..conversation_handoff_models import ConversationHandoff
from ..db import get_session
from ..deps import current_ai_client, current_client
from ..models import Task, TaskEvent
from ..repository_issue_models import RepositoryIssueLink
from ..schemas import _ms
from ..services import (
    ai_exec,
    conversation_content,
    conversation_handoffs,
    execution_sessions,
    issue_auto_dispatch,
    repository_issue_access,
    task_access,
)
from ..services import cloud_conversations as svc
from ..services import tasks as task_svc

router = APIRouter(prefix="/api/v1/cloud-conversations", tags=["cloud-conversations"])


@router.get("")
async def directory(
    client=Depends(current_ai_client), session=Depends(get_session),
    limit: int = Query(default=100, ge=1, le=100),
    cursor: str = Query(default="", max_length=500),
):
    """Return the account-scoped directory of cloud conversation projections.

    The directory is deliberately metadata-only.  Transcript and execution
    state remain behind the existing task session endpoints; a desktop client
    uses this response only to discover a remote conversation that was started
    on another device.
    """
    # This is a directory read, not a task-board read.  The previous
    # implementation materialized every visible task, calculated every task's
    # AI state and then filtered to cloud conversations.  That made opening a
    # desktop sidebar O(account task count) and returned an unbounded payload.
    # Query the account's cloud rows first and decorate only one page.
    # Unit tests and internal callers invoke the endpoint function directly,
    # so FastAPI's Query defaults may still be present instead of plain values.
    if not isinstance(limit, int):
        limit = 100
    if not isinstance(cursor, str):
        cursor = ""
    if not client.user_ref:
        return {"ok": True, "supportsHistoryHide": True, "chats": [], "hasMore": False, "nextCursor": ""}
    sort_at = func.coalesce(Task.updated_at, Task.created_at)
    condition = and_(
        Task.origin == "cloud-conversation",
        Task.owner_user_id == client.user_ref,
        ~select(ConversationHandoff.id).where(
            ConversationHandoff.task_id == Task.id,
            ConversationHandoff.owner_user_id == client.user_ref,
            ConversationHandoff.history_hidden.is_(True)).exists(),
    )
    if cursor:
        import base64
        try:
            padded = cursor + "=" * (-len(cursor) % 4)
            decoded = json.loads(base64.urlsafe_b64decode(padded.encode()).decode())
            cursor_at = datetime.fromisoformat(str(decoded["at"]))
            cursor_id = str(decoded["id"])
        except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=400, detail="invalid cloud conversation cursor") from exc
        condition = and_(condition, or_(
            sort_at < cursor_at,
            and_(sort_at == cursor_at, Task.id < cursor_id),
        ))
    cloud_rows = list((await session.execute(
        select(Task).where(condition)
        .order_by(sort_at.desc(), Task.id.desc())
        .limit(limit + 1)
    )).scalars().all())
    has_more = len(cloud_rows) > limit
    cloud_rows = cloud_rows[:limit]
    task_ids = [str(task.id) for task in cloud_rows]
    cloud_tasks = [task_svc.task_to_api(task) for task in cloud_rows]
    from ..services import conversation_review_projection
    await conversation_review_projection.decorate_many(session, cloud_rows, cloud_tasks)
    ai = await task_svc.ai_states(session, task_ids)
    for task in cloud_tasks:
        if task["id"] in ai:
            task["ai"] = ai[task["id"]]
    cloud_tasks = await task_access.decorate_many(session, cloud_rows, cloud_tasks, client)
    handoffs = {}
    if task_ids:
        handoff_rows = (await session.execute(
            select(ConversationHandoff).where(ConversationHandoff.task_id.in_(task_ids))
        )).scalars().all()
        handoffs = {str(row.task_id): row for row in handoff_rows}
    # A committed direct-cloud handoff stores its execution ref in the receipt.
    # Only legacy/in-flight rows need the event fallback, and that fallback is
    # also batched so a large account never causes one query per conversation.
    missing_ref_ids = [task_id for task_id in task_ids
                       if task_id in handoffs and not ((handoffs[task_id].receipt or {}).get("ref") or
                                                       (handoffs[task_id].receipt or {}).get("issueId"))]
    events = {}
    if missing_ref_ids:
        event_rows = (await session.execute(
            select(TaskEvent).where(TaskEvent.task_id.in_(missing_ref_ids),
                                    TaskEvent.kind.in_(ai_exec.KINDS_DISPATCH_STATE))
            .order_by(TaskEvent.at, TaskEvent.id)
        )).scalars().all()
        for row in event_rows:
            task_id = str(row.task_id)
            detail = dict(row.detail or {})
            if task_id not in events or detail.get("ref") or detail.get("issueId"):
                events[task_id] = row
    rows = []
    for task in cloud_tasks:
        handoff = handoffs.get(str(task["id"]))
        if (handoff is None or str(handoff.owner_user_id or "") != str(client.user_ref or "")
                or getattr(handoff, "history_hidden", False)):
            continue
        receipt = dict(handoff.receipt or {})
        source = dict(handoff.source or {})
        routing = dict(task.get("workRouting") or {})
        cloud = dict(routing.get("cloudConversation") or {})
        event = events.get(str(task["id"]))
        detail = dict(event.detail or {}) if event else {}
        ref = str(receipt.get("ref") or receipt.get("issueId") or
                  detail.get("ref") or detail.get("issueId") or "")
        target = conversation_handoffs.public_target(handoff)
        active = receipt.get("activeExecutionSelection") or {}
        session_id = str(source.get("sessionId") or cloud.get("sessionId") or
                         "cloud-task:" + str(task["id"]))
        ai = dict(task.get("ai") or {})
        state = str(ai.get("state") or receipt.get("state") or "queued")
        can_continue = handoff.phase == "committed" and not bool(task.get("archivedAt"))
        rows.append({
            "id": session_id,
            "sessionId": session_id,
            "taskId": str(task["id"]),
            "handoffId": str(getattr(handoff, "id", "") or ""),
            "transferId": str(handoff.transfer_id or ""),
            "ref": ref,
            "title": task["title"] if task.get("conversationReview") else conversation_content.CLOUD_TITLE,
            "titleFromContent": not bool(task.get("conversationReview")),
            "conversationReview": task.get("conversationReview"),
            "at": task.get("updatedAt") or task.get("created"),
            "state": state,
            "remoteState": state,
            "phase": str(handoff.phase or "committed"),
            "adapterId": str(active.get("agentId") or source.get("adapterId") or target.get("agentId") or "pi"),
            "model": str(active.get("modelName") or source.get("modelName") or target.get("model") or ""),
            **({"activeExecutionSelection": active} if active else {}),
            "target": target,
            "runnerKind": target.get("runnerKind") or "cloud",
            "ownerClientId": str(handoff.owner_client_id or ""),
            "createdBy": task.get("createdBy") or "",
            "cloud": True,
            "remoteProjection": True,
            # This directory contains direct cloud conversations.  The
            # explicit marker lets mobile skip the workflow restore probe;
            # workflow state is only requested for an actual workflow row.
            "workflow": False,
            "canContinue": can_continue,
            "canSend": can_continue,
            "readOnly": not can_continue,
            "locationMode": "remote",
            "location": target.get("runnerKind") or "cloud",
        })
    next_cursor = ""
    if has_more and cloud_rows and (getattr(cloud_rows[-1], "updated_at", None)
                                    or getattr(cloud_rows[-1], "created_at", None)):
        import base64
        stamp = getattr(cloud_rows[-1], "updated_at", None) or getattr(cloud_rows[-1], "created_at", None)
        payload = json.dumps({"at": stamp.isoformat(), "id": str(cloud_rows[-1].id)}, separators=(",", ":")).encode()
        next_cursor = base64.urlsafe_b64encode(payload).decode().rstrip("=")
    return {"ok": True, "supportsHistoryHide": True, "chats": rows,
            "hasMore": has_more, "nextCursor": next_cursor}


@router.post("/{task_id}/hide")
async def hide_history(
    task_id: str, ref: str = Body(..., embed=True, min_length=1, max_length=180, strict=True),
    client=Depends(current_client), session=Depends(get_session),
):
    """Remove a completed direct cloud conversation from this account's history."""
    from ..services import cloud_execution_sync
    return await cloud_execution_sync.hide_history(session, client, task_id, ref)


@router.get("/issue-executions")
async def issue_execution_directory(
    client=Depends(current_ai_client), session=Depends(get_session),
    limit: int = Query(default=100, ge=1, le=100),
):
    """Return device-owned, read-only history for actual automatic Issue workflows."""
    if not client.user_ref:
        return {"ok": True, "chats": []}

    execution = ExecutionSession
    stamp = func.coalesce(execution.last_event_at, execution.started_at, execution.created_at)
    rank = func.row_number().over(
        partition_by=Task.id,
        order_by=(func.coalesce(execution.started_at, execution.created_at).desc(),
                  execution.created_at.desc(), execution.id.desc()))
    run_user = WorkflowRun.context["issueDeliveryOwner"]["userId"].as_string()
    run_client = WorkflowRun.context["issueDeliveryOwner"]["clientId"].as_string()
    enrolled = select(TaskEvent.id).where(
        TaskEvent.task_id == Task.id, TaskEvent.kind == issue_auto_dispatch.ENROLLED_EVENT,
        TaskEvent.detail["catalogId"].as_string() == RepositoryIssueLink.catalog_id,
        TaskEvent.detail["projectId"].as_string() == Task.project_id,
        TaskEvent.detail["repoId"].as_string() == Task.repo_id,
        or_(and_(run_user == client.user_ref, run_client == client.id),
            # Earlier auto-runs retained only the verified import-time assignee.
            and_(run_user.is_(None), run_client.is_(None),
                 TaskEvent.detail["sourceAssigneeUserId"].as_string() == client.user_ref)),
    ).correlate(Task, RepositoryIssueLink, WorkflowRun).exists()
    latest = select(
        Task.id.label("task_id"), Task.title, Task.owner_client_id,
        WorkflowRun.id.label("run_id"), execution.ref, execution.runner_id,
        execution.runner_client_id, execution.host, execution.engine,
        execution.model, execution.state, stamp.label("at"), rank.label("rank"),
    ).join(RepositoryIssueLink, RepositoryIssueLink.task_id == Task.id
    ).join(WorkflowRun, and_(WorkflowRun.task_id == Task.id,
        WorkflowRun.id == Task.work_routing["issueDelivery"]["runId"].as_string())
    ).join(execution, and_(execution.task_id == Task.id, execution.workflow_run_id == WorkflowRun.id)
    ).where(
        task_access.owner_clause(client), Task.origin.in_(repository_issue_access.ISSUE_ORIGINS),
        Task.archived_at.is_(None), Task.status != "cancel",
        WorkflowRun.state.not_in(("canceled", "cancelled")), enrolled,
    ).subquery()
    rows = (await session.execute(select(latest).where(
        latest.c.rank == 1, latest.c.runner_client_id == client.id,
        latest.c.runner_id.not_in(("", "backend-local")), latest.c.ref != "",
    ).order_by(latest.c.at.desc(), latest.c.task_id.desc()).limit(limit))).all()
    chats = []
    for row in rows:
        # The writable routing field is a lookup hint, never authority to expose a run.
        if row.run_id != issue_auto_dispatch.execution_run_id(row.task_id):
            continue
        session_id = "task-execution:" + row.task_id
        state = execution_sessions.canonical_state(row.state, "queued")
        chats.append({
            "id": session_id, "sessionId": session_id, "taskId": row.task_id, "ref": row.ref,
            "title": row.title, "at": _ms(row.at), "state": state, "remoteState": state,
            "adapterId": row.engine, "model": row.model,
            "target": {"runnerId": row.runner_id, "runnerKind": "work-computer",
                       "runnerName": row.host, "agentId": row.engine},
            "ownerClientId": row.owner_client_id, "workflow": True, "issueExecution": True,
            "workflowRunId": row.run_id, "runnerId": row.runner_id,
            "canSend": False, "canContinue": False,
        })
    return {"ok": True, "chats": chats}


@router.post("/{request_id}")
async def create(request_id: str, options: str = Form(...),
                 files: list[UploadFile] = File(default=[]),
                 confirmation_generation: str | None = Form(default=None, pattern=r"^[a-f0-9]{32}$"),
                 client=Depends(current_ai_client), session=Depends(get_session)):
    if len(options) > 250000:
        raise HTTPException(413, "云端会话说明过长")
    try:
        raw = json.loads(options)
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, "云端会话选项必须是 JSON 对象") from exc
    return await svc.create(session, client, request_id, raw, files,
                            confirmation_generation=confirmation_generation)


@router.post("/{task_id}/branch")
async def branch(task_id: str, body: dict = Body(default_factory=dict),
                 client=Depends(current_ai_client), session=Depends(get_session)):
    """Continue a cloud conversation on another owned Runner as a new task.

    A Runner session is pinned to its original machine.  This endpoint makes
    that boundary explicit: it carries bounded, server-side transcript context
    into a new handoff after rechecking the current account's target roster.
    """
    task = await session.get(Task, task_id)
    if task is None or not await task_access.can_view(session, client, task):
        raise HTTPException(status_code=404, detail="conversation not found")
    if task.origin != "cloud-conversation":
        raise HTTPException(status_code=409, detail="only cloud conversations can be moved")
    from ..services import ai_exec, conversation_handoffs, execution_sessions
    handoff = await conversation_handoffs.dispatch_record(session, task_id)
    if (handoff is None or handoff.phase != "committed"
            or str(handoff.owner_user_id or "") != str(client.user_ref or "")):
        raise HTTPException(status_code=409, detail="conversation handoff is not owned by this account")
    target_runner_id = str(body.get("targetRunnerId") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9._:-]{1,80}", target_runner_id):
        raise HTTPException(status_code=422, detail="a target Runner is required")
    target_runner_kind = str(body.get("targetRunnerKind") or "").strip()
    request_id = str(body.get("requestId") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9._:-]{1,160}", request_id):
        raise HTTPException(status_code=422, detail="invalid branch request id")
    instruction = str(body.get("instruction") or "").strip()
    if not instruction or len(instruction) > 200_000 or "\0" in instruction:
        raise HTTPException(status_code=422, detail="instruction is required")
    requested_agent = str(body.get("agentId") or "").strip()
    requested_model = str(body.get("model") or "").strip()
    active = dict((handoff.receipt or {}).get("activeExecutionSelection") or {})
    agent_id = requested_agent or str(active.get("agentId") or handoff.options.get("agentId") or "")
    model = requested_model or str(active.get("modelName") or handoff.options.get("model") or "")
    current_choice = conversation_handoffs.public_target(handoff)
    provider = body.get("providerId", "")
    if "providerId" not in body and agent_id == current_choice.get("agentId") and model == current_choice.get("model"):
        provider = current_choice.get("providerId", "")
    if not agent_id:
        raise HTTPException(status_code=409, detail="current Agent is unavailable")
    if (handoff.options or {}).get("inputCount") or (handoff.options or {}).get("inputs"):
        raise HTTPException(status_code=409, detail="conversation attachments must be attached again on the new Runner")

    event = await ai_exec.last_dispatch_event(session, task_id)
    ref = str((event.detail if event else {}).get("ref") or (event.detail if event else {}).get("issueId") or "")
    cached = await execution_sessions.read_task(session, task_id, ref, 0, limit=1000) if ref else None
    items = list((cached or {}).get("items") or [])
    lines = []
    if task.note:
        lines.append("user: " + str(task.note)[:20_000])
    for item in items:
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        kind = str(item.get("kind") or "assistant")
        role = "user" if kind in {"user", "prompt", "input"} else "assistant"
        lines.append(role + ": " + text[:20_000])
    prefix = "Read-only context from the original cloud conversation:"
    selected, total = [], 0
    limit = max(0, min(150_000, 190_000 - len(instruction)))
    for line in reversed(lines):
        if total + len(line) + 2 > limit:
            break
        selected.append(line)
        total += len(line) + 2
    selected.reverse()
    context = "\n\n".join([prefix] + (["[older context omitted]"] if len(selected) < len(lines) else []) + selected)
    text = (context + "\n\nContinuation request:\n" + instruction).strip()
    if len(text) > 200_000:
        text = instruction
    receipt = await svc.create(session, client, request_id, {
        "sessionId": "cloud-" + request_id,
        "agentId": agent_id,
        "model": model,
        **({"providerId": provider} if provider else {}),
        "title": str((handoff.source or {}).get("title") or task.title or instruction[:80])[:200],
        "text": text,
        "userText": instruction,
        "requiredSkills": list(handoff.options.get("requiredSkills") or []),
        "targetRunnerId": target_runner_id,
        **({"targetRunnerKind": target_runner_kind} if target_runner_kind else {}),
    }, [])
    return {**receipt, "branch": {"sourceTaskId": task_id, "targetRunnerId": target_runner_id,
                                  **({"targetRunnerKind": target_runner_kind} if target_runner_kind else {})}}
