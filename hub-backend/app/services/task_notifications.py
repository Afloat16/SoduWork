"""Request-independent single-task notifications with leased, retryable delivery.

Task updates queue delivery metadata and project the current authorized task.
Completion jobs also retain the bounded receipt snapshot for the audit timeline.
Delivery is at least once; events retain the existing idempotent task IDs.
"""
import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, bindparam, delete, exists, or_, select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import aliased

from .. import models
from ..db import SessionLocal
from ..task_notification_models import RunnerNotificationOutbox

log = logging.getLogger("uvicorn.error")
LEASE_SECONDS = 120
DELIVERY_SECONDS = 60
_EXECUTION_EVENT = "execution.updated"
_EXECUTION_TASK_EVENT = "execution.task.updated"
_EXECUTION_EVENTS = (_EXECUTION_EVENT, _EXECUTION_TASK_EVENT)


def enqueue(session, task, event_type, **metadata):
    if metadata.get("closed"):
        from . import receipts
        transition = getattr(task, "_close_receipt", None)
        if transition:
            receipt_id, closed_at, marker, snapshot = transition
            metadata.update(receipt_id=receipt_id, closed_at=closed_at.isoformat(), instance_marker=marker)
        else:
            snapshot = receipts.completion_snapshot(task)
            metadata["closed_at"] = datetime.now(timezone.utc).isoformat()
        metadata["receipt_snapshot"] = snapshot
    metadata["memory_orgs"] = sorted({metadata.get("previous_org"),
                                      getattr(task, "shared_org_id", None)} - {None, ""})
    job = models.TaskNotificationOutbox(task_id=task.id, event_type=event_type,
                                         payload=metadata)
    session.add(job)
    return job


async def enqueue_execution(session, execution, sequence, *, task_changed):
    """Keep at most one pending job of each kind per execution.

    Replacing a pending sequence leaves its lease in place. A worker that
    finishes an older sequence releases the lease without deleting newer work.
    """
    row = RunnerNotificationOutbox
    insert = postgres_insert if session.get_bind().dialect.name == "postgresql" else sqlite_insert
    kinds = _EXECUTION_EVENTS if task_changed else (_EXECUTION_EVENT,)
    for kind in kinds:
        job_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"soduwork:runner:{kind}:{execution.id}"))
        stmt = insert(row).values(id=job_id, task_id=execution.task_id, event_type=kind,
                                  execution_id=execution.id, sequence=sequence)
        await session.execute(stmt.on_conflict_do_update(index_elements=[row.id], set_={"sequence": sequence}))


def _due(row, now):
    return (row.available_at <= now,
            or_(row.lease_until.is_(None), row.lease_until < now))


def _candidate_query(row):
    # Both workers poll even when idle. Reuse the query tree, binding the
    # same instant used by the lease CAS afresh on every poll.
    candidates = select(row.id).where(*_due(row, bindparam("claim_now")))
    if row is models.TaskNotificationOutbox:
        earlier = aliased(row)
        first_for_task = ~exists(select(earlier.id).where(earlier.task_id == row.task_id,
            or_(earlier.created_at < row.created_at,
                and_(earlier.created_at == row.created_at, earlier.id < row.id))))
        candidates = candidates.where(first_for_task)
    return candidates.order_by(row.created_at, row.id).limit(20)


_TASK_CANDIDATES = _candidate_query(models.TaskNotificationOutbox)
_EXECUTION_CANDIDATES = _candidate_query(RunnerNotificationOutbox)


async def claim(sessions=SessionLocal, *, execution=False):
    """CAS also protects against overlap during cluster leader failover."""
    row = RunnerNotificationOutbox if execution else models.TaskNotificationOutbox
    candidates = _EXECUTION_CANDIDATES if execution else _TASK_CANDIDATES
    now = datetime.now(timezone.utc)
    async with sessions() as session:
        ids = list(await session.scalars(candidates, params={"claim_now": now}))
        for job_id in ids:
            token = str(uuid.uuid4())
            result = await session.execute(update(row).where(row.id == job_id, *_due(row, now))
                .values(lease_token=token, lease_until=now + timedelta(seconds=LEASE_SECONDS),
                        attempts=row.attempts + 1).execution_options(synchronize_session=False))
            if result.rowcount:
                await session.commit()
                job = await session.get(row, job_id)
                metadata = ({"execution_id": job.execution_id, "sequence": job.sequence} if execution else dict(job.payload))
                if metadata.get("closed"):
                    # Existing queued jobs predate per-completion receipt IDs.
                    metadata.setdefault("closed_at", job.created_at.isoformat())
                return job.id, token, job.task_id, job.event_type, metadata, job.attempts
        await session.rollback()
    return None


async def deliver(job, sessions=SessionLocal):
    from . import task_access, tasks
    job_id, _, tid, event_type, metadata, _ = job
    if event_type in _EXECUTION_EVENTS:
        await _deliver_execution(tid, event_type, metadata["execution_id"], sessions)
        return
    async with sessions() as session:
        from . import org_memory
        for org_id in metadata.get("memory_orgs", []):
            await org_memory.refresh(session, org_id)
        await session.commit()
        task = await session.get(models.Task, tid)
        if event_type == "task.deleted":
            # A subsequently recreated task must not be removed by an old job.
            # Legacy device-only receipts cannot prove the original account.
            accounts = metadata.get("recipient_accounts", {})
            events = []
            if task is None:
                for recipient in metadata.get("recipients", []):
                    if isinstance(recipient, dict):
                        # The concurrent main line stored the same account
                        # evidence inline. Never infer it from a later login.
                        cid, account = recipient.get("device"), recipient.get("user")
                    else:
                        cid, account = recipient, accounts.get(recipient)
                    if isinstance(cid, str) and cid and isinstance(account, str):
                        events.append((cid, {"type": "task.deleted", "id": tid}, account))
        elif task is None:
            return  # A later delete job owns removal of the cached card.
        else:
            # Automation runs are ordinary conversations and must never fan
            # out task notifications, even for outbox rows created by the
            # pre-conversation implementation.
            # A normal requirement may link a follow-up schedule without being
            # a scheduler-generated run. Match the task-list origin boundary.
            if (str(getattr(task, "origin", "") or "") == "automation" or
                    str(getattr(task, "source", "") or "") == "定时派活"):
                return
            arrival = metadata.get("arrival", "")
            if metadata.get("assignee") != task.assignee_user_id:
                arrival = ""
            api = await tasks.task_to_api_live(session, task)
            events = await task_access.prepare_task_events(session, task, event_type, api,
                arrival=arrival, by=metadata.get("by", ""),
                notification_id=metadata.get("notification_id", ""))
            previous_org = metadata.get("previous_org")
            if previous_org and previous_org != task.shared_org_id:
                current = {c.id for c in await task_access.recipient_clients(session, task)}
                previous = await task_access.recipient_clients(session, task, shared_org_id=previous_org)
                events.extend((c.id, {"type": "task.deleted", "id": tid}, c.user_ref or "")
                              for c in previous if c.id not in current)
    # Return the connection to the pool before waiting on device transports.
    await task_access.publish_events(events, publish=publish_reliably)
    if metadata.get("review_request_id"):
        from ..automation_models import ApprovalRequest
        from . import code_delivery
        async with sessions() as session:
            task = await session.get(models.Task, tid)
            request = await session.get(ApprovalRequest, metadata["review_request_id"])
            # Delayed/retried notifications cannot invite acceptance of a gate
            # already decided, cancelled, or superseded by a later revision.
            if (task is not None and request is not None and request.task_id == tid
                    and request.action == "review" and request.status == "pending"
                    and not task.archived_at and not task.reviewed_at):
                await code_delivery.notify_reviewer(session, task, request.artifact_version_id,
                                                    "交付成果", publish=publish_reliably,
                                                    review_request_id=request.id)
    if metadata.get("notification_id"):
        from . import task_assignment_notifications
        async with sessions() as session:
            notice = await session.get(models.MateMessage, metadata["notification_id"])
            if notice is not None:
                await task_assignment_notifications.publish(session, notice)
    if metadata.get("closed"):
        from . import receipts
        async with sessions() as session:
            task = await session.get(models.Task, tid)
            if task is not None:
                closed_at = metadata.get("closed_at")
                await receipts.notify_on_close(session, task, metadata.get("closer"),
                    receipt_id=metadata.get("receipt_id", ""), previous_job_id=job_id,
                    snapshot=metadata.get("receipt_snapshot"), instance_marker=metadata.get("instance_marker"),
                    closed_at=datetime.fromisoformat(closed_at) if closed_at else None, raise_errors=True)


async def publish_reliably(device_id, event, *, user_id):
    from ..realtime import ensure_notice_event_id
    from . import task_access
    from .cluster_bus import bus
    event = ensure_notice_event_id(event)
    if bus.enabled:
        # The normal live broadcast is best effort. A durable job must retain
        # partial cross-node failures rather than acknowledging them as sent.
        await bus.broadcast({"kind": "publish", "device": device_id, "event": event,
                             "userId": user_id}, strict=True)
        await task_access.hub.publish(device_id, event, _local=True, user_id=user_id)
    else:
        await task_access.hub.publish(device_id, event, user_id=user_id)


async def _deliver_execution(task_id, event_type, execution_id, sessions):
    from ..automation_models import ExecutionSession
    from . import execution_sessions, task_access, tasks

    async with sessions() as session:
        task = await session.get(models.Task, task_id)
        execution = await session.get(ExecutionSession, execution_id)
        if task is None or execution is None or execution.task_id != task.id:
            return
        if event_type == _EXECUTION_EVENT:
            payload = {"type": "execution.updated", "taskId": task.id,
                       "session": execution_sessions.session_api(execution)}
            owner = await task_access.prepare_owner_event(session, task, payload)
            events = [owner] if owner is not None else []
            if execution_sessions.needs_terminal_settlement(execution):
                from ..api.runner_ws import _schedule_terminal_settlement
                _schedule_terminal_settlement(task.id, execution.ref)
        else:
            api = await tasks.task_to_api_live(session, task)
            events = await task_access.prepare_task_events(session, task, "task.updated", api)
    await task_access.publish_events(events, publish=publish_reliably)


async def run_once(sessions=SessionLocal, *, execution=False):
    job = await claim(sessions, execution=execution)
    if job is None:
        return False
    job_id, token, _, _, metadata, attempts = job
    row = RunnerNotificationOutbox if execution else models.TaskNotificationOutbox
    try:
        await asyncio.wait_for(deliver(job, sessions), DELIVERY_SECONDS)
    except asyncio.CancelledError:
        # Keep the lease: another worker can recover it after expiration.
        raise
    except Exception:
        log.exception("task notification delivery failed id=%s attempt=%s", job_id, attempts)
        async with sessions() as session:
            await session.execute(update(row).where(row.id == job_id, row.lease_token == token)
                .values(lease_token=None, lease_until=None,
                        available_at=datetime.now(timezone.utc) + timedelta(seconds=min(60, 2 ** min(attempts, 6)))))
            await session.commit()
    else:
        async with sessions() as session:
            leased = (row.id == job_id, row.lease_token == token)
            completed = delete(row).where(*leased)
            if execution:
                completed = completed.where(row.sequence == metadata["sequence"])
            result = await session.execute(completed)
            if execution and result.rowcount == 0:
                now = datetime.now(timezone.utc)
                await session.execute(update(row).where(*leased).values(
                    lease_token=None, lease_until=None, attempts=0, available_at=now, created_at=now))
            await session.commit()
    return True


async def loop(*, execution=False):
    while True:
        try:
            if await run_once(execution=execution):
                continue
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("task notification worker failed")
        await asyncio.sleep(0.5)


async def execution_loop():
    await loop(execution=True)
