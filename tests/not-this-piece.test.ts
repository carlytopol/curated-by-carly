import assert from "node:assert/strict";
import test from "node:test";
import { buildContextEvidence } from "@/lib/recommendations/engine/context-evidence";
import { generateGovernedRecommendations } from "@/lib/recommendations/engine/governed-engine";
import { classifyWardrobeRole } from "@/lib/recommendations/engine/item-taxonomy";
import { dayKindFor, excludedByMemory, isMissingTableError } from "@/lib/recommendations/engine/wardrobe-memory";
import type { EngineWardrobeItem } from "@/lib/recommendations/engine/types";
import { classifyOccasion, inferDressCode } from "@/lib/daily-agenda/classify";

let sequence = 0;
function item(category: string, name: string, extras: Partial<EngineWardrobeItem> = {}): EngineWardrobeItem {
  sequence += 1;
  return { id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, designer: null, item_name: name, category, season: "Autumn", season_2: "Winter", color: "Black", ...extras } as EngineWardrobeItem;
}

function day(title: string, temperature = 38) {
  const raw = { title, location: null, isAllDay: false };
  const occasionClassification = classifyOccasion(raw);
  return buildContextEvidence({
    agendaItem: {
      id: "event", source: "manual", title, location: null, startTime: "2026-12-21T09:00:00-05:00", endTime: null, isAllDay: false,
      occasionClassification, dressCodeInference: inferDressCode(raw, occasionClassification),
      provider: null, calendarName: null, isReadOnly: false, userCorrection: null, hasTimeConflict: false, overlapsWithItemIds: [],
    },
    notes: null,
    weather: { temperature, feelsLike: temperature, high: temperature + 10, low: temperature, precipitationChance: 0, windSpeed: 5, condition: "Clear" } as never,
    timeZone: "America/New_York",
    eventDate: "2026-12-21",
  });
}

test("a correction is remembered against the kind of day, in the client's words", () => {
  assert.deepEqual(dayKindFor(day("Flight to Atlanta")), { key: "travel", label: "travel days" });
  const lunch = dayKindFor(day("Lunch with friends"));
  assert.ok(lunch.label.length > 0 && lunch.key !== "travel");
});

test("remembered pieces are left out: never always, occasion only for that kind of day", () => {
  const memories = [
    { clothingItemId: "a", scope: "never" as const, occasionKey: "" },
    { clothingItemId: "b", scope: "occasion" as const, occasionKey: "travel" },
    { clothingItemId: "c", scope: "occasion" as const, occasionKey: "professional" },
  ];
  assert.deepEqual([...excludedByMemory(memories, { key: "travel", label: "travel days" })].sort(), ["a", "b"]);
  assert.deepEqual([...excludedByMemory(memories, { key: "professional", label: "work days" })].sort(), ["a", "c"]);
  assert.equal(isMissingTableError({ code: "PGRST205" }), true);
  assert.equal(isMissingTableError({ code: "23505" }), false);
});

test("replacing the shoes keeps every other piece of the look and offers real alternatives", () => {
  const sweater = item("Sweaters", "Cashmere crewneck sweater");
  const jeans = item("Pants", "Straight leg jeans", { color: "Blue denim" });
  const coat = item("Outerwear", "Quilted jacket");
  const tote = item("Handbags", "Leather tote bag");
  const rejectedShoes = item("Shoes", "Leather ankle boots", { color: "Brown" });
  const shoes = [item("Shoes", "Black leather combat boots"), item("Shoes", "Suede flat knee boots", { color: "Tan" }), item("Shoes", "White leather sneakers", { color: "White" })];
  // The swap wardrobe: kept pieces in their slots, every other pair of shoes open.
  const wardrobe = [sweater, jeans, coat, tote, ...shoes];
  const kept = [sweater, jeans, coat, tote].map((piece) => piece.id);
  const result = generateGovernedRecommendations({ wardrobe, context: day("Flight to Atlanta"), optionCount: 1, candidatePoolSize: 12, candidatePoolFixedItemIds: kept });
  assert.equal(result.options.length, 1);
  for (const option of [...result.options, ...(result.candidatePool ?? [])]) {
    for (const id of [sweater.id, jeans.id]) assert.ok(option.itemIds.includes(id), "kept garments stay");
    assert.ok(!option.itemIds.includes(rejectedShoes.id));
    assert.equal(classifyWardrobeRole(option.composition.shoes), "shoes");
  }
  // Kept pieces appear in every candidate, so they must not starve the pool's variety.
  assert.ok((result.candidatePool ?? []).length >= 2, "more than one replacement to choose from");
});
