-- Enforce owner-only workspaces (Plan A).
-- Both helloovo_prod and helloovo_dev were verified to have 0 rows with owner_user_id IS NULL.
-- `org_id` and `workspaces_org_idx` are intentionally kept during rolling deploy so older replicas
-- selecting `workspaces.org_id` stay healthy; drop them in a follow-up migration after full rollout.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "workspaces" WHERE "owner_user_id" IS NULL) THEN
    RAISE EXCEPTION 'Cannot enforce NOT NULL on workspaces.owner_user_id: found NULL rows; backfill owner_user_id first.';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "owner_user_id" SET NOT NULL;
