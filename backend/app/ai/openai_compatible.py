"""Chat Completions providers: Groq, xAI, OpenRouter, Ollama, and custom compatible endpoints.

Implemented against each service's docs. Not yet exercised against the live APIs.
"""

from typing import Any

from app.ai.base import GenerateRequest, GenerateResult, ProviderError, Usage
from app.ai.http_provider import get_json, post_json


class OpenAICompatibleProvider:
    def __init__(
        self,
        name: str,
        label: str,
        base_url: str,
        *,
        reasoning_outside_completion: bool = False,
        send_reasoning_effort: bool = True,
    ) -> None:
        self.name = name
        self.label = label
        self.base_url = base_url.rstrip("/")
        # xAI's docs suggest reasoning tokens are not part of completion_tokens. Counting
        # them on top can only overstate cost, which is the safe side for a budget.
        self.reasoning_outside_completion = reasoning_outside_completion
        self.send_reasoning_effort = send_reasoning_effort

    def parse_usage(self, raw: dict[str, Any]) -> Usage:
        prompt_details = raw.get("prompt_tokens_details") or {}
        reasoning = (raw.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0
        output = raw.get("completion_tokens") or 0
        if self.reasoning_outside_completion:
            output += reasoning
        return Usage(
            input_tokens=raw.get("prompt_tokens") or 0,  # includes cached tokens
            cached_input_tokens=prompt_details.get("cached_tokens") or 0,
            cache_write_standard_tokens=prompt_details.get("cache_write_tokens") or 0,
            output_tokens=output,
            reasoning_tokens=reasoning,
        )

    async def generate(self, request: GenerateRequest, api_key: str) -> GenerateResult:
        body: dict[str, Any] = {
            "model": request.model,
            "messages": [
                {"role": "system", "content": request.developer_prompt},
                *({"role": m.role, "content": m.content} for m in request.messages),
            ],
            "max_completion_tokens": request.max_output_tokens,
        }
        if request.reasoning_effort and self.send_reasoning_effort:
            body["reasoning_effort"] = request.reasoning_effort
        data = await post_json(
            f"{self.base_url}/chat/completions",
            {"Authorization": f"Bearer {api_key}"},
            body,
            request.timeout_s,
            self.label,
        )
        usage = self.parse_usage(data.get("usage") or {})
        choices = data.get("choices") or []
        if not choices:
            raise ProviderError(f"{self.label} returned no choices", retryable=True, usage=usage)
        finish = choices[0].get("finish_reason")
        return GenerateResult(
            text=(choices[0].get("message") or {}).get("content", "").strip(),
            usage=usage,
            model=data.get("model", request.model),
            response_id=data.get("id"),
            incomplete_reason=finish if finish not in (None, "stop") else None,
        )

    async def check_credentials(self, api_key: str, model: str) -> None:
        try:
            await get_json(f"{self.base_url}/models/{model}", {"Authorization": f"Bearer {api_key}"}, 15, self.label)
        except ProviderError as exc:
            if "404" in exc.message:
                raise ProviderError(f"This API key cannot use the model '{model}'", retryable=False) from exc
            raise
