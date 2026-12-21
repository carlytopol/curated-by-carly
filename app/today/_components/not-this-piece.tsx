"use client";

import Link from "next/link";
import { useState } from "react";
import type { OutfitRecommendation } from "@/types/daily-event";
import styles from "./dress-my-day.module.css";

type Piece = OutfitRecommendation["wardrobeItems"][number];
type RememberOffer = {
  removed: Piece[];
  pairedWith: Piece[];
  dayKind: { key: string; label: string };
};
type MemoryChoice =
  | { kind: "today" }
  | { kind: "pair"; withItem: Piece }
  | { kind: "occasion" }
  | { kind: "never" };

const REPLACE_TIMEOUT_MS = 60_000;

function shortName(piece: Piece) {
  // "Mother — Cream straight-leg jeans" reads more naturally as "the cream straight-leg jeans".
  const name = piece.label.includes(" — ") ? piece.label.split(" — ").slice(1).join(" — ") : piece.label;
  return `the ${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

function listNames(pieces: Piece[]) {
  const names = pieces.map(shortName);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
}

/**
 * "Not this piece": tap the pieces you would not wear, Curated replaces them
 * and keeps the rest of the look, then asks — once — whether to remember it.
 * Nothing is remembered unless she chooses; "Just today" is the default.
 */
export function NotThisPiece({
  eventId,
  recommendation,
  requestContext,
  onReplaced,
}: {
  eventId: string;
  recommendation: OutfitRecommendation;
  requestContext: () => Record<string, unknown>;
  onReplaced: (option: OutfitRecommendation) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [phase, setPhase] = useState<"choose" | "replacing" | "remember" | "saving" | "done">("choose");
  const [offer, setOffer] = useState<RememberOffer | null>(null);
  const [message, setMessage] = useState<{ type: "error" | "saved"; text: string } | null>(null);

  const pieces = recommendation.wardrobeItems.filter((piece) => !/fragrance|perfume/i.test(piece.category ?? ""));
  if (recommendation.status === "worn" || !pieces.length) return null;

  function toggle(id: string) {
    setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
    setMessage(null);
  }

  async function replace() {
    if (!selected.length) return;
    setPhase("replacing");
    setMessage(null);
    try {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), REPLACE_TIMEOUT_MS);
      const response = await fetch(`/api/daily-events/${eventId}/recommendations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...requestContext(), swap: { recommendationId: recommendation.id, removeItemIds: selected } }),
        signal: controller.signal,
      }).finally(() => window.clearTimeout(timeout));
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.option) {
        setMessage({ type: "error", text: body.error || "I could not replace that piece just now. Please try again." });
        setPhase("choose");
        return;
      }
      onReplaced(body.option as OutfitRecommendation);
      setOffer(body.remember as RememberOffer);
      setSelected([]);
      setPhase("remember");
    } catch {
      setMessage({ type: "error", text: "The connection was interrupted before the new piece arrived. Your look is unchanged; please try again." });
      setPhase("choose");
    }
  }

  async function remember(choice: MemoryChoice) {
    if (!offer) return;
    if (choice.kind === "today") {
      setMessage({ type: "saved", text: `Just for today. I will keep offering ${listNames(offer.removed)} on other days.` });
      setPhase("done");
      return;
    }
    setPhase("saving");
    const itemIds = offer.removed.map((piece) => piece.id);
    const payload = choice.kind === "pair"
      ? { kind: "pair", itemIds, withItemIds: [choice.withItem.id] }
      : choice.kind === "occasion"
        ? { kind: "occasion", itemIds, occasionKey: offer.dayKind.key, occasionLabel: offer.dayKind.label }
        : { kind: "never", itemIds };
    const response = await fetch("/api/wardrobe-memory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => null);
    const body = await response?.json().catch(() => ({})) ?? {};
    if (!response?.ok) {
      setMessage({ type: "error", text: body.error || "I could not remember that just now. Today’s change still stands." });
      setPhase("remember");
      return;
    }
    const names = listNames(offer.removed);
    const text = choice.kind === "pair"
      ? `Noted. I will not pair ${names} with ${shortName(choice.withItem)} again.`
      : choice.kind === "occasion"
        ? `Noted. I will not suggest ${names} for ${offer.dayKind.label}.`
        : `Noted. I will stop suggesting ${names}. It stays in your wardrobe.`;
    setMessage({ type: "saved", text });
    setPhase("done");
  }

  return (
    <details className={styles.correction} onToggle={(event) => {
      if (!(event.currentTarget as HTMLDetailsElement).open && phase === "done") {
        setPhase("choose");
        setMessage(null);
        setOffer(null);
      }
    }}>
      <summary>Not this piece <span className="sr-only">in this look</span></summary>
      <div className={styles.correctionBody}>
        {(phase === "choose" || phase === "replacing") && (
          <>
            <p className={styles.quiet}>Choose what you would rather not wear. I will replace it and keep the rest of the look.</p>
            <div className={styles.intentionGroup} role="group" aria-label="Pieces in this look">
              {pieces.map((piece) => (
                <button
                  key={piece.id}
                  type="button"
                  className={styles.choice}
                  aria-pressed={selected.includes(piece.id)}
                  disabled={phase === "replacing"}
                  onClick={() => toggle(piece.id)}
                >
                  {piece.label}
                </button>
              ))}
            </div>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.secondary}
                disabled={!selected.length || phase === "replacing"}
                onClick={() => void replace()}
              >
                {phase === "replacing" ? "Finding a replacement…" : selected.length > 1 ? "Replace these pieces" : "Replace this piece"}
              </button>
            </div>
          </>
        )}
        {(phase === "remember" || phase === "saving") && offer && (
          <>
            <p className={styles.quiet} aria-live="polite">
              I have replaced {listNames(offer.removed)}. Should I remember this?
            </p>
            <div className={styles.intentionGroup} role="group" aria-label="What Curated should remember">
              <button type="button" className={styles.choice} disabled={phase === "saving"} onClick={() => void remember({ kind: "today" })}>
                Just today
              </button>
              {offer.pairedWith.map((piece) => (
                <button key={piece.id} type="button" className={styles.choice} disabled={phase === "saving"} onClick={() => void remember({ kind: "pair", withItem: piece })}>
                  Not with {shortName(piece)}
                </button>
              ))}
              <button type="button" className={styles.choice} disabled={phase === "saving"} onClick={() => void remember({ kind: "occasion" })}>
                Not for {offer.dayKind.label}
              </button>
              <button type="button" className={styles.choice} disabled={phase === "saving"} onClick={() => void remember({ kind: "never" })}>
                Stop suggesting {offer.removed.length > 1 ? "them" : "it"}
              </button>
            </div>
          </>
        )}
        {message && (
          <div role="status" aria-live="polite" className={message.type === "saved" ? styles.saved : styles.error}>
            <p>{message.text}</p>
            {message.type === "saved" && phase === "done" && (
              <Link href="/profile#remembered" className="mt-2 inline-block underline underline-offset-4">
                Review what Curated remembers
              </Link>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
