# Reasoning-First Recommendations — Plan

Date: 2026-12-20
Status: Proposal for founder review. No code has changed.

## The problem, in the founder's words

> Curated doesn't look at all the information given and not given and make
> suggestions based on the look of the day, the weather, the level of
> sophistication. I want it to evaluate all aspects given and not given and make
> "educated" decisions.

The trigger case: a cold December day navigating an airport produced a summer
dress and high heels.

## Why the current engine fails

The live engine (`lib/recommendations/engine/`, "governed" engine) decides by
keyword lists. Anything that does not match a list becomes "unknown", and
unknown is treated as permitted. Specifically:

1. **No real cold-weather reasoning.** Heat has tiers (75 / 82 / 90°F) with
   rules. Cold has one check (`governed-engine.ts`, `too-cold`) that uses the
   day's *warmest* reading, fires only at 45°F or below, and only rejects pieces
   positively known to be the lightest warmth. A "summer dress" with no fabric
   keyword passes. Nothing requires a coat.
2. **Season tags are never read.** Every closet piece carries up to three
   seasons; the governed engine ignores them.
3. **Airport is detected but empty.** `event-policy.ts` assigns
   `walking-heavy-travel` but attaches no rules. Only shoes positively known to
   be unwalkable are removed; heeled sandals or unlabelled heels pass.
4. **The structure invites this.** Each past fix (stadium bags, explicit heels,
   school-day formality) added one more pattern. The next unanticipated day
   always slips through, because the engine never forms a picture of the day.

The unused V2 engine (`lib/recommendations/v2/`) has a much better *shape* — a
`DressingPosture` with thermal posture, movement, footwear and coverage
requirements, and explicit assumptions — but builds it from the same kind of
keyword matching, and it is held behind evaluation gates that were never
completed (see `V2_EVALUATION_GATE_REPORT_2026-08-06.md`).

## What we learned from the earlier AI stylist (July 2026)

`DRESS_MY_DAY_ENGINE_AUDIT.md` records why the original single-prompt AI
stylist was replaced: one model call was asked to do eligibility, completeness,
variety and explanation at once. It produced incomplete outfits and fluent
explanations that claimed things nobody had verified.

The lesson is not "no AI". It is: **let the model reason about the day, and let
code guarantee the outfit.** The rethink keeps every structural guarantee the
governed engine earned and replaces only the part that cannot scale — the
keyword reading of the day.

## The new shape

```
 Day + closet + Profile + corrections
              │
   1. Day Reading (AI)  ──►  Dressing Brief  ◄── founder can see and correct
              │                 (+ stated assumptions)
   2. Enforcement (code) — brief + garment facts → vetoes; unknown ≠ allowed
              │
   3. Assembly (code) — complete outfits only (existing guarantees)
              │
   4. Stylist Choice (AI) — chooses among valid outfits only
              │
   5. Explanation — built from the brief and the choice, never invented
```

### 1. Day Reading → a Dressing Brief

One model call reads everything about the day and returns a structured brief
using the V2 `DressingPosture` vocabulary:

- **Inputs:** event title, time, location, notes, stated dress code, date and
  season, full-day weather (low, high, feels-like, rain, wind, humidity at the
  relevant hours), Profile notes, active corrections.
- **Outputs:** occasion and setting; formality range; movement and footwear
  needs; thermal posture (coverage, minimum warmth, whether a coat is needed);
  rain and wind protection; carrying needs; what to avoid; and
  **assumptions** — each missing fact the model filled in, with its reasoning
  and confidence ("No time given; assumed a daytime flight").
- **Guardrails:** strict JSON schema; weather numbers always come from the
  weather service, never the model; the customer's own words always outrank the
  model; if the call fails, a deterministic fallback brief is built from the
  existing context evidence so the morning is never blocked.

For the trigger case this yields, in effect: *cold travel day, extended
walking, carry-on. Warm, covered layers and a coat; flat or low supportive
shoes; relaxed but polished; nothing delicate or occasion-only.*

### 2. Garment facts — so the brief can be enforced

The brief is only as good as what the engine knows about each piece. Today
warmth, walkability and heel height are guessed from item names.

- Run the existing closet enrichment (`lib/ai/enrich-wardrobe-metadata.ts`,
  which already proposes warmth and walkability) across the whole closet, adding
  heel height, coverage, fabric weight and seasons-of-use.
- Store them as reviewable facts; the founder can correct any piece in Closet,
  and corrections win.
- Use the season tags the founder already supplied.

### 3. Enforcement — "unknown" stops meaning "allowed"

Code turns the brief into vetoes. The key rule change: when the brief marks a
requirement as consequential (warmth on a cold day, walkability at an airport)
and a piece's fact is unknown, the piece is **not eligible** for that day.
This replaces the per-scenario keyword rules in `event-policy.ts` and
`context-evidence.ts` with one general mechanism.

### 4. Stylist Choice

Among outfits that already passed every veto and structural check, a second
model call compares candidates against the brief, the Profile and recent wear,
and chooses up to three. It cannot add, swap or invent pieces — only rank the
valid ones and say why. If fewer than three are genuinely good, it returns
fewer.

### 5. Explanation and correction

The Today page shows a short reading of the day above the looks:

> *A cold travel day with a lot of walking — warm layers, a coat, and shoes
> made for the terminal. I assumed a daytime flight.*

Each assumption can be corrected in one tap. A correction regenerates the looks
and is remembered for similar days.

## Phases

| Phase | Outcome | Founder can see |
|---|---|---|
| 0. Scenario set | 12–15 "test days" (this airport day, a July stadium game, a wedding, a rainy dinner, an office day, a school volunteer day…) with what a good stylist would and would never suggest. Baseline the current engine. | A scorecard: today's engine vs. expectations |
| 1. Garment facts | Whole closet enriched; review screen for corrections. | Each piece's warmth, walkability, heel height |
| 2. Day Reading | Brief generated and shown on Today, recorded in diagnostics. Not yet steering choices. | "How Curated read your day", with assumptions |
| 3. Enforcement | Brief drives vetoes; keyword archetype rules retired. | Airport day: no dress, no heels |
| 4. Stylist Choice | Model ranks valid outfits; fewer than three when honest. | Better-judged looks with grounded reasons |
| 5. Learn from corrections | Assumption corrections remembered for similar days. | Fewer corrections over time |

Each phase ships behind a switch, is measured against the scenario set, and can
be turned off without affecting the others. Phases 0–3 fix the founder's
complaint; 4–5 raise the quality ceiling.

## Brand alignment

- **Discernment over abundance:** fewer, better looks; honest when the closet
  cannot serve the day.
- **Recognition without surveillance:** uses only what the customer supplied —
  her closet, notes, Profile and the forecast. Only the fields needed are sent
  to the model; no names, emails or photos in the day reading.
- **Confidence without authority theater:** assumptions are stated, not hidden;
  explanations come from the brief, not free-written praise.
- **Hospitality in every detail:** the reading of the day is the stylist's
  greeting; correcting it is one tap, never a form.
- **Wardrobe-first:** every look is built only from pieces she owns.

## Decisions for the founder

1. **V2's future.** Recommended: fold V2's `DressingPosture` vocabulary into
   this plan and retire the separate V2 evaluation track, rather than run three
   engines.
2. **Model reading the day.** The plan sends event notes, Profile notes and
   weather (no identity) to the AI provider already used for photo analysis.
   Confirm that is acceptable.
3. **Three looks or fewer.** Recommended: up to three, fewer when only one or
   two are genuinely right.
4. **Scenario set.** The founder's input on 12–15 real days (what is right, what
   is never right) is the most valuable part of Phase 0.

## Risks

- **Latency and cost:** two extra model calls per request. Mitigated by caching
  the brief per event and weather snapshot; the Stylist Choice call is small.
- **Model error:** schema validation, deterministic fallback, and code-level
  vetoes mean a bad reading can narrow choices but cannot produce an invalid
  outfit.
- **Sparse garment facts:** Phase 1 must land before Phase 3, or enforcement
  will be too strict and return no looks.
