ALTER TABLE "mcp_oauth_states" ALTER COLUMN "mcp_server_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "mcp_oauth_states" ALTER COLUMN "encrypted_code_verifier" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "mcp_oauth_states" ALTER COLUMN "token_endpoint" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "mcp_oauth_states" ALTER COLUMN "client_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "mcp_oauth_states" ADD COLUMN "target_device_id" text REFERENCES "devices"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "mcp_oauth_states" ADD COLUMN "target_server_name" text;
