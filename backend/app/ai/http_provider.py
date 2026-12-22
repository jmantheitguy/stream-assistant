"""Shared HTTP error handling for providers called with httpx instead of a vendor SDK."""

from typing import Any

import httpx

from app.ai.base import ProviderError


async def post_json(url: str, headers: dict[str, str], body: dict[str, Any], timeout_s: float, label: str) -> dict[str, Any]:
    return await _send("POST", url, headers, timeout_s, label, body)


async def get_json(url: str, headers: dict[str, str], timeout_s: float, label: str) -> dict[str, Any]:
    return await _send("GET", url, headers, timeout_s, label)


async def _send(
    method: str, url: str, headers: dict[str, str], timeout_s: float, label: str, body: dict[str, Any] | None = None
) -> dict[str, Any]:
    try:
        async with httpx.AsyncClient(timeout=timeout_s) as client:
            response = await client.request(method, url, headers=headers, json=body)
    except httpx.TimeoutException as exc:
        raise ProviderError(f"{label} request timed out", retryable=True) from exc
    except httpx.HTTPError as exc:
        raise ProviderError(f"Could not reach {label}", retryable=True) from exc
    if response.status_code >= 400:
        detail = _error_text(response)
        retryable = response.status_code in (408, 409, 429) or response.status_code >= 500
        if response.status_code in (401, 403):
            detail = f"{label} rejected the API key"
        raise ProviderError(f"{label} error {response.status_code}: {detail}", retryable=retryable)
    data: dict[str, Any] = response.json()
    return data


def _error_text(response: httpx.Response) -> str:
    try:
        data = response.json()
    except ValueError:
        return response.text[:200]
    error = data.get("error", data) if isinstance(data, dict) else data
    if isinstance(error, dict):
        return str(error.get("message") or error)[:300]
    return str(error)[:300]
