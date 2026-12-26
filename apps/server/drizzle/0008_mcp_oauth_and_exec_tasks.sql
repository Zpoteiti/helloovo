CREATE TABLE IF NOT EXISTS "mcp_oauth_states" (
  "id" text PRIMARY KEY NOT NULL,
  "state_hash" text NOT NULL,
  "mcp_server_id" text NOT NULL REFERENCES "mcp_servers"("id") ON DELETE cascade,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "encrypted_code_verifier" text NOT NULL,
  "token_endpoint" text NOT NULL,
  "client_id" text NOT NULL,
  "encrypted_client_secret" text,
  "redirect_uri" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_states_hash_uidx" ON "mcp_oauth_states" ("state_hash");
CREATE INDEX IF NOT EXISTS "mcp_oauth_states_user_idx" ON "mcp_oauth_states" ("user_id");

ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "target_device" text;
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "command_summary" text;
ALTER TABLE "background_tasks" ADD COLUMN IF NOT EXISTS "remote_job_id" text;
