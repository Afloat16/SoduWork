"""A committed pause must win over an earlier timer admission check."""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from functools import partial
from pathlib import Path
from unittest.mock import AsyncMock, patch
from uuid import uuid4

os.environ.setdefault("AUTH_SECRET", "isolated-schedule-race")
os.environ.setdefault("ADMIN_PASS", "isolated-schedule-race")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import automation_models, models
from app.services import schedule_content, schedule_conversations, schedule_installation, schedules


class NativeScheduleAdmissionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        engine = create_async_engine("sqlite+aiosqlite:///" + (Path(temp.name) / "scheduler.db").as_posix())
        self.addAsyncCleanup(engine.dispose)
        async with engine.begin() as connection:
            for table in (models.Client, models.AiSchedule, models.AiSchedulePlanVersion,
                          models.AiScheduleRun, models.ScheduleInstallationReset,
                          automation_models.ResourceLease, automation_models.RunnerNode):
                await connection.run_sync(table.__table__.create)
        self.factory = async_sessionmaker(engine, expire_on_commit=False)
        self.session = self.factory()
        self.addAsyncCleanup(self.session.close)
        now = datetime.now(timezone.utc)
        self.client = models.Client(id="device", user_ref="owner", platform="darwin", auth_state="active",
                                   last_seen_at=now, config={"automationConversationV1": 1})
        self.session.add(self.client)
        await self.session.flush()
        self.plan = models.AiSchedule(id="plan", owner_client_id="device", owner_user_id="owner", title="Fixture",
            every="hourly", time_zone="UTC", at_minute=now.minute, enabled=True,
            assignee_id="local:pi", created_at=now - timedelta(minutes=5))
        self.session.add(self.plan)
        await self.session.commit()

    async def pause_before_publication(self, freeze, reenable, *args, **kwargs):
        async with self.factory() as resetting:
            client = await resetting.get(models.Client, self.client.id)
            reset = await schedule_installation.reset(resetting, client, str(uuid4()))
            self.assertEqual(reset["paused"], 1)
            if reenable:
                plan = await resetting.get(models.AiSchedule, self.plan.id)
                plan.enabled = True
                await resetting.commit()
        return await freeze(*args, **kwargs)

    async def assert_pause_wins(self, *, reenable=False):
        with patch.object(schedules, "validate_execution", AsyncMock()), patch.object(
            schedule_content, "freeze", partial(self.pause_before_publication, schedule_content.freeze, reenable)
        ):
            result = await schedules.tick(self.session)
        self.assertEqual(result["fired"], 0)
        self.assertEqual(await schedule_conversations.inbox(self.session, self.client), [])
        run = (await self.session.scalars(select(models.AiScheduleRun))).one()
        self.assertNotIn("conversationInput", run.receipt)
        self.assertEqual(run.state, "cancelled")
        self.assertIsNotNone(run.finished_at)
        self.assertTrue(run.error)
        self.assertIsNone(await self.session.scalar(select(models.AiSchedulePlanVersion.id)))
        await self.session.refresh(self.plan)
        self.assertEqual(self.plan.enabled, reenable)
        self.assertIsNone(self.plan.next_retry_at)
        self.assertEqual(self.plan.retry_count, 0)
        return run

    async def test_timer_admitted_before_pause_never_publishes_to_reinstalled_desktop(self):
        await self.assert_pause_wins()

    async def claim_after_reinstall(self, claim, *args):
        async with self.factory() as resetting:
            client = await resetting.get(models.Client, self.client.id)
            reset = await schedule_installation.reset(resetting, client, str(uuid4()))
            self.assertEqual((reset["paused"], reset["cancelled"]), (1, 0))
            plan = await resetting.get(models.AiSchedule, self.plan.id)
            plan.enabled = True
            await resetting.commit()
        return await claim(*args)

    async def test_old_tick_claimed_after_reset_and_reactivation_cannot_publish(self):
        with patch.object(schedules, "validate_execution", AsyncMock()), patch.object(
            schedules, "claim_run", partial(self.claim_after_reinstall, schedules.claim_run)
        ):
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        run = (await self.session.scalars(select(models.AiScheduleRun))).one()
        self.assertEqual(run.state, "cancelled")
        self.assertNotIn("conversationInput", run.receipt)
        self.assertEqual(await schedule_conversations.inbox(self.session, self.client), [])
        self.assertIsNone(await self.session.scalar(select(models.AiSchedulePlanVersion.id)))
        await self.session.refresh(self.plan)
        self.assertTrue(self.plan.enabled)
        self.assertFalse(schedules.due(self.plan, schedules._utc(run.started_at)))
        self.assertEqual((await schedules.tick(self.session))["fired"], 0)

    async def test_late_claim_cannot_schedule_a_new_generation_retry_on_preflight_failure(self):
        with patch.object(schedules, "validate_execution", AsyncMock(side_effect=ValueError("Offline"))), patch.object(
            schedules, "claim_run", partial(self.claim_after_reinstall, schedules.claim_run)
        ):
            await schedules.tick(self.session)
        run = (await self.session.scalars(select(models.AiScheduleRun))).one()
        self.assertEqual(run.state, "cancelled")
        await self.session.refresh(self.plan)
        self.assertEqual(self.plan.retry_count, 0)
        self.assertIsNone(self.plan.next_retry_at)

    async def test_direct_publication_requires_a_current_installation_authorization(self):
        old, _ = await self.claim_after_reinstall(
            schedules.claim_run, self.session, self.plan, "timer", schedules.trigger_identity(self.plan))
        await self.session.refresh(self.plan)
        result = await schedule_conversations.prepare(self.session, self.plan, self.client, None, old.id, "pi", {})
        self.assertEqual(result["scheduleRunState"], "cancelled")
        self.assertIsNone(await self.session.scalar(select(models.AiSchedulePlanVersion.id)))
        current = await schedules.begin_run(self.session, self.plan, "timer")
        accepted = await schedule_conversations.prepare(self.session, self.plan, self.client, None, current.id, "pi", {})
        self.assertTrue(accepted["waitingForDevice"])
        inbox = await schedule_conversations.inbox(self.session, self.client)
        self.assertEqual([item["id"] for item in inbox], [current.id])

    async def test_timer_retry_admitted_before_pause_does_not_restore_reset_retry_budget(self):
        self.plan.next_retry_at = datetime.now(timezone.utc) - timedelta(seconds=5)
        self.plan.retry_count = 1
        await self.session.commit()
        await self.assert_pause_wins()

    async def test_reenabling_plan_during_old_publication_preserves_the_next_hour(self):
        run = await self.assert_pause_wins(reenable=True)
        self.assertEqual(schedules._utc(self.plan.last_run_at), schedules._utc(run.started_at))
        self.assertFalse(schedules.due(self.plan, schedules._utc(run.started_at)))
        following = self.plan.last_run_at.replace(minute=self.plan.at_minute, second=0, microsecond=0) + timedelta(hours=1)
        self.assertTrue(schedules.due(self.plan, following))

    async def test_reenabling_after_unpublished_claim_withdrawal_advances_past_its_key(self):
        run, _ = await schedules.claim_run(self.session, self.plan, "timer", schedules.trigger_identity(self.plan))
        await schedule_installation.reset(self.session, self.client, str(uuid4()))
        await self.session.refresh(self.plan)
        self.plan.enabled = True
        await self.session.commit()
        self.assertTrue(schedules.due(self.plan))
        self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        self.assertFalse(schedules.due(self.plan, schedules._utc(run.started_at)))
        await self.session.refresh(self.client)
        self.assertEqual(await schedule_conversations.inbox(self.session, self.client), [])

    async def test_expired_once_requires_a_new_appointment_after_reset(self):
        from app.api.schedule_contract import apply_schedule_update
        self.plan.every = "once"
        self.plan.run_at = datetime.now(timezone.utc) - timedelta(seconds=15)
        await self.session.commit()
        await self.assert_pause_wins()
        self.assertTrue(self.plan.once_fired)
        apply_schedule_update(self.plan, {"enabled": True})
        self.assertFalse(self.plan.enabled)
        target = datetime.now(timezone.utc) + timedelta(hours=1)
        apply_schedule_update(self.plan, {"enabled": True, "runAt": target.isoformat()})
        self.assertTrue(self.plan.enabled)
        self.assertEqual(schedules.next_run_instant(self.plan), target)

    async def test_normal_pause_before_publication_resumes_the_same_once_appointment(self):
        from app.api.schedule_contract import apply_schedule_update
        self.plan.every = "once"
        self.plan.run_at = datetime.now(timezone.utc) - timedelta(seconds=15)
        await self.session.commit()
        freeze = schedule_content.freeze

        async def pause(*args, **kwargs):
            async with self.factory() as editing:
                plan = await editing.get(models.AiSchedule, self.plan.id)
                apply_schedule_update(plan, {"enabled": False})
                await editing.commit()
            return await freeze(*args, **kwargs)

        with patch.object(schedules, "validate_execution", AsyncMock()), patch.object(schedule_content, "freeze", pause):
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        await self.session.refresh(self.plan)
        run = (await self.session.scalars(select(models.AiScheduleRun))).one()
        self.assertEqual(run.state, "starting")
        self.assertEqual(run.receipt["phase"], "paused_before_dispatch")
        self.assertIsNone(run.finished_at)
        self.assertFalse(self.plan.once_fired)
        self.assertEqual(await schedule_conversations.inbox(self.session, self.client), [])

        apply_schedule_update(self.plan, {"enabled": True})
        await self.session.commit()
        with patch.object(schedules, "validate_execution", AsyncMock()):
            self.assertEqual((await schedules.tick(self.session))["fired"], 1)
            self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        self.assertTrue(self.plan.once_fired)
        self.assertEqual(list(await self.session.scalars(select(models.AiScheduleRun.id))), [run.id])
        inbox = await schedule_conversations.inbox(self.session, self.client)
        self.assertEqual([item["id"] for item in inbox], [run.id])

    async def test_reset_retires_an_admitted_once_timer_that_was_already_paused(self):
        from app.api.schedule_contract import apply_schedule_update
        self.plan.every = "once"
        self.plan.run_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        await self.session.commit()
        run, _ = await schedules.claim_run(self.session, self.plan, "timer", schedules.trigger_identity(self.plan))
        apply_schedule_update(self.plan, {"enabled": False})
        await self.session.commit()
        reset = await schedule_installation.reset(self.session, self.client, str(uuid4()))
        self.assertEqual(reset["cancelled"], 1)
        await self.session.refresh(run)
        await self.session.refresh(self.plan)
        self.assertEqual(run.state, "cancelled")
        self.assertTrue(self.plan.once_fired)
        apply_schedule_update(self.plan, {"enabled": True})
        self.assertFalse(self.plan.enabled)

    async def test_reset_preserves_the_new_date_of_a_paused_appointment(self):
        from app.api.schedule_contract import apply_schedule_update
        self.plan.every = "once"
        self.plan.run_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        await self.session.commit()
        run, _ = await schedules.claim_run(self.session, self.plan, "timer", schedules.trigger_identity(self.plan))
        new_date = datetime.now(timezone.utc) + timedelta(hours=1)
        apply_schedule_update(self.plan, {"enabled": False, "runAt": new_date.isoformat()})
        await self.session.commit()
        reset = await schedule_installation.reset(self.session, self.client, str(uuid4()))
        self.assertEqual(reset["cancelled"], 1)
        await self.session.refresh(run)
        await self.session.refresh(self.plan)
        self.assertEqual(run.state, "cancelled")
        self.assertFalse(self.plan.once_fired)
        apply_schedule_update(self.plan, {"enabled": True})
        self.assertTrue(self.plan.enabled)
        self.assertEqual(schedules.next_run_instant(self.plan), new_date)

    async def test_reactivated_overdue_once_timer_cannot_spin_on_withdrawn_identity(self):
        from app.api.schedule_contract import apply_schedule_update
        now = datetime.now(timezone.utc)
        self.plan.activation_at = now - timedelta(hours=2)
        self.plan.every, self.plan.run_at = "once", now - timedelta(hours=1)
        await self.session.commit()
        run, _ = await schedules.claim_run(self.session, self.plan, "timer", schedules.trigger_identity(self.plan))
        apply_schedule_update(self.plan, {"enabled": False})
        await self.session.commit()
        apply_schedule_update(self.plan, {"enabled": True})
        await self.session.commit()
        reset = await schedule_installation.reset(self.session, self.client, str(uuid4()), reset_age_ms=1800_000)
        self.assertEqual((reset["paused"], reset["cancelled"]), (0, 1))
        self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        await self.session.refresh(self.plan)
        await self.session.refresh(run)
        self.assertEqual(run.state, "cancelled")
        self.assertTrue(self.plan.once_fired)
        self.assertFalse(self.plan.enabled)
        await self.session.refresh(self.client)
        self.assertEqual(await schedule_conversations.inbox(self.session, self.client), [])
        target = now + timedelta(hours=1)
        apply_schedule_update(self.plan, {"enabled": True, "runAt": target.isoformat()})
        self.assertEqual(schedules.next_run_instant(self.plan), target)

    async def test_reenabling_a_paused_once_retry_withdrawn_by_reset_clears_its_retry_budget(self):
        from app.api.schedule_contract import apply_schedule_update
        now = datetime.now(timezone.utc)
        self.plan.every, self.plan.run_at, self.plan.once_fired = "once", now - timedelta(hours=1), True
        self.plan.next_retry_at, self.plan.retry_count = now - timedelta(seconds=5), 1
        await self.session.commit()
        run, _ = await schedules.claim_run(self.session, self.plan, "retry", schedules.trigger_identity(self.plan, "retry"))
        apply_schedule_update(self.plan, {"enabled": False})
        await self.session.commit()
        reset = await schedule_installation.reset(self.session, self.client, str(uuid4()))
        self.assertEqual(reset["cancelled"], 1)
        await self.session.refresh(self.plan)
        apply_schedule_update(self.plan, {"enabled": True})
        await self.session.commit()
        self.assertEqual((await schedules.tick(self.session))["fired"], 0)
        await self.session.refresh(run)
        await self.session.refresh(self.plan)
        self.assertEqual(run.state, "cancelled")
        self.assertIsNone(self.plan.next_retry_at)
        self.assertFalse(self.plan.enabled)
        await self.session.refresh(self.client)
        self.assertEqual(await schedule_conversations.inbox(self.session, self.client), [])

    async def test_preflight_failure_after_reset_preserves_terminal_receipt_and_retry_budget(self):
        async def fail_after_reset(*_args, **_kwargs):
            async with self.factory() as resetting:
                client = await resetting.get(models.Client, self.client.id)
                await schedule_installation.reset(resetting, client, str(uuid4()))
            raise ValueError("Fixture preflight failure")

        with patch.object(schedules, "validate_execution", fail_after_reset):
            await schedules.tick(self.session)
        run = (await self.session.scalars(select(models.AiScheduleRun))).one()
        self.assertEqual(run.state, "cancelled")
        await self.session.refresh(self.plan)
        self.assertFalse(self.plan.enabled)
        self.assertIsNone(self.plan.next_retry_at)
        self.assertEqual(self.plan.retry_count, 0)

    async def test_user_can_still_run_paused_plan_manually(self):
        self.plan.enabled = False
        await self.session.commit()
        with patch.object(schedules, "validate_execution", AsyncMock()):
            result = await schedules.execute_one(self.session, self.plan, trigger="manual")
            await self.session.commit()
        self.assertTrue(result["ok"], result)
        inbox = await schedule_conversations.inbox(self.session, self.client)
        self.assertEqual([item["id"] for item in inbox], [result["scheduleRunId"]])


if __name__ == "__main__":
    unittest.main()
