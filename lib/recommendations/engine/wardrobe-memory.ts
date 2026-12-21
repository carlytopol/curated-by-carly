import type { ContextEvidence } from "./types";

/**
 * Remembered piece-level corrections ("Not this piece").
 *
 * - "never": the client asked Curated to stop suggesting the piece.
 * - "occasion": not for days of this kind (travel days, work days, …).
 *
 * Pair corrections ("not with the cream jeans") live with the existing
 * incompatible-pair preferences. Every memory is owner-only, visible on the
 * Profile and reversible.
 */

export type WardrobeItemMemory = {
  clothingItemId: string;
  scope: "never" | "occasion";
  occasionKey: string;
};

export type DayKind = { key: string; label: string };

const ARCHETYPE_LABELS: Record<string, string> = {
  active: "active days",
  "everyday-casual-social": "relaxed everyday days",
  formal: "formal occasions",
  professional: "work days",
  "special-social": "dressy social occasions",
};

/** The kind of day a correction applies to, in words the client would use. */
export function dayKindFor(context: ContextEvidence): DayKind {
  if (context.constraintMatrix.travelDay) return { key: "travel", label: "travel days" };
  const archetype = context.dressingPosture.archetype;
  const label = ARCHETYPE_LABELS[archetype];
  return label ? { key: archetype, label } : { key: "neutral", label: "days like this" };
}

/** Item ids the client asked Curated not to offer for this day. */
export function excludedByMemory(memories: WardrobeItemMemory[], day: DayKind) {
  return new Set(
    memories
      .filter((memory) => memory.scope === "never" || (memory.scope === "occasion" && memory.occasionKey === day.key))
      .map((memory) => memory.clothingItemId),
  );
}

/** Postgres "undefined table" (42P01) or PostgREST "not in schema cache". */
export function isMissingTableError(error: { code?: string | null } | null | undefined) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}
