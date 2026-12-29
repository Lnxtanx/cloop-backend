-- Additive migration: Gemini 4 Live pricing rates + live audio attempt_log JSONB column
-- Safe to run multiple times (idempotent).

ALTER TABLE voice_sessions
  ADD COLUMN IF NOT EXISTS attempt_log JSONB;

INSERT INTO ai_model_pricing_rates (
  provider, model_name, pricing_period,
  input_cache_hit_usd_per_1m, input_cache_miss_usd_per_1m, output_usd_per_1m,
  notes
)
VALUES
  ('google', 'gemini-4-live', 'audio', 3.000000, 3.000000, 12.000000, 'Gemini 4 Live native audio rate'),
  ('google', 'gemini-4-live', 'text',  0.750000, 0.750000,  4.500000, 'Gemini 4 Live text modality rate'),
  ('google', 'gemini-live-1', 'audio', 3.000000, 3.000000, 12.000000, 'Gemini Live 1 GA native audio rate'),
  ('google', 'gemini-live-1', 'text',  0.750000, 0.750000,  4.500000, 'Gemini Live 1 GA text modality rate')
ON CONFLICT (provider, model_name, pricing_period) DO NOTHING;
