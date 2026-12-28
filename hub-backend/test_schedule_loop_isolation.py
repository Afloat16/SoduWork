"""The timer stays independent of delivery scans and individual bad plans."""
import asyncio
import importlib
import os
import tempfile
import threading
import unittest
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

os.environ.setdefault("AUTH_SECRET", "isolated-scheduler-loop-secret")
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from app import automation_models, config, db, models
from app.services import ai_exec, artifacts_sweep, code_delivery, schedules


class Context:
    def __init__(self, exits):
        self.exits = exits

    async def __aenter__(self):
        return object()

    async def __aexit__(self, kind, *_):
        self.exits.append(kind)


class ScheduleLoopTests(unittest.IsolatedAsyncioTestCase):
    async def test_timer_runs_while_delivery_fails_or_remains_busy(self):
        loop = importlib.import_module("app.services.schedule_loop")
        for state in ("failed", "busy", "artifacts_failed"):
            with self.subTest(state=state):
                started, fired, blocked = asyncio.Event(), asyncio.Event(), asyncio.Event()

                async def delivery(_session):
                    started.set()
                    if state == "failed":
                        raise RuntimeError("isolated delivery failure")
                    if state == "busy":
                        await blocked.wait()
                    return {}

                async def timer(_session, *, after_run_id):
                    fired.set()
                    return {"fired": 1, "nextRunId": ""}

                with patch.object(db, "SessionLocal", lambda: Context([])), \
                     patch.object(config, "get_settings", return_value=SimpleNamespace(delivery_sweep_seconds=120)), \
                     patch.object(code_delivery, "sweep", delivery), \
                     patch.object(artifacts_sweep, "sweep", AsyncMock(return_value={},
                         side_effect=RuntimeError("isolated artifact failure") if state == "artifacts_failed" else None)), \
                     patch.object(schedules, "tick", timer):
                    delivery_job = asyncio.create_task(code_delivery.sweep_loop())
                    timer_job = None
                    try:
                        await asyncio.wait_for(started.wait(), 1)
                        timer_job = asyncio.create_task(loop.tick_loop())
                        await asyncio.wait_for(fired.wait(), 1)
                    finally:
                        jobs = [job for job in (delivery_job, timer_job) if job is not None]
                        for job in jobs:
                            job.cancel()
                        await asyncio.gather(*jobs, return_exceptions=True)

    async def test_failed_timer_iteration_retries_and_shutdown_propagates(self):
        loop = importlib.import_module("app.services.schedule_loop")
        exits = []
        tick = AsyncMock(side_effect=[{"fired": 0, "nextRunId": "last-run"},
                                      RuntimeError("isolated timer error"), {"fired": 0, "nextRunId": ""}])
        sleep = AsyncMock(side_effect=[None, None, asyncio.CancelledError])
        with patch.object(db, "SessionLocal", lambda: Context(exits)), \
             patch.object(config, "get_settings", return_value=SimpleNamespace(delivery_sweep_seconds=120)), \
             patch.object(schedules, "tick", tick), patch.object(loop.asyncio, "sleep", sleep):
            with self.assertRaises(asyncio.CancelledError):
                await loop.tick_loop()
        self.assertEqual([call.kwargs["after_run_id"] for call in tick.await_args_list],
                         ["", "last-run", "last-run"])
        self.assertEqual(exits, [None, RuntimeError, None])

    async def test_shutdown_cancels_inflight_tick_and_closes_its_session(self):
        loop = importlib.import_module("app.services.schedule_loop")
        started, blocked = asyncio.Event(), asyncio.Event()
        exits = []

        async def tick(_session, *, after_run_id):
            started.set()
            await blocked.wait()

        with patch.object(db, "SessionLocal", lambda: Context(exits)), \
             patch.object(config, "get_settings", return_value=SimpleNamespace(delivery_sweep_seconds=120)), \
             patch.object(schedules, "tick", tick):
            job = asyncio.create_task(loop.tick_loop())
            try:
                await asyncio.wait_for(started.wait(), 1)
            finally:
                job.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await job
        self.assertEqual(exits, [asyncio.CancelledError])


class DeliverySweepTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addAsyncCleanup(engine.dispose)
        async with engine.begin() as connection:
            for table in (models.Task.__table__, models.TaskEvent.__table__):
                await connection.run_sync(table.create)
        self.session = async_sessionmaker(engine, expire_on_commit=False)()
        self.addAsyncCleanup(self.session.close)
        self.session.add_all([models.Task(id="manual"), models.Task(id="active", status="doing"),
                              models.Task(id="closed", status="done")])
        self.session.add(models.TaskEvent(task_id="closed", kind="ai.dispatched",
                                          detail={"ref": "closed"}))
        await self.session.commit()

    async def test_no_cli_or_provider_lookup_for_tasks_without_live_dispatch(self):
        with patch.object(ai_exec, "load", AsyncMock(return_value={})) as load, \
             patch.object(ai_exec, "configured", return_value=False):
            for service in (code_delivery, artifacts_sweep):
                self.assertEqual((await service.sweep(self.session))["checked"], 0)
            load.assert_not_awaited()

    async def test_cli_probe_does_not_block_timer_and_only_latest_dispatch_is_polled(self):
        now = datetime.now(timezone.utc)
        self.session.add_all([
            models.TaskEvent(task_id="active", kind="ai.dispatched", detail={"ref": "old"},
                             at=now - timedelta(seconds=1)),
            models.TaskEvent(task_id="active", kind="multica.dispatched", detail={"issueId": "latest"},
                             at=now),
            models.TaskEvent(task_id="active", kind="comment", at=now + timedelta(seconds=1))])
        await self.session.commit()
        loop = asyncio.get_running_loop()

        def check_runtime(ctx):
            tick = threading.Event()
            loop.call_soon_threadsafe(tick.set)
            self.assertTrue(tick.wait(1), "runtime check blocked the Hub event loop")
            return True

        with patch.object(ai_exec, "load", AsyncMock(return_value={"name": "local"})), \
             patch.object(ai_exec, "configured", side_effect=check_runtime), \
             patch.object(ai_exec, "runner_info_sync", return_value={"done": False}) as poll, \
             patch.object(code_delivery, "repo_for", AsyncMock(return_value=object())), \
             patch.object(code_delivery, "managed_by_active_workflow", AsyncMock(return_value=False)), \
             patch.object(code_delivery, "read_state", AsyncMock(return_value={"stage": "", "conflict": False})):
            for service in (code_delivery, artifacts_sweep):
                await service.sweep(self.session)
                poll.assert_called_once_with({"name": "local"}, "latest")
                poll.reset_mock()


class ScheduleTickIsolationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="schedule-loop-isolation-")
        self.addCleanup(self.temp.cleanup)
        filename = (Path(self.temp.name) / "schedules.db").as_posix()
        self.engine = create_async_engine("sqlite+aiosqlite:///" + filename)
        self.addAsyncCleanup(self.engine.dispose)
        async with self.engine.begin() as connection:
            for table in (models.Client.__table__, models.AiSchedule.__table__,
                          models.AiScheduleRun.__table__, automation_models.ResourceLease.__table__):
                await connection.run_sync(table.create)
        self.factory = async_sessionmaker(self.engine, expire_on_commit=False)
        self.session = self.factory()
        self.addAsyncCleanup(self.session.close)
        now = datetime.now(timezone.utc)
        self.session.add(models.Client(id="device"))
        self.good = models.AiSchedule(id="good", title="valid appointment", owner_client_id="device",
            assignee_id="local:pi", every="once", run_at=now-timedelta(seconds=5),
            enabled=True, created_at=now-timedelta(days=1), retry_limit=0)
        self.bad = models.AiSchedule(id="bad", title="legacy invalid zone", owner_client_id="device",
            assignee_id="local:pi", every="daily", time_zone="/invalid-zone",
            enabled=True, created_at=now-timedelta(days=1), retry_limit=0)
        self.session.add_all([self.bad, self.good])
        await self.session.commit()

    async def test_bad_timing_cannot_block_next_plan_or_duplicate_its_receipt(self):
        with patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as dispatch, \
             patch.object(schedules, "_notify_failure", AsyncMock()):
            first = await schedules.tick(self.session)
            second = await schedules.tick(self.session)
        self.assertEqual(first["fired"], 1)
        self.assertEqual(second["fired"], 0)
        self.assertEqual(dispatch.await_count, 1)
        await self.session.refresh(self.bad)
        self.assertTrue(self.bad.last_error)
        runs = list((await self.session.execute(select(models.AiScheduleRun))).scalars())
        self.assertEqual([(run.schedule_id, run.trigger) for run in runs], [("good", "timer")])

    async def test_missed_slots_are_audited_once_then_current_slot_dispatches(self):
        self.good.enabled = False
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        self.bad.time_zone = "UTC"
        self.bad.at_hour, self.bad.at_minute = now.hour, now.minute
        self.bad.last_run_at = now - timedelta(days=3)
        await self.session.commit()
        with patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as dispatch, \
                patch.object(schedules, "_notify_failure", AsyncMock()) as notify:
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
            dispatch.assert_awaited_once()
            notify.assert_not_awaited()
        rows = await schedules.list_runs(self.session, "bad")
        self.assertEqual(len(rows), 3)
        skipped = [r for r in rows if r["state"] == "skipped"]
        self.assertEqual([r["receipt"]["scheduledAt"] for r in skipped],
                         [(now - timedelta(days=d)).isoformat() for d in (1, 2)])
        for row in skipped:
            self.assertEqual(row["receipt"]["skipReason"], "AUTOMATION_WINDOW_MISSED")
            self.assertFalse(row["error"] or row["conversationId"])

    async def test_offline_does_not_notify_retry_or_replay(self):
        self.good.enabled = False
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        self.bad.time_zone = "UTC"
        self.bad.at_hour, self.bad.at_minute = now.hour, now.minute
        self.bad.last_run_at = now - timedelta(days=1)
        self.bad.retry_limit = 2
        await self.session.commit()
        offline = {"ok": False, "code": "AUTOMATION_TARGET_OFFLINE"}
        with patch.object(schedules, "run_one", AsyncMock(return_value=offline)) as dispatch, \
                patch.object(schedules, "_notify_failure", AsyncMock()) as notify:
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
            dispatch.return_value = {"ok": True}
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
            dispatch.assert_awaited_once()
            notify.assert_not_awaited()
        rows = await schedules.list_runs(self.session, "bad")
        self.assertEqual([r["state"] for r in rows], ["skipped"])
        self.assertEqual(rows[0]["receipt"]["scheduledAt"], now.isoformat())
        self.assertFalse(self.bad.last_error or self.bad.next_retry_at or self.bad.retry_count)
        self.assertTrue(self.bad.enabled)
        self.assertFalse(schedules.due(self.bad, now + timedelta(hours=1)))
        self.assertTrue(schedules.due(self.bad, now + timedelta(days=1)))

    async def test_missing_target_skips_once_while_manual_failure_remains_visible(self):
        self.bad.enabled = False
        self.good.owner_client_id = "missing"
        await self.session.commit()
        with patch.object(schedules, "_notify_failure", AsyncMock()) as notify:
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
            notify.assert_not_awaited()
        self.assertFalse(self.good.enabled)
        self.assertTrue(self.good.once_fired)
        rows = await schedules.list_runs(self.session, "good")
        self.assertEqual(rows[0]["receipt"]["skipReason"], "AUTOMATION_TARGET_MISSING")
        self.assertEqual(rows[0]["state"], "skipped")
        result = await schedules.execute_one(self.session, self.good, trigger="manual")
        self.assertEqual(result["scheduleRunState"], "failed")

    async def test_expired_retry_never_dispatches_and_extending_dates_restores_timer(self):
        from app.api.schedule_contract import apply_schedule_update
        now = datetime.now(timezone.utc)
        self.good.enabled = False
        self.bad.time_zone = "UTC"
        self.bad.at_hour = self.bad.at_minute = 0
        self.bad.end_date = (now - timedelta(days=1)).date().isoformat()
        self.bad.next_retry_at = now - timedelta(seconds=30)
        self.bad.retry_count = 1
        await self.session.commit()
        with patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as dispatch:
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
            dispatch.assert_not_awaited()
        self.assertTrue(self.bad.enabled, "expiration retains the plan for later editing")
        self.assertEqual(list((await self.session.execute(select(models.AiScheduleRun))).scalars()), [])
        apply_schedule_update(self.bad, {"endDate": (now + timedelta(days=2)).date().isoformat()})
        self.assertIsNone(self.bad.next_retry_at, "extension must not revive an old retry")
        self.bad.at_hour, self.bad.at_minute = now.hour, now.minute
        self.bad.last_run_at = now - timedelta(days=1)
        await self.session.commit()
        with patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as dispatch:
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
            dispatch.assert_awaited_once()

    async def test_one_lease_error_keeps_appointment_pending_and_allows_other_plans(self):
        self.bad.every, self.bad.run_at = "once", self.good.run_at
        self.bad.time_zone = "UTC"
        await self.session.commit()
        original = schedules.resource_leases.acquire

        async def acquire(session, kind, key, **options):
            if options.get("detail", {}).get("scheduleId") == "bad":
                raise RuntimeError("isolated lease acquisition failure")
            return await original(session, kind, key, **options)

        with patch.object(schedules.resource_leases, "acquire", acquire), \
             patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as dispatch, \
             patch.object(schedules, "_notify_failure", AsyncMock()):
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
        self.assertEqual(dispatch.await_count, 1)
        await self.session.refresh(self.bad)
        self.assertFalse(self.bad.once_fired)
        self.assertIsNone(self.bad.last_run_at)
        self.assertIn("lease acquisition", self.bad.last_error)
        with patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as recovery:
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        self.assertEqual(recovery.await_count, 1)

    async def test_receipt_reconciliation_failure_does_not_stop_due_dispatch(self):
        self.bad.enabled = False
        await self.session.commit()
        with patch.object(schedules, "reconcile_runs", AsyncMock(side_effect=RuntimeError("isolated receipt failure"))), \
             patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as dispatch:
            result = await schedules.tick(self.session, after_run_id="last-committed-run")
        self.assertEqual(result["fired"], 1)
        self.assertEqual(result["nextRunId"], "last-committed-run")
        self.assertEqual(dispatch.await_count, 1)

    async def _periodic_pre_dispatch_failure(self, every, failure, retry=False):
        current = datetime.now(timezone.utc)
        original_clock = current - timedelta(minutes=5)
        original_retry = datetime.now(timezone.utc) - timedelta(seconds=30) if retry else None
        self.bad.every, self.bad.time_zone = every, "UTC"
        self.bad.at_hour, self.bad.at_minute, self.bad.weekday = current.hour, current.minute, current.isoweekday()
        self.bad.last_run_at, self.bad.retry_limit = original_clock, 2
        self.bad.next_retry_at, self.bad.retry_count = original_retry, 1 if retry else 0
        self.bad.plugin_binding_id = "isolated-plugin-binding"
        await self.session.commit()
        original_identity = schedules.trigger_identity(self.bad, "retry" if retry else "timer")
        self.assertTrue(schedules.due(self.bad))
        original_acquire, original_claim = schedules.resource_leases.acquire, schedules.claim_run
        original_refresh = self.session.refresh
        refresh_failed = False

        async def acquire(session, kind, key, **options):
            if options.get("detail", {}).get("scheduleId") == "bad":
                raise RuntimeError("isolated pre-dispatch lease failure")
            return await original_acquire(session, kind, key, **options)

        async def claim(session, schedule, *args, **options):
            if schedule.id == "bad":
                raise RuntimeError("isolated pre-claim failure")
            return await original_claim(session, schedule, *args, **options)

        async def refresh(instance, *args, **options):
            nonlocal refresh_failed
            if instance is self.bad and not refresh_failed:
                refresh_failed = True
                raise RuntimeError("isolated post-lease refresh failure")
            return await original_refresh(instance, *args, **options)

        with ExitStack() as stack:
            stack.enter_context(patch.object(schedules, "_notify_failure", AsyncMock()))
            dispatch = stack.enter_context(patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})))
            if failure == "lease":
                stack.enter_context(patch.object(schedules.resource_leases, "acquire", acquire))
            elif failure == "claim":
                stack.enter_context(patch.object(schedules, "claim_run", claim))
            else:
                stack.enter_context(patch.object(self.session, "refresh", refresh))
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
        self.assertEqual(dispatch.await_count, 1, "the other owner's appointment still dispatches")
        await self.session.refresh(self.bad)
        self.assertEqual(schedules._utc(self.bad.last_run_at), original_clock)
        self.assertEqual(schedules._utc(self.bad.next_retry_at) if self.bad.next_retry_at else None, original_retry)
        self.assertEqual(self.bad.retry_count, 1 if retry else 0)
        self.assertTrue(self.bad.last_error)
        self.assertTrue(schedules.due(self.bad), "unclaimed timer occurrences must remain due")
        self.assertEqual(schedules.trigger_identity(self.bad, "retry" if retry else "timer"), original_identity)
        with patch.object(schedules, "run_one", AsyncMock(return_value={"ok": True})) as recovered:
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        self.assertEqual(recovered.await_count, 1)
        runs = list((await self.session.execute(select(models.AiScheduleRun).where(
            models.AiScheduleRun.schedule_id == "bad"))).scalars())
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0].idempotency_key, original_identity)

    async def test_daily_lease_failure_preserves_occurrence_for_recovery(self):
        await self._periodic_pre_dispatch_failure("daily", "lease")

    async def test_hourly_post_lease_refresh_failure_preserves_occurrence_for_recovery(self):
        await self._periodic_pre_dispatch_failure("hourly", "refresh")

    async def test_weekly_pre_claim_failure_preserves_occurrence_for_recovery(self):
        await self._periodic_pre_dispatch_failure("weekly", "claim")

    async def test_pending_retry_lease_failure_preserves_retry_budget_and_identity(self):
        await self._periodic_pre_dispatch_failure("hourly", "lease", retry=True)


if __name__ == "__main__":
    unittest.main()
