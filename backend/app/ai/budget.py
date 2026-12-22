"""Application-level spending limits.

A request reserves its worst-case cost before calling the provider and settles to the
actual cost afterwards. Reservations happen while holding a row lock on the tenant's
budget settings, so concurrent requests, including ones on other backend instances,
cannot together overspend the cap.
"""

import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from enum import StrEnum

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AIRequest, BudgetAlert, BudgetSettings, RequestStatus

ALERT_THRESHOLDS = (50, 75, 90, 100)


class Priority(StrEnum):
    high = "high"  # the streamer's own commands and tests
    normal = "normal"  # chat engagement and other nonessential work


class BudgetExceeded(Exception):
    pass


def month_start(now: datetime) -> datetime:
    return now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def day_start(now: datetime) -> datetime:
    return now.replace(hour=0, minute=0, second=0, microsecond=0)


# Settled rows count their actual cost. In-flight rows count their reservation. A row left
# "reserved" by a crash keeps counting, because the provider may have billed it.
_SPENT = func.coalesce(func.sum(func.coalesce(AIRequest.cost_usd, AIRequest.reserved_usd)), 0)


async def spent_since(db: AsyncSession, tenant_id: uuid.UUID, since: datetime) -> Decimal:
    value = await db.scalar(select(_SPENT).where(AIRequest.tenant_id == tenant_id, AIRequest.created_at >= since))
    return Decimal(value or 0)


async def _refusal(db: AsyncSession, tenant_id: uuid.UUID, priority: Priority, amount: Decimal) -> str | None:
    """Lock the tenant's budget row and return why `amount` may not be spent, if it may not."""
    settings = await db.scalar(select(BudgetSettings).where(BudgetSettings.tenant_id == tenant_id).with_for_update())
    if settings is None:
        return "No budget is configured for this channel"
    now = datetime.now(UTC)
    month = await spent_since(db, tenant_id, month_start(now))
    if month + amount > settings.monthly_cap_usd:
        return f"Monthly AI budget of ${settings.monthly_cap_usd:.2f} reached"
    if priority is Priority.normal and month + amount > settings.monthly_cap_usd * settings.nonessential_cutoff_pct / 100:
        return f"Over {settings.nonessential_cutoff_pct}% of the monthly budget; only streamer commands run now"
    if settings.daily_cap_usd is not None:
        today = await spent_since(db, tenant_id, day_start(now))
        if today + amount > settings.daily_cap_usd:
            return f"Daily AI budget of ${settings.daily_cap_usd:.2f} reached"
    if priority is Priority.normal and settings.hourly_request_limit is not None:
        last_hour = await db.scalar(
            select(func.count())
            .select_from(AIRequest)
            .where(AIRequest.tenant_id == tenant_id, AIRequest.created_at >= now - timedelta(hours=1))
        )
        if (last_hour or 0) >= settings.hourly_request_limit:
            return f"Hourly limit of {settings.hourly_request_limit} AI requests reached"
    return None


async def reserve(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    priority: Priority,
    interaction_type: str,
    provider: str,
    model: str,
    amount: Decimal,
    is_simulated: bool,
) -> AIRequest:
    """Insert a reserved AIRequest and commit, or raise BudgetExceeded."""
    reason = await _refusal(db, tenant_id, priority, amount)
    if reason:
        await db.rollback()  # releases the budget row lock
        raise BudgetExceeded(reason)

    row = AIRequest(
        tenant_id=tenant_id,
        interaction_type=interaction_type,
        priority=priority.value,
        is_simulated=is_simulated,
        status=RequestStatus.reserved,
        provider=provider,
        model=model,
        reserved_usd=amount,
    )
    db.add(row)
    await db.commit()
    return row


async def record_alerts(db: AsyncSession, tenant_id: uuid.UUID) -> list[int]:
    """Store each newly crossed threshold once per month and return the new ones."""
    cap = await db.scalar(select(BudgetSettings.monthly_cap_usd).where(BudgetSettings.tenant_id == tenant_id))
    if not cap:
        return []
    now = datetime.now(UTC)
    pct = await spent_since(db, tenant_id, month_start(now)) / cap * 100
    new: list[int] = []
    for threshold in ALERT_THRESHOLDS:
        if pct >= threshold:
            result = await db.execute(
                insert(BudgetAlert)
                .values(tenant_id=tenant_id, period=now.strftime("%Y-%m"), threshold_pct=threshold)
                .on_conflict_do_nothing()
                .returning(BudgetAlert.id)
            )
            if result.scalar() is not None:
                new.append(threshold)
    return new
