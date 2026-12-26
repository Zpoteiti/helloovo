ALTER TABLE "user_preferences" ADD COLUMN IF NOT EXISTS "favorite_models_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
