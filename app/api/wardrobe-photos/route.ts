import { AuthenticationRequiredError, requireCurrentUserId } from "@/lib/auth/require-current-user";
import { createClient } from "@/lib/supabase/server";
import { PRIVATE_MEDIA_BUCKET } from "@/lib/media/private-storage";
import { enforceRateLimit, RateLimitError, rateLimitResponse } from "@/lib/security/rate-limit";

/**
 * Cover photographs for the pieces in a recommended look.
 *
 * Takes wardrobe item ids (never names), reads them through the owner-scoped
 * client so row-level security returns only the signed-in person's pieces,
 * and signs the private cover photograph of each for one hour. Ids that are
 * not hers simply come back without a photograph.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNED_FOR_SECONDS = 60 * 60;

export async function GET(request: Request) {
  try {
    const userId = await requireCurrentUserId();
    enforceRateLimit(userId, "wardrobe-photos", { limit: 240, windowMs: 10 * 60 * 1000 });
    const ids = [...new Set((new URL(request.url).searchParams.get("ids") ?? "").split(",").filter((id) => UUID.test(id)))].slice(0, 24);
    if (!ids.length) return Response.json({ photos: {} });

    const supabase = await createClient();
    const { data: items, error } = await supabase
      .from("clothing_items")
      .select("id,item_name,designer,image_url,clothing_photos(storage_path,sort_order,alt_text)")
      .eq("user_id", userId)
      .in("id", ids);
    if (error) throw error;

    const covers = (items ?? []).map((item) => {
      const photo = [...(item.clothing_photos ?? [])].sort((a, b) => a.sort_order - b.sort_order)[0];
      const name = [item.designer, item.item_name].filter(Boolean).join(" ");
      return { id: item.id, path: photo?.storage_path ?? null, legacyUrl: item.image_url, alt: photo?.alt_text || name || "Wardrobe piece" };
    });
    const paths = covers.flatMap((cover) => cover.path ? [cover.path] : []);
    const signed = paths.length
      ? (await supabase.storage.from(PRIVATE_MEDIA_BUCKET).createSignedUrls(paths, SIGNED_FOR_SECONDS)).data ?? []
      : [];
    const signedByPath = new Map(signed.flatMap((entry) => entry.path && entry.signedUrl ? [[entry.path, entry.signedUrl] as const] : []));

    const photos = Object.fromEntries(covers.map((cover) => [cover.id, {
      url: (cover.path ? signedByPath.get(cover.path) : null) ?? cover.legacyUrl ?? null,
      alt: cover.alt,
    }]));
    return Response.json({ photos }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof AuthenticationRequiredError) return Response.json({ error: "Sign in to see your wardrobe photographs." }, { status: 401 });
    if (error instanceof RateLimitError) return rateLimitResponse(error);
    console.error("Wardrobe photographs unavailable.", error);
    return Response.json({ error: "Wardrobe photographs are unavailable right now." }, { status: 503 });
  }
}
