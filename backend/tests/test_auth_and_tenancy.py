from app.models import Role
from tests.conftest import Signed, make_user, sign_in


async def test_setup_works_once(streamer: Signed) -> None:
    r = await streamer.client.post(
        "/api/auth/setup",
        json={
            "setup_token": "test-setup-token",
            "email": "second@example.com",
            "password": "another long password",
            "display_name": "X",
            "channel_name": "x",
        },
    )
    assert r.status_code == 409


async def test_mutations_require_csrf_header(streamer: Signed) -> None:
    body = (await streamer.client.get(streamer.path("/personality"))).json()
    assert (await streamer.client.put(streamer.path("/personality"), json=body)).status_code == 403
    ok = await streamer.client.put(streamer.path("/personality"), json=body, headers=streamer.headers())
    assert ok.status_code == 200


async def test_other_tenants_streamer_cannot_see_or_change_this_tenant(streamer: Signed) -> None:
    await make_user("rival@example.com", Role.streamer)
    rival = await sign_in("rival@example.com")
    assert rival.tenant_id != streamer.tenant_id
    for method, p in [("GET", "/personality"), ("GET", "/usage/summary"), ("GET", "/twitch"), ("DELETE", "/credentials/openai")]:
        r = await rival.client.request(method, streamer.path(p), headers=rival.headers())
        assert r.status_code == 404, (method, p)


async def test_moderator_can_read_but_not_change_configuration(streamer: Signed) -> None:
    await make_user("mod@example.com", Role.moderator, streamer.tenant_id)
    mod = await sign_in("mod@example.com")
    body = (await mod.client.get(streamer.path("/personality"))).json()
    assert body["assistant_name"] == "Assistant"
    assert (await mod.client.put(streamer.path("/personality"), json=body, headers=mod.headers())).status_code == 404
    assert (await mod.client.get(streamer.path("/credentials"))).status_code == 404


async def test_disabled_provider_cannot_be_selected(streamer: Signed) -> None:
    settings = (await streamer.client.get(streamer.path("/ai-settings"))).json()
    r = await streamer.client.put(
        streamer.path("/ai-settings"), json={**settings, "provider": "anthropic"}, headers=streamer.headers()
    )
    assert r.status_code == 422
    providers = {p["name"]: p["enabled"] for p in (await streamer.client.get(streamer.path("/providers"))).json()}
    assert providers["openai"] and not providers["anthropic"]


async def test_platform_key_is_never_returned_in_full(streamer: Signed) -> None:
    r = await streamer.client.get(streamer.path("/credentials"))
    assert r.json() == [{"provider": "openai", "source": "platform", "key_hint": "0000"}]
    assert "sk-test" not in r.text


async def test_logout_revokes_session_server_side(streamer: Signed) -> None:
    token = streamer.client.cookies["sa_session"]
    assert (await streamer.client.post("/api/auth/logout", headers=streamer.headers())).status_code == 204
    # Replaying the old cookie must fail, not just the browser forgetting it.
    streamer.client.cookies.set("sa_session", token)
    assert (await streamer.client.get("/api/auth/me")).status_code == 401
