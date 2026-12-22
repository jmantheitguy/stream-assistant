from urllib.parse import parse_qs, urlparse

import httpx
import respx
from sqlalchemy import select

from app.db import SessionLocal
from app.models import TwitchConnection
from app.twitch import oauth
from tests.conftest import Signed, make_user, sign_in


async def _start(s: Signed, kind: str) -> str:
    r = await s.client.post(s.path(f"/twitch/{kind}/connect"), headers=s.headers())
    assert r.status_code == 200, r.text
    query = parse_qs(urlparse(r.json()["authorize_url"]).query)
    assert query["scope"] == [" ".join(oauth.REQUIRED_SCOPES[kind])]  # type: ignore[index]
    return query["state"][0]


def _mock_twitch(scopes: list[str], user_id: str = "1001", login: str = "mybot") -> None:
    respx.post(oauth.TOKEN_URL).mock(
        return_value=httpx.Response(200, json={"access_token": "at-secret", "refresh_token": "rt-secret", "expires_in": 14000})
    )
    respx.get(oauth.VALIDATE_URL).mock(
        return_value=httpx.Response(200, json={"client_id": "test-client", "login": login, "user_id": user_id, "scopes": scopes})
    )
    respx.post(oauth.REVOKE_URL).mock(return_value=httpx.Response(200))


@respx.mock
async def test_bot_connection_is_stored_encrypted(streamer: Signed) -> None:
    state = await _start(streamer, "bot")
    _mock_twitch(["user:read:chat", "user:write:chat", "user:bot"])
    r = await streamer.client.get(f"/api/twitch/callback?code=abc&state={state}")
    assert r.status_code == 303 and r.headers["location"] == "/twitch?connected=bot"

    status = (await streamer.client.get(streamer.path("/twitch"))).json()
    assert status["bot"]["connected"] and status["bot"]["login"] == "mybot" and not status["bot"]["needs_reconnect"]
    assert not status["broadcaster"]["connected"]
    async with SessionLocal() as db:
        row = await db.scalar(select(TwitchConnection))
    assert row is not None and b"at-secret" not in row.encrypted_access_token


@respx.mock
async def test_state_is_single_use(streamer: Signed) -> None:
    state = await _start(streamer, "bot")
    _mock_twitch(["user:read:chat", "user:write:chat", "user:bot"])
    await streamer.client.get(f"/api/twitch/callback?code=abc&state={state}")
    replay = await streamer.client.get(f"/api/twitch/callback?code=abc&state={state}")
    assert "error=" in replay.headers["location"]


@respx.mock
async def test_state_from_another_session_is_rejected(streamer: Signed) -> None:
    state = await _start(streamer, "broadcaster")
    await make_user("other@example.com", None)
    other = await sign_in("other@example.com")
    _mock_twitch(["channel:bot"])
    r = await other.client.get(f"/api/twitch/callback?code=abc&state={state}")
    assert "error=" in r.headers["location"]
    async with SessionLocal() as db:
        assert await db.scalar(select(TwitchConnection)) is None


@respx.mock
async def test_missing_scopes_are_rejected_and_token_revoked(streamer: Signed) -> None:
    state = await _start(streamer, "bot")
    _mock_twitch(["user:read:chat"])
    r = await streamer.client.get(f"/api/twitch/callback?code=abc&state={state}")
    assert "required+permissions" in r.headers["location"]
    assert respx.calls.last.request.url == oauth.REVOKE_URL
