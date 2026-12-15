"""Privileged SMTP setup and bounded fixed-template tests."""
import asyncio
import logging
from datetime import timedelta

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth import verify_password
from ..db import get_session
from ..deps import require_perm
from ..mail_models import MailOutbox
from ..models import AuditLog, User
from ..services import account_mail as mail
from ..services import audit, client_access, email_auth, notify

router = APIRouter(prefix="/api/v1/admin", tags=["account-mail"])
logger = logging.getLogger(__name__)


def failure(exc):
    return HTTPException(status_code=422, detail={"code": "MAIL_CONFIG_INVALID", "message": str(exc)})


@router.get("/mail-settings")
async def settings(_user: User = Depends(require_perm("identity.manage")),
                   session: AsyncSession = Depends(get_session)):
    try:
        return await mail.public_settings(session)
    except mail.MailConfigurationError as exc:
        raise failure(exc) from None


async def _confirm_change(session, user, password, peer):
    if password is None or password == "":
        raise HTTPException(403, detail={"code": "MAIL_REAUTH_REQUIRED", "message": "请使用当前管理员登录密码确认邮件路由变更"})
    async with session.begin_nested() as reservation:
        try:
            await email_auth.reserve_admin_login(session, "id:" + user.id, peer)
        except client_access.ClientAccessError as exc:
            raise HTTPException(exc.status, detail={"code": exc.code, "message": str(exc)},
                                headers={"Retry-After": str(exc.meta["retryAfter"])}) from exc
        if isinstance(password, str) and await asyncio.to_thread(verify_password, password, user.password_hash):
            await reservation.rollback()
            return
    audit.add(session, user, "mail.settings.reauth_failed", "setting", mail.SETTING_KEY)
    await session.commit()
    raise HTTPException(403, detail={"code": "MAIL_REAUTH_FAILED", "message": "管理员登录密码验证失败"})


async def _alert_change(session, record):
    detail, event_id = record.detail, record.id
    message = (f"账号邮件路由已变更。操作人 ID：{record.actor_id}；"
               f"变更字段：{', '.join(detail['changedFields'])}；UTC 时间：{record.at.isoformat()}")
    status = "failed"
    try:
        status = await notify.alert_status(session, message)
    except Exception as exc:
        logger.warning("SMTP change alert failed: event=%s error=%s", event_id, type(exc).__name__)
        await session.rollback()
    try:
        await session.execute(update(AuditLog).where(AuditLog.id == event_id)
                              .values(detail={**detail, "securityAlert": status}))
        await session.commit()
    except Exception as exc:
        logger.warning("SMTP change alert receipt failed: event=%s error=%s", event_id, type(exc).__name__)
        await session.rollback()
    return {"status": status}


@router.put("/mail-settings")
async def save(request: Request, body: dict = Body(default_factory=dict), user: User = Depends(require_perm("identity.manage")),
               session: AsyncSession = Depends(get_session)):
    if not user.is_super:
        raise HTTPException(status_code=403, detail="平台级邮件设置仅超级管理员可修改")
    try:
        password = body.get("currentPassword")
        patch = {key: value for key, value in body.items() if key != "currentPassword"}
        data, changed = await mail.prepare_settings(session, patch)
        if changed:
            await _confirm_change(session, user, password, request.client.host if request.client else "unknown")
        # Authentication can precede the settings lock. Fence password rotation,
        # revocation and demotion until this transaction has committed.
        current_hash = await session.scalar(select(User.password_hash).where(
            User.id == user.id, User.auth_version == user.auth_version, User.is_active.is_(True),
            User.is_super.is_(True), User.account_deleted_at.is_(None)).with_for_update())
        if current_hash is None or current_hash != user.password_hash:
            raise HTTPException(401, detail="登录授权已变更，请重新登录")
        result = await mail.store_settings(session, data)
    except mail.MailConfigurationError as exc:
        await session.rollback()
        raise failure(exc) from None
    detail = {"enabled": result["enabled"], "security": result["security"]}
    if changed:
        detail.update(changedFields=changed, securityAlert="pending")
    record = audit.add(session, user, "mail.settings.update", "setting", mail.SETTING_KEY, "修改账号邮件服务", detail)
    await session.commit()
    if changed:
        result["securityAlert"] = await _alert_change(session, record)
    return result


@router.post("/mail-settings/test")
async def test_delivery(body: dict = Body(default_factory=dict),
                        user: User = Depends(require_perm("identity.manage")),
                        session: AsyncSession = Depends(get_session)):
    if set(body) != {"recipient"}:
        raise HTTPException(status_code=422, detail="只支持指定收件地址发送固定测试邮件")
    # Persist before returning; only the normal SMTP worker sends this mail.
    # A queued acknowledgement is never presented as an inbox delivery receipt.
    recent = await session.scalar(select(MailOutbox.id).where(MailOutbox.purpose == "test",
        MailOutbox.created_at > mail.utcnow() - timedelta(seconds=30)).limit(1))
    if recent:
        raise HTTPException(status_code=429, detail="测试邮件发送较频繁，请 30 秒后重试")
    try:
        row = await mail.enqueue_mail(session, recipient=body["recipient"], purpose="test", code="",
                                      expires_at=mail.utcnow() + timedelta(minutes=5))
        await session.commit()
        await session.refresh(row)
    except mail.MailConfigurationError as exc:
        await session.rollback()
        raise failure(exc) from None
    await audit.log(session, user, "mail.test.enqueue", "mail", row.id,
                    "申请发送固定测试邮件", {"recipient": row.recipient_mask})
    return {"ok": True, "queued": True, "delivery": mail.delivery_api(row)}


@router.get("/mail-deliveries")
async def deliveries(limit: int = Query(default=20, ge=1, le=100),
                     _user: User = Depends(require_perm("identity.manage")),
                     session: AsyncSession = Depends(get_session)):
    rows = (await session.scalars(select(MailOutbox).order_by(MailOutbox.created_at.desc()).limit(limit))).all()
    return {"items": [mail.delivery_api(row) for row in rows]}
