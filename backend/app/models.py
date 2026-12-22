"""Database schema. Every streamer-owned row carries tenant_id; queries must filter on it."""

import enum
import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Enum,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    type_annotation_map = {dict[str, Any]: JSONB, list[str]: JSONB}


def _pk() -> Mapped[uuid.UUID]:
    return mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)


def _created() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


def _tenant_fk() -> Mapped[uuid.UUID]:
    return mapped_column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), index=True)


USD = Numeric(12, 6)


class Role(enum.StrEnum):
    """Dashboard roles within a tenant. Platform admin is a user flag, not a membership."""

    streamer = "streamer"
    moderator = "moderator"


class Tenant(Base):
    __tablename__ = "tenants"
    id: Mapped[uuid.UUID] = _pk()
    name: Mapped[str] = mapped_column(String(100))
    created_at: Mapped[datetime] = _created()


class User(Base):
    __tablename__ = "users"
    id: Mapped[uuid.UUID] = _pk()
    email: Mapped[str] = mapped_column(String(254), unique=True)  # stored lowercased
    password_hash: Mapped[str] = mapped_column(String(255))
    display_name: Mapped[str] = mapped_column(String(100))
    is_platform_admin: Mapped[bool] = mapped_column(Boolean, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = _created()
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Membership(Base):
    __tablename__ = "memberships"
    user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True
    )
    role: Mapped[Role] = mapped_column(Enum(Role, name="role"))
    created_at: Mapped[datetime] = _created()


class Session(Base):
    """Server-side login session. Only a SHA-256 hash of the cookie token is stored."""

    __tablename__ = "sessions"
    id: Mapped[uuid.UUID] = _pk()
    user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    csrf_token: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ip: Mapped[str | None] = mapped_column(String(64))
    user_agent: Mapped[str | None] = mapped_column(String(300))


class ResponseLength(enum.StrEnum):
    short = "short"
    medium = "medium"
    long = "long"


class Personality(Base):
    __tablename__ = "personalities"
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True
    )
    assistant_name: Mapped[str] = mapped_column(String(50), default="Assistant")
    persona: Mapped[str] = mapped_column(Text, default="")
    lore: Mapped[str] = mapped_column(Text, default="")
    communication_style: Mapped[str] = mapped_column(Text, default="")
    humor_level: Mapped[int] = mapped_column(Integer, default=5)  # 0-10
    response_length: Mapped[ResponseLength] = mapped_column(
        Enum(ResponseLength, name="response_length"), default=ResponseLength.short
    )
    language: Mapped[str] = mapped_column(String(50), default="English")
    preferred_phrases: Mapped[list[str]] = mapped_column(default=list)
    prohibited_phrases: Mapped[list[str]] = mapped_column(default=list)
    boundaries: Mapped[str] = mapped_column(Text, default="")
    stream_knowledge: Mapped[str] = mapped_column(Text, default="")
    pronunciations: Mapped[dict[str, Any]] = mapped_column(default=dict)
    custom_instructions: Mapped[str] = mapped_column(Text, default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class AISettings(Base):
    __tablename__ = "ai_settings"
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True
    )
    provider: Mapped[str] = mapped_column(String(40), default="openai")
    model: Mapped[str] = mapped_column(String(100), default="gpt-6-luna")
    fallback_provider: Mapped[str | None] = mapped_column(String(40))
    fallback_model: Mapped[str | None] = mapped_column(String(100))
    max_output_tokens: Mapped[int] = mapped_column(Integer, default=300)
    reasoning_effort: Mapped[str | None] = mapped_column(String(20), default="none")
    request_timeout_s: Mapped[int] = mapped_column(Integer, default=20)
    max_retries: Mapped[int] = mapped_column(Integer, default=1)
    context_messages: Mapped[int] = mapped_column(Integer, default=12)
    max_input_tokens: Mapped[int] = mapped_column(Integer, default=8000)


class BudgetSettings(Base):
    __tablename__ = "budget_settings"
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True
    )
    monthly_cap_usd: Mapped[Decimal] = mapped_column(USD, default=Decimal(10))
    daily_cap_usd: Mapped[Decimal | None] = mapped_column(USD, default=Decimal(1))
    hourly_request_limit: Mapped[int | None] = mapped_column(Integer, default=150)
    # Above this share of the monthly cap, only high-priority requests (streamer commands) run.
    nonessential_cutoff_pct: Mapped[int] = mapped_column(Integer, default=90)


class ProviderCredential(Base):
    """An API key encrypted with ENCRYPTION_KEY. The plaintext never leaves the backend."""

    __tablename__ = "provider_credentials"
    __table_args__ = (UniqueConstraint("tenant_id", "provider"),)
    id: Mapped[uuid.UUID] = _pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    provider: Mapped[str] = mapped_column(String(40))
    encrypted_secret: Mapped[bytes] = mapped_column(LargeBinary)
    key_hint: Mapped[str] = mapped_column(String(12))  # last four characters, for display
    created_at: Mapped[datetime] = _created()


class ModelPrice(Base):
    """USD per million tokens. The newest row with effective_from <= now applies.

    Cache writes have a standard-lifetime rate and an extended-lifetime rate, matching
    Usage.cache_write_standard_tokens and Usage.cache_write_extended_tokens.
    """

    __tablename__ = "model_prices"
    __table_args__ = (UniqueConstraint("provider", "model", "effective_from"),)
    id: Mapped[uuid.UUID] = _pk()
    provider: Mapped[str] = mapped_column(String(40))
    model: Mapped[str] = mapped_column(String(100))
    input_per_mtok: Mapped[Decimal] = mapped_column(USD)
    cached_input_per_mtok: Mapped[Decimal] = mapped_column(USD)
    cache_write_per_mtok: Mapped[Decimal] = mapped_column(USD)
    cache_write_extended_per_mtok: Mapped[Decimal] = mapped_column(USD)
    output_per_mtok: Mapped[Decimal] = mapped_column(USD)
    effective_from: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    source_url: Mapped[str] = mapped_column(String(300))


class MessageSource(enum.StrEnum):
    simulated_chat = "simulated_chat"
    twitch_chat = "twitch_chat"
    voice = "voice"
    assistant = "assistant"


class ChatMessage(Base):
    __tablename__ = "chat_messages"
    __table_args__ = (Index("ix_chat_messages_tenant_created", "tenant_id", "created_at"),)
    id: Mapped[uuid.UUID] = _pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    source: Mapped[MessageSource] = mapped_column(Enum(MessageSource, name="message_source"))
    author_name: Mapped[str] = mapped_column(String(100))
    content: Mapped[str] = mapped_column(Text)
    is_simulated: Mapped[bool] = mapped_column(Boolean, default=False)
    ai_request_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("ai_requests.id"))
    created_at: Mapped[datetime] = _created()


class RequestStatus(enum.StrEnum):
    reserved = "reserved"  # budget held, provider call in flight
    succeeded = "succeeded"
    failed = "failed"


class AIRequest(Base):
    """One logical AI interaction, including its retries. Costs come from provider-reported usage."""

    __tablename__ = "ai_requests"
    __table_args__ = (Index("ix_ai_requests_tenant_created", "tenant_id", "created_at"),)
    id: Mapped[uuid.UUID] = _pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    interaction_type: Mapped[str] = mapped_column(String(40))
    priority: Mapped[str] = mapped_column(String(10))
    is_simulated: Mapped[bool] = mapped_column(Boolean, default=False)
    status: Mapped[RequestStatus] = mapped_column(Enum(RequestStatus, name="request_status"))
    provider: Mapped[str] = mapped_column(String(40))
    model: Mapped[str] = mapped_column(String(100))
    reserved_usd: Mapped[Decimal] = mapped_column(USD)
    cost_usd: Mapped[Decimal | None] = mapped_column(USD)
    input_tokens: Mapped[int] = mapped_column(Integer, default=0)
    cached_input_tokens: Mapped[int] = mapped_column(Integer, default=0)
    cache_write_tokens: Mapped[int] = mapped_column(Integer, default=0)
    output_tokens: Mapped[int] = mapped_column(Integer, default=0)
    reasoning_tokens: Mapped[int] = mapped_column(Integer, default=0)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    error: Mapped[str | None] = mapped_column(Text)
    provider_response_id: Mapped[str | None] = mapped_column(String(100))
    created_at: Mapped[datetime] = _created()
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class BudgetAlert(Base):
    """Records that a spending threshold was crossed, so each alert fires once per month."""

    __tablename__ = "budget_alerts"
    __table_args__ = (UniqueConstraint("tenant_id", "period", "threshold_pct"),)
    id: Mapped[uuid.UUID] = _pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    period: Mapped[str] = mapped_column(String(7))  # YYYY-MM
    threshold_pct: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = _created()


class TwitchAccountKind(enum.StrEnum):
    broadcaster = "broadcaster"  # the channel owner; grants the bot access to the channel
    bot = "bot"  # the dedicated account the assistant chats as


class TwitchConnection(Base):
    """An authorized Twitch account. Tokens are encrypted with ENCRYPTION_KEY."""

    __tablename__ = "twitch_connections"
    __table_args__ = (UniqueConstraint("tenant_id", "kind"),)
    id: Mapped[uuid.UUID] = _pk()
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    kind: Mapped[TwitchAccountKind] = mapped_column(Enum(TwitchAccountKind, name="twitch_account_kind"))
    twitch_user_id: Mapped[str] = mapped_column(String(32))
    login: Mapped[str] = mapped_column(String(64))
    scopes: Mapped[list[str]] = mapped_column(default=list)
    encrypted_access_token: Mapped[bytes] = mapped_column(LargeBinary)
    encrypted_refresh_token: Mapped[bytes] = mapped_column(LargeBinary)
    access_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_validated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # Set when Twitch rejects the refresh token; the streamer must reconnect.
    invalid_reason: Mapped[str | None] = mapped_column(String(200))
    connected_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = _created()


class OAuthState(Base):
    """A pending Twitch authorization. Single use, short-lived, bound to the starting session."""

    __tablename__ = "oauth_states"
    state_hash: Mapped[bytes] = mapped_column(LargeBinary(32), primary_key=True)
    tenant_id: Mapped[uuid.UUID] = _tenant_fk()
    session_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("sessions.id", ondelete="CASCADE"))
    kind: Mapped[TwitchAccountKind] = mapped_column(Enum(TwitchAccountKind, name="twitch_account_kind"))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AuditLog(Base):
    __tablename__ = "audit_logs"
    __table_args__ = (Index("ix_audit_logs_tenant_created", "tenant_id", "created_at"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tenant_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("tenants.id", ondelete="CASCADE"))
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    action: Mapped[str] = mapped_column(String(80))
    details: Mapped[dict[str, Any]] = mapped_column(default=dict)
    ip: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = _created()
