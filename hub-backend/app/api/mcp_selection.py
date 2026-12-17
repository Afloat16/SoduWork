"""Apply connector selection intent without replacing connection configuration."""
from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_session
from ..deps import current_client
from ..models import Client
from ..services import mcp_servers, mcp_tags, skill_preferences, skills

router = APIRouter()


async def _edit_tags(session, client, server_id, body, *, company):
    if set(body) - {"tags", "originalTags"}:
        raise HTTPException(400, "此操作只能修改个人连接标签")
    try:
        tags = mcp_tags.normalize(body.get("tags"))
        expected = mcp_tags.normalize(body["originalTags"]) if "originalTags" in body else None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    # A no-op update also acquires the write lock on SQLite. Recheck device
    # ownership before merging a private label into the latest settings.
    lock = await session.execute(update(Client).where(
        Client.id == client.id, Client.user_ref == client.user_ref, Client.auth_version == client.auth_version,
        Client.auth_state == "active").values(id=Client.id).execution_options(synchronize_session=False))
    if lock.rowcount != 1:
        raise HTTPException(401, "设备授权已变化，请重新登录")
    await session.refresh(client)
    rows = (mcp_tags.company_view(client, await mcp_servers.load(session))
            if company else list(client.mcp_servers or []))
    matches = [i for i, row in enumerate(rows) if isinstance(row, dict) and row.get("id") == server_id]
    if not matches:
        raise HTTPException(404, "连接不存在或无权修改")
    if len(matches) > 1:
        raise HTTPException(409, "连接标识重复，请先刷新目录")
    index = matches[0]
    current = rows[index]
    if company and (not current.get("enabled") or not mcp_servers._usable(current)
                    or current["name"] not in (client.mcp_enabled or [])):
        raise HTTPException(403, "请先选用当前公司连接")
    if expected is not None and current.get("tags", []) not in (expected, tags):
        raise HTTPException(409, "连接标签已在其他位置修改，请刷新后重试")
    # Preserve raw credentials, OAuth bindings, legacy fields and sibling rows.
    rows[index] = {**current, "tags": tags}
    if company:
        mcp_tags.store_company(client, rows)
    else:
        client.mcp_servers = rows
    await session.commit()
    return {"ok": True, **await mcp_servers.client_view(session, client)}


@router.patch("/mcp-servers/{server_id}/tags")
async def edit_mcp_tags(server_id: str, body: dict = Body(default_factory=dict),
                        client: Client = Depends(current_client),
                        session: AsyncSession = Depends(get_session)):
    return await _edit_tags(session, client, server_id, body, company=False)


@router.patch("/mcp-servers/company/{server_id}/tags")
async def edit_company_tags(server_id: str, body: dict = Body(default_factory=dict),
                            client: Client = Depends(current_client),
                            session: AsyncSession = Depends(get_session)):
    return await _edit_tags(session, client, server_id, body, company=True)


@router.patch("/mcp-servers/selection")
async def select_mcp_servers(body: dict = Body(default_factory=dict),
                             client: Client = Depends(current_client),
                             session: AsyncSession = Depends(get_session)):
    changes = body.get("changes")
    if not isinstance(changes, list) or not 1 <= len(changes) <= 50:
        raise HTTPException(400, "请选择需要启用或停用的连接器")
    for item in changes:
        if (not isinstance(item, dict) or item.get("kind") not in ("personal", "company")
                or not isinstance(item.get("id"), str) or not item["id"]
                or len(item["id"]) > 200 or type(item.get("enabled")) is not bool):
            raise HTTPException(400, "连接器选择格式不正确")
    await session.refresh(client, with_for_update=True)
    view = await mcp_servers.client_view(session, client)
    personal_ids = {row["id"] for row in view["personal"]}
    company_names = {row["name"] for row in view["company"]}
    # Validate the whole batch before mutation. Never revive a removed connection.
    for item in changes:
        available = personal_ids if item["kind"] == "personal" else company_names
        if item["id"] not in available:
            raise HTTPException(409, "连接器已变更或不可用，请刷新目录后重试")
    rows = list(client.mcp_servers or [])
    selected = set(client.mcp_enabled or [])
    for item in changes:
        if item["kind"] == "personal":
            rows = [{**row, "enabled": item["enabled"]}
                    if isinstance(row, dict) and row.get("id") == item["id"] else row
                    for row in rows]
        elif item["enabled"]:
            selected.add(item["id"])
        else:
            selected.discard(item["id"])
    if len(selected & company_names) > 30:
        raise HTTPException(400, "最多同时选择 30 个公司连接器")
    client.mcp_servers = rows
    client.mcp_enabled = sorted(selected)
    warning = ""
    if any(item["enabled"] for item in changes):
        try:
            cfg = await skills.load_cfg(session)
        except skills.PolicyChanged as exc:
            raise HTTPException(409, detail=str(exc)) from exc
        if "mcp-tools" in set(cfg.get("allowed") or []):
            skill_preferences.enable(client, "mcp-tools")
        else:
            warning = "连接已保存，但管理员尚未开放 mcp-tools，任务暂时不能调用"
    await session.commit()
    return {"ok": True, **await mcp_servers.client_view(session, client), "warning": warning}
