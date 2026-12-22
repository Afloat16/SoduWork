"""Loopback-only desktop fixture. No business DB, user profiles or real publication."""
import os
import secrets
import sys
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"
os.environ["AUTH_SECRET"] = secrets.token_hex(32)
os.environ["ADMIN_PASS"] = secrets.token_hex(20)
os.environ["CLUSTER_REDIS_URL"] = ""
import asyncio
from pathlib import Path
from fastapi.responses import Response
from fastapi.middleware.cors import CORSMiddleware
from skill_test_support import fixture
from mcp_test_support import protocol_server, runners, config
from fastapi import Depends, Body, HTTPException, Request
from app.deps import current_client
from app.db import get_session
from app.services import plugin_mcp_gateway, skills
from app.models import Client
import uvicorn

async def main():
    root = Path(sys.argv[2]).resolve()
    if not root.name.startswith("soduwork-mcp-e2e-"):
        raise RuntimeError("Requires an isolated temporary directory")
    app, tokens, sessions, cleanup = await fixture(root)
    peer, url, seen = protocol_server(declare_read=True)
    runner_patch = runners(); runner_patch.start()
    async with sessions() as session:
        await skills.save_cfg(session, {"allowed":["mcp-tools"], "roots":[]})
        await session.commit()
    # The production preload only admits local file frames.
    app.add_middleware(CORSMiddleware, allow_origins=["null"], allow_methods=["GET", "POST"],
                       allow_headers=["Authorization", "Content-Type", "X-Client-ID"])
    from app.api import admin, plugins, plugin_client_catalog
    app.include_router(admin.router)
    app.include_router(plugins.router)
    app.include_router(plugin_client_catalog.router)
    @app.get("/fixture/auth")
    async def auth(request: Request):
        # Only the test harness may bootstrap the synthetic login.
        if request.headers.get("origin"):
            raise HTTPException(403)
        return tokens
    @app.get("/fixture/package")
    async def sample(version: str = "v1"):
        return Response(__import__("json").dumps(config(url)), media_type="application/json")
    @app.post("/fixture/call")
    async def call_tool(body: dict = Body(...), client: Client = Depends(current_client), session=Depends(get_session)):
        try:
            return await plugin_mcp_gateway.call_tool(session, client,
                {"pmcp":[body["server"]],"cid":client.id,"ref":"isolated-e2e"},
                body["server"], body.get("tool","read_status"), {})
        except ValueError as exc:
            raise HTTPException(400,str(exc)) from exc
    @app.get("/favicon.ico")
    async def favicon():
        return Response(status_code=204)
    @app.get("/healthz")
    async def health():
        return {"ok": True, "version": "isolated-test"}
    try:
        await uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=int(sys.argv[1]),
                                          log_level="warning", access_log=False)).serve()
    finally:
        runner_patch.stop(); peer.shutdown(); peer.server_close()
        await cleanup()

if __name__ == "__main__":
    if sys.platform == "win32":
        # Use selector TCP for short-lived loopback browser connections on Windows.
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    asyncio.run(main())
