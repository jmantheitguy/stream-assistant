"""Usage, cost, and audit reporting. Every figure comes from stored provider-reported usage."""

import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel
from sqlalchemy import Date, cast, func, select

from app.ai.budget import day_start, month_start
from app.deps import DB, ModeratorAccess, StreamerAccess
from app.models import AIRequest, AuditLog, BudgetAlert, BudgetSettings, RequestStatus, User

router = APIRouter(prefix="/api/tenants/{tenant_id}", tags=["usage"])

_COST = func.coalesce(AIRequest.cost_usd, AIRequest.reserved_usd)


class Totals(BaseModel):
    requests: int
    succeeded: int
    failed: int
    cost_usd: Decimal
    simulated_cost_usd: Decimal
    input_tokens: int
    cached_input_tokens: int
    cache_write_tokens: int
    output_tokens: int
    reasoning_tokens: int
    avg_latency_ms: int | None


class DayPoint(BaseModel):
    day: date
    requests: int
    cost_usd: Decimal
    input_tokens: int
    output_tokens: int
    avg_latency_ms: int | None
    errors: int


class TypeBreakdown(BaseModel):
    interaction_type: str
    requests: int
    cost_usd: Decimal


class UsageSummary(BaseModel):
    today: Totals
    month: Totals
    monthly_cap_usd: Decimal
    daily_cap_usd: Decimal | None
    remaining_month_usd: Decimal
    projected_month_usd: Decimal
    alerts_this_month: list[int]
    daily: list[DayPoint]
    by_type: list[TypeBreakdown]


def _totals_query(tenant_id: uuid.UUID, since: datetime) -> Any:
    ok = AIRequest.status == RequestStatus.succeeded
    return select(
        func.count(),
        func.count().filter(ok),
        func.count().filter(AIRequest.status == RequestStatus.failed),
        func.coalesce(func.sum(_COST), 0),
        func.coalesce(func.sum(_COST).filter(AIRequest.is_simulated), 0),
        func.coalesce(func.sum(AIRequest.input_tokens), 0),
        func.coalesce(func.sum(AIRequest.cached_input_tokens), 0),
        func.coalesce(func.sum(AIRequest.cache_write_tokens), 0),
        func.coalesce(func.sum(AIRequest.output_tokens), 0),
        func.coalesce(func.sum(AIRequest.reasoning_tokens), 0),
        func.avg(AIRequest.latency_ms).filter(ok),
    ).where(AIRequest.tenant_id == tenant_id, AIRequest.created_at >= since)


async def _totals(db: DB, tenant_id: uuid.UUID, since: datetime) -> Totals:
    r = (await db.execute(_totals_query(tenant_id, since))).one()
    return Totals(
        requests=r[0],
        succeeded=r[1],
        failed=r[2],
        cost_usd=r[3],
        simulated_cost_usd=r[4],
        input_tokens=r[5],
        cached_input_tokens=r[6],
        cache_write_tokens=r[7],
        output_tokens=r[8],
        reasoning_tokens=r[9],
        avg_latency_ms=int(r[10]) if r[10] is not None else None,
    )


@router.get("/usage/summary", response_model=UsageSummary)
async def usage_summary(access: ModeratorAccess, db: DB) -> UsageSummary:
    now = datetime.now(UTC)
    tid = access.tenant_id
    today = await _totals(db, tid, day_start(now))
    month = await _totals(db, tid, month_start(now))
    budget = await db.get(BudgetSettings, tid)
    cap = budget.monthly_cap_usd if budget else Decimal(0)

    day = cast(func.timezone("UTC", AIRequest.created_at), Date)
    daily_rows = await db.execute(
        select(
            day,
            func.count(),
            func.coalesce(func.sum(_COST), 0),
            func.coalesce(func.sum(AIRequest.input_tokens), 0),
            func.coalesce(func.sum(AIRequest.output_tokens), 0),
            func.avg(AIRequest.latency_ms).filter(AIRequest.status == RequestStatus.succeeded),
            func.count().filter(AIRequest.status == RequestStatus.failed),
        )
        .where(AIRequest.tenant_id == tid, AIRequest.created_at >= day_start(now) - timedelta(days=29))
        .group_by(day)
        .order_by(day)
    )
    type_rows = await db.execute(
        select(AIRequest.interaction_type, func.count(), func.coalesce(func.sum(_COST), 0))
        .where(AIRequest.tenant_id == tid, AIRequest.created_at >= month_start(now))
        .group_by(AIRequest.interaction_type)
    )
    alerts = await db.scalars(
        select(BudgetAlert.threshold_pct)
        .where(BudgetAlert.tenant_id == tid, BudgetAlert.period == now.strftime("%Y-%m"))
        .order_by(BudgetAlert.threshold_pct)
    )
    # Straight-line projection from spending so far this month.
    days_elapsed = Decimal((now - month_start(now)).total_seconds()) / 86400
    next_month = (month_start(now) + timedelta(days=32)).replace(day=1)
    days_in_month = Decimal((next_month - month_start(now)).days)
    projected = month.cost_usd / max(days_elapsed, Decimal("0.5")) * days_in_month
    return UsageSummary(
        today=today,
        month=month,
        monthly_cap_usd=cap,
        daily_cap_usd=budget.daily_cap_usd if budget else None,
        remaining_month_usd=max(cap - month.cost_usd, Decimal(0)),
        projected_month_usd=projected.quantize(Decimal("0.0001")),
        alerts_this_month=list(alerts),
        daily=[
            DayPoint(
                day=r[0],
                requests=r[1],
                cost_usd=r[2],
                input_tokens=r[3],
                output_tokens=r[4],
                avg_latency_ms=int(r[5]) if r[5] is not None else None,
                errors=r[6],
            )
            for r in daily_rows
        ],
        by_type=[TypeBreakdown(interaction_type=t, requests=n, cost_usd=c) for t, n, c in type_rows],
    )


class RequestOut(BaseModel):
    id: uuid.UUID
    created_at: datetime
    interaction_type: str
    priority: str
    is_simulated: bool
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
    reserved_usd: Decimal
    attempts: int
    error: str | None


@router.get("/usage/requests", response_model=list[RequestOut])
async def recent_requests(access: ModeratorAccess, db: DB, limit: int = 50) -> list[RequestOut]:
    rows = await db.scalars(
        select(AIRequest)
        .where(AIRequest.tenant_id == access.tenant_id)
        .order_by(AIRequest.created_at.desc())
        .limit(min(limit, 200))
    )
    return [RequestOut.model_validate(r, from_attributes=True) for r in rows]


class AuditOut(BaseModel):
    id: int
    created_at: datetime
    action: str
    actor_user_id: uuid.UUID | None
    actor_name: str | None
    ip: str | None
    details: dict[str, Any]


@router.get("/audit-logs", response_model=list[AuditOut])
async def audit_logs(access: StreamerAccess, db: DB, limit: int = 100) -> list[AuditOut]:
    rows = await db.execute(
        select(AuditLog, User.display_name)
        .outerjoin(User, User.id == AuditLog.actor_user_id)
        .where(AuditLog.tenant_id == access.tenant_id)
        .order_by(AuditLog.created_at.desc())
        .limit(min(limit, 500))
    )
    return [
        AuditOut(
            id=log.id,
            created_at=log.created_at,
            action=log.action,
            actor_user_id=log.actor_user_id,
            actor_name=name,
            ip=log.ip,
            details=log.details,
        )
        for log, name in rows
    ]
