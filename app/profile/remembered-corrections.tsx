"use client";

import { useEffect, useState } from "react";

type Entry = { id: string; description: string };
type Memory = { pairs: Entry[]; pieces: Entry[] };

/**
 * What Curated remembers from "Not this piece". Every entry is visible here
 * and can be forgotten in one step.
 */
export function RememberedCorrections() {
  const [memory, setMemory] = useState<Memory | null>(null);
  const [status, setStatus] = useState("");
  const [forgetting, setForgetting] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/wardrobe-memory", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!active) return;
        if (response.ok) setMemory({ pairs: body.pairs ?? [], pieces: body.pieces ?? [] });
        else setStatus(body.error || "What Curated remembers is unavailable right now.");
      })
      .catch(() => active && setStatus("What Curated remembers is unavailable right now."));
    return () => { active = false; };
  }, []);

  async function forget(kind: "pair" | "piece", entry: Entry) {
    setForgetting(entry.id);
    setStatus("");
    const response = await fetch("/api/wardrobe-memory", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, id: entry.id }),
    }).catch(() => null);
    setForgetting(null);
    if (!response?.ok) {
      setStatus("I could not forget that just now. Please try again.");
      return;
    }
    setMemory((current) => current && {
      pairs: kind === "pair" ? current.pairs.filter((item) => item.id !== entry.id) : current.pairs,
      pieces: kind === "piece" ? current.pieces.filter((item) => item.id !== entry.id) : current.pieces,
    });
    setStatus(`Forgotten: ${entry.description}.`);
  }

  const entries = memory ? [
    ...memory.pieces.map((entry) => ({ kind: "piece" as const, entry })),
    ...memory.pairs.map((entry) => ({ kind: "pair" as const, entry: { ...entry, description: `Not paired: ${entry.description}` } })),
  ] : [];

  return <section id="remembered" className="paper-panel mt-10 rounded-[1.5rem] p-5 sm:rounded-[2rem] sm:p-8" aria-labelledby="remembered-title">
    <p className="text-xs uppercase tracking-[0.22em] text-[#9a6b72]">Your corrections</p>
    <h2 id="remembered-title" className="mt-2 font-serif text-3xl text-[#173d31]">What Curated remembers</h2>
    <p className="mt-2 max-w-2xl text-sm leading-6 text-[#74696b]">
      When you set a piece aside and ask me to remember it, the note is kept here. Forget any of them and I will consider that piece again.
    </p>
    {!memory && !status && <p className="mt-5 text-sm text-[#74696b]">Gathering your notes…</p>}
    {memory && !entries.length && (
      <p className="mt-5 text-sm leading-6 text-[#74696b]">Nothing yet. On Today, “Not this piece” lets you replace a piece and, if you wish, ask me to remember why.</p>
    )}
    {entries.length > 0 && (
      <ul className="mt-5 divide-y divide-[#a07c45]/20 border-y border-[#a07c45]/20">
        {entries.map(({ kind, entry }) => (
          <li key={`${kind}-${entry.id}`} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <span className="text-sm leading-6 text-[#3d2b32]">{entry.description}</span>
            <button
              type="button"
              className="min-h-11 text-sm text-[#704154] underline underline-offset-4 disabled:opacity-45"
              disabled={forgetting === entry.id}
              onClick={() => void forget(kind, entry)}
            >
              {forgetting === entry.id ? "Forgetting…" : "Forget"}
            </button>
          </li>
        ))}
      </ul>
    )}
    {status && <p role="status" aria-live="polite" className="mt-4 text-sm text-[#704154]">{status}</p>}
  </section>;
}
