-- Migration: revocable-sessions - adds the user_sessions and admin_sessions
--   tables and their enums, the session_version columns on users, admin_users
--   and agent_auth_codes, and drops the unused agent_refresh_tokens table.
-- Date: 2026-12-12
-- Mirrors Drizzle migration
-- * 0017_tiny_darkstar.sql
--
-- Run with every instance stopped. Existing authorization codes are deleted
-- before agent_auth_codes gains its required session_version column; they
-- live for five minutes, so nothing of value is lost.
--
-- Safe to re-run

-- Wrap entire migration in a transaction.
BEGIN;

DO $$
BEGIN
    CREATE TYPE "public"."session_end_reason" AS ENUM('sign_out', 'replay', 'account_revoked', 'replaced', 'expired');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    CREATE TYPE "public"."session_origin" AS ENUM('lti', 'password', 'google', 'github', 'registration');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "session_version" integer DEFAULT 1 NOT NULL;
ALTER TABLE "admin_users" ADD COLUMN IF NOT EXISTS "session_version" integer DEFAULT 1 NOT NULL;

CREATE TABLE IF NOT EXISTS "user_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "user_id" uuid NOT NULL,
    "origin" "session_origin" NOT NULL,
    "remember_me" boolean NOT NULL,
    "session_version" integer NOT NULL,
    "generation" integer DEFAULT 1 NOT NULL,
    "rotated_at" timestamp (6) with time zone,
    "grace_used" boolean DEFAULT false NOT NULL,
    "created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
    "expires_at" timestamp (6) with time zone NOT NULL,
    "refresh_expires_at" timestamp (6) with time zone NOT NULL,
    "ended_at" timestamp (6) with time zone,
    "end_reason" "session_end_reason"
);

CREATE TABLE IF NOT EXISTS "admin_sessions" (
    "id" uuid PRIMARY KEY NOT NULL,
    "admin_user_id" uuid NOT NULL,
    "origin" "session_origin" NOT NULL,
    "remember_me" boolean NOT NULL,
    "session_version" integer NOT NULL,
    "generation" integer DEFAULT 1 NOT NULL,
    "rotated_at" timestamp (6) with time zone,
    "grace_used" boolean DEFAULT false NOT NULL,
    "created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
    "expires_at" timestamp (6) with time zone NOT NULL,
    "refresh_expires_at" timestamp (6) with time zone NOT NULL,
    "ended_at" timestamp (6) with time zone,
    "end_reason" "session_end_reason"
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'user_sessions_user_id_users_id_fk'
          AND conrelid = '"public"."user_sessions"'::regclass
    ) THEN
        ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'admin_sessions_admin_user_id_admin_users_id_fk'
          AND conrelid = '"public"."admin_sessions"'::regclass
    ) THEN
        ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_user_id_admin_users_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."admin_users"("id") ON DELETE cascade ON UPDATE no action;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS "user_sessions_live_user_id_idx" ON "user_sessions" USING btree ("user_id") WHERE "user_sessions"."ended_at" IS NULL;
CREATE INDEX IF NOT EXISTS "user_sessions_ended_at_idx" ON "user_sessions" USING btree ("ended_at");
CREATE INDEX IF NOT EXISTS "user_sessions_expires_at_idx" ON "user_sessions" USING btree ("expires_at");
CREATE INDEX IF NOT EXISTS "admin_sessions_live_admin_user_id_idx" ON "admin_sessions" USING btree ("admin_user_id") WHERE "admin_sessions"."ended_at" IS NULL;
CREATE INDEX IF NOT EXISTS "admin_sessions_ended_at_idx" ON "admin_sessions" USING btree ("ended_at");
CREATE INDEX IF NOT EXISTS "admin_sessions_expires_at_idx" ON "admin_sessions" USING btree ("expires_at");

-- Delete the codes and add the column only on the first run, so a re-run
-- doesn't delete codes issued after the upgrade.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'agent_auth_codes'
          AND column_name = 'session_version'
    ) THEN
        DELETE FROM "agent_auth_codes";
        ALTER TABLE "agent_auth_codes" ADD COLUMN "session_version" integer NOT NULL;
    END IF;
END $$;

DROP TABLE IF EXISTS "agent_refresh_tokens";

COMMIT;
