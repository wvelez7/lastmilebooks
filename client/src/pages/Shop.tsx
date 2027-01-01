import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { Check, ChevronLeft, ChevronRight, ShoppingCart, X } from "lucide-react";
import { BUNDLES_TITLE, bundlePageTitle, bundlePath, bundlesFrom, isBundle } from "@shared/bundles";
import type { Bundle } from "@shared/bundles";
import { findBooks, readRequest, searchWords } from "@shared/finder";
import { bookPageTitle, bookPath, DEPARTMENTS, FREE_SHIPPING_FROM, listPageTitle, MAX_BOOKS, SHOP_TITLE } from "@shared/shop";
import type { ShopBook } from "@shared/shop";
import { AddBundle, BundleGrid } from "@/components/Bundles";
import { ShopFrame } from "@/components/ShopFrame";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { serverMain } from "@/lib/serverPage";
import { useCountVisit } from "@/lib/visit";
import { lastCheckout, rememberCheckout, shuffled, totals, usd, useCart, useShop } from "@/lib/shop";

// The public shop. Prices and stock come from the server; see server/inventory/shop.ts.
// Books with no picture show only in search results and on their own page.
//
//   /shop                  front page
//   /shop/all              every book with a picture
//   /shop/books/:slug      a department
//   /shop/bundles          ready-made sets, from shared/bundles.ts
//   /shop/bundle/:slug     one set
//   /shop/search/:words    search
//   /shop/book/:id-title   one book

const PAGE = 48;
const WRAP = "mx-auto max-w-7xl px-4 sm:px-6";
const SELECT = "h-11 min-w-0 rounded-md border border-input bg-background px-2 text-sm font-medium sm:px-3";

function readPlace(path: string): { view: string; value: string } {
  const [, view = "", value = ""] = /^\/shop\/?([^/]*)\/?(.*)$/.exec(path) ?? [];
  // The router has decoded the rest, but leaves / ? # and the like as codes.
  return { view, value: value.replace(/%(2F|3F|23|24|26|2B|2C|3A|3B|3D|40)/gi, decodeURIComponent) };
}

interface CoverProps { book: ShopBook; broken: boolean; onBroken: (id: number) => void; small?: boolean; className?: string }

function Cover({ book, broken, onBroken, small, className = "" }: CoverProps) {
  if (book.photo && !broken) {
    return (
      <div className={`flex items-center justify-center ${className}`}>
        <img src={book.photo} alt={small ? "" : `Cover of ${book.title}`} loading="lazy" className="max-h-full max-w-full object-contain shadow-[0_2px_8px_rgba(20,30,55,0.25)]"
          onError={() => onBroken(book.id)}
          // Open Library answers a missing cover with a one-pixel picture.
          onLoad={(e) => { if (e.currentTarget.naturalWidth < 10) onBroken(book.id); }} />
      </div>
    );
  }
  return (
    <div className={`flex items-center justify-center ${className}`}>
      <div aria-hidden className="flex aspect-[2/3] h-full max-w-full flex-col justify-between overflow-hidden border border-input bg-background p-2 sm:p-3">
        {!small && <><span className="line-clamp-5 font-serif text-sm font-bold leading-snug">{book.title}</span><span className="text-xs text-muted-foreground">No picture yet</span></>}
      </div>
    </div>
  );
}

function FreeShipping({ subtotal }: { subtotal: number }) {
  const left = FREE_SHIPPING_FROM - subtotal;
  return (
    <div>
      <p className="text-sm font-medium">{left <= 0 ? "Your order ships free." : subtotal === 0 ? `Spend ${usd(FREE_SHIPPING_FROM)} and shipping is free.` : `You're ${usd(left)} away from free shipping.`}</p>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
        <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, (subtotal / FREE_SHIPPING_FROM) * 100)}%` }} />
      </div>
    </div>
  );
}

interface Shelf { has: (id: number) => boolean; full: boolean; add: (id: number) => void; addAll: (ids: number[]) => void; room: number; remove: (id: number) => void; broken: Set<number>; markBroken: (id: number) => void }

function AddButton({ book: b, shelf, big }: { book: ShopBook; shelf: Shelf; big?: boolean }) {
  const size = big ? "lg" : "default";
  return shelf.has(b.id)
    ? <Button variant="outline" size={size} className="min-h-11 w-full font-semibold" aria-label={`Remove ${b.title} from cart`} onClick={() => shelf.remove(b.id)}><Check className="h-4 w-4" aria-hidden />In cart</Button>
    : <Button size={size} className="min-h-11 w-full font-semibold" disabled={shelf.full} aria-label={`Add ${b.title} to cart`} onClick={() => shelf.add(b.id)}>Add to cart</Button>;
}

function BookCard({ book: b, shelf }: { book: ShopBook; shelf: Shelf }) {
  return (
    <div className="flex h-full flex-col" data-testid={`book-${b.id}`}>
      <Link href={bookPath(b)} className="group block">
        <Cover book={b} broken={shelf.broken.has(b.id)} onBroken={shelf.markBroken} className="h-52 rounded-md bg-secondary p-4 sm:h-64" />
        <h3 className="mt-3 line-clamp-2 text-[15px] font-semibold leading-snug group-hover:underline">{b.title}</h3>
      </Link>
      <p className="mt-0.5 line-clamp-1 text-sm text-muted-foreground">{b.author}</p>
      <div className="mt-auto pt-2">
        <p className="text-xs text-muted-foreground">{["Used", b.format.toLowerCase()].filter(Boolean).join(" ")}{b.condition.length > 0 && `. ${b.condition.join(". ")}`}</p>
        <p className="mb-2 mt-1 text-xl font-bold tabular-nums">{usd(b.price)}</p>
        <AddButton book={b} shelf={shelf} />
      </div>
    </div>
  );
}

function BookRow({ title, href, books, shelf }: { title: string; href?: string; books: ShopBook[]; shelf: Shelf }) {
  const row = useRef<HTMLUListElement>(null);
  const move = (by: number) => row.current?.scrollBy({ left: by * row.current.clientWidth * 0.8, behavior: "smooth" });
  if (books.length === 0) return null;
  return (
    <section className={`${WRAP} mt-12`}>
      <div className="flex items-end justify-between gap-4">
        <h2 className="font-serif text-2xl font-bold tracking-tight md:text-3xl">{title}</h2>
        <div className="flex shrink-0 items-center gap-2">
          {href && <Link href={href} className="text-sm font-semibold underline underline-offset-4 hover:text-primary">View all<span className="sr-only"> {title}</span></Link>}
          <Button variant="outline" size="icon" className="ml-2 hidden md:inline-flex" aria-label={`Back in ${title}`} onClick={() => move(-1)}><ChevronLeft className="h-5 w-5" /></Button>
          <Button variant="outline" size="icon" className="hidden md:inline-flex" aria-label={`More ${title}`} onClick={() => move(1)}><ChevronRight className="h-5 w-5" /></Button>
        </div>
      </div>
      <ul ref={row} className="mt-5 flex snap-x gap-4 overflow-x-auto pb-3 [scrollbar-width:none] md:gap-6 [&::-webkit-scrollbar]:hidden">
        {books.map((b) => <li key={b.id} className="w-40 shrink-0 snap-start sm:w-52"><BookCard book={b} shelf={shelf} /></li>)}
      </ul>
    </section>
  );
}

const PANELS = [
  { slug: "thrillers", art: "thrillers", color: "#DC4A42", ink: "#FFFFFF" },
  { slug: "air-war", art: "air", color: "#EDB246", ink: "#141D33" },
  { slug: "ships", art: "sea", color: "#85BCC7", ink: "#141D33" },
];
const TILES = [
  { slug: "pacific", color: "#CFE3E8" },
  { slug: "historical-fiction", color: "#F3D9D3" },
  { slug: "biography", color: "#E3DDF0" },
  { slug: "spies", color: "#DDE3D0" },
];
const departmentOf = (slug: string) => DEPARTMENTS.find((d) => d.slug === slug)!;

function FrontPage({ pictured, bundles, shelf }: { pictured: ShopBook[]; bundles: Bundle[]; shelf: Shelf }) {
  // Each row takes books that the rows above it don't show.
  const rows = useMemo(() => {
    const used = new Set<number>();
    return ["thrillers", "world-war-2", "historical-fiction", "biography"].map((slug) => {
      const d = departmentOf(slug);
      const books = shuffled(pictured.filter((b) => d.has(b) && !used.has(b.id))).slice(0, 12);
      books.forEach((b) => used.add(b.id));
      return { ...d, books };
    });
  }, [pictured]);
  const tiles = useMemo(() => TILES.map((t) => ({ ...t, ...departmentOf(t.slug), books: shuffled(pictured.filter(departmentOf(t.slug).has), "tile").slice(0, 3) })), [pictured]);
  const row = (n: number) => <BookRow title={rows[n].name} href={`/shop/books/${rows[n].slug}`} books={rows[n].books} shelf={shelf} />;

  return (
    <>
      <section className={`${WRAP} pt-4 md:pt-6`}>
        <div className="relative overflow-hidden rounded-lg bg-[#F9C64C] md:min-h-[400px]">
          <img src="/shop-art/banner.webp" alt="" className="h-48 w-full object-cover object-right-bottom sm:h-64 md:absolute md:inset-0 md:h-full md:object-center" />
          <div className="relative px-5 pb-7 pt-6 md:flex md:min-h-[400px] md:w-1/2 md:flex-col md:justify-center md:py-10 md:pl-12 md:pr-0">
            <h1 className="font-serif text-4xl font-extrabold leading-[1.02] tracking-tight md:text-5xl lg:text-6xl">Used books, $5 and under</h1>
            <p className="mt-3 max-w-sm text-base font-medium md:text-lg">Most paperbacks are $3. Spend {usd(FREE_SHIPPING_FROM)} and shipping is free.</p>
            <div className="mt-5"><Button asChild size="lg" className="min-h-12 px-7 text-base font-bold"><Link href="/shop/all">Shop all books</Link></Button></div>
          </div>
        </div>
      </section>

      {row(0)}
      {bundles.length > 0 && (
        <section className={`${WRAP} mt-12`}>
          <div className="flex items-end justify-between gap-4">
            <h2 className="font-serif text-2xl font-bold tracking-tight md:text-3xl">Book bundles</h2>
            <Link href="/shop/bundles" className="text-sm font-semibold underline underline-offset-4 hover:text-primary">View all<span className="sr-only"> bundles</span></Link>
          </div>
          <BundleGrid bundles={bundles.slice(0, 3)} />
        </section>
      )}
      <section className={`${WRAP} mt-12`}>
        <h2 className="font-serif text-2xl font-bold tracking-tight md:text-3xl">Shop by subject</h2>
        <ul className="mt-5 grid grid-cols-2 gap-4 md:gap-6 lg:grid-cols-4">
          {tiles.filter((t) => t.books.length > 0).map((t) => (
            <li key={t.slug}>
              <Link href={`/shop/books/${t.slug}`} className="group block overflow-hidden rounded-lg" style={{ background: t.color }}>
                <span className="flex h-36 items-end justify-center overflow-hidden px-2 pt-5 sm:h-48" aria-hidden>
                  {t.books.map((b, n) => (
                    <img key={b.id} src={b.photo!} alt="" loading="lazy" onError={() => shelf.markBroken(b.id)} onLoad={(e) => { if (e.currentTarget.naturalWidth < 10) shelf.markBroken(b.id); }}
                      className={`h-28 w-[4.6rem] object-cover shadow-md transition-transform duration-300 motion-reduce:transform-none sm:h-40 sm:w-[6.6rem] ${["-mr-5 translate-y-4 -rotate-6", "z-10 translate-y-1 group-hover:-translate-y-1", "-ml-5 translate-y-4 rotate-6"][n]}`} />
                  ))}
                </span>
                <span className="relative z-20 block bg-foreground px-4 py-3 text-sm font-bold text-background group-hover:underline sm:text-base">{t.name}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
      {row(1)}
      <section className={`${WRAP} mt-12 grid gap-4 md:grid-cols-3 md:gap-6`}>
        {PANELS.map((p) => (
          <Link key={p.slug} href={`/shop/books/${p.slug}`} className="group relative flex overflow-hidden rounded-lg md:block" style={{ background: p.color, color: p.ink }}>
            <span className="flex flex-1 flex-col justify-center p-5 md:block md:pb-0">
              <span className="block font-serif text-xl font-extrabold leading-tight tracking-tight md:text-2xl">{departmentOf(p.slug).name}</span>
              <span className="mt-1 block text-sm font-semibold underline underline-offset-4">Shop now</span>
            </span>
            <img src={`/shop-art/${p.art}.webp`} alt="" loading="lazy" className="aspect-[4/3] w-1/2 object-cover [mask-image:linear-gradient(to_right,transparent,#000_25%)] md:-mt-4 md:w-full md:[mask-image:linear-gradient(to_bottom,transparent,#000_22%)]" />
          </Link>
        ))}
      </section>
      {row(2)}
      {row(3)}
      <div className={`${WRAP} mt-12 text-center`}><Button asChild size="lg" className="min-h-12 px-7 text-base font-bold"><Link href="/shop/all">Shop all books</Link></Button></div>
    </>
  );
}

function BookList({ title, books, note, shelf, searching }: { title: string; books: ShopBook[]; note?: string; shelf: Shelf; searching?: boolean }) {
  const [format, setFormat] = useState("");
  const [price, setPrice] = useState("");
  const [sort, setSort] = useState("");
  const [shown, setShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [format, price, sort]);
  const list = useMemo(() => {
    const list = books.filter((b) => (!format || b.format === format) && (!price || b.price === Number(price)));
    if (sort === "title") list.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === "author") list.sort((a, b) => a.author.localeCompare(b.author));
    if (sort === "price") list.sort((a, b) => a.price - b.price);
    return list;
  }, [books, format, price, sort]);

  return (
    <div className={`${WRAP} pt-8`}>
      <h1 className="break-words font-serif text-3xl font-extrabold tracking-tight md:text-4xl">{title}</h1>
      {note && <p className="mt-2 text-sm">{note}</p>}
      {books.length > 0 && (
        <div className="mt-5 grid grid-cols-3 items-center gap-2 border-y border-border py-3 sm:flex sm:gap-3">
          <p className="col-span-3 mr-auto text-sm font-medium" aria-live="polite">{list.length} {list.length === 1 ? "book" : "books"}</p>
          <select className={SELECT} aria-label="Format" value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="">Any format</option><option>Hardcover</option><option>Paperback</option>
          </select>
          <select className={SELECT} aria-label="Price" value={price} onChange={(e) => setPrice(e.target.value)}>
            <option value="">Any price</option><option value="300">$3</option><option value="400">$4</option><option value="500">$5</option>
          </select>
          <select className={SELECT} aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="">Sort by</option><option value="title">Title</option><option value="author">Author</option><option value="price">Lowest price</option>
          </select>
        </div>
      )}
      {list.length === 0 && (
        <div className="py-16 text-center">
          <p>{books.length ? "No books match those filters." : "No books match. Try fewer words, or an author's last name."}</p>
          {books.length
            ? <Button className="mt-4" variant="outline" onClick={() => { setFormat(""); setPrice(""); }}>Clear filters</Button>
            : <Button asChild className="mt-4" variant="outline"><Link href="/shop/all">Shop all books</Link></Button>}
        </div>
      )}
      <ul className="mt-6 grid grid-cols-2 gap-x-4 gap-y-10 sm:grid-cols-3 md:gap-x-6 lg:grid-cols-4 xl:grid-cols-5">
        {list.slice(0, shown).map((b) => <li key={b.id}><BookCard book={b} shelf={shelf} /></li>)}
      </ul>
      {list.length > shown && <div className="mt-10 text-center"><Button variant="outline" size="lg" onClick={() => setShown(shown + PAGE)}>Show more books</Button></div>}
      {!searching && list.length > 0 && list.length <= shown && <p className="mt-10 text-center text-sm text-muted-foreground">Some books don't have a picture yet. Search by title or author to find them.</p>}
    </div>
  );
}

function BundlePage({ bundle: b, shelf }: { bundle: Bundle; shelf: Shelf }) {
  const { shipping } = totals(b.books);
  return (
    <div className={`${WRAP} pt-8`}>
      <Link href="/shop/bundles" className="text-sm font-semibold underline underline-offset-4 hover:text-primary">All bundles</Link>
      <h1 className="mt-3 font-serif text-3xl font-extrabold tracking-tight md:text-4xl">{b.name}</h1>
      <p className="mt-2 max-w-xl">{b.about}</p>
      <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-3">
        <p className="text-4xl font-bold tabular-nums">{usd(b.price)}</p>
        <AddBundle bundle={b} has={shelf.has} room={shelf.room} add={shelf.addAll} />
      </div>
      <p className="mt-3 text-sm text-muted-foreground">{b.books.length} used books. {shipping === 0 ? "Shipping is free." : `Shipping is ${usd(shipping)} for this set, and free on orders of ${usd(FREE_SHIPPING_FROM)} or more.`} You can take out any you don't want in the cart.</p>
      <ul className="mt-8 grid grid-cols-2 gap-x-4 gap-y-10 border-t border-border pt-8 sm:grid-cols-3 md:gap-x-6 lg:grid-cols-4 xl:grid-cols-5">
        {b.books.map((x) => <li key={x.id}><BookCard book={x} shelf={shelf} /></li>)}
      </ul>
    </div>
  );
}

function BookPage({ book: b, pictured, bundle, shelf }: { book: ShopBook; pictured: ShopBook[]; bundle?: Bundle; shelf: Shelf }) {
  const departments = DEPARTMENTS.filter((d) => d.has(b));
  const near = departments[departments.length > 1 && departments[0].slug === "world-war-2" ? 1 : 0];
  const alike = useMemo(() => {
    const rest = pictured.filter((x) => x.id !== b.id);
    const same = b.author ? rest.filter((x) => x.author === b.author) : [];
    const more = near ? shuffled(rest.filter((x) => near.has(x) && !same.includes(x))) : [];
    return [...same, ...more].slice(0, 12);
  }, [b, near, pictured]);
  const alone = totals([b]);
  return (
    <>
      <div className={`${WRAP} grid gap-8 pt-8 md:grid-cols-2 md:gap-12`}>
        <Cover book={b} broken={shelf.broken.has(b.id)} onBroken={shelf.markBroken} className="h-80 rounded-lg bg-secondary p-6 md:h-[30rem] md:p-10" />
        <div className="md:py-4">
          <h1 className="font-serif text-3xl font-extrabold leading-tight tracking-tight md:text-4xl">{b.title}</h1>
          {b.author && <p className="mt-2 text-lg text-muted-foreground">{b.author}</p>}
          <p className="mt-5 text-4xl font-bold tabular-nums">{usd(b.price)}</p>
          <div className="mt-5 max-w-sm"><AddButton book={b} shelf={shelf} big /></div>
          <p className="mt-3 text-sm text-muted-foreground">Shipping is {usd(alone.shipping)} for this book alone, and free on orders of {usd(FREE_SHIPPING_FROM)} or more.</p>
          <dl className="mt-8 grid max-w-md grid-cols-[auto_1fr] gap-x-8 gap-y-3 border-t border-border pt-5 text-sm">
            <dt className="text-muted-foreground">Condition</dt><dd className="font-medium">{["Used", ...b.condition].join(". ")}</dd>
            {b.format && <><dt className="text-muted-foreground">Format</dt><dd className="font-medium">{b.format}</dd></>}
            <dt className="text-muted-foreground">In stock</dt><dd className="font-medium">{b.quantity === 1 ? "1 copy" : `${b.quantity} copies`}</dd>
            {departments.length > 0 && <><dt className="text-muted-foreground">Find it in</dt><dd className="flex flex-wrap gap-x-4 gap-y-1">{departments.map((d) => <Link key={d.slug} href={`/shop/books/${d.slug}`} className="font-medium underline underline-offset-4 hover:text-primary">{d.name}</Link>)}</dd></>}
          </dl>
          {bundle && <p className="mt-5 text-sm">Also in a bundle: <Link href={bundlePath(bundle)} className="font-medium underline underline-offset-4 hover:text-primary">{bundle.name}, {bundle.books.length} books for {usd(bundle.price)}</Link></p>}
          {b.photo && !shelf.broken.has(b.id) && <p className="mt-5 text-xs text-muted-foreground">This is a stock picture. Your copy may be a different printing.</p>}
        </div>
      </div>
      <BookRow title="You may also like" books={alike} shelf={shelf} />
    </>
  );
}

export default function Shop() {
  const [path, go] = useLocation();
  const { view, value } = useMemo(() => readPlace(path), [path]);
  const { data, isError, refetch } = useShop();
  useCountVisit();
  const cart = useCart();
  const [open, setOpen] = useState(false);
  const [paying, setPaying] = useState(false);
  const [message, setMessage] = useState("");
  const [broken, setBroken] = useState<Set<number>>(() => new Set());
  const markBroken = useCallback((id: number) => setBroken((was) => (was.has(id) ? was : new Set(was).add(id))), []);

  const books = data?.books ?? [];
  const byId = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const pictured = useMemo(() => books.filter((b) => b.photo && !broken.has(b.id)), [books, broken]);
  const department = view === "books" ? DEPARTMENTS.find((d) => d.slug === value) : undefined;
  const bundles = useMemo(() => bundlesFrom(books), [books]);
  const bundle = view === "bundle" ? bundles.find((b) => b.slug === value) : undefined;
  const search = view === "search" ? value.trim() : "";
  const book = view === "book" ? byId.get(parseInt(value, 10)) : undefined;

  const was = useRef(document.title);
  useEffect(() => () => { document.title = was.current; }, []);
  useEffect(() => {
    if (view === "book" && !book) return; // not loaded yet, or gone: the server's title is right
    const list = department?.name ?? (view === "all" ? "All books" : "");
    document.title = bundle ? bundlePageTitle(bundle) : view === "bundles" ? BUNDLES_TITLE : book ? bookPageTitle(book) : search ? `Search: ${search} | Last Mile Books` : list ? listPageTitle(list) : SHOP_TITLE;
  }, [book, bundle, department?.name, search, view]);
  useEffect(() => {
    window.scrollTo(0, 0);
    // The browser's Back button can bring this page back as it was left, mid-checkout.
    const back = (e: PageTransitionEvent) => { if (e.persisted) { setPaying(false); void refetch(); } };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, [refetch]);

  // The same search the team's book finder uses, so "world war 2 hardcover" works.
  const searchable = useMemo(
    () => books.map((b) => {
      const book = { id: b.id, title: b.title, author: b.author, box: "", theme: b.category, format: b.format, size: "" as const, subjects: b.subjects, notes: "", quantity: b.quantity };
      return { book, words: searchWords(book) };
    }),
    [books],
  );
  const found = useMemo(() => {
    if (!search) return { list: [], close: false };
    const f = findBooks(searchable, readRequest(search));
    const list = [...f.fits, ...f.check].flatMap((b) => byId.get(b.id) ?? []);
    return { list: [...list.filter((b) => b.photo), ...list.filter((b) => !b.photo)], close: f.close };
  }, [search, searchable, byId]);
  const listed = useMemo(() => shuffled(department ? pictured.filter(department.has) : pictured), [department, pictured]);

  const inCart = cart.ids.flatMap((id) => byId.get(id) ?? []);
  const sold = data ? cart.ids.length - inCart.length : 0;
  const sum = totals(inCart);
  const shelf: Shelf = {
    has: (id) => cart.ids.includes(id),
    full: inCart.length >= MAX_BOOKS,
    add: (id) => cart.set([...inCart.map((b) => b.id).filter((x) => x !== id), id]),
    addAll: (ids) => cart.set([...inCart.map((b) => b.id).filter((x) => !ids.includes(x)), ...ids]),
    room: MAX_BOOKS - inCart.length,
    remove: (id) => cart.set(cart.ids.filter((x) => x !== id)),
    broken, markBroken,
  };
  const remove = shelf.remove;
  // Books like the ones in the cart, for an order that isn't at free shipping yet.
  const near = useMemo(() => {
    const picked = cart.ids.flatMap((id) => byId.get(id) ?? []);
    const like = DEPARTMENTS.filter((d) => picked.some(d.has));
    const sets = bundles.filter((x) => x.books.some((b) => cart.ids.includes(b.id)));
    const score = (b: ShopBook) => (picked.some((p) => p.author && p.author === b.author) ? 100 : 0) + (sets.some((x) => x.books.includes(b)) ? 10 : 0) + like.filter((d) => d.has(b)).length;
    return picked.length ? shuffled(pictured.filter((b) => !cart.ids.includes(b.id)), "cart").map((b) => ({ b, n: score(b) })).sort((x, y) => y.n - x.n).slice(0, 3).map((x) => x.b) : [];
  }, [cart.ids, byId, pictured, bundles]);

  const pay = async () => {
    setPaying(true);
    setMessage("");
    try {
      const res = await fetch("/api/shop/checkout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ books: inCart.map((b) => b.id), previous: lastCheckout() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body.gone?.length) cart.set(cart.ids.filter((id) => !body.gone.includes(id)));
        void refetch();
        throw new Error(body.error ?? "Something went wrong. Please try again.");
      }
      rememberCheckout(body.token);
      if (!body.url.startsWith("/")) window.location.href = body.url;
      else { // already paid: that order's page, on this site
        setPaying(false);
        go(body.url);
      }
    } catch (e) {
      setMessage(e instanceof TypeError ? "We couldn't reach the shop. Check your connection and try again." : (e as Error).message);
      setPaying(false);
    }
  };

  const page = () => {
    if (!data) {
      const sent = !isError && serverMain();
      if (sent) return <div dangerouslySetInnerHTML={{ __html: sent }} />;
      return (
        <div className="px-4 py-24 text-center">
          <p>{isError ? "The shop didn't load." : "Loading books…"}</p>
          {isError && <Button className="mt-4" variant="outline" onClick={() => void refetch()}>Try again</Button>}
        </div>
      );
    }
    if (books.length === 0) return <p className="px-4 py-24 text-center">No books are for sale right now. Please check back soon.</p>;
    if (search) {
      return <BookList key={path} title={`Results for “${search}”`} books={found.list} shelf={shelf} searching
        note={found.close && found.list.length ? "No book matches all of that. These are the closest." : undefined} />;
    }
    if (book) return <BookPage key={book.id} book={book} pictured={pictured} bundle={bundles.find((x) => x.books.includes(book))} shelf={shelf} />;
    if (view === "book") {
      return (
        <div className="px-4 py-24 text-center">
          <h1 className="font-serif text-3xl font-extrabold tracking-tight">This book isn't available anymore.</h1>
          <Button asChild className="mt-5"><Link href="/shop/all">Shop all books</Link></Button>
        </div>
      );
    }
    if (department || view === "all") return <BookList key={path} title={department?.name ?? "All books"} books={listed} shelf={shelf} />;
    if (bundle) return <BundlePage key={bundle.slug} bundle={bundle} shelf={shelf} />;
    if (view === "bundles" || view === "bundle") {
      return (
        <div className={`${WRAP} pt-8`}>
          <h1 className="font-serif text-3xl font-extrabold tracking-tight md:text-4xl">Book bundles</h1>
          <p className="mt-2 max-w-xl">{view === "bundle" && isBundle(value) ? "A book in that bundle just sold, so we can't fill it right now. Here are the others." : `Sets we picked from the shelves. Most come to ${usd(FREE_SHIPPING_FROM)} or a little more, so they ship free.`}</p>
          <BundleGrid bundles={bundles} />
        </div>
      );
    }
    return <FrontPage pictured={pictured} bundles={bundles} shelf={shelf} />;
  };

  return (
    <ShopFrame search={search} department={department?.slug ?? (view === "all" ? "all" : view.startsWith("bundle") ? "bundles" : undefined)} cart={{ count: inCart.length, open: () => setOpen(true) }}>
      {data && !data.open && <p className="bg-secondary px-4 py-3 text-center text-sm font-medium">Checkout opens soon. You can look around and fill a cart until then.</p>}
      {page()}

      {cart.ids.length > 0 && !open && (
        <div className="shop-theme fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background/95 backdrop-blur">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
            <div className="min-w-0 flex-1 sm:max-w-sm">{data ? <FreeShipping subtotal={sum.subtotal} /> : null}</div>
            <Button size="lg" onClick={() => setOpen(true)} data-testid="button-cart-bar"><ShoppingCart className="h-4 w-4" aria-hidden />Cart ({inCart.length})</Button>
          </div>
        </div>
      )}

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="shop-theme flex w-full flex-col gap-0 p-0 sm:max-w-md">
          <SheetHeader className="border-b border-border px-5 py-4 text-left">
            <SheetTitle className="font-serif text-xl font-bold">Your cart</SheetTitle>
            <SheetDescription className="sr-only">Books you picked, shipping and total</SheetDescription>
            {inCart.length > 0 && <FreeShipping subtotal={sum.subtotal} />}
          </SheetHeader>
          <div className="flex-1 overflow-y-auto px-5">
            {sold > 0 && (
              <p className="mt-4 rounded-md border border-border bg-card px-3 py-2 text-sm">
                {sold === 1 ? "One book in your cart isn't available anymore." : `${sold} books in your cart aren't available anymore.`}{" "}
                <button className="underline" onClick={() => cart.set(inCart.map((b) => b.id))}>OK</button>
              </p>
            )}
            {inCart.length === 0 && <p className="py-12 text-center text-sm text-muted-foreground">Your cart is empty.</p>}
            <ul className="divide-y divide-border">
              {inCart.map((b) => (
                <li key={b.id} className="flex items-start gap-3 py-3">
                  <Cover book={b} small broken={broken.has(b.id)} onBroken={markBroken} className="h-16 w-12 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium leading-snug">{b.title}</p>
                    <p className="text-xs text-muted-foreground">{[b.author, b.format].filter(Boolean).join(", ")}</p>
                  </div>
                  <span className="text-sm font-medium tabular-nums">{usd(b.price)}</span>
                  <Button variant="ghost" size="icon" className="-mr-2 -mt-2" aria-label={`Remove ${b.title}`} onClick={() => remove(b.id)}><X className="h-4 w-4" /></Button>
                </li>
              ))}
            </ul>
            {sum.shipping > 0 && near.length > 0 && !shelf.full && (
              <section className="border-t border-border py-4">
                <h3 className="text-sm font-bold">Add one of these to get closer</h3>
                <ul className="mt-1">
                  {near.map((b) => (
                    <li key={b.id} className="flex items-center gap-3 py-2">
                      <Cover book={b} small broken={broken.has(b.id)} onBroken={markBroken} className="h-14 w-10 shrink-0" />
                      <p className="min-w-0 flex-1 text-sm font-medium leading-snug"><span className="line-clamp-2">{b.title}</span><span className="block truncate text-xs font-normal text-muted-foreground">{b.author}</span></p>
                      <Button variant="outline" size="sm" className="min-h-10 shrink-0" aria-label={`Add ${b.title} for ${usd(b.price)}`} onClick={() => shelf.add(b.id)}>Add, {usd(b.price)}</Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
          {inCart.length > 0 && (
            <div className="space-y-3 border-t border-border px-5 py-4">
              <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-sm tabular-nums">
                <dt>Books ({inCart.length})</dt><dd className="text-right">{usd(sum.subtotal)}</dd>
                <dt>Shipping, USPS Media Mail</dt><dd className="text-right">{sum.shipping === 0 ? "Free" : usd(sum.shipping)}</dd>
                <dt className="pt-1 text-base font-semibold">Total</dt><dd className="pt-1 text-right text-base font-semibold">{usd(sum.total)}</dd>
              </dl>
              {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
              <Button size="lg" className="w-full" disabled={paying || !data?.open} onClick={() => void pay()} data-testid="button-checkout">
                {!data?.open ? "Checkout opens soon" : paying ? "Opening secure checkout…" : "Check out"}
              </Button>
              <p className="text-center text-xs text-muted-foreground">Sales tax, where it applies, is added at checkout. You pay on Stripe's secure page. We hold your books for 30 minutes.</p>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </ShopFrame>
  );
}
