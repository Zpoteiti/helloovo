WITH ranked AS (
	SELECT
		"id",
		"name",
		"owner_user_id",
		ROW_NUMBER() OVER (
			PARTITION BY "owner_user_id", lower("name")
			ORDER BY "last_seen_at" DESC NULLS LAST, "updated_at" DESC, "created_at" DESC, "id" ASC
		) AS rn
	FROM "devices"
	WHERE "revoked_at" IS NULL
)
UPDATE "devices" d
SET "name" = CASE
	WHEN EXISTS (
		SELECT 1 FROM "devices" d2
		WHERE d2."owner_user_id" = ranked."owner_user_id"
			AND d2."revoked_at" IS NULL
			AND lower(d2."name") = lower(ranked."name" || '-' || ranked.rn::text)
	)
	THEN ranked."name" || '-' || left(ranked."id", 6)
	ELSE ranked."name" || '-' || ranked.rn::text
END
FROM ranked
WHERE d."id" = ranked."id" AND ranked.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "devices_owner_lower_name_active_idx" ON "devices" USING btree ("owner_user_id", lower("name")) WHERE "revoked_at" IS NULL;
