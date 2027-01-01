import { useEffect, useMemo, useState } from "react";
import { Check, Search, ShoppingCart, Truck, X } from "lucide-react";
import { findBooks, readRequest, searchWords } from "@shared/finder";
import { FREE_SHIPPING_FROM, MAX_BOOKS } from "@shared/shop";
import type { ShopBook } from "@shared/shop";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { lastCheckout, rememberCheckout, totals, usd, useCart, useShop } from "@/lib/shop";

// The public shop. Prices and stock come from the server; see server/inventory/shop.ts.

const PAGE = 48;
const SELECT = "h-11 rounded-md border border-input bg-background px-3 text-sm";

// A plain bookcloth cover for a book with no photo, in a color that stays the same each visit.
const CLOTH = ["#2E5D3A", "#7A3B2E", "#2F4A66", "#8A6420", "#4B3A5E", "#3F5B58", "#6B2F43", "#50552B"];

function Cover({ book, className = "" }: { book: ShopBook; className?: string }) {
  const [broken, setBroken] = useState(false);
  if (book.photo && !broken) {
    return (
      <div className={`flex items-center justify-center overflow-hidden rounded-md bg-secondary/60 ${className}`}>
        <img src={book.photo} alt={`Cover of ${book.title}`} loading="lazy" className="h-full w-full object-contain"
          onError={() => setBroken(true)}
          // Open Library answers a missing cover with a one-pixel picture.
          onLoad={(e) => { if (e.currentTarget.naturalWidth < 10) setBroken(true); }} />
      </div>
    );
  }
  const n = Array.from(book.title).reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  return (
    <div aria-hidden className={`flex flex-col justify-between overflow-hidden rounded-md p-3 text-[#F7F2E6] ${className}`} style={{ background: CLOTH[n % CLOTH.length] }}>
      <span className="line-clamp-5 font-serif text-sm font-semibold leading-snug sm:text-base">{book.title}</span>
      <span className="line-clamp-2 text-xs opacity-90">{book.author}</span>
    </div>
  );
}

function FreeShipping({ subtotal }: { subtotal: number }) {
  const left = FREE_SHIPPING_FROM - subtotal;
  return (
    <div>
      <p className="text-sm font-medium">{left <= 0 ? "Your order ships free." : `Add ${usd(left)} more for free shipping.`}</p>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
        <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, (subtotal / FREE_SHIPPING_FROM) * 100)}%` }} />
      </div>
    </div>
  );
}

export default function Shop() {
  const { data, isError, refetch } = useShop();
  const cart = useCart();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [format, setFormat] = useState("");
  const [sort, setSort] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState(false);
  const [paying, setPaying] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const was = document.title;
    document.title = "Shop used books, $5 and under | Last Mile Books";
    window.scrollTo(0, 0);
    // The browser's Back button can bring this page back as it was left, mid-checkout.
    const back = (e: PageTransitionEvent) => { if (e.persisted) { setPaying(false); void refetch(); } };
    window.addEventListener("pageshow", back);
    return () => { document.title = was; window.removeEventListener("pageshow", back); };
  }, [refetch]);
  useEffect(() => setShown(PAGE), [search, category, format, sort]);

  const books = data?.books ?? [];
  const byId = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  // The same search the team's book finder uses, so "world war 2 hardcover" works.
  const searchable = useMemo(
    () => books.map((b) => {
      const book = { id: b.id, title: b.title, author: b.author, box: "", theme: b.category, format: b.format, size: "" as const, subjects: b.subjects, notes: "", quantity: b.quantity };
      return { book, words: searchWords(book) };
    }),
    [books],
  );
  const categories = useMemo(() => Array.from(new Set(books.map((b) => b.category).filter(Boolean))).sort(), [books]);

  const { list, close } = useMemo(() => {
    const found = search.trim() ? findBooks(searchable, readRequest(search)) : null;
    const ids = found ? new Set([...found.fits, ...found.check].map((b) => b.id)) : null;
    const list = books.filter((b) => (!ids || ids.has(b.id)) && (!category || b.category === category) && (!format || b.format === format));
    if (sort === "title") list.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === "author") list.sort((a, b) => a.author.localeCompare(b.author));
    if (sort === "price") list.sort((a, b) => a.price - b.price);
    return { list, close: found?.close ?? false };
  }, [books, searchable, search, category, format, sort]);

  const inCart = cart.ids.flatMap((id) => byId.get(id) ?? []);
  const sold = data ? cart.ids.length - inCart.length : 0;
  const sum = totals(inCart);
  const has = (id: number) => cart.ids.includes(id);
  const full = inCart.length >= MAX_BOOKS;
  const add = (id: number) => cart.set([...inCart.map((b) => b.id).filter((x) => x !== id), id]);
  const remove = (id: number) => cart.set(cart.ids.filter((x) => x !== id));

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
      window.location.href = body.url;
      // An order already paid is a page of this site, so nothing reloads.
      if (body.url.startsWith("/")) setPaying(false);
    } catch (e) {
      setMessage(e instanceof TypeError ? "We couldn't reach the shop. Check your connection and try again." : (e as Error).message);
      setPaying(false);
    }
  };

  return (
    <div className="min-h-screen bg-background pb-24 text-foreground">
      <SiteHeader />
      <section className="border-b border-border/70 bg-secondary/40">
        <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 md:py-14">
          <h1 className="font-serif text-3xl font-semibold tracking-tight md:text-5xl">Used books, $5 and under.</h1>
          <p className="mt-3 flex items-center gap-2 text-base text-muted-foreground">
            <Truck className="h-5 w-5 shrink-0 text-primary" aria-hidden />
            Free shipping on orders of {usd(FREE_SHIPPING_FROM)} or more.
          </p>
        </div>
      </section>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto_auto]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-muted-foreground" aria-hidden />
            <Input type="search" className="h-11 pl-9" aria-label="Search books" placeholder="Title, author or subject" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <select className={SELECT} aria-label="Category" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {categories.map((c) => <option key={c}>{c}</option>)}
          </select>
          <select className={SELECT} aria-label="Format" value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="">Any format</option>
            <option>Hardcover</option>
            <option>Paperback</option>
          </select>
          <select className={SELECT} aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="">Sort by</option>
            <option value="title">Title</option>
            <option value="author">Author</option>
            <option value="price">Lowest price</option>
          </select>
        </div>

        {data && !data.open && (
          <p className="mt-4 rounded-md border border-border bg-card px-4 py-3 text-sm">Checkout opens soon. You can look around and fill a cart until then.</p>
        )}
        <p className="mt-4 text-sm text-muted-foreground" aria-live="polite">
          {isError ? "" : !data ? "Loading books…" : close && list.length ? "No book matches all of that. These are the closest." : `${list.length} ${list.length === 1 ? "book" : "books"}`}
        </p>
        {isError && !data && (
          <div className="py-12 text-center">
            <p>The shop didn't load.</p>
            <Button className="mt-3" variant="outline" onClick={() => void refetch()}>Try again</Button>
          </div>
        )}
        {data && list.length === 0 && (
          <div className="py-12 text-center">
            <p>{books.length ? "No books match." : "No books are for sale right now. Please check back soon."}</p>
            {books.length > 0 && <Button className="mt-3" variant="outline" onClick={() => { setSearch(""); setCategory(""); setFormat(""); }}>Show all books</Button>}
          </div>
        )}

        <ul className="mt-4 grid grid-cols-2 gap-x-4 gap-y-8 sm:grid-cols-3 lg:grid-cols-4">
          {list.slice(0, shown).map((b) => (
            <li key={b.id} className="flex flex-col" data-testid={`book-${b.id}`}>
              <Cover book={b} className="aspect-[3/4] w-full" />
              <h2 className="mt-3 line-clamp-2 text-sm font-semibold leading-snug">{b.title}</h2>
              <p className="line-clamp-1 text-sm text-muted-foreground">{b.author}</p>
              <p className="mt-1 text-xs text-muted-foreground">{[b.format, "Used"].filter(Boolean).join(", ")}</p>
              {b.condition.length > 0 && <p className="text-xs text-muted-foreground">{b.condition.join(", ")}</p>}
              <div className="mt-auto flex items-center justify-between gap-2 pt-3">
                <span className="text-lg font-semibold tabular-nums">{usd(b.price)}</span>
                {has(b.id)
                  ? <Button variant="outline" className="min-h-10 px-3" aria-label={`Remove ${b.title} from cart`} onClick={() => remove(b.id)}><Check className="h-4 w-4" aria-hidden />In cart</Button>
                  : <Button className="min-h-10 px-3" disabled={full} aria-label={`Add ${b.title} to cart`} onClick={() => add(b.id)}>Add to cart</Button>}
              </div>
            </li>
          ))}
        </ul>
        {list.length > shown && (
          <div className="mt-10 text-center"><Button variant="outline" size="lg" onClick={() => setShown(shown + PAGE)}>Show more books</Button></div>
        )}

        <section className="mt-16 grid gap-6 border-t border-border/70 pt-8 text-sm text-muted-foreground sm:grid-cols-2">
          <div>
            <h2 className="font-semibold text-foreground">Shipping</h2>
            <p className="mt-1">We ship anywhere in the United States by USPS Media Mail. Under {usd(FREE_SHIPPING_FROM)}, you pay by weight, and the cart shows the cost before you check out. Sales tax, where it applies, is added at checkout.</p>
          </div>
          <div>
            <h2 className="font-semibold text-foreground">About our books</h2>
            <p className="mt-1">Every book is used, and most are the only copy we have. Covers are stock pictures, so yours may be a different printing. Is something wrong with your order? Email <a className="underline" href="mailto:haylee@lastmilebooks.com">haylee@lastmilebooks.com</a>.</p>
          </div>
          {books.some((b) => b.photo?.includes("openlibrary.org")) && <p className="text-xs">Some covers come from <a className="underline" href="https://openlibrary.org">Open Library</a>.</p>}
        </section>
      </main>
      <SiteFooter />

      {cart.ids.length > 0 && !open && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background/95 backdrop-blur">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
            <div className="min-w-0 flex-1 sm:max-w-sm">{data ? <FreeShipping subtotal={sum.subtotal} /> : null}</div>
            <Button size="lg" onClick={() => setOpen(true)} data-testid="button-cart"><ShoppingCart className="h-4 w-4" aria-hidden />Cart ({inCart.length})</Button>
          </div>
        </div>
      )}

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
          <SheetHeader className="border-b border-border px-5 py-4 text-left">
            <SheetTitle className="font-serif text-xl">Your cart</SheetTitle>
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
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium leading-snug">{b.title}</p>
                    <p className="text-xs text-muted-foreground">{[b.author, b.format].filter(Boolean).join(", ")}</p>
                  </div>
                  <span className="text-sm font-medium tabular-nums">{usd(b.price)}</span>
                  <Button variant="ghost" size="icon" className="-mr-2 -mt-2" aria-label={`Remove ${b.title}`} onClick={() => remove(b.id)}><X className="h-4 w-4" /></Button>
                </li>
              ))}
            </ul>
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
    </div>
  );
}
