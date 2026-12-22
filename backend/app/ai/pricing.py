"""Cost calculation from provider-reported usage and the model_prices table."""

from datetime import UTC, datetime
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.base import Usage
from app.models import ModelPrice

MTOK = Decimal(1_000_000)


class PriceMissing(Exception):
    pass


async def get_price(db: AsyncSession, provider: str, model: str) -> ModelPrice:
    price = await db.scalar(
        select(ModelPrice)
        .where(ModelPrice.provider == provider, ModelPrice.model == model, ModelPrice.effective_from <= datetime.now(UTC))
        .order_by(ModelPrice.effective_from.desc())
        .limit(1)
    )
    if price is None:
        # Without a price the budget cannot be enforced, so the request must not run.
        raise PriceMissing(f"No price is configured for {provider}/{model}")
    return price


def usage_cost(usage: Usage, price: ModelPrice) -> Decimal:
    """Each input token is billed once: as ordinary input, a cache read, or a cache write."""
    ordinary = usage.input_tokens - usage.cached_input_tokens - usage.cache_write_tokens
    total = (
        ordinary * price.input_per_mtok
        + usage.cached_input_tokens * price.cached_input_per_mtok
        + usage.cache_write_standard_tokens * price.cache_write_per_mtok
        + usage.cache_write_extended_tokens * price.cache_write_extended_per_mtok
        + usage.output_tokens * price.output_per_mtok
    )
    return (total / MTOK).quantize(Decimal("0.000001"))


def estimate_tokens(text: str) -> int:
    # Deliberately high (about 3 characters per token) so reservations err on the safe side.
    return len(text) // 3 + 16


def worst_case_cost(input_tokens: int, max_output_tokens: int, price: ModelPrice) -> Decimal:
    """Upper bound used to reserve budget before a call: all input at the highest input rate."""
    input_rate = max(price.input_per_mtok, price.cache_write_per_mtok, price.cache_write_extended_per_mtok)
    return ((input_tokens * input_rate + max_output_tokens * price.output_per_mtok) / MTOK).quantize(Decimal("0.000001"))
