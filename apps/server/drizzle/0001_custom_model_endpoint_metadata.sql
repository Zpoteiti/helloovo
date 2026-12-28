ALTER TABLE "model_endpoints" ADD COLUMN IF NOT EXISTS "context_window" integer;--> statement-breakpoint
ALTER TABLE "model_endpoints" ADD COLUMN IF NOT EXISTS "reasoning_levels_json" text;
