"use client";

import Link from "next/link";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

/**
 * A recommended look as a lookbook page: the occasion and name, her own
 * pieces arranged around a lead garment with their real cover photographs,
 * the name of each piece, then the stylist's reasoning and the actions.
 *
 * Photographs are fetched by wardrobe item id from the owner-scoped photo
 * endpoint; nothing is generated or invented. A piece without a photograph
 * keeps a quiet placeholder. Suggested pieces she does not own are set apart
 * and labelled as such.
 */

export type LookPiece = { id: string; label: string; category: string | null };
export type SuggestedPiece = { name: string; note?: string };
type Photo = { url: string | null; alt: string };

const photoCache = new Map<string, { photo: Photo; until: number }>();
const CACHE_MS = 45 * 60 * 1000; // signed links last an hour

const inflight = new Map<string, Promise<void>>();

/** Fetches (once) the cover photographs for these pieces into the cache. */
function loadCoverPhotos(ids: string[]) {
  const now = Date.now();
  const missing = [...new Set(ids)].filter((id) => !((photoCache.get(id)?.until ?? 0) > now) && !inflight.has(id));
  if (missing.length) {
    const request = fetch(`/api/wardrobe-photos?ids=${encodeURIComponent(missing.join(","))}`, { cache: "no-store" })
      .then((response) => response.ok ? response.json() : { photos: {} })
      .then((body: { photos?: Record<string, Photo> }) => {
        const until = Date.now() + CACHE_MS;
        for (const id of missing) photoCache.set(id, { photo: body.photos?.[id] ?? { url: null, alt: "" }, until });
      })
      .catch(() => undefined)
      .finally(() => { for (const id of missing) inflight.delete(id); });
    for (const id of missing) inflight.set(id, request);
  }
  return Promise.all([...new Set(ids)].map((id) => inflight.get(id))).then(() => undefined);
}

/** Warm the photographs of every look in a set, so moving between looks is instant. */
export function prefetchCoverPhotos(ids: string[]) {
  if (ids.length) void loadCoverPhotos(ids.slice(0, 24));
}

function useCoverPhotos(ids: string[]) {
  const key = ids.join(",");
  const [photos, setPhotos] = useState<Record<string, Photo>>(() => {
    const now = Date.now();
    return Object.fromEntries(ids.flatMap((id) => {
      const cached = photoCache.get(id);
      return cached && cached.until > now ? [[id, cached.photo]] : [];
    }));
  });
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    const wanted = key ? key.split(",") : [];
    let active = true;
    const fromCache = () => Object.fromEntries(wanted.flatMap((id) => photoCache.has(id) ? [[id, photoCache.get(id)!.photo]] : []));
    loadCoverPhotos(wanted).then(() => {
      if (!active) return;
      setPhotos(fromCache());
      setSettled(true);
    });
    return () => { active = false; };
  }, [key]);

  return { photos, settled };
}

/** Lead garment first, then the rest of the look from head to toe. */
const ORDER: Array<[RegExp, number]> = [
  [/dress|jumpsuit|romper|gown/i, 0],
  [/top|shirt|tee|blouse|sweater|knit|cardigan|pullover|tank|bodysuit/i, 1],
  [/pant|trouser|jean|denim|skirt|short|legging/i, 2],
  [/outerwear|coat|jacket|blazer|vest|cape/i, 3],
  [/shoe|boot|sneaker|heel|sandal|flat|loafer|pump|mule/i, 4],
  [/bag|handbag|tote|clutch|purse/i, 5],
  [/jewel|accessor|scarf|belt|hat|watch/i, 6],
  [/fragrance|perfume|parfum/i, 7],
];
function rank(piece: LookPiece) {
  const text = `${piece.category ?? ""} ${piece.label}`;
  return ORDER.find(([pattern]) => pattern.test(piece.category ?? ""))?.[1]
    ?? ORDER.find(([pattern]) => pattern.test(text))?.[1]
    ?? 6;
}

function splitLabel(label: string) {
  const [designer, ...rest] = label.split(" — ");
  return rest.length ? { designer, name: rest.join(" — ") } : { designer: "", name: label };
}

function PieceFigure({
  piece,
  photo,
  settled,
  lead,
  href,
}: {
  piece: LookPiece;
  photo: Photo | undefined;
  settled: boolean;
  lead: boolean;
  href?: string;
}) {
  const { designer, name } = splitLabel(piece.label);
  const frame = (
    <div className={`relative flex items-center justify-center overflow-hidden bg-[#fbf7f0] ring-1 ring-inset ring-[#a07c45]/15 ${lead ? "aspect-square p-6 sm:aspect-[4/5] sm:p-10" : "aspect-square p-4 sm:p-5"}`}>
      {photo?.url ? (
        // Signed, private, short-lived links: rendered as-is, never re-hosted.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photo.url} alt={photo.alt || piece.label} loading="lazy" className="h-full w-full object-contain mix-blend-multiply" />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center border border-dashed border-[#a07c45]/30 text-center">
          <span className="font-serif text-3xl text-[#a07c45]/60">C</span>
          <span className="mt-2 px-3 font-serif text-sm italic text-[#7d6d72]">
            {settled ? (piece.category ?? "From your wardrobe") : "Gathering the photograph…"}
          </span>
        </div>
      )}
    </div>
  );
  return (
    <figure className="min-w-0">
      {href ? <Link href={href} className="block focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#704154]">{frame}</Link> : frame}
      <figcaption className="mt-2.5">
        {designer && <span className="block text-[.62rem] uppercase tracking-[.2em] text-[#8a6f43]">{designer}</span>}
        <span className={`block font-serif leading-snug text-[#3d2b32] ${lead ? "text-lg" : "text-[.95rem]"}`}>{name}</span>
      </figcaption>
    </figure>
  );
}

export function LookComposition({
  occasion,
  title,
  pieces,
  suggested = [],
  styling,
  pieceHref,
  actions,
  headingLevel = 3,
}: {
  occasion?: string;
  title: string;
  pieces: LookPiece[];
  suggested?: SuggestedPiece[];
  styling?: ReactNode;
  pieceHref?: (piece: LookPiece) => string;
  actions?: ReactNode;
  headingLevel?: 2 | 3 | 4;
}) {
  const ordered = [...pieces].sort((left, right) => rank(left) - rank(right));
  const { photos, settled } = useCoverPhotos(ordered.map((piece) => piece.id));
  const [lead, ...rest] = ordered;
  const Heading = `h${headingLevel}` as const;

  return (
    <article className="min-w-0" aria-label={title}>
      {occasion && <p className="text-[.68rem] uppercase tracking-[.26em] text-[#8a6f43]">{occasion}</p>}
      <Heading className="mt-2 font-serif text-[2rem] leading-[1.05] text-[#173d31] [text-wrap:balance] sm:text-[2.6rem]">{title}</Heading>

      {lead && (
        <div className="mt-6 grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_minmax(0,1fr)] sm:gap-x-6">
          <div
            className="col-span-2 sm:col-span-1 sm:[grid-row:span_var(--lead-rows)/span_var(--lead-rows)]"
            style={{ "--lead-rows": Math.max(1, Math.ceil(rest.length / 2)) } as CSSProperties}
          >
            <PieceFigure piece={lead} photo={photos[lead.id]} settled={settled} lead href={pieceHref?.(lead)} />
          </div>
          {rest.map((piece) => (
            <PieceFigure key={piece.id} piece={piece} photo={photos[piece.id]} settled={settled} lead={false} href={pieceHref?.(piece)} />
          ))}
        </div>
      )}

      {suggested.length > 0 && (
        <div className="mt-7 border-t border-[#a07c45]/20 pt-5">
          <p className="text-[.68rem] uppercase tracking-[.22em] text-[#8a6f43]">Worth considering · not in your wardrobe</p>
          <ul className="mt-3 grid gap-3 sm:grid-cols-2">
            {suggested.map((piece) => (
              <li key={piece.name} className="border border-dashed border-[#a07c45]/35 px-4 py-3">
                <span className="block font-serif text-[1.05rem] text-[#3d2b32]">{piece.name}</span>
                {piece.note && <span className="mt-1 block text-sm leading-6 text-[#6f6466]">{piece.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {styling && <div className="mt-7 max-w-[40rem] font-serif text-[1.12rem] italic leading-[1.6] text-[#704154] sm:text-[1.25rem]">{styling}</div>}
      {actions}
    </article>
  );
}

/**
 * "Wear A, B, and C. Because…" — the pieces are already pictured, so only the
 * reasoning remains beneath the composition.
 */
export function stylingFromRationale(rationale: string | null | undefined, pieces: LookPiece[]) {
  if (!rationale) return "";
  if (!/^wear\s/i.test(rationale)) return rationale;
  const lower = rationale.toLowerCase();
  const end = pieces.reduce((furthest, piece) => {
    const index = lower.indexOf(piece.label.toLowerCase());
    return index >= 0 ? Math.max(furthest, index + piece.label.length) : furthest;
  }, -1);
  if (end < 0) return rationale;
  const rest = rationale.slice(end).replace(/^\.\s*/, "").trim();
  return rest || rationale;
}
