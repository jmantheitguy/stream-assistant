"""Simulated Twitch chat. Replies use the real AI provider and count toward the real budget."""

import uuid
from datetime import datetime
from decimal import Decimal

from fastapi import APIRouter, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update
from sqlalchemy.orm import aliased

from app.ai.conversation import reply_to_chat
from app.audit import audit
from app.deps import DB, StreamerAccess, client_ip
from app.models import AIRequest, ChatMessage, MessageSource

router = APIRouter(prefix="/api/tenants/{tenant_id}/playground", tags=["playground"])


class SimulatedMessageIn(BaseModel):
    author: str = Field(min_length=1, max_length=25, pattern=r"^[A-Za-z0-9_]+$")
    text: str = Field(min_length=1, max_length=500)


class RequestStats(BaseModel):
    id: uuid.UUID
    status: str
    provider: str
    model: str
    input_tokens: int
    cached_input_tokens: int
    cache_write_tokens: int
    output_tokens: int
    reasoning_tokens: int
    latency_ms: int | None
    cost_usd: Decimal | None
    attempts: int
    error: str | None


class MessageOut(BaseModel):
    id: uuid.UUID
    author: str
    text: str
    from_assistant: bool
    created_at: datetime
    request: RequestStats | None = None


class ReplyOut(BaseModel):
    reply: str | None
    withheld_reason: str | None
    error: str | None
    request: RequestStats | None
    new_budget_alerts: list[int]


def _stats(row: AIRequest | None) -> RequestStats | None:
    if row is None:
        return None
    return RequestStats(
        id=row.id,
        status=row.status.value,
        provider=row.provider,
        model=row.model,
        input_tokens=row.input_tokens,
        cached_input_tokens=row.cached_input_tokens,
        cache_write_tokens=row.cache_write_tokens,
        output_tokens=row.output_tokens,
        reasoning_tokens=row.reasoning_tokens,
        latency_ms=row.latency_ms,
        cost_usd=row.cost_usd,
        attempts=row.attempts,
        error=row.error,
    )


@router.post("/messages", response_model=ReplyOut)
async def send_message(body: SimulatedMessageIn, access: StreamerAccess, db: DB) -> ReplyOut:
    outcome = await reply_to_chat(
        db,
        tenant_id=access.tenant_id,
        author=body.author,
        text=body.text,
        source=MessageSource.simulated_chat,
        is_simulated=True,
    )
    return ReplyOut(
        reply=outcome.reply,
        withheld_reason=outcome.withheld_reason,
        error=outcome.error,
        request=_stats(outcome.request),
        new_budget_alerts=outcome.new_budget_alerts or [],
    )


@router.get("/messages", response_model=list[MessageOut])
async def list_messages(access: StreamerAccess, db: DB, limit: int = 100) -> list[MessageOut]:
    req = aliased(AIRequest)
    rows = (
        await db.execute(
            select(ChatMessage, req)
            .outerjoin(req, req.id == ChatMessage.ai_request_id)
            .where(ChatMessage.tenant_id == access.tenant_id, ChatMessage.is_simulated.is_(True))
            .order_by(ChatMessage.created_at.desc())
            .limit(min(limit, 500))
        )
    ).all()
    return [
        MessageOut(
            id=m.id,
            author=m.author_name,
            text=m.content,
            from_assistant=m.source == MessageSource.assistant,
            created_at=m.created_at,
            request=_stats(r),
        )
        for m, r in reversed(rows)
    ]


@router.delete("/messages", status_code=status.HTTP_204_NO_CONTENT)
async def clear_messages(access: StreamerAccess, request: Request, db: DB) -> None:
    """Clear simulated chat history. Usage records stay, because they reflect real spending."""
    await db.execute(
        update(ChatMessage)
        .where(ChatMessage.tenant_id == access.tenant_id, ChatMessage.is_simulated.is_(True))
        .values(ai_request_id=None)
    )
    await db.execute(delete(ChatMessage).where(ChatMessage.tenant_id == access.tenant_id, ChatMessage.is_simulated.is_(True)))
    audit(db, "playground.cleared", actor_user_id=access.user.id, tenant_id=access.tenant_id, ip=client_ip(request))
    await db.commit()
