"""Shared schedule request and response contract for both authorization views.

Authorization and owner selection remain in each router. Timestamp formatting is
provided by the caller to preserve the existing tolerant personal view.
"""
from fastapi import HTTPException
import re

from .input_validation import parse_integer


def schedule_payload(s, *, timestamp, administrative=False) -> dict:
    from datetime import datetime, timezone
    from ..services import schedules as sch
    from ..services.schedule_run_contracts import (
        clean_schedule_model_reference, schedule_model_source,
    )
    # Automation is a plain conversation. Enterprise workflow bindings are not
    # exposed, while a personal plugin remains an ordinary-chat plugin resolved
    # by the owner desktop.
    # A finite custom rule can still have a pending first occurrence after its
    # wall time. Use the same durable origin as due(), not the response clock.
    origin = s.last_run_at or (s.created_at if s.every == "custom" else None)
    next_at = sch.next_run_instant(s, origin)
    end_date = str(getattr(s, "end_date", None) or "")
    current = datetime.now(timezone.utc)
    # Historical retries remain recorded, but expired work is no longer pending.
    retry_at = s.next_retry_at if sch.schedule_timing.retry_within_dates(s, s.next_retry_at, current) else None
    if s.every not in ("once", "custom") and end_date and current.astimezone(sch.schedule_zone(s)).date().isoformat() > end_date:
        pending = sch.next_run_instant(s, s.last_run_at or s.created_at)
        next_at = pending if sch.calendar_window_allows(s, current, pending) else None
    next_local = next_at.astimezone(sch.schedule_zone(s)) if next_at else None
    personal_key = str(getattr(s, "personal_plugin_key", "") or "")
    personal_policy = str(getattr(s, "personal_plugin_version_policy", "latest") or "latest")
    personal_version = str(getattr(s, "personal_plugin_version", "") or "")
    personal_checksum = str(getattr(s, "personal_plugin_checksum", "") or "")
    # Old rows may retain version metadata after their personal plugin was
    # cleared. Do not advertise a phantom pinned plugin to a new editor.
    if not personal_key:
        personal_policy, personal_version, personal_checksum = "latest", "", ""
    weekdays = sch.schedule_timing.clean_weekdays(getattr(s, "weekdays", None))
    if s.every == "weekly" and not weekdays:
        weekdays = sch.schedule_timing.clean_weekdays(getattr(s, "weekday", None))
    model_source = schedule_model_source(s)
    model_name = ("" if model_source == "device" else
                  clean_schedule_model_reference(getattr(s, "model_name", "")))
    payload = {"id": s.id, "title": s.title, "note": s.note, "every": s.every,
            "runAt": timestamp(getattr(s, "run_at", None)),
            "onceFired": bool(getattr(s, "once_fired", False)),
            "atHour": s.at_hour, "atMinute": s.at_minute, "weekday": s.weekday,
            "customRule": str(getattr(s, "custom_rule", "") or ""),
            "weekdays": weekdays,
            "monthDays": sch.schedule_timing.clean_month_days(getattr(s, "month_days", None)),
            "monthDayPolicy": str(getattr(s, "month_day_policy", "skip") or "skip"),
            "startDate": str(getattr(s, "start_date", None) or ""),
            "endDate": str(getattr(s, "end_date", None) or ""),
            "timeZone": sch.clean_time_zone(s.time_zone),
            "assigneeId": s.assignee_id, "assigneeType": s.assignee_type,
            "targetDesktopId": str(getattr(s, "target_desktop_id", "") or ""),
            # A device-owned model name never crosses the Hub boundary. The
            # source marker is enough for clients to enforce fail-closed use.
            "modelName": model_name,
            "modelSource": model_source,
            "repoId": s.repo_id, "flow": False, "enabled": bool(s.enabled),
            "pluginBindingId": "",
            "personalPluginKey": personal_key,
            "personalPluginVersionPolicy": personal_policy,
            "personalPluginVersion": personal_version,
            "personalPluginChecksum": personal_checksum,
            "pluginInputs": sch.clean_plugin_inputs(
                getattr(s, "plugin_inputs", {}) or {}),
            "executionMode": ("personal" if personal_key else "direct"),
            "requiredCapabilities": list(s.required_capabilities or []),
            "retryLimit": int(s.retry_limit or 0),
            "retryDelayMinutes": int(s.retry_delay_minutes or 5),
            "retryCount": int(s.retry_count or 0),
            "nextRetryAt": timestamp(retry_at),
            "retrying": bool(retry_at),
            "lastRunAt": timestamp(s.last_run_at), "lastTaskId": "",
            "lastError": s.last_error,
            "nextRunAt": timestamp(next_at),
            "nextRunLocal": next_local.strftime("%Y-%m-%d %H:%M") if next_local else ""}

    payload["sourceApp"] = dict(getattr(s,"source_app",None) or {})
    from ..services.schedule_requirement_source import public as public_requirement_source
    payload["sourceRequirement"] = public_requirement_source(getattr(s, "source_requirement", None))
    if administrative:
        payload.update(ownerClientId=s.owner_client_id, createdByName=s.created_by_name)
    return payload


def apply_schedule_update(s, body: dict) -> None:
    """Apply only supplied schedule fields after validating their shape and length."""
    from ..services import schedules as sch, schedule_timing
    # Validate request numbers before touching even an attached ORM instance.
    # Existing clients may send decimal strings, nulls and empty strings; only
    # those documented empty values use defaults, never booleans or containers.
    body = dict(body)
    numbers = {}
    for key, default in (("atHour", 0), ("atMinute", 0), ("weekday", 1),
                         ("retryLimit", 0), ("retryDelayMinutes", 5)):
        if key in body:
            raw = body[key]
            value = parse_integer(raw, field=key, default=default)
            # Preserve the previous numeric-zero default for this field. A
            # string "0" remains an explicit value and is clamped to one below.
            if key == "retryDelayMinutes" and type(raw) is int and raw == 0:
                value = default
            numbers[key] = value
    for key in ("weekdays", "monthDays"):
        if key in body and body[key] is not None and body[key] != "":
            values = body[key] if isinstance(body[key], list) else [body[key]]
            body[key] = [parse_integer(value, field=key) for value in values]
    if "timeZone" in body:
        try:
            body["timeZone"] = sch.validate_time_zone(body["timeZone"])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
    once_edit = getattr(s, "every", "") == "once" or body.get("every") == "once"
    before_execution = schedule_timing.execution_snapshot(s) if once_edit else None
    before_timing = schedule_timing.snapshot(s)
    if "title" in body:
        s.title = str(body.get("title") or "").strip()[:200]
    if "note" in body:
        from ..services.conversation_turns import execution_instruction
        s.note = execution_instruction(body.get("note"))
    if "atHour" in body:
        s.at_hour = max(0, min(23, numbers["atHour"]))
    if "atMinute" in body:
        s.at_minute = max(0, min(59, numbers["atMinute"]))
    if "weekday" in body:
        s.weekday = max(1, min(7, numbers["weekday"]))
    if "timeZone" in body:
        s.time_zone = body["timeZone"]
    if "targetDesktopId" in body:
        target = body["targetDesktopId"]
        if not isinstance(target, str) or len(target) > 64:
            raise HTTPException(400, "目标电脑标识无效")
        s.target_desktop_id = target.strip()
    elif "assigneeId" in body and body["assigneeId"] != s.assignee_id:
        s.target_desktop_id = ""
    from ..agent_catalog import LOCAL_DIALOGUE_ONLY
    if str(body.get("assigneeId") or "").strip().lower().split(":")[-1] in LOCAL_DIALOGUE_ONLY:
        raise HTTPException(400, "所选底座仅支持本机对话，不能配置自动化任务。")
    for k, f in (("assigneeId", "assignee_id"), ("assigneeType", "assignee_type"),
                 ("repoId", "repo_id"), ("ownerClientId", "owner_client_id")):
        if k in body:
            setattr(s, f, str(body.get(k) or "").strip()[:64])
    if "modelSource" in body or "modelName" in body:
        from ..services.schedule_run_contracts import (
            clean_schedule_model_reference, clean_schedule_model_source,
            is_local_model_reference,
        )
        raw_model = str(body.get("modelName") or "").strip()
        explicit_source = "modelSource" in body
        try:
            if explicit_source:
                source = clean_schedule_model_source(body.get("modelSource"))
            elif is_local_model_reference(raw_model):
                source = "device"
            elif (not raw_model and
                  str(getattr(s, "model_source", "") or "").strip().lower() == "device"):
                # Older clients receive a redacted device modelName and may
                # send that blank value back without the source marker. Keep
                # the existing device-owned selection until a current client
                # explicitly chooses a managed model/source.
                source = "device"
            else:
                # A supplied model name is an explicit managed selection. This
                # also makes clearing a previous device selection unambiguous.
                source = "managed"
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if source == "device":
            target_assignee = str(body.get("assigneeId", getattr(s, "assignee_id", "")) or "").strip()
            runtime_id = ""
            if target_assignee.startswith("local:"):
                runtime_id = target_assignee.removeprefix("local:")
            else:
                match = re.fullmatch(r"runner:[^:]+:([a-z][a-z0-9-]{0,39})", target_assignee)
                runtime_id = match.group(1) if match else ""
            from ..agent_catalog import DISPATCH_AGENTS as AGENTS
            if not runtime_id or AGENTS.get(runtime_id, {}).get("modelMode") != "managed":
                raise HTTPException(status_code=400,
                                    detail="本地模型只能绑定本机托管型执行底座")
            if raw_model and not is_local_model_reference(raw_model):
                raise HTTPException(status_code=400,
                                    detail="本地模型只允许保存设备模型来源标记")
            s.model_name = ""
        else:
            if is_local_model_reference(raw_model):
                raise HTTPException(status_code=400,
                                    detail="本地模型不能写入 Hub 模型名称")
            s.model_name = clean_schedule_model_reference(raw_model)[:300]
        s.model_source = source
    # Enterprise workflow bindings remain retired from the ordinary-conversation
    # contract. Personal plugins run in the same chat through the local worker,
    # so preserve their verifiable snapshot when supplied by the editor.
    s.flow = False
    s.plugin_binding_id = ""
    try:
        if "pluginInputs" in body:
            s.plugin_inputs = sch.clean_plugin_inputs(body.get("pluginInputs"))
        # Partial updates (for example enable/disable) must not erase the
        # selected personal-plugin parameters that were saved by the editor.
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    previous_personal_key = str(getattr(s, "personal_plugin_key", "") or "")
    from ..services.schedule_run_contracts import (
        clean_personal_plugin_checksum, clean_personal_plugin_key,
        clean_personal_plugin_version, clean_personal_plugin_version_policy,
    )
    if any(key in body for key in ("personalPluginKey", "personalPluginVersionPolicy",
                                   "personalPluginVersion", "personalPluginChecksum")):
        try:
            key_supplied = "personalPluginKey" in body
            next_key = clean_personal_plugin_key(body.get(
                "personalPluginKey", getattr(s, "personal_plugin_key", "")))
            key_changed = key_supplied and next_key != previous_personal_key
            s.personal_plugin_key = next_key
            # A key-only partial update starts a new plugin snapshot. Do not
            # attach the previous plugin's pinned version/checksum to it.
            snapshot = body if key_changed else {
                "personalPluginVersionPolicy": body.get(
                    "personalPluginVersionPolicy",
                    getattr(s, "personal_plugin_version_policy", "latest")),
                "personalPluginVersion": body.get(
                    "personalPluginVersion", getattr(s, "personal_plugin_version", "")),
                "personalPluginChecksum": body.get(
                    "personalPluginChecksum", getattr(s, "personal_plugin_checksum", "")),
            }
            s.personal_plugin_version_policy = clean_personal_plugin_version_policy(
                snapshot.get("personalPluginVersionPolicy", "latest"))
            s.personal_plugin_version = clean_personal_plugin_version(
                snapshot.get("personalPluginVersion", ""))
            s.personal_plugin_checksum = clean_personal_plugin_checksum(
                snapshot.get("personalPluginChecksum", ""))
            if not s.personal_plugin_key:
                s.personal_plugin_version_policy = "latest"
                s.personal_plugin_version = ""
                s.personal_plugin_checksum = ""
            elif s.personal_plugin_version_policy == "pinned" and (
                    not s.personal_plugin_version or not s.personal_plugin_checksum):
                raise ValueError("固定个人插件版本需要同时保存版本号和校验值，请重新选择该插件")
            elif s.personal_plugin_version_policy == "latest":
                s.personal_plugin_version = ""
                s.personal_plugin_checksum = ""
            # Plugin inputs belong to the selected personal plugin. A caller
            # changing or clearing that key without an explicit replacement
            # must not leave the previous method's parameters attached to a
            # later ordinary prompt.
            if (key_changed and
                    "pluginInputs" not in body):
                s.plugin_inputs = {}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    if "requiredCapabilities" in body:
        s.required_capabilities = sch.clean_required_capabilities(
            body.get("requiredCapabilities"))
    if "retryLimit" in body:
        s.retry_limit = max(0, min(10, numbers["retryLimit"]))
    if "retryDelayMinutes" in body:
        s.retry_delay_minutes = max(
            1, min(1440, numbers["retryDelayMinutes"]))
    if any(key in body for key in ("assigneeId", "modelName", "modelSource", "requiredCapabilities",
                                   "personalPluginKey", "personalPluginVersionPolicy",
                                   "personalPluginVersion", "personalPluginChecksum")) and (
            not once_edit or before_execution != schedule_timing.execution_snapshot(s)):
        s.retry_count, s.next_retry_at = 0, None
    if "enabled" in body:
        s.enabled = bool(body.get("enabled"))
    try:
        schedule_timing.apply(s, body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    after_timing = schedule_timing.snapshot(s)
    if before_timing != after_timing and not once_edit:
        s.retry_count, s.next_retry_at = 0, None
