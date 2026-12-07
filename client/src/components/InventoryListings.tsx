import { useCallback, useEffect, useMemo, useState } from "react";
import type { AmazonSide, EbaySide, InventoryListing, InventoryListingsResponse } from "@shared/inventoryMarket";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";

// Every book listed on eBay or Amazon, one line per book, in the style of
// SmartRepricer's inventory: each marketplace's price (editable), the
// repricer's min and max, links to the listings, and the cheapest other copy.

type Api = (method: string, url: string, body?: unknown) => Promise<any>;

type Show = "all" | "both" | "ebay" | "amazon" | "above";
type SortKey = "newest" | "oldest" | "ebayHigh" | "ebayLow" | "amazonHigh" | "amazonLow" | "aboveLowest" | "title";

const SORTS: { key: SortKey; label: string }[] = [
  { key: "newest", label: "Listed: newest first" },
  { key: "oldest", label: "Listed: oldest first" },
  { key: "ebayHigh", label: "eBay price: high to low" },
  { key: "ebayLow", label: "eBay price: low to high" },
  { key: "amazonHigh", label: "Amazon price: high to low" },
  { key: "amazonLow", label: "Amazon price: low to high" },
  { key: "aboveLowest", label: "Furthest above the lowest price" },
  { key: "title", label: "Title" },
];

const SORT_KEY = "lmb-inventory-sort";
const PAGE_SIZE = 50;

function money(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : `$${n.toFixed(2)}`;
}

const conditionLabel = (c: string | null) =>
  c ? c.replace(/_/g, " ").replace(/\b\w/g, (x) => x.toUpperCase()) : null;

const time = (d: string | null) => (d ? Date.parse(d) : null);

// How far your price (with shipping) is above the cheapest other copy, on
// whichever marketplace you're furthest above.
function gapOf(l: InventoryListing): number | null {
  if (!l.lowest) return null;
  const totals = [l.ebay?.total, l.amazon?.total].filter((t): t is number => t !== undefined);
  return totals.length ? Math.max(...totals) - l.lowest.price : null;
}

// Nulls always sort last, whichever way.
function byNumber(a: number | null | undefined, b: number | null | undefined, dir: 1 | -1): number {
  const x = a ?? null;
  const y = b ?? null;
  if (x === null && y === null) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return (x - y) * dir;
}

function sortListings(list: InventoryListing[], sort: SortKey): InventoryListing[] {
  const out = [...list];
  const cmp: Record<SortKey, (a: InventoryListing, b: InventoryListing) => number> = {
    newest: (a, b) => byNumber(time(a.listedAt), time(b.listedAt), -1),
    oldest: (a, b) => byNumber(time(a.listedAt), time(b.listedAt), 1),
    ebayHigh: (a, b) => byNumber(a.ebay?.price, b.ebay?.price, -1),
    ebayLow: (a, b) => byNumber(a.ebay?.price, b.ebay?.price, 1),
    amazonHigh: (a, b) => byNumber(a.amazon?.price, b.amazon?.price, -1),
    amazonLow: (a, b) => byNumber(a.amazon?.price, b.amazon?.price, 1),
    aboveLowest: (a, b) => byNumber(gapOf(a), gapOf(b), -1),
    title: (a, b) => a.title.localeCompare(b.title),
  };
  return out.sort(cmp[sort]);
}

function PriceEditor({
  price,
  onSave,
}: {
  price: number;
  onSave: (price: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState(price.toFixed(2));
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(price.toFixed(2)), [price]);
  const value = Number(draft);
  const changed = draft.trim() !== "" && Number.isFinite(value) && Math.abs(value - price) >= 0.005;

  async function save() {
    if (!changed || saving) return;
    setSaving(true);
    try {
      await onSave(Math.round(value * 100) / 100);
    } catch {
      setDraft(price.toFixed(2));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-center gap-1">
      <span className="text-muted-foreground">$</span>
      <Input
        aria-label="Price"
        className="h-8 w-20 px-2 tabular-nums"
        inputMode="decimal"
        value={draft}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
          if (e.key === "Escape") setDraft(price.toFixed(2));
        }}
      />
      {changed && (
        <Button size="sm" className="h-8 px-2" disabled={saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </Button>
      )}
    </div>
  );
}

function MinMax({ min, max, title }: { min: number; max: number | null; title?: string }) {
  return (
    <div className="text-xs text-muted-foreground tabular-nums" title={title}>
      Min {money(min)} · Max {max === null ? "none" : money(max)}
    </div>
  );
}

function EbayCell({ side, onSave }: { side: EbaySide; onSave: (p: number) => Promise<void> }) {
  return (
    <div className="space-y-1">
      <PriceEditor price={side.price} onSave={onSave} />
      <div className="text-xs text-muted-foreground">
        {side.shipping === null ? "+ calculated shipping" : `+ ${money(side.shipping)} shipping`}
      </div>
      <MinMax min={side.min} max={null} title={`Min comes from: ${side.minSource}`} />
      <a className="text-xs underline" href={side.url} target="_blank" rel="noreferrer">
        View on eBay
      </a>
    </div>
  );
}

function AmazonCell({ side, onSave }: { side: AmazonSide; onSave: (p: number) => Promise<void> }) {
  const limits =
    side.allowedMin !== null || side.allowedMax !== null
      ? `Seller Central allows ${money(side.allowedMin)}–${money(side.allowedMax)}`
      : null;
  return (
    <div className="space-y-1">
      <PriceEditor price={side.price} onSave={onSave} />
      <MinMax min={side.min} max={side.max} title={`Min/max come from: ${side.minMaxSource}`} />
      {limits && <div className="text-xs text-muted-foreground">{limits}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <a className="text-xs underline" href={side.url} target="_blank" rel="noreferrer">
          View on Amazon
        </a>
        {side.hasBuyBox && (
          <Badge variant="outline" className="text-[10px]">
            Buy Box
          </Badge>
        )}
      </div>
    </div>
  );
}

function LowestCell({ l }: { l: InventoryListing }) {
  if (!l.lowest) {
    const checked = l.ebay?.checkedAt || l.amazon?.checkedAt;
    return <span className="text-muted-foreground">{checked ? "No other copies" : "Not checked yet"}</span>;
  }
  const label = `${l.lowest.where}${l.lowest.label ? ` ${l.lowest.label}` : ""}`;
  const vs = (name: string, total: number | undefined) => {
    if (total === undefined) return null;
    const gap = total - l.lowest!.price;
    return (
      <div key={name} className={`text-xs ${gap > 0.005 ? "text-amber-600" : "text-green-700"}`}>
        {name}: {gap > 0.005 ? `${money(gap)} higher` : "you're lowest"}
      </div>
    );
  };
  return (
    <div>
      <span className="font-medium tabular-nums">{money(l.lowest.price)}</span>{" "}
      {l.lowest.url ? (
        <a className="text-xs text-muted-foreground underline" href={l.lowest.url} target="_blank" rel="noreferrer">
          {label}
        </a>
      ) : (
        <span className="text-xs text-muted-foreground">{label}</span>
      )}
      {vs("eBay", l.ebay?.total)}
      {vs("Amazon", l.amazon?.total)}
    </div>
  );
}

export default function InventoryListings({ api }: { api: Api }) {
  const { toast } = useToast();
  const [data, setData] = useState<InventoryListingsResponse | null>(null);
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<SortKey>(() => {
    const saved = localStorage.getItem(SORT_KEY);
    return SORTS.some((s) => s.key === saved) ? (saved as SortKey) : "newest";
  });

  const load = useCallback(async () => {
    try {
      setData(await api("GET", "/api/inventory/listings"));
    } catch (e) {
      toast({ title: "Couldn't load listings", description: (e as Error).message, variant: "destructive" });
    }
  }, [api, toast]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 120_000);
    return () => clearInterval(t);
  }, [load]);

  const all = data?.listings ?? [];
  const counts = useMemo(
    () => ({
      all: all.length,
      both: all.filter((l) => l.ebay && l.amazon).length,
      ebay: all.filter((l) => l.ebay && !l.amazon).length,
      amazon: all.filter((l) => l.amazon && !l.ebay).length,
      above: all.filter((l) => (gapOf(l) ?? 0) > 0.005).length,
    }),
    [all],
  );

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = all.filter((l) => {
      if (show === "both" && !(l.ebay && l.amazon)) return false;
      if (show === "ebay" && !(l.ebay && !l.amazon)) return false;
      if (show === "amazon" && !(l.amazon && !l.ebay)) return false;
      if (show === "above" && !((gapOf(l) ?? 0) > 0.005)) return false;
      if (!q) return true;
      return [l.title, l.isbn, l.ebay?.sku, l.ebay?.itemId, l.amazon?.sku, l.amazon?.asin]
        .filter(Boolean)
        .some((v) => v!.toLowerCase().includes(q));
    });
    return sortListings(filtered, sort);
  }, [all, search, show, sort]);

  useEffect(() => setPage(0), [search, show, sort]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const pageRows = shown.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  // Updates one side of one book after a price change, without a reload.
  function patch(key: string, side: "ebay" | "amazon", price: number) {
    setData((d) =>
      d && {
        ...d,
        listings: d.listings.map((l) => {
          if (l.key !== key || !l[side]) return l;
          const s = l[side]!;
          return { ...l, [side]: { ...s, price, total: Math.round((s.total - s.price + price) * 100) / 100 } };
        }),
      },
    );
  }

  async function savePrice(l: InventoryListing, side: "ebay" | "amazon", price: number) {
    const url =
      side === "ebay"
        ? `/api/inventory/listings/ebay/${encodeURIComponent(l.ebay!.itemId)}/price`
        : `/api/inventory/listings/amazon/${encodeURIComponent(l.amazon!.sku)}/price`;
    try {
      await api("PUT", url, { price });
      patch(l.key, side, price);
      toast({
        title: `${side === "ebay" ? "eBay" : "Amazon"} price set to ${money(price)}`,
        description: side === "amazon" ? "Amazon shows it within about 15 minutes." : l.title,
      });
    } catch (e) {
      toast({ title: "Price not changed", description: (e as Error).message, variant: "destructive" });
      throw e;
    }
  }

  const tabs: { key: Show; label: string }[] = [
    { key: "all", label: "All" },
    { key: "both", label: "On both" },
    { key: "ebay", label: "eBay only" },
    { key: "amazon", label: "Amazon only" },
    { key: "above", label: "Above the lowest price" },
  ];

  return (
    <Card>
      <CardHeader className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle className="text-lg">Listings ({counts.all})</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="w-64"
              placeholder="Search title, SKU, ISBN, ASIN or item ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              aria-label="Sort"
              className="flex h-10 rounded-md border border-input bg-background px-3 text-sm"
              value={sort}
              onChange={(e) => {
                const next = e.target.value as SortKey;
                setSort(next);
                localStorage.setItem(SORT_KEY, next);
              }}
            >
              {SORTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {tabs.map((t) => (
            <Button key={t.key} size="sm" variant={show === t.key ? "default" : "outline"} onClick={() => setShow(t.key)}>
              {t.label} <span className="ml-1 opacity-70">{counts[t.key]}</span>
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          Amazon lists only books you ship yourself. A price you type here goes live right away and becomes the book's
          listed price; the repricers keep working from it. Min and max are the repricers' limits.
        </p>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground">
            <tr className="border-b">
              <th className="py-2 pr-3 font-medium">Book</th>
              <th className="py-2 pr-3 font-medium">Listed</th>
              <th className="py-2 pr-3 font-medium">eBay</th>
              <th className="py-2 pr-3 font-medium">Amazon</th>
              <th className="py-2 pr-3 font-medium">Lowest other copy</th>
            </tr>
          </thead>
          <tbody>
            {pageRows.map((l) => (
              <tr key={l.key} className="border-b align-top last:border-0">
                <td className="py-3 pr-3">
                  <div className="flex gap-3">
                    {l.imageUrl ? (
                      <img src={l.imageUrl} alt="" loading="lazy" className="h-16 w-12 shrink-0 rounded object-cover" />
                    ) : (
                      <div className="h-16 w-12 shrink-0 rounded bg-muted" />
                    )}
                    <div className="min-w-[14rem] max-w-sm">
                      <div className="font-medium leading-snug">{l.title}</div>
                      <div className="mt-1 space-y-0.5 font-mono text-[11px] text-muted-foreground">
                        {conditionLabel(l.condition) && <div className="font-sans">{conditionLabel(l.condition)}</div>}
                        {l.isbn && <div>ISBN {l.isbn}</div>}
                        <div>SKU {l.ebay?.sku ?? l.amazon?.sku ?? "—"}</div>
                        {l.amazon && <div>ASIN {l.amazon.asin}</div>}
                      </div>
                    </div>
                  </div>
                </td>
                <td className="py-3 pr-3 whitespace-nowrap tabular-nums">
                  {l.listedAt ? new Date(l.listedAt).toLocaleDateString() : "—"}
                </td>
                <td className="py-3 pr-3">
                  {l.ebay ? (
                    <EbayCell side={l.ebay} onSave={(p) => savePrice(l, "ebay", p)} />
                  ) : (
                    <span className="text-muted-foreground">Not listed</span>
                  )}
                </td>
                <td className="py-3 pr-3">
                  {l.amazon ? (
                    <AmazonCell side={l.amazon} onSave={(p) => savePrice(l, "amazon", p)} />
                  ) : (
                    <span className="text-muted-foreground">Not listed</span>
                  )}
                </td>
                <td className="py-3 pr-3">
                  <LowestCell l={l} />
                </td>
              </tr>
            ))}
            {pageRows.length === 0 && (
              <tr>
                <td colSpan={5} className="py-6 text-center text-muted-foreground">
                  {data ? "No books match." : "Loading…"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {pages > 1 && (
          <div className="mt-4 flex items-center justify-between text-sm">
            <span className="text-muted-foreground">
              {page * PAGE_SIZE + 1}–{Math.min(shown.length, (page + 1) * PAGE_SIZE)} of {shown.length}
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>
                Previous
              </Button>
              <Button size="sm" variant="outline" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
                Next
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
