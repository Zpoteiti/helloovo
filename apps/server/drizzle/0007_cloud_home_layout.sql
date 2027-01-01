-- Freeze the set of legacy personal trees once. Never treat a newly created
-- ~/skills folder as a package registry. Completed rows are removed.
CREATE TABLE "drizzle"."pending_cloud_homes" (
  "workspace_id" text PRIMARY KEY REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "recovery" text NOT NULL DEFAULT ('Recovered-' || gen_random_uuid()::text),
  "prepared" boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
INSERT INTO "drizzle"."pending_cloud_homes" ("workspace_id")
  SELECT "id" FROM "workspaces"
  WHERE "storage_prefix" = 'users/' || "owner_user_id" || '/workspace';
