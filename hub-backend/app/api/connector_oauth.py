"""Client account sign-in endpoints return authorization references, never access or refresh
tokens.
"""
from fastapi import APIRouter, Body, Depends, HTTPException, Query
from fastapi.responses import HTMLResponse, JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession
from ..db import get_session
from ..deps import current_client
from ..models import Client
from ..services import connector_oauth as service, connector_oauth_registry as registry

class PrivateJSONResponse(JSONResponse):
    def __init__(self, content, status_code: int = 200, **kwargs):
        headers = {**(kwargs.pop("headers", None) or {}), "Cache-Control": "no-store"}
        super().__init__(content, status_code=status_code, headers=headers, **kwargs)


router = APIRouter(prefix="/mcp-servers/oauth", default_response_class=PrivateJSONResponse)


@router.get("/providers")
async def providers(client: Client = Depends(current_client), session: AsyncSession = Depends(get_session)):
    from ..services import managed_bindings, personal_oauth
    data = registry.catalog()
    data["selfService"] = personal_oauth.enabled()
    data["desktopDiscovery"] = 1
    data["desktopLinear"] = getattr(registry.get_settings(), "connector_linear_mcp_enabled", False)
    data["providers"].extend(await managed_bindings.catalog(session, client))
    return data


@router.get("/desktop-policy")
async def desktop_policy(client: Client = Depends(current_client), session: AsyncSession = Depends(get_session)):
    """Do not upload personal resource URLs or publish private managed endpoint paths."""
    import hashlib

    from ..services import managed_bindings, personal_oauth
    try:
        await managed_bindings.member(session, client)
        origins = set()
        for binding in managed_bindings.deployment().bindings:
            host, port = personal_oauth._origin(binding.url)
            # Public desktop discovery permits only canonical HTTPS on port 443.
            if port == 443:
                origins.add(hashlib.sha256(host.rstrip(".").lower().encode()).hexdigest())
        return {"version": 1, "enabled": personal_oauth.enabled(), "reserved": sorted(origins),
                "linear": getattr(registry.get_settings(), "connector_linear_mcp_enabled", False)}
    except ValueError:
        raise HTTPException(403, "个人连接策略不可用") from None


@router.get("/client/{route}.json", response_class=JSONResponse)
async def scoped_client_metadata(route: str):
    return await public_client_metadata(route)


@router.get("/client.json", response_class=JSONResponse)
async def client_metadata():
    return await public_client_metadata("")


async def public_client_metadata(route):
    from ..services import personal_oauth
    try:
        return personal_oauth.metadata(route)
    except ValueError:
        raise HTTPException(404, "无法提供公开客户端信息") from None


@router.post("/discover")
async def discover(body: dict = Body(default_factory=dict), client: Client = Depends(current_client),
                   session: AsyncSession = Depends(get_session)):
    from ..services import managed_oauth, personal_oauth
    try:
        return await personal_oauth.discover(session, client, body)
    except managed_oauth.PrivateEndpoint:
        raise HTTPException(400, {"code": "CONNECTOR_PRIVATE_ENDPOINT",
                                  "message": "请先在 Hub 中批准内网 MCP 地址及其登录服务。"}) from None
    except (ValueError, TimeoutError):
        raise HTTPException(400, "无法安全验证登录服务，请检查地址或使用已发布的连接。") from None


@router.post("/review")
async def review(body: dict = Body(default_factory=dict), client: Client = Depends(current_client),
                 session: AsyncSession = Depends(get_session)):
    from ..services import personal_oauth
    try:
        result = await personal_oauth.review(session, client, body.get("connectionId"))
        await session.commit()
        return result
    except (ValueError, TimeoutError, OSError):
        raise HTTPException(400, "无法核实只读工具，请检查授权范围和服务配置。") from None


@router.get("/linear-client.json", response_class=JSONResponse)
async def linear_client_metadata():
    """Linear fetches the public client document without a Hub device session."""
    from ..services import connector_linear_mcp
    try:
        return connector_linear_mcp.metadata(registry.application("linear")["redirectUri"])
    except ValueError:
        raise HTTPException(404, "Linear 登录尚未开通") from None


@router.post("/start")
async def start(body: dict = Body(default_factory=dict), client: Client = Depends(current_client),
                session: AsyncSession = Depends(get_session)):
    if set(body) - {"provider", "connectorId", "server"}:
        raise HTTPException(400, "授权请求包含不支持字段")
    try:
        result = await service.start(session, client, body.get("provider"), body.get("connectorId"), body.get("server"))
        await session.commit()
        return result
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


@router.get("/status/{attempt_id}")
async def status(attempt_id: str, client: Client = Depends(current_client),
                 session: AsyncSession = Depends(get_session)):
    try:
        return await service.status(session, client, attempt_id)
    except ValueError:
        raise HTTPException(404, "授权不存在、已过期或不属于当前账号") from None


@router.post("/cancel/{attempt_id}")
async def cancel(attempt_id: str, client: Client = Depends(current_client),
                 session: AsyncSession = Depends(get_session)):
    try:
        result = await service.cancel(session, client, attempt_id)
        await session.commit()
        from ..services import managed_grants
        return {**result, **await managed_grants.after_commit(session)}
    except ValueError:
        raise HTTPException(404, "授权不存在或不属于当前账号") from None


@router.get("/callback/{route}", response_class=HTMLResponse)
async def scoped_callback(route: str, state: str = Query("", max_length=256), code: str = Query("", max_length=8192),
                          error: str = Query("", max_length=200), iss: str = Query("", max_length=256),
                          session: AsyncSession = Depends(get_session)):
    return await _complete(session, state, code, error, iss, route)


@router.get("/callback", response_class=HTMLResponse)
async def callback(state: str = Query("", max_length=256), code: str = Query("", max_length=8192),
                   error: str = Query("", max_length=200), iss: str = Query("", max_length=256),
                   session: AsyncSession = Depends(get_session)):
    return await _complete(session, state, code, error, iss, "")


async def _complete(session, state, code, error, iss, route):
    try:
        # Some providers send ?error=false / ?error=0; only real error values mark failure.
        has_error = bool(error) and error.strip().lower() not in {"false", "0"}
        connected = await service.finish(session, state, code, has_error, issuer=iss, callback_route=route)
    except ValueError:
        connected = False
    text = "账号授权已完成，请返回 SoduWork。" if connected else "账号授权未完成，请返回 SoduWork 重新连接。"
    # Avoid external assets and interpolated provider values so callback codes cannot leak through Referer headers.
    return HTMLResponse('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>SoduWork</title>'
                        '<body><p>' + text + '</p></body></html>', headers={
                            "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                            "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"})
