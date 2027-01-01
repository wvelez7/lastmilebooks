import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { shippingFor } from "@shared/shop";
import type { ShopBook, ShopData } from "@shared/shop";

// The shopper's cart is a list of book IDs kept on their own device. The server
// decides prices and whether a book is still there.

const CART = "lmb_cart";
const LAST = "lmb_checkout"; // their last checkout, which may still hold their books

function read(): number[] {
  try {
    const v = JSON.parse(localStorage.getItem(CART) ?? "[]");
    return Array.isArray(v) ? v.filter((n) => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}
// Private windows can refuse storage; the cart then lasts as long as the page.
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* nothing to do */ }
}

export const lastCheckout = (): string | null => {
  try { return localStorage.getItem(LAST); } catch { return null; }
};
export const rememberCheckout = (token: string | null) => write(LAST, token);

export function useCart(): { ids: number[]; set: (ids: number[]) => void } {
  const [ids, setIds] = useState(read);
  const set = useCallback((next: number[]) => { setIds(next); write(CART, next.length ? JSON.stringify(next) : null); }, []);
  useEffect(() => {
    // Another tab changed it.
    const on = (e: StorageEvent) => { if (e.key === CART) setIds(read()); };
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, []);
  return { ids, set };
}

// The same order all day and a new one tomorrow, so the front page changes.
export function shuffled(books: ShopBook[], salt = ""): ShopBook[] {
  const seed = new Date().toDateString() + salt;
  const rank = (id: number) => {
    let h = 2166136261;
    for (const c of `${seed}${id}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    return (h ^ (h >>> 13)) >>> 0;
  };
  return books.map((b) => ({ b, n: rank(b.id) })).sort((x, y) => x.n - y.n).map((x) => x.b);
}

export const useShopOpen = (): boolean => useQuery<{ open: boolean }>({ queryKey: ["/api/shop"] }).data?.open ?? false;

export function useShop() {
  return useQuery<ShopData>({
    queryKey: ["shop-books"],
    queryFn: async () => {
      const mine = lastCheckout();
      const res = await fetch(`/api/shop/books${mine ? `?mine=${encodeURIComponent(mine)}` : ""}`);
      if (!res.ok) throw new Error("The shop didn't load");
      return res.json();
    },
    staleTime: 60_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
}

export const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

export function totals(books: ShopBook[]) {
  const subtotal = books.reduce((n, b) => n + b.price, 0);
  const shipping = shippingFor(subtotal, books.reduce((n, b) => n + b.pounds, 0));
  return { subtotal, shipping, total: subtotal + shipping };
}
