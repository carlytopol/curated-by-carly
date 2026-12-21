import type { EngineWardrobeItem } from "./types";

/**
 * Cold-weather and travel reasoning shared by context evidence, event policy,
 * whole-outfit validation and explanation.
 *
 * Heat had graded rules; cold had one check keyed to the day's warmest reading.
 * A December day could therefore surface a summer dress. Coldness is now read
 * from the reading that will actually be felt, graded, and — when no forecast
 * exists — assumed from the calendar rather than treated as "anything goes".
 */
export type ColdSeverity = "none" | "cool" | "cold" | "freezing";
export type ColdSource = "weather" | "stated" | "season-assumption" | null;

const COLD_RANK: Record<ColdSeverity, number> = { none: 0, cool: 1, cold: 2, freezing: 3 };

export function coldAtLeast(severity: ColdSeverity | undefined, minimum: ColdSeverity) {
  return COLD_RANK[severity ?? "none"] >= COLD_RANK[minimum];
}

function severityFromReading(reading: number): ColdSeverity {
  return reading <= 35 ? "freezing" : reading <= 50 ? "cold" : reading <= 62 ? "cool" : "none";
}

function strongest(left: ColdSeverity, right: ColdSeverity): ColdSeverity {
  return COLD_RANK[left] >= COLD_RANK[right] ? left : right;
}

/**
 * `feltReading` is the event-time (or current) feels-like / temperature; `high`
 * is the day's maximum. The colder of the two is what the customer dresses
 * for: a 55°F high is a cold day even if the morning reading is missing.
 */
export function resolveColdSeverity(input: {
  feltReading: number | null;
  high: number | null;
  text: string;
  eventDate?: string | null;
}): { severity: ColdSeverity; source: ColdSource } {
  const readings = [input.feltReading, input.high].filter((value): value is number =>
    typeof value === "number" && Number.isFinite(value));
  const text = input.text.toLowerCase();
  const statedFreezing = /\b(freezing|snow(?:ing|y)?|sleet|icy|frigid|bitter(?:ly)? cold)\b/.test(text);
  const statedCold = /\b(cold|chilly|bundle up|coat weather|winter weather)\b/.test(text);
  const statedCool = /\b(crisp|jacket weather|sweater weather)\b/.test(text);
  // "Comfortable, warm and put together" is a wish to be warm, which is a
  // statement about the day. "Warm weather" or "too warm" is not.
  const wantsWarmth = /\bwarm\b(?!\s*(?:weather|day|temps?|temperatures?|afternoon|evening|morning|climate|sun|out))/.test(text) &&
    !/\b(?:too|very|so|it'?s|it is|will be)\s+warm\b/.test(text);
  const stated: ColdSeverity = statedFreezing ? "freezing" : statedCold ? "cold" : statedCool || wantsWarmth ? "cool" : "none";

  if (readings.length) {
    const measured = severityFromReading(Math.min(...readings));
    const severity = strongest(measured, stated);
    return { severity, source: severity === "none" ? null : COLD_RANK[stated] > COLD_RANK[measured] ? "stated" : "weather" };
  }
  // No forecast: the calendar is still evidence. Northern hemisphere winter
  // months assume a cold day; this is surfaced as an assumption in the
  // explanation, never presented as a measured fact. Every clue counts and the
  // strongest wins — a stated "warm" must not soften a December assumption.
  const month = input.eventDate ? Number(input.eventDate.slice(5, 7)) : NaN;
  const seasonal: ColdSeverity = [12, 1, 2].includes(month) ? "cold" : [11, 3].includes(month) ? "cool" : "none";
  if (stated === "none" && seasonal === "none") return { severity: "none", source: null };
  return COLD_RANK[stated] >= COLD_RANK[seasonal]
    ? { severity: stated, source: "stated" }
    : { severity: seasonal, source: "season-assumption" };
}

const COLD_SEASONS = new Set(["autumn", "fall", "winter", "all season", "all-season", "all seasons", "year round", "year-round"]);
const WARM_SEASONS = new Set(["spring", "summer", "all season", "all-season", "all seasons", "year round", "year-round"]);

export function itemSeasons(item: EngineWardrobeItem) {
  return [item.season, item.season_2, item.season_3]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());
}

/** Tagged by the customer, and none of the tags cover autumn or winter. */
export function isWarmSeasonOnly(item: EngineWardrobeItem) {
  const seasons = itemSeasons(item);
  return seasons.length > 0 && !seasons.some((season) => COLD_SEASONS.has(season));
}

/** Tagged by the customer, and none of the tags cover spring or summer. */
export function isColdSeasonOnly(item: EngineWardrobeItem) {
  const seasons = itemSeasons(item);
  return seasons.length > 0 && !seasons.some((season) => WARM_SEASONS.has(season));
}

/** Tagged for autumn, winter, or all seasons by the customer. */
export function isTaggedForColdSeason(item: EngineWardrobeItem) {
  return itemSeasons(item).some((season) => COLD_SEASONS.has(season));
}

/** Garment language that signals warm-weather-only construction. */
export const SUMMER_CONSTRUCTION =
  /\b(summer|sundress(?:es)?|sun dress(?:es)?|beach|resort|linen|seersucker|eyelet|crochet|raffia|straw|espadrilles?|gauze|cover.?ups?|kaftans?)\b/;

/** Footwear that leaves the foot exposed. */
export const OPEN_FOOTWEAR =
  /\b(sandals?|slides?|flip.?flops?|mules?|open.?toe(?:d)?|peep.?toe|slingbacks?|thongs?|mesh|perforated|espadrilles?)\b/;

/** Tops that leave the arms bare. Knitwear (a short-sleeve cashmere sweater) is exempt. */
export const BARE_ARM_TOP =
  /\b(short.?sleeves?|sleeveless|cap.?sleeves?|flutter.?sleeves?|tanks?|camisoles?|cami|one.?shoulder|strapless|halter|t-?shirts?|tees?)\b/;
export const KNITWEAR = /\b(sweaters?|cashmere|wool|knit(?:ted|wear)?|cable.?knit|pullovers?|cardigans?|turtlenecks?|sweatshirts?|hoodies?|fleece)\b/;

/**
 * Air and rail travel: security lines, long terminals, carrying luggage, and a
 * seat for hours. Detected from the whole event text.
 */
export const TRAVEL_DAY =
  /\b(airports?|flights?|flying|fly(?:ing)? (?:to|home|out|back)|plane|terminals?|layovers?|connecting flight|tsa|travel day|travel(?:s|ed|ing|ling)? (?:from|to|home|back)|(?:road )?trip (?:to|home|back)|(?:driving|drive|heading|head) (?:home|back) from|train station|red.?eye|boarding|departures?|carry.?on)\b/;

// Towns whose names contain an activity word. "Daytona Beach" is a place to
// travel from, not a beach day; reading it as one surfaced resort pieces.
const PLACE_NAMES = /\b(?:daytona|palm|west palm|miami|myrtle|virginia|long|huntington|newport|delray|pompano|vero|cocoa|clearwater|panama city|redondo|manhattan|hermosa|laguna|jacksonville|fernandina|folly|tybee|rehoboth|ormond|new smyrna|deerfield|boynton|vilano|atlantic|neptune|amelia) beach\b|\b(?:colorado|palm|hot|saratoga|silver|coral|tarpon|green cove) springs\b/g;
// "from Daytona Beach", "to Sanibel Island": a named origin or destination.
const NAMED_TRAVEL_PLACE = /\b(from|to)\s+(?!the\b|a\b)(?:[a-z.'-]+\s){1,3}(?:beach|springs|island|shores?|key)\b/g;

/** Event language with place names removed, for reading the day's activity. */
export function withoutPlaceNames(text: string) {
  return text.toLowerCase().replace(PLACE_NAMES, " ").replace(NAMED_TRAVEL_PLACE, "$1 ");
}
