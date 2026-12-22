"""Twitch OAuth (authorization code flow) and token lifecycle.

Docs: https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/
      https://dev.twitch.tv/docs/chat/authenticating/
"""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models import TwitchAccountKind, TwitchConnection
from app.security import decrypt_secret, encrypt_secret

AUTHORIZE_URL = "https://id.twitch.tv/oauth2/authorize"
TOKEN_URL = "https://id.twitch.tv/oauth2/token"  # noqa: S105
VALIDATE_URL = "https://id.twitch.tv/oauth2/validate"
REVOKE_URL = "https://id.twitch.tv/oauth2/revoke"

# Minimum scopes for a cloud chatbot. Later phases add scopes here; connections missing
# any of them show "Reconnect needed" in the dashboard.
REQUIRED_SCOPES: dict[TwitchAccountKind, tuple[str, ...]] = {
    TwitchAccountKind.broadcaster: ("channel:bot",),
    TwitchAccountKind.bot: ("user:read:chat", "user:write:chat", "user:bot"),
}

# Refresh this long before Twitch's stated expiry, to absorb clock skew and slow requests.
REFRESH_MARGIN = timedelta(minutes=5)


class TwitchAuthError(Exception):
    pass


class TwitchNotConfigured(TwitchAuthError):
    pass


def _app_credentials() -> tuple[str, str]:
    s = get_settings()
    if not s.twitch_client_id or not s.twitch_client_secret:
        raise TwitchNotConfigured("Twitch is not configured on this server (TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET)")
    return s.twitch_client_id, s.twitch_client_secret.get_secret_value()


def redirect_uri() -> str:
    return get_settings().public_base_url.rstrip("/") + "/api/twitch/callback"


def authorize_url(kind: TwitchAccountKind, state: str) -> str:
    client_id, _ = _app_credentials()
    query = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri(),
        "scope": " ".join(REQUIRED_SCOPES[kind]),
        "state": state,
        # Always show Twitch's account screen, so the streamer can pick the bot account
        # instead of silently reusing whichever account their browser is signed in to.
        "force_verify": "true",
    }
    return f"{AUTHORIZE_URL}?{urlencode(query)}"


@dataclass(frozen=True)
class TokenSet:
    access_token: str
    refresh_token: str
    expires_in: int


@dataclass(frozen=True)
class TokenInfo:
    user_id: str
    login: str
    scopes: list[str]
    client_id: str


async def _post_form(data: dict[str, str]) -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=15) as client:
        response = await client.post(TOKEN_URL, data=data)
    body: dict[str, Any] = response.json() if response.content else {}
    if response.status_code >= 400:
        raise TwitchAuthError(str(body.get("message") or f"Twitch token request failed ({response.status_code})"))
    return body


def _tokens(body: dict[str, Any]) -> TokenSet:
    return TokenSet(body["access_token"], body["refresh_token"], int(body.get("expires_in") or 0))


async def exchange_code(code: str) -> TokenSet:
    client_id, client_secret = _app_credentials()
    return _tokens(
        await _post_form(
            {
                "client_id": client_id,
                "client_secret": client_secret,
                "code": code,
                "grant_type": "authorization_code",
                "redirect_uri": redirect_uri(),
            }
        )
    )


async def refresh(refresh_token: str) -> TokenSet:
    client_id, client_secret = _app_credentials()
    return _tokens(
        await _post_form(
            {
                "client_id": client_id,
                "client_secret": client_secret,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
            }
        )
    )


async def validate(access_token: str) -> TokenInfo | None:
    """Return the token's owner and scopes, or None when Twitch says it is invalid."""
    async with httpx.AsyncClient(timeout=15) as client:
        response = await client.get(VALIDATE_URL, headers={"Authorization": f"OAuth {access_token}"})
    if response.status_code == 401:
        return None
    if response.status_code >= 400:
        raise TwitchAuthError(f"Twitch token validation failed ({response.status_code})")
    data = response.json()
    return TokenInfo(
        user_id=data["user_id"], login=data["login"], scopes=list(data.get("scopes") or []), client_id=data["client_id"]
    )


async def revoke(access_token: str) -> None:
    client_id, _ = _app_credentials()
    async with httpx.AsyncClient(timeout=15) as client:
        # Best effort: a token Twitch already considers invalid needs no revocation.
        await client.post(REVOKE_URL, data={"client_id": client_id, "token": access_token})


def missing_scopes(connection: TwitchConnection) -> list[str]:
    return [s for s in REQUIRED_SCOPES[connection.kind] if s not in connection.scopes]


def store_tokens(connection: TwitchConnection, tokens: TokenSet) -> None:
    connection.encrypted_access_token = encrypt_secret(tokens.access_token)
    connection.encrypted_refresh_token = encrypt_secret(tokens.refresh_token)
    connection.access_expires_at = datetime.now(UTC) + timedelta(seconds=tokens.expires_in)


async def get_access_token(db: AsyncSession, tenant_id: uuid.UUID, kind: TwitchAccountKind) -> str:
    """Return a usable access token, refreshing it first when it is close to expiry.

    The row lock makes concurrent callers wait for one refresh, because Twitch refresh
    tokens may be single use and a second refresh with the old token would fail.
    Commits the transaction.
    """
    connection = await db.scalar(
        select(TwitchConnection).where(TwitchConnection.tenant_id == tenant_id, TwitchConnection.kind == kind).with_for_update()
    )
    if connection is None:
        await db.rollback()
        raise TwitchAuthError(f"The {kind.value} Twitch account is not connected")
    if connection.invalid_reason:
        await db.rollback()
        raise TwitchAuthError(f"The {kind.value} Twitch account must be reconnected: {connection.invalid_reason}")
    if connection.access_expires_at - REFRESH_MARGIN > datetime.now(UTC):
        token = decrypt_secret(connection.encrypted_access_token)
        await db.rollback()
        return token
    try:
        tokens = await refresh(decrypt_secret(connection.encrypted_refresh_token))
    except TwitchAuthError as exc:
        connection.invalid_reason = str(exc)[:200]
        await db.commit()
        raise
    store_tokens(connection, tokens)
    await db.commit()
    return tokens.access_token
