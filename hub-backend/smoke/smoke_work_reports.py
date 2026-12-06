# -*- coding: utf-8 -*-
"""Offline temporary-database contracts for shared daily/weekly report periods: normalization,
collection isolation, and idempotent generation.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import os
from pathlib import Path
import sys
import tempfile
import time
from unittest.mock import patch


BACKEND = Path(__file__).resolve().parent.parent
TEMP_ROOT = tempfile.TemporaryDirectory(prefix="soduwork-work-reports-")
DB = Path(TEMP_ROOT.name) / ".smoke-work-reports.db"
for suffix in ("", "-shm", "-wal"):
    try:
        Path(str(DB) + suffix).unlink()
    except FileNotFoundError:
        pass
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///" + DB.as_posix()
sys.path.insert(0, str(BACKEND))

from sqlalchemy import func, select  # noqa: E402

from app import models  # noqa: E402
from app.db import SessionLocal, _backfill_data, engine, init_db  # noqa: E402
from app.realtime import Hub  # noqa: E402
from app.services import llm, work_report  # noqa: E402


passed = failed = 0


def check(name: str, condition: bool, detail="") -> None:
    global passed, failed
    if condition:
        passed += 1
        print("  PASS ", name)
    else:
        failed += 1
        print("  FAIL ", name, "<<", str(detail)[:300])


def at(day: str, hour: int = 10) -> int:
    return int(datetime.fromisoformat(f"{day}T{hour:02d}:00:00").timestamp() * 1000)


async def no_llm(*_args, **_kwargs):
    return None


class ReportSocket:
    def __init__(self):
        self.events = []

    async def send_json(self, event):
        self.events.append(event)


async def check_fallback_periods(session) -> None:
    if not hasattr(time, "tzset"):
        print("  SKIP  Local-time report boundaries require time.tzset")
        return

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from app.api import reports, tasks
    from app.db import get_session
    from app.deps import current_client

    session.add_all([
        models.User(id="u-tz", username="report-timezone", is_active=True),
        models.Client(id="c-tz", name="Report timezone fixture", user_ref="u-tz"),
        models.Task(id="t-tz", title="Timezone completion", status="done",
                    owner_client_id="c-tz", progress=[],
                    actual_end_at=datetime(2026, 8, 16, 20, tzinfo=timezone.utc)),
    ])
    await session.commit()

    async def fixture_session():
        yield session

    async def fixture_client():
        return await session.get(models.Client, "c-tz")

    application = FastAPI()
    application.include_router(reports.router)
    application.add_api_route("/api/v1/tasks/{tid}", tasks.update_task, methods=["PATCH"])
    application.dependency_overrides[get_session] = fixture_session
    application.dependency_overrides[current_client] = fixture_client
    previous_tz = os.environ.get("TZ")
    try:
        async with AsyncClient(transport=ASGITransport(app=application),
                               base_url="http://testserver") as client:
            response = await client.patch("/api/v1/tasks/t-tz", json={"actualEnd": None})
            task = await session.get(models.Task, "t-tz")
            check("Clearing actualEnd through PATCH retains the done task and fallback",
                  response.status_code == 200 and response.json()["actualEnd"] is None
                  and task.status == "done" and task.actual_end_at is None
                  and not task.progress, response.text)

            # POSIX fixed offsets avoid reliance on installed zoneinfo data.
            # Include both sides of Sunday/Monday and exact local midnight.
            cases = [
                ("UTC-8", "2026-08-16T20:00:00+00:00", "2026-08-17"),
                ("UTC-8", "2026-08-16T16:00:00+00:00", "2026-08-17"),
                ("UTC+8", "2026-08-17T04:00:00+00:00", "2026-08-16"),
                ("UTC+8", "2026-08-17T08:00:00+00:00", "2026-08-17"),
                ("UTC0", "2026-08-16T20:00:00+00:00", "2026-08-16"),
                ("UTC0", "2026-08-17T00:00:00+00:00", "2026-08-17"),
            ]
            for zone, timestamp, local_day in cases:
                os.environ["TZ"] = zone
                time.tzset()
                task.updated_at = datetime.fromisoformat(timestamp)
                await session.commit()
                for representation in ("aware UTC", "SQLite naive UTC"):
                    if representation == "SQLite naive UTC":
                        session.expire_all()
                        task = await session.get(models.Task, "t-tz")
                        check(f"{zone} {timestamp}: SQLite returns naive UTC",
                              task.updated_at.tzinfo is None)
                    for period in ("daily", "weekly"):
                        anchors = [work_report.shift_anchor(period, local_day, shift)
                                   for shift in (-1, 0, 1)]
                        counts = []
                        for anchor in anchors:
                            result = await client.get("/api/v1/reports", params={
                                "period": period, "anchor": anchor, "scope": "mine",
                            })
                            result.raise_for_status()
                            counts.append(result.json()["personal"]["doneCount"])
                        check(f"{zone} {timestamp}: {representation} {period} counts once",
                              counts == [0, 1, 0], (anchors, counts))
    finally:
        if previous_tz is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = previous_tz
        time.tzset()


async def main() -> None:
    await init_db()
    llm.chat = no_llm
    async with SessionLocal() as session:
        session.add_all([
            models.OrgUnit(id="org-r", name="研发组"),
            models.User(id="u-r", username="reader", display_name="小苏",
                        org_id="org-r", is_active=True),
            models.Client(id="c-r", name="小苏的 SoduWork", user_ref="u-r"),
            models.Task(id="t-done", title="完成需求梳理", status="done", owner_client_id="c-r",
                        progress=[{"at": at("2026-08-10"), "by": "u-r", "status": "done",
                                   "text": "完成需求基线并确认验收口径"}]),
            models.Task(id="t-live", title="实现工作简报", status="doing", owner_client_id="c-r",
                        created_at=datetime(2026, 8, 10),
                        progress=[{"at": at("2026-08-11"), "by": "u-r", "status": "doing",
                                   "text": "完成日报和周报统一接口"}]),
        ])
        await session.commit()

        week = work_report.period_info("weekly", "2026-08-12")
        check("周内任意日期稳定归一到周一至周日",
              week["start"] == "2026-08-10" and week["end"] == "2026-08-16", week)
        daily_material = await work_report.collect_period(session, "u-r", "daily", "2026-08-10")
        weekly_material = await work_report.collect_period(session, "u-r", "weekly", "2026-08-12")
        check("日报只采当天事实", [row["taskId"] for row in daily_material["items"]] == ["t-done"],
              daily_material["items"])
        check("周报采集整周事实且不按天割裂", {row["taskId"] for row in weekly_material["items"]}
              == {"t-done", "t-live"}, weekly_material["items"])

        user = await session.get(models.User, "u-r")
        daily = await work_report.generate_for(
            session, user, "2026-08-10", notify=False, period_type="daily")
        weekly = await work_report.generate_for(
            session, user, "2026-08-12", notify=False, period_type="weekly")
        count = await session.scalar(select(func.count()).select_from(models.DailyReport))
        check("同一主体的日报和周报分别持久化", count == 2 and daily.id != weekly.id, count)
        check("模板文案遵守各自周期口径", "今日完成" in daily.content and "本周完成" in weekly.content,
              (daily.content, weekly.content))
        api = work_report.to_api(weekly)
        check("客户端契约返回完整周期边界", api["periodType"] == "weekly"
              and api["periodStart"] == "2026-08-10" and api["periodEnd"] == "2026-08-16", api)

        again = await work_report.generate_for(
            session, user, "2026-08-15", notify=False, period_type="weekly")
        count2 = await session.scalar(select(func.count()).select_from(models.DailyReport))
        check("同一周重复生成覆盖原快照而不新增", again.id == weekly.id and count2 == 2,
              (again.id, weekly.id, count2))

        # The same device logs in as Bob, then Alice again. Historical ownership
        # and explicit progress authorship must survive both transitions.
        device = await session.get(models.Client, "c-r")
        session.add(models.User(id="u-b", username="bob", display_name="小博"))
        device.user_ref = "u-b"
        await session.commit()
        alice_task = await session.get(models.Task, "t-live")
        alice_task.progress = [*alice_task.progress,
                               {"at": at("2026-08-11"), "text": "小苏旧版个人进展"},
                               {"at": at("2026-08-11"), "by": "u-b", "text": "小博协助验收"}]
        session.add(models.Task(
            id="t-b", title="小博私有需求", status="doing", owner_client_id="c-r",
            created_at=datetime(2026, 8, 10),
            progress=[{"at": at("2026-08-11"), "text": "小博个人进展"},
                      {"at": at("2026-08-11"), "by": "u-r", "text": "小苏协助评审"}]))
        await session.commit()
        bob_task = await session.get(models.Task, "t-b")
        check("同设备换账号不改写任务的稳定持有人",
              alice_task.owner_user_id == "u-r" and bob_task.owner_user_id == "u-b")
        alice_material = await work_report.collect_period(session, "u-r", "weekly", "2026-08-12")
        bob_material = await work_report.collect_period(session, "u-b", "weekly", "2026-08-12")
        check("切换到小博后只把小博持有的任务列为其待办",
              {row["taskId"] for row in bob_material["open"]} == {"t-b"}, bob_material)
        check("小苏暂未绑定设备仍保留自己的待办和已完成事实",
              {row["taskId"] for row in alice_material["open"]} == {"t-live"}
              and alice_material["done"] == ["完成需求梳理"], alice_material)
        alice_progress = {row["taskId"]: row["progress"] for row in alice_material["items"]}
        bob_progress = {row["taskId"]: row["progress"] for row in bob_material["items"]}
        check("跨任务只保留本人显式署名的贡献",
              alice_progress.get("t-b") == ["小苏协助评审"]
              and bob_progress.get("t-live") == ["小博协助验收"],
              (alice_progress, bob_progress))
        check("无署名旧进展只归稳定持有人",
              "小苏旧版个人进展" in alice_progress.get("t-live", [])
              and "小博个人进展" in bob_progress.get("t-b", [])
              and "小苏旧版个人进展" not in str(bob_progress)
              and "小博个人进展" not in str(alice_progress))

        device.user_ref = "u-r"
        await session.commit()
        alice_again = await work_report.collect_period(session, "u-r", "weekly", "2026-08-12")
        bob_again = await work_report.collect_period(session, "u-b", "weekly", "2026-08-12")
        check("同设备A-B-A后两人的个人事实分别恢复且无互相继承",
              alice_again == alice_material and bob_again == bob_material)

        report_hub = Hub()
        alice_socket, bob_socket = ReportSocket(), ReportSocket()
        await report_hub.connect("c-r", alice_socket, accept=False, user_id="u-r")
        await report_hub.connect("c-r", bob_socket, accept=False, user_id="u-b")
        with patch.object(work_report, "hub", report_hub):
            await work_report.generate_for(session, user, "2026-08-12", period_type="weekly")
        check("简报通知仅投递给同设备上的本人账号连接",
              [event["type"] for event in alice_socket.events] == ["notice", "work.report"]
              and alice_socket.events[1]["report"]["userId"] == "u-r"
              and bob_socket.events == [], (alice_socket.events, bob_socket.events))

        from app.api import admin, reports

        user.is_super = True
        session.add(models.Task(id="future-task", title="Future work", status="todo",
                                owner_client_id="c-r", created_at=datetime(2026, 8, 20)))
        await session.commit()
        anchor = "2026-08-18"
        batch = await reports.generate_reports(
            {"scope": "team", "anchor": anchor, "orgId": user.org_id}, device, session)
        admin_batch = await admin.generate_daily_reports({"date": anchor}, user, session)
        saved = await work_report.find_report(session, user.id, "daily", anchor)
        check("Backlog-only reports retain their task evidence without claiming progress",
              saved.active_count == saved.progress_count == 0
              and all(item["taskId"] != "future-task" for item in saved.items)
              and "Future work" not in saved.content
              and any(item["taskId"] == "t-live" and item.get("backlogOnly")
                      for item in saved.items), saved.items)
        for receipt in (batch, admin_batch):
            details = receipt.get("details", [])
            org = next((row for row in details if row["orgId"] == user.org_id), {})
            check("Batch generation returns the saved team's sources and next-focus items",
                  len(details) == receipt["teamReports"] > 0
                  and any(ref["id"] == saved.id for ref in org.get("sourceRefs", []))
                  and any(row["text"] == "实现工作简报" and saved.id in row["sourceIds"]
                          for row in org.get("summary", {}).get("nextFocus", []))
                  and not org.get("summary", {}).get("inProgress"), org)

    async with SessionLocal() as session:
        session.add_all([
            models.User(id="u-dates", username="completion-dates", is_active=True),
            models.Client(id="c-dates", name="Completion dates", user_ref="u-dates"),
            models.Task(id="t-old-completion", title="Completed last week", status="done",
                        owner_client_id="c-dates", owner_user_id="u-dates",
                        actual_end_at=datetime(2026, 8, 10, 10, tzinfo=timezone.utc),
                        updated_at=datetime(2026, 8, 18, 10, tzinfo=timezone.utc)),
            models.Task(id="t-completion-progress", title="Completed with earlier progress", status="done",
                        owner_client_id="c-dates", owner_user_id="u-dates",
                        actual_end_at=datetime(2026, 8, 18, 11, tzinfo=timezone.utc),
                        updated_at=datetime(2026, 8, 25, 10, tzinfo=timezone.utc),
                        progress=[{"at": at("2026-08-18"), "by": "u-dates",
                                   "status": "doing", "text": "Implementation ready"}]),
            models.Task(id="t-legacy-completion", title="Legacy completion", status="done",
                        owner_client_id="c-dates", owner_user_id="u-dates",
                        updated_at=datetime(2026, 8, 18, 10, tzinfo=timezone.utc)),
        ])
        await session.commit()
        # Reload through SQLite so its naive UTC DateTime representation is exercised.
        session.expire_all()
        old_day = await work_report.collect_period(session, "u-dates", "daily", "2026-08-10")
        new_day = await work_report.collect_period(session, "u-dates", "daily", "2026-08-18")
        new_week = await work_report.collect_period(session, "u-dates", "weekly", "2026-08-18")
        check("后续更新不改变历史日报的实际完成日期",
              old_day["done"] == ["Completed last week"], old_day)
        check("修改旧任务不会在新的日报或周报中重复计算完成",
              "Completed last week" not in new_day["done"]
              and "Completed last week" not in new_week["done"], (new_day, new_week))
        check("实际完成时间保留当日完成事实，无需进展再写一次 done",
              "Completed with earlier progress" in new_day["done"], new_day)
        check("缺少实际完成时间的旧任务保留更新时间回退",
              "Legacy completion" in new_day["done"], new_day)

    async with SessionLocal() as session:
        session.add_all([
            models.User(id="u-backfill", username="backfill", display_name="历史用户"),
            models.Client(id="c-backfill", name="历史设备", user_ref="u-backfill"),
        ])
        for task_id, progress, actual_end in (
            ("t-backfilled", [{"at": at("2026-08-10"), "status": "done"}], None),
            ("t-corrected", [{"at": at("2026-08-10"), "status": "done"}],
             datetime(2026, 8, 12, 10, tzinfo=timezone.utc)),
            ("t-latest-done", [{"at": at(day), "status": "done"}
                               for day in ("2026-08-12", "2026-08-10", "2026-08-11")]
             + [{"at": 1e300, "status": "done"}], None),
            ("t-backfill-fallback", [{"at": True, "status": "done"},
                                     {"at": "invalid", "status": "done"},
                                     {"at": at("2026-08-10"), "status": "doing"}], None),
        ):
            session.add(models.Task(
                id=task_id, title=task_id, status="done", progress=progress,
                owner_client_id="c-backfill", owner_user_id="u-backfill",
                actual_end_at=actual_end, updated_at=datetime(2026, 8, 18, 10, tzinfo=timezone.utc)))
        await session.commit()
        async with engine.begin() as connection:
            await connection.run_sync(_backfill_data)
        session.expire_all()
        task = await session.get(models.Task, "t-backfilled")
        check("历史回填优先使用显式完成记录，而非之后的元数据更新时间",
              task.actual_end_at == datetime.fromtimestamp(at("2026-08-10") / 1000, timezone.utc).replace(tzinfo=None),
              task.actual_end_at)
        check("历史回填保留用户已记录或修正的实际完成时间",
              (await session.get(models.Task, "t-corrected")).actual_end_at == datetime(2026, 8, 12, 10))
        check("历史回填使用最新有效完成记录并忽略超范围时间",
              (await session.get(models.Task, "t-latest-done")).actual_end_at
              == datetime.fromtimestamp(at("2026-08-12") / 1000, timezone.utc).replace(tzinfo=None))
        check("没有有效完成记录时保留历史更新时间回退",
              (await session.get(models.Task, "t-backfill-fallback")).actual_end_at == datetime(2026, 8, 18, 10))
        for period in ("daily", "weekly"):
            historical = await work_report.collect_period(session, "u-backfill", period, "2026-08-10")
            edited = await work_report.collect_period(session, "u-backfill", period, "2026-08-18")
            check(f"回填后的{period}只在原完成周期统计，不在元数据编辑周期重复",
                  "t-backfilled" in historical["done"] and "t-backfilled" not in edited["done"],
                  (historical, edited))
        task.updated_at = datetime(2026, 8, 25, 10, tzinfo=timezone.utc)
        await session.commit()
        async with engine.begin() as connection:
            await connection.run_sync(_backfill_data)
        session.expire_all()
        later = await work_report.collect_period(session, "u-backfill", "weekly", "2026-08-25")
        check("再次编辑和重复回填不改写已保存的完成时间",
              (await session.get(models.Task, "t-backfilled")).actual_end_at
              == datetime.fromtimestamp(at("2026-08-10") / 1000, timezone.utc).replace(tzinfo=None)
              and "t-backfilled" not in later["done"], later)

        await check_fallback_periods(session)

    api_source = (BACKEND / "app" / "api" / "reports.py").read_text(encoding="utf-8")
    check("客户端 API 同时保护个人与团队边界",
          'scope == "mine"' in api_source and 'scope != "team"' in api_source
          and "_can_manage" in api_source)
    client_source = (BACKEND.parent / "client" / "components" / "reports" /
                     "work-briefs.js").read_text(encoding="utf-8")
    check("工作简报只渲染接口事实、不带示例员工或伪数据",
          "SAMPLE" not in client_source and "示例员工" not in client_source)
    await engine.dispose()


try:
    asyncio.run(main())
finally:
    for suffix in ("", "-shm", "-wal"):
        try:
            Path(str(DB) + suffix).unlink()
        except FileNotFoundError:
            pass
    TEMP_ROOT.cleanup()

print(f"\n{passed} PASS / {failed} FAIL")
raise SystemExit(1 if failed else 0)
