import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { Search, ShoppingCart } from "lucide-react";
import { DEPARTMENTS, FREE_SHIPPING_FROM, RETURNS } from "@shared/shop";
import { Signup } from "@/components/Signup";
import { usd } from "@/lib/shop";

// The shop's own header and footer. Its colors are .shop-theme in index.css.

const WRAP = "mx-auto max-w-7xl px-4 sm:px-6";
export const searchLink = (words: string) => `/shop/search/${encodeURIComponent(words)}`;

interface Props {
  children: ReactNode;
  search?: string; // what the page is showing results for
  department?: string;
  signup?: boolean;
  cart?: { count: number; open: () => void };
}

export function ShopFrame({ children, search = "", department, signup = true, cart }: Props) {
  const [, go] = useLocation();
  const [words, setWords] = useState(search);
  useEffect(() => setWords(search), [search]);
  const menu = useRef<HTMLUListElement>(null);
  useEffect(() => {
    // On a phone the department you're in can be off the side of the menu.
    const on = menu.current?.querySelector<HTMLElement>("[aria-current]");
    if (on && menu.current) menu.current.scrollLeft = on.offsetLeft - menu.current.offsetLeft - 16;
  }, [department]);
  const find = (e: FormEvent) => {
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur(); // puts a phone's keyboard away
    go(words.trim() ? searchLink(words.trim()) : "/shop/all");
  };
  const tab = (on: boolean) => `block whitespace-nowrap border-b-2 py-3 text-sm font-semibold ${on ? "border-primary text-primary" : "border-transparent hover:border-foreground"}`;

  return (
    <div className="shop-theme flex min-h-screen flex-col">
      <p className="bg-foreground px-4 py-2 text-center text-sm font-medium text-background">Free shipping on orders of {usd(FREE_SHIPPING_FROM)} or more</p>
      <header className="top-0 z-40 border-b md:sticky border-border bg-background">
        <div className={`${WRAP} grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-3 py-3 md:grid-cols-[auto_1fr_auto] md:gap-x-8 md:py-4`}>
          <Link href="/shop" className="font-serif text-xl font-extrabold leading-none tracking-tight md:text-2xl" data-testid="link-shop-home">Last Mile Books</Link>
          <form onSubmit={find} role="search" className="order-last col-span-2 flex h-11 overflow-hidden rounded-md border-2 border-foreground focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 md:order-none md:col-span-1 md:h-12">
            <input type="search" aria-label="Search books" placeholder="Search by title, author or subject" value={words} onChange={(e) => setWords(e.target.value)}
              className="min-w-0 flex-1 bg-transparent px-4 text-base outline-none placeholder:text-muted-foreground" />
            <button type="submit" className="flex items-center gap-2 bg-foreground px-4 text-sm font-semibold text-background hover:opacity-90 md:px-6">
              <Search className="h-4 w-4" aria-hidden /><span className="sr-only md:not-sr-only">Search</span>
            </button>
          </form>
          {cart ? (
            <button onClick={cart.open} className="flex h-11 items-center gap-2 rounded-md px-2 text-sm font-semibold hover:bg-secondary" data-testid="button-cart">
              <ShoppingCart className="h-6 w-6" aria-hidden />Cart
              <span className={`min-w-6 rounded-full px-1.5 py-0.5 text-center text-xs font-bold tabular-nums ${cart.count ? "bg-primary text-primary-foreground" : "bg-secondary"}`}>{cart.count}</span>
            </button>
          ) : <Link href="/shop" className="text-sm font-semibold hover:underline">Back to the shop</Link>}
        </div>
        <nav aria-label="Departments" className="border-t border-border">
          <ul ref={menu} className={`${WRAP} flex gap-6 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}>
            <li><Link href="/shop/all" aria-current={department === "all" ? "page" : undefined} className={tab(department === "all")}>All books</Link></li>
            <li><Link href="/shop/bundles" aria-current={department === "bundles" ? "page" : undefined} className={tab(department === "bundles")}>Bundles</Link></li>
            {DEPARTMENTS.map((d) => <li key={d.slug}><Link href={`/shop/books/${d.slug}`} aria-current={department === d.slug ? "page" : undefined} className={tab(department === d.slug)}>{d.menu ?? d.name}</Link></li>)}
          </ul>
        </nav>
      </header>

      <main className="flex-1">{children}</main>

      {signup && <Signup />}

      <footer className={`${signup ? "" : "mt-16"} bg-foreground text-sm text-background ${cart?.count ? "pb-20" : ""}`}>
        <div className={`${WRAP} grid gap-8 py-12 sm:grid-cols-2 lg:grid-cols-4`}>
          <div>
            <h2 className="font-serif text-base font-bold">Shipping</h2>
            <p className="mt-2 opacity-80">We ship anywhere in the United States by USPS Media Mail. Under {usd(FREE_SHIPPING_FROM)}, you pay by weight, and the cart shows the cost before you check out. Sales tax, where it applies, is added at checkout.</p>
          </div>
          <div>
            <h2 className="font-serif text-base font-bold">About our books</h2>
            <p className="mt-2 opacity-80">Every book is used, and most are the only copy we have. Covers are stock pictures, so yours may be a different printing. Many come from <a className="underline" href="https://openlibrary.org">Open Library</a>.</p>
          </div>
          <div>
            <h2 className="font-serif text-base font-bold">Returns and help</h2>
            <p className="mt-2 opacity-80">{RETURNS} Our address is <a className="underline" href="mailto:haylee@lastmilebooks.com">haylee@lastmilebooks.com</a>.</p>
          </div>
          <div>
            <h2 className="font-serif text-base font-bold">Last Mile Books</h2>
            <ul className="mt-2 space-y-2 opacity-80">
              <li><a href="/" className="hover:underline" data-testid="link-home">Donate your books</a></li>
              <li><a href="/privacy.html" className="hover:underline">Privacy</a></li>
              <li><Link href="/shop/unsubscribe" className="hover:underline">Stop new arrivals emails</Link></li>
            </ul>
          </div>
        </div>
      </footer>
    </div>
  );
}
