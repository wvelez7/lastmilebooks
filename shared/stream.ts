import type { GarageBook } from "./finder";
import { popularity } from "./popular";

// The stream display (/#/live): the genres, authors, titles and covers in the garage boxes,
// for people watching a Whatnot show. Anyone can open it, so it carries nothing else.

export const SHOWS = [
  { slug: "history", name: "History Show" },
  { slug: "kids", name: "Kids & Educational" },
  { slug: "dvds", name: "DVDs & Blu-rays" },
  { slug: "fiction", name: "Thrillers, Mysteries & Fiction" },
  { slug: "all", name: "Everything" },
] as const;
export type ShowSlug = (typeof SHOWS)[number]["slug"];

export interface StreamTitle { title: string; cover: string | null; popular: number }
export interface StreamAuthor { name: string; titles: StreamTitle[] } // a blank name = only the title is known
export interface StreamGenre { name: string; shows: ShowSlug[]; authors: StreamAuthor[] }
export interface StreamData { genres: StreamGenre[] }

type Book = Pick<GarageBook, "title" | "author" | "theme" | "format" | "subjects" | "quantity"> & { cover: string | null };
interface Place { genre: string; shows: ShowSlug[] }

// ---- Which genre and shows a book belongs to ------------------------------------------------

// The sheet's Subjects, most telling first, so a book about submarines in the Pacific
// goes under submarines and no book comes round twice.
const HISTORY: [string, string[]][] = [
  ["Submarines", ["submarines"]],
  ["War in the Pacific", ["pacific", "pearl harbor", "burma"]],
  ["The Holocaust", ["holocaust"]],
  ["War in the air", ["air war", "air force", "aviation"]],
  ["Ships and the sea", ["naval", "ships", "titanic"]],
  ["Spies and the Cold War", ["espionage", "cold war"]],
  ["World War II", ["wwii", "nazis"]],
  ["Vietnam and Korea", ["vietnam", "korean war"]],
  ["World War I", ["wwi"]],
  ["Modern wars", ["gulf war", "iraq war", "iran", "terrorism", "special forces", "bosnia", "israel"]],
  ["American West", ["american west", "native americans"]],
  ["Presidents and politics", ["presidents", "politics"]],
  ["Royals", ["royals"]],
  ["Ancient history and explorers", ["ancient history", "ancient egypt", "ancient mysteries", "medieval", "explorers"]],
];
const WARS = ["Submarines", "War in the Pacific", "The Holocaust", "War in the air", "Ships and the sea", "Spies and the Cold War", "World War II", "Vietnam and Korea", "World War I", "Modern wars"];
// Shelved with History, but not history.
const LEARNING = ["travel", "reference", "nature", "animals", "space", "faith", "architecture", "paranormal"];

function placeOf(b: Book): Place {
  const theme = b.theme.trim();
  const subjects = b.subjects.toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const about = (words: string[]) => words.some((w) => subjects.includes(w));

  if (/\b(dvds?|blu-? ?rays?|movies?)\b/i.test(`${theme} ${b.format}`)) {
    const kind = b.subjects.split(",")[0].trim();
    return { genre: kind ? kind[0].toUpperCase() + kind.slice(1) : /blu/i.test(`${theme} ${b.format}`) ? "Blu-rays" : "DVDs", shows: ["dvds"] };
  }
  if (theme === "History") {
    const found = HISTORY.find(([, words]) => about(words))?.[0];
    if (about(["novel", "mystery", "classics"])) {
      if (found && WARS.includes(found)) return { genre: "War novels", shows: ["history", "fiction"] };
      return about(["mystery"]) ? { genre: "Thriller and mystery", shows: ["fiction"] } : { genre: "General fiction", shows: ["fiction"] };
    }
    if (found) return { genre: found, shows: ["history"] };
    return about(LEARNING) ? { genre: "Nature, travel and reference", shows: ["kids"] } : { genre: "More history", shows: ["history"] };
  }
  if (/^biography/i.test(theme)) return { genre: theme, shows: ["history"] };
  if (/^historical fiction/i.test(theme)) return { genre: theme, shows: ["history", "fiction"] };
  if (/\b(kids?|child|young adult|educat|hobby|art|craft|self-help|cook|science\b(?! fiction)|reference|travel|nature)/i.test(theme)) return { genre: theme, shows: ["kids"] };
  if (/\b(thriller|myster|fiction|romance|fantasy|sci-?fi|horror|novel|classic)/i.test(theme)) return { genre: theme, shows: ["fiction"] };
  return { genre: theme || "More books", shows: [] }; // in Everything, and can be ticked into any show
}

// ---- Authors ----------------------------------------------------------------------------------

// "Clive Cussler with Jack Du Brul" and "Edited by Lee Child" go under the name people know.
function leadName(author: string): string {
  return author
    .replace(/^(?:(?:edited|selected|created|compiled) by|(?:general )?editor:)\s+/i, "")
    .replace(/,? (?:with|writing as|edited by) .*$/i, "")
    .replace(/, (?:M\.?D|Ph\.?D)\.?$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function streamGenres(books: Book[]): StreamGenre[] {
  const known = new Set(books.map((b) => leadName(b.author).toLowerCase()));
  const genres = new Map<string, { shows: Set<ShowSlug>; books: number; authors: Map<string, StreamAuthor> }>();
  for (const b of books) {
    if (b.quantity < 1) continue;
    const { genre: name, shows } = placeOf(b);
    const genre = genres.get(name) ?? { shows: new Set(), books: 0, authors: new Map() };
    genres.set(name, genre);
    shows.forEach((s) => genre.shows.add(s));
    genre.books++;
    let who = leadName(b.author);
    // A pair goes under the first one only if they also have books of their own here.
    const first = who.split(/,? and /)[0];
    if (known.has(first.toLowerCase())) who = first;
    if (/^(anonymous|unknown|various)$/i.test(who)) who = "";
    const key = who ? who.toLowerCase() : `title:${b.title.toLowerCase()}`;
    const author = genre.authors.get(key) ?? { name: who, titles: [] };
    // "Pegasus Bridge" and "Pegasus Bridge: June 6, 1944" are the same book.
    const same: StreamTitle | undefined = author.titles.find((t: StreamTitle) => t.title === b.title || t.title.startsWith(`${b.title}:`) || b.title.startsWith(`${t.title}:`));
    if (same) same.cover ??= b.cover;
    else author.titles.push({ title: b.title, cover: b.cover, popular: popularity(b.title, who) });
    genre.authors.set(key, author);
  }
  const best = (a: StreamAuthor) => a.titles[0].popular;
  for (const g of Array.from(genres.values())) for (const a of Array.from(g.authors.values())) a.titles.sort((x, y) => y.popular - x.popular || Number(!!y.cover) - Number(!!x.cover));
  return Array.from(genres)
    .sort(([, a], [, b]) => b.books - a.books)
    .map(([name, g]) => ({
      name, shows: Array.from(g.shows),
      authors: Array.from(g.authors.values()).sort((a, b) => best(b) - best(a) || b.titles.length - a.titles.length || (a.name || a.titles[0].title).localeCompare(b.name || b.titles[0].title)),
    }));
}

// ---- Taking turns -------------------------------------------------------------------------------

const AT_ONCE = 3; // titles by one author, so 18 by the same one don't fill the screen

export interface StreamRow { name: string; titles: string[]; covers: string[] }

// The next part of a genre's list, before another genre gets its turn. It carries on
// from there next time round. Authors with more titles come back after everyone else.
export function nextPart(authors: StreamAuthor[], from: number): { rows: StreamRow[]; next: number } {
  const parts: StreamAuthor[] = [];
  const most = Math.max(0, ...authors.map((a) => a.titles.length));
  for (let i = 0; i < most; i += AT_ONCE) {
    for (const a of authors) if (a.titles.length > i) parts.push({ name: a.name, titles: a.titles.slice(i, i + AT_ONCE) });
  }
  const start = from < parts.length ? from : 0;
  // A few left over join this turn instead of getting a nearly empty one.
  const end = parts.length - start <= 8 ? parts.length : start + 6;
  return { rows: mixed(parts.slice(start, end)), next: end >= parts.length ? 0 : end };
}

// Half the rows get covers, the likeliest sellers first, and take turns with plain rows.
function mixed(parts: StreamAuthor[]): StreamRow[] {
  const best = (a: StreamAuthor) => Math.max(0, ...a.titles.filter((t) => t.cover).map((t) => t.popular));
  const pictured = new Set(parts.filter((a) => a.titles.some((t) => t.cover)).sort((a, b) => best(b) - best(a)).slice(0, Math.ceil(parts.length / 2)));
  const row = (a: StreamAuthor): StreamRow => {
    const covers = pictured.has(a) ? a.titles.filter((t) => t.cover).map((t) => t.cover!) : [];
    return { name: a.name, titles: a.titles.map((t) => t.title), covers: best(a) > 0 ? covers : covers.slice(0, 1) };
  };
  const [pictures, plain] = [parts.filter((a) => pictured.has(a)), parts.filter((a) => !pictured.has(a))];
  const rows: StreamRow[] = [];
  for (let i = 0; i < Math.max(pictures.length, plain.length); i++) {
    if (pictures[i]) rows.push(row(pictures[i]));
    if (plain[i]) rows.push(row(plain[i]));
  }
  return rows;
}
