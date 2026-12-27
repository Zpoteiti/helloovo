ALTER TYPE "public"."conversation_kind" ADD VALUE IF NOT EXISTS 'subagent';--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "subagent_conversation_id" text REFERENCES "public"."conversations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "credential_id" text REFERENCES "public"."provider_credentials"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "reasoning" text;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "system_instructions" text;
