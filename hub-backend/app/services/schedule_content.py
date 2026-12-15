"""Versioned business plans for native occurrences and pre-upgrade endpoint input reads."""
import hashlib
import json

from fastapi import HTTPException
from sqlalchemy import JSON, delete, literal, select

from .. import models
from . import conversation_content
from .schedule_instruction import for_run


def target_id(run):
    return str((run.receipt or {}).get("targetClientId") or run.owner_client_id)


async def freeze(session, schedule, options, repo_name, trigger_time, *, pending_timer=None, retired=None):
    # Store the saved business definition once, shared across repeated occurrences.
    # The Runner transcript, expanded prompt and output never enter the Hub record.
    definition = {"title": str(schedule.title or "自动化"), "note": str(schedule.note or ""),
                  "pluginInputs": dict(schedule.plugin_inputs or {})}
    digest = hashlib.sha256(json.dumps([schedule.id, definition], ensure_ascii=False,
                                      separators=(",", ":")).encode()).hexdigest()
    if session.get_bind().dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    # Hold the parent against reset through publication. The pending run check
    # also rejects a reset receipt if the user already re-enabled its plan.
    plan = models.AiSchedule
    source = select(literal(digest), plan.id, literal(definition, type_=JSON)).where(
        plan.id == schedule.id)
    if pending_timer:
        run = models.AiScheduleRun
        source = source.join(run, run.schedule_id == plan.id).where(
            plan.enabled.is_(True), run.id == pending_timer, run.state == "starting",
        ).with_for_update(key_share=True, of=(plan, run))
        if retired is not None:
            source = source.where(~retired)
    else:
        source = source.with_for_update(read=True, key_share=True)
    # A no-op conflict update holds the version row against concurrent release
    # until this transaction commits its new receipt.
    published = await session.execute(insert(models.AiSchedulePlanVersion).from_select(
        ["id", "schedule_id", "definition"], source).on_conflict_do_update(index_elements=["id"], set_={"id": digest}))
    if not published.rowcount:
        if pending_timer and await session.scalar(select(plan.id).where(plan.id == schedule.id)):
            return None
        raise HTTPException(409, "计划已删除，本次未派发")
    return {"planVersion": digest, "repoName": repo_name, "triggerTime": trigger_time, "options": options}


async def prune(session, schedule_id, version=None):
    """Discard old plan text only after the last admitted occurrence releases it."""
    from .schedule_run_contracts import RUN_ACTIVE
    plan, run = models.AiSchedulePlanVersion, models.AiScheduleRun
    candidates = select(plan.id).where(plan.schedule_id == schedule_id)
    if version:
        candidates = candidates.where(plan.id == version)
    # Two overlapping occurrences may finish on different Hub replicas. Lock
    # in a stable order, then read active references in a fresh SQL statement.
    candidates = list(await session.scalars(candidates.order_by(plan.id).with_for_update()))
    if not candidates:
        return
    active = select(run.id).where(run.schedule_id == plan.schedule_id, run.state.in_(RUN_ACTIVE),
        run.receipt["conversationInput"]["planVersion"].as_string() == plan.id).exists()
    await session.execute(delete(plan).where(plan.id.in_(candidates), ~active)
                          .execution_options(synchronize_session=False))


async def release(session, run):
    version = ((run.receipt or {}).get("conversationInput") or {}).get("planVersion")
    if version:
        await prune(session, run.schedule_id, version)


async def delete_plan(session, plan):
    sid = plan.id
    await session.delete(plan)
    await session.flush()
    await prune(session, sid)


async def save(session, client, run, envelope, *, required=False):
    """Move pre-upgrade inline history to its original, authenticated endpoint."""
    from ..api import desktop_capabilities
    _, runner = await desktop_capabilities.resolve(session, client, target_id(run))
    if not conversation_content.supported(runner.id):
        raise HTTPException(409, "请更新并连接执行设备，才能保存本次自动化输入")
    pointer = await conversation_content.put_json(
        runner.id, run.owner_user_id, "schedule-input:" + run.id, envelope, session=session)
    return {"contentRef": pointer}


async def load(session, client, run, envelope, *, structured=False):
    if envelope.get("planVersion"):
        version = await session.get(models.AiSchedulePlanVersion, envelope["planVersion"])
        if version is None or version.schedule_id != run.schedule_id:
            raise HTTPException(409, "本次触发的计划版本不可用，请重新执行")
        plan = version.definition
        # New devices assemble these elements in the ordinary chat worker. Old
        # devices receive the same text directly over their authenticated claim.
        parts = [for_run(""), plan["title"], "\n\n", plan["note"]]
        if plan["pluginInputs"]:
            parts.extend(["\n\n本次输入参数：\n", json.dumps(plan["pluginInputs"], ensure_ascii=False, indent=2)])
        if envelope["repoName"] is not None:
            parts.extend(["\n\n工程：", envelope["repoName"]])
        parts.extend(["\n\n自动化触发时间：", envelope["triggerTime"]])
        return {**envelope["options"], **({"instructionParts": parts} if structured else {"text": "".join(parts)})}
    if not envelope.get("contentRef"):
        return envelope
    from ..api import desktop_capabilities
    # Historical pointers never authorize another account or another desktop.
    _, runner = await desktop_capabilities.resolve(session, client, target_id(run))
    if runner.id != envelope["contentRef"].get("runnerId"):
        raise HTTPException(409, "自动化输入保存在原执行终端，请重新连接后重试")
    return await conversation_content.get_json(
        envelope["contentRef"], run.owner_user_id, "schedule-input:" + run.id, session=session)
