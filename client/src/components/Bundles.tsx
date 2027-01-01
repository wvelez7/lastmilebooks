import { Link } from "wouter";
import { Check } from "lucide-react";
import { bundlePath } from "@shared/bundles";
import type { Bundle } from "@shared/bundles";
import { FREE_SHIPPING_FROM } from "@shared/shop";
import { Button } from "@/components/ui/button";
import { usd } from "@/lib/shop";

const COLORS = ["#CFE3E8", "#F3D9D3", "#E3DDF0", "#DDE3D0"];
const TILT = ["-rotate-6 translate-y-3", "-rotate-3 translate-y-1", "translate-y-0", "rotate-3 translate-y-1", "rotate-6 translate-y-3"];

const offer = (b: Bundle) => `${b.books.length} books${b.price >= FREE_SHIPPING_FROM ? ", ships free" : ""}`;

function BundleCard({ bundle: b, color }: { bundle: Bundle; color: string }) {
  return (
    <Link href={bundlePath(b)} className="group flex h-full flex-col overflow-hidden rounded-lg" style={{ background: color }} data-testid={`bundle-${b.slug}`}>
      <span className="flex h-44 items-center justify-center overflow-hidden px-4 pt-5" aria-hidden>
        {b.books.slice(0, 5).map((x, n) => (
          <img key={x.id} src={x.photo!} alt="" loading="lazy" className={`h-32 w-[5.3rem] object-cover shadow-md ${n ? "-ml-6" : ""} ${TILT[n]}`} />
        ))}
      </span>
      <span className="flex flex-1 items-end justify-between gap-3 p-4">
        <span>
          <span className="block font-serif text-lg font-bold leading-tight group-hover:underline">{b.name}</span>
          <span className="mt-1 block text-sm font-medium">{offer(b)}</span>
        </span>
        <span className="text-2xl font-bold leading-none tabular-nums">{usd(b.price)}</span>
      </span>
    </Link>
  );
}

export function BundleGrid({ bundles }: { bundles: Bundle[] }) {
  return (
    <ul className="mt-5 grid gap-4 sm:grid-cols-2 md:gap-6 lg:grid-cols-3">
      {bundles.map((b, n) => <li key={b.slug}><BundleCard bundle={b} color={COLORS[n % COLORS.length]} /></li>)}
    </ul>
  );
}

export function AddBundle({ bundle: b, has, room, add }: { bundle: Bundle; has: (id: number) => boolean; room: number; add: (ids: number[]) => void }) {
  const missing = b.books.filter((x) => !has(x.id)).map((x) => x.id);
  if (!missing.length) return <p className="flex min-h-12 items-center gap-2 font-semibold" role="status"><Check className="h-5 w-5" aria-hidden />All {b.books.length} books are in your cart</p>;
  return (
    <Button size="lg" className="min-h-12 px-7 text-base font-bold" disabled={missing.length > room} onClick={() => add(missing)} data-testid="button-add-bundle">
      {missing.length > room ? "Your cart is full" : missing.length < b.books.length ? `Add the other ${missing.length} to cart` : `Add all ${b.books.length} to cart`}
    </Button>
  );
}
