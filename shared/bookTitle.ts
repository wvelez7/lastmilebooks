// Finding a book by its title when a listing has no ISBN.

const SMALL_WORDS = new Set(["a", "an", "and", "the", "of", "in", "on", "at", "to", "for", "by", "or", "with", "from"]);

function wordsOf(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f'\u2019]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const strongWords = (text: string) => wordsOf(text).filter((w) => !SMALL_WORDS.has(w));

function surname(author: string): string | null {
  // "Buell, Harold L." or "Harold L. Buell"
  const [first, rest] = author.split(",");
  const names = wordsOf(rest === undefined ? author : first).filter((w) => w.length > 1 && !/^(jr|sr|ii|iii)$/.test(w));
  return names.length ? names[names.length - 1] : null;
}

// What to search for: the title without its subtitle, plus the author's surname.
// null when that's too vague to tell one book from another ("Dragon").
export function titleSearchWords(title: string, author: string | null): string[] | null {
  const main = strongWords(title.split(/[:(\[]| - /)[0]);
  const words = main.length >= 2 ? main : strongWords(title).slice(0, 6);
  const name = author ? surname(author) : null;
  const all = Array.from(new Set(name ? [...words, name] : words)).slice(0, 10);
  return all.length >= 2 ? all : null;
}

// Every word has to be there, and it can't be a bundle or something other than the book.
export function looksLikeSameBook(listing: string, words: string[]): boolean {
  const has = new Set(wordsOf(listing));
  if (!words.every((w) => has.has(w))) return false;
  const other = ["lot", "lots", "bundle", "set", "dvd", "vhs", "cd", "audiobook", "audio", "poster", "magazine"];
  return !other.some((w) => has.has(w) && !words.includes(w));
}
