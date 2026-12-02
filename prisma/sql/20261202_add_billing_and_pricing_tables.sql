-- Pay-as-you-go billing, DB-controlled FX & token rates, Razorpay orders, and double-entry wallet ledger.
-- Safe, additive, and idempotent.

BEGIN;

CREATE TABLE IF NOT EXISTS billing_settings (
  id INTEGER PRIMARY KEY DEFAULT 1,
  usd_to_inr NUMERIC(10, 4) NOT NULL DEFAULT 92.8000,
  target_margin_percent NUMERIC(5, 2) NOT NULL DEFAULT 60.00,
  margin_mode VARCHAR(20) NOT NULL DEFAULT 'gross_margin',
  gst_percent NUMERIC(5, 2) NOT NULL DEFAULT 18.00,
  gst_inclusive BOOLEAN NOT NULL DEFAULT true,
  min_topup_paise INTEGER NOT NULL DEFAULT 100,
  free_trial_inr NUMERIC(10, 4) NOT NULL DEFAULT 15.0000,
  min_balance_to_start_inr NUMERIC(10, 4) NOT NULL DEFAULT 0.5000,
  low_balance_warning_inr NUMERIC(10, 4) NOT NULL DEFAULT 15.0000,
  enforce_wallet_balance BOOLEAN NOT NULL DEFAULT true,
  updated_by_user_id INTEGER NULL,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO billing_settings (
  id, usd_to_inr, target_margin_percent, margin_mode, gst_percent, gst_inclusive,
  min_topup_paise, free_trial_inr, min_balance_to_start_inr, low_balance_warning_inr, enforce_wallet_balance
)
VALUES (1, 92.8000, 60.00, 'gross_margin', 18.00, true, 100, 15.0000, 0.5000, 15.0000, true)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ai_model_pricing_rates (
  id SERIAL PRIMARY KEY,
  provider VARCHAR(40) NOT NULL,
  model_name VARCHAR(100) NOT NULL,
  pricing_period VARCHAR(30) NOT NULL,
  input_cache_hit_usd_per_1m NUMERIC(12, 6) NOT NULL,
  input_cache_miss_usd_per_1m NUMERIC(12, 6) NOT NULL,
  output_usd_per_1m NUMERIC(12, 6) NOT NULL,
  effective_from TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT NULL,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_ai_model_pricing_provider_model_period UNIQUE (provider, model_name, pricing_period)
);

INSERT INTO ai_model_pricing_rates (
  provider, model_name, pricing_period,
  input_cache_hit_usd_per_1m, input_cache_miss_usd_per_1m, output_usd_per_1m,
  notes
)
VALUES
  ('deepseek', 'deepseek-flash', 'off_peak', 0.003000, 0.150000, 0.600000, 'DeepSeek-V4.1-Flash off-peak (50% discount)'),
  ('deepseek', 'deepseek-flash', 'peak',     0.006000, 0.300000, 1.200000, 'DeepSeek-V4.1-Flash peak (Mon-Fri 01-04 & 06-10 UTC)'),
  ('deepseek', 'deepseek-v4-pro', 'off_peak', 0.022000, 0.660000, 1.980000, 'DeepSeek-V4-Pro off-peak (50% discount)'),
  ('deepseek', 'deepseek-v4-pro', 'peak',     0.044000, 1.320000, 3.960000, 'DeepSeek-V4-Pro peak (Mon-Fri 01-04 & 06-10 UTC)'),
  ('google',   'gemini-3.8-flash', 'intro',   0.075000, 0.750000, 3.750000, 'Gemini 3.8 Flash introductory rate through 2026-12-31'),
  ('google',   'gemini-3.8-flash', 'standard',0.150000, 1.500000, 7.500000, 'Gemini 3.8 Flash standard rate effective 2027-01-01'),
  ('google',   'gemini-2.5-flash', 'standard',0.030000, 0.300000, 2.500000, 'Gemini 2.5 Flash standard rate'),
  ('google',   'gemini-3.8-live',  'audio',   3.000000, 3.000000,12.000000, 'Gemini Live native audio rate'),
  ('google',   'gemini-3.8-live',  'text',    0.750000, 0.750000, 4.500000, 'Gemini Live text modality rate')
ON CONFLICT (provider, model_name, pricing_period) DO NOTHING;

CREATE TABLE IF NOT EXISTS billing_topup_packs (
  id SERIAL PRIMARY KEY,
  code VARCHAR(50) UNIQUE NOT NULL,
  label VARCHAR(100) NOT NULL,
  amount_paise INTEGER NOT NULL,
  bonus_inr NUMERIC(10, 4) NOT NULL DEFAULT 0.0000,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  description TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO billing_topup_packs (code, label, amount_paise, bonus_inr, currency, description, sort_order)
VALUES
  ('weekly_80',   'Weekly Quick Pack',   8000,  0.0000, 'INR', 'Pay-as-you-go ₹80 wallet top-up based on real token cost + margin', 1),
  ('starter_199', 'Starter Pack',       19900,  0.0000, 'INR', 'Pay-as-you-go ₹199 wallet top-up', 2),
  ('monthly_275', 'Monthly Pack',       27500,  0.0000, 'INR', 'Pay-as-you-go ₹275 wallet top-up based on real token cost + margin', 3),
  ('regular_599', 'Study Plus Pack',    59900,  0.0000, 'INR', 'Extended pay-as-you-go balance for regular multi-subject practice', 4),
  ('scholar_999', 'Exam Pro Pack',      99900,  0.0000, 'INR', 'High-volume wallet balance for intensive exam prep & voice sessions', 5)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS user_wallets (
  user_id INTEGER PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  balance_micro_inr BIGINT NOT NULL DEFAULT 0,
  lifetime_topup_micro_inr BIGINT NOT NULL DEFAULT 0,
  lifetime_billed_micro_inr BIGINT NOT NULL DEFAULT 0,
  lifetime_provider_cost_micro_inr BIGINT NOT NULL DEFAULT 0,
  trial_claimed BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS payment_orders (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  pack_code VARCHAR(50) NULL,
  provider VARCHAR(30) NOT NULL DEFAULT 'razorpay',
  razorpay_order_id VARCHAR(100) UNIQUE NOT NULL,
  razorpay_payment_id VARCHAR(100) UNIQUE NULL,
  razorpay_signature VARCHAR(256) NULL,
  receipt VARCHAR(60) UNIQUE NOT NULL,
  amount_paise INTEGER NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'INR',
  wallet_credit_micro_inr BIGINT NOT NULL,
  gst_paise INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'CREATED',
  error_code VARCHAR(80) NULL,
  error_description TEXT NULL,
  verified_at TIMESTAMP(6) NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payment_orders_user_created ON payment_orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders (status);

CREATE TABLE IF NOT EXISTS wallet_ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  entry_type VARCHAR(30) NOT NULL,
  amount_micro_inr BIGINT NOT NULL,
  balance_after_micro_inr BIGINT NOT NULL,
  feature_area VARCHAR(50) NULL,
  sub_feature VARCHAR(50) NULL,
  provider VARCHAR(40) NULL,
  model_name VARCHAR(100) NULL,
  pricing_period VARCHAR(30) NULL,
  provider_cost_usd_micros BIGINT NULL,
  provider_cost_micro_inr BIGINT NULL,
  usd_to_inr_snapshot NUMERIC(10, 4) NULL,
  margin_percent_snapshot NUMERIC(5, 2) NULL,
  margin_mode_snapshot VARCHAR(20) NULL,
  ai_token_log_id BIGINT NULL,
  payment_order_id INTEGER NULL REFERENCES payment_orders(id) ON DELETE SET NULL,
  idempotency_key VARCHAR(120) UNIQUE NOT NULL,
  metadata JSONB NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wallet_ledger_user_created ON wallet_ledger_entries (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wallet_ledger_type ON wallet_ledger_entries (entry_type);

COMMIT;
