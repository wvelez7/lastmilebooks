import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";
import sharp from "sharp";
import type { OverlayOptions } from "sharp";
import { bundlePath, bundlesFrom } from "@shared/bundles";
import { DEPARTMENTS } from "@shared/shop";
import type { ShopBook } from "@shared/shop";
import { sqlite } from "../storage";
import { inventoryStore } from "./store";

// Makes one Pinterest pin for each of the next ten days. They're scheduled in Buffer, a
// tool Pinterest approves, from /shop/pins/upcoming.json. Nothing here signs in to either.
// The feeds below are the other approved way: Pinterest's own auto-publish can read them,
// one per board. Use one way or the other, or every pin posts twice.
// Keep it that way: Pinterest's guidelines forbid automation it hasn't approved, repetitive
// pins and tricks to get around its checks, and can close the account for them.
// Pins show bundles and groups of books, because a pin for a single copy is dead once it sells.

const SITE = (process.env.SITE_URL || "https://lastmilebooks.com").replace(/\/$/, "");
const DIR = path.join(path.dirname(process.env.DATABASE_PATH || "data.db"), "shop-pins");
const FONT = path.resolve("server/fonts/BricolageGrotesque-ExtraBold.ttf");
const AHEAD = 10; // days, which is also how many Buffer's free plan holds
const IN_FEED = 5; // so a feed that is connected late doesn't post a pile at once

sqlite.exec(`
  CREATE TABLE IF NOT EXISTS shop_pins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day TEXT NOT NULL,          -- in California
    board TEXT NOT NULL,
    path TEXT NOT NULL,         -- the shop page it opens
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    books TEXT NOT NULL,        -- titles pictured
    created_at TEXT NOT NULL
  );
  -- The first five were made together. This gives each its own day.
  UPDATE shop_pins SET day = date('2027-01-01', '+' || (id - 1) || ' days') WHERE day = '2026-12-31';
`);

interface Pin { id: number; day: string; board: string; path: string; title: string; description: string; books: string; created_at: string }
interface Draft { path: string; heading: string; line: string; title: string; description: string; books: ShopBook[]; covers: string[]; photo?: string }

const BOARDS: Record<string, { name: string; departments: string[] }> = {
  bundles: { name: "Used book bundles", departments: [] },
  thrillers: { name: "Thrillers and spies", departments: ["thrillers", "spies"] },
  "world-war-2": { name: "World War II books", departments: ["world-war-2", "pacific", "air-war", "ships"] },
  "historical-fiction": { name: "Historical fiction", departments: ["historical-fiction"] },
  "true-stories": { name: "Biography and history", departments: ["biography", "history"] },
};
const WEEK = ["bundles", "thrillers", "world-war-2", "historical-fiction", "bundles", "world-war-2", "true-stories"];

// How a department is named on a pin, where its own name doesn't suit.
const HEADINGS: Record<string, string> = { history: "History" };
const TOPICS: Record<string, string> = {
  thrillers: "thrillers and mysteries", spies: "spy and Cold War books", "world-war-2": "World War II books", pacific: "Pacific war books",
  "air-war": "air war books", ships: "ship and submarine books", "historical-fiction": "historical fiction", biography: "biographies and true crime", history: "history books",
};

// Covers looked at on 2027-01-01 that don't belong on a pin. Pinterest may take down Nazi
// symbols and adult or violent pictures even on history books, and a title page or blank
// binding sells nothing. These are the keys in the pictures' addresses, so a book comes
// back once its photo changes. They stay in the shop.
const SKIP = new Set((
  // symbols and sensitive subjects
  "0ed2aa789cf6f7d1 16c06ddbf169a95f 197de468652d32da 429e1a2917d9773d 45187788d8eea0c3 48d49b29f2eb127d 4bcbdc79ab4722a2 4e0951f16b4833a9 " +
  "5125a993fd04438a 6925be536f9b72da 693aef0815ed8632 71c6a9943eb2e564 7d5e450d9461e6f0 83dc20b8b2681579 93575d9ffe0f2173 953e35315b297640 " +
  "965e4aedba1591c0 987a312498c48e77 ab6e94196c2f4197 bb0987fddec654a2 be7f339c583f9784 bf349a5984ad0425 bfcac37abe1177b3 bfe844231a790d9b " +
  "c177f3e962bffb32 c32e57c0027b06fe c70160cbaf1a8b2e c7ded52f6d51499d cccfa11808fcfef3 d72389f2c8b8f6f0 dba017170428ca60 dc1df10699679129 " +
  "ef9ce35f7bd521fc f70cab24f708c716 " +
  // title pages, blank bindings and "no image" pictures
  "0872ad0bfd3944e4 0ab15fdba01df271 0aecf655309a43ad 0c41f09fd06ce4f7 1aaa1e5004bd2d4c 1ca06ac2081fb183 1d35590e469e61a1 1d465118aef5e0ec " +
  "2bf9882114a8eb41 2c89a4c79de2f543 2d8f2cf406bdc682 2eea3137dc9d022c 3167a28b7bb2ee16 3655ddb82901acff 39309f2a1d1d476d 4469a48462663a75 " +
  "462170dad0653300 47a77232bd22e0f7 49ef81edc72b5977 5143d8879f91cd5b 53db88239db588e8 58a532d38fb2c22f 5b58e3ca7a474661 5c208a7b85ff7b3d " +
  "5c36de1210d8d86a 5fb12cea333888ab 64154126e9d6f34e 687d25d2fa2f0c74 6c89e47dd081b276 6f698afbd3923a1c 7c2ab3f0f0052bf3 806b4677ec71ccb2 " +
  "877ede2a85b24dc3 87f2ad326cf0494f 8b873590dd13cd31 8e3070fa8a90ef8e 8e605c388618b4ec 8ff404efa70f8de1 91060dc0f4395aaa 91d8a8c0b26f9d6e " +
  "920e0d3aaf76da2a 928acdfba2cfc8ab 92af78410ced8219 9605ec1bba3fa5b2 9f75eed82044005e af7d9129f4b8abdb b0f49886f4b35afa b5977be339485f9c " +
  "ba970eeb7b351327 bac86ab944ef1325 bdf5e7f440d601e2 ce59fbc0f8015c31 d02ad66776746d3a d8a7945daad8837c df16c896a3bde2b3 e3be4c98c557db8b " +
  "e44c9ee904910b80 e7d0a795b1af7e4c e880376d448811c3 e9370c58bb67c35e eb2f5ea832db3d9e eb44e327368e004b f53959db197c2b84 f5b1465e0d9cae75 " +
  "f85acc755ecea8fa "
).split(" "));
const SENSITIVE = /\b(hitler|nazi|reich|swastika|f(ü|ue?)hrer|gestapo|auschwitz|holocaust)/i; // for books added later

async function plain(file: string): Promise<boolean> {
  const { entropy, sharpness } = await sharp(file).stats();
  return entropy < 3.4 || sharpness < 0.7;
}

// Wes's own photos of the stock, each used once. Every third pin is one while they last.
// To add one, crop it to 1000 by 700 and keep out faces, addresses and the symbols above.
const PHOTOS = [
  {
    file: "history-stack.jpg", board: "historical-fiction", path: "/shop/books/historical-fiction", heading: "Historical fiction, one stack at a time", line: "Used books, $3 to $5 each",
    title: "A stack of used historical fiction and royal history",
    description: "One of our stacks, photographed while sorting: novels and history with plenty of kings, queens and cathedrals. Each copy is one of a kind, so see the page for what's in stock today.",
  },
  {
    file: "pacific-box.jpg", board: "world-war-2", path: "/shop/books/pacific", heading: "Inside a box of Pacific war paperbacks", line: "Used books, $3 to $5 each",
    title: "A box of used Pacific war paperbacks",
    description: "A look inside one of our boxes: vintage paperbacks about Midway, Guadalcanal, Leyte and the carrier war. Each copy is one of a kind, so see the page for what's in stock today.",
  },
  {
    file: "paperback-stacks.jpg", board: "true-stories", path: "/shop/books/history", heading: "Fresh from the sorting table", line: "Used history books, $3 to $5 each",
    title: "Used history paperbacks on our sorting table",
    description: "Paperbacks on the table where we sort every donated book by hand, from Dickens to the war in the Pacific. Each copy is one of a kind, so see the page for what's in stock today.",
  },
];

type Cover = (b: ShopBook) => Promise<string | null>; // the saved picture's path

// The books that have a saved picture, up to six.
async function pictured(books: ShopBook[], cover: Cover): Promise<Pick<Draft, "books" | "covers">> {
  const got: Pick<Draft, "books" | "covers"> = { books: [], covers: [] };
  const fit = books.filter((b) => !SENSITIVE.test(b.title) && !SKIP.has(b.photo?.split("?v=")[1] ?? ""));
  for (const b of fit.slice(0, 20)) {
    const file = await cover(b).catch(() => null);
    if (!file || await plain(file)) continue;
    got.books.push(b);
    got.covers.push(file);
    if (got.books.length === 6) break;
  }
  return got;
}

// Least recently pinned first. Places never pinned keep their order.
function oldestFirst<T>(list: T[], pathOf: (t: T) => string): T[] {
  const last = new Map((sqlite.prepare("SELECT path, MAX(id) AS id FROM shop_pins GROUP BY path").all() as { path: string; id: number }[]).map((r) => [r.path, r.id]));
  return [...list].sort((a, b) => (last.get(pathOf(a)) ?? 0) - (last.get(pathOf(b)) ?? 0));
}

async function bundleDraft(books: ShopBook[], cover: Cover): Promise<Draft | null> {
  for (const b of oldestFirst(bundlesFrom(books), bundlePath)) {
    const shown = await pictured(b.books, cover);
    if (shown.books.length < 4) continue;
    return {
      ...shown, path: bundlePath(b), heading: b.name, line: `A set of ${b.books.length} used books`,
      title: `${b.name}: a set of ${b.books.length} used books`,
      description: `${b.about} Includes ${shown.books.slice(0, 3).map((x) => x.title).join(", ")} and more. Most of our sets ship free in the US. Books can swap as copies sell, so the page shows what's in the set today.`,
    };
  }
  return null;
}

async function departmentDraft(board: string, books: ShopBook[], cover: Cover): Promise<Draft | null> {
  const seen = new Map<string, number>();
  for (const r of sqlite.prepare("SELECT books FROM shop_pins").all() as { books: string }[]) for (const t of JSON.parse(r.books) as string[]) seen.set(t, (seen.get(t) ?? 0) + 1);
  const ww2 = DEPARTMENTS.find((d) => d.slug === "world-war-2")!;
  const departments = DEPARTMENTS.filter((d) => BOARDS[board].departments.includes(d.slug));
  for (const d of oldestFirst(departments, (d) => `/shop/books/${d.slug}`)) {
    // World War II has its own board, so the history pins show the rest.
    const mixed = books.filter((b) => d.has(b) && (d.slug !== "history" || !ww2.has(b)))
      .map((b) => ({ b, n: seen.get(b.title) ?? 0, r: Math.random() })).sort((x, y) => x.n - y.n || x.r - y.r).map((x) => x.b);
    const authors = new Set<string>();
    const varied = mixed.filter((b) => !authors.has(b.author) && authors.add(b.author)); // one each
    const shown = await pictured(varied, cover);
    if (shown.books.length < 4) continue;
    const names = shown.books.map((b) => b.author).filter((a) => a.includes(" ") && a.length < 25 && !/[\d(),;&/]/.test(a) && !/ and /.test(a)).slice(0, 2);
    const topic = TOPICS[d.slug];
    return {
      ...shown, path: `/shop/books/${d.slug}`, heading: HEADINGS[d.slug] ?? d.name, line: "Used books, $3 to $5 each",
      title: `Used ${topic}${names.length ? ` by ${names.join(", ")} and more` : ""}`.slice(0, 100),
      description: `Secondhand ${topic} for $3 to $5 each, such as ${shown.books.slice(0, 3).map((x) => x.title).join(", ")}. Most are single copies, so the page shows what's in stock today. Free US shipping on orders of $30 or more.`,
    };
  }
  return null;
}

// ---- The picture -------------------------------------------------------------------------

const W = 1000, H = 1500, TOP = 400, BOTTOM = 130;
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Words as a picture. The font comes from a file, so it doesn't matter what the server has.
// `size` is the height of the letters in pixels, and words too tall for `height` shrink to fit.
async function words(text: string, color: string, size: number, width: number, height = H) {
  for (let px = size; ; px -= 4) {
    const { data, info } = await sharp({
      text: { text: `<span foreground="${color}">${escape(text)}</span>`, font: `Bricolage Grotesque ExtraBold ${px}`, fontfile: FONT, width, dpi: 72, rgba: true, align: "centre" },
    }).png().toBuffer({ resolveWithObject: true });
    if ((info.height <= height && info.width <= width) || px <= 24) return { data, width: info.width, height: info.height };
  }
}

export async function drawPin(d: Pick<Draft, "heading" | "line" | "covers" | "photo">): Promise<Buffer> {
  const centered = (w: { data: Buffer; width: number; height: number }, top: number): OverlayOptions => ({ input: w.data, left: Math.round((W - w.width) / 2), top: Math.round(top) });
  const band = (height: number, background: string) => sharp({ create: { width: W, height, channels: 3, background } }).png().toBuffer();
  const heading = await words(d.heading, "#ffffff", 96, W - 120, 220);
  const line = await words(d.line, "#ffd9cf", 46, W - 120);
  const foot = await words("lastmilebooks.com/shop", "#ffffff", 48, W - 120);
  const block = heading.height + 34 + line.height;
  const layers: OverlayOptions[] = [
    { input: await band(TOP, "#141f34"), left: 0, top: 0 }, { input: await band(BOTTOM, "#c5371b"), left: 0, top: H - BOTTOM },
    centered(heading, (TOP - block) / 2), centered(line, (TOP - block) / 2 + heading.height + 34), centered(foot, H - BOTTOM + (BOTTOM - foot.height) / 2),
  ];
  if (d.photo) {
    const offer = await words("Free US shipping from $30", "#141f34", 60, W - 120);
    layers.push({ input: path.resolve("server/pin-photos", d.photo), left: 0, top: TOP }, centered(offer, TOP + 700 + (H - BOTTOM - TOP - 700 - offer.height) / 2));
    return sharp({ create: { width: W, height: H, channels: 3, background: "#eef1f6" } }).composite(layers).jpeg({ quality: 88 }).toBuffer();
  }
  const rows = d.covers.length === 4 ? [2, 2] : d.covers.length === 5 ? [3, 2] : [3, 3];
  const cellW = 300, cellH = (H - TOP - BOTTOM - 40) / 2;
  let i = 0;
  for (const [row, n] of Array.from(rows.entries())) {
    for (let col = 0; col < n; col++) {
      const { data, info } = await sharp(d.covers[i++]).resize({ width: 272, height: Math.floor(cellH) - 40, fit: "inside" })
        .flatten({ background: "#fff" }).png().toBuffer({ resolveWithObject: true });
      layers.push({ input: data, left: Math.round(W / 2 + (col - (n - 1) / 2) * cellW - info.width / 2), top: Math.round(TOP + 20 + row * cellH + (cellH - info.height) / 2) });
    }
  }
  return sharp({ create: { width: W, height: H, channels: 3, background: "#eef1f6" } }).composite(layers).jpeg({ quality: 88 }).toBuffer();
}

// ---- One for each day ---------------------------------------------------------------------------

const california = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", ...options }).format(new Date());

async function makePin(board: string, day: string, books: ShopBook[], cover: Cover): Promise<boolean> {
  const draft = await (board === "bundles" ? bundleDraft(books, cover) : departmentDraft(board, books, cover));
  if (!draft) return false;
  await publish(draft, board, day);
  return true;
}

async function publish(draft: Draft, board: string, day: string): Promise<void> {
  const picture = await drawPin(draft);
  fs.mkdirSync(DIR, { recursive: true });
  // The row is undone if the picture can't be written.
  sqlite.transaction(() => {
    const { lastInsertRowid } = sqlite.prepare("INSERT INTO shop_pins (day, board, path, title, description, books, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(day, board, draft.path, draft.title, draft.description, JSON.stringify(draft.books.map((b) => b.title)), new Date().toISOString());
    fs.writeFileSync(path.join(DIR, `${lastInsertRowid}.jpg`), picture);
  })();
  console.log(`[pins] made "${draft.title}" for ${BOARDS[board].name}`);
}

const today = () => california({ year: "numeric", month: "2-digit", day: "2-digit" });

export async function makePins(all: ShopBook[], cover: Cover): Promise<void> {
  const books = all.filter((b) => b.photo && b.quantity > 0);
  if (books.length < 20) return; // the sheet hasn't loaded
  for (let ahead = 0; ahead < AHEAD; ahead++) {
    const day = new Date(Date.parse(today()) + ahead * 86_400_000).toISOString().slice(0, 10);
    if (!sqlite.prepare("SELECT 1 FROM shop_pins WHERE day = ?").get(day)) await makeDay(day, books, cover);
  }
}

async function makeDay(day: string, books: ShopBook[], cover: Cover): Promise<void> {
  const { n } = sqlite.prepare("SELECT COUNT(*) AS n FROM shop_pins").get() as { n: number };
  const photo = PHOTOS.find((p) => !sqlite.prepare("SELECT 1 FROM shop_pins WHERE title = ?").get(p.title));
  if (photo && n % 3 === 0) return publish({ ...photo, photo: photo.file, books: [], covers: [] }, photo.board, day);
  for (let i = 0; i < WEEK.length; i++) if (await makePin(WEEK[(n + i) % WEEK.length], day, books, cover)) return;
}

export function startPins(books: () => ShopBook[], cover: Cover): void {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await makePins(books(), cover);
    } catch (e) {
      console.error("[pins]", e);
      inventoryStore.log("error", `A Pinterest pin wasn't made: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };
  setTimeout(run, 60_000);
  setInterval(run, 60 * 60_000);
}

// ---- What Pinterest reads ------------------------------------------------------------------

const xml = (s: string) => escape(s).replace(/"/g, "&quot;");

const pictureOf = (p: Pin) => `${SITE}/shop/pins/${p.id}.jpg`;
const linkOf = (p: Pin) => `${SITE}${p.path}?utm_source=pinterest&utm_medium=social&utm_campaign=${p.board}`;

// What to schedule in Buffer, a pin a day.
const upcoming = () => (sqlite.prepare("SELECT * FROM shop_pins WHERE day >= ? ORDER BY day").all(today()) as Pin[])
  .map((p) => ({ day: p.day, board: BOARDS[p.board].name, title: p.title, description: p.description, link: linkOf(p), image: pictureOf(p) }));

function feed(board: string): string {
  const pins = sqlite.prepare("SELECT * FROM shop_pins WHERE board = ? AND day <= ? ORDER BY id DESC LIMIT ?").all(board, today(), IN_FEED) as Pin[];
  const items = pins.map((p) => {
    const picture = pictureOf(p);
    const size = fs.statSync(path.join(DIR, `${p.id}.jpg`), { throwIfNoEntry: false })?.size ?? 0;
    const link = xml(linkOf(p));
    return `<item>
<title>${xml(p.title)}</title>
<description>${xml(p.description)}</description>
<link>${link}</link>
<guid isPermaLink="false">lastmilebooks-pin-${p.id}</guid>
<pubDate>${new Date(p.created_at).toUTCString()}</pubDate>
<enclosure url="${picture}" length="${size}" type="image/jpeg"/>
<media:content url="${picture}" medium="image" type="image/jpeg" width="${W}" height="${H}"/>
</item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
<title>${xml(`Last Mile Books: ${BOARDS[board].name}`)}</title>
<link>${SITE}/shop</link>
<description>Used books for $3 to $5 from Last Mile Books</description>
<language>en-us</language>
${items.join("\n")}
</channel></rss>
`;
}

// Goes before the shop's own pages, which answer everything under /shop.
export function registerPins(app: Express): void {
  app.get("/shop/pins/:file", (req, res, next) => {
    const file = String(req.params.file);
    if (file === "upcoming.json") return res.set("Cache-Control", "no-cache").json(upcoming());
    const board = file.replace(/\.xml$/, "");
    if (file.endsWith(".xml") && Object.hasOwn(BOARDS, board)) return res.set("Cache-Control", "no-cache").type("application/rss+xml").send(feed(board));
    const picture = /^\d+\.jpg$/.test(file) && path.join(DIR, file);
    if (!picture || !fs.existsSync(picture)) return next();
    res.set("Cache-Control", "public, max-age=2592000").type("jpeg").send(fs.readFileSync(picture));
  });
}
