import assert from "node:assert/strict";
import test from "node:test";
import { buildContextEvidence } from "@/lib/recommendations/engine/context-evidence";
import { generateGovernedRecommendations } from "@/lib/recommendations/engine/governed-engine";
import { auditItemEligibility } from "@/lib/recommendations/engine/event-policy";
import { resolveColdSeverity } from "@/lib/recommendations/engine/climate";
import { buildStylistRequest, acceptStylistDecision, reviewWithStylist } from "@/lib/recommendations/engine/stylist-review";
import type { EngineWardrobeItem } from "@/lib/recommendations/engine/types";
import { classifyOccasion, inferDressCode } from "@/lib/daily-agenda/classify";
import type { DailyAgendaItem } from "@/types/daily-agenda";

let id = 0;
function item(category: string, name: string, extras: Partial<EngineWardrobeItem> = {}): EngineWardrobeItem {
  id += 1;
  return {
    id: `item-${id}`, category, item_name: name, color: "Black",
    availability_status: "available", rotationScore: 75, ...extras,
  };
}

function agenda(title: string, location: string, startTime: string | null): DailyAgendaItem {
  const raw = { title, location, isAllDay: !startTime };
  const occasionClassification = classifyOccasion(raw);
  return {
    id: "agenda-1", source: "manual", title, location,
    startTime, endTime: null, isAllDay: !startTime, occasionClassification,
    dressCodeInference: inferDressCode(raw, occasionClassification),
    provider: null, calendarName: null, isReadOnly: false, userCorrection: null,
    hasTimeConflict: false, overlapsWithItemIds: [],
  };
}

function context(input: {
  title: string; location?: string; notes?: string;
  temperature?: number; high?: number; eventDate?: string; startTime?: string | null;
}) {
  const hasWeather = input.temperature != null || input.high != null;
  return buildContextEvidence({
    agendaItem: agenda(input.title, input.location ?? "Atlanta", input.startTime === undefined ? "2026-12-20T09:00:00-05:00" : input.startTime),
    notes: input.notes,
    eventDate: input.eventDate,
    weather: hasWeather ? {
      current: { temperature_2m: input.temperature ?? input.high, apparent_temperature: input.temperature ?? input.high },
      daily: { temperature_2m_max: [input.high ?? input.temperature] },
    } : null,
  });
}

// A mixed wardrobe holding both the pieces that went wrong (summer dress, high
// heels) and the pieces a stylist would reach for on a cold travel day.
function mixedWardrobe() {
  return {
    summerDress: item("Dresses", "Floral cotton summer sundress", { season: "Summer" }),
    linenDress: item("Dresses", "White linen midi dress"),
    slipDress: item("Dresses", "Silk cocktail slip dress"),
    tank: item("Tops", "Silk camisole tank"),
    sweater: item("Tops", "Cashmere crewneck sweater", { season: "Winter" }),
    knitTop: item("Tops", "Ribbed knit long sleeve top", { season: "Autumn", season_2: "Winter" }),
    tee: item("Tops", "Cotton long sleeve tee", { season: "All season" }),
    shorts: item("Shorts", "Linen shorts", { season: "Summer" }),
    jeans: item("Pants", "Straight leg jeans", { season: "All season" }),
    trousers: item("Pants", "Wool trousers", { season: "Autumn", season_2: "Winter" }),
    joggers: item("Pants", "Cashmere knit pants", { season: "Winter" }),
    heels: item("Shoes", "Black high heels"),
    pumps: item("Shoes", "Pointed toe pumps"),
    heeledSandals: item("Shoes", "Block heel sandals"),
    sneakers: item("Shoes", "White leather sneakers"),
    loafers: item("Shoes", "Leather loafers"),
    flats: item("Shoes", "Ballet flats"),
    coat: item("Outerwear", "Camel wool coat", { season: "Winter" }),
    jacket: item("Outerwear", "Quilted jacket", { season: "Autumn", season_2: "Winter" }),
    raffia: item("Handbags", "Raffia beach tote"),
    tote: item("Handbags", "Leather tote bag"),
    clutch: item("Handbags", "Beaded evening clutch"),
  };
}

test("a cold December airport day never offers a summer dress or heels, and adds a coat", () => {
  const pieces = mixedWardrobe();
  const result = generateGovernedRecommendations({
    wardrobe: Object.values(pieces),
    context: context({ title: "Flight to New York", location: "Hartsfield-Jackson Atlanta International Airport", temperature: 41, high: 48 }),
  });
  assert.ok(result.options.length >= 2, "a cold travel day should still yield looks from a winter-ready closet");
  const banned = new Set([
    pieces.summerDress.id, pieces.linenDress.id, pieces.slipDress.id, pieces.tank.id, pieces.shorts.id,
    pieces.heels.id, pieces.pumps.id, pieces.heeledSandals.id, pieces.raffia.id, pieces.clutch.id,
  ]);
  for (const option of result.options) {
    assert.deepEqual(option.itemIds.filter((itemId) => banned.has(itemId)), [], option.rationale);
    assert.ok(option.composition.outerLayer, "every cold-day look includes a coat or jacket");
    assert.match(option.rationale, /cold/);
    assert.match(option.rationale, /terminals/);
  }
});

test("the founder's December 21 entry reads as a cold, put-together travel day — not a beach day", () => {
  const pieces = mixedWardrobe();
  const day = context({
    title: "Traveling from Daytona Beach to Atlanta and then running errands",
    location: "",
    notes: "Comfortable, warm and put together",
    temperature: 30, high: 58,
    startTime: "2026-12-21T09:00:00-05:00",
  });
  assert.equal(day.constraintMatrix.travelDay, true);
  assert.equal(day.constraintMatrix.coldSeverity, "freezing");
  assert.notEqual(day.setting.value, "outdoor", "Daytona Beach is a place name, not an outdoor beach setting");
  assert.notEqual(day.dressingPosture.archetype, "active", "a beach-town name must not make this an active/beach day");
  const result = generateGovernedRecommendations({ wardrobe: Object.values(pieces), context: day });
  assert.ok(result.options.length >= 2);
  const banned = new Set([pieces.summerDress.id, pieces.linenDress.id, pieces.heels.id, pieces.pumps.id, pieces.heeledSandals.id, pieces.raffia.id]);
  for (const option of result.options) {
    assert.deepEqual(option.itemIds.filter((itemId) => banned.has(itemId)), [], option.rationale);
    assert.ok(option.composition.outerLayer);
  }
});

test("a beach trip is still a beach day, and a wish to be warm counts even without a forecast", () => {
  const beach = context({ title: "Afternoon at the beach", temperature: 86, high: 88, startTime: "2026-07-04T13:00:00-04:00" });
  assert.equal(beach.setting.value, "outdoor");
  assert.equal(resolveColdSeverity({ feltReading: null, high: null, text: "comfortable, warm and put together" }).severity, "cool");
  assert.equal(resolveColdSeverity({ feltReading: null, high: null, text: "it will be warm, light layers" }).severity, "none");
  assert.equal(resolveColdSeverity({ feltReading: null, high: null, text: "warm weather lunch" }).severity, "none");
});

test("the airport alone is enough to read a travel day; heels are out even in mild weather", () => {
  const pieces = mixedWardrobe();
  const travel = context({ title: "Airport", temperature: 70, high: 72, startTime: "2026-05-02T09:00:00-04:00" });
  assert.equal(travel.constraintMatrix.travelDay, true);
  assert.equal(travel.walking.value, "high");
  for (const shoe of [pieces.heels, pieces.pumps, pieces.heeledSandals]) {
    assert.equal(auditItemEligibility(shoe, travel).eligible, false, shoe.item_name ?? "");
  }
  assert.equal(auditItemEligibility(pieces.sneakers, travel).eligible, true);
  assert.equal(auditItemEligibility(pieces.slipDress, travel).eligible, false);
});

test("cold is read from the coldest felt reading, not the warmest", () => {
  assert.equal(resolveColdSeverity({ feltReading: 38, high: 55, text: "" }).severity, "cold");
  assert.equal(resolveColdSeverity({ feltReading: 30, high: 34, text: "" }).severity, "freezing");
  assert.equal(resolveColdSeverity({ feltReading: 60, high: 66, text: "" }).severity, "cool");
  assert.equal(resolveColdSeverity({ feltReading: 75, high: 84, text: "" }).severity, "none");
  assert.equal(resolveColdSeverity({ feltReading: 70, high: 72, text: "it will be cold and snowy" }).severity, "freezing");
});

test("with no forecast, a December date is assumed cold and the look says so", () => {
  const pieces = mixedWardrobe();
  const noForecast = context({ title: "Errands and coffee", eventDate: "2026-12-20" });
  assert.equal(noForecast.constraintMatrix.coldSeverity, "cold");
  assert.equal(noForecast.constraintMatrix.coldSource, "season-assumption");
  assert.equal(auditItemEligibility(pieces.summerDress, noForecast).eligible, false);
  const result = generateGovernedRecommendations({ wardrobe: Object.values(pieces), context: noForecast });
  assert.ok(result.options.length);
  assert.ok(result.options.every((option) => /assumed/.test(option.rationale)));
});

test("season tags are honored in both directions", () => {
  const pieces = mixedWardrobe();
  const cool = context({ title: "Lunch", temperature: 58, high: 60 });
  assert.equal(auditItemEligibility(pieces.summerDress, cool).eligible, false);
  assert.equal(auditItemEligibility(pieces.shorts, cool).eligible, false);
  const hot = context({ title: "Lunch", temperature: 88, high: 91, startTime: "2026-07-20T12:00:00-04:00" });
  assert.equal(auditItemEligibility(pieces.sweater, hot).eligible, false);
  assert.equal(auditItemEligibility(pieces.summerDress, hot).eligible, true);
});

test("a cold day keeps an autumn/winter dress but drops an untagged light one", () => {
  const cold = context({ title: "Lunch", temperature: 44, high: 47 });
  const sweaterDress = item("Dresses", "Wool sweater dress", { season: "Winter" });
  const plainDress = item("Dresses", "Navy midi dress");
  assert.equal(auditItemEligibility(sweaterDress, cold).eligible, true);
  assert.equal(auditItemEligibility(plainDress, cold).eligible, false);
});

test("warm days are untouched by the cold rules", () => {
  const pieces = mixedWardrobe();
  const warm = context({ title: "Lunch", temperature: 74, high: 78, startTime: "2026-06-10T12:00:00-04:00" });
  assert.equal(warm.constraintMatrix.coldSeverity, "none");
  assert.equal(auditItemEligibility(pieces.linenDress, warm).eligible, true);
  assert.equal(auditItemEligibility(pieces.heeledSandals, warm).eligible, true);
});

test("on a freezing travel day, flat boots are eligible and heeled boots stay out", () => {
  const pieces = mixedWardrobe();
  const boots = item("Shoes", "Black leather lace-up combat boots", { season: "Autumn", season_2: "Winter" });
  const heeledBoots = item("Shoes", "Studded black leather heeled ankle boots", { season: "Winter" });
  const day = context({ title: "Traveling home", temperature: 30, high: 34, startTime: "2026-12-21T09:00:00-05:00" });
  const result = generateGovernedRecommendations({ wardrobe: [...Object.values(pieces), boots, heeledBoots], context: day });
  assert.ok(result.options.length);
  assert.equal(auditItemEligibility(boots, day).eligible, true, "flat boots are eligible on a freezing travel day");
  assert.equal(auditItemEligibility(heeledBoots, day).eligible, false, "heeled boots are not");
  assert.ok(result.options.every((option) => option.composition.shoes.id !== heeledBoots.id));
});

test("on a cold travel day the coat is a quiet neutral one, not a dressy or patterned statement", () => {
  const pieces = mixedWardrobe();
  const furCoat = item("Outerwear", "Double-breasted coat with fur collar", { season: "Winter", color: "Blue-gray with tan collar" });
  const patternCoat = item("Outerwear", "Textured mixed-pattern long coat", { season: "Winter", color: "Gray, black, Tan" });
  const plainCoat = item("Outerwear", "Black collared mid-length coat", { season: "Winter", color: "Black" });
  const wardrobe = [...Object.values(pieces).filter((piece) => piece.category !== "Outerwear"), furCoat, patternCoat, plainCoat];
  const day = context({ title: "Traveling from Daytona Beach to Atlanta", temperature: 34, high: 48, startTime: "2026-12-21T09:00:00-05:00" });
  const result = generateGovernedRecommendations({ wardrobe, context: day });
  assert.ok(result.options.length);
  for (const option of result.options) assert.equal(option.composition.outerLayer?.id, plainCoat.id, option.rationale);
});

test("a button-down shirt is not mistaken for down outerwear", () => {
  const cold = context({ title: "Lunch", temperature: 40, high: 45 });
  const shirt = item("Shirts / Tees", "Light blue short-sleeve chambray popover shirt", { subcategory: "Button-Down Shirts", season: "Autumn" });
  assert.equal(auditItemEligibility(shirt, cold).eligible, false);
});


function poolFor() {
  const day = context({ title: "Traveling from Daytona Beach to Atlanta", temperature: 34, high: 48, startTime: "2026-12-21T09:00:00-05:00" });
  const result = generateGovernedRecommendations({ wardrobe: Object.values(mixedWardrobe()), context: day, candidatePoolSize: 12 });
  return { day, pool: result.candidatePool ?? [] };
}

test("the engine hands the stylist a varied pool of outfits that all passed the rules", () => {
  const { pool } = poolFor();
  assert.ok(pool.length >= 2);
  for (const outfit of pool) assert.ok(!/sundress|stiletto|pump/i.test(JSON.stringify(outfit.itemIds)));
});

test("the stylist can only choose from the pool: unknown, repeated and clashing picks are dropped", () => {
  const { day, pool } = poolFor();
  const { candidates, request } = buildStylistRequest({ pool, context: day, profile: { proportions: "Petite" }, closetDigest: "", optionCount: 3 });
  assert.match(request.input, /Travel day/);
  assert.match(request.input, /Proportions: Petite/);
  const raw = JSON.stringify({ dayReading: "A cold travel day.", picks: [
    { key: "L999", title: "Invented", rationale: "Not in the pool." },
    { key: "L1", title: "First", rationale: "Good." },
    { key: "L1", title: "Again", rationale: "Repeated." },
  ] });
  const decision = acceptStylistDecision(raw, candidates, 3);
  assert.equal(decision?.chosen.length, 1);
  assert.equal(decision?.chosen[0].outfit, pool[0]);
});

test("a broken or empty stylist answer keeps the rule-ranked edit", async () => {
  const { day, pool } = poolFor();
  assert.equal(acceptStylistDecision("not json", [], 3), null);
  const decision = await reviewWithStylist({ pool, context: day, profile: {}, closetDigest: "", optionCount: 3, call: async () => JSON.stringify({ dayReading: "", picks: [] }) });
  assert.equal(decision, null);
});

test("cold travel days leave out restrictive skirts, mini lengths and short sleeves", () => {
  const coldTravel = context({ title: "Flight to Atlanta", temperature: 38, high: 50, startTime: "2026-12-21T09:00:00-05:00" });
  const coldLunch = context({ title: "Lunch", temperature: 40, high: 45 });
  const coolLunch = context({ title: "Lunch", temperature: 58, high: 62 });
  const pencil = item("Skirts", "Black wool pencil skirt", { season: "Winter" });
  const mini = item("Skirts", "Plaid tweed A-line mini skirt", { season: "Winter" });
  const knit = item("Sweaters", "Short-sleeve crewneck cashmere pullover", { season: "Autumn" });
  assert.equal(auditItemEligibility(pencil, coldTravel).eligible, false);
  assert.equal(auditItemEligibility(pencil, coldLunch).eligible, true);
  assert.equal(auditItemEligibility(mini, coldLunch).eligible, false);
  assert.equal(auditItemEligibility(knit, coldLunch).eligible, false);
  assert.equal(auditItemEligibility(knit, coolLunch).eligible, true);
});
