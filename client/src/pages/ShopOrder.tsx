import { useEffect } from "react";
import { Link, useParams } from "wouter";
import { useQuery } from "@tanstack/react-query";
import type { ShopOrderView } from "@shared/shop";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { Button } from "@/components/ui/button";
import { lastCheckout, rememberCheckout, usd, useCart } from "@/lib/shop";

// Where Stripe sends the buyer after paying.
export default function ShopOrder() {
  const { token = "" } = useParams();
  const { set } = useCart();
  const { data: o, error } = useQuery<ShopOrderView>({
    queryKey: ["shop-order", token],
    queryFn: async () => {
      const res = await fetch(`/api/shop/orders/${encodeURIComponent(token)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Your order didn't load. Reload the page to try again.");
      return body;
    },
    // Stripe can take a few seconds to say it's paid.
    refetchInterval: (q) => (q.state.data?.status === "open" ? 3000 : false),
  });
  const paid = o?.status === "paid";
  useEffect(() => {
    // Opening an old order's link again leaves a newer cart alone.
    if (!paid || lastCheckout() !== token) return;
    set([]);
    rememberCheckout(null);
  }, [paid, token, set]);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteHeader />
      <main className="mx-auto min-h-[60vh] max-w-xl px-4 py-14 sm:px-6">
        {error && !o ? <p role="alert">{error.message}</p> : !o ? <p>Loading your order…</p> : (
          <>
            <h1 className="font-serif text-3xl font-semibold tracking-tight">
              {paid ? "Thank you for your order." : o.status === "open" ? "Checking your payment…" : "This checkout ended."}
            </h1>
            <p className="mt-3 text-muted-foreground">
              {paid ? `Order ${o.number}. We'll email you a tracking number when your books ship.`
                : o.status === "open" ? "This can take a few seconds. If you haven't paid, you can go back to the shop."
                : "It wasn't paid, so you weren't charged. Your books may still be in the shop."}
            </p>
            {o.problem && <p className="mt-4 rounded-md border border-border bg-card px-4 py-3 text-sm">One of these books had already sold. We'll email you about a refund for it.</p>}
            <ul className="mt-8 divide-y divide-border border-y border-border">
              {o.items.map((i, n) => (
                <li key={n} className="flex justify-between gap-4 py-3 text-sm">
                  <span><span className="font-medium">{i.title}</span>{i.author && <span className="block text-xs text-muted-foreground">{i.author}</span>}</span>
                  <span className="tabular-nums">{usd(i.price)}</span>
                </li>
              ))}
            </ul>
            <dl className="mt-4 grid grid-cols-[1fr_auto] gap-y-1 text-sm tabular-nums">
              <dt>Shipping</dt><dd className="text-right">{o.shipping === 0 ? "Free" : usd(o.shipping)}</dd>
              {o.total > o.subtotal + o.shipping && <><dt>Sales tax</dt><dd className="text-right">{usd(o.total - o.subtotal - o.shipping)}</dd></>}
              <dt className="text-base font-semibold">Total</dt><dd className="text-right text-base font-semibold">{usd(o.total)}</dd>
            </dl>
          </>
        )}
        <Button asChild variant="outline" className="mt-8"><Link href="/shop">Back to the shop</Link></Button>
      </main>
      <SiteFooter />
    </div>
  );
}
