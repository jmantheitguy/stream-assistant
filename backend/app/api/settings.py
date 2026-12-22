"""Per-channel configuration: personality, AI model settings, budget, and provider keys."""

from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select

from app.ai.base import ProviderError
from app.ai.pricing import PriceMissing, get_price
from app.ai.registry import PROVIDERS, enabled_providers, get_provider, resolve_api_key
from app.audit import audit
from app.deps import DB, ModeratorAccess, StreamerAccess, client_ip
from app.models import (
    AISettings,
    BudgetSettings,
    ModelPrice,
    Personality,
    ProviderCredential,
    ResponseLength,
)
from app.security import encrypt_secret

router = APIRouter(prefix="/api/tenants/{tenant_id}", tags=["settings"])

ShortText = Field(default="", max_length=4000)


class PersonalityIn(BaseModel):
    assistant_name: str = Field(min_length=1, max_length=50)
    persona: str = ShortText
    lore: str = ShortText
    communication_style: str = ShortText
    humor_level: int = Field(ge=0, le=10)
    response_length: ResponseLength
    language: str = Field(min_length=1, max_length=50)
    preferred_phrases: list[str] = Field(default_factory=list, max_length=30)
    prohibited_phrases: list[str] = Field(default_factory=list, max_length=100)
    boundaries: str = ShortText
    stream_knowledge: str = Field(default="", max_length=8000)
    pronunciations: dict[str, str] = Field(default_factory=dict, max_length=50)
    custom_instructions: str = ShortText


class PersonalityOut(PersonalityIn):
    model_config = ConfigDict(from_attributes=True)


@router.get("/personality", response_model=PersonalityOut)
async def get_personality(access: ModeratorAccess, db: DB) -> Personality:
    personality = await db.get(Personality, access.tenant_id)
    if personality is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    return personality


@router.put("/personality", response_model=PersonalityOut)
async def put_personality(body: PersonalityIn, access: StreamerAccess, request: Request, db: DB) -> Personality:
    personality = await db.get(Personality, access.tenant_id)
    if personality is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    for key, value in body.model_dump().items():
        setattr(personality, key, value)
    audit(db, "personality.updated", actor_user_id=access.user.id, tenant_id=access.tenant_id, ip=client_ip(request))
    await db.commit()
    return personality


class AISettingsIn(BaseModel):
    provider: str
    model: str = Field(min_length=1, max_length=100)
    fallback_provider: str | None = None
    fallback_model: str | None = Field(default=None, max_length=100)
    max_output_tokens: int = Field(ge=16, le=4000)
    reasoning_effort: Literal["none", "low", "medium", "high"] | None
    request_timeout_s: int = Field(ge=5, le=120)
    max_retries: int = Field(ge=0, le=3)
    context_messages: int = Field(ge=0, le=50)
    max_input_tokens: int = Field(ge=500, le=100_000)


class AISettingsOut(AISettingsIn):
    model_config = ConfigDict(from_attributes=True)


@router.get("/ai-settings", response_model=AISettingsOut)
async def get_ai_settings(access: StreamerAccess, db: DB) -> AISettings:
    row = await db.get(AISettings, access.tenant_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    return row


@router.put("/ai-settings", response_model=AISettingsOut)
async def put_ai_settings(body: AISettingsIn, access: StreamerAccess, request: Request, db: DB) -> AISettings:
    pairs = [(body.provider, body.model)]
    if body.fallback_provider or body.fallback_model:
        if not (body.fallback_provider and body.fallback_model):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Set both fallback provider and model, or neither")
        pairs.append((body.fallback_provider, body.fallback_model))
    for provider, model in pairs:
        if provider not in enabled_providers():
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, f"Provider '{provider}' is not enabled on this server")
        try:
            await get_price(db, provider, model)
        except PriceMissing as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, f"{exc}. Add its price before selecting it.") from exc
    row = await db.get(AISettings, access.tenant_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    for key, value in body.model_dump().items():
        setattr(row, key, value)
    audit(
        db,
        "ai_settings.updated",
        actor_user_id=access.user.id,
        tenant_id=access.tenant_id,
        ip=client_ip(request),
        **body.model_dump(),
    )
    await db.commit()
    return row


class BudgetIn(BaseModel):
    monthly_cap_usd: Decimal = Field(ge=0, le=10_000, decimal_places=2)
    daily_cap_usd: Decimal | None = Field(default=None, ge=0, le=10_000, decimal_places=2)
    hourly_request_limit: int | None = Field(default=None, ge=0, le=10_000)
    nonessential_cutoff_pct: int = Field(ge=0, le=100)


class BudgetOut(BudgetIn):
    model_config = ConfigDict(from_attributes=True)


@router.get("/budget", response_model=BudgetOut)
async def get_budget(access: ModeratorAccess, db: DB) -> BudgetSettings:
    row = await db.get(BudgetSettings, access.tenant_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    return row


@router.put("/budget", response_model=BudgetOut)
async def put_budget(body: BudgetIn, access: StreamerAccess, request: Request, db: DB) -> BudgetSettings:
    row = await db.scalar(select(BudgetSettings).where(BudgetSettings.tenant_id == access.tenant_id).with_for_update())
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    before = BudgetOut.model_validate(row).model_dump(mode="json")
    for key, value in body.model_dump().items():
        setattr(row, key, value)
    audit(
        db,
        "budget.updated",
        actor_user_id=access.user.id,
        tenant_id=access.tenant_id,
        ip=client_ip(request),
        before=before,
        after=body.model_dump(mode="json"),
    )
    await db.commit()
    return row


class CredentialOut(BaseModel):
    provider: str
    source: Literal["tenant", "platform", "none"]
    key_hint: str | None


class CredentialIn(BaseModel):
    api_key: str = Field(min_length=10, max_length=300)


@router.get("/credentials", response_model=list[CredentialOut])
async def list_credentials(access: StreamerAccess, db: DB) -> list[CredentialOut]:
    stored = {
        c.provider: c.key_hint
        for c in await db.scalars(select(ProviderCredential).where(ProviderCredential.tenant_id == access.tenant_id))
    }
    out = []
    for name in sorted(enabled_providers()):
        if name in stored:
            out.append(CredentialOut(provider=name, source="tenant", key_hint=stored[name]))
        else:
            key, source = await resolve_api_key(db, access.tenant_id, name)
            out.append(CredentialOut(provider=name, source=source, key_hint=key[-4:] if key else None))  # type: ignore[arg-type]
    return out


@router.put("/credentials/{provider}", response_model=CredentialOut)
async def put_credential(provider: str, body: CredentialIn, access: StreamerAccess, request: Request, db: DB) -> CredentialOut:
    if provider not in enabled_providers():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Provider is not enabled")
    settings = await db.get(AISettings, access.tenant_id)
    key = body.api_key.strip()
    # Validate against the model this channel uses with that provider, when there is one.
    model = None
    if settings and settings.provider == provider:
        model = settings.model
    elif settings and settings.fallback_provider == provider:
        model = settings.fallback_model
    model = model or await db.scalar(select(ModelPrice.model).where(ModelPrice.provider == provider).limit(1))
    if not model:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, f"Add a priced model for {provider} before storing its key")
    try:
        await get_provider(provider).check_credentials(key, model)
    except ProviderError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    await db.execute(
        delete(ProviderCredential).where(
            ProviderCredential.tenant_id == access.tenant_id, ProviderCredential.provider == provider
        )
    )
    db.add(
        ProviderCredential(tenant_id=access.tenant_id, provider=provider, encrypted_secret=encrypt_secret(key), key_hint=key[-4:])
    )
    audit(
        db,
        "credential.stored",
        actor_user_id=access.user.id,
        tenant_id=access.tenant_id,
        ip=client_ip(request),
        provider=provider,
    )
    await db.commit()
    return CredentialOut(provider=provider, source="tenant", key_hint=key[-4:])


@router.delete("/credentials/{provider}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_credential(provider: str, access: StreamerAccess, request: Request, db: DB) -> None:
    await db.execute(
        delete(ProviderCredential).where(
            ProviderCredential.tenant_id == access.tenant_id, ProviderCredential.provider == provider
        )
    )
    audit(
        db,
        "credential.deleted",
        actor_user_id=access.user.id,
        tenant_id=access.tenant_id,
        ip=client_ip(request),
        provider=provider,
    )
    await db.commit()


@router.post("/ai-settings/test")
async def test_connection(access: StreamerAccess, db: DB) -> dict[str, str]:
    """Check that the configured key can use the configured model, without generating text."""
    settings = await db.get(AISettings, access.tenant_id)
    if settings is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Not found")
    key, source = await resolve_api_key(db, access.tenant_id, settings.provider)
    if not key:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"No API key is configured for {settings.provider}")
    try:
        await get_provider(settings.provider).check_credentials(key, settings.model)
    except ProviderError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    return {"status": "ok", "provider": settings.provider, "model": settings.model, "key_source": source}


class ProviderOut(BaseModel):
    name: str
    label: str
    enabled: bool


@router.get("/providers", response_model=list[ProviderOut])
async def list_providers(access: ModeratorAccess) -> list[ProviderOut]:
    enabled = enabled_providers()
    return [ProviderOut(name=n, label=info.label, enabled=n in enabled) for n, info in PROVIDERS.items()]


class PriceOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    provider: str
    model: str
    input_per_mtok: Decimal
    cached_input_per_mtok: Decimal
    cache_write_per_mtok: Decimal
    cache_write_extended_per_mtok: Decimal
    output_per_mtok: Decimal
    source_url: str


@router.get("/model-prices", response_model=list[PriceOut])
async def list_prices(access: ModeratorAccess, db: DB) -> list[ModelPrice]:
    return list((await db.scalars(select(ModelPrice).order_by(ModelPrice.provider, ModelPrice.model))).all())
