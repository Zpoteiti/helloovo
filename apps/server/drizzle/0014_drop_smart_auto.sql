UPDATE "channel_conversation_bindings" SET "group_policy" = 'mention_only' WHERE "group_policy" = 'smart_auto';--> statement-breakpoint
ALTER TABLE "channel_conversation_bindings" ALTER COLUMN "group_policy" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "channel_conversation_bindings" ALTER COLUMN "group_policy" TYPE text USING "group_policy"::text;--> statement-breakpoint
DROP TYPE "public"."group_policy";--> statement-breakpoint
CREATE TYPE "public"."group_policy" AS ENUM('mention_only');--> statement-breakpoint
ALTER TABLE "channel_conversation_bindings" ALTER COLUMN "group_policy" TYPE "public"."group_policy" USING "group_policy"::"public"."group_policy";--> statement-breakpoint
ALTER TABLE "channel_conversation_bindings" ALTER COLUMN "group_policy" SET DEFAULT 'mention_only';
