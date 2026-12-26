ALTER TABLE "provider_credentials" DROP COLUMN IF EXISTS "monthly_budget_usd";
ALTER TABLE "resource_shares" ALTER COLUMN "owner_user_id" DROP NOT NULL;
