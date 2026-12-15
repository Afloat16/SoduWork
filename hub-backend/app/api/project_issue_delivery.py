"""Project-level configuration for Issue intake and code delivery."""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, StrictBool
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_session
from ..deps import require_perm
from ..models import User
from ..services import audit
from ..services import project_issue_delivery as setup
from ..services.resource_leases import LeaseBusy
from .repositories import _catalog, _project
from .repository_issues import failure

router = APIRouter(prefix="/api/v1/admin/automation-projects", tags=["project-issue-delivery"])


class IssueDeliverySettings(BaseModel):
    catalogId: str = Field(min_length=1, max_length=36)
    repoId: str = Field(default="", max_length=36)
    bindingId: str = Field(default="", max_length=36)
    agentKind: str = Field(default="", max_length=48)
    issueSyncEnabled: StrictBool = False
    autoRun: StrictBool = False
    fallbackToOwner: StrictBool = False
    memberUserIds: list[str] | None = Field(default=None, max_length=100)


@router.get("/{project_id}/issue-delivery")
async def project_issue_status(
    project_id: str, user: User = Depends(require_perm("task.view")),
    session: AsyncSession = Depends(get_session),
):
    project = await _project(session, user, project_id)
    return await setup.status(session, project)


@router.put("/{project_id}/issue-delivery")
async def configure_project_issue_delivery(
    project_id: str, values: IssueDeliverySettings,
    user: User = Depends(require_perm("task.dispatch")),
    _integrations: User = Depends(require_perm("integration.manage")),
    _plugins: User = Depends(require_perm("plugin.manage")),
    session: AsyncSession = Depends(get_session),
):
    project = await _project(session, user, project_id)
    source = await _catalog(session, user, values.catalogId)
    try:
        await setup.configure(session, project, source, user, values)
    except LeaseBusy as exc:
        raise HTTPException(status_code=423, detail="项目或仓库正在配置，请稍后重试") from exc
    except setup.InvalidIssueDelivery as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception as exc:
        raise failure(exc) from exc
    await audit.log(session, user, "automation.project_issue_configure", "project", project.id,
                    project.name, {"repositoryId": source.id, "enabled": values.issueSyncEnabled,
                                   "autoRun": values.autoRun and values.issueSyncEnabled})
    return await setup.status(session, project)
