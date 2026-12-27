DELETE FROM "model_endpoints" WHERE "capability" IN ('fast_decision', 'voice_realtime');--> statement-breakpoint
DELETE FROM "provider_credentials" WHERE "capability" IN ('fast_decision', 'voice_realtime');--> statement-breakpoint
UPDATE "usage_ledger" SET "capability" = 'chat' WHERE "capability" IN ('fast_decision', 'voice_realtime');--> statement-breakpoint
ALTER TABLE "usage_ledger" ALTER COLUMN "capability" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "model_endpoints" ALTER COLUMN "capability" TYPE text USING "capability"::text;--> statement-breakpoint
ALTER TABLE "provider_credentials" ALTER COLUMN "capability" TYPE text USING "capability"::text;--> statement-breakpoint
ALTER TABLE "usage_ledger" ALTER COLUMN "capability" TYPE text USING "capability"::text;--> statement-breakpoint
DROP TYPE "public"."model_capability";--> statement-breakpoint
CREATE TYPE "public"."model_capability" AS ENUM('chat');--> statement-breakpoint
ALTER TABLE "model_endpoints" ALTER COLUMN "capability" TYPE "public"."model_capability" USING "capability"::"public"."model_capability";--> statement-breakpoint
ALTER TABLE "provider_credentials" ALTER COLUMN "capability" TYPE "public"."model_capability" USING "capability"::"public"."model_capability";--> statement-breakpoint
ALTER TABLE "usage_ledger" ALTER COLUMN "capability" TYPE "public"."model_capability" USING "capability"::"public"."model_capability";--> statement-breakpoint
ALTER TABLE "usage_ledger" ALTER COLUMN "capability" SET DEFAULT 'chat';
