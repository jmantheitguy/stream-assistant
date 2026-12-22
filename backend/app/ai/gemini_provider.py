"""Google Gemini generateContent provider (https://ai.google.dev/api/generate-content).

Implemented against the docs. Not yet exercised against the live API.
"""

from typing import Any

from app.ai.base import GenerateRequest, GenerateResult, ProviderError, Usage
from app.ai.http_provider import get_json, post_json

BASE_URL = "https://generativelanguage.googleapis.com/v1beta"


def parse_usage(raw: dict[str, Any]) -> Usage:
    # promptTokenCount already includes cached tokens. Thinking tokens are billed as output
    # but reported outside candidatesTokenCount, so they are added here.
    thoughts = raw.get("thoughtsTokenCount") or 0
    return Usage(
        input_tokens=(raw.get("promptTokenCount") or 0) + (raw.get("toolUsePromptTokenCount") or 0),
        cached_input_tokens=raw.get("cachedContentTokenCount") or 0,
        output_tokens=(raw.get("candidatesTokenCount") or 0) + thoughts,
        reasoning_tokens=thoughts,
    )


class GeminiProvider:
    name = "gemini"

    async def generate(self, request: GenerateRequest, api_key: str) -> GenerateResult:
        config: dict[str, Any] = {"maxOutputTokens": request.max_output_tokens}
        # Gemini has no "none" level; leaving thinkingConfig out uses the model's default.
        if request.reasoning_effort and request.reasoning_effort != "none":
            config["thinkingConfig"] = {"thinkingLevel": request.reasoning_effort}
        body = {
            "systemInstruction": {"parts": [{"text": request.developer_prompt}]},
            "contents": [
                {"role": "model" if m.role == "assistant" else "user", "parts": [{"text": m.content}]} for m in request.messages
            ],
            "generationConfig": config,
        }
        data = await post_json(
            f"{BASE_URL}/models/{request.model}:generateContent",
            {"x-goog-api-key": api_key},
            body,
            request.timeout_s,
            "Gemini",
        )
        usage = parse_usage(data.get("usageMetadata") or {})
        candidates = data.get("candidates") or []
        if not candidates:
            reason = (data.get("promptFeedback") or {}).get("blockReason", "no candidates")
            return GenerateResult(text="", usage=usage, model=request.model, incomplete_reason=f"blocked: {reason}")
        first = candidates[0]
        text = "".join(p.get("text", "") for p in (first.get("content") or {}).get("parts", []) if not p.get("thought"))
        finish = first.get("finishReason")
        return GenerateResult(
            text=text.strip(),
            usage=usage,
            model=data.get("modelVersion", request.model),
            response_id=data.get("responseId"),
            incomplete_reason=finish if finish not in (None, "STOP") else None,
        )

    async def check_credentials(self, api_key: str, model: str) -> None:
        try:
            await get_json(f"{BASE_URL}/models/{model}", {"x-goog-api-key": api_key}, 15, "Gemini")
        except ProviderError as exc:
            if "404" in exc.message:
                raise ProviderError(f"This API key cannot use the model '{model}'", retryable=False) from exc
            raise
