"""Authentication and authorization dependencies shared by API routes."""

import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.models import Membership, Role, Session, User
from app.security import hash_token

SESSION_COOKIE = "sa_session"
CSRF_HEADER = "X-CSRF-Token"
_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}

DB = Annotated[AsyncSession, Depends(get_db)]


@dataclass
class Auth:
    user: User
    session: Session


async def current_auth(request: Request, db: DB) -> Auth:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")
    row = (
        await db.execute(
            select(Session, User)
            .join(User, User.id == Session.user_id)
            .where(Session.token_hash == hash_token(token), Session.revoked_at.is_(None))
        )
    ).first()
    if row is None or row.Session.expires_at <= datetime.now(UTC) or not row.User.is_active:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Session expired")
    # Cookies are SameSite=Lax; the CSRF header additionally blocks cross-site form posts.
    if request.method not in _SAFE_METHODS:
        sent = request.headers.get(CSRF_HEADER, "")
        if not secrets.compare_digest(sent, row.Session.csrf_token):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Missing or invalid CSRF token")
    return Auth(user=row.User, session=row.Session)


CurrentAuth = Annotated[Auth, Depends(current_auth)]


@dataclass
class TenantAccess:
    tenant_id: uuid.UUID
    user: User
    role: Role | None  # None when a platform admin acts on a tenant they are not a member of


def require_tenant_role(*allowed: Role):
    """Grant access when the user holds one of `allowed` in the tenant, or is a platform admin."""

    async def dependency(tenant_id: uuid.UUID, auth: CurrentAuth, db: DB) -> TenantAccess:
        role = await db.scalar(
            select(Membership.role).where(Membership.user_id == auth.user.id, Membership.tenant_id == tenant_id)
        )
        if role in allowed or auth.user.is_platform_admin:
            return TenantAccess(tenant_id=tenant_id, user=auth.user, role=role)
        # Same response whether the tenant exists or not, so IDs cannot be probed.
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")

    return dependency


StreamerAccess = Annotated[TenantAccess, Depends(require_tenant_role(Role.streamer))]
ModeratorAccess = Annotated[TenantAccess, Depends(require_tenant_role(Role.streamer, Role.moderator))]


def client_ip(request: Request) -> str | None:
    # Railway's edge proxy sets X-Forwarded-For; uvicorn runs with --proxy-headers.
    return request.client.host if request.client else None
