import assert from "node:assert/strict";
import test from "node:test";
import { attachTravelLooks, resolveTravelLooks, travelAnswerText, travelLooksFrom } from "@/lib/travel/looks";
import { stylingFromRationale } from "@/components/lookbook/look-composition";

const owned = new Map([
  ["11111111-1111-4111-8111-111111111111", { id: "11111111-1111-4111-8111-111111111111", label: "LA Made — Black sweater", category: "Sweaters" }],
  ["22222222-2222-4222-8222-222222222222", { id: "22222222-2222-4222-8222-222222222222", label: "Mother — Cream jeans", category: "Jeans" }],
]);

test("travel looks keep only pieces she owns, labelled from her records", () => {
  const looks = resolveTravelLooks([{
    title: "Airport day",
    occasion: "Monday · Flight",
    ownedItemIds: ["11111111-1111-4111-8111-111111111111", "99999999-9999-4999-8999-999999999999", "22222222-2222-4222-8222-222222222222"],
    suggestedPieces: [{ name: "A packable down jacket", note: "Your closet has no light travel layer." }],
    styling: "Warm, easy and put together.",
  }], owned);
  assert.equal(looks.length, 1);
  assert.deepEqual(looks[0].pieces.map((piece) => piece.label), ["LA Made — Black sweater", "Mother — Cream jeans"]);
  assert.equal(looks[0].suggested[0].name, "A packable down jacket");
});

test("a look made only of pieces she does not own is not shown as hers", () => {
  const looks = resolveTravelLooks([{ title: "Invented", occasion: "", ownedItemIds: ["99999999-9999-4999-8999-999999999999"], suggestedPieces: [], styling: "" }], owned);
  assert.equal(looks.length, 0);
});

test("looks travel with the message but never appear in its text or the model's history", () => {
  const looks = resolveTravelLooks([{ title: "Dinner", occasion: "Tuesday", ownedItemIds: ["22222222-2222-4222-8222-222222222222"], suggestedPieces: [], styling: "Quiet." }], owned);
  const content = attachTravelLooks("Day one: dinner downtown.", looks);
  assert.equal(travelAnswerText(content), "Day one: dinner downtown.");
  assert.deepEqual(travelLooksFrom(content), looks);
  assert.deepEqual(travelLooksFrom("A reply without looks."), []);
  assert.equal(attachTravelLooks("No looks.", []), "No looks.");
});

test("the reasoning beneath a look drops the list of pieces already pictured", () => {
  const pieces = [...owned.values()];
  assert.equal(
    stylingFromRationale("Wear LA Made — Black sweater, and Mother — Cream jeans. The cream keeps the black from feeling severe.", pieces),
    "The cream keeps the black from feeling severe.",
  );
  assert.equal(stylingFromRationale("A considered edit for the day.", pieces), "A considered edit for the day.");
  assert.equal(stylingFromRationale(null, pieces), "");
});

import { completeOptionSet } from "@/lib/recommendations/engine/stylist-review";
import type { GovernedOutfit } from "@/lib/recommendations/engine/types";

const look = (top: string, bottom: string) => ({
  itemIds: [top, bottom],
  composition: { foundation: { kind: "separates", top: { id: top }, bottom: { id: bottom } } },
} as unknown as GovernedOutfit);

test("an open slot is filled with the next look that shares no main garment", () => {
  const a = look("t1", "b1"), b = look("t2", "b2"), sharesTop = look("t1", "b3"), c = look("t3", "b3");
  assert.deepEqual(completeOptionSet([a, b], [a, sharesTop, b, c], 3), [c]);
  assert.deepEqual(completeOptionSet([a, b, c], [a, b, c, look("t4", "b4")], 3), []);
  assert.deepEqual(completeOptionSet([a], [a, sharesTop], 3), []);
});
