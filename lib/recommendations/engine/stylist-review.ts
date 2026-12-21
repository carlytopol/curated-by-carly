import { wardrobeItemLabel } from "@/lib/wardrobe/item-label";
import { classifyWardrobeTraits } from "./item-taxonomy";
import { itemSeasons } from "./climate";
import type { ContextEvidence, EngineWardrobeItem, GovernedOutfit } from "./types";

/**
 * Stylist Review: whole-look judgment over outfits that already passed every
 * hard rule.
 *
 * The rules guarantee safety and practicality (warmth, walkability, venue,
 * corrections). They cannot judge whether a blush sweater suits a red bag, or
 * whether a dressy coat belongs over travel denim. That judgment is delegated
 * to a model, bounded so that it can only *choose and explain* — never add,
 * swap or invent a garment. Any failure falls back to the rule-ranked edit.
 */

export const STYLIST_REVIEW_VERSION = "stylist-review.v1" as const;

export type StylistClientProfile = {
  proportions?: string | null;
  fitNotes?: string | null;
  styleNotes?: string | null;
  /** Compact "question: answer" lines from the Personal Style Survey. */
  surveyLines?: string[];
};

export type StylistPick = { key: string; title: string; rationale: string };
export type StylistDecision = { dayReading: string; picks: StylistPick[] };

export type StylistModelCall = (request: { instructions: string; input: string; schema: object }) => Promise<string>;

type CandidateDescription = { key: string; outfit: GovernedOutfit };

function itemsOf(outfit: GovernedOutfit) {
  const { composition } = outfit;
  const foundation = composition.foundation.kind === "dress-or-jumpsuit"
    ? [composition.foundation.onePiece]
    : [composition.foundation.top, composition.foundation.bottom];
  return [
    ...foundation,
    ...(composition.outerLayer ? [composition.outerLayer] : []),
    composition.shoes,
    ...(composition.bag ? [composition.bag] : []),
    ...composition.jewelry,
  ];
}

function describeItem(item: EngineWardrobeItem) {
  const traits = classifyWardrobeTraits(item);
  const facts = [
    `role: ${traits.role === "layer" ? "coat/jacket" : traits.role}`,
    `piece: ${wardrobeItemLabel(item)}`,
    item.color ? `color: ${item.color}` : null,
    traits.materials.length ? `material: ${traits.materials.join("/")}` : null,
    traits.formality != null ? `dressiness ${traits.formality}/5` : null,
    traits.warmth != null ? `warmth ${traits.warmth}/5` : null,
    traits.pattern === "statement" ? "statement pattern/detail" : null,
    itemSeasons(item).length ? `seasons: ${itemSeasons(item).join(", ")}` : null,
  ].filter(Boolean);
  return facts.join("; ");
}

function describeDay(context: ContextEvidence) {
  const matrix = context.constraintMatrix;
  const posture = context.dressingPosture;
  const lines = [
    `Event: ${context.agendaItem.title}`,
    context.agendaItem.startTime ? `Starts: ${context.agendaItem.startTime}` : null,
    context.venue.value ? `Location: ${context.venue.value}` : null,
    context.userNotes.value ? `Client's notes: ${context.userNotes.value}` : null,
    context.intention.value ? `How she wants to feel: ${context.intention.value}` : null,
    context.statedDressCode.value ? `Dress code: ${context.statedDressCode.value} (${context.statedDressCode.provenance})` : null,
    matrix.travelDay ? "Travel day: airport/terminal walking, security, luggage, a long seat." : null,
    matrix.coldSeverity && matrix.coldSeverity !== "none"
      ? `Temperature: ${matrix.coldSeverity}${matrix.coldSource === "season-assumption" ? " (assumed from the date; no forecast)" : ""}.`
      : null,
    context.weather.low.value != null || context.weather.high.value != null
      ? `Forecast: low ${context.weather.low.value ?? "?"}°F, high ${context.weather.high.value ?? "?"}°F, rain ${context.weather.precipitationChance.value ?? "?"}%.`
      : null,
    matrix.heatSeverity !== "none" ? `Heat: ${matrix.heatSeverity}.` : null,
    `Day's dressiness range: ${posture.formalityFloor}–${posture.formalityCeiling} of 5 (aim ${posture.formalityTarget}).`,
  ];
  return lines.filter(Boolean).join("\n");
}

/** A short read of the whole closet, so taste is inferred from what she owns. */
export function describeCloset(wardrobe: EngineWardrobeItem[]) {
  const count = (values: string[]) => {
    const map = new Map<string, number>();
    values.forEach((value) => map.set(value, (map.get(value) ?? 0) + 1));
    return [...map].sort((a, b) => b[1] - a[1]);
  };
  const designers = count(wardrobe.map((item) => item.designer?.trim()).filter((value): value is string => Boolean(value)))
    .slice(0, 15).map(([name, n]) => `${name} (${n})`);
  const categories = count(wardrobe.map((item) => item.category ?? "Other")).map(([name, n]) => `${name} ${n}`);
  const colors = count(wardrobe.map((item) => (item.color ?? "").toLowerCase().split(/[ ,/]+/)[0]).filter(Boolean))
    .slice(0, 12).map(([name, n]) => `${name} ${n}`);
  return [
    `Closet size: ${wardrobe.length} pieces.`,
    `By category: ${categories.join(", ")}.`,
    `Most-owned designers: ${designers.join(", ")}.`,
    `Dominant colors: ${colors.join(", ")}.`,
  ].join("\n");
}

const INSTRUCTIONS = [
  "You are the private stylist at Curated, a personal style house. You choose looks for one client from her own wardrobe.",
  "Every candidate below has already passed the practical rules (weather, walking, venue, her corrections). Your job is taste: judge each COMPLETE look as one composition.",
  "Judge, in order: (1) one dressiness register — every piece, including the coat, shoes and bag, belongs to the same level of dressiness and to the occasion; a dressy coat over travel denim is wrong; (2) color — a coherent palette with intentional contrast; no clashing hues (e.g. blush pink against a red bag, cool lavender against warm orange), at most one strong accent color, respect colors she avoids; (3) fabric and weight — textures and weights belong together for the temperature (a heavy cable knit with a thin summer trouser is wrong; a warm knit with sturdy denim and leather boots is right); (4) context — the day she described, practicality honestly considered; (5) her proportions and stated style.",
  "Travel days: outerwear should be relaxed and practical (quilted jacket, puffer, parka, casual jacket); a tailored city coat reads too dressy for an airport. Cold days: boots or substantial closed shoes over delicate flats.",
  "Use her closet and Profile to infer her taste; dress her as her best self, not generically.",
  "Return the requested number of distinct looks, plus up to two reserves, ranked best first (picks must not share a top, bottom or dress), offering her real variety in color and mood. She expects a full set of choices: leave a look out only when it has a concrete flaw you could name (a clash, a dressiness mismatch, the wrong weight for the day), and never reject a sound look merely because another is slightly better.",
  "For each pick write a title of at most 6 words and a rationale of one or two sentences naming the specific color, fabric and dressiness logic. Describe only what is actually in the look; never claim a color echo or detail that is not there. Speak directly to her as \"you\" (never \"she\" or \"her\" or \"the client\"). Voice: calm, warm, specific, discreet; no hype, no exclamation marks, no mention of AI, scores, or rules.",
  "dayReading: one sentence on how you read the day (e.g. 'A cold travel day with errands after — warm, relaxed and put together.'). If the temperature was assumed, say so plainly.",
].join(" ");

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    dayReading: { type: "string", maxLength: 240 },
    picks: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          key: { type: "string" },
          title: { type: "string", maxLength: 60 },
          rationale: { type: "string", maxLength: 420 },
        },
        required: ["key", "title", "rationale"],
      },
    },
  },
  required: ["dayReading", "picks"],
} as const;

export function buildStylistRequest(input: {
  pool: GovernedOutfit[];
  context: ContextEvidence;
  profile: StylistClientProfile;
  closetDigest: string;
  optionCount: number;
  /** Her own request for this choice, e.g. which piece she asked to replace. */
  request?: string;
}) {
  const candidates: CandidateDescription[] = input.pool.map((outfit, index) => ({ key: `L${index + 1}`, outfit }));
  const profileLines = [
    input.profile.proportions ? `Proportions: ${input.profile.proportions}` : null,
    input.profile.fitNotes ? `Fit notes: ${input.profile.fitNotes}` : null,
    input.profile.styleNotes ? `Style notes: ${input.profile.styleNotes}` : null,
    ...(input.profile.surveyLines ?? []),
  ].filter(Boolean);
  const text = [
    "THE DAY",
    describeDay(input.context),
    "",
    "THE CLIENT",
    profileLines.length ? profileLines.join("\n") : "No Profile details supplied.",
    "",
    "HER CLOSET",
    input.closetDigest,
    "",
    ...(input.request ? ["HER REQUEST", input.request, ""] : []),
    `CANDIDATE LOOKS (choose up to ${input.optionCount})`,
    ...candidates.map(({ key, outfit }) => `${key}:\n${itemsOf(outfit).map((item) => `  - ${describeItem(item)}`).join("\n")}`),
  ].join("\n");
  return { candidates, request: { instructions: INSTRUCTIONS, input: text, schema: SCHEMA } };
}

/**
 * Validates the model's choice against the pool. Unknown keys, repeated keys and
 * looks that reuse a main garment are dropped. Returns null when nothing usable
 * remains, so the caller keeps the rule-ranked edit.
 */
function mainGarmentIds(outfit: GovernedOutfit) {
  const { foundation } = outfit.composition;
  return foundation.kind === "dress-or-jumpsuit" ? [foundation.onePiece.id] : [foundation.top.id, foundation.bottom.id];
}

/**
 * The rule-ranked looks needed to bring the stylist's choice up to `wanted`,
 * each sharing no top, bottom or dress with a look already chosen.
 */
export function completeOptionSet(chosen: GovernedOutfit[], pool: GovernedOutfit[], wanted: number) {
  const used = new Set(chosen.flatMap(mainGarmentIds));
  const extra: GovernedOutfit[] = [];
  for (const outfit of pool) {
    if (chosen.length + extra.length >= wanted) break;
    if (chosen.includes(outfit)) continue;
    const main = mainGarmentIds(outfit);
    if (main.some((id) => used.has(id))) continue;
    main.forEach((id) => used.add(id));
    extra.push(outfit);
  }
  return extra;
}

export function acceptStylistDecision(
  raw: string,
  candidates: CandidateDescription[],
  optionCount: number,
): { dayReading: string; chosen: Array<StylistPick & { outfit: GovernedOutfit }> } | null {
  let parsed: StylistDecision;
  try {
    parsed = JSON.parse(raw) as StylistDecision;
  } catch {
    return null;
  }
  if (!parsed || !Array.isArray(parsed.picks)) return null;
  const byKey = new Map(candidates.map((candidate) => [candidate.key, candidate.outfit]));
  const usedMain = new Set<string>();
  const chosen: Array<StylistPick & { outfit: GovernedOutfit }> = [];
  for (const pick of parsed.picks) {
    const outfit = byKey.get(pick?.key);
    if (!outfit || typeof pick.rationale !== "string" || !pick.rationale.trim()) continue;
    const { foundation } = outfit.composition;
    const main = foundation.kind === "dress-or-jumpsuit" ? [foundation.onePiece.id] : [foundation.top.id, foundation.bottom.id];
    if (main.some((id) => usedMain.has(id))) continue;
    main.forEach((id) => usedMain.add(id));
    chosen.push({ key: pick.key, title: (pick.title ?? "").trim(), rationale: pick.rationale.trim(), outfit });
    if (chosen.length >= optionCount) break;
  }
  if (!chosen.length) return null;
  return { dayReading: typeof parsed.dayReading === "string" ? parsed.dayReading.trim() : "", chosen };
}

export async function reviewWithStylist(input: {
  pool: GovernedOutfit[];
  context: ContextEvidence;
  profile: StylistClientProfile;
  closetDigest: string;
  optionCount: number;
  request?: string;
  call: StylistModelCall;
}) {
  if (input.pool.length < 2) return null;
  const { candidates, request } = buildStylistRequest(input);
  const raw = await input.call(request);
  return acceptStylistDecision(raw, candidates, input.optionCount);
}

/** The client-facing explanation: the pieces, the stylist's reasoning, and any assumption. */
export function stylistRationale(outfit: GovernedOutfit, pick: StylistPick, context: ContextEvidence) {
  const labels = itemsOf(outfit).map((item) => wardrobeItemLabel(item));
  const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
  const assumed = context.constraintMatrix.coldSource === "season-assumption"
    ? " No forecast was available, so I dressed you for a cold winter day."
    : "";
  return `Wear ${list}. ${pick.rationale}${assumed}`;
}
