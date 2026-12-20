"""Device-native automation: immutable run envelope and ordinary conversation.

Every automation occurrence is represented by its conversation and run receipt;
it never creates a Task or requirement record.
"""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import func, select, update

from .. import models
from ..agent_catalog import DISPATCH_AGENTS as AGENTS
from . import schedule_access
from .schedule_execution import required_skill_names
from .schedule_run_contracts import (
    automation_conversation_title,
    clean_required_capabilities,
    clean_schedule_model_reference,
    is_local_model_reference,
    personal_plugin_spec,
    sanitize_schedule_model_payload,
    schedule_model_source,
)

PROTOCOL = 'soduwork.automation-conversation/v1'
RESERVATION_LEASE_SECONDS = 300
PUBLIC_FAILURES = {
    "本次所需能力尚未安装或授权", "TOKEN_QUOTA_EXCEEDED",
    "本轮执行已暂停，请在最近聊天中查看原会话并处理待确认事项；本次内容不会自动重发。",
    "本轮执行已停止，可在最近聊天中查看原会话。",
    "本轮执行未完成，请在最近聊天中查看原会话了解详细原因。",
    "本轮执行中断，请在最近聊天中查看原会话；本次内容不会自动重发。",
}
# Keep the Hub's ordinary-conversation contract in lockstep with the reviewed
# Agent catalog used by the client and Runner.  The editor persists a portable
# ``local:<agent>`` kind, while the desktop opens the matching runtime id.  A
# hand-maintained allowlist here silently made newly catalogued bases (Qwen,
# DSH, Kimi) look selectable but impossible to dispatch.
ADAPTERS = {
    key: key for key, spec in AGENTS.items()
    if spec.get('transport') in {'direct', 'runner'}
}


def _adapter_id(cli: str) -> str:
    """Resolve a selected Agent against the live catalog, including custom ACP Agents."""
    key = str(cli or '').strip().lower()
    spec = AGENTS.get(key)
    if spec and spec.get('transport') in {'direct', 'runner'}:
        return key
    # Keep the exported mapping useful for callers that inspect the built-in
    # contract, while custom Agent registrations remain visible immediately.
    return ADAPTERS.get(key, '')


def adapter_for(schedule, client):
    # Every automation is a normal conversation. The capability flag is
    # negotiated by ``inbox`` and must never route a schedule to a Task or
    # workflow fallback.
    aid = str(schedule.assignee_id or '')
    if aid.startswith('runner:'):
        from . import runner_hub
        parts = aid.split(':', 2)
        if len(parts) != 3:
            return ''
        _, runner_id, cli = parts
        runner = runner_hub.get(runner_id)
        owner = str(getattr(client, "user_ref", "") or "")
        if (runner is None or
                (runner.client_id != client.id and
                 (not owner or str(getattr(runner, "owner_user_id", "") or "") != owner))):
            return ''
    elif aid.startswith('local:'):
        cli = aid.split(':', 1)[1]
    else:
        return ''
    return _adapter_id(cli)


def reserve_run(run, instance: str) -> bool:
    """Reserve a freshly-created manual run for the UI device before dispatch.

    The desktop automation worker polls the same inbox every 250ms.  Without a
    reservation it can claim the row between ``execute_one`` and the UI's
    follow-up ``claim`` request, leaving the immediate button without the
    immutable conversation envelope.  The reservation is written in the same
    transaction as the run, so the worker sees a busy lease only after the
    complete envelope is durable.
    """
    instance = str(instance or '').strip()
    if not instance or len(instance) > 80:
        raise ValueError('缺少有效的执行端标识')
    receipt = dict(run.receipt or {})
    now = datetime.now(timezone.utc).timestamp()
    owner = str(receipt.get('worker') or '')
    lease_until = float(receipt.get('leaseUntil') or 0)
    if owner and owner != instance and lease_until > now:
        return False
    receipt.update(worker=instance, leaseUntil=now + RESERVATION_LEASE_SECONDS)
    run.receipt = receipt
    return True


async def prepare(session, schedule, client, repo, run_id, adapter, personal, *, target=None):
    from . import schedules, workdirs
    # This function is also called by focused workers and older clients that
    # bypass schedules.run_one(). Keep the protocol boundary self-contained:
    # every automation is a prompt, selected base, selected model, and optional
    # device-local personal plugin.
    from .schedule_execution import normalize_conversation_schedule
    normalize_conversation_schedule(schedule)
    run = await session.get(models.AiScheduleRun, run_id)
    if run is None:
        raise ValueError('自动化运行记录尚未建立')
    if run.state in ('cancelled', 'skipped'):
        return {'ok': True, 'deduplicated': True, 'scheduleRunId': run.id, 'scheduleRunState': run.state}
    existing = dict(run.receipt or {})
    conversation_title = str(existing.get('conversationTitle') or
                              automation_conversation_title(schedule, run.started_at))
    if existing.get('executionMode') == PROTOCOL:
        return {'ok': True, 'executionMode': PROTOCOL, 'conversationId': existing.get('conversationId', ''),
                'conversationTitle': conversation_title, 'waitingForDevice': True}
    cwd = ''
    if repo:
        cwd, _ = workdirs.auto_dir(client, repo)
        if not cwd:
            raise ValueError('工程尚未配置工作目录，请先选择本机已有的工程文件夹')
    title = str(schedule.title or '自动化')
    from . import schedule_content
    capabilities = clean_required_capabilities(schedule.required_capabilities)
    # Older focused workers call this helper with an empty ``personal`` value
    # instead of going through schedules.run_one(). Derive the persisted lock
    # here as well so that bypassing the scheduler cannot silently drop the
    # selected personal plugin before the desktop opens the chat.
    personal_spec = dict(personal or {}) or personal_plugin_spec(schedule)
    model_source = schedule_model_source(schedule)
    model_name = ('' if model_source == 'device' else
                  clean_schedule_model_reference(getattr(schedule, 'model_name', '')))
    envelope = {'runId': run.id, 'title': title, 'conversationTitle': conversation_title,
                'attachments': [],
                'adapterId': adapter, 'cwd': cwd,
                'capabilities': capabilities, 'skills': required_skill_names(capabilities),
                # An explicit schedule selection is part of the execution
                # contract. Empty means the selected runtime resolves its own
                # normal default; do not silently reuse a model attached to
                # the Agent or to the ordinary chat composer.
                'modelName': model_name,
                'modelSource': model_source,
                'personalPlugin': personal_spec}
    if repo:
        # Keep project context as conversation metadata. It scopes plugin
        # resolution and workspace history without creating a task or
        # requirement record.
        envelope['repoId'] = str(getattr(repo, 'id', '') or '')
        envelope['projectId'] = str(getattr(repo, 'project_id', '') or '')
    if target:
        existing.update(target)
        # An immediate run on A may have reserved A's foreground instance.
        # Only the selected desktop may claim this occurrence.
        existing.pop('worker', None)
        existing.pop('leaseUntil', None)
    # Only newly admitted timer work depends on the live schedule switch. A
    # manual launch can deliberately run a paused plan.
    automatic = (run.state == 'starting' and run.trigger in {'timer', 'retry'}
                       and existing.get('triggerOrigin') != 'manual')
    retired = None
    if automatic and run.owner_user_id:
        from .schedule_installation import retired_installation
        # A stale tick may insert its claim after the reset has already committed.
        retired = retired_installation(run, desktop_id=client.id)
    envelope = await schedule_content.freeze(session, schedule, envelope, str(repo.name or "") if repo else None,
                                             schedules.format_trigger_time(schedule, run.started_at),
                                             pending_timer=run.id if automatic else None, retired=retired)
    if envelope is None:
        from . import schedule_timing
        plan = await schedule_timing.locked_schedule(session, schedule.id)
        await session.refresh(run)
        reinstalled = retired is not None and run.state == 'starting' and await session.scalar(select(retired))
        schedule_timing.withhold_dispatch(plan, run, reinstalled=reinstalled)
        await session.flush()
        return {'ok': True, 'deduplicated': True, 'scheduleRunId': run.id, 'scheduleRunState': run.state}
    run.receipt = {**existing, 'executionMode': PROTOCOL, 'conversationTitle': conversation_title,
                   'conversationInput': envelope, 'phase': 'device'}
    await session.flush()
    return {'ok': True, 'executionMode': PROTOCOL, 'conversationTitle': conversation_title, 'waitingForDevice': True}


def execution_client():
    run = models.AiScheduleRun
    return func.coalesce(run.receipt["targetClientId"].as_string(), run.owner_client_id)


async def inbox(session, client):
    from .auth_principals import DevicePrincipal
    # Capability registration is authenticated and confined to this device.
    changed = False
    if not isinstance(client, DevicePrincipal) or not client.automation_conversation_v1:
        if isinstance(client, DevicePrincipal):
            from .device_auth import _load_verified_client
            record = await _load_verified_client(session, client)
        else:
            record = client
        if record is None:
            raise HTTPException(401, '设备授权已变更，请重新连接')
        config = dict(record.config or {})
        if config.get('automationConversationV1') != 1:
            record.config = {**config, 'automationConversationV1': 1}
            changed = True
    query = select(models.AiScheduleRun.id, models.AiScheduleRun.state).where(
        schedule_access.owner_clause(client, models.AiScheduleRun),
        # Account scope permits managing the plan from another device, while
        # the ordinary conversation itself remains pinned to its selected
        # execution desktop. Cloud runs use CLOUD_PROTOCOL and never enter this inbox.
        execution_client() == str(client.id or ""),
        models.AiScheduleRun.receipt['executionMode'].as_string() == PROTOCOL,
        models.AiScheduleRun.state.in_(['starting', 'running', 'waiting'])
    ).order_by(models.AiScheduleRun.started_at).limit(200)
    rows = (await session.execute(query)).all()
    # An empty inbox cannot contain expired native runs. Preserve the cached
    # identity polling path's single projection read and zero empty commits.
    expired = []
    if rows:
        from . import schedule_device_liveness
        expired = await schedule_device_liveness.reconcile_expired(
            session, execution_client_id=str(client.id or ''),
            owner_user_id=str(client.user_ref or ''))
        if expired:
            rows = (await session.execute(query)).all()
    items = [{'id': row.id, 'state': row.state} for row in rows]
    if changed or expired:
        await session.commit()
    return items


async def locked_run(session, client, run_id):
    run = (await session.execute(select(models.AiScheduleRun).where(
        models.AiScheduleRun.id == run_id,
        schedule_access.owner_clause(client, models.AiScheduleRun),
        execution_client() == str(client.id or "")
    ).with_for_update().execution_options(populate_existing=True))).scalar_one_or_none()
    if run is None or dict(run.receipt or {}).get('executionMode') != PROTOCOL:
        raise HTTPException(404, '这条自动化会话不属于当前设备')
    return run


async def _update_manual_worker(session, run, observed, receipt, **values):
    """Fence competing claim/starting acknowledgements even where FOR UPDATE is ignored."""
    from sqlalchemy import update

    table = models.AiScheduleRun
    matches = [table.id == run.id, table.state == run.state]
    for field in ('worker', 'conversationId', 'leaseUntil'):
        value = observed.get(field)
        column = table.receipt[field].as_float() if field == 'leaseUntil' else table.receipt[field].as_string()
        matches.append(column == value if value is not None else column.is_(None))
    updated = await session.execute(update(table).where(*matches).values(receipt=receipt, **values)
                                    .execution_options(synchronize_session=False))
    await session.refresh(run)
    return bool(updated.rowcount)


async def claim(session, client, run_id, instance, *, structured=False):
    if not instance or len(instance) > 80:
        raise HTTPException(400, '缺少有效的执行端标识')
    run = await locked_run(session, client, run_id)
    from .schedule_device_liveness import expire_run
    expired = await expire_run(session, run)
    raw_receipt = dict(run.receipt or {})
    receipt = sanitize_schedule_model_payload(raw_receipt)
    keyed = (run.idempotency_key or '').startswith('manual-submission:')
    receipt_changed = receipt != raw_receipt and not keyed
    if run.state in ('succeeded', 'failed', 'cancelled', 'skipped'):
        if receipt_changed or expired:
            run.receipt = receipt
            await session.commit()
        return {'ok': True, 'terminal': True, 'state': run.state,
                'errorCode': receipt.get('errorCode', ''),
                'conversationId': receipt.get('conversationId', '')}
    now = datetime.now(timezone.utc).timestamp()
    if receipt.get('conversationId') and receipt.get('worker') != instance:
        # A restarted client without the executing session only observes it.
        # Claiming its lease and acknowledging "running" would keep a vanished
        # execution alive indefinitely, including after uninstall/reinstall.
        if receipt_changed:
            run.receipt = receipt
            await session.commit()
        return {'ok': True, 'observeOnly': True, 'state': run.state,
                'conversationId': receipt['conversationId']}
    if receipt.get('worker') != instance and float(receipt.get('leaseUntil') or 0) > now:
        if receipt_changed:
            run.receipt = receipt
            await session.commit()
        return {'ok': False, 'busy': True}
    takeover_guards = []
    previous_worker = str(receipt.get('worker') or '')
    if (previous_worker and previous_worker != instance and run.trigger in ("timer", "retry")
            and receipt.get("triggerOrigin") != "manual"):
        # The previous installation may have opened a chat before losing its
        # receipt. Never fetch the old input or deliver it to a new worker.
        from .schedule_installation import run_predates_detection
        marker = models.ScheduleInstallationReset
        retired = select(marker.installation_id).where(
            marker.client_id == client.id, marker.user_id == client.user_ref,
            marker.reconciled_at >= run.started_at, run_predates_detection(run, marker.detected_at),
        ).exists()
        if await session.scalar(select(retired)):
            return {'ok': False, 'busy': True}
        takeover_guards.append(~retired)
    from . import schedule_content
    if receipt.get("targetClientId"):
        from .schedule_execution import resolve_desktop_runner
        await resolve_desktop_runner(session, client, receipt["targetClientId"], receipt["targetRunnerId"])
    original_input = dict(receipt.get('conversationInput') or {})
    envelope = await schedule_content.load(session, client, run, original_input, structured=structured)
    cleaned_envelope = sanitize_schedule_model_payload(envelope)
    if cleaned_envelope != envelope:
        # Old clients could persist a desktop-only reference in the inline receipt.
        # Return a clean envelope and repair the durable copy before committing
        # the lease. This also replaces an old endpoint payload instead of
        # repeatedly reading the sensitive reference on every claim.
        pointer = bool((receipt.get('conversationInput') or {}).get('contentRef'))
        cleaned_envelope.pop('contentRef', None)
        if pointer:
            try:
                receipt['conversationInput'] = await schedule_content.save(
                    session, client, run, cleaned_envelope, required=True)
            except Exception:
                # Keep the endpoint pointer when it cannot be rewritten. The
                # worker still receives the cleaned envelope, while the Hub
                # receipt does not become a second copy of the full prompt.
                receipt['conversationInput'] = sanitize_schedule_model_payload(original_input)
        elif not original_input.get('planVersion'):
            receipt['conversationInput'] = cleaned_envelope
    envelope = cleaned_envelope
    route = dict(receipt.get('route') or {})
    requested = dict(route.get('requested') or {})
    if is_local_model_reference(requested.get('modelName')):
        route['requested'] = sanitize_schedule_model_payload(requested)
        receipt['route'] = route
    if previous_worker and previous_worker != instance:
        # Preserve the handoff edge so the original worker can publish the
        # terminal result for the same conversation after a lease takeover.
        # This is intentionally one hop only; a later takeover replaces it.
        receipt['previousWorker'] = previous_worker
    else:
        receipt.pop('previousWorker', None)
    receipt.update(worker=instance, leaseUntil=now + RESERVATION_LEASE_SECONDS)
    if keyed:
        if not await _update_manual_worker(session, run, raw_receipt, receipt):
            return {'ok': False, 'busy': True}
    else:
        # SQLite ignores FOR UPDATE. Acquire the lease only while the observed
        # holder, lease and state still match so parallel claimers cannot both send.
        table = models.AiScheduleRun
        holder = table.receipt["worker"].as_string()
        lease = table.receipt["leaseUntil"].as_float()
        claimed = await session.execute(update(table).where(
            table.id == run.id, table.state == run.state, *takeover_guards,
            holder == raw_receipt["worker"] if "worker" in raw_receipt else holder.is_(None),
            lease == raw_receipt["leaseUntil"] if "leaseUntil" in raw_receipt else lease.is_(None)
        ).values(receipt=receipt).execution_options(synchronize_session=False))
        if claimed.rowcount != 1:
            await session.rollback()
            return {'ok': False, 'busy': True}
    from sqlalchemy.orm.attributes import set_committed_value
    set_committed_value(run, "receipt", receipt)
    await session.commit()
    return {'ok': True, 'input': envelope, 'scheduleId': str(run.schedule_id or ''),
            'trigger': run.trigger,
            **({'keyedManualSubmission': True} if keyed else {}),
            'conversationId': receipt.get('conversationId', '')}


async def acknowledge(session, client, run_id, body):
    run = await locked_run(session, client, run_id)
    from .schedule_device_liveness import expire_run
    await expire_run(session, run)
    receipt = dict(run.receipt or {})
    requested_state = str(body.get('state') or '')
    # The conversation surface has four states. Keep accepting legacy worker
    # values while projecting them onto the same contract.
    state = {'waiting': 'running', 'cancelled': 'failed', 'canceled': 'failed'}.get(
        requested_state, requested_state)
    # ``starting`` is the id-less handshake used while the device has opened
    # the ordinary chat but has not submitted its first prompt yet.  Keeping
    # the receipt in this state prevents inbox consumers from opening an empty
    # conversation during that short gap.
    if state not in ('starting', 'running', 'succeeded', 'failed'):
        raise HTTPException(400, '执行状态无效')
    cid = str(body.get('conversationId') or '')[:120]
    if receipt.get('conversationId') and cid != receipt['conversationId']:
        raise HTTPException(409, '同一次自动化不能替换为另一条对话')
    # A stale worker can legitimately finish after a replacement client adopted
    # the durable conversation receipt.  The previous implementation rejected
    # that terminal acknowledgement after the replacement had already painted
    # the run failed with the cross-client handoff message, leaving a completed
    # conversation permanently red in execution history.  Permit only this
    # narrow, monotonic recovery: same owner/run and same conversation, plus
    # either the recorded previous worker after a lease handoff or the legacy
    # handoff error that is known to be a false dispatch failure.
    ack_worker = str(body.get('instanceId') or '')
    current_worker = str(receipt.get('worker') or '')
    previous_worker = str(receipt.get('previousWorker') or '')
    same_conversation = bool(cid and cid == receipt.get('conversationId'))
    receipt_timeout = (run.state == 'failed' and
                       receipt.get('errorCode') == 'AUTOMATION_RECEIPT_TIMEOUT' and
                       ack_worker and ack_worker == current_worker)
    legacy_false_failure = (run.state == 'failed' and
                            '另一客户端创建对话' in str(run.error or ''))
    stale_owner_completion = (run.state in ('starting', 'running', 'waiting') and
                              ack_worker == previous_worker and
                              ack_worker and ack_worker != current_worker)
    if (state == 'succeeded' and same_conversation and
            (receipt_timeout or stale_owner_completion or
             (legacy_false_failure and ack_worker and ack_worker != current_worker))):
        run.state = 'succeeded'
        run.error = ''
        run.finished_at = datetime.now(timezone.utc)
        receipt.pop('previousWorker', None)
        receipt.pop('errorCode', None)
        run.receipt = receipt
        latest = await session.scalar(select(models.AiScheduleRun.id).where(
            models.AiScheduleRun.schedule_id == run.schedule_id
        ).order_by(models.AiScheduleRun.started_at.desc()).limit(1))
        if latest == run.id:
            from . import schedule_timing
            schedule = await schedule_timing.locked_schedule(session, run.schedule_id)
            if schedule is not None and schedule_timing.matches(schedule, run):
                schedule.last_error = ''
        from . import schedule_content
        await schedule_content.release(session, run)
        await session.commit()
        return {'ok': True, 'state': 'succeeded'}
    if receipt.get('worker') != str(body.get('instanceId') or ''):
        raise HTTPException(409, '本次执行已由另一个客户端接管')
    if run.state in ('succeeded', 'failed', 'cancelled', 'skipped'):
        await session.commit()
        return {'ok': True, 'state': run.state}
    keyed_start = state == 'starting' and (run.idempotency_key or '').startswith('manual-submission:')
    if keyed_start and (not ack_worker or not cid.strip() or cid != body.get('conversationId')):
        raise HTTPException(400, '缺少有效的执行端或普通会话标识')
    if keyed_start and run.state == 'running' and same_conversation:
        return {'ok': True, 'state': run.state}
    if state in ('running', 'succeeded') and not cid:
        raise HTTPException(400, '缺少普通会话标识')
    receipt.update(conversationId=cid, leaseUntil=datetime.now(timezone.utc).timestamp() + 300)
    if state != 'starting':
        receipt.pop('phase', None)
    if state in ('succeeded', 'failed', 'cancelled'):
        # A takeover marker is only needed while the run is still live. Once
        # the current worker settles the run, discard the old owner edge so a
        # later stale acknowledgement cannot be mistaken for a valid handoff.
        receipt.pop('previousWorker', None)
    if keyed_start:
        # Only the worker whose binding was durably committed may send the first prompt.
        if not await _update_manual_worker(session, run, run.receipt or {}, receipt,
                                           state=state, error='', finished_at=None):
            if run.state in ('succeeded', 'failed', 'cancelled', 'skipped'):
                return {'ok': True, 'state': run.state}
            raise HTTPException(409, '本次执行已变更，请查看原运行记录')
    else:
        run.receipt = receipt
    run.state = state
    # Older desktop releases may echo provider diagnostics. Store only known
    # product status messages; details stay in the local conversation.
    failure = str(body.get('error') or '')
    run.error = (failure if failure in PUBLIC_FAILURES else '自动化执行失败，请在执行电脑查看详情。') if state == 'failed' else ''
    run.finished_at = datetime.now(timezone.utc) if state in ('succeeded', 'failed', 'cancelled') else None
    # Only the latest occurrence controls the compact schedule card. Older
    # completions must not overwrite the state of a newer invocation.
    latest = await session.scalar(select(models.AiScheduleRun.id).where(
        models.AiScheduleRun.schedule_id == run.schedule_id
    ).order_by(models.AiScheduleRun.started_at.desc()).limit(1))
    if latest == run.id:
        from . import schedule_timing
        schedule = await schedule_timing.locked_schedule(session, run.schedule_id)
        if schedule is not None and schedule_timing.matches(schedule, run):
            schedule.last_error = run.error[:400]
    if run.finished_at:
        from . import schedule_content
        await schedule_content.release(session, run)
    await session.commit()
    return {'ok': True, 'state': state, **({
        'scheduleRunId': run_id, 'instanceId': ack_worker, 'conversationId': cid,
    } if keyed_start else {})}
