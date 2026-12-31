import { useCallback, useEffect, useMemo, useState } from "react";
import type { KeyboardEvent } from "react";
import type { AmazonSide, CrosslistPreview, EbaySide, InventoryListing, InventoryListingsResponse, MatchResult } from "@shared/inventoryMarket";
import { atMin, matchMin, matchPrice } from "@shared/inventoryMarket";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import BulkActions, { SelectBox, SelectRow, useSelection } from "@/components/BulkActions";
import type { BulkBook } from "@shared/bulk";

// Every book listed on eBay or Amazon, one line per book, in the style of
// SmartRepricer's inventory: each marketplace's price (editable), the
// repricer's min and max, links to the listings, and the cheapest other copy.

type Api = (method: string, url: string, body?: unknown) => Promise<any>;

type Show = "all" | "both" | "ebay" | "amazon" | "above" | "atMin" | "twice";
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

const toCents = (n: number) => Math.round(n * 100);

// A typed price in cents, or null when there isn't one.
function parseCap(text: string): number | null {
  const t = text.trim().replace(/^\$/, "");
  return /^(\d+\.?\d*|\.\d+)$/.test(t) ? toCents(Number(t)) : null;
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

const SOURCE_LABELS: Record<string, string> = {
  manual: "set by you",
  listed: "your listed price",
  percent: "% under listed price",
  new: "new-listing range",
  file: "from SmartRepricer file",
  default: "default",
};

type SaveMinMax = (min: number | null, max: number | null) => Promise<void>;

// The repricer's min (and max, on Amazon), shown with where it comes from and
// editable in place. Clearing a hand-set min/max puts the book back on the
// automatic one.
function MinMaxEditor({
  min,
  max,
  source,
  hasMax,
  onSave,
}: {
  min: number;
  max: number | null;
  source: string;
  hasMax: boolean;
  onSave: SaveMinMax;
}) {
  const [editing, setEditing] = useState(false);
  const [minDraft, setMinDraft] = useState("");
  const [maxDraft, setMaxDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const manual = source === "manual";

  function start() {
    setMinDraft(min.toFixed(2));
    setMaxDraft(max === null ? "" : max.toFixed(2));
    setEditing(true);
  }

  async function submit(nextMin: number | null, nextMax: number | null) {
    setSaving(true);
    try {
      await onSave(nextMin, nextMax);
      setEditing(false);
    } catch {
      // the toast says why; keep the drafts so it can be fixed
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <div className="text-xs text-muted-foreground tabular-nums">
        Min {money(min)}
        {hasMax && <> · Max {money(max)}</>}{" "}
        <span className="opacity-70">({SOURCE_LABELS[source] ?? source})</span>{" "}
        <button type="button" className="underline hover:text-foreground" onClick={start}>
          Edit
        </button>
      </div>
    );
  }

  const minValue = Number(minDraft);
  const maxValue = Number(maxDraft);
  const valid =
    minDraft.trim() !== "" &&
    Number.isFinite(minValue) &&
    minValue >= 0.99 &&
    (!hasMax || (maxDraft.trim() !== "" && Number.isFinite(maxValue) && maxValue >= minValue));
  const save = () => {
    if (valid && !saving) void submit(Math.round(minValue * 100) / 100, hasMax ? Math.round(maxValue * 100) / 100 : null);
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Enter") save();
    if (e.key === "Escape") setEditing(false);
  };

  return (
    <div className="space-y-1 rounded border bg-muted/40 p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        <span className="w-7 text-muted-foreground">Min</span>
        <Input
          aria-label="Min price"
          className="h-7 w-20 px-2 text-xs tabular-nums"
          inputMode="decimal"
          value={minDraft}
          disabled={saving}
          autoFocus
          onChange={(e) => setMinDraft(e.target.value)}
          onKeyDown={keys}
        />
      </div>
      {hasMax && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="w-7 text-muted-foreground">Max</span>
          <Input
            aria-label="Max price"
            className="h-7 w-20 px-2 text-xs tabular-nums"
            inputMode="decimal"
            value={maxDraft}
            disabled={saving}
            onChange={(e) => setMaxDraft(e.target.value)}
            onKeyDown={keys}
          />
        </div>
      )}
      {hasMax && maxDraft.trim() !== "" && Number.isFinite(maxValue) && maxValue < minValue && (
        <div className="text-destructive">The max is below the min.</div>
      )}
      <div className="flex flex-wrap gap-1 pt-1">
        <Button size="sm" className="h-7 px-2 text-xs" disabled={!valid || saving} onClick={save}>
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={saving} onClick={() => setEditing(false)}>
          Cancel
        </Button>
        {manual && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={saving}
            onClick={() => void submit(null, null)}
          >
            Use automatic
          </Button>
        )}
      </div>
    </div>
  );
}

function EbayCell({
  side,
  onSave,
  onSaveMinMax,
}: {
  side: EbaySide;
  onSave: (p: number) => Promise<void>;
  onSaveMinMax: SaveMinMax;
}) {
  return (
    <div className="space-y-1">
      <PriceEditor price={side.price} onSave={onSave} />
      <div className="text-xs text-muted-foreground">
        {side.shipping === null ? "+ calculated shipping" : `+ ${money(side.shipping)} shipping`}
      </div>
      <MinMaxEditor min={side.min} max={null} source={side.minSource} hasMax={false} onSave={onSaveMinMax} />
      <a className="text-xs underline" href={side.url} target="_blank" rel="noreferrer">
        View on eBay
      </a>
    </div>
  );
}

function AmazonCell({
  side,
  onSave,
  onSaveMinMax,
}: {
  side: AmazonSide;
  onSave: (p: number) => Promise<void>;
  onSaveMinMax: SaveMinMax;
}) {
  const limits =
    side.allowedMin !== null || side.allowedMax !== null
      ? `Seller Central allows ${money(side.allowedMin)}–${money(side.allowedMax)}`
      : null;
  return (
    <div className="space-y-1">
      <PriceEditor price={side.price} onSave={onSave} />
      <MinMaxEditor min={side.min} max={side.max} source={side.minMaxSource} hasMax onSave={onSaveMinMax} />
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

// For a book that's only on Amazon: shows what would go on eBay, then lists it.
function CrosslistButton({
  load,
  onList,
}: {
  load: () => Promise<CrosslistPreview>;
  onList: (price: number) => Promise<void>;
}) {
  const [preview, setPreview] = useState<CrosslistPreview | null>(null);
  const [price, setPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function attempt(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!preview) {
    return (
      <div className="max-w-[13rem] space-y-1">
        <div className="text-muted-foreground">Not listed</div>
        <Button
          size="sm"
          variant="outline"
          className="h-8 px-2 text-xs"
          disabled={busy}
          onClick={() =>
            void attempt(async () => {
              const p = await load();
              setPreview(p);
              setPrice(p.price.toFixed(2));
            })
          }
        >
          {busy ? "Checking Amazon…" : "List on eBay"}
        </Button>
        {error && <div role="alert" className="text-xs text-destructive">{error}</div>}
      </div>
    );
  }

  const value = Number(price);
  const valid = price.trim() !== "" && Number.isFinite(value) && value >= 0.99 && value <= 10000;
  const list = () => {
    if (valid) void attempt(() => onList(Math.round(value * 100) / 100));
  };
  const low = preview.ebayLowest;
  return (
    <div className="w-52 space-y-1.5 rounded border bg-muted/40 p-2 text-xs">
      <div className="font-medium">List on eBay</div>
      <div>
        {preview.condition}, {preview.quantity} {preview.quantity === 1 ? "copy" : "copies"}
      </div>
      {preview.note && <div className="line-clamp-3 text-muted-foreground">{preview.note}</div>}
      <div className="flex items-center gap-1">
        <span className="text-muted-foreground">$</span>
        <Input
          aria-label="eBay price"
          className="h-8 w-20 px-2 tabular-nums"
          inputMode="decimal"
          value={price}
          disabled={busy}
          onChange={(e) => setPrice(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") list();
            if (e.key === "Escape") setPreview(null);
          }}
        />
        <span className="text-muted-foreground">+ your shipping</span>
      </div>
      <div className="text-muted-foreground">
        {low ? (
          <>
            Lowest on eBay:{" "}
            <a className="underline" href={low.url ?? undefined} target="_blank" rel="noreferrer">
              {money(low.price)}
              {low.shipping === null ? "" : low.shipping === 0 ? ", free shipping" : ` + ${money(low.shipping)}`}
            </a>
            {low.condition ? ` (${low.condition})` : ""}
          </>
        ) : (
          "No other copies found on eBay"
        )}
      </div>
      {error && <div role="alert" className="text-destructive">{error}</div>}
      <div className="flex gap-1 pt-1">
        <Button size="sm" className="h-8 px-2 text-xs" disabled={!valid || busy} onClick={list}>
          {busy ? "Listing…" : "List it"}
        </Button>
        <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" disabled={busy} onClick={() => setPreview(null)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

// What "Match Lowest Price" would do on each marketplace, for the confirm step.
function matchPlan(l: InventoryListing) {
  if (!l.lowest) return [];
  const lowest = l.lowest.price;
  const plan: { name: string; from: number; price: number; min: number | null; fromMin: number }[] = [];
  for (const [name, side] of [["eBay", l.ebay], ["Amazon", l.amazon]] as const) {
    if (!side) continue;
    const price = matchPrice(side, lowest);
    if (price !== null) plan.push({ name, from: side.price, price, min: matchMin(side.min, price), fromMin: side.min });
  }
  return plan;
}

function MatchButton({ l, onMatch }: { l: InventoryListing; onMatch: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const plan = matchPlan(l);
  if (plan.length === 0) return null;
  if (!confirming) {
    return (
      <Button size="sm" variant="outline" className="mt-2 h-7 px-2 text-xs" onClick={() => setConfirming(true)}>
        Match Lowest Price
      </Button>
    );
  }
  return (
    <div className="mt-2 space-y-1 rounded border bg-muted/40 p-2 text-xs">
      {plan.map((p) => (
        <div key={p.name}>
          <span className="font-medium">{p.name}:</span> {money(p.from)} → {money(p.price)}
          {p.min !== null && (
            <div className="text-muted-foreground">
              min {money(p.fromMin)} → {money(p.min)}
            </div>
          )}
        </div>
      ))}
      <div className="flex gap-1 pt-1">
        <Button
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onMatch();
              setConfirming(false);
            } catch {
              // the toast says why
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Changing…" : "Change price"}
        </Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function LowestCell({ l, onMatch }: { l: InventoryListing; onMatch: () => Promise<void> }) {
  if (!l.lowest) {
    const checked = l.ebay?.checkedAt || l.amazon?.checkedAt;
    return <span className="text-muted-foreground">{checked ? "No other copies" : "Not checked yet"}</span>;
  }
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
      {(l.offers.length ? l.offers : [l.lowest]).map((o, i) => {
        const text = (
          <>
            <span className={`tabular-nums ${i === 0 ? "font-medium" : "text-xs"}`}>{money(o.price)}</span>{" "}
            <span className="text-xs">
              {o.where}
              {o.label ? ` ${o.label}` : ""}
            </span>
            {o.url && <span className="ml-0.5 text-[10px]">↗</span>}
          </>
        );
        return (
          <div key={o.where} className={i === 0 ? "" : "text-muted-foreground"}>
            {o.url ? (
              <a
                className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                href={o.url}
                target="_blank"
                rel="noreferrer"
                title={o.where === "Amazon" ? "Opens all offers for this book on Amazon" : "Opens this copy on eBay"}
              >
                {text}
              </a>
            ) : (
              text
            )}
          </div>
        );
      })}
      {vs("eBay", l.ebay?.total)}
      {vs("Amazon", l.amazon?.total)}
      <MatchButton l={l} onMatch={onMatch} />
    </div>
  );
}

export default function InventoryListings({ api }: { api: Api }) {
  const { toast } = useToast();
  const [data, setData] = useState<InventoryListingsResponse | null>(null);
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [maxAmazon, setMaxAmazon] = useState("");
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
      atMin: all.filter(atMin).length,
      twice: all.filter((l) => l.sameBook > 0).length,
    }),
    [all],
  );

  // "Amazon price at or below": null when it's empty or not a price yet.
  const amazonCap = parseCap(maxAmazon);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = all.filter((l) => {
      if (show === "both" && !(l.ebay && l.amazon)) return false;
      if (show === "ebay" && !(l.ebay && !l.amazon)) return false;
      if (show === "amazon" && !(l.amazon && !l.ebay)) return false;
      if (show === "above" && !((gapOf(l) ?? 0) > 0.005)) return false;
      if (show === "atMin" && !atMin(l)) return false;
      if (show === "twice" && l.sameBook === 0) return false;
      if (amazonCap !== null && !(l.amazon && toCents(l.amazon.price) <= amazonCap)) return false;
      if (!q) return true;
      return [l.title, l.isbn, l.bookKey, l.ebay?.sku, l.ebay?.itemId, l.amazon?.sku, l.amazon?.asin]
        .filter(Boolean)
        .some((v) => v!.toLowerCase().includes(q));
    });
    const sorted = sortListings(filtered, sort);
    // Keep the lines for the same book together, in the order you picked.
    if (show !== "twice") return sorted;
    const first = new Map<string, number>();
    sorted.forEach((l, i) => first.has(l.bookKey!) || first.set(l.bookKey!, i));
    return sorted
      .map((l, i) => ({ l, i }))
      .sort((a, b) => first.get(a.l.bookKey!)! - first.get(b.l.bookKey!)! || a.i - b.i)
      .map((x) => x.l);
  }, [all, search, show, sort, amazonCap]);

  useEffect(() => setPage(0), [search, show, sort, amazonCap]);
  const atCap = amazonCap === null ? 0 : shown.filter((l) => toCents(l.amazon!.price) === amazonCap).length;
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const pageRows = shown.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  // Books you've ticked, for the bulk actions. Ones no longer listed drop out.
  const selection = useSelection();
  const picked = useMemo((): BulkBook[] => {
    const onEbay = new Set(all.filter((l) => l.ebay && l.bookKey).map((l) => l.bookKey));
    return all
      .filter((l) => selection.keys.has(l.key))
      .map((l) => ({
        key: l.key,
        title: l.title,
        ebay: l.ebay && { ...l.ebay, id: l.ebay.itemId, allowedMin: null, allowedMax: null },
        amazon: l.amazon && { ...l.amazon, id: l.amazon.sku },
        ebayTwin: !l.ebay && onEbay.has(l.bookKey),
      }));
  }, [all, selection.keys]);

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

  async function saveMinMax(l: InventoryListing, side: "ebay" | "amazon", min: number | null, max: number | null) {
    const url =
      side === "ebay"
        ? `/api/ebay-repricer/listings/${encodeURIComponent(l.ebay!.itemId)}/min`
        : `/api/repricer/listings/${encodeURIComponent(l.amazon!.sku)}/minmax`;
    try {
      await api("PUT", url, side === "ebay" ? { min } : { min, max });
      await load(); // the page works out the min/max that now applies
      toast({
        title: min === null ? "Back on the automatic min/max" : `${side === "ebay" ? "eBay" : "Amazon"} min/max saved`,
        description: "The repricer uses it from its next run.",
      });
    } catch (e) {
      toast({ title: "Min/max not saved", description: (e as Error).message, variant: "destructive" });
      throw e;
    }
  }

  async function matchLowest(l: InventoryListing) {
    try {
      const { results } = (await api("POST", "/api/inventory/listings/match", { key: l.key })) as { results: MatchResult[] };
      await load();
      const name = (r: MatchResult) => (r.side === "ebay" ? "eBay" : "Amazon");
      const done = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      if (done.length) {
        toast({
          title: "Matched the lowest price",
          description: done
            .map((r) => `${name(r)} ${money(r.price)}${r.min !== undefined ? `, min ${money(r.min)}` : ""}`)
            .join(" · "),
        });
      }
      if (failed.length) {
        toast({
          title: `Couldn't change ${failed.map(name).join(" and ")}`,
          description: failed.map((r) => r.error).join(" · "),
          variant: "destructive",
        });
        if (!done.length) throw new Error("not changed");
      }
    } catch (e) {
      if ((e as Error).message !== "not changed") {
        toast({ title: "Price not changed", description: (e as Error).message, variant: "destructive" });
      }
      throw e;
    }
  }

  const crosslistUrl = (l: InventoryListing) => `/api/inventory/listings/amazon/${encodeURIComponent(l.amazon!.sku)}/crosslist`;

  async function crosslist(l: InventoryListing, price: number) {
    await api("POST", crosslistUrl(l), { price });
    toast({ title: `Listed on eBay at ${money(price)}`, description: "When it sells on one, it comes down on the other." });
    await load();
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
    { key: "atMin", label: "At minimum price" },
    { key: "twice", label: "Listed more than once" },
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
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label htmlFor="max-amazon-price">Amazon price at or below</label>
          <div className="flex items-center gap-1">
            <span className="text-muted-foreground">$</span>
            <Input
              id="max-amazon-price"
              className="w-24 tabular-nums"
              inputMode="decimal"
              placeholder="Any"
              value={maxAmazon}
              onChange={(e) => setMaxAmazon(e.target.value)}
            />
          </div>
          {maxAmazon !== "" && (
            <Button size="sm" variant="ghost" onClick={() => setMaxAmazon("")}>
              Clear
            </Button>
          )}
          {data && amazonCap !== null && (
            <span role="status">
              <span className="font-medium">
                {shown.length} {shown.length === 1 ? "listing" : "listings"}
              </span>
              <span className="text-muted-foreground">
                {" "}
                ({atCap} at {money(amazonCap / 100)}, {shown.length - atCap} below)
              </span>
              {(show !== "all" || search.trim() !== "") && (
                <span className="text-muted-foreground"> within your other filters</span>
              )}
            </span>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Amazon lists only books you ship yourself. A price you type here goes live right away and becomes the book's
          listed price; the repricers keep working from it. Min and max are the repricers' limits; edit them to set your own,
          or use automatic to go back.
        </p>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <SelectRow selection={selection} picked={picked.length} shown={shown.map((l) => l.key)} />
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground">
            <tr className="border-b">
              <th className="w-11">
                <SelectBox label="Select this page" keys={pageRows.map((l) => l.key)} selection={selection} />
              </th>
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
                <td className="py-1">
                  <SelectBox label={`Select ${l.title}`} keys={[l.key]} selection={selection} />
                </td>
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
                        {l.ebay?.sku && l.amazon && l.amazon.sku !== l.ebay.sku && <div>Amazon SKU {l.amazon.sku}</div>}
                        {l.amazon && <div>ASIN {l.amazon.asin}</div>}
                      </div>
                      {l.sameBook > 0 && (
                        <button
                          type="button"
                          className="mt-1.5 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-left text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                          title="The same book has another listing. If you only have one copy, end the extra one so it can't sell twice."
                          onClick={() => {
                            setShow("all");
                            setSearch(l.bookKey!);
                          }}
                        >
                          Listed {l.sameBook + 1} times · show them
                        </button>
                      )}
                    </div>
                  </div>
                </td>
                <td className="py-3 pr-3 whitespace-nowrap tabular-nums">
                  {l.listedAt ? new Date(l.listedAt).toLocaleDateString() : "—"}
                </td>
                <td className="py-3 pr-3">
                  {l.ebay ? (
                    <EbayCell
                      side={l.ebay}
                      onSave={(p) => savePrice(l, "ebay", p)}
                      onSaveMinMax={(min) => saveMinMax(l, "ebay", min, null)}
                    />
                  ) : l.amazon ? (
                    <CrosslistButton load={() => api("GET", crosslistUrl(l))} onList={(p) => crosslist(l, p)} />
                  ) : (
                    <span className="text-muted-foreground">Not listed</span>
                  )}
                </td>
                <td className="py-3 pr-3">
                  {l.amazon ? (
                    <AmazonCell
                      side={l.amazon}
                      onSave={(p) => savePrice(l, "amazon", p)}
                      onSaveMinMax={(min, max) => saveMinMax(l, "amazon", min, max)}
                    />
                  ) : (
                    <span className="text-muted-foreground">Not listed</span>
                  )}
                </td>
                <td className="py-3 pr-3">
                  <LowestCell l={l} onMatch={() => matchLowest(l)} />
                </td>
              </tr>
            ))}
            {pageRows.length === 0 && (
              <tr>
                <td colSpan={6} className="py-6 text-center text-muted-foreground">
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
        <BulkActions api={api} books={picked} canList onClear={selection.clear} onFinished={load} />
      </CardContent>
    </Card>
  );
}
