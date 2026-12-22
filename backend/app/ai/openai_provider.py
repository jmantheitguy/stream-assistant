"""OpenAI Responses API provider."""

from typing import Any

import openai
from openai import AsyncOpenAI

from app.ai.base import GenerateRequest, GenerateResult, ProviderError, Usage


def _usage(raw: Any) -> Usage:
    if raw is None:
        return Usage()
    inp = raw.input_tokens_details
    writes = getattr(inp, "cache_write_tokens", 0) or 0
    details = getattr(inp, "cache_write_tokens_details", None)
    w30, w12 = (details.ttl_30m_tokens, details.ttl_12h_tokens) if details else (writes, 0)
    return Usage(
        input_tokens=raw.input_tokens,
        cached_input_tokens=inp.cached_tokens or 0,
        cache_write_standard_tokens=w30,
        cache_write_extended_tokens=w12,
        output_tokens=raw.output_tokens,
        reasoning_tokens=raw.output_tokens_details.reasoning_tokens or 0,
    )


class OpenAIProvider:
    name = "openai"

    def _client(self, api_key: str, timeout_s: float) -> AsyncOpenAI:
        # Retries happen in the conversation service so every attempt is accounted for.
        return AsyncOpenAI(api_key=api_key, timeout=timeout_s, max_retries=0)

    async def generate(self, request: GenerateRequest, api_key: str) -> GenerateResult:
        params: dict[str, Any] = {
            "model": request.model,
            "input": [
                {
                    "role": "developer",
                    "content": [
                        {
                            "type": "input_text",
                            "text": request.developer_prompt,
                            # Cache only the stable prefix. Without this, implicit caching would
                            # write the changing chat context at 1.25x input price every request.
                            "prompt_cache_breakpoint": {"mode": "explicit"},
                        }
                    ],
                },
                *({"role": m.role, "content": m.content} for m in request.messages),
            ],
            "max_output_tokens": request.max_output_tokens,
            "store": False,
            "extra_body": {"prompt_cache_options": {"mode": "explicit", "ttl": "30m"}},
        }
        if request.reasoning_effort:
            params["reasoning"] = {"effort": request.reasoning_effort}
        if request.cache_key:
            params["prompt_cache_key"] = request.cache_key

        try:
            response = await self._client(api_key, request.timeout_s).responses.create(**params)
        except openai.APITimeoutError as exc:
            raise ProviderError("OpenAI request timed out", retryable=True) from exc
        except openai.APIConnectionError as exc:
            raise ProviderError("Could not reach OpenAI", retryable=True) from exc
        except openai.RateLimitError as exc:
            raise ProviderError(f"OpenAI rate limit: {_message(exc)}", retryable=True) from exc
        except openai.InternalServerError as exc:
            raise ProviderError(f"OpenAI server error: {_message(exc)}", retryable=True) from exc
        except openai.APIStatusError as exc:
            raise ProviderError(f"OpenAI rejected the request ({exc.status_code}): {_message(exc)}", retryable=False) from exc

        usage = _usage(response.usage)
        if response.status == "failed":
            error = response.error.message if response.error else "unknown error"
            raise ProviderError(f"OpenAI response failed: {error}", retryable=True, usage=usage)
        incomplete = response.incomplete_details.reason if response.incomplete_details else None
        return GenerateResult(
            text=response.output_text.strip(),
            usage=usage,
            model=response.model,
            response_id=response.id,
            incomplete_reason=incomplete,
        )

    async def check_credentials(self, api_key: str, model: str) -> None:
        try:
            await self._client(api_key, 15).models.retrieve(model)
        except openai.AuthenticationError as exc:
            raise ProviderError("OpenAI rejected the API key", retryable=False) from exc
        except openai.NotFoundError as exc:
            raise ProviderError(f"This API key cannot use the model '{model}'", retryable=False) from exc
        except openai.APIError as exc:
            raise ProviderError(f"OpenAI check failed: {_message(exc)}", retryable=True) from exc


def _message(exc: openai.APIError) -> str:
    body = exc.body if isinstance(exc.body, dict) else {}
    return str(body.get("message") or exc.message)[:300]
