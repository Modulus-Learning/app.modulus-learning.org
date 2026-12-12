CREATE TYPE "public"."session_end_reason" AS ENUM('sign_out', 'replay', 'account_revoked', 'replaced', 'expired');--> statement-breakpoint
CREATE TYPE "public"."session_origin" AS ENUM('lti', 'password', 'google', 'github', 'registration');--> statement-breakpoint
CREATE TABLE "admin_sessions" (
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
--> statement-breakpoint
CREATE TABLE "user_sessions" (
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
--> statement-breakpoint
DROP TABLE "agent_refresh_tokens" CASCADE;--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "session_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- Hand-edited: a required column with no default can't be added to a table
-- with rows, and a code without a session version must not survive the
-- upgrade. Codes live for five minutes, so nothing of value is lost.
DELETE FROM "agent_auth_codes";--> statement-breakpoint
ALTER TABLE "agent_auth_codes" ADD COLUMN "session_version" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "session_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_user_id_admin_users_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."admin_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_sessions_live_admin_user_id_idx" ON "admin_sessions" USING btree ("admin_user_id") WHERE "admin_sessions"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "admin_sessions_ended_at_idx" ON "admin_sessions" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "admin_sessions_expires_at_idx" ON "admin_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "user_sessions_live_user_id_idx" ON "user_sessions" USING btree ("user_id") WHERE "user_sessions"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_sessions_ended_at_idx" ON "user_sessions" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "user_sessions_expires_at_idx" ON "user_sessions" USING btree ("expires_at");