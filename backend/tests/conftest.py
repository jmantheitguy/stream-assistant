"""Tests run against a real Postgres database (TEST_DATABASE_URL), migrated with Alembic."""

import os

os.environ["DATABASE_URL"] = os.environ.get(
    "TEST_DATABASE_URL", "postgresql+asyncpg://stream:stream@localhost:5432/stream_assistant_test"
)
os.environ["ENCRYPTION_KEY"] = "dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktdGVzdC0="
os.environ["SETUP_TOKEN"] = "test-setup-token"
os.environ["OPENAI_API_KEY"] = "sk-test-platform-key-0000"
os.environ["TWITCH_CLIENT_ID"] = "test-client"
os.environ["TWITCH_CLIENT_SECRET"] = "test-secret"
os.environ["COOKIE_SECURE"] = "false"

import asyncio  # noqa: E402
from collections.abc import AsyncIterator  # noqa: E402
from dataclasses import dataclass  # noqa: E402

import httpx  # noqa: E402
import pytest  # noqa: E402
from alembic import command  # noqa: E402
from alembic.config import Config  # noqa: E402
from sqlalchemy import text  # noqa: E402

from app.db import SessionLocal, engine  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Membership, Role, Tenant, User  # noqa: E402
from app.security import hash_password, login_limiter  # noqa: E402

PASSWORD = " ".join(["long", "test", "passphrase", "value"])


@pytest.fixture(scope="session", autouse=True)
async def migrated() -> AsyncIterator[None]:
    cfg = Config(os.path.join(os.path.dirname(__file__), "..", "alembic.ini"))
    # Alembic's env.py runs its own event loop, so run it outside this one.
    await asyncio.to_thread(command.downgrade, cfg, "base")
    await asyncio.to_thread(command.upgrade, cfg, "head")
    yield
    await engine.dispose()


@pytest.fixture(autouse=True)
async def clean_db() -> AsyncIterator[None]:
    login_limiter._hits.clear()
    yield
    async with engine.begin() as conn:
        tables = [
            "audit_logs", "chat_messages", "ai_requests", "budget_alerts", "provider_credentials",
            "oauth_states", "twitch_connections", "sessions", "memberships", "personalities",
            "ai_settings", "budget_settings", "users", "tenants",
        ]  # fmt: skip
        await conn.execute(text(f"TRUNCATE {', '.join(tables)} CASCADE"))


@pytest.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


@dataclass
class Signed:
    client: httpx.AsyncClient
    tenant_id: str
    csrf: str

    def headers(self) -> dict[str, str]:
        return {"X-CSRF-Token": self.csrf}

    def path(self, p: str) -> str:
        return f"/api/tenants/{self.tenant_id}{p}"


@pytest.fixture
async def streamer(client: httpx.AsyncClient) -> Signed:
    r = await client.post(
        "/api/auth/setup",
        json={
            "setup_token": "test-setup-token",
            "email": "owner@example.com",
            "password": PASSWORD,
            "display_name": "Owner",
            "channel_name": "ownerchan",
        },
    )
    assert r.status_code == 200, r.text
    body = r.json()
    return Signed(client, body["memberships"][0]["tenant_id"], body["csrf_token"])


async def make_user(email: str, role: Role | None, tenant_id: str | None = None) -> str:
    """Create a user; with role, a member of tenant_id (or of a fresh tenant). Returns tenant id."""
    async with SessionLocal() as db:
        if tenant_id is None:
            tenant = Tenant(name=f"{email}-chan")
            db.add(tenant)
            await db.flush()
            tenant_id = str(tenant.id)
        user = User(email=email, password_hash=hash_password(PASSWORD), display_name=email)
        db.add(user)
        await db.flush()
        if role:
            db.add(Membership(user_id=user.id, tenant_id=tenant_id, role=role))
        await db.commit()
    return tenant_id


async def sign_in(email: str) -> Signed:
    c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
    r = await c.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert r.status_code == 200, r.text
    body = r.json()
    tenant = body["memberships"][0]["tenant_id"] if body["memberships"] else ""
    return Signed(c, tenant, body["csrf_token"])
