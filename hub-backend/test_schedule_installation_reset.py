"""Verify native reinstall admission with isolated file-backed SQLite connections."""
import asyncio
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTH_SECRET", "isolated-installation-reset-signing")
os.environ.setdefault("ADMIN_PASS", "isolated-installation-reset-admin")

from app import models
from app.api.personal_schedules import reset_automation_installation
from app.automation_models import RunnerNode
from app.services import schedule_content, schedule_conversations as chats, schedule_run_contracts


class InstallationResetTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        path = Path(self.temporary.name) / "schedules.db"
        self.engine = create_async_engine("sqlite+aiosqlite:///" + path.as_posix())
        self.addAsyncCleanup(self.engine.dispose)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as db:
            for model in (models.User, models.Client, RunnerNode, models.AiSchedule,
                          models.AiScheduleRun, models.AiSchedulePlanVersion, models.ScheduleInstallationReset):
                await db.run_sync(model.__table__.create)
        async with self.sessions.begin() as db:
            for user in ("alice", "bob"):
                db.add(models.User(id=user, username=user, is_active=True))
            for device, user, platform in (("a", "alice", "win32"), ("b", "alice", "darwin"),
                                           ("c", "bob", "linux"), ("phone", "alice", "android")):
                db.add(models.Client(id=device, user_ref=user, platform=platform, auth_state="active",
                                     config={"automationConversationV1": 1}))
            db.add_all([RunnerNode(id="r_a", client_id="a"), RunnerNode(id="rxa", client_id="")])
        async with self.sessions.begin() as db:
            for key, owner, adapter, target in (
                ("local", "a", "local:pi", ""), ("legacy", "a", "runner:r_a:pi", ""),
                ("phone-target", "phone", "runner:r_a:pi", "a"), ("legacy-peer", "b", "runner:r_a:pi", ""),
                ("cloud", "a", "runner:rxa:pi", ""), ("sibling", "b", "local:pi", ""),
                ("target-sibling", "a", "runner:peer:pi", "b"), ("other-account", "c", "local:pi", ""),
            ):
                db.add(models.AiSchedule(id=key, owner_client_id=owner, assignee_id=adapter, target_desktop_id=target,
                                         every="hourly", enabled=True, retry_count=1,
                                         next_retry_at=datetime.now(timezone.utc)))
        self.event = str(uuid4())

    async def reset(self, event=None, device="a"):
        async with self.sessions() as db:
            client = await db.get(models.Client, device)
            return await reset_automation_installation({"installationId": event or self.event}, client, db)

    async def add_run(self, key, plan="local", owner="a", trigger="timer", **receipt):
        async with self.sessions.begin() as db:
            db.add(models.AiScheduleRun(
                id=key, schedule_id=plan, owner_client_id=owner, trigger=trigger,
                state="waiting", receipt={"executionMode": chats.PROTOCOL,
                                          "conversationInput": {"runId": key}, **receipt},
            ))

    async def claim(self, key, worker):
        async with self.sessions() as db:
            return await chats.claim(db, await db.get(models.Client, "a"), key, worker)

    async def test_pause_only_current_accounts_local_targets_and_retract_only_unclaimed_automatic_runs(self):
        await self.add_run("timer")
        await self.add_run("retry", trigger="retry", conversationInput={"planVersion": "v"})
        await self.add_run("phone-target", "phone-target", "phone", targetClientId="a")
        await self.add_run("manual", trigger="manual")
        await self.add_run("manual-retry", trigger="retry", triggerOrigin="manual")
        await self.add_run("leased", worker="old", leaseUntil=datetime.now(timezone.utc).timestamp()+120)
        await self.add_run("opened", conversationId="existing")
        await self.add_run("remote", "cloud", executionMode="cloud")
        await self.add_run("sibling", "target-sibling", targetClientId="b")
        await self.add_run("another-account", "other-account", "c", targetClientId="a")
        async with self.sessions.begin() as db:
            db.add(models.AiSchedulePlanVersion(id="v", schedule_id="local", definition={}))
        self.assertEqual(await self.reset(), {"ok": True, "paused": 4, "cancelled": 3})
        async with self.sessions() as db:
            disabled = set(await db.scalars(select(models.AiSchedule.id).where(models.AiSchedule.enabled.is_(False))))
            self.assertEqual(disabled, {"local", "legacy", "phone-target", "legacy-peer"})
            cancelled = set(await db.scalars(select(models.AiScheduleRun.id).where(models.AiScheduleRun.state == "cancelled")))
            self.assertEqual(cancelled, {"timer", "retry", "phone-target"})
            self.assertIsNone(await db.get(models.AiSchedulePlanVersion, "v"))
            plan = await db.get(models.AiSchedule, "local")
            self.assertEqual((plan.retry_count, plan.next_retry_at), (0, None))
            client = await db.get(models.Client, "a")
            inbox = {item["id"] for item in await chats.inbox(db, client)}
            self.assertEqual(inbox, {"manual", "manual-retry", "leased", "opened"})
        self.assertTrue((await self.claim("timer", "new"))["terminal"])

    async def test_unpublished_runs_require_a_matching_frozen_route_and_past_appointments_are_consumed(self):
        now = datetime.now(timezone.utc)
        async with self.sessions.begin() as db:
            for name, offset in (("past", -60), ("future", 60)):
                db.add(models.AiSchedule(id=name, owner_client_id="a", assignee_id="local:pi", enabled=True,
                                         every="once", run_at=now + timedelta(seconds=offset)))
            for key, adapter in (("pending", "local:pi"), ("retargeted", "runner:rxa:pi")):
                db.add(models.AiScheduleRun(id=key, schedule_id="local", owner_client_id="a",
                                           state="starting", trigger="timer",
                                           receipt={"route": {"requested": {"assigneeId": adapter}}}))
        self.assertEqual(await self.reset(), {"ok": True, "paused": 6, "cancelled": 1})
        async with self.sessions() as db:
            self.assertEqual((await db.get(models.AiScheduleRun, "pending")).state, "cancelled")
            self.assertEqual((await db.get(models.AiScheduleRun, "retargeted")).state, "starting")
            self.assertTrue((await db.get(models.AiSchedule, "past")).once_fired)
            self.assertFalse((await db.get(models.AiSchedule, "future")).once_fired)

    async def test_duplicate_confirmation_cannot_pause_a_reenabled_plan_or_retract_new_runs(self):
        results = await asyncio.gather(self.reset(), self.reset())
        self.assertEqual(sorted(result["paused"] for result in results), [0, 4])
        async with self.sessions.begin() as db:
            await db.execute(update(models.AiSchedule).where(models.AiSchedule.id == "local").values(enabled=True))
        await self.add_run("new")
        self.assertEqual(await self.reset(), {"ok": True, "paused": 0, "cancelled": 0})
        self.assertIn("input", await self.claim("new", "new"))
        self.assertEqual((await self.reset(str(uuid4())))["paused"], 1)

    async def test_delayed_reset_preserves_new_authorizations_and_their_unclaimed_work(self):
        now = datetime.now(timezone.utc)
        before = now - timedelta(hours=2)
        async with self.sessions.begin() as db:
            old = await db.get(models.AiSchedule, "local")
            old.activation_at = before
            reenabled = await db.get(models.AiSchedule, "phone-target")
            reenabled.activation_at = before
            reenabled.enabled = False
            await db.flush()

            def enqueue(plan, key):
                run = schedule_run_contracts._new_run(plan, "timer")
                run.id = key
                run.state = "waiting"
                run.receipt = {**run.receipt, "executionMode": chats.PROTOCOL, "targetClientId": "a"}
                db.add(run)

            enqueue(old, "old-plan-new-occurrence")
            enqueue(reenabled, "before-reactivation")
            reenabled.enabled = True
            await db.flush()
            enqueue(reenabled, "after-reactivation")
            for key, owner in (("new-local", "a"), ("new-peer", "phone")):
                plan = models.AiSchedule(id=key, owner_client_id=owner, assignee_id="local:pi",
                                         target_desktop_id="a", enabled=True)
                db.add(plan)
                await db.flush()
                enqueue(plan, key + "-run")
        async with self.sessions() as db:
            client = await db.get(models.Client, "a")
            result = await reset_automation_installation(
                {"installationId": self.event, "resetAgeMs": 3600_000}, client, db)
            self.assertEqual(result["cancelled"], 2)
            for key in ("phone-target", "new-local", "new-peer"):
                self.assertTrue((await db.get(models.AiSchedule, key)).enabled, key)
            self.assertFalse((await db.get(models.AiSchedule, "local")).enabled)
            for key in ("new-local-run", "new-peer-run", "after-reactivation"):
                self.assertEqual((await db.get(models.AiScheduleRun, key)).state, "waiting", key)
            for key in ("old-plan-new-occurrence", "before-reactivation"):
                self.assertEqual((await db.get(models.AiScheduleRun, key)).state, "cancelled", key)

    async def test_a_run_authorized_after_detection_can_transfer_its_expired_lease(self):
        await self.add_run("new-lease", worker="old", leaseUntil=datetime.now(timezone.utc).timestamp() - 5)
        async with self.sessions.begin() as db:
            run = await db.get(models.AiScheduleRun, "new-lease")
            run.plan_activation_at = datetime.now(timezone.utc)
        async with self.sessions() as db:
            await reset_automation_installation({"installationId": self.event, "resetAgeMs": 60_000},
                                                await db.get(models.Client, "a"), db)
        self.assertIn("input", await self.claim("new-lease", "replacement"))

    async def test_legacy_runs_keep_the_creation_boundary_even_after_the_plan_is_reenabled(self):
        now = datetime.now(timezone.utc)
        expired = now.timestamp() - 5
        async with self.sessions.begin() as db:
            for key, age in (("legacy-new", 5), ("legacy-old", 120)):
                db.add(models.AiSchedule(id=key, owner_client_id="a", assignee_id="local:pi",
                                         created_at=now - timedelta(minutes=age), activation_at=now))
        for key in ("legacy-new", "legacy-old"):
            await self.add_run(key, plan=key)
            await self.add_run(key + "-leased", plan=key, worker="original", leaseUntil=expired)
        async with self.sessions() as db:
            received = await reset_automation_installation({"installationId": self.event, "resetAgeMs": 3600_000},
                                                          await db.get(models.Client, "a"), db)
            self.assertEqual(received["cancelled"], 1)
            self.assertEqual((await db.get(models.AiScheduleRun, "legacy-new")).state, "waiting")
            self.assertEqual((await db.get(models.AiScheduleRun, "legacy-old")).state, "cancelled")
        self.assertIn("input", await self.claim("legacy-new-leased", "replacement"))
        self.assertNotIn("input", await self.claim("legacy-old-leased", "replacement"))

    async def test_work_created_while_confirmation_is_in_transit_keeps_its_authorization(self):
        # The second request took a minute to reach Hub. Its age alone would retire this plan.
        sampled = datetime.now(timezone.utc) - timedelta(minutes=1)
        async with self.sessions.begin() as db:
            plan = await db.get(models.AiSchedule, "phone-target")
            plan.activation_at = sampled + timedelta(seconds=2)
        async with self.sessions() as db:
            await reset_automation_installation({"installationId": self.event, "resetAgeMs": 10,
                                                "latestDetectionMs": int(sampled.timestamp() * 1000)},
                                               await db.get(models.Client, "a"), db)
            self.assertTrue((await db.get(models.AiSchedule, "phone-target")).enabled)

    async def test_invalid_age_does_not_acknowledge_the_installation(self):
        for bad in (-1, True, "36000", 10 ** 25):
            async with self.sessions() as db:
                with self.assertRaises(HTTPException) as failure:
                    await reset_automation_installation({"installationId": self.event, "resetAgeMs": bad},
                                                        await db.get(models.Client, "a"), db)
                self.assertEqual(failure.exception.status_code, 400)
        self.assertEqual((await self.reset())["paused"], 4)

    async def test_lapsed_lease_cannot_transfer_from_previous_installation_but_original_worker_can_ack(self):
        expired = (datetime.now(timezone.utc) - timedelta(seconds=5)).timestamp()
        await self.add_run("leased", worker="old", leaseUntil=expired)
        await self.add_run("manual", trigger="manual", worker="old", leaseUntil=expired)
        await self.add_run("manual-retry", trigger="retry", triggerOrigin="manual", worker="old", leaseUntil=expired)
        self.assertEqual((await self.reset())["cancelled"], 0)
        with patch.object(schedule_content, "load", AsyncMock()) as load:
            self.assertNotIn("input", await self.claim("leased", "new"))
            load.assert_not_awaited()
        async with self.sessions() as db:
            result = await chats.acknowledge(db, await db.get(models.Client, "a"), "leased",
                                            {"instanceId": "old", "state": "succeeded", "conversationId": "existing"})
            self.assertEqual(result["state"], "succeeded")
        for key in ("manual", "manual-retry"):
            self.assertIn("input", await self.claim(key, "new"))
        await self.add_run("post-reset", worker="old", leaseUntil=expired)
        self.assertIn("input", await self.claim("post-reset", "new"))

    async def test_claim_loaded_before_reset_cannot_publish_its_stale_lease(self):
        await self.add_run("race")
        entered, resume = asyncio.Event(), asyncio.Event()
        original = schedule_content.load

        async def delayed(*args, **kwargs):
            entered.set()
            await resume.wait()
            return await original(*args, **kwargs)

        with patch.object(schedule_content, "load", delayed):
            claim = asyncio.create_task(self.claim("race", "new"))
            try:
                await asyncio.wait_for(entered.wait(), timeout=3)
                if self.engine.dialect.name == "postgresql":
                    # Claim owns the row lock first; reset must retry without revoking its lease.
                    with self.assertRaises(HTTPException) as conflict:
                        await self.reset()
                    self.assertEqual(conflict.exception.status_code, 409)
                else:
                    self.assertEqual((await self.reset())["cancelled"], 1)
            finally:
                resume.set()
            if self.engine.dialect.name == "postgresql":
                self.assertIn("input", await claim)
                self.assertEqual((await self.reset())["cancelled"], 0)
            else:
                self.assertNotIn("input", await claim)

    async def test_invalid_event_and_non_desktop_cannot_reset_a_plan(self):
        for event, device, status in (("invalid", "a", 400), (self.event, "phone", 403)):
            with self.assertRaises(HTTPException) as failure:
                await self.reset(event, device)
            self.assertEqual(failure.exception.status_code, status)
        self.assertEqual((await self.reset())["paused"], 4)
