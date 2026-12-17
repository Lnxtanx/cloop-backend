-- Store user's explicit second_language separately from preferred/translation language.
-- Safe, additive, and idempotent.

BEGIN;

ALTER TABLE users
ADD COLUMN IF NOT EXISTS second_language VARCHAR(100);

ALTER TABLE learner_profiles
ADD COLUMN IF NOT EXISTS second_language VARCHAR(100);

COMMIT;
