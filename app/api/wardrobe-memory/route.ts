import { AuthenticationRequiredError, requireCurrentUserId } from "@/lib/auth/require-current-user";
import { createClient } from "@/lib/supabase/server";
import { enforceRateLimit, RateLimitError, rateLimitResponse } from "@/lib/security/rate-limit";
import { orderedPair } from "@/lib/recommendations/pair-preferences";
import { isMissingTableError } from "@/lib/recommendations/engine/wardrobe-memory";
import { wardrobeItemLabel } from "@/lib/wardrobe/item-label";

/**
 * What Curated remembers about individual pieces, from "Not this piece":
 * pairings to avoid, pieces not for a kind of day, and pieces to stop
 * suggesting. Owner-scoped through row-level security; every entry can be
 * listed and undone.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ids = (value: unknown) =>
  Array.isArray(value) ? [...new Set(value.filter((entry): entry is string => typeof entry === "string" && UUID.test(entry)))].slice(0, 6) : [];

const MEMORY_UNAVAILABLE = "Curated cannot remember this kind of correction yet. Today’s change still stands.";

function failure(error: unknown) {
  if (error instanceof AuthenticationRequiredError) {
    return Response.json({ error: "Your session has expired. Sign in again to manage what Curated remembers." }, { status: 401 });
  }
  if (error instanceof RateLimitError) return rateLimitResponse(error);
  console.error("Wardrobe memory unavailable.", error);
  return Response.json({ error: "What Curated remembers is unavailable right now. Please try again." }, { status: 503 });
}

export async function GET() {
  try {
    const userId = await requireCurrentUserId();
    const supabase = await createClient();
    const [pairs, items, closet] = await Promise.all([
      supabase.from("wardrobe_pair_preferences").select("id,item_a_id,item_b_id,created_at").eq("user_id", userId).eq("preference", "incompatible").order("created_at", { ascending: false }),
      supabase.from("wardrobe_item_preferences").select("id,clothing_item_id,scope,occasion_label,created_at").eq("user_id", userId).order("created_at", { ascending: false }),
      supabase.from("clothing_items").select("id,designer,item_name,category").eq("user_id", userId),
    ]);
    if (pairs.error) throw pairs.error;
    if (closet.error) throw closet.error;
    if (items.error && !isMissingTableError(items.error)) throw items.error;
    const label = new Map((closet.data ?? []).map((item) => [item.id, wardrobeItemLabel(item)]));
    return Response.json({
      pairs: (pairs.data ?? []).filter((pair) => label.has(pair.item_a_id) && label.has(pair.item_b_id)).map((pair) => ({
        id: pair.id,
        description: `${label.get(pair.item_a_id)} with ${label.get(pair.item_b_id)}`,
      })),
      pieces: (items.data ?? []).filter((item) => label.has(item.clothing_item_id)).map((item) => ({
        id: item.id,
        description: item.scope === "never"
          ? `${label.get(item.clothing_item_id)}: no longer suggested`
          : `${label.get(item.clothing_item_id)}: not for ${item.occasion_label ?? "days like this"}`,
      })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  try {
    const userId = await requireCurrentUserId();
    enforceRateLimit(userId, "wardrobe-memory", { limit: 40, windowMs: 10 * 60 * 1000 });
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const itemIds = ids(body?.itemIds);
    const kind = body?.kind;
    if (!itemIds.length || !["pair", "occasion", "never"].includes(String(kind))) {
      return Response.json({ error: "Choose a piece and what Curated should remember." }, { status: 400 });
    }
    const supabase = await createClient();
    const now = new Date().toISOString();
    if (kind === "pair") {
      const withItemIds = ids(body?.withItemIds);
      const rows = itemIds.flatMap((itemId) => withItemIds.filter((other) => other !== itemId).map((other) => {
        const pair = orderedPair(itemId, other);
        return {
          user_id: userId, item_a_id: pair.itemAId, item_b_id: pair.itemBId,
          preference: "incompatible", reason: "Not this piece: the client said these do not go together.", updated_at: now,
        };
      }));
      if (!rows.length) return Response.json({ error: "Choose the piece it should not be paired with." }, { status: 400 });
      const { error } = await supabase.from("wardrobe_pair_preferences").upsert(rows, { onConflict: "user_id,item_a_id,item_b_id" });
      if (error) throw error;
      return Response.json({ remembered: rows.length });
    }
    const occasionKey = kind === "occasion" && typeof body?.occasionKey === "string" ? body.occasionKey.slice(0, 40) : "";
    const occasionLabel = kind === "occasion" && typeof body?.occasionLabel === "string" ? body.occasionLabel.slice(0, 60) : null;
    if (kind === "occasion" && !occasionKey) return Response.json({ error: "Choose the kind of day." }, { status: 400 });
    const rows = itemIds.map((itemId) => ({
      user_id: userId, clothing_item_id: itemId, scope: kind, occasion_key: occasionKey, occasion_label: occasionLabel, updated_at: now,
    }));
    const { error } = await supabase.from("wardrobe_item_preferences").upsert(rows, { onConflict: "user_id,clothing_item_id,scope,occasion_key" });
    if (isMissingTableError(error)) return Response.json({ error: MEMORY_UNAVAILABLE }, { status: 503 });
    if (error) throw error;
    return Response.json({ remembered: rows.length });
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const userId = await requireCurrentUserId();
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const id = typeof body?.id === "string" && UUID.test(body.id) ? body.id : null;
    const table = body?.kind === "pair" ? "wardrobe_pair_preferences" : body?.kind === "piece" ? "wardrobe_item_preferences" : null;
    if (!id || !table) return Response.json({ error: "Choose what to forget." }, { status: 400 });
    const supabase = await createClient();
    const { error } = await supabase.from(table).delete().eq("id", id).eq("user_id", userId);
    if (error) throw error;
    return Response.json({ forgotten: true });
  } catch (error) {
    return failure(error);
  }
}
