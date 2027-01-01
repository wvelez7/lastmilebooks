import type { Express } from "express";
import { BUNDLES_TITLE, bundlePageTitle, bundlePath, bundlesFrom, isBundle } from "@shared/bundles";
import type { Bundle } from "@shared/bundles";
import { bookPageTitle, bookPath, DEPARTMENTS, FREE_SHIPPING_FROM, listPageTitle, RETURNS, SHOP_TITLE, shippingFor } from "@shared/shop";
import type { ShopBook } from "@shared/shop";
import { sqlite } from "../storage";

// What search engines and link previews get from the shop: each
// page's title, words and product details in the HTML itself, and a sitemap. The
// browser then swaps in the full page (client/src/pages/Shop.tsx).
// Books with no picture stay out of all lists, as they do in the shop.

const SITE = (process.env.SITE_URL || "https://lastmilebooks.com").replace(/\/$/, "");
// Not a secret: Bing and others read it from the site to see that the site sent the list.
const INDEXNOW_KEY = "f93c971c76962631d0a6838910740f3b";

export interface ServerPage {
  title: string;
  description: string;
  path: string;
  html: string; // goes in <main>
  image?: string;
  data?: object[]; // schema.org
  hidden?: boolean; // kept out of search engines
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const amount = (cents: number) => (cents / 100).toFixed(2);
const WRAP = "mx-auto max-w-7xl px-4 sm:px-6";

const picture = (b: ShopBook) => `${SITE}/api/shop/pictures/${b.id}.jpg${b.photo!.slice(b.photo!.indexOf("?"))}`;
const kind = (b: ShopBook) => `Used${b.format ? ` ${b.format.toLowerCase()}` : " book"}`;
const describe = (b: ShopBook) =>
  [
    `${kind(b)} copy of ${b.title}${b.author ? ` by ${b.author}` : ""}.`,
    ...b.condition.map((c) => `${c}.`),
    b.subjects && `Subjects: ${b.subjects}.`,
    `${usd(b.price)}, with free US shipping on orders of ${usd(FREE_SHIPPING_FROM)} or more.`,
    b.photo && "The cover shown is a stock picture, so your copy may be a different printing.",
  ].filter(Boolean).join(" ");

// ---- The pages ---------------------------------------------------------------------------

const heading = (t: string) => `<h1 class="break-words font-serif text-3xl font-extrabold tracking-tight md:text-4xl">${esc(t)}</h1>`;
const links = (books: ShopBook[]) =>
  `<ul class="mt-6 grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">${books
    .map((b) => `<li><a class="font-medium hover:underline" href="${bookPath(b)}">${esc(b.title)}</a> <span class="text-sm text-muted-foreground">${esc([b.author, usd(b.price)].filter(Boolean).join(", "))}</span></li>`)
    .join("")}</ul>`;
const trail = (...steps: [string, string][]) => ({
  "@context": "https://schema.org", "@type": "BreadcrumbList",
  itemListElement: steps.map(([name, path], n) => ({ "@type": "ListItem", position: n + 1, name, item: SITE + path })),
});

function bookPage(b: ShopBook, all: ShopBook[]): ServerPage {
  const departments = DEPARTMENTS.filter((d) => d.has(b));
  const near = departments[0];
  const alike = all.filter((x) => x.photo && x.id !== b.id && ((b.author && x.author === b.author) || near?.has(x)))
    .sort((x, y) => Number(y.author === b.author) - Number(x.author === b.author)).slice(0, 12);
  const shipping = shippingFor(b.price, b.pounds);
  return {
    title: bookPageTitle(b), description: describe(b), path: bookPath(b), image: b.photo ? picture(b) : undefined,
    data: [
      {
        "@context": "https://schema.org", "@type": ["Product", "Book"], "@id": `${SITE}${bookPath(b)}#book`,
        name: b.title, description: describe(b), ...(b.photo && { image: picture(b) }),
        ...(b.author && { author: b.author.split(/ and | & /).map((name) => ({ "@type": "Person", name: name.trim() })) }),
        ...(b.format && { bookFormat: `https://schema.org/${b.format === "Hardcover" ? "Hardcover" : "Paperback"}` }),
        itemCondition: "https://schema.org/UsedCondition",
        offers: {
          "@type": "Offer", url: SITE + bookPath(b), price: amount(b.price), priceCurrency: "USD",
          itemCondition: "https://schema.org/UsedCondition",
          availability: `https://schema.org/${b.quantity > 0 ? "InStock" : "OutOfStock"}`,
          seller: { "@type": "Organization", name: "Last Mile Books", url: SITE },
          shippingDetails: {
            "@type": "OfferShippingDetails",
            shippingRate: { "@type": "MonetaryAmount", value: amount(shipping), currency: "USD" },
            shippingDestination: { "@type": "DefinedRegion", addressCountry: "US" },
          },
        },
      },
      trail(["Shop", "/shop"], ...(near ? [[near.name, `/shop/books/${near.slug}`] as [string, string]] : []), [b.title, bookPath(b)]),
    ],
    html: `<div class="${WRAP} grid gap-8 pt-8 md:grid-cols-2 md:gap-12">
<div class="flex items-center justify-center h-80 rounded-lg bg-secondary p-6 md:h-[30rem] md:p-10">${b.photo ? `<img src="${esc(b.photo)}" alt="${esc(`Cover of ${b.title}`)}" class="max-h-full max-w-full object-contain">` : ""}</div>
<div class="md:py-4"><h1 class="font-serif text-3xl font-extrabold leading-tight tracking-tight md:text-4xl">${esc(b.title)}</h1>
${b.author ? `<p class="mt-2 text-lg text-muted-foreground">${esc(b.author)}</p>` : ""}
<p class="mt-5 text-4xl font-bold tabular-nums">${usd(b.price)}</p>
<p class="mt-5">${esc(describe(b))}</p>
<p class="mt-3 text-sm text-muted-foreground">Shipping is ${usd(shipping)} for this book alone.</p>
<p class="mt-3 text-sm text-muted-foreground">${RETURNS}</p>
${departments.length ? `<p class="mt-5 text-sm">Find it in ${departments.map((d) => `<a class="underline" href="/shop/books/${d.slug}">${esc(d.name)}</a>`).join(", ")}</p>` : ""}</div></div>
${alike.length ? `<section class="${WRAP} mt-12"><h2 class="font-serif text-2xl font-bold tracking-tight md:text-3xl">You may also like</h2>${links(alike)}</section>` : ""}`,
  };
}

function listPage(name: string, path: string, books: ShopBook[]): ServerPage {
  return {
    title: listPageTitle(name), path,
    description: `${name}: ${books.length} used books in stock, $3 to $5 each. Free US shipping on orders of ${usd(FREE_SHIPPING_FROM)} or more from Last Mile Books.`,
    image: `${SITE}/shop-art/share.jpg`, data: [trail(["Shop", "/shop"], [name, path])],
    html: `<div class="${WRAP} pt-8">${heading(name)}<p class="mt-2 text-sm">${books.length} books</p>${links(books)}</div>`,
  };
}

const bundleLinks = (bundles: Bundle[]) =>
  `<ul class="mt-6 grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">${bundles
    .map((b) => `<li><a class="font-medium hover:underline" href="${bundlePath(b)}">${esc(b.name)}</a> <span class="text-sm text-muted-foreground">${b.books.length} books, ${usd(b.price)}</span></li>`)
    .join("")}</ul>`;

const bundlesPage = (bundles: Bundle[]): ServerPage => ({
  title: BUNDLES_TITLE, path: "/shop/bundles", image: `${SITE}/shop-art/share.jpg`, data: [trail(["Shop", "/shop"], ["Book bundles", "/shop/bundles"])],
  description: `Ready-made sets of used books: ${bundles.slice(0, 4).map((b) => b.name).join(", ")} and more. Sets of ${usd(FREE_SHIPPING_FROM)} or more ship free in the US.`,
  html: `<div class="${WRAP} pt-8">${heading("Book bundles")}${bundleLinks(bundles)}</div>`,
});

const bundlePage = (b: Bundle): ServerPage => ({
  title: bundlePageTitle(b), path: bundlePath(b), image: picture(b.books[0]), data: [trail(["Shop", "/shop"], ["Book bundles", "/shop/bundles"], [b.name, bundlePath(b)])],
  description: `${b.about} ${b.books.length} used books for ${usd(b.price)}${b.price >= FREE_SHIPPING_FROM ? ", with free US shipping" : ""}.`,
  html: `<div class="${WRAP} pt-8">${heading(b.name)}<p class="mt-2">${esc(b.about)}</p><p class="mt-5 text-4xl font-bold tabular-nums">${usd(b.price)}</p>${links(b.books)}</div>`,
});

function frontPage(books: ShopBook[]): ServerPage {
  return {
    title: SHOP_TITLE, path: "/shop", image: `${SITE}/shop-art/share.jpg`,
    description: `Used books for $3 to $5: thrillers, World War II and military history, historical fiction, biography and more. Free US shipping on orders of ${usd(FREE_SHIPPING_FROM)} or more.`,
    html: `<div class="${WRAP} pt-8">${heading("Used books, $5 and under")}<p class="mt-2">Most paperbacks are $3. Spend ${usd(FREE_SHIPPING_FROM)} and shipping is free.</p>
<p class="mt-2"><a class="underline" href="/shop/all">Shop all books</a></p>
<h2 class="mt-12 font-serif text-2xl font-bold tracking-tight md:text-3xl"><a href="/shop/bundles">Book bundles</a></h2>${bundleLinks(bundlesFrom(books))}
${DEPARTMENTS.map((d) => ({ d, has: books.filter(d.has) })).filter((x) => x.has.length).map(({ d, has }) => `<h2 class="mt-12 font-serif text-2xl font-bold tracking-tight md:text-3xl"><a href="/shop/books/${d.slug}">${esc(d.name)}</a></h2>${links(has.slice(0, 8))}`).join("")}</div>`,
  };
}

const gone = (path: string): ServerPage => ({
  title: "This book isn't available anymore | Last Mile Books", description: "", path, hidden: true,
  html: `<div class="px-4 py-24 text-center">${heading("This book isn't available anymore.")}<p class="mt-5"><a class="underline" href="/shop/all">Shop all books</a></p></div>`,
});
const plain = (title: string, path: string): ServerPage => ({ title: `${title} | Last Mile Books`, description: "", path, hidden: true, html: "" });

// The page for an address, its status, and where it moved if it did.
function pageFor(path: string, all: ShopBook[]): { page: ServerPage; status: number; moved?: string } {
  const [, view = "", value = ""] = /^\/shop\/?([^/]*)\/?(.*)$/.exec(path) ?? [];
  const books = all.filter((b) => b.photo);
  const ok = (page: ServerPage) => ({ page, status: 200 });
  if (view === "") return ok(frontPage(books));
  if (view === "all") return ok(listPage("All books", "/shop/all", books));
  if (view === "search") return ok(plain("Search", "/shop"));
  if (view === "order") return ok(plain("Your order", "/shop"));
  if (view === "unsubscribe") return ok(plain("Stop new arrivals emails", "/shop"));
  if (view === "bundles" && !value) return ok(bundlesPage(bundlesFrom(books)));
  if (view === "bundle") {
    const b = bundlesFrom(books).find((b) => b.slug === value);
    if (b) return ok(bundlePage(b));
    if (isBundle(value)) return ok(plain("Book bundles", "/shop/bundles")); // can't be filled right now
  }
  if (view === "books") {
    const d = DEPARTMENTS.find((d) => d.slug === value);
    if (d) return ok(listPage(d.name, `/shop/books/${d.slug}`, books.filter(d.has)));
  }
  if (view === "book") {
    const b = all.find((b) => b.id === parseInt(value, 10));
    if (b) return ok(bookPage(b, all));
    // A book that changes boxes gets a new number. Its title stays in the address.
    const words = value.replace(/^\d+-?/, "");
    const same = words && all.find((b) => bookPath(b).endsWith(`/${b.id}-${words}`));
    if (same) return { page: gone(path), status: 301, moved: bookPath(same) };
  }
  return { page: gone("/shop"), status: 404 };
}

// Puts a page into the site's index.html, in place of the home page's details.
export function withPage(index: string, page?: ServerPage): string {
  if (!page) return index;
  const meta = (key: "name" | "property", name: string, value?: string) => (value ? `<meta ${key}="${name}" content="${esc(value)}" />` : "");
  const head = [
    `<title>${esc(page.title)}</title>`, meta("name", "description", page.description),
    page.hidden ? meta("name", "robots", "noindex") : `<link rel="canonical" href="${SITE}${page.path}" />`,
    meta("property", "og:title", page.title), meta("property", "og:description", page.description),
    page.hidden ? "" : meta("property", "og:url", SITE + page.path), meta("property", "og:image", page.image),
    meta("property", "og:site_name", "Last Mile Books"), meta("property", "og:type", "website"), meta("name", "twitter:card", "summary"),
    ...(page.data ?? []).map((d) => `<script type="application/ld+json">${JSON.stringify(d).replace(/</g, "\\u003c")}</script>`),
  ].filter(Boolean).join("\n    ");
  const body = page.html && `<div class="shop-theme flex min-h-screen flex-col"><p class="bg-foreground px-4 py-2 text-center text-sm font-medium text-background">Free shipping on orders of ${usd(FREE_SHIPPING_FROM)} or more</p>
<header class="border-b border-border bg-background"><div class="${WRAP} py-3 md:py-4"><a href="/shop" class="font-serif text-xl font-extrabold leading-none tracking-tight md:text-2xl">Last Mile Books</a></div>
<nav class="border-t border-border"><ul class="${WRAP} flex gap-6 overflow-x-auto">${[["/shop/all", "All books"], ["/shop/bundles", "Bundles"], ...DEPARTMENTS.map((d) => [`/shop/books/${d.slug}`, d.menu ?? d.name])].map(([to, name]) => `<li><a class="block whitespace-nowrap py-3 text-sm font-semibold" href="${to}">${esc(name)}</a></li>`).join("")}</ul></nav></header>
<main class="flex-1">${page.html}</main></div>`;
  // Functions, because "$5" in a replacement string means something else.
  return index
    .replace(/\s*<!--[^>]*Schema[^>]*-->/g, "")
    .replace(/\s*<script type="application\/ld\+json">[\s\S]*?<\/script>/g, "")
    .replace(/\s*<meta (name|property)="(description|keywords|robots|geo\.[^"]*|og:[^"]*|twitter:[^"]*)"[^>]*>/g, "")
    .replace(/\s*<link rel="canonical"[^>]*>/g, "")
    .replace(/<title>[\s\S]*?<\/title>/, () => head)
    .replace('<div id="root"></div>', () => `<div id="root">${body}</div>`);
}

// ---- Lists for search engines -----------------------------------------------------------------

function addresses(all: ShopBook[]): string[] {
  const books = all.filter((b) => b.photo);
  return ["/shop", "/shop/all", "/shop/bundles", ...bundlesFrom(books).map(bundlePath), ...DEPARTMENTS.filter((d) => books.some(d.has)).map((d) => `/shop/books/${d.slug}`), ...books.map(bookPath)].map((p) => SITE + p);
}

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const sitemap = (all: ShopBook[]) =>
  `${XML}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${addresses(all).map((a) => `<url><loc>${esc(a)}</loc></url>`).join("\n")}\n</urlset>\n`;

export function registerShopPages(app: Express, books: () => ShopBook[]): void {
  app.get("/shop/sitemap.xml", (_req, res) => res.type("application/xml").send(sitemap(books())));
  app.get(`/${INDEXNOW_KEY}.txt`, (_req, res) => res.type("text/plain").send(INDEXNOW_KEY));
  app.get(["/shop", "/shop/{*rest}"], (req, res, next) => {
    const { page, status, moved } = pageFor(req.path, books());
    if (moved) return res.redirect(status, moved);
    res.status(status).locals.page = page; // server/static.ts sends it
    next();
  });
}

// Tells Bing, and the others that share IndexNow (not Google), which pages are new or gone.
export function startIndexNow(books: () => ShopBook[]): void {
  if (!process.env.RENDER) return; // only the live site
  sqlite.exec("CREATE TABLE IF NOT EXISTS shop_indexed (url TEXT PRIMARY KEY)");
  const send = async () => {
    const now = new Set(addresses(books()));
    if (now.size < 20) return; // the sheet hasn't loaded, so nothing is known to be gone
    const was = new Set((sqlite.prepare("SELECT url FROM shop_indexed").all() as { url: string }[]).map((r) => r.url));
    const added = Array.from(now).filter((u) => !was.has(u));
    const removed = Array.from(was).filter((u) => !now.has(u));
    if (!added.length && !removed.length) return;
    const res = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ host: new URL(SITE).host, key: INDEXNOW_KEY, keyLocation: `${SITE}/${INDEXNOW_KEY}.txt`, urlList: [...added, ...removed] }),
    });
    if (!res.ok) throw new Error(`IndexNow said ${res.status}`);
    const add = sqlite.prepare("INSERT OR IGNORE INTO shop_indexed (url) VALUES (?)");
    const remove = sqlite.prepare("DELETE FROM shop_indexed WHERE url = ?");
    sqlite.transaction(() => { added.forEach((u) => add.run(u)); removed.forEach((u) => remove.run(u)); })();
    console.log(`[indexnow] sent ${added.length} new and ${removed.length} gone`);
  };
  const run = () => void send().catch((e) => console.error("[indexnow]", e));
  setTimeout(run, 3 * 60_000);
  setInterval(run, 60 * 60_000);
}
