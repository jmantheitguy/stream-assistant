import secrets
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import func, select, text, update

from app.audit import audit
from app.config import get_settings
from app.deps import DB, SESSION_COOKIE, CurrentAuth, client_ip
from app.models import (
    AISettings,
    BudgetSettings,
    Membership,
    Personality,
    Role,
    Session,
    Tenant,
    User,
)
from app.security import (
    hash_password,
    hash_token,
    login_limiter,
    new_token,
    verify_password,
)

router = APIRouter(prefix="/api/auth", tags=["auth"])


class SetupRequest(BaseModel):
    setup_token: str
    email: EmailStr
    password: str = Field(min_length=12, max_length=200)
    display_name: str = Field(min_length=1, max_length=100)
    channel_name: str = Field(min_length=1, max_length=100)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(max_length=200)


class MembershipOut(BaseModel):
    tenant_id: uuid.UUID
    tenant_name: str
    role: Role


class MeOut(BaseModel):
    id: uuid.UUID
    email: str
    display_name: str
    is_platform_admin: bool
    csrf_token: str
    memberships: list[MembershipOut]


async def _start_session(db: DB, user: User, request: Request, response: Response) -> Session:
    token = new_token()
    settings = get_settings()
    session = Session(
        user_id=user.id,
        token_hash=hash_token(token),
        csrf_token=secrets.token_urlsafe(32),
        expires_at=datetime.now(UTC) + timedelta(hours=settings.session_ttl_hours),
        ip=client_ip(request),
        user_agent=(request.headers.get("user-agent") or "")[:300],
    )
    db.add(session)
    user.last_login_at = datetime.now(UTC)
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=settings.session_ttl_hours * 3600,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )
    return session


async def _me(db: DB, user: User, session: Session) -> MeOut:
    rows = await db.execute(
        select(Membership.tenant_id, Tenant.name, Membership.role)
        .join(Tenant, Tenant.id == Membership.tenant_id)
        .where(Membership.user_id == user.id)
        .order_by(Tenant.created_at)
    )
    return MeOut(
        id=user.id,
        email=user.email,
        display_name=user.display_name,
        is_platform_admin=user.is_platform_admin,
        csrf_token=session.csrf_token,
        memberships=[MembershipOut(tenant_id=t, tenant_name=n, role=r) for t, n, r in rows],
    )


@router.get("/setup-status")
async def setup_status(db: DB) -> dict[str, bool]:
    count = await db.scalar(select(func.count()).select_from(User))
    return {"needs_setup": count == 0, "setup_enabled": get_settings().setup_token is not None}


@router.post("/setup", response_model=MeOut)
async def setup(body: SetupRequest, request: Request, response: Response, db: DB) -> MeOut:
    """Create the first platform administrator and their streamer workspace. Works once."""
    expected = get_settings().setup_token
    ip = client_ip(request) or "unknown"
    if not login_limiter.allow(f"setup:{ip}"):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many attempts. Try again later.")
    if expected is None or not secrets.compare_digest(body.setup_token, expected.get_secret_value()):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Invalid setup token")
    # Serialize concurrent setup attempts so only one can create the first account.
    await db.execute(text("SELECT pg_advisory_xact_lock(4242001)"))
    if await db.scalar(select(func.count()).select_from(User)):
        raise HTTPException(status.HTTP_409_CONFLICT, "Setup has already been completed")

    tenant = Tenant(name=body.channel_name)
    user = User(
        email=body.email.lower(),
        password_hash=hash_password(body.password),
        display_name=body.display_name,
        is_platform_admin=True,
    )
    db.add_all([tenant, user])
    await db.flush()
    db.add_all(
        [
            Membership(user_id=user.id, tenant_id=tenant.id, role=Role.streamer),
            Personality(tenant_id=tenant.id),
            AISettings(tenant_id=tenant.id),
            BudgetSettings(tenant_id=tenant.id),
        ]
    )
    session = await _start_session(db, user, request, response)
    audit(db, "auth.setup_completed", actor_user_id=user.id, tenant_id=tenant.id, ip=ip)
    await db.commit()
    return await _me(db, user, session)


@router.post("/login", response_model=MeOut)
async def login(body: LoginRequest, request: Request, response: Response, db: DB) -> MeOut:
    email = body.email.lower()
    ip = client_ip(request) or "unknown"
    if not (login_limiter.allow(f"ip:{ip}") and login_limiter.allow(f"email:{email}")):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many sign-in attempts. Try again later.")
    user = await db.scalar(select(User).where(User.email == email))
    if not verify_password(user.password_hash if user else None, body.password) or not user or not user.is_active:
        audit(db, "auth.login_failed", actor_user_id=user.id if user else None, ip=ip, email=email)
        await db.commit()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Incorrect email or password")
    session = await _start_session(db, user, request, response)
    audit(db, "auth.login", actor_user_id=user.id, ip=ip)
    await db.commit()
    return await _me(db, user, session)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(auth: CurrentAuth, response: Response, db: DB) -> None:
    await db.execute(update(Session).where(Session.id == auth.session.id).values(revoked_at=datetime.now(UTC)))
    await db.commit()
    response.delete_cookie(SESSION_COOKIE, path="/")


@router.get("/me", response_model=MeOut)
async def me(auth: CurrentAuth, db: DB) -> MeOut:
    return await _me(db, auth.user, auth.session)
