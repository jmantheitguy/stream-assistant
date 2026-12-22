"""Cost math. Expected values are computed by hand from each provider's documented rules."""

from decimal import Decimal
from types import SimpleNamespace

from app.ai.anthropic_provider import parse_usage as anthropic_usage
from app.ai.gemini_provider import parse_usage as gemini_usage
from app.ai.openai_compatible import OpenAICompatibleProvider
from app.ai.openai_provider import _usage as openai_usage
from app.ai.pricing import usage_cost
from app.models import ModelPrice

# $1 input, $0.10 cached, $1.25 standard write, $2.50 extended write, $10 output, per 1M.
PRICE = ModelPrice(
    input_per_mtok=Decimal("1"),
    cached_input_per_mtok=Decimal("0.1"),
    cache_write_per_mtok=Decimal("1.25"),
    cache_write_extended_per_mtok=Decimal("2.5"),
    output_per_mtok=Decimal("10"),
)


def test_openai_usage_matches_documented_example() -> None:
    # OpenAI's prompt caching guide: 12,000 input = 1,000 ordinary + 4,000 cached
    # + 3,000 written for 30m + 4,000 written for 12h, costing $0.01515 of input.
    raw = SimpleNamespace(
        input_tokens=12000,
        input_tokens_details=SimpleNamespace(
            cached_tokens=4000,
            cache_write_tokens=7000,
            cache_write_tokens_details=SimpleNamespace(ttl_30m_tokens=3000, ttl_12h_tokens=4000),
        ),
        output_tokens=100,
        output_tokens_details=SimpleNamespace(reasoning_tokens=40),
    )
    usage = openai_usage(raw)
    # Input $0.01515 plus 100 output tokens at $10/M = $0.001.
    assert usage_cost(usage, PRICE) == Decimal("0.016150")
    assert usage.reasoning_tokens == 40


def test_anthropic_input_tokens_exclude_cache_so_total_is_summed() -> None:
    raw = {
        "input_tokens": 50,
        "cache_read_input_tokens": 1000,
        "cache_creation_input_tokens": 300,
        "cache_creation": {"ephemeral_5m_input_tokens": 200, "ephemeral_1h_input_tokens": 100},
        "output_tokens": 20,
    }
    usage = anthropic_usage(raw)
    assert usage.input_tokens == 1350
    # 50*1 + 1000*0.1 + 200*1.25 + 100*2.5 + 20*10 = 50 + 100 + 250 + 250 + 200 = 850 per 1M.
    assert usage_cost(usage, PRICE) == Decimal("0.000850")


def test_gemini_thinking_tokens_are_billed_as_output() -> None:
    raw = {"promptTokenCount": 1000, "cachedContentTokenCount": 600, "candidatesTokenCount": 30, "thoughtsTokenCount": 70}
    usage = gemini_usage(raw)
    assert usage.output_tokens == 100
    # 400*1 + 600*0.1 + 100*10 = 400 + 60 + 1000 = 1460 per 1M.
    assert usage_cost(usage, PRICE) == Decimal("0.001460")


def test_xai_adds_reasoning_outside_completion_tokens() -> None:
    raw = {"prompt_tokens": 100, "completion_tokens": 9, "completion_tokens_details": {"reasoning_tokens": 94}}
    xai = OpenAICompatibleProvider("xai", "xAI", "https://api.x.ai/v1", reasoning_outside_completion=True)
    groq = OpenAICompatibleProvider("groq", "Groq", "https://api.groq.com/openai/v1")
    assert xai.parse_usage(raw).output_tokens == 103
    assert groq.parse_usage(raw).output_tokens == 9
