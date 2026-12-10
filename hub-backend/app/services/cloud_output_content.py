"""Verified cloud output bytes live on their execution endpoint.

The ordinary attachment id, relative name and digest remain a download index.
Record namespaces bind every immutable part to its owner and attachment id.
"""
import asyncio
import hashlib
from types import SimpleNamespace

from fastapi import HTTPException

from . import artifact_bytes, conversation_content, storage
from .runner_access_policy import content_transaction
from .runner_content_store import MAX_OBJECT


def _record(identifier, index):
    return f"output:{identifier}:{index}"


async def save(session, owner, runner, identifier, data, *, ref, file_id, digest):
    runner_id = runner.id
    parts = []
    for offset in range(0, max(1, len(data)), MAX_OBJECT):
        record = _record(identifier, len(parts))
        size = min(MAX_OBJECT, len(data) - offset)
        if "outputSnapshot1" in runner.caps:
            part_digest = digest
            if size != len(data):
                hasher = await asyncio.to_thread(hashlib.sha256, memoryview(data)[offset:offset + size])
                part_digest = hasher.hexdigest()
            pointer = {"schema": 1, "runnerId": runner_id, "scope": conversation_content.scope(owner, record),
                       "size": size, "sha256": part_digest}
            with content_transaction(session):
                reply = await runner.call("job.captureOutput", {"ref": ref, "fileId": file_id,
                    "offset": offset, "total": len(data), **pointer}, timeout=180)
            receipt = (reply or {}).get("data") or {}
            if (not (reply or {}).get("ok") or receipt.get("durable") is not True
                    or any(receipt.get(key) != pointer[key] for key in ("scope", "size", "sha256"))):
                raise HTTPException(503, "执行机尚未确认保存已校验的成果，请稍后重试")
        else:
            # Older content-capable Runners can persist the same verified bytes.
            pointer = await conversation_content.put(runner_id, owner, record,
                data[offset:offset + size], session=session, resume=True, endpoint=runner)
        parts.append(pointer)
    return {"owner": owner, "parts": parts}


def stored(row):
    return getattr(row, "backend", "") == "conversation"


async def stream(row, session):
    value = (row.evidence_meta or {}).get("outputContent") or {}
    owner, parts = value.get("owner"), value.get("parts")
    count_limit = (artifact_bytes.MAX_BYTES + MAX_OBJECT - 1) // MAX_OBJECT
    if (not owner or not isinstance(parts, list) or not parts or len(parts) > count_limit
            or any(not isinstance(part, dict) or part.get("runnerId") != parts[0].get("runnerId")
                   or type(part.get("size")) is not int or not 0 <= part["size"] <= MAX_OBJECT for part in parts)
            or sum(part["size"] for part in parts) != row.size):
        raise HTTPException(409, "云端成果索引不完整")
    await conversation_content.owned_endpoint(session, SimpleNamespace(user_ref=owner), parts[0]["runnerId"])
    for index, part in enumerate(parts):
        async for chunk in conversation_content.stream(part, owner, _record(row.id, index), session=session):
            yield chunk


async def read(row, session):
    if not stored(row):
        return await asyncio.to_thread(storage.get, row.storage_key, row.backend)
    return b"".join([chunk async for chunk in stream(row, session)])
