"""Available providers, which of them are enabled, and where each tenant's key comes from.

Every adapter is registered, but only providers listed in ENABLED_AI_PROVIDERS can be
selected or called. Base URLs come from server configuration only, never from users,
so a tenant cannot point the backend at an arbitrary host.
"""

import uuid
from dataclasses import dataclass

from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.anthropic_provider import AnthropicProvider
from app.ai.base import AIProvider
from app.ai.gemini_provider import GeminiProvider
from app.ai.openai_compatible import OpenAICompatibleProvider
from app.ai.openai_provider import OpenAIProvider
from app.config import Settings, get_settings
from app.models import ProviderCredential
from app.security import decrypt_secret


class ProviderUnavailable(Exception):
    pass


@dataclass(frozen=True)
class ProviderInfo:
    label: str
    adapter: AIProvider
    # Ollama ignores keys; it gets a placeholder when no key is configured.
    requires_key: bool = True


def _build(settings: Settings) -> dict[str, ProviderInfo]:
    providers = {
        "openai": ProviderInfo("OpenAI", OpenAIProvider()),
        "anthropic": ProviderInfo("Anthropic", AnthropicProvider()),
        "gemini": ProviderInfo("Google Gemini", GeminiProvider()),
        "groq": ProviderInfo("Groq", OpenAICompatibleProvider("groq", "Groq", "https://api.groq.com/openai/v1")),
        "xai": ProviderInfo(
            "xAI", OpenAICompatibleProvider("xai", "xAI", "https://api.x.ai/v1", reasoning_outside_completion=True)
        ),
        "openrouter": ProviderInfo(
            "OpenRouter", OpenAICompatibleProvider("openrouter", "OpenRouter", "https://openrouter.ai/api/v1")
        ),
        "ollama": ProviderInfo(
            "Ollama", OpenAICompatibleProvider("ollama", "Ollama", settings.ollama_base_url), requires_key=False
        ),
    }
    if settings.openai_compatible_base_url:
        providers["custom"] = ProviderInfo(
            "Custom (OpenAI-compatible)",
            OpenAICompatibleProvider("custom", "Custom endpoint", settings.openai_compatible_base_url),
        )
    return providers


PROVIDERS = _build(get_settings())


def enabled_providers() -> set[str]:
    return {p.strip() for p in get_settings().enabled_ai_providers.split(",") if p.strip()} & PROVIDERS.keys()


def get_provider(name: str) -> AIProvider:
    if name not in enabled_providers():
        raise ProviderUnavailable(f"AI provider '{name}' is not enabled on this server")
    return PROVIDERS[name].adapter


def _platform_key(provider: str) -> str | None:
    s = get_settings()
    keys: dict[str, SecretStr | None] = {
        "openai": s.openai_api_key,
        "anthropic": s.anthropic_api_key,
        "gemini": s.gemini_api_key,
        "groq": s.groq_api_key,
        "xai": s.xai_api_key,
        "openrouter": s.openrouter_api_key,
        "ollama": s.ollama_api_key,
        "custom": s.openai_compatible_api_key,
    }
    secret = keys.get(provider)
    return secret.get_secret_value() if secret else None


async def resolve_api_key(db: AsyncSession, tenant_id: uuid.UUID, provider: str) -> tuple[str | None, str]:
    """Return (key, source): the tenant's stored key first, then the platform key from the environment."""
    get_provider(provider)  # raises when the provider is disabled
    credential = await db.scalar(
        select(ProviderCredential).where(ProviderCredential.tenant_id == tenant_id, ProviderCredential.provider == provider)
    )
    if credential:
        return decrypt_secret(credential.encrypted_secret), "tenant"
    key = _platform_key(provider)
    if key:
        return key, "platform"
    if not PROVIDERS[provider].requires_key:
        return "unused", "platform"
    return None, "none"
