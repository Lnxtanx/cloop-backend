-- Additive migration: Platform-scoped billing top-up packs + safe starting balance guard
-- Keeps 60% gross margin (2.5x cost) as requested. Idempotent and safe to re-run.

ALTER TABLE billing_topup_packs
  ADD COLUMN IF NOT EXISTS platform VARCHAR(30) NOT NULL DEFAULT 'school';

-- Keep quick ₹5 pack shared across all platforms for low-friction trial / testing
UPDATE billing_topup_packs
  SET platform = 'all', sort_order = 1
  WHERE code = 'micro_5';

-- Keep existing Cloop School packs scoped cleanly to school with ascending sort_order
UPDATE billing_topup_packs SET platform = 'school', sort_order = 2 WHERE code = 'weekly_80';
UPDATE billing_topup_packs SET platform = 'school', sort_order = 3 WHERE code = 'starter_199';
UPDATE billing_topup_packs SET platform = 'school', sort_order = 4 WHERE code = 'monthly_275';
UPDATE billing_topup_packs SET platform = 'school', sort_order = 5 WHERE code = 'regular_599';
UPDATE billing_topup_packs SET platform = 'school', sort_order = 6 WHERE code = 'scholar_999';

-- BolStar (Gig Workers) bite-sized, UPI-friendly packs (sorted low -> high)
INSERT INTO billing_topup_packs (code, label, amount_paise, bonus_inr, currency, description, platform, is_active, sort_order)
VALUES
  ('bolstar_20',  'Starter ₹20',  2000,  0.0000, 'INR', 'Approx. 2–3 quick work-English voice lessons', 'bolstar', true, 10),
  ('bolstar_49',  'Daily ₹49',    4900,  0.0000, 'INR', 'Approx. 6–7 work-English voice lessons', 'bolstar', true, 11),
  ('bolstar_99',  'Value ₹99',    9900,  0.0000, 'INR', 'Approx. 12–15 work-English voice lessons', 'bolstar', true, 12),
  ('bolstar_199', 'Monthly ₹199', 19900, 0.0000, 'INR', 'Approx. 25–30 daily practice lessons', 'bolstar', true, 13)
ON CONFLICT (code) DO UPDATE SET
  platform = EXCLUDED.platform,
  label = EXCLUDED.label,
  amount_paise = EXCLUDED.amount_paise,
  description = EXCLUDED.description,
  is_active = EXCLUDED.is_active,
  sort_order = EXCLUDED.sort_order;

-- Cloop English (Professionals & Graduates) career interview packs (sorted low -> high)
INSERT INTO billing_topup_packs (code, label, amount_paise, bonus_inr, currency, description, platform, is_active, sort_order)
VALUES
  ('pro_49',  'Quick Practice ₹49',  4900,  0.0000, 'INR', 'Approx. 2 mock interview or career voice sessions', 'english_pro', true, 20),
  ('pro_149', 'Interview Prep ₹149', 14900, 0.0000, 'INR', 'Approx. 6–7 full 8-minute coaching sessions', 'english_pro', true, 21),
  ('pro_299', 'Career Pack ₹299',    29900, 0.0000, 'INR', 'Approx. 12–14 full coaching & feedback sessions', 'english_pro', true, 22),
  ('pro_599', 'Growth Pack ₹599',    59900, 0.0000, 'INR', 'Approx. 24–28 full career English sessions', 'english_pro', true, 23),
  ('pro_999', 'Pro Pack ₹999',       99900, 0.0000, 'INR', 'High-volume balance for intensive interview prep', 'english_pro', true, 24)
ON CONFLICT (code) DO UPDATE SET
  platform = EXCLUDED.platform,
  label = EXCLUDED.label,
  amount_paise = EXCLUDED.amount_paise,
  description = EXCLUDED.description,
  is_active = EXCLUDED.is_active,
  sort_order = EXCLUDED.sort_order;

-- Prevent deep negative balances on voice sessions while keeping 60% gross margin
UPDATE billing_settings
  SET min_balance_to_start_inr = 5.0000
  WHERE id = 1 AND min_balance_to_start_inr < 5.0000;
