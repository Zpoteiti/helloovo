DELETE FROM "model_pricing_overrides";--> statement-breakpoint
DROP INDEX IF EXISTS "model_pricing_overrides_model_provider_uidx";--> statement-breakpoint
ALTER TABLE "model_pricing_overrides" ADD COLUMN "user_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "model_pricing_overrides" ADD CONSTRAINT "model_pricing_overrides_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "model_pricing_overrides_user_model_provider_uidx" ON "model_pricing_overrides" USING btree ("user_id","model_id","provider");
