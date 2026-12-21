-- Remembered piece-level corrections from Dress My Day: "not for days like
-- this" (scope = 'occasion', keyed by the day's kind) and "stop suggesting it"
-- (scope = 'never'). Pair corrections stay in wardrobe_pair_preferences.
-- Owner-only, visible and reversible from the Profile.
CREATE TABLE IF NOT EXISTS "wardrobe_item_preferences" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  "clothing_item_id" UUID NOT NULL REFERENCES "clothing_items"("id") ON DELETE CASCADE,
  "scope" TEXT NOT NULL,
  "occasion_key" TEXT NOT NULL DEFAULT '',
  "occasion_label" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "wardrobe_item_preferences_scope_check" CHECK ("scope" IN ('never', 'occasion')),
  CONSTRAINT "wardrobe_item_preferences_occasion_key_check" CHECK (("scope" = 'never' AND "occasion_key" = '') OR ("scope" = 'occasion' AND "occasion_key" <> '')),
  CONSTRAINT "wardrobe_item_preferences_user_item_scope_key" UNIQUE ("user_id", "clothing_item_id", "scope", "occasion_key")
);

CREATE INDEX IF NOT EXISTS "wardrobe_item_preferences_user_idx"
  ON "wardrobe_item_preferences" ("user_id");

ALTER TABLE "wardrobe_item_preferences" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users read their wardrobe item preferences" ON "wardrobe_item_preferences";
CREATE POLICY "Users read their wardrobe item preferences"
  ON "wardrobe_item_preferences" FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users insert their wardrobe item preferences" ON "wardrobe_item_preferences";
CREATE POLICY "Users insert their wardrobe item preferences"
  ON "wardrobe_item_preferences" FOR INSERT
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (SELECT 1 FROM clothing_items WHERE id = clothing_item_id AND user_id = auth.uid())
  );

DROP POLICY IF EXISTS "Users update their wardrobe item preferences" ON "wardrobe_item_preferences";
CREATE POLICY "Users update their wardrobe item preferences"
  ON "wardrobe_item_preferences" FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users delete their wardrobe item preferences" ON "wardrobe_item_preferences";
CREATE POLICY "Users delete their wardrobe item preferences"
  ON "wardrobe_item_preferences" FOR DELETE
  USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON "wardrobe_item_preferences" TO authenticated;
