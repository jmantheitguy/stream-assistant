"""Turns an incoming chat message into an AI reply, with budget and usage accounting."""

import asyncio
import logging
import random
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai import budget
from app.ai.base import GenerateRequest, GenerateResult, ProviderError, Usage
from app.ai.pricing import (
    PriceMissing,
    estimate_tokens,
    get_price,
    usage_cost,
    worst_case_cost,
)
from app.ai.prompt import (
    TWITCH_MESSAGE_LIMIT,
    ChatLine,
    PersonalityView,
    build_developer_prompt,
    build_messages,
    find_prohibited,
)
from app.ai.registry import ProviderUnavailable, get_provider, resolve_api_key
from app.models import (
    AIRequest,
    AISettings,
    ChatMessage,
    MessageSource,
    Personality,
    RequestStatus,
)

log = logging.getLogger(__name__)


@dataclass
class ReplyOutcome:
    message_id: uuid.UUID
    reply: str | None
    reply_message_id: uuid.UUID | None = None
    withheld_reason: str | None = None
    error: str | None = None
    request: AIRequest | None = None
    new_budget_alerts: list[int] | None = None


def personality_view(p: Personality) -> PersonalityView:
    return PersonalityView(
        assistant_name=p.assistant_name,
        persona=p.persona,
        lore=p.lore,
        communication_style=p.communication_style,
        humor_level=p.humor_level,
        response_length=p.response_length,
        language=p.language,
        preferred_phrases=list(p.preferred_phrases),
        prohibited_phrases=list(p.prohibited_phrases),
        boundaries=p.boundaries,
        stream_knowledge=p.stream_knowledge,
        pronunciations=dict(p.pronunciations),
        custom_instructions=p.custom_instructions,
    )


async def _history(db: AsyncSession, tenant_id: uuid.UUID, before: datetime, limit: int, simulated: bool) -> list[ChatLine]:
    rows = (
        await db.scalars(
            select(ChatMessage)
            .where(
                ChatMessage.tenant_id == tenant_id,
                ChatMessage.is_simulated == simulated,
                ChatMessage.created_at < before,
            )
            .order_by(ChatMessage.created_at.desc())
            .limit(limit)
        )
    ).all()
    return [ChatLine(m.author_name, m.content, m.source == MessageSource.assistant) for m in reversed(rows)]


async def reply_to_chat(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    author: str,
    text: str,
    source: MessageSource,
    is_simulated: bool,
    priority: budget.Priority = budget.Priority.normal,
) -> ReplyOutcome:
    personality = await db.get(Personality, tenant_id)
    ai = await db.get(AISettings, tenant_id)
    if personality is None or ai is None:
        raise ValueError("Channel is missing its personality or AI settings")
    view = personality_view(personality)

    incoming = ChatMessage(tenant_id=tenant_id, source=source, author_name=author, content=text, is_simulated=is_simulated)
    db.add(incoming)
    await db.commit()
    await db.refresh(incoming)
    outcome = ReplyOutcome(message_id=incoming.id, reply=None)

    developer_prompt = build_developer_prompt(view)
    history = await _history(db, tenant_id, incoming.created_at, ai.context_messages, is_simulated)
    messages = build_messages(history, author, text)
    # Drop the oldest context until the estimate fits the configured input ceiling.
    while history and estimate_tokens(developer_prompt + messages[0].content) > ai.max_input_tokens:
        history = history[1:]
        messages = build_messages(history, author, text)
    input_estimate = estimate_tokens(developer_prompt + messages[0].content)
    if input_estimate > ai.max_input_tokens:
        outcome.error = "The personality text is longer than the configured input token limit"
        return outcome

    configured = [(ai.provider, ai.model)]
    if ai.fallback_provider and ai.fallback_model:
        configured.append((ai.fallback_provider, ai.fallback_model))
    keys: dict[str, str] = {}
    for provider_name, _ in configured:
        try:
            key, _source = await resolve_api_key(db, tenant_id, provider_name)
        except ProviderUnavailable:
            continue
        if key:
            keys[provider_name] = key
    candidates = [c for c in configured if c[0] in keys]
    if not candidates:
        outcome.error = f"No enabled provider with an API key is configured (tried {', '.join(p for p, _ in configured)})"
        return outcome
    try:
        prices = {c: await get_price(db, *c) for c in candidates}
    except PriceMissing as exc:
        outcome.error = str(exc)
        return outcome
    reservation = max(worst_case_cost(input_estimate, ai.max_output_tokens, p) for p in prices.values())
    reservation *= len(candidates) * (1 + ai.max_retries)  # failed attempts can be billed too

    try:
        row = await budget.reserve(
            db,
            tenant_id=tenant_id,
            priority=priority,
            interaction_type="chat_reply",
            provider=ai.provider,
            model=ai.model,
            amount=reservation,
            is_simulated=is_simulated,
        )
    except budget.BudgetExceeded as exc:
        outcome.error = str(exc)
        return outcome

    started = time.monotonic()
    billed = Decimal(0)
    result: GenerateResult | None = None
    last_error = ""
    for provider_name, model in candidates:
        api_key = keys[provider_name]
        provider = get_provider(provider_name)
        request = GenerateRequest(
            model=model,
            developer_prompt=developer_prompt,
            messages=messages,
            max_output_tokens=ai.max_output_tokens,
            timeout_s=ai.request_timeout_s,
            reasoning_effort=ai.reasoning_effort,
            cache_key=str(tenant_id),
        )
        for attempt in range(ai.max_retries + 1):
            row.attempts += 1
            try:
                result = await provider.generate(request, api_key)
                row.provider, row.model = provider_name, model
                break
            except ProviderError as exc:
                billed += usage_cost(exc.usage, prices[(provider_name, model)])
                _add_usage(row, exc.usage)
                last_error = str(exc)
                log.warning("AI attempt failed", extra={"tenant_id": tenant_id, "event": "ai.attempt_failed"})
                if not exc.retryable:
                    break
                if attempt < ai.max_retries:
                    await asyncio.sleep(0.5 * 2**attempt + random.uniform(0, 0.25))  # noqa: S311 (jitter, not security)
        if result:
            break

    row.latency_ms = int((time.monotonic() - started) * 1000)
    row.completed_at = datetime.now(UTC)
    if result is None:
        row.status = RequestStatus.failed
        row.cost_usd = billed
        row.error = last_error
        outcome.error = last_error
    else:
        row.status = RequestStatus.succeeded
        row.cost_usd = billed + usage_cost(result.usage, prices[(row.provider, row.model)])
        row.provider_response_id = result.response_id
        _add_usage(row, result.usage)
        reply = result.text[:TWITCH_MESSAGE_LIMIT].strip()
        banned = find_prohibited(reply, view.prohibited_phrases)
        if not reply:
            outcome.withheld_reason = f"The model returned no text ({result.incomplete_reason or 'empty reply'})"
        elif banned:
            outcome.withheld_reason = f"Reply contained the prohibited phrase '{banned}'"
        else:
            sent = ChatMessage(
                tenant_id=tenant_id,
                source=MessageSource.assistant,
                author_name=view.assistant_name,
                content=reply,
                is_simulated=is_simulated,
                ai_request_id=row.id,
            )
            db.add(sent)
            await db.flush()
            outcome.reply, outcome.reply_message_id = reply, sent.id
    outcome.new_budget_alerts = await budget.record_alerts(db, tenant_id)
    incoming.ai_request_id = row.id
    await db.commit()
    outcome.request = row
    return outcome


def _add_usage(row: AIRequest, usage: Usage) -> None:
    row.input_tokens += usage.input_tokens
    row.cached_input_tokens += usage.cached_input_tokens
    row.cache_write_tokens += usage.cache_write_tokens
    row.output_tokens += usage.output_tokens
    row.reasoning_tokens += usage.reasoning_tokens
