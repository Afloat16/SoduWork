"""Machine and agent display names for execution settings."""
from fastapi import APIRouter, Body, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import automation_models as am
from ..db import get_session
from ..deps import current_client
from ..models import Client, User
from ..services import agent_naming, execution_aliases

router = APIRouter(prefix="/api/v1", tags=["execution-names"])


@router.get("/execution-names")
async def get_execution_names(
    client: Client = Depends(current_client),          # noqa: ARG001  Required for authentication only.
    session: AsyncSession = Depends(get_session),
):
    """Return custom machine and agent names for the rename form."""
    return await execution_aliases.load(session)


@router.put("/execution-names")
async def put_execution_name(
    body: dict = Body(default_factory=dict),
    client: Client = Depends(current_client),
    session: AsyncSession = Depends(get_session),
):
    """Update a machine or agent alias after checking device ownership."""
    scope = str(body.get("scope") or "").strip()
    key = str(body.get("key") or "").strip()
    mkey = key.rsplit("|", 1)[0] if scope == "agent" else key
    await _guard_machine(session, client, mkey)
    try:
        data = await execution_aliases.set_name(session, scope, key, body.get("name") or "")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await session.commit()
    return {"ok": True, **data}


async def _guard_machine(session: AsyncSession, client: Client, machine_key: str) -> None:
    """Check whether the caller may rename this machine."""
    if not machine_key:
        raise HTTPException(status_code=422, detail="没说清要给哪台机器改名")
    rows = list((await session.execute(select(am.RunnerNode))).scalars().all())
    mine = [r for r in rows
            if agent_naming.machine_key(host=r.host or "", runner_id=r.id) == machine_key]
    if not mine:
        return                                  # Local executors and retired machines have no owner to check.
    if any(r.client_id == client.id for r in mine):
        return
    owner = await session.get(User, client.user_ref) if client.user_ref else None
    if owner and owner.is_super:
        return
    raise HTTPException(status_code=403, detail="只能给自己的执行机改名")
