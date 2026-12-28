"""MCP import/export and authenticated device APIs."""
from __future__ import annotations

import uuid

from fastapi import APIRouter, Body, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_session
from ..deps import current_client
from ..models import Client
from ..services import (
    mcp_export,
    mcp_import,
    mcp_personal_write,
    mcp_servers,
    runner_hub,
)

router = APIRouter()
admin_router = APIRouter()


async def upload(file):
    try:
        return mcp_import.parse(await file.read(mcp_import._MAX_BYTES + 1), file.filename or "")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


personal_candidates = mcp_import.personal_candidates


@router.post("/mcp-servers/export")
async def export_personal(body: dict = Body(default_factory=dict),
                          client: Client = Depends(current_client)):
    try:
        result = mcp_export.personal(client.mcp_servers or [], body)
    except mcp_export.ExportError as exc:
        raise HTTPException(exc.status, str(exc)) from exc
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/mcp-servers/import/preview")
async def preview(file: UploadFile = File(...), client: Client = Depends(current_client),
                  session: AsyncSession = Depends(get_session)):
    parsed = personal_candidates(await upload(file))
    names = [r["name"] for r in [*mcp_servers.personal_load(client), *await mcp_servers.load(session)]]
    return mcp_import.public_preview(parsed, names)


@router.post("/mcp-servers/import")
async def import_personal(file: UploadFile = File(...), confirmed: bool = Query(False),
                          client: Client = Depends(current_client),
                          session: AsyncSession = Depends(get_session)):
    if not confirmed:
        raise HTTPException(400, "请先确认连接目标和权限范围；导入后保持停用")
    parsed = personal_candidates(await upload(file))
    await mcp_personal_write.lock_client(session, client)
    current = mcp_servers.personal_load(client)
    company = {r["name"].casefold() for r in await mcp_servers.load(session)}
    for item in parsed["items"]:
        item["row"]["id"] = str(uuid.uuid5(uuid.NAMESPACE_URL, client.id + parsed["checksum"] + item["name"]))
        if item["name"].casefold() in company:
            item["valid"] = False
    result = mcp_import.import_rows(parsed, current, max_total=20)
    if result["imported"]:
        try:
            await mcp_servers.personal_save(session, client, result["rows"])
            await session.commit()
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
    view = await mcp_servers.client_view(session, client)
    imported_names = {r["name"] for r in result["imported"]}
    # The editor needs the newly imported, credential-masked rows immediately
    # so the client can open a prefilled review form instead of making the user
    # find the connection and copy every field by hand.
    imported_rows = [row for row in view.get("personal", [])
                     if row.get("name") in imported_names]
    return {"ok": True, **view,
            "imported": [r["name"] for r in result["imported"]],
            "importedRows": imported_rows, "skipped": result["skipped"]}


@router.post("/mcp-servers/company/{server_id}/probe")
async def probe_company(server_id: str, client: Client = Depends(current_client),
                        session: AsyncSession = Depends(get_session)):
    spec = next((r for r in await mcp_servers.load(session)
                 if r["id"] == server_id and r.get("enabled")), None)
    if spec is None:
        raise HTTPException(404, "公司连接已停用或不存在")
    if spec["type"] != "http":
        runner = runner_hub.for_client(client.id)
        if runner is None:
            from ..services import connector_health
            return connector_health.result("offline")
    else:
        runner = None
    result = await mcp_servers.probe_managed(spec, preferred_runner=runner)
    # No raw response or credential-bearing target is returned.
    return {k: v for k, v in result.items() if k in (
        "ok", "error", "tools", "blockedTools", "discoveredTools", "missingEnabledTools", "runOn", "runnerHost",
        "authenticationTested", "connectivityTested", "connectionState", "checkedAt", "message", "verificationScope")}
