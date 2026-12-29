-- Drop deprecated workspaces.org_id column and index after Plan A rollout completed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "workspaces" WHERE "org_id" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot drop workspaces.org_id while non-null rows exist';
  END IF;
END $$;--> statement-breakpoint
DROP INDEX IF EXISTS "workspaces_org_idx";--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN IF EXISTS "org_id";
