"""Hub-side references to durable endpoint content, never a body cache.

Callers must first authorize the owner and source execution. References are
bound to an owner, endpoint and logical record; no caller-selected paths exist.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import math
import re

from fastapi import HTTPException

from . import runner_hub
from .runner_content_store import CHUNK, MAX_OBJECT

CLOUD_TITLE = "云端会话"
CLOUD_ORIGINS = {"cloud-conversation", "conversation-handoff"}
OPTION_BODY_KEYS = ("instruction", "userText", "inputPreparation", "sourceGoal", "sourceTitle", "inputs")


class ContentEndpointUnavailable(HTTPException):
    """The endpoint or its read transport is temporarily unavailable."""


def is_cloud_task(task):
    return getattr(task, "origin", None) in CLOUD_ORIGINS


def supported(runner_id):
    runner = runner_hub.get(runner_id)
    return bool(runner and "conversationContent1" in getattr(runner, "caps", []))


def accepts_cloud_turns(runner):
    caps = getattr(runner, "caps", ())
    return "conversationContent1" in caps and "admit1" in caps


def require_cloud_execution(runner_id):
    if not accepts_cloud_turns(runner_hub.get(runner_id)):
        raise HTTPException(409, "请更新并连接云端执行机，确认会话存储和接单日志可正常写入，然后重试")


def metadata_only():
    from ..config import get_settings
    return get_settings().soduwork_conversation_metadata_only


def require_endpoint(runner_id):
    if metadata_only() and not supported(runner_id):
        raise HTTPException(409, "请更新并连接会话执行终端，Hub 已停用正文保存")


def require_cloud_endpoint(runner_id):
    if not supported(runner_id):
        raise HTTPException(409, "云端会话需要执行机保存正文，请更新并连接原执行机后重试")


async def save_message(receipt_id, payload, *, session):
    runner_id = payload["runnerId"]
    require_cloud_endpoint(runner_id)
    pointer = await put_json(runner_id, payload["ownerUserId"], "message:" + receipt_id, payload, session=session)
    return {**{key: payload.get(key, "") for key in ("schema", "ownerUserId", "ref", "runnerId", "runnerBootId")},
            "contentRef": pointer}


def admission_receipt(result):
    from . import execution_selection, turn_correlation
    receipt = turn_correlation.public(result)
    for key in ("ok", "queued", "duplicate", "uncertain"):
        if type(result.get(key)) is bool:
            receipt[key] = result[key]
    for key in ("round", "queuePosition", "acceptedSelectionRevision"):
        if type(result.get(key)) is int:
            receipt[key] = result[key]
    for field, states in (("delivery", ("queued", "accepted", "rejected", "uncertain")),
                          ("state", ("queued", "running", "completed", "failed", "cancelled")),
                          ("queueClass", ("interactive", "task", "automation")),
                          ("operation", ("dispatch", "comment"))):
        if result.get(field) in states:
            receipt[field] = result[field]
    for field in ("ref", "turnId", "messageId"):
        value = result.get(field)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,180}", value):
            receipt[field] = value
    if isinstance(result.get("acceptedSelection"), dict):
        try:
            receipt["acceptedSelection"] = execution_selection.normalize(result["acceptedSelection"])
        except execution_selection.SelectionError:
            pass
    if result.get("ok") is False and result.get("code") == "EXECUTION_SWITCH_BUSY":
        receipt.update(code="EXECUTION_SWITCH_BUSY", error="请等待当前轮次及排队消息完成后再切换")
    elif result.get("error"):
        receipt["error"] = "云端执行机未确认此操作，请查看执行机上的详细信息"
    return receipt


_USAGE_COUNTERS = frozenset("""
    input input_tokens prompt_tokens output output_tokens completion_tokens reasoning reasoning_tokens
    reasoningTokens output_reasoning_tokens cacheRead cache_read_tokens cache_read_input_tokens cached_input_tokens
    cacheWrite cache_write_tokens cache_creation_input_tokens cache_write_input_tokens total total_tokens totalTokens
    inputIncludesCache input_includes_cache cost cost_microusd costMicrousd costUsd costKnown cost_known
    requests requestCount api_calls turns rounds steps tool_calls duration_ms durationMs
""".split())


def numeric_usage(value):
    if not isinstance(value, dict):
        return {}
    result = {key: item for key, item in value.items() if key in _USAGE_COUNTERS
              and (isinstance(item, int) and 0 <= item < 2**63 or type(item) is float and math.isfinite(item))}
    if isinstance(value.get("costUsd"), str) and re.fullmatch(r"[0-9]{1,18}(?:\.[0-9]{1,30})?(?:[eE][+-]?[0-9]{1,2})?", value["costUsd"]):
        result["costUsd"] = value["costUsd"]
    if isinstance(value.get("cost"), dict):
        total = value["cost"].get("total")
        if isinstance(total, (int, float)) and math.isfinite(total):
            result["cost"] = {"total": total}
    if value.get("quality") in ("unknown", "estimated", "reported", "reconciled"):
        result["quality"] = value["quality"]
    if isinstance(value.get("currency"), str) and re.fullmatch("[A-Z]{3}", value["currency"]):
        result["currency"] = value["currency"]
    return result


def cloud_snapshot(snapshot):
    result = dict(snapshot)
    for key in ("tokens", "usage"):
        if key in result:
            result[key] = numeric_usage(result[key])
    result["workDir"] = ""
    result["failurePath"] = ""
    result["failureKind"] = "execution_failed" if result.get("failureKind") else ""
    result["error"] = "云端执行失败，请查看执行机上的详细信息" if result.get("error") else ""
    return result


async def save_options(runner_id, owner, record, options, *, session=None):
    """Keep execution selection metadata readable while moving user material."""
    require_cloud_endpoint(runner_id)
    body = {key: options[key] for key in OPTION_BODY_KEYS if key in options}
    if not body:
        return options
    pointer = await put_json(runner_id, owner, record, body, session=session)
    return {**{key: value for key, value in options.items() if key not in OPTION_BODY_KEYS}, "contentRef": pointer}


async def load_options(owner, record, options, *, session=None):
    if not options.get("contentRef"):
        return options
    body = await get_json(options["contentRef"], owner, record, session=session)
    return {**options, **body}


def scope(owner: str, record: str) -> str:
    if not owner or not record:
        raise ValueError("Conversation content requires an owner and record")
    return hashlib.sha256(json.dumps([owner, record], separators=(",", ":")).encode()).hexdigest()


def _runner(runner_id):
    runner = runner_hub.get(runner_id)
    if not runner or not runner.alive() or "conversationContent1" not in getattr(runner, "caps", []):
        raise ContentEndpointUnavailable(409, "会话存储终端未连接或需要更新，请连接原终端后重试")
    return runner


async def owned_endpoint(session, client, runner_id):
    """Authorize storage independently of Agent login, skills or dispatch load."""
    from sqlalchemy import select
    from ..automation_models import RunnerNode
    from ..models import Client
    if not client.user_ref:
        raise HTTPException(403, "请先登录当前账号")
    node = await session.scalar(select(RunnerNode).where(RunnerNode.id == runner_id)
        .execution_options(populate_existing=True))
    if not node or node.auth_state == "revoked" or node.management_state in {"retired", "pending_setup"}:
        raise HTTPException(409, "原会话存储终端暂不可用，请恢复连接后重试")
    if node.owner_user_id:
        allowed = node.owner_user_id == client.user_ref
    else:
        source = await session.scalar(select(Client).where(Client.id == node.client_id)
            .execution_options(populate_existing=True)) if node.client_id else None
        allowed = bool(source and source.auth_state == "active" and source.user_ref == client.user_ref)
    if not allowed:
        raise HTTPException(403, "原会话存储终端不属于当前账号")
    runner = _runner(runner_id)
    if (str(getattr(runner, "owner_user_id", "") or "") != str(node.owner_user_id or "")
            or str(getattr(runner, "client_id", "") or "") != str(node.client_id or "")):
        raise HTTPException(409, "会话存储终端归属已变化，请刷新后重试")
    return runner


async def _call(runner, op, body, session=None):
    from .runner_access_policy import content_transaction
    from .session_read_budget import deadline_active
    with content_transaction(session):
        reply = await runner.call(op, body, timeout=30)
    if deadline_active() and (not isinstance(reply, dict) or reply.get("ok") is not True):
        raise TimeoutError("Session read deadline reached")
    if not isinstance(reply, dict) or reply.get("ok") is not True or not isinstance(reply.get("data"), dict):
        if (op == "content.read" and isinstance(reply, dict) and reply.get("ok") is False
                and reply.get("code") in ("RUNNER_NOT_READY", "RUNNER_ACK_TIMEOUT",
                                          "RUNNER_CONNECTION_ERROR", "RUNNER_OWNER_CHANGED",
                                          "CLUSTER_RUNNER_UNAVAILABLE")):
            raise ContentEndpointUnavailable(503, "会话正文尚未获得终端持久化确认，请重试")
        raise HTTPException(503, "会话正文尚未获得终端持久化确认，请重试")
    return reply["data"]


async def put(runner_id: str, owner: str, record: str, value: bytes, *, session=None, resume=False, endpoint=None) -> dict:
    if not isinstance(value, bytes) or len(value) > MAX_OBJECT:
        raise HTTPException(413, "会话正文超过单次传输上限")
    runner = endpoint or _runner(runner_id)
    if endpoint is not None and endpoint.id != runner_id:
        raise HTTPException(409, "会话执行机归属已变化")
    hasher = await asyncio.to_thread(hashlib.sha256, value) if len(value) >= 1024 * 1024 else hashlib.sha256(value)
    digest, namespace = hasher.hexdigest(), scope(owner, record)
    pointer = {"schema": 1, "runnerId": runner_id, "scope": namespace, "sha256": digest, "size": len(value)}
    if resume:
        saved = await _call(runner, "content.status", {"scope": namespace, "sha256": digest}, session)
        if saved.get("durable") is True:
            if any(saved.get(key) != pointer[key] for key in ("scope", "sha256", "size")):
                raise HTTPException(502, "终端返回的会话持久化回执不匹配")
            return pointer
    for offset in range(0, max(1, len(value)), CHUNK):
        chunk = value[offset:offset + CHUNK]
        receipt = await _call(runner, "content.put", {"scope": namespace, "sha256": digest,
            "size": len(value), "offset": offset, "b64": base64.b64encode(chunk).decode("ascii")}, session)
        if receipt.get("offset") != offset or receipt.get("size") != len(chunk):
            raise HTTPException(502, "终端返回的会话分片回执不匹配")
    receipt = await _call(runner, "content.seal", {"scope": namespace, "sha256": digest}, session)
    if (receipt.get("durable") is not True or receipt.get("sha256") != digest
            or receipt.get("scope") != namespace or receipt.get("size") != len(value)):
        raise HTTPException(502, "终端返回的会话持久化回执不匹配")
    return pointer


async def stream(pointer: dict, owner: str, record: str, *, session=None):
    if (not isinstance(pointer, dict) or pointer.get("schema") != 1
            or pointer.get("scope") != scope(owner, record)
            or type(pointer.get("size")) is not int or not 0 <= pointer["size"] <= MAX_OBJECT):
        raise HTTPException(409, "会话正文引用与当前账号不匹配")
    runner = _runner(pointer.get("runnerId"))
    checksum = hashlib.sha256()
    for offset in range(0, max(1, pointer["size"]), CHUNK):
        receipt = await _call(runner, "content.read", {"scope": pointer["scope"],
            "sha256": pointer["sha256"], "offset": offset}, session)
        if any(receipt.get(key) != pointer[key] for key in ("scope", "sha256", "size")) or receipt.get("offset") != offset:
            raise HTTPException(502, "终端返回的会话正文与请求不匹配")
        try:
            if not isinstance(receipt.get("b64"), str) or len(receipt["b64"]) > ((CHUNK + 2) // 3) * 4:
                raise ValueError("Oversized content chunk")
            data = base64.b64decode(receipt["b64"], validate=True)
        except (KeyError, ValueError):
            raise HTTPException(502, "终端返回的会话正文格式无效") from None
        if len(data) != min(CHUNK, pointer["size"] - offset):
            raise HTTPException(502, "终端返回的会话正文不完整")
        checksum.update(data)
        yield data
    if checksum.hexdigest() != pointer["sha256"]:
        raise HTTPException(502, "会话正文校验失败")


async def get(pointer: dict, owner: str, record: str, *, session=None) -> bytes:
    return b"".join([chunk async for chunk in stream(pointer, owner, record, session=session)])


async def discard_upload(runner_id, owner, record, digest, *, session):
    from types import SimpleNamespace
    endpoint = await owned_endpoint(session, SimpleNamespace(user_ref=owner), runner_id)
    namespace = scope(owner, record)
    result = await _call(endpoint, "content.discardUpload", {
        "owner": owner, "record": record, "scope": namespace, "sha256": digest}, session)
    if result.get("discarded") is not True or result.get("scope") != namespace or result.get("sha256") != digest:
        raise HTTPException(502, "执行终端没有确认清理未使用的上传")


async def put_json(runner_id, owner, record, value, *, session=None, resume=False):
    data = await asyncio.to_thread(lambda: json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf8"))
    return await put(runner_id, owner, record, data, session=session, resume=resume)


async def get_json(pointer, owner, record, *, session=None):
    data = await get(pointer, owner, record, session=session)
    return await asyncio.to_thread(json.loads, data)
