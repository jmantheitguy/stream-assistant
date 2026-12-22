-- Published OpenAI price for the default model. Add rows for other models before selecting them.
INSERT INTO "model_prices" ("provider", "model", "input_per_mtok", "cached_input_per_mtok", "cache_write_per_mtok", "cache_write_extended_per_mtok", "output_per_mtok", "effective_from", "source_url")
VALUES ('openai', 'gpt-6-luna', 0.10, 0.01, 0.125, 0.25, 0.50, '2026-01-01T00:00:00Z', 'https://developers.openai.com/api/docs/pricing')
ON CONFLICT DO NOTHING;
