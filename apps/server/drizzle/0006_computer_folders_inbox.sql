-- Migrations 0002 through 0005 already applied the deltas missing from the 0001 snapshot.
ALTER TYPE "public"."resource_type" ADD VALUE 'folder';--> statement-breakpoint
CREATE TABLE "channel_inbox" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"connection_id" text NOT NULL,
	"lane" text NOT NULL,
	"user_id" text,
	"conversation_id" text,
	"run_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"outcome" text,
	"encrypted_event" text,
	"encrypted_reply" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "computer_homes" (
	"user_id" text PRIMARY KEY NOT NULL,
	"revision" text NOT NULL,
	"platform" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "folder_entries" (
	"folder_id" text NOT NULL,
	"user_id" text NOT NULL,
	"path" text,
	"version" text NOT NULL,
	CONSTRAINT "folder_entries_folder_id_user_id_pk" PRIMARY KEY("folder_id","user_id")
);--> statement-breakpoint
CREATE TABLE "shared_folders" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"path" text NOT NULL,
	"version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "channel_inbox" ADD CONSTRAINT "channel_inbox_connection_id_channel_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."channel_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_inbox" ADD CONSTRAINT "channel_inbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_inbox" ADD CONSTRAINT "channel_inbox_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computer_homes" ADD CONSTRAINT "computer_homes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_entries" ADD CONSTRAINT "folder_entries_folder_id_shared_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."shared_folders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder_entries" ADD CONSTRAINT "folder_entries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_folders" ADD CONSTRAINT "shared_folders_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_inbox_status_seq_idx" ON "channel_inbox" USING btree ("status","seq");--> statement-breakpoint
CREATE INDEX "channel_inbox_lane_seq_idx" ON "channel_inbox" USING btree ("lane","seq");--> statement-breakpoint
CREATE INDEX "channel_inbox_connection_idx" ON "channel_inbox" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "channel_inbox_updated_idx" ON "channel_inbox" USING btree ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "folder_entries_user_path_uidx" ON "folder_entries" USING btree ("user_id","path");--> statement-breakpoint
CREATE UNIQUE INDEX "shared_folders_source_uidx" ON "shared_folders" USING btree ("workspace_id","path");
