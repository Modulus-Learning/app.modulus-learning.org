-- Migration: create-default-scope - inserts the default scope row into a
--   database that lacks it. `modulus db init` built such databases up to
--   0.13.1: the baseline is schema only, and init recorded
--   2026-08-14-002-migrate-activity-scopes.sql, which inserts the row, as
--   applied without running it. Without the row a direct activity launch fails
--   with "activity scope not found", and unscoped progress, page state and
--   line items violate their foreign key. A database that has the row is left
--   unchanged.
-- Date: 2026-12-06
-- Data only; no Drizzle migration.
--
-- Safe to re-run

BEGIN;

INSERT INTO "scopes" ("id") VALUES ('00000000-0000-0000-0000-000000000000') ON CONFLICT DO NOTHING;

COMMIT;
