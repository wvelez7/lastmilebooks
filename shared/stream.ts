import type { GarageBook } from "./finder";

// The stream display (/#/live): which genres and authors are in the garage boxes,
// for people watching a Whatnot show. Anyone can open it, so it only ever carries
// genres, authors and counts.

export interface StreamAuthor { name: string; books: number }
export interface StreamGenre { name: string; books: number; authors: StreamAuthor[] }
export interface StreamData { genres: StreamGenre[] }

type Book = Pick<GarageBook, "author" | "theme" | "subjects" | "quantity">;

// More than half the boxes are History, and most of that is World War II, so it gets its own screen.
function genreOf(b: Book): string {
  const theme = b.theme.trim() || "More books";
  return theme === "History" && /(^|,)\s*wwii\s*(,|$)/i.test(b.subjects) ? "World War II" : theme;
}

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
  const genres = new Map<string, { books: number; authors: Map<string, StreamAuthor> }>();
  for (const b of books) {
    if (b.quantity < 1) continue;
    const key = genreOf(b);
    const genre = genres.get(key) ?? { books: 0, authors: new Map() };
    genres.set(key, genre);
    genre.books += b.quantity;
    let name = leadName(b.author);
    // A pair goes under the first one only if they also have books of their own here.
    const first = name.split(/,? and /)[0];
    if (known.has(first.toLowerCase())) name = first;
    if (!name || /^(anonymous|unknown|various)$/i.test(name)) continue;
    const author = genre.authors.get(name.toLowerCase()) ?? { name, books: 0 };
    author.books += b.quantity;
    genre.authors.set(name.toLowerCase(), author);
  }
  return Array.from(genres, ([name, g]) => ({
    name, books: g.books,
    authors: Array.from(g.authors.values()).sort((a, b) => b.books - a.books || a.name.localeCompare(b.name)),
  })).sort((a, b) => b.books - a.books);
}

// How many authors a genre shows before the next genre gets its turn. It carries on
// from there next time round, so a long list never keeps the other genres waiting.
const TURN = 12;

export function nextAuthors(authors: StreamAuthor[], from: number): { authors: StreamAuthor[]; next: number } {
  const start = from < authors.length ? from : 0;
  // A few left over join this turn instead of getting a nearly empty one.
  const end = authors.length - start <= TURN + 4 ? authors.length : start + TURN;
  return { authors: authors.slice(start, end), next: end >= authors.length ? 0 : end };
}
