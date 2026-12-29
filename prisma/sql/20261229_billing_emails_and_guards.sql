-- Additive migration: Multi-brand billing email tracking, GST snapshot, and balance alert cooldowns
-- Safe and idempotent to re-run.

ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS platform VARCHAR(30) NOT NULL DEFAULT 'school';

ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS receipt_sent_at TIMESTAMP NULL;

ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS gst_rate_snapshot DECIMAL(5, 2) NULL;

ALTER TABLE user_wallets
  ADD COLUMN IF NOT EXISTS low_balance_alerted_at TIMESTAMP NULL;

ALTER TABLE user_wallets
  ADD COLUMN IF NOT EXISTS exhausted_alerted_at TIMESTAMP NULL;

ALTER TABLE user_wallets
  ADD COLUMN IF NOT EXISTS last_platform VARCHAR(30) NULL;

-- Backfill platform on any existing orders that came from known platform packs
UPDATE payment_orders po
  SET platform = bp.platform
  FROM billing_topup_packs bp
  WHERE po.pack_code = bp.code
    AND bp.platform IN ('school', 'bolstar', 'english_pro')
    AND po.platform = 'school';
