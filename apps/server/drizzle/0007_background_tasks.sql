CREATE TABLE IF NOT EXISTS "background_tasks" (
  "id" text PRIMARY KEY NOT NULL,
  "conversation_id" text NOT NULL REFERENCES "conversations"("id") ON DELETE cascade,
  "parent_run_id" text,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "kind" text DEFAULT 'subagent' NOT NULL,
  "role" text,
  "label" text NOT NULL,
  "model_id" text,
  "provider" text,
  "permission_mode" "permission_mode" DEFAULT 'ask' NOT NULL,
  "trigger_source" "trigger_source" DEFAULT 'web' NOT NULL,
  "status" text DEFAULT 'running' NOT NULL,
  "result_summary" text,
  "error_code" text,
  "error_message" text,
  "steps" integer DEFAULT 0 NOT NULL,
  "tool_call_count" integer DEFAULT 0 NOT NULL,
  "wake_pending" boolean DEFAULT false NOT NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "background_tasks_conversation_status_idx" ON "background_tasks" ("conversation_id", "status");
CREATE INDEX IF NOT EXISTS "background_tasks_user_status_idx" ON "background_tasks" ("user_id", "status");
