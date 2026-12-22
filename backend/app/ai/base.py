"""Provider-neutral types. The rest of the app talks to AI providers only through these."""

from dataclasses import dataclass, field
from typing import Literal, Protocol


@dataclass(frozen=True)
class InputMessage:
    role: Literal["user", "assistant"]
    content: str


@dataclass(frozen=True)
class GenerateRequest:
    model: str
    # Stable instructions placed first so providers can cache them across requests.
    developer_prompt: str
    messages: list[InputMessage]
    max_output_tokens: int
    timeout_s: float
    reasoning_effort: str | None = None
    # Groups requests for prompt-cache accounting; the tenant ID, never viewer data.
    cache_key: str | None = None


@dataclass(frozen=True)
class Usage:
    input_tokens: int = 0  # total, including cached and cache-written tokens
    cached_input_tokens: int = 0
    # Cache writes at the provider's default lifetime (OpenAI 30m, Anthropic 5m)
    # and at its extended lifetime (OpenAI 12h, Anthropic 1h), which costs more.
    cache_write_standard_tokens: int = 0
    cache_write_extended_tokens: int = 0
    output_tokens: int = 0  # total, including reasoning tokens
    reasoning_tokens: int = 0

    @property
    def cache_write_tokens(self) -> int:
        return self.cache_write_standard_tokens + self.cache_write_extended_tokens


@dataclass(frozen=True)
class GenerateResult:
    text: str
    usage: Usage
    model: str
    response_id: str | None = None
    incomplete_reason: str | None = None


@dataclass
class ProviderError(Exception):
    message: str
    retryable: bool
    # Usage the provider still billed for a failed attempt, when it reported any.
    usage: Usage = field(default_factory=Usage)

    def __str__(self) -> str:
        return self.message


class AIProvider(Protocol):
    name: str

    async def generate(self, request: GenerateRequest, api_key: str) -> GenerateResult: ...

    async def check_credentials(self, api_key: str, model: str) -> None:
        """Raise ProviderError when the key cannot use `model`."""
        ...
