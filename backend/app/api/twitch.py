"""Connecting the broadcaster and bot Twitch accounts."""

import logging
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
from sqlalchemy import delete, select

from app.audit import audit
from app.config import get_settings
from app.deps import DB, CurrentAuth, ModeratorAccess, StreamerAccess, client_ip
from app.models import OAuthState, TwitchAccountKind, TwitchConnection
from app.security import decrypt_secret, hash_token
from app.twitch import oauth

log = logging.getLogger(__name__)
router = APIRouter(tags=["twitch"])

STATE_TTL = timedelta(minutes=10)


class ConnectionOut(BaseModel):
    kind: TwitchAccountKind
    connected: bool
    login: str | None = None
    twitch_user_id: str | None = None
    scopes: list[str] = []
    missing_scopes: list[str] = []
    needs_reconnect: bool = False
    problem: str | None = None
    last_validated_at: datetime | None = None


class TwitchStatus(BaseModel):
    configured: bool
    redirect_uri: str
    broadcaster: ConnectionOut
    bot: ConnectionOut
    # True when both connections point at the same Twitch account.
    same_account: bool


def _out(kind: TwitchAccountKind, c: TwitchConnection | None) -> ConnectionOut:
    if c is None:
        return ConnectionOut(kind=kind, connected=False)
    missing = oauth.missing_scopes(c)
    return ConnectionOut(
        kind=kind,
        connected=True,
        login=c.login,
        twitch_user_id=c.twitch_user_id,
        scopes=c.scopes,
        missing_scopes=missing,
        needs_reconnect=bool(missing or c.invalid_reason),
        problem=c.invalid_reason or (f"Missing permissions: {', '.join(missing)}" if missing else None),
        last_validated_at=c.last_validated_at,
    )


@router.get("/api/tenants/{tenant_id}/twitch", response_model=TwitchStatus)
async def twitch_status(access: ModeratorAccess, db: DB) -> TwitchStatus:
    rows = {c.kind: c for c in await db.scalars(select(TwitchConnection).where(TwitchConnection.tenant_id == access.tenant_id))}
    s = get_settings()
    b, bot = rows.get(TwitchAccountKind.broadcaster), rows.get(TwitchAccountKind.bot)
    return TwitchStatus(
        configured=bool(s.twitch_client_id and s.twitch_client_secret),
        redirect_uri=oauth.redirect_uri(),
        broadcaster=_out(TwitchAccountKind.broadcaster, b),
        bot=_out(TwitchAccountKind.bot, bot),
        same_account=bool(b and bot and b.twitch_user_id == bot.twitch_user_id),
    )


@router.post("/api/tenants/{tenant_id}/twitch/{kind}/connect")
async def start_connect(kind: TwitchAccountKind, access: StreamerAccess, auth: CurrentAuth, db: DB) -> dict[str, str]:
    """Return the Twitch URL to send the browser to. The state is tied to this login session."""
    state = secrets.token_urlsafe(32)
    try:
        url = oauth.authorize_url(kind, state)
    except oauth.TwitchNotConfigured as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    await db.execute(delete(OAuthState).where(OAuthState.expires_at < datetime.now(UTC)))
    db.add(
        OAuthState(
            state_hash=hash_token(state),
            tenant_id=access.tenant_id,
            session_id=auth.session.id,
            kind=kind,
            expires_at=datetime.now(UTC) + STATE_TTL,
        )
    )
    await db.commit()
    return {"authorize_url": url}


def _back(**params: str) -> RedirectResponse:
    return RedirectResponse(f"/twitch?{urlencode(params)}", status_code=status.HTTP_303_SEE_OTHER)


@router.get("/api/twitch/callback", include_in_schema=False)
async def callback(request: Request, auth: CurrentAuth, db: DB) -> RedirectResponse:
    params = request.query_params
    state = params.get("state", "")
    pending = await db.get(OAuthState, hash_token(state)) if state else None
    # Single use: consume the state before doing anything else with the request.
    if pending is not None:
        await db.delete(pending)
        await db.commit()
    if pending is None or pending.session_id != auth.session.id or pending.expires_at < datetime.now(UTC):
        return _back(error="This Twitch sign-in link expired or was started in another session. Try again.")
    kind = pending.kind
    if params.get("error"):
        return _back(error=params.get("error_description") or "Twitch authorization was cancelled.")
    code = params.get("code")
    if not code:
        return _back(error="Twitch did not return an authorization code.")

    try:
        tokens = await oauth.exchange_code(code)
        info = await oauth.validate(tokens.access_token)
    except (oauth.TwitchAuthError, KeyError, ValueError) as exc:
        log.warning("Twitch code exchange failed", extra={"tenant_id": pending.tenant_id, "event": "twitch.exchange_failed"})
        return _back(error=f"Twitch sign-in failed: {exc}")
    if info is None:
        return _back(error="Twitch returned a token it does not recognize. Try again.")
    missing = [s for s in oauth.REQUIRED_SCOPES[kind] if s not in info.scopes]
    if missing:
        await oauth.revoke(tokens.access_token)
        return _back(error=f"Twitch did not grant the required permissions: {', '.join(missing)}")

    connection = await db.scalar(
        select(TwitchConnection)
        .where(TwitchConnection.tenant_id == pending.tenant_id, TwitchConnection.kind == kind)
        .with_for_update()
    )
    old_access: str | None = None
    if connection is None:
        connection = TwitchConnection(tenant_id=pending.tenant_id, kind=kind)
        db.add(connection)
    elif connection.twitch_user_id != info.user_id:
        old_access = decrypt_secret(connection.encrypted_access_token)
    connection.twitch_user_id = info.user_id
    connection.login = info.login
    connection.scopes = info.scopes
    connection.invalid_reason = None
    connection.last_validated_at = datetime.now(UTC)
    connection.connected_by = auth.user.id
    oauth.store_tokens(connection, tokens)
    audit(
        db,
        "twitch.connected",
        actor_user_id=auth.user.id,
        tenant_id=pending.tenant_id,
        ip=client_ip(request),
        kind=kind.value,
        login=info.login,
        twitch_user_id=info.user_id,
        scopes=info.scopes,
    )
    await db.commit()
    if old_access:
        # A different account replaced the previous one; drop the old account's grant.
        await oauth.revoke(old_access)
    return _back(connected=kind.value)


@router.post("/api/tenants/{tenant_id}/twitch/{kind}/check", response_model=ConnectionOut)
async def check_connection(kind: TwitchAccountKind, access: StreamerAccess, db: DB) -> ConnectionOut:
    """Refresh the token if needed and ask Twitch whether it is still valid."""
    await validate_connection(db, access.tenant_id, kind)
    connection = await db.scalar(
        select(TwitchConnection).where(TwitchConnection.tenant_id == access.tenant_id, TwitchConnection.kind == kind)
    )
    return _out(kind, connection)


@router.delete("/api/tenants/{tenant_id}/twitch/{kind}", status_code=status.HTTP_204_NO_CONTENT)
async def disconnect(kind: TwitchAccountKind, access: StreamerAccess, request: Request, db: DB) -> None:
    connection = await db.scalar(
        select(TwitchConnection).where(TwitchConnection.tenant_id == access.tenant_id, TwitchConnection.kind == kind)
    )
    if connection is None:
        return
    token = decrypt_secret(connection.encrypted_access_token)
    await db.delete(connection)
    audit(
        db,
        "twitch.disconnected",
        actor_user_id=access.user.id,
        tenant_id=access.tenant_id,
        ip=client_ip(request),
        kind=kind.value,
        login=connection.login,
    )
    await db.commit()
    try:
        await oauth.revoke(token)
    except Exception:
        log.warning("Twitch token revocation failed", extra={"tenant_id": access.tenant_id, "event": "twitch.revoke_failed"})


async def validate_connection(db: DB, tenant_id: uuid.UUID, kind: TwitchAccountKind) -> None:
    """Twitch requires apps that keep tokens to validate them at least hourly."""
    try:
        token = await oauth.get_access_token(db, tenant_id, kind)
    except oauth.TwitchNotConfigured:
        raise
    except oauth.TwitchAuthError:
        return  # get_access_token already recorded why
    info = await oauth.validate(token)
    connection = await db.scalar(
        select(TwitchConnection).where(TwitchConnection.tenant_id == tenant_id, TwitchConnection.kind == kind)
    )
    if connection is None:
        return
    if info is None:
        connection.invalid_reason = "Twitch revoked access. Reconnect the account."
    else:
        connection.scopes = info.scopes
        connection.last_validated_at = datetime.now(UTC)
    await db.commit()
