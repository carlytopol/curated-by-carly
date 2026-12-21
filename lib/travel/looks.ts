/**
 * Structured travel looks.
 *
 * The travel stylist answers in prose and also returns each composed look as
 * structured data: the exact wardrobe item ids it uses, plus any suggested
 * pieces she does not own (kept apart, never shown as hers). The looks travel
 * with the assistant message itself, after an invisible marker, so archived
 * journeys keep their lookbooks without a schema change. The prose before the
 * marker is all that is ever shown as text or sent back to the model.
 */

export type TravelLookPiece = { id: string; label: string; category: string | null };
export type TravelSuggestedPiece = { name: string; note: string };
export type TravelLook = {
  title: string;
  occasion: string;
  pieces: TravelLookPiece[];
  suggested: TravelSuggestedPiece[];
  styling: string;
};

const MARKER = "\n\n\u2063curated-looks:";

export function attachTravelLooks(answer: string, looks: TravelLook[]) {
  return looks.length ? `${answer}${MARKER}${JSON.stringify(looks)}` : answer;
}

/** The prose only: what is displayed as text and replayed to the model. */
export function travelAnswerText(content: string) {
  const index = content.indexOf(MARKER);
  return index >= 0 ? content.slice(0, index) : content;
}

export function travelLooksFrom(content: string): TravelLook[] {
  const index = content.indexOf(MARKER);
  if (index < 0) return [];
  try {
    const parsed = JSON.parse(content.slice(index + MARKER.length)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((look): TravelLook[] => {
      if (!look || typeof look !== "object") return [];
      const value = look as Partial<TravelLook>;
      const pieces = Array.isArray(value.pieces)
        ? value.pieces.filter((piece): piece is TravelLookPiece => typeof piece?.id === "string" && typeof piece?.label === "string")
        : [];
      const suggested = Array.isArray(value.suggested)
        ? value.suggested.filter((piece): piece is TravelSuggestedPiece => typeof piece?.name === "string")
        : [];
      if (!pieces.length && !suggested.length) return [];
      return [{
        title: typeof value.title === "string" ? value.title : "A travel look",
        occasion: typeof value.occasion === "string" ? value.occasion : "",
        pieces,
        suggested,
        styling: typeof value.styling === "string" ? value.styling : "",
      }];
    });
  } catch {
    return [];
  }
}

/**
 * Keeps only references to pieces she actually owns, labelled from her
 * wardrobe record rather than the model's wording.
 */
export function resolveTravelLooks(
  raw: Array<{ title: string; occasion: string; ownedItemIds: string[]; suggestedPieces: TravelSuggestedPiece[]; styling: string }>,
  wardrobe: Map<string, TravelLookPiece>,
) {
  return raw.flatMap((look): TravelLook[] => {
    const pieces = [...new Set(look.ownedItemIds)].flatMap((id) => wardrobe.get(id) ?? []);
    const suggested = (look.suggestedPieces ?? []).filter((piece) => piece.name?.trim()).slice(0, 2);
    if (!pieces.length) return [];
    return [{
      title: look.title.trim().slice(0, 80) || "A travel look",
      occasion: look.occasion.trim().slice(0, 80),
      pieces,
      suggested: suggested.map((piece) => ({ name: piece.name.trim().slice(0, 80), note: (piece.note ?? "").trim().slice(0, 160) })),
      styling: look.styling.trim().slice(0, 600),
    }];
  }).slice(0, 12);
}
