"""Move event bodies to the endpoint while retaining Hub ordering and receipts."""
from __future__ import annotations

import hashlib
import json
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import select

from ..models import Task
from . import conversation_content

METADATA = {"seg", "round", "admissionKey", "admissionStartSeq", "turnState",
            "sourceId", "callId", "isError", "streamId", "done", "delta",
            "usage", "usageScope", "toolKind", "sentAt", "state", "phase"}


async def externalize(session, execution, values, *, task=None):
    if not values:
        return values
    if task is None:
        task = (await session.execute(select(Task.origin, Task.owner_user_id, Task.work_routing)
            .where(Task.id == execution.task_id))).one_or_none()
    from .dispatch_instructions import desktop_execution
    private = conversation_content.is_cloud_task(task) or desktop_execution(task, execution)
    if private:
        conversation_content.require_cloud_endpoint(execution.runner_id)
    else:
        conversation_content.require_endpoint(execution.runner_id)
        if not conversation_content.supported(execution.runner_id):
            return values
    owner = getattr(task, "owner_user_id", None)
    if not owner and conversation_content.is_cloud_task(task):
        # Pre-account-index cloud tasks can still prove their original owner
        # from the immutable handoff and its active source device.
        from sqlalchemy import or_

        from ..conversation_handoff_models import ConversationHandoff as Handoff
        from ..models import Client
        owner = await session.scalar(select(Handoff.owner_user_id).join(Task, Task.id == Handoff.task_id)
            .join(Client, Client.id == Task.owner_client_id).where(Task.id == execution.task_id,
                Handoff.owner_client_id == Client.id, Handoff.owner_user_id == Client.user_ref,
                Client.auth_state == "active", or_(Task.created_by.is_(None), Task.created_by == "",
                                                     Task.created_by == Handoff.owner_user_id)))
    if not owner:
        if private or conversation_content.metadata_only():
            raise HTTPException(409, "旧执行记录缺少归属，请先完成迁移归属核对")
        # Legacy unowned jobs need an explicit administrator migration target.
        return values
    bodies = [{"seq": item["seq"], "text": item["text"], "detail": item["detail"]} for item in values]
    if private:
        for body, item in zip(bodies, values):
            body.update(tool=item["tool"], kind=item["kind"])
    checksum = hashlib.sha256(json.dumps(bodies, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    record = "events:" + execution.id + ":" + checksum
    pointer = await conversation_content.put_json(execution.runner_id, owner, record, bodies, session=session)
    # Cloud replay reconstructs all display fields from its endpoint. Keep only
    # the ordering/turn evidence used by Hub receipt and settlement queries.
    keys = {"round", "seg", "admissionKey", "admissionStartSeq", "turnState"} if private else METADATA
    return [{**item, **({"tool": "", "kind": item["kind"] if item["kind"] in ("user", "say", "turn-end") else "out"}
                       if private else {}), "text": "", "detail": {
        **{key: value for key, value in item["detail"].items() if key in keys},
        "contentRef": {**pointer, "record": record, "ownerUserId": owner, "index": index},
    }} for index, item in enumerate(values)]


async def hydrate(rows, *, strict=True, session=None):
    cache, result = {}, []
    for row in rows:
        pointer = (row.detail or {}).get("contentRef")
        if not pointer:
            result.append(row)
            continue
        key = (pointer.get("runnerId"), pointer.get("scope"), pointer.get("sha256"))
        try:
            if key not in cache:
                cache[key] = await conversation_content.get_json(pointer, pointer["ownerUserId"], pointer["record"], session=session)
            body = cache[key][pointer["index"]]
            if body["seq"] != row.seq:
                raise HTTPException(502, "终端会话事件顺序不匹配")
            result.append(SimpleNamespace(seq=row.seq, kind=body.get("kind", row.kind), tool=body.get("tool", row.tool),
                text=body["text"], detail=body["detail"], at=row.at))
        except (HTTPException, KeyError, IndexError, TypeError, ValueError) as error:
            if strict:
                if isinstance(error, HTTPException):
                    raise
                raise HTTPException(502, "终端返回的会话事件格式无效") from None
            result.append(SimpleNamespace(seq=row.seq, kind=row.kind, tool=row.tool,
                text="", detail={**row.detail, "contentUnavailable": True}, at=row.at))
    return result
