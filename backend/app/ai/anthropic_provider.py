"""Anthropic Messages API provider (https://platform.claude.com/docs/en/api/http/messages/create).

Implemented against the docs, version 2026-10-21. Not yet exercised against the live API.
"""

from typing import Any

from app.ai.base import GenerateRequest, GenerateResult, ProviderError, Usage
from app.ai.http_provider import get_json, post_json

BASE_URL = "https://api.anthropic.com/v1"
API_VERSION = "2026-10-21"


def _headers(api_key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {api_key}", "anthropic-version": API_VERSION}


def parse_usage(raw: dict[str, Any]) -> Usage:
    # Anthropic's input_tokens excludes cache reads and writes; Usage.input_tokens is the total.
    creation = raw.get("cache_creation") or {}
    writes = raw.get("cache_creation_input_tokens") or 0
    w5m = creation.get("ephemeral_5m_input_tokens", writes)
    w1h = creation.get("ephemeral_1h_input_tokens", 0)
    reads = raw.get("cache_read_input_tokens") or 0
    return Usage(
        input_tokens=(raw.get("input_tokens") or 0) + reads + writes,
        cached_input_tokens=reads,
        cache_write_standard_tokens=w5m,
        cache_write_extended_tokens=w1h,
        output_tokens=raw.get("output_tokens") or 0,  # includes thinking tokens
        reasoning_tokens=(raw.get("output_tokens_details") or {}).get("thinking_tokens") or 0,
    )


class AnthropicProvider:
    name = "anthropic"

    async def generate(self, request: GenerateRequest, api_key: str) -> GenerateResult:
        body: dict[str, Any] = {
            "model": request.model,
            "max_tokens": request.max_output_tokens,
            # Cache the stable personality prefix; chat context after it is not cached.
            "system": [{"type": "text", "text": request.developer_prompt, "cache_control": {"type": "ephemeral"}}],
            "messages": [{"role": m.role, "content": m.content} for m in request.messages],
        }
        if request.reasoning_effort == "none":
            body["thinking"] = {"type": "disabled"}
        elif request.reasoning_effort:
            body["output_config"] = {"effort": request.reasoning_effort}
        data = await post_json(f"{BASE_URL}/messages", _headers(api_key), body, request.timeout_s, "Anthropic")
        text = "".join(block.get("text", "") for block in data.get("content", []) if block.get("type") == "text")
        stop = data.get("stop_reason")
        return GenerateResult(
            text=text.strip(),
            usage=parse_usage(data.get("usage") or {}),
            model=data.get("model", request.model),
            response_id=data.get("id"),
            incomplete_reason=stop if stop in ("max_tokens", "refusal") else None,
        )

    async def check_credentials(self, api_key: str, model: str) -> None:
        try:
            await get_json(f"{BASE_URL}/models/{model}", _headers(api_key), 15, "Anthropic")
        except ProviderError as exc:
            if "404" in exc.message:
                raise ProviderError(f"This API key cannot use the model '{model}'", retryable=False) from exc
            raise
