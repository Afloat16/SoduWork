"""Compatibility responses for clients that still poll for renderer-only updates."""
from fastapi import APIRouter, HTTPException

router = APIRouter(prefix="/api/v1/updates", tags=["updates"])


@router.get("/check")
async def check(current: str = "", channel: str = "stable"):
    # The renderer-only updater could create a mixed-version Electron process and
    # is permanently retired. Old clients receive a safe no-op until they are
    # manually installed once with the full-package updater.
    return {"hasUpdate": False, "retired": True,
            "message": "请安装新版 SoduWork 以启用完整客户端在线升级"}


@router.get("/manifest/{version}")
async def manifest(version: str):
    raise HTTPException(status_code=410, detail="渲染层热更新已停用，请安装新版 SoduWork")


@router.get("/files/{version}/{filepath:path}")
async def get_file(version: str, filepath: str):
    raise HTTPException(status_code=410, detail="渲染层热更新已停用，请安装新版 SoduWork")
