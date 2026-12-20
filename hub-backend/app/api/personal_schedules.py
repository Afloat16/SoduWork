"""Device-owned automation schedules and conversation handoff receipts."""
from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_session
from ..deps import current_client, identity_only
from ..models import Client
from ..pagination import PageQuery, list_result, select_rows
from ..services import schedule_access
from ..services.schedule_execution import pin_mobile_selection
from ..services.schedule_run_contracts import (
    MANUAL_REJECTED,
    MANUAL_UNCONFIRMED,
    find_manual_submission,
    manual_submission_key,
    manual_submission_receipt,
)
from .schedule_contract import schedule_payload

router = APIRouter()


def _my_sch_api(s, client_id="") -> dict:
    from .tasks import _iso_utc
    payload = schedule_payload(s, timestamp=_iso_utc)
    if client_id:
        payload["isOriginDevice"] = s.owner_client_id == client_id
    return payload


async def _my_sch(session: AsyncSession, sid: str, client: Client, *, lock: bool = False):
    from ..models import AiSchedule
    if lock:
        from ..services.schedule_timing import locked_schedule
        s = await locked_schedule(session, sid)
    else:
        s = await session.get(AiSchedule, sid)
    if s is None or not schedule_access.is_owner(s, client):
        raise HTTPException(status_code=404, detail="这条定时任务不在了")
    return s


@router.get("/schedules")
async def my_schedules(client: Client = Depends(current_client),
                       session: AsyncSession = Depends(get_session), window: PageQuery = None):
    from .tasks import _my_sch_api

    from sqlalchemy import select as _sel

    from ..models import AiSchedule
    query = _sel(AiSchedule).where(schedule_access.owner_clause(client)).order_by(AiSchedule.created_at, AiSchedule.id)
    rows, total = await select_rows(session, query, window)
    return list_result([_my_sch_api(s, client.id) for s in rows], total)


@router.get("/schedules/desktop-targets")
async def schedule_desktop_targets(client: Client = Depends(current_client), session: AsyncSession = Depends(get_session)):
    from sqlalchemy import select

    from ..agent_catalog import DISPATCH_AGENTS as AGENTS
    from ..automation_models import RunnerNode
    from ..services import runner_hub
    from .desktop_capabilities import is_desktop, owner
    uid = owner(client)
    targets = await session.execute(select(Client, RunnerNode).join(RunnerNode, RunnerNode.client_id == Client.id)
        .where(Client.user_ref == uid, Client.auth_state == "active", Client.id != client.id))
    items = []
    for target, node in targets:
        if (not is_desktop(target) or node.auth_state == "revoked" or
                node.management_state in {"retired", "pending_setup", "disabled"} or
                node.owner_user_id and node.owner_user_id != uid):
            continue
        runner = runner_hub.get(node.id)
        if (not runner or runner.client_id != target.id or not runner.ready or
                runner.dispatch_mode != "accepting" or "desktopCapabilities1" not in runner.caps or
                str(runner.owner_user_id or "") != str(node.owner_user_id or "")):
            continue
        for entry in runner.agents:
            agent = str(entry.get("key") or "")
            spec = AGENTS.get(agent)
            if spec and entry.get("auth") != "unauthed":
                items.append({"id": "runner:" + node.id + ":" + agent, "cli": agent,
                    "name": str(spec.get("displayName") or agent) + " · " + (target.name or runner.host),
                    "targetDesktopId": target.id, "clientId": target.id, "mode": "remote",
                    "modelPick": spec.get("modelMode") == "managed", "available": True})
    return {"items": items}


@router.get("/schedules/templates")
async def my_schedule_templates(client: Client = Depends(current_client),
                                session: AsyncSession = Depends(get_session)):
    """Return enabled organization templates for the client schedule picker."""
    from ..services import automation_templates
    return await automation_templates.enabled(session)


@router.post('/automation-conversations/inbox')
@identity_only
async def automation_conversation_inbox(client: Client = Depends(current_client),
                                         session: AsyncSession = Depends(get_session)):
    from ..services import schedule_conversations as conversations
    return {'items': await conversations.inbox(session, client)}


@router.post('/automation-conversations/installation-clock')
@identity_only
async def automation_installation_clock(client: Client = Depends(current_client)):
    from time import time_ns
    # Round up to keep this sample an upper bound at millisecond precision.
    return {"serverTimeMs": (time_ns() + 999_999) // 1_000_000}


@router.post('/automation-conversations/reset-installation')
async def reset_automation_installation(body: dict = Body(default_factory=dict),
                                        client: Client = Depends(current_client),
                                        session: AsyncSession = Depends(get_session)):
    from ..services.schedule_installation import reset
    return await reset(session, client, body.get("installationId"), body.get("resetAgeMs"),
                       body.get("latestDetectionMs"))


@router.post('/automation-conversations/{run_id}/claim')
async def claim_automation_conversation(run_id: str, body: dict = Body(default_factory=dict),
                                        client: Client = Depends(current_client),
                                        session: AsyncSession = Depends(get_session)):
    from ..services import schedule_conversations as conversations
    return await conversations.claim(session, client, run_id, str(body.get('instanceId') or ''),
                                     structured=body.get("planInputVersion") == 1)


@router.post('/automation-conversations/{run_id}/state')
async def acknowledge_automation_conversation(run_id: str, body: dict = Body(default_factory=dict),
                                              client: Client = Depends(current_client),
                                              session: AsyncSession = Depends(get_session)):
    from ..services import schedule_conversations as conversations
    return await conversations.acknowledge(session, client, run_id, body)


@router.post("/schedules/preflight")
async def preflight_my_schedule(body: dict = Body(default_factory=dict),
                                client: Client = Depends(current_client),
                                session: AsyncSession = Depends(get_session)):
    """Validate policy now and explain whether a capable Runner is online."""
    from .tasks import _my_sch

    from .schedule_contract import apply_schedule_update as _sch_apply
    from ..models import AiSchedule
    from ..services import schedules as sch

    candidate = AiSchedule(device_bound_runner=True)
    from ..services import schedule_requirement_source as requirement_source
    source_identity = requirement_source.request_identity(body, client)
    if source_identity:
        saved_draft = await requirement_source.replay(session, source_identity, client)
        if saved_draft is not None:
            return {"state": "ready", "message": "此草稿已保存，将恢复原创建结果", "checks": []}
        await requirement_source.snapshot(session, body["sourceRequirement"], client)
    owner_client_id, owner_user_id = client.id, client.user_ref
    schedule_id = str(body.get("scheduleId") or body.get("id") or "")
    if schedule_id:
        saved = await _my_sch(session, schedule_id, client)
        candidate = AiSchedule(**{column.key: getattr(saved, column.key) for column in AiSchedule.__table__.columns})
        owner_client_id, owner_user_id = saved.owner_client_id, saved.owner_user_id
    try:
        old_assignee = candidate.assignee_id
        _sch_apply(candidate, dict(body or {}))
        if schedule_id and candidate.assignee_id != old_assignee:
            if owner_client_id != client.id:
                raise ValueError("请在原设备上修改这条自动化的执行目标")
            candidate.device_bound_runner = True
        if not schedule_id or candidate.assignee_id != old_assignee:
            pin_mobile_selection(candidate, client)
        if source_identity:
            candidate.enabled = False
        # Preview the same execution identity that the saved plan will use.
        candidate.owner_client_id, candidate.owner_user_id = owner_client_id, owner_user_id
        result = await sch.preflight_execution(session, candidate)
        if candidate.every != "once":
            next_at = sch.next_run_instant(candidate)
            result = {**result, "nextRunAt": next_at.isoformat() if next_at else None,
                      "timeZone": sch.clean_time_zone(candidate.time_zone)}
        return result
    except (ValueError, HTTPException) as exc:
        if isinstance(exc, HTTPException) and exc.status_code != 400:
            raise
        mode = ("plugin" if str(candidate.plugin_binding_id or "") else
                "personal" if str(candidate.personal_plugin_key or "") else "direct")
        message = str(exc.detail if isinstance(exc, HTTPException) else exc)[:240]
        return {
            "state": "blocked", "mode": mode, "message": message,
            "checks": [{"key": "configuration", "state": "blocked",
                        "label": message}],
        }


@router.post("/schedules")
async def create_my_schedule(body: dict = Body(default_factory=dict),
                             client: Client = Depends(current_client),
                             session: AsyncSession = Depends(get_session)):
    from .tasks import _my_sch_api, _actor_user, _actor_label

    from .schedule_contract import apply_schedule_update as _sch_apply
    from ..models import AiSchedule
    from ..services import schedule_requirement_source as requirement_source
    from types import SimpleNamespace
    request_owner = SimpleNamespace(id=client.id, user_ref=client.user_ref)
    identity = requirement_source.request_identity(body, client)
    existing = await requirement_source.replay(session, identity, client)
    if existing is not None:
        return _my_sch_api(existing, request_owner.id)
    me = await _actor_user(session, client)
    s = AiSchedule(device_bound_runner=True, created_by=(str(me.id) if me else None),
                   created_by_name=_actor_label(me, client),
                   org_id=(me.org_id if me else None))
    from ..services.schedule_source_app import clean as clean_source_app
    try:
        s.source_app = clean_source_app(body.get("sourceApp"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _sch_apply(s, body)
    pin_mobile_selection(s, client)
    if identity:
        s.id = identity[0]
        s.source_requirement = {
            **await requirement_source.snapshot(session, body["sourceRequirement"], client, lock=True),
            "_requestHash": identity[1],
        }
        s.enabled = False
    s.owner_client_id = client.id          # Bind the schedule to the authenticated client, not a client supplied in the request.
    if not s.title:
        raise HTTPException(status_code=400, detail="请填任务标题")
    if not s.assignee_id:
        raise HTTPException(status_code=400, detail="请先选择执行底座")
    from ..services import schedules as sch
    try:
        await sch.validate_execution(session, s)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    blocker = sch.capability_save_blocker(s)
    if blocker:
        raise HTTPException(status_code=409, detail=blocker)
    session.add(s)
    try:
        await session.commit()
    except IntegrityError:
        if identity is None:
            raise
        await session.rollback()
        existing = await requirement_source.replay(session, identity, request_owner)
        if existing is None:
            raise
        return _my_sch_api(existing, request_owner.id)
    await session.refresh(s)
    return _my_sch_api(s, client.id)


@router.put("/schedules/{sid}")
async def update_my_schedule(sid: str, body: dict = Body(default_factory=dict),
                             client: Client = Depends(current_client),
                             session: AsyncSession = Depends(get_session)):
    from .tasks import _my_sch, _my_sch_api

    from .schedule_contract import apply_schedule_update as _sch_apply
    s = await _my_sch(session, sid, client, lock=True)
    body = dict(body)
    body.pop("ownerClientId", None)
    if set(body) == {"enabled"} and body["enabled"] is False:
        # Pausing cannot launch a run, even if the old target is no longer available.
        s.enabled = False
        await session.commit()
        await session.refresh(s)
        return _my_sch_api(s, client.id)
    if s.owner_client_id != client.id:
        raise HTTPException(409, "请在原设备上编辑、启用或运行这条自动化")
    old_assignee = s.assignee_id
    _sch_apply(s, body)
    if s.assignee_id != old_assignee:
        pin_mobile_selection(s, client)
        s.device_bound_runner = True
    from ..services import schedules as sch
    try:
        await sch.validate_execution(session, s)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    blocker = sch.capability_save_blocker(s)
    if blocker:
        raise HTTPException(status_code=409, detail=blocker)
    await session.commit()
    await session.refresh(s)
    return _my_sch_api(s, client.id)


@router.delete("/schedules/{sid}")
async def delete_my_schedule(sid: str, client: Client = Depends(current_client),
                             session: AsyncSession = Depends(get_session)):
    from .tasks import _my_sch

    s = await _my_sch(session, sid, client)
    from ..services.schedule_content import delete_plan
    await delete_plan(session, s)
    await session.commit()
    return {"ok": True}


@router.get("/schedules/{sid}/runs")
async def my_schedule_runs(sid: str, limit: int = 20,
                           client: Client = Depends(current_client),
                           session: AsyncSession = Depends(get_session)):
    """List the account's stored receipts for this schedule."""
    from ..services import schedules as sch
    from .tasks import _my_sch

    await _my_sch(session, sid, client)
    items = await sch.list_runs(session, sid,
                               owner_user_id=str(client.user_ref or ""), limit=limit, viewer_client_id=client.id)
    return {"items": items}


def _manual_key(client, sid, submission_id):
    try:
        return manual_submission_key(client, sid, submission_id)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _manual_error(submission_id, run_id, code, message):
    return HTTPException(status_code=502, detail={
        "code": code, "message": message, "submissionId": submission_id, "scheduleRunId": run_id})


@router.post("/schedules/{sid}/run")
async def run_my_schedule(sid: str, body: dict = Body(default_factory=dict),
                          client: Client = Depends(current_client),
                          session: AsyncSession = Depends(get_session)):
    """Start an immediate run and return its durable tracking record."""
    from .tasks import _my_sch

    from ..services import schedules as sch
    from ..services import schedule_conversations as conversations
    s = await _my_sch(session, sid, client, lock=True)
    origin_id = client.id
    instance_id = str(body.get("instanceId") or "").strip()[:80]
    submission_id = body.get("submissionId")
    key = _manual_key(client, sid, submission_id) if "submissionId" in body else ""
    if s.owner_client_id != client.id:
        raise HTTPException(409, "请在原设备上运行这条自动化")
    # Repeating a foreground request for another desktop must observe the same
    # occurrence even if the first response was lost. A new click has a new id.
    if not key and instance_id and s.target_desktop_id and s.target_desktop_id != client.id:
        import hashlib
        key = "manual-desktop:" + hashlib.sha256(
            "\0".join((str(client.user_ref), client.id, sid, instance_id)).encode()).hexdigest()
    out = await sch.execute_one(session, s, trigger="manual", idempotency_key=key, execution_instance=instance_id)
    if out.get("replayed") and "submissionId" in body:
        return {"submissionId": submission_id, **out}
    if not out.get("ok"):
        await session.commit()
        uncertain = out.get("code") == MANUAL_UNCONFIRMED
        if "submissionId" in body:
            raise _manual_error(submission_id, out.get("scheduleRunId"),
                                MANUAL_UNCONFIRMED if uncertain else MANUAL_REJECTED,
                                "执行结果待确认，请核对原运行记录" if uncertain else str(out.get("error") or "派发被拒绝")[:200])
        if uncertain:
            raise HTTPException(status_code=502, detail="执行结果待确认，请核对原运行记录")
        raise HTTPException(status_code=502, detail="没派出去：" + str(out.get("error"))[:200])
    if "submissionId" in body:
        # Persist the original envelope and worker reservation before delivering it.
        # Subsequent errors reading device-local content cannot revoke this admission.
        await session.commit()
        out.update(submissionId=submission_id, submissionState="accepted")
    # Immediate execution opens the ordinary chat directly in the desktop
    # client. Return the immutable conversation envelope created with this run
    # so the UI can open the selected base/model without waiting for a second
    # Runner inbox round-trip.
    from .. import models
    run = await session.get(models.AiScheduleRun, str(out.get("scheduleRunId") or ""))
    receipt = dict(run.receipt or {}) if run is not None else {}
    if receipt.get("targetClientId") and receipt["targetClientId"] != origin_id:
        out.update(onOtherDesktop=True, targetName=receipt.get("targetName", ""))
    is_local_conversation = bool(
        run is not None and
        receipt.get("executionMode") == conversations.PROTOCOL and
        (receipt.get("targetClientId") or run.owner_client_id) == origin_id)
    if instance_id and is_local_conversation and run is not None:
        # The immediate button owns the run before the background worker polls
        # the inbox. This makes the UI open the chat directly and prevents a
        # second client from consuming the same occurrence first.
        try:
            claimed = await conversations.claim(session, client, run.id, instance_id, structured=body.get("planInputVersion") == 1)
        except HTTPException as exc:
            if not key:
                raise
            await session.rollback()
            raise _manual_error(submission_id, out["scheduleRunId"], MANUAL_UNCONFIRMED,
                                "已保存运行记录，执行端领取结果待确认") from exc
        if claimed.get("ok"):
            receipt = dict(run.receipt or {})
            out["conversationInput"] = dict(claimed.get("input") or {})
            out["instanceId"] = instance_id
        elif claimed.get("busy"):
            out["busy"] = True
    await session.commit()
    # Only return the envelope to the client that successfully claimed this
    # occurrence.  A busy/terminal response must not let a second client open
    # and submit the same prompt concurrently.
    conversation_input = dict(out.get("conversationInput") or {})
    if not key and not instance_id and is_local_conversation:
        from ..services import schedule_content
        conversation_input = await schedule_content.load(session, client, run, receipt["conversationInput"],
                                                          structured=body.get("planInputVersion") == 1)
    return {"ok": True, **out, "conversationInput": conversation_input}


@router.get("/schedules/{sid}/manual-submissions/{submission_id}")
async def read_manual_submission(sid: str, submission_id: str, client: Client = Depends(current_client),
                                 session: AsyncSession = Depends(get_session)):
    """Read a receipt without creating, claiming, or resuming work."""
    await _my_sch(session, sid, client)
    key = _manual_key(client, sid, submission_id)
    run = await find_manual_submission(session, key)
    receipt = await manual_submission_receipt(session, run) if run is not None else {"submissionState": "absent"}
    return {"supported": True, "submissionId": submission_id, **receipt}


@router.post("/schedules/{sid}/manual-submissions/{submission_id}")
async def submit_manual_schedule(sid: str, submission_id: str, body: dict = Body(default_factory=dict),
                                 client: Client = Depends(current_client), session: AsyncSession = Depends(get_session)):
    """An older Hub must reject this URL rather than ignoring an unfamiliar request field."""
    if "submissionId" in body and body["submissionId"] != submission_id:
        raise HTTPException(status_code=422, detail="submissionId 与请求路径不一致")
    return await run_my_schedule(sid, {**body, "submissionId": submission_id}, client, session)
