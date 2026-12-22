"""Application settings, read from environment variables (see .env.example)."""

from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    environment: Literal["development", "test", "production"] = "development"
    database_url: str = "postgresql+asyncpg://stream:stream@localhost:5432/stream_assistant"

    # Fernet key (urlsafe base64, 32 bytes) used to encrypt stored provider credentials.
    encryption_key: SecretStr
    # One-time token that authorizes creating the first platform administrator.
    setup_token: SecretStr | None = None

    # Comma-separated providers that may be selected and called. Adapters exist for
    # openai, anthropic, gemini, groq, xai, openrouter, ollama, and custom.
    enabled_ai_providers: str = "openai"

    # Platform-level provider keys, used when a streamer has not stored their own.
    openai_api_key: SecretStr | None = None
    anthropic_api_key: SecretStr | None = None
    gemini_api_key: SecretStr | None = None
    groq_api_key: SecretStr | None = None
    xai_api_key: SecretStr | None = None
    openrouter_api_key: SecretStr | None = None
    ollama_api_key: SecretStr | None = None
    ollama_base_url: str = "http://localhost:11434/v1"
    # Any other OpenAI-compatible Chat Completions endpoint, registered as "custom".
    openai_compatible_base_url: str | None = None
    openai_compatible_api_key: SecretStr | None = None

    # Twitch application (https://dev.twitch.tv/console/apps). Redirect URL:
    # {public_base_url}/api/twitch/callback
    twitch_client_id: str | None = None
    twitch_client_secret: SecretStr | None = None
    public_base_url: str = "http://localhost:8000"

    session_ttl_hours: int = Field(default=24 * 7, ge=1)
    # Cookies are Secure everywhere except local development over plain HTTP.
    cookie_secure: bool = True
    log_level: str = "INFO"

    @field_validator("database_url")
    @classmethod
    def use_asyncpg(cls, value: str) -> str:
        # Railway provides postgresql:// URLs; SQLAlchemy needs the async driver named.
        for prefix in ("postgres://", "postgresql://"):
            if value.startswith(prefix):
                return "postgresql+asyncpg://" + value[len(prefix) :]
        return value


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
