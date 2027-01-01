import { Star, Truck } from "lucide-react";
import { useState } from "react";
import type { StreamRow } from "@shared/stream";

// The TV shopping look of the stream display (/#/live). Sizes are in em, from a base set
// on the page, so everything grows with the screen it's on.

export interface TvColor { deep: string; bright: string }
export const DISPLAY = "font-['Bricolage_Grotesque',system-ui,sans-serif]";
const GOLD = "#ffc93c";

export function LiveBar({ show, className }: { show: string; className: string }) {
  return (
    <div className={`items-center gap-[0.7em] ${className}`}>
      <span className="flex items-center gap-[0.4em] rounded-[0.25em] bg-[#e11d2e] px-[0.55em] py-[0.15em] text-[1.15em] font-extrabold tracking-wider text-white">
        <span className="h-[0.55em] w-[0.55em] animate-pulse rounded-full bg-white" />LIVE
      </span>
      <span className={`${DISPLAY} whitespace-nowrap text-[1.35em] font-extrabold leading-none`}>Last Mile Books</span>
      <span className="ml-auto hidden whitespace-nowrap text-[1.05em] font-semibold opacity-90 landscape:block">{show}</span>
    </div>
  );
}

// "$8 for 5 books" becomes a big $8 with the rest beside it. Anything else is shown as typed.
export function Prices({ promos }: { promos: string[] }) {
  const size = promos.length > 2 ? "text-[0.68em]" : "text-[1em]";
  return (
    <div className={`flex flex-wrap gap-[0.5em] landscape:flex-col landscape:gap-[0.7em] ${size}`}>
      {promos.map((text) => {
        const [, amount, rest] = /^(\$\d+(?:\.\d\d)?)\s+(.+)$/.exec(text) ?? [];
        return (
          <p key={text} className={`${DISPLAY} relative flex items-center gap-[0.4em] overflow-hidden rounded-[0.5em] bg-gradient-to-br from-[#f0263a] to-[#b30d22] px-[0.6em] py-[0.25em] text-white shadow-lg landscape:px-[0.8em] shadow-black/25`}>
            {amount ? (
              <>
                <span className="text-[2.6em] font-extrabold leading-none tracking-tight landscape:text-[4.9em]">{amount}</span>
                <span className="text-[1.15em] font-bold leading-[1.05] landscape:text-[1.95em]">{rest}</span>
              </>
            ) : (
              <span className="text-[1.5em] font-extrabold leading-tight landscape:text-[2.1em]">{text}</span>
            )}
            <span className="stream-shine absolute inset-y-0 -left-1/2 w-1/3 bg-gradient-to-r from-transparent via-white/40 to-transparent" aria-hidden />
          </p>
        );
      })}
    </div>
  );
}

export function Shipping({ thing }: { thing: string }) {
  return (
    <p className="flex items-center gap-[0.6em] px-[1.1em] py-[0.55em] text-[1.05em] font-bold leading-[1.15] text-black landscape:px-[1.2em] landscape:py-[0.7em] landscape:text-[1.3em]" style={{ backgroundColor: GOLD }}>
      <Truck className="h-[1.5em] w-[1.5em] shrink-0" aria-hidden />
      <span>Buy more {thing} to save on shipping</span>
    </p>
  );
}

// One book with room for a sentence, or up to three by the same author side by side.
export function BookCard({ row, flip, color }: { row: StreamRow; flip: boolean; color: TvColor }) {
  const [broken, setBroken] = useState<string[]>([]);
  const books = row.titles.filter((t) => !broken.includes(t.cover)); // no picture, no book
  if (books.length === 0) return null;
  // One shape for all, so nothing moves when a picture arrives.
  const cover = (src: string) => (
    <img src={src} alt="" onError={() => setBroken((b) => [...b, src])} className="aspect-[2/3] w-full rounded-[0.3em] bg-black/10 object-cover shadow-[0_0.5em_1em_rgba(0,0,0,0.4)] ring-1 ring-black/10" />
  );
  const card = "mb-[1.1em] rounded-[1em] bg-white p-[1.1em] text-[#14161c] shadow-[0_0.6em_1.6em_rgba(0,0,0,0.3)] [overflow-wrap:anywhere]";
  if (books.length === 1) {
    const [book] = books;
    return (
      <li className={`${card} flex items-center gap-[1.3em] ${flip ? "flex-row-reverse" : ""}`}>
        <div className="w-[36%] max-w-[10.5em] shrink-0">{cover(book.cover)}</div>
        <div className="min-w-0 flex-1">
          {row.about && (
            <p className="mb-[0.5em] inline-flex items-center gap-[0.35em] rounded-full px-[0.7em] py-[0.15em] text-[0.95em] font-bold" style={{ backgroundColor: GOLD }}>
              <Star className="h-[0.95em] w-[0.95em] fill-current" aria-hidden />Featured
            </p>
          )}
          <p className={`${DISPLAY} text-balance text-[1.6em] font-extrabold leading-[1.08] landscape:text-[2.05em]`}>{book.title}</p>
          {row.name && <p className="mt-[0.25em] text-[1.25em] font-bold leading-tight landscape:text-[1.55em]" style={{ color: color.deep }}>{row.name}</p>}
          {row.about && <p className="mt-[0.5em] text-[1.05em] leading-[1.3] text-[#3a3f4b] landscape:text-[1.3em]">{row.about}</p>}
        </div>
      </li>
    );
  }
  return (
    <li className={card}>
      <p className={`${DISPLAY} mb-[0.45em] text-[1.6em] font-extrabold leading-tight landscape:text-[2.05em]`} style={{ color: color.deep }}>{row.name}</p>
      <div className="flex gap-[1em]">
        {books.map((t) => (
          <div key={t.cover} className="min-w-0 max-w-[10em] flex-1">
            {cover(t.cover)}
            <p className="mt-[0.5em] line-clamp-2 text-[0.95em] font-bold leading-[1.2] landscape:text-[1.15em]">{t.title}</p>
          </div>
        ))}
      </div>
    </li>
  );
}

export const INTRO_MS = 4200; // as long as stream-intro in index.css

// The title screen between genres.
export function Intro({ genre, covers, color }: { genre: string; covers: string[]; color: TvColor }) {
  const middle = (covers.length - 1) / 2;
  return (
    <div className="stream-intro pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-[2em] overflow-hidden text-center" style={{ background: `radial-gradient(circle at 50% 35%, ${color.bright}, ${color.deep} 75%)` }} aria-hidden>
      <div className="flex justify-center">
        {covers.map((src, i) => (
          <div key={src} className="-mx-[1.1em] w-[7em] landscape:w-[9.5em]" style={{ transform: `translateY(${Math.abs(i - middle) * 0.9}em) rotate(${(i - middle) * 7}deg)`, zIndex: 10 - Math.abs(i - middle) }}>
            <img src={src} alt="" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} className="stream-deal aspect-[2/3] w-full rounded-[0.3em] object-cover shadow-[0_0.8em_1.6em_rgba(0,0,0,0.5)]" style={{ animationDelay: `${150 + i * 130}ms` }} />
          </div>
        ))}
      </div>
      <div>
        <p className="text-[1.5em] font-bold uppercase tracking-[0.2em]" style={{ color: GOLD }}>Now showing</p>
        <p className={`${DISPLAY} text-balance px-[0.4em] text-[3.2em] font-extrabold leading-none landscape:text-[4.4em]`}>{genre}</p>
      </div>
    </div>
  );
}
