import { wardrobeItemLabel } from "@/lib/wardrobe/item-label";
import { containsIncompatiblePair, type IncompatibleWardrobePair } from "../pair-preferences";
import {
  auditItemEligibility,
  buildEventPolicy,
  validateOutfitAgainstEventPolicy,
} from "./event-policy";
import {
  classifyWardrobeRole,
  classifyWardrobeTraits as traits,
  type NormalizedWardrobeRole as Role,
} from "./item-taxonomy";
import {
  assessPersonalStyle,
  buildWardrobeEvidenceSummary,
  interpretPersonalStyle,
  itemStyleEligibility,
  resolveStyleProfile,
  type PersonalStylingBrief,
  type StyleProfileSnapshot,
  type WardrobeEvidenceInput,
} from "./style-profile";
import type {
  ContextEvidence,
  CompleteOutfit,
  CandidateDecisionTrace,
  EngineWardrobeItem,
  GovernedOutfit,
  GovernedRecommendationResult,
  OutfitAssessment,
  OutfitFactor,
} from "./types";
import { postureItemPriority } from "./dressing-posture";
import { coldAtLeast, withoutPlaceNames } from "./climate";
import { preferFreshMainItems } from "../rotation";

const WEIGHTS: Record<OutfitFactor, number> = {
  occasion: 18, weather: 15, comfort: 14, cohesion: 13, completeness: 13,
  intent: 12, fit: 10, color: 7, polish: 12, rotation: 15, utility: 3,
};

function hasAuthoritativeUserExclusion(item: EngineWardrobeItem) {
  if (!item.analysis_metadata || typeof item.analysis_metadata !== "object") return false;
  const metadata = item.analysis_metadata as Record<string, unknown>;
  const correction = metadata.userCorrection ?? metadata.user_correction;
  if (!correction || typeof correction !== "object") return false;
  const value = correction as Record<string, unknown>;
  return value.excludeFromRecommendations === true ||
    value.exclude_from_recommendations === true ||
    value.eligible === false;
}

export { classifyWardrobeRole } from "./item-taxonomy";

function targetFormality(context: ContextEvidence) {
  return context.dressingPosture.formalityTarget;
}

function effectiveHeat(context: ContextEvidence) {
  return Math.max(
    context.weather.temperature.value ?? -Infinity,
    context.weather.feelsLike.value ?? -Infinity,
    context.weather.high.value ?? -Infinity,
  );
}

function usesPantsFoundation(outfit: CompleteOutfit) {
  if (outfit.foundation.kind === "dress-or-jumpsuit") return false;
  const bottom = traits(outfit.foundation.bottom);
  return /\b(pants?|trousers?|jeans?|leggings?|capris?|culottes?)\b/.test(bottom.text);
}

function usesTankFoundation(outfit: CompleteOutfit) {
  if (outfit.foundation.kind === "dress-or-jumpsuit") return false;
  return /\b(tanks?|camisoles?|shell tanks?)\b/.test(traits(outfit.foundation.top).text);
}

function usesRecentlyRecommendedMain(outfit: CompleteOutfit, now = new Date()) {
  const main = outfit.foundation.kind === "dress-or-jumpsuit"
    ? [outfit.foundation.onePiece]
    : [outfit.foundation.top, outfit.foundation.bottom];
  const cutoff = now.getTime() - 5 * 24 * 60 * 60 * 1000;
  return main.some((item) => {
    const timestamp = item.lastRecommendedAt ?? item.last_recommended_at;
    if (!timestamp) return false;
    const value = new Date(timestamp).getTime();
    return Number.isFinite(value) && value >= cutoff;
  });
}

function hardReject(items: EngineWardrobeItem[], context: ContextEvidence, pairs: IncompatibleWardrobePair[]) {
  const reasons: string[] = [];
  const itemTraits = items.map(traits);
  const roles = itemTraits.map((value) => value.role);
  const topCount = roles.filter((value) => value === "top").length;
  const bottomCount = roles.filter((value) => value === "bottom").length;
  const onePieceCount = roles.filter((value) => value === "one-piece").length;
  const validFoundation =
    (onePieceCount === 1 && topCount === 0 && bottomCount === 0) ||
    (onePieceCount === 0 && topCount === 1 && bottomCount === 1);
  if (!validFoundation) reasons.push("invalid-foundation-structure");
  if (!roles.includes("shoes")) reasons.push("missing-shoes");
  if (containsIncompatiblePair(items.map((item) => item.id), pairs)) reasons.push("user-incompatible-pair");
  if (new Set(items.map((item) => item.id)).size !== items.length) reasons.push("duplicate-item");
  if (context.bagAllowed.value === false && roles.includes("bag")) reasons.push("bag-not-allowed");
  if (context.pocketsRequired.value === true) {
    const foundation = itemTraits.filter((value) => ["top", "bottom", "one-piece"].includes(value.role));
    if (!foundation.some((value) => value.pockets === true)) {
      reasons.push("pockets-required");
    }
  }
  const heat = effectiveHeat(context);
  const matrix = context.constraintMatrix;
  if (Number.isFinite(heat) && heat >= 82 && itemTraits.some((value) => (value.warmth ?? 0) >= 4)) reasons.push("too-warm");
  if (matrix.heatSeverity === "extreme" && itemTraits.some((value) => value.longSleeve)) reasons.push("extreme-heat-long-sleeve");
  if (matrix.heatSeverity === "extreme" && itemTraits.some((value) => value.suedeFootwear || value.boots)) reasons.push("extreme-heat-footwear");
  if (matrix.heatSeverity === "extreme" && itemTraits.some((value) => value.fauxLeatherGarment)) reasons.push("extreme-heat-nonbreathable-garment");
  const coldDay = (Number.isFinite(heat) && heat <= 45) || coldAtLeast(matrix.coldSeverity, "cold");
  if (coldDay && itemTraits.some((value) => !["fragrance", "bag", "accessory"].includes(value.role) && value.warmth === 1)) reasons.push("too-cold");
  if ((context.weather.precipitationChance.value ?? 0) >= 55 && itemTraits.some((value) => /\b(suede|satin|silk|open toe)\b/.test(value.text))) reasons.push("rain-sensitive");
  if (context.walking.value === "high" && itemTraits.some((value) => value.role === "shoes" && (value.walkability ?? 3) <= 1)) reasons.push("not-walkable");
  const scenario = `${context.agendaItem.title} ${context.venue.value ?? ""} ${context.userNotes.value ?? ""}`.toLowerCase();
  const stadium = /\b(stadium|ballpark|truist park|arena concert)\b/.test(scenario);
  if (stadium && itemTraits.some((value) =>
    value.role === "shoes" &&
    /\b(stilettos?|pumps?|court shoes?|high heels?|kitten heels?|metallic strappy|t-strap|delicate|formal shoes?)\b/.test(value.text)
  )) reasons.push("stadium-footwear");
  if (stadium && itemTraits.some((value) =>
    ["top", "bottom", "one-piece"].includes(value.role) &&
    /\b(formal satin|evening satin|ball gown|cocktail dress)\b/.test(value.text)
  )) reasons.push("stadium-formality");
  if (stadium && matrix.heatSeverity === "extreme" && itemTraits.some((value) =>
    value.role === "shoes" && (value.boots || value.suedeFootwear)
  )) reasons.push("hot-stadium-footwear");
  const foundation = itemTraits.filter((value) => ["top", "bottom", "one-piece"].includes(value.role));
  if (foundation.filter((value) => value.blueDenim).length > 1) reasons.push("double-blue-denim");
  if (foundation.filter((value) => value.pattern === "statement").length > 1) reasons.push("competing-statements");
  const visibleStyleElements = itemTraits.filter((value) =>
    ["top", "bottom", "one-piece", "shoes", "bag", "layer"].includes(value.role)
  );
  if (visibleStyleElements.filter((value) => value.pattern === "statement").length > 1) {
    reasons.push("competing-statement-elements");
  }
  const formalities = foundation.map((value) => value.formality).filter((value): value is number => value != null);
  if (formalities.length > 1 && Math.max(...formalities) - Math.min(...formalities) >= 2) reasons.push("formality-conflict");
  const target = targetFormality(context);
  if (target != null && formalities.some((value) => Math.abs(value - target) >= 3)) reasons.push("occasion-mismatch");
  if (formalities.some((value) => value > context.dressingPosture.formalityCeiling)) {
    reasons.push("above-formality-ceiling");
  }
  if (formalities.some((value) => value < context.dressingPosture.formalityFloor)) {
    reasons.push("below-formality-floor");
  }
  if (context.dressingPosture.formalityFloor >= 3 && formalities.length < foundation.length) {
    reasons.push("unverified-formality-floor");
  }
  const allText = foundation.map((value) => value.text).join(" ");
  const waterOccasion = /\b(beach|pool|swim|cabana)\b/i.test(withoutPlaceNames(`${context.agendaItem.title} ${context.userNotes.value || ""}`));
  if (!waterOccasion && /\b(cover.?up|swim cover|bathing|kaftan)\b/.test(allText)) reasons.push("swim-only-item");
  const hardCodes = new Set(matrix.hard.map((entry) => entry.code));
  const shoe = itemTraits.find((value) => value.role === "shoes");
  if (hardCodes.has("user-no-jeans") && itemTraits.some((value) => value.jeans)) reasons.push("user-no-jeans");
  if (hardCodes.has("user-no-long-sleeves") && itemTraits.some((value) => value.longSleeve)) reasons.push("user-no-long-sleeves");
  if (hardCodes.has("user-no-slides") && itemTraits.some((value) => /\bslide\b/.test(value.text))) reasons.push("user-no-slides");
  if (hardCodes.has("user-no-boots") && itemTraits.some((value) => value.boots)) reasons.push("user-no-boots");
  if (hardCodes.has("user-requires-heels") && (!shoe || !shoe.heel)) reasons.push("user-required-heels");
  const requestedPolish = matrix.requestedPolish;
  if ((requestedPolish === "polished" || requestedPolish === "polished-casual") && shoe?.casualSlides) {
    reasons.push("insufficient-whole-outfit-polish");
  }
  const strongSoftViolations = [
    matrix.heatSeverity === "extreme" && itemTraits.some((value) => value.jeans),
    (requestedPolish === "polished" || requestedPolish === "polished-casual") && (shoe?.polish ?? 3) < 3,
  ].filter(Boolean).length;
  if (strongSoftViolations >= 2) reasons.push("contextual-stylist-veto");
  return reasons;
}

/**
 * Final Editorial Validation is deliberately a veto, not a scoring adjustment.
 * No attractive supporting piece can compensate for an invalid foundation.
 */
function assembleAndValidateStructure(
  outfit: CompleteOutfit,
  context: ContextEvidence,
  pairs: IncompatibleWardrobePair[],
) {
  const foundationItems = outfit.foundation.kind === "dress-or-jumpsuit"
    ? [outfit.foundation.onePiece]
    : [outfit.foundation.top, outfit.foundation.bottom];
  const items = [
    ...foundationItems,
    outfit.shoes,
    ...(outfit.bag ? [outfit.bag] : []),
    ...(outfit.outerLayer ? [outfit.outerLayer] : []),
    ...outfit.jewelry,
    ...(outfit.fragrance ? [outfit.fragrance] : []),
  ];
  return { items, rejectionReasons: hardReject(items, context, pairs) };
}

function editorialStyleValidate(
  personalStyle: ReturnType<typeof assessPersonalStyle>,
  stylingBrief: PersonalStylingBrief,
) {
  const rejectionReasons = [...personalStyle.rejectionReasons];
  if (!stylingBrief.neutral && personalStyle.cohesionScore != null && personalStyle.cohesionScore < 40) {
    rejectionReasons.push("editorial-style-cohesion");
  }
  if (
    !stylingBrief.neutral &&
    stylingBrief.desiredPolish !== "neutral" &&
    personalStyle.personalPolishScore != null &&
    personalStyle.personalPolishScore < 35
  ) {
    rejectionReasons.push("editorial-personal-polish");
  }
  return { briefVersion: stylingBrief.schemaVersion, rejectionReasons };
}

function templateForRoles(roles: Role[]) {
  const tops = roles.filter((value) => value === "top").length;
  const bottoms = roles.filter((value) => value === "bottom").length;
  const onePieces = roles.filter((value) => value === "one-piece").length;
  if (onePieces === 1 && tops === 0 && bottoms === 0) return "dress-or-jumpsuit" as const;
  if (onePieces === 0 && tops === 1 && bottoms === 1) return "separates" as const;
  return "invalid" as const;
}

export function traceOutfitValidation(
  items: EngineWardrobeItem[],
  context: ContextEvidence,
  pairs: IncompatibleWardrobePair[] = [],
): CandidateDecisionTrace {
  const normalizedRoles = items.map((item) => ({
    itemId: item.id,
    label: wardrobeItemLabel(item),
    role: classifyWardrobeRole(item),
  }));
  const roles = normalizedRoles.map((entry) => entry.role as Role);
  const rejectionReasons = hardReject(items, context, pairs);
  const structural = templateForRoles(roles);
  const hardRules = [
    {
      rule: "valid-foundation-template",
      passed: structural !== "invalid",
      detail: structural === "invalid" ? "Foundation is not exactly DRESS/JUMPSUIT or TOP + BOTTOM." : structural,
    },
    {
      rule: "context-constraint-matrix",
      passed: !rejectionReasons.some((reason) => [
        "extreme-heat-long-sleeve", "extreme-heat-footwear", "hot-stadium-footwear",
        "extreme-heat-nonbreathable-garment",
        "user-no-jeans", "user-no-long-sleeves", "user-no-slides", "user-no-boots",
      ].includes(reason)),
      detail: `Heat ${context.constraintMatrix.heatSeverity}; ${context.constraintMatrix.hard.length} hard and ${context.constraintMatrix.strongSoft.length} strong-soft constraint(s).`,
    },
    {
      rule: "contextual-stylist-review",
      passed: !rejectionReasons.includes("contextual-stylist-veto") && !rejectionReasons.includes("insufficient-whole-outfit-polish"),
      detail: rejectionReasons.includes("contextual-stylist-veto") || rejectionReasons.includes("insufficient-whole-outfit-polish")
        ? "An experienced personal stylist would not confidently send this complete look to the exact event."
        : "The complete look meets the requested context and polish.",
    },
    {
      rule: "single-role-assignments",
      passed: !rejectionReasons.includes("invalid-foundation-structure"),
      detail: rejectionReasons.includes("invalid-foundation-structure") ? "Duplicate or conflicting primary roles." : "Primary roles are exact.",
    },
    {
      rule: "footwear-required",
      passed: roles.filter((role) => role === "shoes").length === 1,
      detail: `Found ${roles.filter((role) => role === "shoes").length} footwear item(s).`,
    },
    {
      rule: "verified-pockets",
      passed: !rejectionReasons.includes("pockets-required"),
      detail: rejectionReasons.includes("pockets-required") ? "Pocket status is absent or explicitly false." : "Pocket requirement satisfied or not required.",
    },
    {
      rule: "stadium-footwear",
      passed: !rejectionReasons.includes("stadium-footwear") && !rejectionReasons.includes("not-walkable"),
      detail: rejectionReasons.includes("stadium-footwear") || rejectionReasons.includes("not-walkable") ? "Footwear is not stadium/walking eligible." : "Footwear is context eligible.",
    },
  ];
  return {
    candidateItemIds: items.map((item) => item.id),
    normalizedRoles,
    selectedTemplate: structural,
    hardRules,
    finalScore: null,
    approved: rejectionReasons.length === 0,
    rejectionReasons,
  };
}

function average(values: Array<number | null | undefined>) {
  const known = values.filter((value): value is number => value != null && Number.isFinite(value));
  return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : null;
}

function assess(items: EngineWardrobeItem[], context: ContextEvidence, pairs: IncompatibleWardrobePair[]): OutfitAssessment {
  const rejectionReasons = hardReject(items, context, pairs);
  const values = items.map(traits);
  const target = targetFormality(context);
  const foundation = values.filter((value) => ["top", "bottom", "one-piece"].includes(value.role));
  const formalityAverage = average(foundation.map((value) => value.formality));
  const heat = effectiveHeat(context);
  const coldDayScoring = coldAtLeast(context.constraintMatrix.coldSeverity, "cold");
  // On a cold day an unrated shoe is assumed light (2), so boots outrank
  // ballet flats instead of the flats simply not being counted.
  const warmthAverage = average(values
    .filter((value) => !["fragrance", "bag", "accessory"].includes(value.role))
    .map((value) => coldDayScoring && value.role === "shoes" && value.warmth == null ? 2 : value.warmth));
  const shoe = values.find((value) => value.role === "shoes");
  const factorScores: OutfitAssessment["factorScores"] = {
    occasion: target != null && formalityAverage != null ? Math.max(0, 100 - Math.abs(target - formalityAverage) * 28) : null,
    weather: warmthAverage != null && coldAtLeast(context.constraintMatrix.coldSeverity, "cold")
      ? Math.min(100, warmthAverage * 22)
      : Number.isFinite(heat) && warmthAverage != null
        ? heat >= 82 ? Math.max(0, 110 - warmthAverage * 24) : heat <= 45 ? Math.min(100, warmthAverage * 22) : 85
        : null,
    comfort: context.walking.value ? (shoe?.walkability != null ? shoe.walkability * 20 : 55) : null,
    cohesion: rejectionReasons.some((reason) => ["formality-conflict", "competing-statements", "competing-statement-elements", "double-blue-denim"].includes(reason)) ? 0 : 88,
    completeness: rejectionReasons.some((reason) => reason.startsWith("missing") || reason === "invalid-foundation-structure") ? 0 : 100,
    intent: context.intention.value ? 82 : null,
    fit: null,
    color: values.filter((value) => ["top", "bottom", "one-piece", "shoes", "bag", "layer"].includes(value.role) && value.pattern === "statement").length <= 1 ? 82 : 20,
    polish: shoe?.polish != null
      ? Math.min(100, shoe.polish * 20 + (rejectionReasons.includes("formality-conflict") ? 0 : 10))
      : null,
    rotation: average(items.filter((item) => ["top", "bottom", "one-piece"].includes(classifyWardrobeRole(item))).map((item) => Math.min(100, Math.max(0, (item.rotationScore ?? 50))))),
    utility: context.pocketsRequired.value ? (values.some((value) => value.pockets) ? 100 : 0) : 80,
  };
  const known = Object.entries(factorScores).filter((entry): entry is [OutfitFactor, number] => entry[1] != null);
  const knownWeight = known.reduce((sum, [factor]) => sum + WEIGHTS[factor], 0);
  const score = knownWeight
    ? Math.round(known.reduce((sum, [factor, value]) => sum + value * WEIGHTS[factor], 0) / knownWeight)
    : 0;
  const sparseFoundation = foundation.some((value) => value.formality == null || value.warmth == null);
  const confidence = sparseFoundation
    ? "low"
    : knownWeight >= 80 && context.unknowns.length <= 1
      ? "high"
      : knownWeight >= 55 ? "medium" : "low";
  return {
    valid: rejectionReasons.length === 0,
    score,
    confidence,
    factorScores,
    rejectionReasons,
    reasonCodes: known.sort((a, b) => WEIGHTS[b[0]] - WEIGHTS[a[0]]).slice(0, 4).map(([factor]) => factor),
  };
}

function compatibleSupports(
  candidates: EngineWardrobeItem[],
  foundation: EngineWardrobeItem[],
  context: ContextEvidence,
  pairs: IncompatibleWardrobePair[],
) {
  return candidates
    .map((item) => ({ item, assessment: assess([...foundation, item], context, pairs) }))
    .filter(({ assessment }) => !assessment.rejectionReasons.some((reason) => !["missing-shoes"].includes(reason)))
    .sort((left, right) => right.assessment.score - left.assessment.score)
    .map(({ item }) => item);
}

const POLISH_RANK = { casual: 1, "polished-casual": 2, polished: 3, formal: 4 } as const;
type PolishLabel = keyof typeof POLISH_RANK;

/** Describes the polish the chosen garments actually reach, not the one requested. */
function achievedPolish(items: EngineWardrobeItem[]): PolishLabel | null {
  const foundation = items.map(traits).filter((value) => ["top", "bottom", "one-piece"].includes(value.role));
  const known = foundation.map((value) => value.formality).filter((value): value is number => value != null);
  if (!known.length) return null;
  const average = known.reduce((sum, value) => sum + value, 0) / known.length;
  return average < 2.5 ? "casual" : average < 3.5 ? "polished-casual" : average < 4.5 ? "polished" : "formal";
}

function explanation(
  items: EngineWardrobeItem[],
  context: ContextEvidence,
  stylingBrief: PersonalStylingBrief,
) {
  const labels = items.map((item) => wardrobeItemLabel({ designer: item.designer, item_name: item.item_name, category: item.category }));
  const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
  const reasons: string[] = [];
  const heat = effectiveHeat(context);
  const cold = context.constraintMatrix.coldSeverity ?? "none";
  const layer = items.map(traits).find((value) => value.role === "layer");
  if (cold !== "none") {
    const assumed = context.constraintMatrix.coldSource === "season-assumption";
    reasons.push(`${layer ? "layers up" : "keeps you covered"} for ${assumed ? "what is likely a cold winter day (no forecast was available, so I assumed one)" : cold === "cool" ? "a cool day" : "the cold"}`);
  } else if (Number.isFinite(heat)) {
    reasons.push(heat >= 82 ? "keeps the silhouette light for the heat" : heat <= 45 ? "provides considered warmth" : "suits the forecast");
  }
  if (context.constraintMatrix.travelDay) reasons.push("stays comfortable through terminals, security and a long seat");
  else if (context.walking.value === "high") reasons.push("supports a walking-heavy day");
  if (context.bagAllowed.value === false) {
    reasons.push("leaves out a bag because the venue or your instructions do not permit one");
  }
  if (context.pocketsRequired.value === true) {
    const foundation = items.map(traits).filter((value) => ["top", "bottom", "one-piece"].includes(value.role));
    reasons.push(foundation.some((value) => value.pockets === true)
      ? "keeps essentials practical with confirmed pockets"
      : "uses the strongest available foundation, though you should confirm its pockets");
  }
  if (context.statedDressCode.value) reasons.push(`answers the ${context.statedDressCode.value} expectation`);
  // Report the polish the garments actually reach. Echoing the request back
  // let a formality-2 foundation describe itself as polished casual.
  const achieved = achievedPolish(items);
  if (achieved) {
    const requested = stylingBrief.desiredPolish;
    reasons.push(requested !== "neutral" && POLISH_RANK[achieved] < POLISH_RANK[requested]
      ? `sits closer to ${achieved.replace("-", " ")} than the ${requested.replace("-", " ")} you asked for`
      : `reads ${achieved.replace("-", " ")}`);
  }
  const because = reasons.length ? reasons.slice(0, 4).join(", ") : "balances the occasion, comfort, and wardrobe rotation";
  return `Wear ${list}. The complete look ${because}.`;
}

export function generateGovernedRecommendations(input: {
  wardrobe: EngineWardrobeItem[];
  context: ContextEvidence;
  userId?: string;
  styleProfile?: StyleProfileSnapshot;
  styleEvidence?: Omit<WardrobeEvidenceInput, "userId" | "wardrobe">;
  incompatiblePairs?: IncompatibleWardrobePair[];
  optionCount?: number;
  eventPolicyEnabled?: boolean;
  requiredItemIds?: string[];
  /** How many valid, varied outfits to return for Stylist Review (default 0). */
  candidatePoolSize?: number;
  /** Pieces present in every candidate (a swap keeps them); exempt from the pool's variety limit. */
  candidatePoolFixedItemIds?: string[];
}): GovernedRecommendationResult {
  // Resolve and interpret once per request. The resulting immutable brief is
  // carried through eligibility, whole-outfit cohesion, editorial review, and
  // explanation; Event Policy remains the higher-authority boundary.
  const styleProfile = resolveStyleProfile(input.styleProfile, input.userId);
  const wardrobeEvidence = buildWardrobeEvidenceSummary(
    input.userId && styleProfile.ownerUserId ? {
      userId: input.userId,
      wardrobe: input.wardrobe,
      ...input.styleEvidence,
    } : undefined,
    styleProfile,
  );
  const stylingBrief = interpretPersonalStyle(styleProfile, input.context, wardrobeEvidence);
  const pairs = input.incompatiblePairs ?? [];
  const eventPolicyEnabled = input.eventPolicyEnabled ?? true;
  const eventPolicy = buildEventPolicy(input.context);
  const eligibilityAudit = input.wardrobe.map((item) => {
    if ((item.availability_status ?? "available") !== "available") {
      return {
        ...auditItemEligibility(item, input.context, eventPolicy),
        eligible: false,
        rejectionReasons: ["unavailable"],
      };
    }
    if (hasAuthoritativeUserExclusion(item)) {
      return {
        ...auditItemEligibility(item, input.context, eventPolicy),
        eligible: false,
        rejectionReasons: ["authoritative-user-exclusion"],
      };
    }
    return auditItemEligibility(item, input.context, eventPolicy);
  });
  const auditById = new Map(eligibilityAudit.map((audit) => [audit.itemId, audit]));
  const eligible = input.wardrobe.filter((item) =>
    (item.availability_status ?? "available") === "available" &&
    !hasAuthoritativeUserExclusion(item) &&
    (!eventPolicyEnabled || auditById.get(item.id)?.eligible) &&
    itemStyleEligibility(item, stylingBrief).eligible
  );
  const byRole = (wanted: Role) => {
    const ranked = eligible
      .filter((item) => classifyWardrobeRole(item) === wanted)
      .sort((left, right) =>
      postureItemPriority(left, input.context.dressingPosture) -
      postureItemPriority(right, input.context.dressingPosture)
      );
    return ["top", "bottom", "one-piece"].includes(wanted)
      ? preferFreshMainItems(ranked, new Date(), 2)
      : ranked;
  };
  // Search deeply enough that rejected high-ranked pieces cannot hide a third
  // excellent direction farther into a broad wardrobe. Hard validation still
  // decides eligibility; these bounds only keep the interactive request finite.
  const MAX_ONE_PIECES = 24;
  // A Stylist Review needs a wider, genuinely varied pool to choose from.
  const widePool = (input.candidatePoolSize ?? 0) > 0;
  const MAX_TOPS = widePool ? 18 : 12;
  const MAX_BOTTOMS = widePool ? 18 : 12;
  const MAX_SHOES = 32;
  const MAX_COMPATIBLE_SHOES_PER_FOUNDATION = 8;
  // Role pools are immutable within a request. Resolve and sort them once;
  // rebuilding them inside the candidate loops made broad wardrobes slow
  // enough to exceed the client response budget.
  const onePieceCandidates = byRole("one-piece");
  // On a cold day warm pieces must reach the bounded search first; ordered by
  // formality alone, short sleeves, cropped hems and unrated boots crowded
  // out sweaters and boots. The sort is stable, so ties keep posture order.
  const coldShoeOrder = coldAtLeast(input.context.constraintMatrix.coldSeverity, "cold");
  const warmFirst = (items: EngineWardrobeItem[]) => coldShoeOrder
    ? [...items].sort((left, right) => (traits(right).warmth ?? 2) - (traits(left).warmth ?? 2))
    : items;
  const topCandidates = warmFirst(byRole("top"));
  const bottomCandidates = warmFirst(byRole("bottom"));
  const shoeCandidates = (coldShoeOrder
    ? [...byRole("shoes")].sort((left, right) => (traits(right).warmth ?? 2) - (traits(left).warmth ?? 2))
    : byRole("shoes")).slice(0, MAX_SHOES);
  const bagCandidates = byRole("bag");
  // A coat or jacket finishes any cool, cold or freezing day when one is
  // eligible. Previously the outer layer was never composed at all.
  const coldSeverity = input.context.constraintMatrix.coldSeverity ?? "none";
  // The coat is part of the look, not a weather patch. It must sit inside the
  // day's formality range, and a quiet neutral coat is preferred over a
  // statement or dressy one. On a cold day a blazer is not a coat.
  const ceiling = input.context.dressingPosture.formalityCeiling;
  const NEUTRAL_LAYER = /\b(black|navy|camel|tan|grey|gray|charcoal|ivory|cream|brown|beige|olive|khaki|chocolate)\b/;
  const layerRank = (item: EngineWardrobeItem) => {
    const value = traits(item);
    const neutral = NEUTRAL_LAYER.test(`${item.color ?? ""} ${value.text}`.toLowerCase());
    return (value.pattern === "statement" ? 2 : 0) + (neutral ? 0 : 1);
  };
  // A cardigan layers over a top on a cool day; on a cold day it is not a coat.
  const isCardigan = (item: EngineWardrobeItem) => /\bcardigans?\b/.test(traits(item).text);
  const allLayers = coldAtLeast(coldSeverity, "cool")
    ? byRole("layer").filter((item) =>
      (traits(item).formality ?? 0) <= ceiling && !(coldAtLeast(coldSeverity, "cold") && isCardigan(item)))
    : [];
  const warmLayers = allLayers.filter((item) => (traits(item).warmth ?? 0) >= 4);
  const pool = coldAtLeast(coldSeverity, "cold") && warmLayers.length ? warmLayers : allLayers;
  const bestRank = pool.length ? Math.min(...pool.map(layerRank)) : 0;
  const layerCandidates = pool.filter((item) => layerRank(item) === bestRank);
  const fragranceCandidates = byRole("fragrance");
  const requiredItems = (input.requiredItemIds ?? []).flatMap((itemId) => {
    const item = input.wardrobe.find((candidate) => candidate.id === itemId);
    return item ? [item] : [];
  });
  const requiredAccessories = requiredItems.filter((item) =>
    eligible.some((candidate) => candidate.id === item.id) && classifyWardrobeRole(item) === "accessory"
  );
  const onePieceFoundations: CompleteOutfit["foundation"][] = onePieceCandidates
    .slice(0, MAX_ONE_PIECES)
    .map((onePiece): CompleteOutfit["foundation"] => ({
      kind: "dress-or-jumpsuit", onePiece, top: null, bottom: null,
    }));
  const separateFoundations: CompleteOutfit["foundation"][] = topCandidates
    .slice(0, MAX_TOPS)
    .flatMap((top) => bottomCandidates
      .slice(0, MAX_BOTTOMS)
      .map((bottom): CompleteOutfit["foundation"] => ({
        kind: "separates", onePiece: null, top, bottom,
      })));
  // Preserve both outfit templates inside the bounded interactive search. A
  // large single category must not crowd all separates (or vice versa) out of
  // the request budget.
  const foundations = [...onePieceFoundations, ...separateFoundations];
  const candidates: GovernedOutfit[] = [];
  const diagnostics: CandidateDecisionTrace[] = [];
  let rejectedCandidateCount = 0;
  for (const foundation of foundations) {
    const foundationItems = foundation.kind === "dress-or-jumpsuit"
      ? [foundation.onePiece]
      : [foundation.top, foundation.bottom];
    // Inspect the deeper footwear pool, then fully compose only its strongest
    // compatible members for this foundation. This preserves deep retrieval
    // when early shoes fail while preventing every shoe from multiplying into
    // every bag and fragrance direction.
    const shoes = compatibleSupports(
      shoeCandidates,
      foundationItems,
      input.context,
      pairs,
    ).slice(0, MAX_COMPATIBLE_SHOES_PER_FOUNDATION);
    // Never a cardigan over a cardigan (a twinset already carries its own).
    const foundationHasCardigan = foundationItems.some(isCardigan);
    const layers = layerCandidates.length
      ? compatibleSupports(layerCandidates.filter((item) => !(foundationHasCardigan && isCardigan(item))), foundationItems, input.context, pairs).slice(0, 3)
      : [];
    if (!shoes.length) {
      // Preserve observable evidence for candidates rejected before a complete
      // outfit can be assembled. Previously this early exit made production
      // failures look like an empty, unexplained result.
      diagnostics.push(traceOutfitValidation(foundationItems, input.context, pairs));
      rejectedCandidateCount += 1;
      continue;
    }
    // A complete foundation is evaluated against every eligible shoe. The
    // previous greedy single-shoe choice caused repeated footwear and hid
    // otherwise viable alternatives.
    for (const [shoeIndex, shoe] of shoes.entries()) {
      const outerLayer = layers.length ? layers[shoeIndex % layers.length] : null;
      const base = outerLayer ? [...foundationItems, shoe, outerLayer] : [...foundationItems, shoe];
      const bagChoices: Array<EngineWardrobeItem | null> = input.context.bagAllowed.value === false
        ? [null]
        : bagCandidates.length
          ? compatibleSupports(bagCandidates, base, input.context, pairs).slice(0, 3)
          : [null];
      if (!bagChoices.length) {
        rejectedCandidateCount += 1;
        continue;
      }
      // Pair finishing pieces by rank instead of evaluating the full bag ×
      // fragrance Cartesian product. This preserves three distinct finishing
      // directions while avoiding redundant candidates that can exhaust the
      // interactive request budget in a broad wardrobe.
      for (const [bagIndex, bag] of bagChoices.entries()) {
        const withBag = bag ? [...base, bag] : base;
        const fragranceChoices: Array<EngineWardrobeItem | null> = fragranceCandidates.length
          ? compatibleSupports(fragranceCandidates, withBag, input.context, pairs).slice(0, 3)
          : [null];
        if (!fragranceChoices.length) {
          rejectedCandidateCount += 1;
          continue;
        }
        const fragrance = fragranceChoices[bagIndex % fragranceChoices.length];
        const selected = fragrance ? [...withBag, fragrance] : withBag;
      const composition: CompleteOutfit = {
        foundation,
        shoes: shoe,
        bag,
        outerLayer,
        jewelry: requiredAccessories,
        fragrance,
      };
      const editorial = assembleAndValidateStructure(composition, input.context, pairs);
      const policyReview = eventPolicyEnabled
        ? validateOutfitAgainstEventPolicy(composition, input.context, eventPolicy)
        : { valid: true, rejectionReasons: [] };
      const assessment = assess(editorial.items, input.context, pairs);
      const personalStyle = assessPersonalStyle(editorial.items, stylingBrief);
      const editorialStyle = editorialStyleValidate(personalStyle, stylingBrief);
      const rejectionReasons = [...new Set([
        ...assessment.rejectionReasons,
        ...policyReview.rejectionReasons,
        ...editorialStyle.rejectionReasons,
      ])];
      const valid = assessment.valid && policyReview.valid && editorialStyle.rejectionReasons.length === 0;
      if (requiredItems.some((required) => !editorial.items.some((item) => item.id === required.id))) {
        rejectionReasons.push("missing-explicitly-requested-item");
      }
      const fullyHonorsRequiredItems = !rejectionReasons.includes("missing-explicitly-requested-item");
      const governedScore = assessment.score + personalStyle.score;
      // Keep diagnostics observable without carrying every valid and rejected
      // member of the bounded search into persistence. Production wardrobes
      // can still yield thousands of traces even when only three outfits are
      // surfaced; retaining that payload delayed an otherwise successful edit
      // beyond the browser response budget.
      if (diagnostics.length < 120) {
        const trace = traceOutfitValidation(editorial.items, input.context, pairs);
        trace.finalScore = governedScore;
        trace.approved = valid && fullyHonorsRequiredItems;
        trace.rejectionReasons = rejectionReasons;
        diagnostics.push(trace);
      }
      if (!valid || !fullyHonorsRequiredItems) { rejectedCandidateCount += 1; continue; }
      candidates.push({
        itemIds: editorial.items.map((item) => item.id),
        composition,
        assessment: { ...assessment, score: governedScore, valid, rejectionReasons },
        summary: targetFormality(input.context) && targetFormality(input.context)! >= 4 ? "Considered occasion polish" : "A complete, context-led edit",
        rationale: explanation(selected, input.context, stylingBrief),
        personalStyle,
        stylingBriefVersion: stylingBrief.schemaVersion,
      });
      }
    }
  }
  candidates.sort((left, right) => {
    const rotationDifference = Number(usesRecentlyRecommendedMain(left.composition)) -
      Number(usesRecentlyRecommendedMain(right.composition));
    return rotationDifference || right.assessment.score - left.assessment.score;
  });
  // A varied pool for whole-look review: each garment and shoe may appear only
  // a few times, so the reviewer compares genuinely different directions.
  const candidatePool: GovernedOutfit[] = [];
  const poolSize = input.candidatePoolSize ?? 0;
  if (poolSize > 0) {
    const appearances = new Map<string, number>();
    const seenLooks = new Set<string>();
    const fixed = new Set(input.candidatePoolFixedItemIds ?? []);
    for (const candidate of candidates) {
      // The same garments and shoes with only a different bag is not a new look.
      const { foundation, shoes } = candidate.composition;
      const lookKey = [
        ...(foundation.kind === "dress-or-jumpsuit" ? [foundation.onePiece.id] : [foundation.top.id, foundation.bottom.id]),
        shoes.id,
      ].join("+");
      if (seenLooks.has(lookKey)) continue;
      seenLooks.add(lookKey);
      const pieces = candidate.itemIds.filter((itemId) => {
        const item = eligible.find((entry) => entry.id === itemId);
        return item && !fixed.has(itemId) && ["top", "bottom", "one-piece", "shoes"].includes(classifyWardrobeRole(item));
      });
      if (pieces.some((itemId) => (appearances.get(itemId) ?? 0) >= 2)) continue;
      candidatePool.push(candidate);
      pieces.forEach((itemId) => appearances.set(itemId, (appearances.get(itemId) ?? 0) + 1));
      if (candidatePool.length >= poolSize) break;
    }
  }
  const options: GovernedOutfit[] = [];
  const usedMain = new Set<string>();
  const usedShoes = new Set<string>();
  const usedBags = new Set<string>();
  const usedFragrances = new Set<string>();
  // Outdoor-specific diversity rules require a resolved outdoor setting. An
  // unknown setting lowers confidence rather than implying exposure, so it must
  // not silently restrict pants the way a verified outdoor venue does.
  const hotOutdoorSet = ["hot", "extreme"].includes(input.context.constraintMatrix.heatSeverity) &&
    (input.context.setting.value === "outdoor" || input.context.setting.value === "mixed");
  let pantsOptionUsed = false;
  let tankOptionUsed = false;
  const requestedOptions = input.optionCount ?? 3;
  // First compose the edit with distinct finishing pieces. A second pass may
  // reuse a bag or fragrance only when the eligible wardrobe cannot support
  // the requested number of otherwise independent, complete looks.
  for (const preferDistinctSupport of [true, false]) {
    for (const candidate of candidates) {
      const mainIds = candidate.itemIds.filter((id) => {
        const item = eligible.find((entry) => entry.id === id);
        return item && ["top", "bottom", "one-piece"].includes(classifyWardrobeRole(item));
      });
      if (mainIds.some((id) => usedMain.has(id))) continue;
      // An independent alternative must change the complete expression, not
      // merely swap a top or bottom while repeating the same footwear anchor.
      if (usedShoes.has(candidate.composition.shoes.id)) continue;
      if (preferDistinctSupport && candidate.composition.bag && usedBags.has(candidate.composition.bag.id)) continue;
      if (preferDistinctSupport && candidate.composition.fragrance && usedFragrances.has(candidate.composition.fragrance.id)) continue;
      const candidateUsesPants = usesPantsFoundation(candidate.composition);
      const candidateUsesTank = usesTankFoundation(candidate.composition);
      if (hotOutdoorSet && candidateUsesPants && pantsOptionUsed) continue;
      // Tanks remain eligible in heat, but cannot monopolize a multi-option edit
      // when another complete and appropriate foundation direction qualifies.
      if (candidateUsesTank && tankOptionUsed) continue;
      options.push(candidate);
      if (candidateUsesPants) pantsOptionUsed = true;
      if (candidateUsesTank) tankOptionUsed = true;
      mainIds.forEach((id) => usedMain.add(id));
      usedShoes.add(candidate.composition.shoes.id);
      if (candidate.composition.bag) usedBags.add(candidate.composition.bag.id);
      if (candidate.composition.fragrance) usedFragrances.add(candidate.composition.fragrance.id);
      if (options.length >= requestedOptions) break;
    }
    if (options.length >= requestedOptions) break;
  }
  const confidence = options.length
    ? options.some((option) => option.assessment.confidence === "low")
      ? "low"
      : options.every((option) => option.assessment.confidence === "high") ? "high" : "medium"
    : "low";
  return {
    options,
    candidatePool,
    confidence,
    context: input.context,
    rejectedCandidateCount,
    noRecommendationReason: options.length ? null : "No complete outfit passed the hard constraints and final whole-look validation.",
    diagnostics,
    eligibilityAudit,
    styleProfile,
    stylingBrief,
  };
}
