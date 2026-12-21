import { randomUUID } from "node:crypto";
import { AuthenticationRequiredError, requireCurrentUserId } from "@/lib/auth/require-current-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit, RateLimitError, rateLimitResponse } from "@/lib/security/rate-limit";
import { preferFreshMainItems, rankEligibleItems } from "@/lib/recommendations/rotation";
import type { IncompatibleWardrobePair } from "@/lib/recommendations/pair-preferences";
import { classifyOccasion, inferDressCode } from "@/lib/daily-agenda/classify";
import { buildContextEvidence } from "@/lib/recommendations/engine/context-evidence";
import { generateGovernedRecommendations } from "@/lib/recommendations/engine/governed-engine";
import { researchVenue } from "@/lib/recommendations/engine/venue-research";
import { resolveExplicitlyRequestedItemIds } from "@/lib/recommendations/engine/explicit-item-request";
import { wardrobeItemLabel } from "@/lib/wardrobe/item-label";
import type { DailyAgendaItem } from "@/types/daily-agenda";
import { resolveFeatureStyleProfile } from "@/lib/data/style-profile";
import { toEngineStyleProfile, withProfileNotes } from "@/lib/recommendations/engine/style-profile";
import {
  RECOMMENDATION_DIAGNOSTICS_FEATURE_FLAGS,
  RECOMMENDATION_ENGINE_VERSION,
} from "@/lib/recommendations/engine-version";
import { buildRecommendationDiagnostic } from "@/lib/recommendations/diagnostics/build-inspector";
import { persistRecommendationDiagnostic } from "@/lib/recommendations/diagnostics/store";
import { attachCanonicalGarmentEvidence, type MetadataSuggestionRow } from "@/lib/recommendations/evidence/projection";
import { createClient } from "@/lib/supabase/server";
import { resolveServerRecommendationEngine } from "@/lib/recommendations/v2/account-routing.server";
import { generateMainAppV2Recommendation } from "@/lib/recommendations/v2/main-app.server";
import { completeOptionSet, describeCloset, reviewWithStylist, STYLIST_REVIEW_VERSION, stylistRationale } from "@/lib/recommendations/engine/stylist-review";
import { callStylistModel } from "@/lib/ai/stylist-review";
import { dayKindFor, excludedByMemory, isMissingTableError, type WardrobeItemMemory } from "@/lib/recommendations/engine/wardrobe-memory";
import { classifyWardrobeRole } from "@/lib/recommendations/engine/item-taxonomy";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "Not this piece": replace the named pieces in one saved look, keeping the rest. */
function readSwapRequest(requestContext: unknown) {
  const swap = (requestContext as { swap?: { recommendationId?: unknown; removeItemIds?: unknown } } | null)?.swap;
  if (!swap || typeof swap.recommendationId !== "string" || !UUID.test(swap.recommendationId)) return null;
  const removeItemIds = Array.isArray(swap.removeItemIds)
    ? [...new Set(swap.removeItemIds.filter((value): value is string => typeof value === "string" && UUID.test(value)))].slice(0, 6)
    : [];
  return removeItemIds.length ? { recommendationId: swap.recommendationId, removeItemIds } : null;
}

// Stylist Review adds one bounded model call (35s cap) after the rules.
export const maxDuration = 60;

const ENGINE_VERSION = RECOMMENDATION_ENGINE_VERSION;

type ClosetRow = {
  id: string;
  designer: string | null;
  item_name: string | null;
  department: string;
  category: string | null;
  subcategory: string | null;
  subcategory_2: string | null;
  size: string | null;
  color: string | null;
  season: string | null;
  season_2: string | null;
  season_3: string | null;
  favorite: boolean;
  styling_suggestion: string | null;
  last_worn_at: string | null;
  wear_count: number;
  availability_status: string;
  unavailable_until: string | null;
  available_override_at: string | null;
  last_recommended_at: string | null;
  recommendation_count: number;
  analysis_metadata?: unknown;
};

function recommendationDate(eventDate: string) {
  const value = new Date(`${eventDate}T12:00:00.000Z`);
  return Number.isNaN(value.getTime()) ? new Date() : value;
}

export async function POST(request: Request, context: RouteContext<"/api/daily-events/[id]/recommendations">) {
  try {
    const requestStartedAt = Date.now();
    const userId = await requireCurrentUserId();
    enforceRateLimit(userId, "outfit-recommendation", { limit: 20, windowMs: 10 * 60 * 1000 });
    const { id } = await context.params;
    const requestContext = await request.json().catch(() => null);
    const engineRoute = resolveServerRecommendationEngine(userId);
    if (engineRoute.engine === "v2") {
      const v2 = await generateMainAppV2Recommendation({
        client: await createClient(),
        userId,
        eventId: id,
        requestContext,
      });
      return Response.json(v2.body, { status: v2.status });
    }
    const weather = requestContext?.weather ?? requestContext;
    const intention = typeof requestContext?.intention === "string" ? requestContext.intention.slice(0, 160) : null;
    const timeZone = typeof requestContext?.timeZone === "string" ? requestContext.timeZone.slice(0, 64) : null;
    // Authentication is established above. Keep every subsequent read and
    // write explicitly owner-scoped, while using the server-only client so a
    // stale or clock-skewed browser JWT cannot detach a saved correction from
    // the recommendation regenerated immediately afterward.
    const supabase = createAdminClient();
    const [eventResult, closetResult, metadataResult, profileResult, recentOutfitResult, recentRecommendationResult, pairPreferenceResult, observedSignalResult, featureStyleProfile] = await Promise.all([
      supabase.from("daily_events").select("id,event_date,starts_at,title,location,dress_code,notes").eq("id", id).eq("user_id", userId).maybeSingle(),
      supabase.from("clothing_items").select("id,designer,item_name,department,category,subcategory,subcategory_2,size,color,season,season_2,season_3,favorite,styling_suggestion,analysis_metadata,last_worn_at,wear_count,availability_status,unavailable_until,available_override_at,last_recommended_at,recommendation_count").eq("user_id", userId).order("category").order("item_name"),
      supabase.from("wardrobe_metadata_suggestions").select("id,clothing_item_id,field_name,suggested_value,confidence,evidence,provenance,model_version,status,updated_at").eq("user_id", userId),
      supabase.from("user_profiles").select("style_notes,fit_notes,proportions,updated_at").eq("user_id", userId).maybeSingle(),
      supabase.from("outfits").select("id,title,occasion,worn_at,use_as_style_signal,outfit_items(clothing_item_id)").eq("user_id", userId).eq("use_as_style_signal", true).not("worn_at", "is", null).order("worn_at", { ascending: false }).limit(50),
      supabase.from("outfit_recommendations").select("id,status,created_at,selected_at,worn_at,daily_event_id,recommendation_items(clothing_item_id)").eq("user_id", userId).order("created_at", { ascending: false }).limit(75),
      supabase.from("wardrobe_pair_preferences").select("item_a_id,item_b_id,reason").eq("user_id", userId).eq("preference", "incompatible"),
      supabase.from("observed_style_signals").select("id,signal_type,subject,value,context,source_record_type,source_record_id,strength,occurred_at").eq("user_id", userId).order("occurred_at", { ascending: false }).limit(100),
      resolveFeatureStyleProfile(userId, "dress-my-day"),
    ]);
    const swap = readSwapRequest(requestContext);
    const [memoryResult, swapTargetResult] = await Promise.all([
      supabase.from("wardrobe_item_preferences").select("clothing_item_id,scope,occasion_key").eq("user_id", userId),
      swap
        ? supabase.from("outfit_recommendations").select("id,option_index,status,daily_event_id,recommendation_items(clothing_item_id,position)").eq("id", swap.recommendationId).eq("user_id", userId).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    // The memory table arrives with a manual migration; until then, carry on without it.
    if (memoryResult.error && !isMissingTableError(memoryResult.error)) throw memoryResult.error;
    if (swapTargetResult.error) throw swapTargetResult.error;
    const itemMemories: WardrobeItemMemory[] = (memoryResult.data ?? []).map((row) => ({
      clothingItemId: row.clothing_item_id,
      scope: row.scope === "never" ? "never" : "occasion",
      occasionKey: row.occasion_key,
    }));
    const queryError = eventResult.error || closetResult.error || metadataResult.error || profileResult.error || recentOutfitResult.error || recentRecommendationResult.error || pairPreferenceResult.error || observedSignalResult.error;
    if (queryError) throw queryError;
    const event = eventResult.data;
    if (!event) return Response.json({ error: "Event not found." }, { status: 404 });
    if (swap && swapTargetResult.data?.daily_event_id !== event.id) {
      return Response.json({ error: "That look is no longer available to change. Ask Curated to consider the day again." }, { status: 404 });
    }
    if (swap && swapTargetResult.data?.status === "worn") {
      return Response.json({ error: "This look is already in your Wardrobe History, so I have kept it as you wore it." }, { status: 409 });
    }

    const closet = attachCanonicalGarmentEvidence({
      ownerUserId: userId,
      wardrobe: (closetResult.data ?? []) as ClosetRow[],
      suggestions: (metadataResult.data ?? []) as MetadataSuggestionRow[],
    });
    if (!closet.length) return Response.json({ error: "Add pieces to your Wardrobe before requesting a look." }, { status: 400 });

    const eventRecommendationDate = recommendationDate(event.event_date);
    const rankedCloset = preferFreshMainItems(rankEligibleItems(
      closet.map((item) => ({
        ...item,
        wearCount: item.wear_count,
        lastWornAt: item.last_worn_at,
        availabilityStatus: item.availability_status,
        unavailableUntil: item.unavailable_until,
        availableOverrideAt: item.available_override_at,
        lastRecommendedAt: item.last_recommended_at,
        recommendationCount: item.recommendation_count,
      })),
      eventRecommendationDate,
    ), eventRecommendationDate);
    const requiredItemIds = resolveExplicitlyRequestedItemIds(
      closet,
      [event.notes, intention].filter(Boolean).join(". "),
    );
    const requiredItemIdSet = new Set(requiredItemIds);
    // Explicitly requested owned pieces are resolved against the canonical
    // wardrobe before rotation ranking. Keep them in the governed input even
    // when a retrieval/ranking stage would otherwise omit them; Hard
    // Validation must then include the piece or abstain honestly.
    const governedWardrobe = [
      ...closet.filter((item) => requiredItemIdSet.has(item.id)),
      ...rankedCloset.filter((item) => !requiredItemIdSet.has(item.id)),
    ];
    const incompatiblePairs: IncompatibleWardrobePair[] = (pairPreferenceResult.data ?? []).map((pair) => ({
      itemAId: pair.item_a_id,
      itemBId: pair.item_b_id,
      reason: pair.reason,
    }));

    const eventEvidence = { title: event.title, location: event.location, isAllDay: !event.starts_at };
    const occasionClassification = classifyOccasion(eventEvidence);
    const inferredDressCode = inferDressCode(eventEvidence, occasionClassification);
    const agendaItem: DailyAgendaItem = {
      id: event.id, source: "manual", title: event.title,
      startTime: event.starts_at, endTime: null, isAllDay: !event.starts_at,
      location: event.location, occasionClassification,
      dressCodeInference: event.dress_code ? {
        dressCode: event.dress_code, confidence: "high", source: "user",
        reasonCode: "user_stated_dress_code", correctedByUser: true,
      } : inferredDressCode,
      provider: null, calendarName: null, isReadOnly: false, userCorrection: null,
      hasTimeConflict: false, overlapsWithItemIds: [],
    };
    const venueRules = await researchVenue(event.location);
    const contextEvidence = buildContextEvidence({
      agendaItem,
      notes: event.notes,
      statedDressCode: event.dress_code,
      intention,
      weather,
      venueRules,
      timeZone,
      eventDate: typeof event.event_date === "string" ? event.event_date.slice(0, 10) : null,
    });
    // Remembered corrections: never suggested, or not for this kind of day. A
    // piece she names in her own notes still wins: an explicit request is newer.
    const dayKind = dayKindFor(contextEvidence);
    const remembered = excludedByMemory(itemMemories, dayKind);
    let engineWardrobe = governedWardrobe.filter((item) => requiredItemIdSet.has(item.id) || !remembered.has(item.id));
    let keptItemIds: string[] = [];
    let removedItemIds: string[] = [];
    if (swap) {
      // Keep every other piece of the look in its place and reopen only the
      // slots she asked to change. Every candidate then completes her look.
      const currentIds = (swapTargetResult.data?.recommendation_items ?? [])
        .sort((left, right) => left.position - right.position)
        .map((item) => item.clothing_item_id);
      const closetById = new Map(closet.map((item) => [item.id, item]));
      removedItemIds = swap.removeItemIds.filter((itemId) => currentIds.includes(itemId));
      if (!removedItemIds.length) return Response.json({ error: "Choose a piece from this look to replace." }, { status: 400 });
      keptItemIds = currentIds.filter((itemId) => !removedItemIds.includes(itemId) && closetById.has(itemId));
      const openRoles = new Set(removedItemIds.flatMap((itemId) => {
        const item = closetById.get(itemId);
        if (!item) return [];
        const role = classifyWardrobeRole(item);
        return role === "one-piece" ? ["one-piece", "top", "bottom"] : [role];
      }));
      const removed = new Set(removedItemIds);
      engineWardrobe = [
        ...keptItemIds.map((itemId) => closetById.get(itemId)!),
        ...rankedCloset.filter((item) =>
          openRoles.has(classifyWardrobeRole(item)) && !removed.has(item.id) && !keptItemIds.includes(item.id) && !remembered.has(item.id)),
      ];
    }
    const governed = generateGovernedRecommendations({
      wardrobe: engineWardrobe,
      context: contextEvidence,
      userId,
      styleProfile: withProfileNotes(toEngineStyleProfile(featureStyleProfile), userId, profileResult.data ? {
        styleNotes: profileResult.data.style_notes,
        fitNotes: profileResult.data.fit_notes,
        proportions: profileResult.data.proportions,
        updatedAt: profileResult.data.updated_at,
      } : null),
      styleEvidence: {
        wornOutfits: (recentOutfitResult.data ?? []).map((outfit) => ({
          id: outfit.id,
          itemIds: (outfit.outfit_items ?? []).map((item) => item.clothing_item_id),
          occasion: outfit.occasion,
          wornAt: outfit.worn_at!,
        })),
        recommendationFeedback: [
          ...(recentRecommendationResult.data ?? []).map((recommendation) => ({
            id: recommendation.id,
            itemIds: (recommendation.recommendation_items ?? []).map((item) => item.clothing_item_id),
            occasion: recommendation.daily_event_id === event.id ? event.title : null,
            status: recommendation.status,
            occurredAt: recommendation.selected_at ?? recommendation.worn_at ?? recommendation.created_at,
          })),
          ...(pairPreferenceResult.data ?? []).map((pair) => ({
            id: `${pair.item_a_id}:${pair.item_b_id}`,
            itemIds: [pair.item_a_id, pair.item_b_id],
            occasion: event.title,
            status: "corrected",
            occurredAt: event.event_date,
            reason: pair.reason,
          })),
        ],
        behavioralSignals: featureStyleProfile.learningEnabled
          ? (observedSignalResult.data ?? [])
            .filter((signal) => ["high", "medium", "low"].includes(signal.strength))
            .map((signal) => ({
              id: signal.id,
              subject: signal.subject,
              value: signal.value,
              context: signal.context && typeof signal.context === "object"
                ? Object.fromEntries(Object.entries(signal.context).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
                : {},
              strength: signal.strength as "high" | "medium" | "low",
              sourceRecordType: signal.source_record_type,
              sourceRecordId: signal.source_record_id,
            }))
          : [],
      },
      incompatiblePairs,
      optionCount: swap ? 1 : 3,
      eventPolicyEnabled: true,
      requiredItemIds: swap ? [] : requiredItemIds,
      candidatePoolSize: swap ? 12 : 24,
      candidatePoolFixedItemIds: keptItemIds,
    });
    const engineFinishedAt = Date.now();
    const itemLabels = new Map(
      closet.map((item) => [item.id, wardrobeItemLabel(item)]),
    );
    console.info("Dress My Day deterministic validation summary.", {
      eventId: event.id,
      engineVersion: ENGINE_VERSION,
      evaluatedCandidateCount: governed.rejectedCandidateCount + governed.options.length,
      retainedDiagnosticCount: governed.diagnostics.length,
      approvedOutfits: governed.options.map((option) => ({
        itemIds: option.itemIds,
        template: option.composition.foundation.kind,
        score: option.assessment.score,
      })),
      eligibleItemCount: governed.eligibilityAudit.filter((audit) => audit.eligible).length,
      poolSize: governed.candidatePool?.length ?? 0,
      msUntilRulesFinished: engineFinishedAt - requestStartedAt,
      auditedItemCount: governed.eligibilityAudit.length,
    });
    if (!governed.options.length && swap) {
      const names = removedItemIds.map((itemId) => itemLabels.get(itemId)).filter(Boolean).join(" and ");
      return Response.json({
        error: `I could not find a replacement for ${names || "that piece"} that keeps the rest of this look sound for the day. “Another option” or “Consider again” will compose a fresh look.`,
      }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    if (!governed.options.length) {
      const diagnostic = buildRecommendationDiagnostic({
        userId,
        dailyEventId: event.id,
        engineVersion: ENGINE_VERSION,
        featureFlags: RECOMMENDATION_DIAGNOSTICS_FEATURE_FLAGS,
        result: governed,
        itemLabels,
      });
      await persistRecommendationDiagnostic(supabase, diagnostic).catch((diagnosticError) => {
        console.warn("Recommendation diagnostic could not be persisted.", {
          traceId: diagnostic.traceId,
          message: diagnosticError instanceof Error ? diagnosticError.message : "unknown",
        });
      });
      const rejectionCounts = governed.diagnostics.reduce<Record<string, number>>((counts, trace) => {
        for (const reason of trace.rejectionReasons) counts[reason] = (counts[reason] ?? 0) + 1;
        return counts;
      }, {});
      console.warn("Governed recommendation rejected every candidate.", {
        eventId: event.id,
        unknowns: governed.context.unknowns,
        rejectedCandidateCount: governed.rejectedCandidateCount,
        rejectionCounts,
      });
      const error = rejectionCounts["pockets-required"]
        ? "Your plan is saved. Because you need to go without a bag, Curated could not verify pockets on an otherwise suitable complete look. Add “has pockets” to an eligible item’s Styling Suggestion, then try again."
        : rejectionCounts["missing-shoes"] || rejectionCounts["stadium-footwear"] || rejectionCounts["not-walkable"]
          ? "Your plan is saved. Curated could not verify suitable, walkable footwear for this complete look."
          : "I could not find a complete look that honestly satisfies this day. Review availability or add a missing detail, and I will consider it again.";
      return Response.json({
        error,
        engineVersion: ENGINE_VERSION,
        confidence: "low",
        unknowns: governed.context.unknowns,
        rejectionReasons: Object.keys(rejectionCounts),
      }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    let options = governed.options.map((option) => ({
      summary: option.summary,
      rationale: option.rationale,
      wardrobeItemIds: option.itemIds,
    }));
    // Stylist Review: whole-look taste (color, fabric, one dressiness register)
    // over outfits that already passed every rule. It can only choose among
    // them; any failure keeps the rule-ranked edit above.
    if (process.env.CURATED_STYLIST_REVIEW !== "off" && (governed.candidatePool?.length ?? 0) >= 2) {
      const startedAt = Date.now();
      try {
        const surveyLines = [...featureStyleProfile.explicit, ...featureStyleProfile.inferred]
          .map((preference) => `${preference.subject}: ${typeof preference.value === "string" ? preference.value : JSON.stringify(preference.value)}`)
          .slice(0, 40);
        const decision = await reviewWithStylist({
          pool: governed.candidatePool!,
          context: governed.context,
          profile: {
            proportions: profileResult.data?.proportions ?? null,
            fitNotes: profileResult.data?.fit_notes ?? null,
            styleNotes: profileResult.data?.style_notes ?? null,
            surveyLines,
          },
          closetDigest: describeCloset(closet),
          optionCount: swap ? 1 : 3,
          request: swap
            ? `She asked to replace ${removedItemIds.map((itemId) => itemLabels.get(itemId)).join(" and ")}; every candidate keeps the rest of her look. Choose the replacement that best completes it.`
            : undefined,
          call: callStylistModel,
        });
        console.info("Stylist Review completed.", {
          eventId: event.id, version: STYLIST_REVIEW_VERSION, poolSize: governed.candidatePool!.length,
          chosen: decision?.chosen.length ?? 0, elapsedMs: Date.now() - startedAt,
        });
        if (decision) {
          const wanted = swap ? 1 : 3;
          const picked = decision.chosen.map((pick) => ({
            summary: pick.title || "A considered edit",
            rationale: stylistRationale(pick.outfit, pick, governed.context),
            wardrobeItemIds: pick.outfit.itemIds,
          }));
          // Keep a full set: when the stylist leaves a slot open, complete it
          // with the next rule-ranked look that shares no main garment.
          picked.push(...completeOptionSet(decision.chosen.map((pick) => pick.outfit), governed.candidatePool!, wanted)
            .map((outfit) => ({ summary: outfit.summary, rationale: outfit.rationale, wardrobeItemIds: outfit.itemIds })));
          options = picked;
        }
      } catch (stylistError) {
        console.warn("Stylist Review unavailable; keeping the rule-ranked edit.", {
          eventId: event.id, elapsedMs: Date.now() - startedAt,
          message: stylistError instanceof Error ? stylistError.message : "unknown",
        });
      }
    }

    if (swap) {
      const chosen = options[0];
      const recommendationId = swap.recommendationId;
      const { error: updateError } = await supabase.from("outfit_recommendations")
        .update({ summary: chosen.summary, rationale: chosen.rationale, engine_version: ENGINE_VERSION })
        .eq("id", recommendationId).eq("user_id", userId);
      if (updateError) throw updateError;
      const { error: clearError } = await supabase.from("recommendation_items").delete().eq("recommendation_id", recommendationId);
      if (clearError) throw clearError;
      const swappedItemIds = [...new Set(chosen.wardrobeItemIds)];
      const { error: insertError } = await supabase.from("recommendation_items").insert(
        swappedItemIds.map((clothingItemId, position) => ({ recommendation_id: recommendationId, clothing_item_id: clothingItemId, position })),
      );
      if (insertError) throw insertError;
      const byId = new Map(closet.map((item) => [item.id, item]));
      const labelled = (itemIds: string[]) => itemIds.flatMap((itemId) => {
        const item = byId.get(itemId);
        return item ? [{ id: itemId, label: wardrobeItemLabel(item), category: item.category }] : [];
      });
      return Response.json({
        engineVersion: ENGINE_VERSION,
        option: {
          id: recommendationId,
          summary: chosen.summary,
          rationale: chosen.rationale,
          status: "suggested",
          optionIndex: swapTargetResult.data?.option_index ?? 0,
          wardrobeItems: labelled(swappedItemIds),
        },
        // What she may ask Curated to remember about the pieces she set aside.
        remember: {
          removed: labelled(removedItemIds),
          pairedWith: labelled(keptItemIds.filter((itemId) => classifyWardrobeRole(byId.get(itemId)!) !== "fragrance")),
          dayKind,
        },
      }, { headers: { "Cache-Control": "no-store" } });
    }

    const setId = randomUUID();
    const rows = options.map((option, optionIndex) => ({
      id: randomUUID(),
      user_id: userId,
      daily_event_id: event.id,
      recommendation_set_id: setId,
      option_index: optionIndex,
      engine_version: ENGINE_VERSION,
      preference_snapshot: {
        schemaVersion: featureStyleProfile.schemaVersion,
        preferenceVersionIds: featureStyleProfile.preferenceVersionIds,
      },
      summary: option.summary,
      rationale: option.rationale,
      status: "suggested",
    }));
    const { data: savedRows, error: saveError } = await supabase
      .from("outfit_recommendations")
      .insert(rows)
      .select("id,summary,rationale,status,option_index");
    if (saveError) throw saveError;

    const recommendationItems = options.flatMap((option, optionIndex) =>
      [...new Set(option.wardrobeItemIds)].map((clothingItemId, position) => ({
        recommendation_id: rows[optionIndex].id,
        clothing_item_id: clothingItemId,
        position,
      })),
    );
    const { error: itemSaveError } = await supabase.from("recommendation_items").insert(recommendationItems);
    if (itemSaveError) {
      await supabase.from("outfit_recommendations").delete().eq("recommendation_set_id", setId).eq("user_id", userId);
      throw itemSaveError;
    }
    const diagnostic = buildRecommendationDiagnostic({
      userId,
      dailyEventId: event.id,
      recommendationSetId: setId,
      engineVersion: ENGINE_VERSION,
      featureFlags: RECOMMENDATION_DIAGNOSTICS_FEATURE_FLAGS,
      result: governed,
      itemLabels,
    });
    await persistRecommendationDiagnostic(supabase, diagnostic).catch((diagnosticError) => {
      console.warn("Recommendation diagnostic could not be persisted.", {
        traceId: diagnostic.traceId,
        message: diagnosticError instanceof Error ? diagnosticError.message : "unknown",
      });
    });

    const now = new Date().toISOString();
    const recommendedCounts = new Map<string, number>();
    recommendationItems.forEach(({ clothing_item_id }) => recommendedCounts.set(clothing_item_id, (recommendedCounts.get(clothing_item_id) ?? 0) + 1));
    await Promise.all([...recommendedCounts].map(([itemId, addedCount]) => {
      const item = closet.find((candidate) => candidate.id === itemId);
      return supabase.from("clothing_items").update({
        last_recommended_at: now,
        recommendation_count: (item?.recommendation_count ?? 0) + addedCount,
        updated_at: now,
      }).eq("id", itemId).eq("user_id", userId);
    }));

    const closetById = new Map(closet.map((item) => [item.id, item]));
    const savedByIndex = new Map((savedRows ?? []).map((row) => [row.option_index, row]));
    return Response.json({
      engineVersion: ENGINE_VERSION,
      recommendationSetId: setId,
      confidence: governed.confidence,
      unknowns: governed.context.unknowns,
      options: options.map((option, optionIndex) => {
        const saved = savedByIndex.get(optionIndex)!;
        return {
          id: saved.id,
          summary: saved.summary,
          rationale: saved.rationale,
          status: saved.status,
          optionIndex,
          wardrobeItems: [...new Set(option.wardrobeItemIds)].map((itemId) => {
            const item = closetById.get(itemId)!;
            return {
              id: itemId,
              label: wardrobeItemLabel(item),
              category: item.category,
            };
          }),
        };
      }),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AuthenticationRequiredError) {
      return Response.json({
        error: "Your session has expired. Sign in again, then ask Curated to reconsider this event.",
        code: "authentication_required",
      }, { status: 401 });
    }
    if (error instanceof RateLimitError) return rateLimitResponse(error);
    console.error("Recommendation unavailable.", error);
    return Response.json({ error: "Your wardrobe recommendation is unavailable right now." }, { status: 503 });
  }
}
