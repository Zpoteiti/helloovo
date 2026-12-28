ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "log_path" text;--> statement-breakpoint
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "notify_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "background_tasks_notify_due_idx" ON "background_tasks" USING btree ("status","notify_at") WHERE "status" = 'running' AND "notify_at" IS NOT NULL;
