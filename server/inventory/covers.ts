import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

// Small copies of the shop's cover pictures, kept beside the database. The sheet's
// Photo addresses point at Open Library, which can take seconds to answer.

const DIR = path.join(path.dirname(process.env.DATABASE_PATH || "data.db"), "shop-covers");
const HEIGHT = 560; // twice the height of a book in the shop's rows
const MAX_BYTES = 15_000_000;

export const coverKey = (photo: string) => crypto.createHash("sha1").update(photo).digest("hex").slice(0, 16);
const fileFor = (key: string) => path.join(DIR, `${key}.webp`);

// Every key looked at so far: true is a saved picture, false is an address with no picture.
const known = new Map<string, boolean>();
try {
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of fs.readdirSync(DIR)) {
    if (f.endsWith(".webp")) known.set(f.slice(0, -5), true);
    if (f.endsWith(".none")) known.set(f.slice(0, -5), false);
  }
} catch (e) {
  console.error("[covers]", e);
}

export const hasNoPicture = (photo: string) => known.get(coverKey(photo)) === false;

const busy = new Map<string, Promise<string | null>>();

// The saved copy's path, or null when the address has no picture. Throws when it
// couldn't be fetched this time.
export function savedCover(photo: string): Promise<string | null> {
  const key = coverKey(photo);
  const was = known.get(key);
  if (was !== undefined) return Promise.resolve(was ? fileFor(key) : null);
  const job = busy.get(key) ?? save(photo, key).finally(() => busy.delete(key));
  busy.set(key, job);
  return job;
}

async function save(photo: string, key: string): Promise<string | null> {
  const none = () => {
    fs.writeFileSync(path.join(DIR, `${key}.none`), "");
    known.set(key, false);
    return null;
  };
  const res = await fetch(photo, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 404 || res.status === 410) return none();
  if (!res.ok) throw new Error(`The cover didn't download (${res.status})`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("The cover is too large");
  const image = sharp(Buffer.from(await res.arrayBuffer()));
  const { width = 0 } = await image.metadata();
  if (width < 10) return none(); // Open Library's answer for a missing cover
  const webp = await image.rotate().resize({ height: HEIGHT, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
  const file = fileFor(key);
  fs.writeFileSync(`${file}.part`, webp); // so a half-written file is never served
  fs.renameSync(`${file}.part`, file);
  known.set(key, true);
  return file;
}

// On a white square, for shopping listings and link previews. Never enlarged.
export async function squareCover(file: string): Promise<Buffer> {
  const cover = await sharp(file).resize({ width: 600, height: 600, fit: "inside", withoutEnlargement: true }).toBuffer();
  return sharp({ create: { width: 640, height: 640, channels: 3, background: "#fff" } }).composite([{ input: cover }]).jpeg({ quality: 85 }).toBuffer();
}

// Saves a few more, one at a time. An address that fails is tried again after the rest.
const failed = new Map<string, number>();
export async function saveSome(photos: string[], count: number): Promise<void> {
  const next = photos
    .filter((p) => !known.has(coverKey(p)) && (failed.get(p) ?? 0) < 5)
    .sort((a, b) => (failed.get(a) ?? 0) - (failed.get(b) ?? 0))
    .slice(0, count);
  for (const p of next) {
    try {
      await savedCover(p);
    } catch {
      failed.set(p, (failed.get(p) ?? 0) + 1);
    }
  }
}

// Some of Open Library's pictures show no cover: a plain library binding, or its stand-in
// logo. The stream display leaves those out. What was found is kept, so each is measured once.
const LOOKED = path.join(DIR, "looked.json");
const blank = new Map<string, boolean>();
try {
  for (const [key, is] of Object.entries(JSON.parse(fs.readFileSync(LOOKED, "utf8")))) blank.set(key, is === true);
} catch { /* nothing looked at yet */ }

export const isBlank = (photo: string) => blank.get(coverKey(photo)) === true;

export async function findBlank(photos: string[], count: number): Promise<void> {
  const next = Array.from(new Set(photos.map(coverKey))).filter((k) => known.get(k) && !blank.has(k)).slice(0, count);
  for (const key of next) {
    try {
      const { entropy, sharpness } = await sharp(fileFor(key)).stats();
      blank.set(key, sharpness < 0.6 || entropy < 2);
    } catch {
      blank.set(key, false); // can't be measured, so it's left alone
    }
  }
  if (next.length) fs.writeFileSync(LOOKED, JSON.stringify(Object.fromEntries(blank)));
}
