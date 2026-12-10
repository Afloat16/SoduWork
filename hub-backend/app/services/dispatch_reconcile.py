"""Reconcile indeterminate direct-dispatch acknowledgements without duplicate work.

The dispatch RPC is an external side effect.  A timeout only means the Hub did not
receive the reply; it does not prove that the Runner did not start the Agent.  This
module turns that ambiguity into an operational state machine:

* a durable Runner run is authoritative success;
* an explicit negative from the same Runner process is authoritative non-start;
* offline, restarted or legacy Runners remain uncertain and are raised for attention.

No retry is issued here.  Retrying is safe only after a same-process negative has
released the task back to todo, or after a human has independently established that
the external side effect did not happen.
"""
from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from .. import automation_models as am
from .. import models
from ..db import SessionLocal
from . import (
    ai_exec,
    ai_remote,
    execution_sessions,
    notify,
    runner_access_policy,
    runner_hub,
    task_events,
    task_status,
)
from .task_access import publish_task

log = logging.getLogger("uvicorn.error")


def _setting(name: str, default: int, minimum: int) -> int:
    try:
        return max(minimum, int(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return default


PROBE_AFTER_SECONDS = _setting("DISPATCH_RECONCILE_PROBE_SECONDS", 15, 5)
ATTENTION_AFTER_SECONDS = _setting("DISPATCH_RECONCILE_ATTENTION_SECONDS", 300, 60)
SWEEP_SECONDS = _setting("DISPATCH_RECONCILE_INTERVAL_SECONDS", 20, 5)
BATCH_SIZE = _setting("DISPATCH_RECONCILE_BATCH_SIZE", 50, 1)


@dataclass(frozen=True)
class Candidate:
    task_id: str
    attempt_id: str
    expected_ref: str
    runner_id: str
    runner_boot_id: str
    host: str
    at: datetime
    detail: dict
    recorded_nonstart: bool = False


def _utc(value: datetime | None) -> datetime:
    if value is None:
        return datetime.now(timezone.utc)
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _iso(value: datetime) -> str:
    return _utc(value).isoformat().replace("+00:00", "Z")


def _stamp(value, fallback: datetime) -> datetime:
    value = str(value or "").strip()
    if value:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return _utc(parsed)
        except ValueError:
            pass
    return _utc(fallback)


def _first_uncertain(detail: dict, fallback: datetime) -> datetime:
    return _stamp(detail.get("dispatchIntentAt") or detail.get("firstUncertainAt"), fallback)


async def candidates(session: AsyncSession, *, now: datetime | None = None,
                     limit: int = BATCH_SIZE) -> list[Candidate]:
    """Return only the latest dispatch-state event for each active task."""
    from .batch_dispatch import member_admissions

    now = _utc(now)
    event = aliased(models.TaskEvent)
    newer = aliased(models.TaskEvent)
    newer_state = exists(select(newer.id).where(
        newer.task_id == event.task_id,
        newer.kind.in_(ai_exec.KINDS_DISPATCH_STATE),
        or_(newer.at > event.at,
            and_(newer.at == event.at, newer.id > event.id)),
    ))
    # Reconcile a confirmed legacy batch failure once without asking the Runner
    # again. Later edits to the shell supersede its old release decision.
    legacy_batch = and_(
        event.kind == ai_exec.EV_DISPATCH_FAILED, models.Task.status == "todo", models.Task.archived_at.is_(None),
        event.detail["attemptId"].as_string() == event.task_id,
        event.detail["confirmedNotStarted"].as_boolean().is_(True),
        event.detail["batchReleased"].as_boolean().is_not(True),
        member_admissions(event.task_id, event.task_id).exists(),
        ~exists(select(newer.id).where(newer.task_id == event.task_id,
            newer.kind == "task.execution_started", newer.at >= event.at)),
    )
    rows = list((await session.execute(
        select(event).join(models.Task, models.Task.id == event.task_id).where(
            or_(legacy_batch, event.kind == ai_exec.EV_DISPATCH_UNCERTAIN,
                and_(event.kind == ai_exec.EV_DISPATCH_STARTED,
                     or_(event.detail["awaitingDispatchReply"].as_boolean().is_(True),
                         and_(event.detail["recoverReceipt"].as_boolean().is_(True),
                              event.at <= now - timedelta(minutes=10))))),
            event.at <= now - timedelta(seconds=PROBE_AFTER_SECONDS),
            models.Task.status.in_(("todo", "doing")),
            ~newer_state,
        ).order_by(func.coalesce(event.detail["lastProbeAt"].as_string(), ""),
                   event.at, event.id).limit(max(1, int(limit)))
    )).scalars().all())
    out: list[Candidate] = []
    for row in rows:
        detail = dict(row.detail or {})
        out.append(Candidate(
            task_id=str(row.task_id or ""),
            attempt_id=str(detail.get("attemptId") or ""),
            expected_ref=str(detail.get("expectedRef") or ""),
            runner_id=str(detail.get("runnerId") or ""),
            runner_boot_id=str(detail.get("runnerBootId") or ""),
            host=str(detail.get("host") or ""),
            at=_utc(row.at),
            detail=detail,
            recorded_nonstart=row.kind == ai_exec.EV_DISPATCH_FAILED,
        ))
    return out


def admission_receipt(data: dict, ref: str) -> dict:
    """Read only the admission state carried by this exact dispatch receipt."""
    state = execution_sessions.canonical_state(data.get("state"))
    if (data.get("ref") != ref or data.get("admissionKey") != "dispatch:" + ref
            or state not in {"queued", "running", "done", "failed", "cancelled"}):
        return {}
    position = data.get("queuePosition")
    receipt = {"state": state, "queued": state == "queued", "admissionKey": data["admissionKey"],
               "queuePosition": max(0, position) if state == "queued" and type(position) is int else 0,
               "queueClass": str(data.get("queueClass") or "")[:24]}
    if data.get("turnCorrelationVersion") == 1:
        receipt["turnCorrelationVersion"] = 1
    if data.get("error") and state in {"failed", "cancelled"}:
        from .dispatch_attempts import public_error
        receipt["error"] = public_error(data["error"])
    return receipt


def _registration(runner):
    return (runner, *(str(getattr(runner, key, "") or "")
                      for key in ("boot_id", "client_id", "owner_user_id", "org_id")))


async def _probe_allowed(session, candidate, runner, *, lock=False):
    if lock:
        await runner_access_policy.acquire_runner_policy_lock(session, candidate.runner_id)
    task = await session.get(models.Task, candidate.task_id, populate_existing=True)
    node = await session.get(am.RunnerNode, candidate.runner_id, with_for_update=lock, populate_existing=True)
    if task is None or runner_access_policy.denial(node, runner, "job.has"):
        return False
    for field, attr in (("runnerClientId", "client_id"), ("runnerOrgId", "org_id"),
                        ("runnerOwnerUserId", "owner_user_id")):
        if field in candidate.detail and candidate.detail[field] != str(getattr(runner, attr, "") or ""):
            return False
    return await execution_sessions._allowed(session, runner, task, ref=candidate.expected_ref)


async def probe_result_current(session, candidate, result):
    """Recheck the responding connection and its current grant before recording its evidence."""
    runner = runner_hub.get(candidate.runner_id)
    if runner is None or result.get("_registration") != _registration(runner):
        return False
    allowed = await _probe_allowed(session, candidate, runner, lock=True)
    return allowed and runner_hub.get(candidate.runner_id) is runner and result["_registration"] == _registration(runner)


async def probe(candidate: Candidate) -> dict:
    """Ask the exact Runner for read-only evidence about one deterministic ref."""
    if candidate.recorded_nonstart:
        return {"state": "not-started", "observedBootId": candidate.detail.get("observedBootId")}
    if not candidate.runner_id or not candidate.expected_ref:
        return {"state": "ambiguous", "reason": "missing-route", "runnerOnline": False}
    runner = runner_hub.get(candidate.runner_id)
    if runner is None or not runner.alive():
        return {"state": "ambiguous", "reason": "offline", "runnerOnline": False}
    registration = _registration(runner)
    async with SessionLocal() as session:
        allowed = await _probe_allowed(session, candidate, runner)
    if not allowed or runner_hub.get(candidate.runner_id) is not runner or _registration(runner) != registration:
        return {"state": "ambiguous", "reason": "route-changed", "runnerOnline": True}
    result = await _probe_runner(candidate, runner)
    result["_registration"] = registration
    return result


async def _probe_runner(candidate, runner):
    current_boot = str(getattr(runner, "boot_id", "") or "")
    try:
        reply = await runner.call(
            "job.has", {"ref": candidate.expected_ref,
                        "admissionKey": "dispatch:" + candidate.expected_ref}, timeout=15)
    except Exception as error:  # noqa: BLE001 - a probe must never stop the sweep
        return {"state": "ambiguous", "reason": "probe-error",
                "runnerOnline": True, "error": type(error).__name__,
                "observedBootId": current_boot}
    if not reply.get("ok"):
        return {"state": "ambiguous", "reason": "probe-failed",
                "runnerOnline": True, "error": str(reply.get("error") or "")[:240],
                "observedBootId": current_boot}
    data = reply.get("data")
    if not isinstance(data, dict) or any(type(data[k]) is not bool for k in ("has", "persisted", "inflight")
                                         if k in data):
        return {"state": "ambiguous", "reason": "invalid-receipt", "runnerOnline": True}
    observed_boot = str(data.get("bootId") or current_boot)
    if current_boot and observed_boot != current_boot:
        return {"state": "ambiguous", "reason": "runner-restarted", "runnerOnline": True,
                "observedBootId": observed_boot}
    if ((data.get("ref") and data["ref"] != candidate.expected_ref)
            or (data.get("admissionKey") and data["admissionKey"] != "dispatch:" + candidate.expected_ref)):
        return {"state": "ambiguous", "reason": "receipt-mismatch", "runnerOnline": True,
                "observedBootId": observed_boot}
    persisted = bool(data.get("persisted"))
    inflight = bool(data.get("inflight"))
    has_run = bool(data.get("has"))
    # Legacy Runners only return {has}.  A positive answer remains authoritative.
    if persisted or (has_run and not inflight):
        return {"state": "confirmed", "runnerOnline": True,
                "receipt": admission_receipt(data, candidate.expected_ref),
                "observedBootId": observed_boot, "persisted": persisted}
    if inflight:
        keyed = (data.get("has") is True and data.get("ref") == candidate.expected_ref
                 and data.get("admissionKey") == "dispatch:" + candidate.expected_ref
                 and candidate.runner_boot_id and data.get("bootId") == current_boot == candidate.runner_boot_id)
        return {"state": "pending", "reason": "inflight", "runnerOnline": True,
                "keyedInflight": bool(keyed), "observedBootId": observed_boot}
    if candidate.detail.get("awaitingDispatchReply"):
        # This Hub may still be uploading inputs or have a dispatch RPC in flight.
        # A negative observation cannot release work that could arrive later.
        return {"state": "pending", "reason": "awaiting-dispatch-reply", "runnerOnline": True,
                "observedBootId": observed_boot}
    journal_protocol = "admit1" in getattr(runner, "caps", []) or "admissionDurable" in data
    durable_negative = (data.get("admissionDurable") is True
                        and data.get("admissionKey") == "dispatch:" + candidate.expected_ref
                        and data.get("persisted") is False and data.get("inflight") is False)
    if (data.get("has") is False and candidate.runner_boot_id
            and data.get("bootId") == current_boot == candidate.runner_boot_id
            and (not journal_protocol or durable_negative)):
        return {"state": "not-started", "runnerOnline": True,
                "admissionDurable": durable_negative,
                "observedBootId": observed_boot}
    if observed_boot == candidate.runner_boot_id:
        return {"state": "ambiguous", "reason": "unconfirmed-receipt", "runnerOnline": True,
                "observedBootId": observed_boot}
    return {"state": "ambiguous", "reason": "runner-restarted",
            "runnerOnline": True, "observedBootId": observed_boot}


async def _latest_state(session: AsyncSession, task_id: str):
    return (await session.execute(select(models.TaskEvent).where(
        models.TaskEvent.task_id == task_id,
        models.TaskEvent.kind.in_(ai_exec.KINDS_DISPATCH_STATE),
    ).order_by(models.TaskEvent.at.desc(), models.TaskEvent.id.desc()).limit(1)
    )).scalar_one_or_none()


def _same_attempt(event, candidate: Candidate) -> bool:
    if event is None:
        return False
    detail = dict(event.detail or {})
    return ((event.kind == ai_exec.EV_DISPATCH_UNCERTAIN or (
                event.kind == ai_exec.EV_DISPATCH_STARTED and
                bool(detail.get("awaitingDispatchReply") or detail.get("recoverReceipt"))))
            and detail.get("awaitingDispatchReply") == candidate.detail.get("awaitingDispatchReply")
            and str(detail.get("attemptId") or "") == candidate.attempt_id
            and str(detail.get("expectedRef") or "") == candidate.expected_ref)


async def _ack_overdue(session, task_id, detail, first_at, now, seconds):
    cutoff = now - timedelta(seconds=seconds)
    last_ack = _stamp(detail.get("lastRunnerReplyAt"), first_at)
    if last_ack > cutoff:
        return False
    # Queued heartbeats may arrive while the original dispatch RPC is still waiting.
    # The session holds the Hub's receipt time even if the Runner has since disconnected.
    from ..automation_models import ExecutionSession
    ref = detail.get("expectedRef") or ""
    receipt = select(ExecutionSession.metadata_).where(
        ExecutionSession.task_id == task_id, ExecutionSession.ref == ref,
        ExecutionSession.runner_id == detail.get("runnerId"), ExecutionSession.state == "queued")
    if "runnerClientId" in detail:
        receipt = receipt.where(ExecutionSession.runner_client_id == detail["runnerClientId"])
    meta = await session.scalar(receipt) or {}
    if meta.get("round", 1) == 1 and meta.get("admissionKey") in (None, "", "dispatch:" + ref):
        last_ack = max(last_ack, _stamp(meta.get("queueLeaseCheckedAt"), last_ack))
    return last_ack <= cutoff


async def status_for_uncertain(session: AsyncSession, task_id: str, *, now: datetime | None = None) -> dict:
    """Expose an overdue first ACK without fabricating a Runner execution session."""
    from .queued_dispatch_lease import LEASE_SECONDS
    latest = await _latest_state(session, task_id)
    if latest is None:
        return {}
    detail = latest.detail or {}
    if (latest.kind != ai_exec.EV_DISPATCH_UNCERTAIN and
            (latest.kind != ai_exec.EV_DISPATCH_STARTED or not detail.get("awaitingDispatchReply"))):
        return {}
    ref = detail.get("expectedRef")
    if not detail.get("runnerId") or not ref:
        return {}
    if not await _ack_overdue(session, task_id, detail, _first_uncertain(detail, latest.at), _utc(now), LEASE_SECONDS):
        return {"ref": ref}
    return {"ref": ref, "queueLeaseStatus": "unconfirmed", "queueLeaseReason": "no_runner_ack"}


def _runner_cli(detail: dict) -> str:
    requested = str(detail.get("requestedId") or "")
    if requested.startswith(ai_exec.REMOTE_PREFIX) and ":" in requested:
        return requested.rsplit(":", 1)[-1]
    return str(detail.get("assigneeCli") or "")


async def apply_probe(session: AsyncSession, candidate: Candidate, result: dict,
                      *, now: datetime | None = None) -> tuple[str, models.Task | None]:
    """Apply one probe under the task row lock; safe across multiple Hub instances."""
    now = _utc(now)
    if session.get_bind().dialect.name == "sqlite":
        # SQLite ignores FOR UPDATE. Reserve the write before checking the attempt.
        await session.execute(update(models.Task).where(models.Task.id == candidate.task_id)
                              .values(updated_at=models.Task.updated_at).execution_options(synchronize_session=False))
    task = (await session.execute(select(models.Task).where(
        models.Task.id == candidate.task_id).with_for_update())).scalar_one_or_none()
    if task is None or task.status not in {"todo", "doing"}:
        return "stale", task
    latest = await _latest_state(session, candidate.task_id)
    observed_boot = str(result.get("observedBootId") or "")
    state = str(result.get("state") or "ambiguous")
    if candidate.recorded_nonstart:
        if (state != "not-started" or latest is None or latest.kind != ai_exec.EV_DISPATCH_FAILED
                or latest.detail != candidate.detail or not latest.detail.get("confirmedNotStarted")
                or latest.detail.get("batchReleased") or task.id != candidate.attempt_id
                or task.status != "todo" or task.archived_at):
            return "stale", task
        changed = await session.scalar(select(models.TaskEvent.id).where(
            models.TaskEvent.task_id == task.id, models.TaskEvent.kind == "task.execution_started",
            models.TaskEvent.at >= latest.at).limit(1))
        if changed:
            return "stale", task
    else:
        if not _same_attempt(latest, candidate):
            return "stale", task
        if (state in {"confirmed", "not-started"} or result.get("keyedInflight")) and not await probe_result_current(
                session, candidate, result):
            return "stale", task
    detail = dict(latest.detail or {})

    if state == "confirmed":
        cli = _runner_cli(detail)
        healed = {
            **detail,
            "ref": candidate.expected_ref,
            "issueId": candidate.expected_ref,
            "provider": "runner",
            "runnerId": candidate.runner_id,
            "runnerBootId": observed_boot or candidate.runner_boot_id,
            "host": candidate.host,
            "assigneeId": detail.get("assigneeId") or detail.get("requestedId") or "",
            "assigneeCli": cli,
            "healedFrom": "runner-existence-probe",
            "summary": "执行机已确认收到需求，执行状态已自动接回",
            "retryable": False,
            "uncertain": False,
        }
        healed.pop("error", None)
        row = await execution_sessions.record_dispatch(session, task, {
            **healed, **(result.get("receipt") or {}), "agentCli": cli},
            desktop_conversation=True if detail.get("conversationTurn") else None)
        meta = row.metadata_ or {}
        healed.update(state=row.state, queued=row.state == "queued",
                      queuePosition=meta.get("queuePosition", 0), queueClass=meta.get("queueClass", ""))
        task_events.record(session, task.id, ai_exec.EV_DISPATCHED, healed, actor="SoduWork")
        if task.status == "todo":
            await task_status.mark(session, task, "doing", why="Runner 存在性探针接回")
        ai_remote.remember(candidate.expected_ref, candidate.runner_id)
        return "confirmed", task

    if state == "not-started":
        if detail.get("lastRunnerReplyAt") != candidate.detail.get("lastRunnerReplyAt"):
            return "stale", task
        from . import batch_dispatch
        is_batch = await batch_dispatch.release_unstarted(session, task, candidate.attempt_id)
        if candidate.recorded_nonstart and not is_batch:
            return "stale", task
        released = await task_status.mark(
            session, task, "cancel" if is_batch else "todo", why="Runner 明确确认未启动")
        summary = ("执行机已确认本次需求没有启动，需求已安全退回待办，可以重新安排执行"
                   if released else
                   "执行机已确认本次需求没有启动，但需求状态仍由工作流接管")
        if is_batch and released:
            summary = "执行机已确认本批次未启动，仍归属本批次的源任务已释放，可以重新派发"
        failed = {
            **detail,
            **({"batchReleased": True} if is_batch else {}),
            "phase": "confirmation",
            "phaseName": "确认执行机回执",
            "error": "执行机已明确确认本次需求没有启动",
            "summary": summary,
            "retryable": bool(released),
            "uncertain": False,
            "confirmedNotStarted": True,
            "runnerOnline": True,
            "observedBootId": observed_boot,
        }
        task_events.record(
            session, task.id, ai_exec.EV_DISPATCH_FAILED, failed, actor="SoduWork")
        return "released" if released else "attention", task

    first_at = _first_uncertain(detail, candidate.at)
    if result.get("keyedInflight"):
        detail["lastRunnerReplyAt"] = _iso(now)
    latest.detail = {**detail, "lastProbeAt": _iso(now)}
    if not detail.get("attentionRaised") and await _ack_overdue(
            session, task.id, detail, first_at, now, ATTENTION_AFTER_SECONDS):
        online = bool(result.get("runnerOnline"))
        reason = str(result.get("reason") or "")
        if reason == "offline":
            issue = "执行机当前离线"
        elif reason == "runner-restarted":
            issue = "执行机已经重启，旧进程回执无法再直接核实"
        elif reason == "inflight":
            issue = "执行机仍在准备工作目录或能力包"
        else:
            issue = "执行机暂时无法给出可靠回执"
        attention = {
            **detail,
            "summary": issue + "；为避免重复执行，SoduWork 没有自动重派",
            "nextAction": "请让原执行机恢复在线继续核对；确认需求未启动后再重新安排执行",
            "attentionRaised": True,
            "runnerOnline": online,
            "observedBootId": observed_boot,
            "probeReason": reason,
            "firstUncertainAt": _iso(first_at),
            "retryable": False,
            "uncertain": True,
        }
        task_events.record(
            session, task.id, ai_exec.EV_DISPATCH_UNCERTAIN, attention, actor="SoduWork")
        return "attention", task
    return "pending", task


async def _publish(session: AsyncSession, task: models.Task, action: str) -> None:
    from .tasks import task_to_api_live

    async def publish_update(row):
        try:
            await publish_task(session, row, "task.updated", await task_to_api_live(session, row))
        except Exception as error:  # noqa: BLE001
            log.warning("派活对账状态推送失败 task=%s error=%s", row.id[:8], type(error).__name__)

    if task.owner_client_id:
        await publish_update(task)
    if action == "released":
        if task.status == "cancel":
            sources = await session.scalars(select(models.Task).where(models.Task.id.in_(
                select(models.Milestone.src_task_id).where(models.Milestone.task_id == task.id)),
                models.Task.owner_client_id == task.owner_client_id,
                models.Task.owner_user_id == task.owner_user_id).order_by(models.Task.id))
            for source in sources:
                await publish_update(source)
        await notify.notify_task(
            session, task,
            ("执行机已确认本批次未启动，可以重新安排源任务。" if task.status == "cancel"
             else "执行机已确认需求没有启动，已安全退回待办，可以重新安排执行。"),
            extra={"kind": "dispatch-released"})
    elif action == "attention":
        await notify.notify_task(
            session, task,
            "执行机回执长时间未确认。为避免重复执行，SoduWork 没有自动重派；请检查原执行机。",
            extra={"kind": "dispatch-attention"})


async def reconcile_once(*, now: datetime | None = None,
                         limit: int = BATCH_SIZE) -> dict[str, int]:
    """Run one bounded sweep without keeping a database transaction across RPC."""
    async with SessionLocal() as session:
        pending = await candidates(session, now=now, limit=limit)
    counts = {"candidates": len(pending), "confirmed": 0, "released": 0,
              "attention": 0, "pending": 0, "stale": 0, "errors": 0}
    for candidate in pending:
        try:
            result = await probe(candidate)
            async with SessionLocal() as session:
                action, task = await apply_probe(session, candidate, result, now=now)
                if action in {"confirmed", "released", "attention"}:
                    await session.commit()
                    if task is not None:
                        await _publish(session, task, action)
                elif action == "pending":
                    await session.commit()
                else:
                    await session.rollback()
            counts[action] = counts.get(action, 0) + 1
        except asyncio.CancelledError:
            raise
        except Exception as error:  # noqa: BLE001 - one task must not stop the sweep
            counts["errors"] += 1
            log.warning("派活回执对账失败 task=%s error=%s",
                        candidate.task_id[:8], type(error).__name__)
    return counts


async def tick_loop() -> None:
    """Background loop shared by single- and multi-Hub deployments."""
    while True:
        try:
            result = await reconcile_once()
            changed = result["confirmed"] + result["released"] + result["attention"]
            if changed:
                log.info("派活回执对账：确认 %d，安全退回 %d，需关注 %d",
                         result["confirmed"], result["released"], result["attention"])
        except asyncio.CancelledError:
            raise
        except Exception as error:  # noqa: BLE001
            log.warning("派活回执对账循环异常: %s: %s", type(error).__name__, error)
        await asyncio.sleep(SWEEP_SECONDS)
