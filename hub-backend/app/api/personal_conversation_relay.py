"""Retired Hub dispatch responses and access to existing personal conversation receipts."""
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy import update

from ..account_conversation_models import AccountConversation
from ..account_conversation_models import PersonalConversationRelay as Relay
from ..db import get_session
from ..deps import current_client, identity_only
from ..models import Client

router = APIRouter(prefix="/api/v1/personal-conversation-relay", tags=["account-conversations"])


def now():
    return datetime.now(timezone.utc)


def utc(value):
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def owner(client):
    if not client.user_ref or client.auth_state != "active":
        raise HTTPException(403, "请先登录当前账号")
    return str(client.user_ref)


async def _check_receipt_owner(session, client, cid):
    row = await session.get(AccountConversation, cid)
    if not row or row.owner_user_id != owner(client):
        raise HTTPException(404, "会话不存在或当前账号无权访问")
    source = await session.get(Client, row.source_client_id)
    if not source or source.auth_state != "active" or source.user_ref != row.owner_user_id:
        raise HTTPException(403, "来源电脑的账号归属已变化")


def public(row):
    return {"id": row.id, "requestId": row.request_id, "conversationId": row.conversation_id,
            "targetClientId": row.source_client_id, "phase": row.phase, "reason": row.reason,
            "nativeSession": True}


async def expire(session, row):
    if row.phase == "prepared" and utc(row.expires_at) <= now():
        await session.execute(update(Relay).where(Relay.id == row.id, Relay.phase == "prepared").values(
            phase="rejected", reason="旧接力请求已过期，未自动执行", active_conversation_id=None))
        await session.commit()
        await session.refresh(row)
    return row


@router.get("/targets/{cid}", deprecated=True)
async def target(cid: str, client=Depends(current_client), session=Depends(get_session)):
    owner(client)
    raise HTTPException(410, "本机会话仅支持设备直连；Hub 不再定位来源电脑")


@router.post("/requests/{request_id}", deprecated=True)
async def prepare(request_id: str, body: dict = Body(...), client=Depends(current_client), session=Depends(get_session)):
    owner(client)
    raise HTTPException(410, "本机会话仅支持设备直连；Hub 不再创建或重发续聊")


@router.get("/requests/{request_id}")
async def status(request_id: str, client=Depends(current_client), session=Depends(get_session)):
    rid = str(uuid.uuid5(uuid.NAMESPACE_URL, "personal-relay:" + client.id + ":" + request_id))
    row = await session.get(Relay, rid)
    if not row or row.owner_user_id != owner(client):
        raise HTTPException(404, "未找到接力回执")
    await _check_receipt_owner(session, client, row.conversation_id)
    return public(await expire(session, row))


@router.post("/requests/{request_id}/resolve")
async def resolve(request_id: str, body: dict = Body(...), client=Depends(current_client), session=Depends(get_session)):
    rid = str(uuid.uuid5(uuid.NAMESPACE_URL, "personal-relay:" + client.id + ":" + request_id))
    row = await session.get(Relay, rid)
    if not row or row.owner_user_id != owner(client):
        raise HTTPException(404, "未找到接力回执")
    if set(body) != {"checkedOnSourcePC"} or body["checkedOnSourcePC"] is not True:
        raise HTTPException(422, "请先在来源电脑核对实际发送结果")
    await _check_receipt_owner(session, client, row.conversation_id)
    if row.phase == "closed":
        return public(row)
    # The retired upload no longer refreshes the source's last recorded state.
    # Explicit confirmation can only close an uncertain receipt, never send a turn.
    if row.phase != "uncertain":
        raise HTTPException(409, "只能关闭发送结果待核实的历史回执")
    result = await session.execute(update(Relay).where(Relay.id == rid, Relay.phase == "uncertain").values(
        phase="closed", active_conversation_id=None, reason="用户已在来源电脑核对并关闭回执；未重新发送"))
    await session.commit()
    if result.rowcount != 1:
        raise HTTPException(409, "回执已变化，请重新核对")
    await session.refresh(row)
    return public(row)


@router.post("/poll", deprecated=True)
@identity_only
async def poll(client=Depends(current_client), session=Depends(get_session), body: dict = Body(default_factory=dict)):
    owner(client)
    # Upgrade never releases old prepared/claimed instructions for execution.
    return {"requests": [], "discoveryProtocol": 1, "syncDisabled": True}


@router.post("/claims/{rid}", deprecated=True)
async def claim(rid: str, client=Depends(current_client), session=Depends(get_session)):
    owner(client)
    raise HTTPException(410, "Hub 接力执行已停用；请在来源电脑核对历史回执")


@router.post("/acks/{rid}")
async def acknowledge(rid: str, body: dict = Body(...), client=Depends(current_client), session=Depends(get_session)):
    row = await session.get(Relay, rid)
    if not row or row.source_client_id != client.id or row.owner_user_id != owner(client):
        raise HTTPException(404, "接力请求不可访问")
    await _check_receipt_owner(session, client, row.conversation_id)
    phase = body.get("phase")
    if phase not in {"accepted", "rejected", "uncertain"} or set(body) - {"phase", "reason"}:
        raise HTTPException(422, "接力回执不正确")
    reason = body.get("reason", "")
    if not isinstance(reason, str):
        raise HTTPException(422, "回执说明不正确")
    if row.phase in {"accepted", "rejected"}:
        if phase != row.phase:
            raise HTTPException(409, "接力回执已固定")
        return public(row)
    if row.phase != "claimed":
        raise HTTPException(409, "仅可确认曾由来源电脑领取的历史请求")
    # Uncertainty never grants permission to retry the external side effect.
    result = await session.execute(update(Relay).where(Relay.id == rid, Relay.phase == "claimed").values(
        phase=phase, reason={"accepted": "来源电脑已确认历史消息被接收", "rejected": "来源电脑已确认历史消息未被接收", "uncertain": "历史发送结果待在来源电脑核实；不会自动重发"}[phase], active_conversation_id=row.conversation_id if phase == "uncertain" else None))
    await session.commit()
    await session.refresh(row)
    if result.rowcount != 1 and row.phase != phase:
        raise HTTPException(409, "接力回执已固定")
    return public(row)
