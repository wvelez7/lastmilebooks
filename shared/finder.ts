import { z } from "zod";

// The book finder (admin page at /#/finder): type what a customer wants and get
// the matching books in the garage boxes, with the box each one is in.

export type BookSize = "" | "pocket" | "full"; // blank = a paperback nobody has checked

export interface GarageBook {
  id: number;
  title: string;
  author: string;
  box: string;
  theme: string;
  format: string; // "Hardcover", "Paperback" or blank
  size: BookSize;
  subjects: string;
  notes: string;
  quantity: number;
}

export interface GarageSale {
  id: number;
  title: string;
  author: string;
  box: string;
  price: number | null;
  soldAt: string;
}

export interface FinderData {
  books: GarageBook[];
  sales: GarageSale[];
  uploadedAt: string | null;
  sheet: SheetStatus;
  photos: boolean; // the photo reader is set up
}

export interface SheetStatus {
  shareWith: string | null; // the address the sheet must be shared with
  url: string | null; // null = not connected
  syncedAt: string | null;
  problem: string | null;
  waiting: number; // sales not in the sheet yet
}

export interface SeenBook {
  title: string;
  author: string;
  format: string;
  sure: boolean;
}

export const connectSchema = z.object({ link: z.string().max(500) });
export const photoSchema = z.object({ photo: z.string().max(7_500_000) });

export const sellSchema = z.object({
  books: z.array(z.object({ id: z.number().int(), price: z.number().min(0).max(100_000).nullable() })).min(1).max(500),
});
export const sizeSchema = z.object({
  ids: z.array(z.number().int()).min(1).max(5000),
  size: z.enum(["", "pocket", "full"]),
});

// ---- Reading a request ------------------------------------------------------------

export type SizeWanted = "any" | "notPocket" | "hardcover" | "paperback" | "pocket";

export interface Request {
  size: SizeWanted;
  want: string[]; // a book must have all of these
  avoid: string[]; // and none of these
}

// Different ways to say the same thing, turned into one word. Used on the
// request and on the books, so "world war 2" finds a book marked "WWII".
const SAME: [RegExp, string][] = [
  [/\b(world war (2|ii|two)|ww ?(2|ii)|w\.w\. ?(2|ii)|(second|2nd) world war)\b/g, " wwii "],
  [/\b(world war (1|i|one)|ww ?(1|i)|w\.w\. ?(1|i)|(first|1st) world war|great war)\b/g, " wwi "],
  [/\bnon ?-?fiction\b/g, " nonfiction "],
  [/\b(sci ?-?fi|science fiction)\b/g, " scifi "],
  [/\b(old|wild|american) west\b|\b(westerns?|cowboys?)\b/g, " west "],
  [/\b(young adult|teens?|teenagers?|ya)\b/g, " youngadult "],
  [/\btrue ?-?crimes?\b/g, " truecrime "],
  [/\b(self ?-?help)\b/g, " selfhelp "],
  [/\b(planes?|airplanes?|aircraft|aviation|pilots?|air ?force|fighters?|bombers?|flying|air war)\b/g, " aviation "],
  [/\b(ships?|navy|naval|sailors?|battleships?|destroyers?|carriers?|sea war)\b/g, " naval "],
  [/\b(submarines?|subs?|u ?-?boats?)\b/g, " submarine "],
  [/\b(tanks?|panzers?|armor)\b/g, " tank "],
  [/\b(novels?|fiction)\b/g, " novel "],
  [/\b(christians?|christianity|faith|religious|religion|bible)\b/g, " faith "],
  [/\b(cooking|cookbooks?|recipes?)\b/g, " cooking "],
  [/\b(kids?|child|childrens?|children'?s)\b/g, " kids "],
  [/\b(mystery|mysteries)\b/g, " mystery "],
  [/\b(biography|biographies|memoirs?)\b/g, " biography "],
  [/\b(royals?|royalty|kings?|queens?|monarchy)\b/g, " royal "],
];

const FILLER = new Set(
  ("a an and any all are as at be but by books book for from get got have i in is it its like looking lookin me my of on or " +
    "please pls some stuff something that the their them there they thing things to want wants wanted customer customers who with " +
    "you your about anything show find need needs do does size sized he she we has also just really only good kind type about " +
    "ones one set sets lot lots related").split(" "),
);

export function plain(text: string): string {
  let t = ` ${text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’‘]/g, "'")} `;
  for (const [re, word] of SAME) t = t.replace(re, word);
  return t.replace(/'s\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

// "stories" and "story" should meet, without a real stemmer.
const root = (w: string) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

const NO = "(?:not|no|non|without|except|dont want|don't want|isn't|aren't|other than|nothing|avoid|skip)";

export function readRequest(text: string): Request {
  let t = ` ${text.toLowerCase().replace(/[’‘]/g, "'")} `;
  let size: SizeWanted = "any";
  const take = (re: RegExp, s: SizeWanted) => {
    if (!re.test(t)) return;
    t = t.replace(re, " ");
    if (size === "any") size = s;
  };
  const small = "(?:pocket(?:[ -]?(?:sized?|books?))?|mass[ -]?markets?|small|tiny|mini)(?: paperbacks?)?";
  const hard = "(?:hard ?-?(?:covers?|backs?|bounds?))";
  const soft = "(?:paper ?-?backs?|soft ?-?covers?)";
  take(new RegExp(`\\b${NO}[ -]+(?:the |any |a |in )?${small}\\b`), "notPocket");
  take(/\b(?:bigger|larger) than pocket(?:[ -]?sized?)?\b|\b(?:full|large|regular|big)[ -]?sized?\b/, "notPocket");
  take(new RegExp(`\\b${NO}[ -]+(?:the |any |a |in )?${hard}\\b`), "paperback");
  take(new RegExp(`\\b${NO}[ -]+(?:the |any |a |in )?${soft}\\b`), "hardcover");
  take(new RegExp(`\\b${hard}\\b`), "hardcover");
  take(new RegExp(`\\b${small}\\b`), "pocket");
  take(new RegExp(`\\b${soft}\\b`), "paperback");

  // Same words are swapped in before splitting on "not", so "not world war 2" stays together.
  for (const [re, word] of SAME) t = t.replace(re, word);
  const avoid: string[] = [];
  t = t.replace(new RegExp(`\\b${NO}\\s+(?:the |any |a |about )?([a-z0-9]+)(?:\\s+(?:or|and)\\s+no[rt]?\\s+([a-z0-9]+))?`, "g"), (_, a, b) => {
    for (const w of [a, b]) if (w && !FILLER.has(w)) avoid.push(root(w));
    return " ";
  });
  const want: string[] = [];
  for (const w of plain(t).split(" ")) {
    if (!w || FILLER.has(w)) continue;
    if (w === "nonfiction") avoid.push("novel");
    else if (!want.includes(root(w))) want.push(root(w));
  }
  return { size, want, avoid: Array.from(new Set(avoid)) };
}

// ---- Matching ----------------------------------------------------------------------

// Notes that point at another book, or are about selling, would match the wrong searches.
const ASIDE = /^(pair with|goes with|offer to|sell|second copy|first of two|third copy|not |check|look up|lead|slow|price sticker|sticker|dot on|same (author|series)|matches|bundle)/i;

// These boxes hold two kinds of book. The first kind is the default; the second
// has to be in the book's own subjects or notes, or every biography is true crime.
const MIXED = /\b(and true crime|and faith)\b/i;

export function searchWords(b: GarageBook): string[] {
  const notes = b.notes.split(";").map((n) => n.trim()).filter((n) => n && !ASIDE.test(n)).join(" . ");
  const words = plain([b.title, b.author, b.subjects, b.theme.replace(MIXED, ""), notes].join(" . ")).split(" ").map(root);
  // True stories sometimes share a box with fiction, so the note wins over the theme.
  return /\bnon-?fiction\b/i.test(`${b.subjects} ${b.notes}`) ? words.filter((w) => w !== "novel") : words;
}

const has = (words: string[], w: string) => words.some((x) => x === w || (w.length > 3 && x.startsWith(w)));

export type SizeAnswer = "yes" | "no" | "check"; // check = the size was never recorded

export function sizeFits(b: Pick<GarageBook, "format" | "size">, want: SizeWanted): SizeAnswer {
  const hard = b.format === "Hardcover";
  const soft = b.format === "Paperback";
  if (want === "any") return "yes";
  if (want === "hardcover") return hard ? "yes" : soft ? "no" : "check";
  if (want === "paperback") return soft ? "yes" : hard ? "no" : "check";
  if (hard) return want === "notPocket" ? "yes" : "no";
  if (b.size === "") return "check";
  return (b.size === "pocket") === (want === "pocket") ? "yes" : "no";
}

export interface Found {
  fits: GarageBook[];
  check: GarageBook[]; // match, but their size needs a look
  close: boolean; // nothing had every word, so these have the most of them
}

const boxOrder = (a: GarageBook, b: GarageBook) => a.box.localeCompare(b.box, "en", { numeric: true }) || a.title.localeCompare(b.title);

export function findBooks(books: { book: GarageBook; words: string[] }[], r: Request): Found {
  const pool = books.filter(({ book, words }) => book.quantity > 0 && !r.avoid.some((w) => has(words, w)) && sizeFits(book, r.size) !== "no");
  const scored = pool.map((p) => ({ book: p.book, score: r.want.filter((w) => has(p.words, w)).length }));
  let picked = scored.filter((s) => s.score === r.want.length);
  const close = picked.length === 0 && r.want.length > 1;
  if (close) {
    const best = Math.max(0, ...scored.map((s) => s.score));
    picked = best > 0 ? scored.filter((s) => s.score === best) : [];
  }
  const all = picked.map((s) => s.book).sort(boxOrder);
  return { fits: all.filter((b) => sizeFits(b, r.size) === "yes"), check: all.filter((b) => sizeFits(b, r.size) === "check"), close };
}

// What to send the customer: no boxes or notes, and each title once.
export function customerList(books: GarageBook[]): string {
  const lines = books.map((b) => `${b.title}${b.author ? ` by ${b.author}` : ""}${b.format ? ` (${b.format.toLowerCase()})` : ""}`);
  return Array.from(new Set(lines)).sort((a, b) => a.localeCompare(b)).join("\n");
}

// ---- Matching a photo ----------------------------------------------------------------

export interface PhotoMatch {
  seen: SeenBook;
  options: GarageBook[]; // best first; empty = not in the boxes
}

const titleWords = (t: string) => plain(t).split(" ").filter((w) => w && !["the", "a", "an", "of", "and"].includes(w)).map(root);

function alike(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const left = [...b];
  let same = 0;
  for (const w of a) {
    const i = left.indexOf(w);
    if (i >= 0) {
      same++;
      left.splice(i, 1);
    }
  }
  return (2 * same) / (a.length + b.length);
}

function score(book: GarageBook, seen: SeenBook): number {
  // A spine often leaves off the subtitle, so either form of the title will do.
  const mine = titleWords(seen.title);
  const short = titleWords(book.title.split(/[:(]/)[0]);
  const title = Math.max(alike(mine, titleWords(book.title)), alike(mine, short), alike(titleWords(seen.title.split(/[:(]/)[0]), short));
  if (title < 0.6) return 0;
  const names = (s: string) => plain(s).split(" ").filter((w) => w.length > 2);
  const [theirs, ours] = [names(seen.author), names(book.author)];
  const author = theirs.length === 0 || ours.length === 0 ? 0 : theirs.some((n) => ours.includes(n)) ? 0.3 : -0.35;
  const format = seen.format && book.format ? (seen.format === book.format ? 0.05 : -0.05) : 0;
  const total = title + author + format;
  return total >= 0.8 ? total : 0;
}

// Each copy is only offered as the first choice once, so two copies in a photo
// take two from the boxes.
export function matchPhoto(books: GarageBook[], seen: SeenBook[]): PhotoMatch[] {
  const used = new Map<number, number>();
  return seen.map((s) => {
    const ranked = books.map((book) => ({ book, points: score(book, s) })).filter((r) => r.points > 0).sort((a, b) => b.points - a.points);
    const free = ranked.filter((r) => (used.get(r.book.id) ?? 0) < r.book.quantity).slice(0, 5).map((r) => r.book);
    if (free[0]) used.set(free[0].id, (used.get(free[0].id) ?? 0) + 1);
    return { seen: s, options: free };
  });
}
