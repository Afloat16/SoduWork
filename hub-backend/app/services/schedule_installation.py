"""Reconcile explicitly uninstalled desktop schedules before a new worker opens its inbox."""
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import and_, case, func, literal, or_, select, update
from sqlalchemy.exc import DBAPIError

from .. import models
from ..automation_models import RunnerNode
from . import schedule_access, schedule_content, schedule_conversations, schedule_timing
from .schedule_run_contracts import RUN_ACTIVE


def local_plan(client):
    return and_(schedule_access.owner_clause(client), runs_on_desktop(client.id))


def runs_on_desktop(client_id):
    plan = models.AiSchedule
    # Older plans identify an embedded Runner without storing target_desktop_id.
    # An independent cloud Runner may have the same account or a similar name.
    prefix = literal("runner:") + RunnerNode.id + ":"
    embedded = select(RunnerNode.id).where(
        RunnerNode.client_id == client_id,
        func.substr(plan.assignee_id, 1, func.length(prefix)) == prefix,
    ).correlate_except(RunnerNode).exists()
    return or_(
        plan.target_desktop_id == client_id,
        and_(func.coalesce(plan.target_desktop_id, "") == "", or_(
            and_(plan.owner_client_id == client_id, plan.assignee_id.startswith("local:")),
            embedded,
        )),
    )


def run_predates_detection(run, detected_at):
    # Legacy receipts have no frozen activation. Their parent's original creation is
    # a safe lower bound; a later reactivation cannot authorize older receipts.
    plan = models.AiSchedule
    legacy_created_after = select(plan.id).where(
        plan.id == run.schedule_id, plan.owner_client_id == run.owner_client_id,
        plan.owner_user_id.is_not_distinct_from(run.owner_user_id),
        plan.created_at <= run.started_at, plan.created_at > detected_at,
    ).correlate_except(plan).exists()
    activation = run.plan_activation_at
    if isinstance(run, models.AiScheduleRun):
        return ~legacy_created_after if activation is None else detected_at >= activation
    return or_(activation <= detected_at, and_(activation.is_(None), ~legacy_created_after))


def retired_installation(run, *, desktop_id=None):
    marker = models.ScheduleInstallationReset
    if desktop_id is None:
        plan = models.AiSchedule
        destination = select(plan.id).where(
            plan.id == run.schedule_id, runs_on_desktop(marker.client_id),
        ).correlate(marker).exists()
    else:
        destination = marker.client_id == desktop_id
    return select(marker.installation_id).where(
        marker.user_id == run.owner_user_id, destination, run_predates_detection(run, marker.detected_at),
    ).exists()


async def reset(session, client, installation_id, reset_age_ms=None, latest_detection_ms=None):
    from ..api.desktop_capabilities import is_desktop, owner
    user_id = owner(client)
    if not is_desktop(client):
        raise HTTPException(403, "请在重新安装的桌面客户端确认本机计划")
    try:
        event_id = str(UUID(str(installation_id)))
    except ValueError as exc:
        raise HTTPException(400, "缺少有效的安装标识") from exc

    now = datetime.now(timezone.utc)
    # Interpret elapsed time on the Hub clock. Older clients have no detection timestamp.
    if reset_age_ms is None:
        detected_at = now
    elif type(reset_age_ms) is int and 0 <= reset_age_ms <= int(now.timestamp() * 1000):
        detected_at = now - timedelta(milliseconds=reset_age_ms)
    else:
        raise HTTPException(400, "安装检测时间无效")
    if latest_detection_ms is not None:
        if type(latest_detection_ms) is not int or not 0 <= latest_detection_ms <= 253402300799999:
            raise HTTPException(400, "安装检测时间无效")
        # The preceding authenticated Hub sample bounds the detection time even
        # when this confirmation spends a long time in transit or in the request queue.
        upper_bound = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=latest_detection_ms)
        detected_at = min(detected_at, upper_bound)
    if session.get_bind().dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    event = await session.execute(insert(models.ScheduleInstallationReset).values(
        client_id=client.id, user_id=user_id, installation_id=event_id, detected_at=detected_at, reconciled_at=now,
    ).on_conflict_do_nothing())
    if not event.rowcount:
        await session.commit()
        return {"ok": True, "paused": 0, "cancelled": 0}

    plan = models.AiSchedule
    previous_activation = func.coalesce(plan.activation_at, plan.created_at) <= detected_at
    eligible = select(plan.id).where(
        plan.enabled.is_(True), local_plan(client), previous_activation,
    ).order_by(plan.id).with_for_update()
    paused = await session.execute(update(plan).where(plan.id.in_(eligible)).values(
        enabled=False, retry_count=0, next_retry_at=None,
        once_fired=case((and_(plan.every == "once", plan.run_at <= now), True), else_=plan.once_fired),
    ).execution_options(synchronize_session=False))

    run = models.AiScheduleRun
    native = and_(schedule_conversations.execution_client() == client.id,
                  run.receipt["executionMode"].as_string() == schedule_conversations.PROTOCOL)
    # A timer can already hold its durable run identity while its native
    # envelope is still unpublished. Use only a matching frozen destination.
    unpublished = and_(
        run.state == "starting", func.coalesce(run.receipt["executionMode"].as_string(), "") == "",
        run.task_id == "", run.workflow_run_id == "",
        select(plan.id).where(
            plan.id == run.schedule_id, plan.owner_client_id == run.owner_client_id,
            plan.assignee_id == run.receipt["route"]["requested"]["assigneeId"].as_string(),
            local_plan(client),
        ).exists(),
    )
    # Claim performs a conditional update against the same state. A winning
    # worker keeps its lease and conversation even on SQLite without row locks.
    unclaimed = select(run.id).where(
        schedule_access.owner_clause(client, run),
        or_(native, unpublished),
        run_predates_detection(run, detected_at),
        run.trigger.in_(("timer", "retry")), func.coalesce(run.receipt["triggerOrigin"].as_string(), "") != "manual",
        run.state.in_(RUN_ACTIVE), func.coalesce(run.receipt["worker"].as_string(), "") == "",
        func.coalesce(run.receipt["leaseUntil"].as_float(), 0) == 0,
        func.coalesce(run.receipt["conversationId"].as_string(), "") == "",
    ).order_by(run.id).with_for_update(nowait=True).cte("unclaimed")
    # Expiry and acknowledgements can hold a run lock while acquiring its
    # plan. Never wait for such a lock while holding the plan lock here.
    try:
        cancelled = await session.execute(update(run).where(run.id.in_(select(unclaimed.c.id))).values(
            state="cancelled", finished_at=datetime.now(timezone.utc), error="原客户端已卸载，本次定时触发已取消",
        ).returning(run.schedule_id, run.receipt["conversationInput"]["planVersion"].as_string().label("version"),
                    run.owner_client_id, case((run.trigger == "timer",
                        run.receipt["timing"]["runAt"].as_string())).label("appointment"))
            .execution_options(synchronize_session=False))
        rows = cancelled.all()
        appointments = {(r.schedule_id, r.owner_client_id, r.appointment) for r in rows if r.appointment}
        if appointments:
            # A normal pause keeps its admitted appointment pending. Retire only
            # the date whose timer this reset actually withdrew.
            paused_once = select(plan).where(
                plan.id.in_({item[0] for item in appointments}), local_plan(client),
                plan.every == "once", plan.enabled.is_(False), plan.once_fired.is_(False),
                plan.run_at <= now, previous_activation,
            ).order_by(plan.id).with_for_update(nowait=True).execution_options(populate_existing=True)
            for item in await session.scalars(paused_once):
                if (item.id, item.owner_client_id, schedule_timing.iso(item.run_at)) in appointments:
                    item.once_fired = True
    except DBAPIError as exc:
        if getattr(exc.orig, "sqlstate", None) != "55P03":
            raise
        await session.rollback()
        raise HTTPException(409, "定时任务状态正在更新，请稍后重试") from exc
    for plan_id, version in sorted({(r.schedule_id, r.version) for r in rows if r.version}):
        await schedule_content.prune(session, plan_id, version)
    marker = models.ScheduleInstallationReset
    await session.execute(update(marker).where(
        marker.client_id == client.id, marker.user_id == user_id, marker.installation_id == event_id,
    ).values(reconciled_at=datetime.now(timezone.utc)))
    await session.commit()
    return {"ok": True, "paused": paused.rowcount, "cancelled": len(rows)}
