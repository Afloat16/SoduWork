"""Explicit publication audience for immutable enterprise plugin versions."""
from __future__ import annotations

from sqlalchemy import and_, delete, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import automation_models as am, models
from . import rbac

ORGANIZATION = "organization"
USERS = "users"
ORG_UNITS = "org_units"
MAX_USERS = 200
MAX_ORG_UNITS = 100


class VersionAccess(set):
    """Version publication grants plus the current plugin-wide use policy."""
    def __init__(self, values=(), *, decisions=None, policies=None):
        super().__init__(values)
        self.decisions = decisions or {}
        self.policies = policies or {}

    def mode(self, version):
        rule = self.policies.get(version.plugin_id, {}).get("use", {})
        return normalize(version.visibility) if rule.get("mode", "inherit") == "inherit" else rule["mode"]


def normalize(value) -> str:
    visibility = str(value or ORGANIZATION).strip().lower()
    if visibility not in {ORGANIZATION, USERS, ORG_UNITS}:
        raise ValueError("插件可见范围只能是全公司、指定人员或团队部门")
    return visibility


def ids(raw, limit: int = MAX_USERS, label: str = "人") -> list[str]:
    values: list[str] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, str) or not item.strip() or len(item.strip()) > 64:
            raise ValueError("指定成员或团队的标识无效")
        value = item.strip()
        if value and value not in values:
            values.append(value)
    if len(values) > limit:
        raise ValueError(f"一次最多指定 {limit} 个{label}")
    return values


async def candidates(session: AsyncSession, org_id: str | None) -> dict:
    """List eligible principals for publication and live access using the same company boundary."""
    unit, user = models.OrgUnit, models.User
    teams = select(unit.id, unit.name, unit.parent_id).order_by(unit.sort, unit.name, unit.id)
    members = select(user.id, user.display_name, user.username, user.org_id).where(
        user.is_active.is_(True), user.account_deleted_at.is_(None))
    # Only the super-admin endpoint can pass a platform plugin without an owner.
    if org_id is not None:
        scope = await rbac.company_org_ids_for_org(session, org_id)
        teams = teams.where(unit.id.in_(scope))
        members = members.where(user.org_id.in_(scope))
    orgs = {row.id: row for row in (await session.execute(teams)).all()}

    def path(org):
        names, seen = [], set()
        while org in orgs and org not in seen:
            seen.add(org)
            names.append(orgs[org].name)
            org = orgs[org].parent_id
        return " / ".join(reversed(names))

    paths = {key: path(key) for key in orgs}
    rows = await session.execute(members.order_by(user.display_name, user.username, user.id))
    return {
        "items": [{"id": row.id, "name": row.display_name or row.username, "username": row.username,
                   "orgId": row.org_id or "", "orgName": orgs[row.org_id].name if row.org_id in orgs else "",
                   "orgPath": paths.get(row.org_id, "")} for row in rows],
        "orgUnits": [{"id": row.id, "name": row.name, "parentId": row.parent_id or "",
                      "path": paths[row.id], "orgPath": paths[row.id]}
                     for row in sorted(orgs.values(), key=lambda item: paths[item.id])],
    }


async def validate_users(session: AsyncSession, org_id: str | None, raw) -> list[str]:
    wanted = ids(raw)
    if not wanted:
        raise ValueError("选择指定人员时，至少要选择一位成员")
    scope = await rbac.company_org_ids_for_org(session, org_id)
    users = select(models.User.id).where(
        models.User.id.in_(wanted), models.User.is_active.is_(True), models.User.account_deleted_at.is_(None),
        models.User.org_id.in_(scope) if org_id is not None else models.User.org_id.is_(None))
    valid = set((await session.execute(users)).scalars())
    if valid != set(wanted):
        raise ValueError("指定人员中包含无效、停用或不属于当前公司的账号")
    return wanted


async def validate_org_units(session: AsyncSession, org_id: str | None, raw) -> list[str]:
    wanted = ids(raw, MAX_ORG_UNITS, "团队或部门")
    if not wanted:
        raise ValueError("选择团队或部门时，至少要选择一个组织")
    rows = list((await session.execute(select(models.OrgUnit.id).where(
        models.OrgUnit.id.in_(wanted)
    ))).scalars().all())
    valid = set(rows)
    if org_id is not None:
        valid &= await rbac.company_org_ids_for_org(session, org_id)
    if valid != set(wanted):
        raise ValueError("指定团队中包含无效或不属于当前公司的部门")
    return wanted


async def replace(session: AsyncSession, version: am.PluginVersion, visibility,
                  user_ids, *, org_id: str | None, created_by: str,
                  org_unit_ids=None) -> list[str]:
    mode = normalize(visibility)
    wanted_users = await validate_users(
        session, org_id, user_ids) if mode == USERS else []
    wanted_orgs = await validate_org_units(
        session, org_id, org_unit_ids) if mode == ORG_UNITS else []
    await session.execute(delete(am.PluginAudience).where(
        am.PluginAudience.version_id == version.id))
    version.visibility = mode
    for user_id in wanted_users:
        session.add(am.PluginAudience(
            plugin_id=version.plugin_id, version_id=version.id, org_id=org_id,
            principal_type="user", principal_id=user_id, created_by=created_by,
        ))
    for selected_org_id in wanted_orgs:
        session.add(am.PluginAudience(
            plugin_id=version.plugin_id, version_id=version.id, org_id=org_id,
            principal_type="org_unit", principal_id=selected_org_id,
            created_by=created_by,
        ))
    return wanted_users or wanted_orgs


async def allowed_version_ids(session: AsyncSession, version_ids, user_id: str, *, plugins=None) -> VersionAccess:
    wanted = {str(item or "") for item in version_ids if str(item or "")}
    if not wanted and plugins is None:
        return VersionAccess()
    from . import plugin_access
    if plugins is None:
        plugins = (await session.execute(select(am.Plugin).join(
            am.PluginVersion, am.PluginVersion.plugin_id == am.Plugin.id).where(
            am.PluginVersion.id.in_(wanted)).distinct())).scalars().all()
    policies = await plugin_access.policies(session, [p.id for p in plugins])
    decisions = await plugin_access.decisions(session, plugins, user_id, policy_rows=policies)
    access = VersionAccess(decisions=decisions, policies=policies)
    if not user_id or not wanted:
        return access
    user = await session.get(models.User, user_id)
    orgs = (await rbac.ancestor_org_ids(session, user.org_id)
            if user is not None and user.org_id else set())
    principals = [and_(
        am.PluginAudience.principal_type == "user",
        am.PluginAudience.principal_id == user_id,
    )]
    if orgs:
        principals.append(and_(
            am.PluginAudience.principal_type == "org_unit",
            am.PluginAudience.principal_id.in_(orgs),
        ))
    rows = list((await session.execute(select(am.PluginAudience.version_id).where(
        am.PluginAudience.version_id.in_(wanted),
        or_(*principals),
    ))).scalars().all())
    access.update(rows)
    return access


def visible(version: am.PluginVersion, allowed: set[str]) -> bool:
    override = getattr(allowed, "decisions", {}).get(version.plugin_id, {}).get("useOverride")
    if override is not None:
        return override
    return normalize(getattr(version, "visibility", ORGANIZATION)) == ORGANIZATION \
        or version.id in allowed


async def counts(session: AsyncSession, version_ids) -> dict[str, int]:
    wanted = {str(item or "") for item in version_ids if str(item or "")}
    if not wanted:
        return {}
    rows = list((await session.execute(select(am.PluginAudience).where(
        am.PluginAudience.version_id.in_(wanted)
    ))).scalars().all())
    out: dict[str, int] = {}
    for row in rows:
        out[row.version_id] = out.get(row.version_id, 0) + 1
    return out


async def members(session: AsyncSession, version_id: str) -> list[dict]:
    """Management-only audience details; employee catalogs must never call this."""
    rows = list((await session.execute(select(am.PluginAudience).where(
        am.PluginAudience.version_id == version_id,
    ).order_by(am.PluginAudience.created_at, am.PluginAudience.id))).scalars().all())
    user_ids = [row.principal_id for row in rows if row.principal_type == "user"]
    org_ids = [row.principal_id for row in rows if row.principal_type == "org_unit"]
    users = {row.id: row for row in (await session.execute(select(models.User).where(
        models.User.id.in_(user_ids or {"__none__"})
    ))).scalars().all()}
    orgs = {row.id: row for row in (await session.execute(select(models.OrgUnit).where(
        models.OrgUnit.id.in_(org_ids or {"__none__"})
    ))).scalars().all()}
    out = []
    for row in rows:
        if row.principal_type == "org_unit":
            org = orgs.get(row.principal_id)
            out.append({
                "id": row.principal_id,
                "name": str(org.name if org else "已删除团队")[:64],
                "username": "",
                "active": bool(org),
                "type": "org_unit",
            })
        else:
            user = users.get(row.principal_id)
            out.append({
                "id": row.principal_id,
                "name": str((user.display_name or user.username) if user else "已删除成员")[:64],
                "username": str(user.username if user else "")[:64],
                "active": bool(user and user.is_active),
                "type": "user",
            })
    return out
