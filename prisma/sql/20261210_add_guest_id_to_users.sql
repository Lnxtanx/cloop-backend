-- Separate quick-login Guest ID from real email and store normalized phone numbers cleanly.
-- Safe, additive, and idempotent.

BEGIN;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS guest_id VARCHAR(50);

-- Backfill legacy guest/demo accounts that previously stored GUEST-xxxxx / DEMO-* in users.email
UPDATE users
SET guest_id = email
WHERE guest_id IS NULL
  AND (email LIKE 'GUEST-%' OR email LIKE 'DEMO-%');

-- Unique index on non-null guest_id
CREATE UNIQUE INDEX IF NOT EXISTS users_guest_id_key
ON users (guest_id)
WHERE guest_id IS NOT NULL;

-- Partial unique index on non-empty phone numbers so passwordless phone login is unambiguous
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique
ON users (phone)
WHERE phone IS NOT NULL AND phone <> '';

COMMIT;
