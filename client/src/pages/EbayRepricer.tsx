import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { forgetAdminKey, readAdminKey, saveAdminKey } from "@/lib/adminKey";
import { effectiveMin } from "@shared/ebayRepricer";
import type {
  EbayRepricerChange,
  EbayRepricerJob,
  EbayRepricerListing,
  EbayRepricerSettings,
} from "@shared/ebayRepricer";
import AdminNav from "@/components/AdminNav";
import PriceHistoryDialog, { signedMoney } from "@/components/PriceHistoryDialog";
import type { HistoryBook, HistoryEntry } from "@/components/PriceHistoryDialog";

// Admin page for the eBay repricer. Not linked from the site; open
// /#/ebay-repricer and enter the ADMIN_KEY (shared with the other admin pages).

const SHOWN = 200;

const FILTERS = [
  { key: "all", label: "All" },
  { key: "change", label: "Will change" },
  { key: "held", label: "Held for you" },
  { key: "lowest", label: "Already lowest" },
  { key: "none", label: "No competition" },
  { key: "problem", label: "Problems" },
] as const;
type FilterKey = (typeof FILTERS)[number]["key"];

const SORTS = [
  { key: "price", label: "Price, high to low" },
  { key: "gap", label: "Furthest above the market" },
  { key: "lowered", label: "Total price change: most lowered" },
  { key: "raised", label: "Total price change: most raised" },
  { key: "title", label: "Title" },
] as const;
type SortKey = (typeof SORTS)[number]["key"];

function money(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : `$${n.toFixed(2)}`;
}

const willChange = (l: EbayRepricerListing) => l.targetPrice !== null && !l.held;
const isProblem = (l: EbayRepricerListing) => l.status !== null && /failed|No ISBN/i.test(l.status);
const gap = (l: EbayRepricerListing) => (l.competitorPrice === null ? -Infinity : l.price - l.competitorPrice);

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border bg-background p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function NumberField({
  id,
  label,
  value,
  onChange,
  step = "0.01",
  hint,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (n: number) => void;
  step?: string;
  hint?: string;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        step={step}
        min="0"
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))}
      />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function MinEditor({
  listing,
  settings,
  onSave,
}: {
  listing: EbayRepricerListing;
  settings: EbayRepricerSettings;
  onSave: (min: number | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [min, setMin] = useState("");
  const current = effectiveMin(listing, settings);
  if (!editing) {
    return (
      <button
        type="button"
        className="text-left hover:underline"
        onClick={() => {
          setMin(String(current.min));
          setEditing(true);
        }}
      >
        <span className="tabular-nums">{money(current.min)}</span>
        <span className="block text-xs text-muted-foreground">
          {current.source === "manual"
            ? "set by hand"
            : current.source === "listed"
              ? "your listed price"
              : current.source === "percent"
              ? `${settings.minPercentBelow}% below ${money(listing.basePrice ?? listing.price)}`
              : "default"}
        </span>
      </button>
    );
  }
  return (
    <form
      className="flex flex-wrap items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(Number(min)).then(() => setEditing(false));
      }}
    >
      <Input className="h-8 w-20" type="number" step="0.01" aria-label="Min" value={min} onChange={(e) => setMin(e.target.value)} />
      <Button size="sm" type="submit">
        Save
      </Button>
      {listing.minPrice !== null && (
        <Button size="sm" type="button" variant="ghost" onClick={() => void onSave(null).then(() => setEditing(false))}>
          Automatic
        </Button>
      )}
      <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(false)}>
        Cancel
      </Button>
    </form>
  );
}

export default function EbayRepricer() {
  const { toast } = useToast();
  const [adminKey, setAdminKey] = useState(readAdminKey);
  const [keyDraft, setKeyDraft] = useState("");
  const [configured, setConfigured] = useState(true);
  const [amazonConfigured, setAmazonConfigured] = useState(true);
  const [settings, setSettings] = useState<EbayRepricerSettings | null>(null);
  const [draft, setDraft] = useState<EbayRepricerSettings | null>(null);
  const [job, setJob] = useState<EbayRepricerJob | null>(null);
  const [listings, setListings] = useState<EbayRepricerListing[]>([]);
  const [changes, setChanges] = useState<EbayRepricerChange[]>([]);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [sort, setSort] = useState<SortKey>("price");
  const [search, setSearch] = useState("");
  // Prices typed into the table, by item ID; applied with the selection.
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [percent, setPercent] = useState("10");
  const [minPercent, setMinPercent] = useState("20");
  const [applying, setApplying] = useState(false);
  const [historyBook, setHistoryBook] = useState<HistoryBook | null>(null);

  const api = useCallback(
    async (method: string, url: string, body?: unknown) => {
      const res = await fetch(url, {
        method,
        headers: { "x-admin-key": adminKey, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 401) {
        setAdminKey("");
        forgetAdminKey();
        throw new Error("Wrong admin key");
      }
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {}
      if (!res.ok) throw new Error(json?.error ?? text ?? `Request failed (${res.status})`);
      return json;
    },
    [adminKey],
  );

  const load = useCallback(async () => {
    if (!adminKey) return;
    try {
      const data = await api("GET", "/api/ebay-repricer");
      setConfigured(data.configured);
      setAmazonConfigured(data.amazonConfigured);
      setSettings(data.settings);
      setDraft((d) => d ?? data.settings);
      setJob(data.job);
      setListings(data.listings);
      setChanges(data.changes);
    } catch (e) {
      toast({ title: "Couldn't load the eBay repricer", description: (e as Error).message, variant: "destructive" });
    }
  }, [adminKey, api, toast]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), job?.running ? 5_000 : 60_000);
    return () => clearInterval(t);
  }, [load, job?.running]);

  const loadHistory = useCallback((url: string) => api("GET", url) as Promise<HistoryEntry[]>, [api]);

  function openHistory(l: EbayRepricerListing) {
    setHistoryBook({
      title: l.title,
      detail: [l.condition ?? "Condition unknown", l.sku].filter(Boolean).join(" · "),
      price: l.price,
      link: { href: l.url ?? `https://www.ebay.com/itm/${l.itemId}`, label: "Open on eBay" },
      historyUrl: `/api/ebay-repricer/listings/${l.itemId}/history`,
    });
  }

  async function runNow(limit?: number) {
    try {
      setJob(await api("POST", "/api/ebay-repricer/run", limit ? { limit } : {}));
    } catch (e) {
      toast({ title: "Couldn't start", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function saveSettings(next: EbayRepricerSettings, message?: string) {
    try {
      const saved = await api("PUT", "/api/ebay-repricer/settings", next);
      setSettings(saved);
      setDraft(saved);
      toast({ title: message ?? "Rules saved", description: message ? undefined : "Used from the next check." });
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function saveMin(itemId: string, min: number | null) {
    try {
      const updated: EbayRepricerListing = await api("PUT", `/api/ebay-repricer/listings/${itemId}/min`, { min });
      setListings((ls) => ls.map((l) => (l.itemId === itemId ? updated : l)));
      toast({ title: min === null ? "Back to the default min" : "Min saved", description: "Used from the next check." });
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
      throw e;
    }
  }

  // The price a row would be set to: typed in, else the suggestion.
  const priceFor = (l: EbayRepricerListing): number | null => {
    const typed = prices[l.itemId];
    if (typed !== undefined && typed !== "") return Number(typed);
    return l.targetPrice;
  };

  async function apply(itemIds: string[]) {
    const byId = new Map(listings.map((l) => [l.itemId, l]));
    const list = itemIds
      .map((id) => ({ itemId: id, price: priceFor(byId.get(id)!) }))
      .filter((c): c is { itemId: string; price: number } => c.price !== null && Number.isFinite(c.price));
    const bad = list.find((c) => c.price < 0.99);
    if (bad) {
      toast({ title: "Prices must be at least $0.99", variant: "destructive" });
      return;
    }
    const real = list.filter((c) => Math.abs(c.price - byId.get(c.itemId)!.price) >= 0.01);
    if (!real.length) {
      toast({ title: "Nothing to change", description: "The selected books have no new price." });
      return;
    }
    setApplying(true);
    try {
      const { results } = await api("POST", "/api/ebay-repricer/apply", { changes: real });
      const failed = results.filter((r: { ok: boolean }) => !r.ok);
      toast({
        title: `Changed ${results.length - failed.length} price${results.length - failed.length === 1 ? "" : "s"} on eBay`,
        description: failed.length ? `${failed.length} failed: ${failed[0].error}` : undefined,
        variant: failed.length ? "destructive" : undefined,
      });
      setPrices((p) => {
        const next = { ...p };
        for (const r of results) if (r.ok) delete next[r.itemId];
        return next;
      });
      // Failed ones stay selected to try again.
      setSelected(new Set(failed.map((r: { itemId: string }) => r.itemId)));
      await load();
    } catch (e) {
      toast({ title: "Couldn't change prices", description: (e as Error).message, variant: "destructive" });
    } finally {
      setApplying(false);
    }
  }

  // Fills in a price that's this percent below each selected book's price.
  // Sets each selected book's min to a percent below its current price.
  async function setMinsBelow() {
    const pct = Number(minPercent);
    if (!(pct > 0 && pct < 100)) {
      toast({ title: "Enter a percent between 1 and 99", variant: "destructive" });
      return;
    }
    try {
      const { updated } = await api("POST", "/api/ebay-repricer/min-percent", { itemIds: Array.from(selected), percent: pct });
      toast({ title: `Min set to ${pct}% below the current price on ${updated} listing${updated === 1 ? "" : "s"}`, description: "Used from the next check." });
      await load();
    } catch (e) {
      toast({ title: "Couldn't set the mins", description: (e as Error).message, variant: "destructive" });
    }
  }

  function cutSelected() {
    const pct = Number(percent);
    if (!(pct > 0 && pct < 100)) return;
    setPrices((p) => {
      const next = { ...p };
      for (const l of listings) {
        if (selected.has(l.itemId)) next[l.itemId] = (Math.round(l.price * (1 - pct / 100) * 100) / 100).toFixed(2);
      }
      return next;
    });
  }

  const counts = useMemo(
    () => ({
      change: listings.filter(willChange).length,
      held: listings.filter((l) => l.held).length,
      lowest: listings.filter((l) => l.status?.startsWith("Already") || l.status?.startsWith("At min")).length,
      none: listings.filter((l) => l.status?.startsWith("No competition")).length,
      problem: listings.filter(isProblem).length,
    }),
    [listings],
  );

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = listings
      .filter((l) => {
        if (filter === "change") return willChange(l);
        if (filter === "held") return l.held;
        if (filter === "lowest") return l.status?.startsWith("Already") || l.status?.startsWith("At min");
        if (filter === "none") return l.status?.startsWith("No competition");
        if (filter === "problem") return isProblem(l);
        return true;
      })
      .filter(
        (l) =>
          !q ||
          l.title.toLowerCase().includes(q) ||
          (l.sku ?? "").toLowerCase().includes(q) ||
          (l.isbn ?? "").includes(q) ||
          l.itemId.includes(q),
      );
    if (sort === "gap") out.sort((a, b) => gap(b) - gap(a));
    else if (sort === "lowered") out.sort((a, b) => a.netChange - b.netChange);
    else if (sort === "raised") out.sort((a, b) => b.netChange - a.netChange);
    else if (sort === "title") out.sort((a, b) => a.title.localeCompare(b.title));
    return out;
  }, [listings, filter, search, sort]);

  if (!adminKey) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-muted/30 px-4">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>eBay repricer</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                saveAdminKey(keyDraft);
                setAdminKey(keyDraft);
              }}
            >
              <Input type="password" placeholder="Admin key" value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} autoFocus />
              <Button type="submit" className="w-full" disabled={!keyDraft}>
                Open
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    );
  }

  const on = settings?.enabled ?? false;
  const lastChecked = listings.reduce<string | null>((a, l) => (l.checkedAt && (!a || l.checkedAt > a) ? l.checkedAt : a), null);
  const set = <K extends keyof EbayRepricerSettings>(k: K, v: EbayRepricerSettings[K]) =>
    setDraft((d) => (d ? { ...d, [k]: v } : d));
  const dirty = draft && settings && JSON.stringify({ ...draft, enabled: settings.enabled }) !== JSON.stringify(settings);
  const page = shown.slice(0, SHOWN);
  const allOnPage = page.length > 0 && page.every((l) => selected.has(l.itemId));
  const toggle = (id: string, v: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (v) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <main className="min-h-screen bg-muted/30 px-4 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <AdminNav />
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">eBay repricer</h1>
            <p className="text-sm text-muted-foreground">
              {job?.running
                ? `${job.step ?? "Working"}… started ${formatDistanceToNow(new Date(job.startedAt!), { addSuffix: true })}.`
                : lastChecked
                  ? `Last checked ${formatDistanceToNow(new Date(lastChecked), { addSuffix: true })}.`
                  : "Not checked yet. Checking every listing takes about 10 minutes."}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => runNow(50)} disabled={!configured || job?.running}>
              Check top 50
            </Button>
            <Button onClick={() => runNow()} disabled={!configured || job?.running}>
              {job?.running ? "Checking…" : on ? "Check and reprice all" : "Check all"}
            </Button>
          </div>
        </header>

        {!configured && <p className="text-sm text-destructive">eBay isn't connected. Connect it on the Inventory page.</p>}
        {!amazonConfigured && (
          <p className="text-sm text-muted-foreground">Amazon keys aren't set on the server, so only eBay listings are compared.</p>
        )}
        {job?.error && <p className="text-sm text-destructive">Last check failed: {job.error}</p>}

        <Card className={on ? "border-primary" : undefined}>
          <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-6">
            <div className="text-sm">
              <div className="font-medium">{on ? "Automatic: changing prices on eBay" : "Off: checks show what it would do"}</div>
              <div className="text-muted-foreground">
                {on
                  ? `Checks every listing every ${settings!.intervalHours === 1 ? "hour" : `${settings!.intervalHours} hours`} and changes prices by itself. Drops over ${settings!.holdPercent}% wait for you.`
                  : "You can still change prices from the table below. Switch on to let it change them by itself."}
              </div>
            </div>
            <Switch
              checked={on}
              disabled={!settings || !configured}
              aria-label="Change prices on eBay automatically"
              onCheckedChange={(v) =>
                settings && void saveSettings({ ...settings, enabled: v }, v ? "eBay repricer is on" : "eBay repricer is off")
              }
            />
          </CardContent>
        </Card>

        {job?.finishedAt && !job.running && !job.error && (
          <p className="text-sm text-muted-foreground">
            Last check looked at {job.checked} listings and {on ? `changed ${job.changed - job.failed}` : `would change ${job.changed}`}
            {job.held ? `; ${job.held} held for you` : ""}
            {job.failed ? `; ${job.failed} failed` : ""}.
          </p>
        )}

        <div className="grid gap-3 grid-cols-2 md:grid-cols-5">
          <Stat label="Listings" value={String(listings.length)} hint="active on eBay" />
          <Stat label={on ? "Changing next" : "Would change"} value={String(counts.change)} />
          <Stat label="Held for you" value={String(counts.held)} hint={`drops over ${settings?.holdPercent ?? 50}%`} />
          <Stat label="Already lowest" value={String(counts.lowest)} />
          <Stat label="No competition" value={String(counts.none)} />
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Listings</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {FILTERS.map((f) => (
                <Button key={f.key} size="sm" variant={filter === f.key ? "default" : "outline"} onClick={() => setFilter(f.key)}>
                  {f.label}
                  {f.key !== "all" && <span className="ml-1 tabular-nums opacity-70">{counts[f.key]}</span>}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="w-full sm:w-64"
                placeholder="Search title, SKU, ISBN or item ID"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select
                aria-label="Sort"
                className="flex h-10 rounded-md border border-input bg-background px-3 text-sm"
                value={sort}
                onChange={(e) => setSort(e.target.value as SortKey)}
              >
                {SORTS.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 p-3 text-sm">
              <span className="font-medium">{selected.size} selected</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setSelected(new Set(listings.filter(willChange).map((l) => l.itemId)))}
              >
                Select all that would change
              </Button>
              <span className="ml-2 text-muted-foreground">Lower selected by</span>
              <Input
                className="h-8 w-16"
                type="number"
                min="1"
                max="99"
                aria-label="Percent"
                value={percent}
                onChange={(e) => setPercent(e.target.value)}
              />
              <span className="text-muted-foreground">%</span>
              <Button size="sm" variant="outline" disabled={!selected.size} onClick={cutSelected}>
                Fill in
              </Button>
              <span className="ml-2 text-muted-foreground">Set min to</span>
              <Input
                className="h-8 w-16"
                type="number"
                min="1"
                max="99"
                aria-label="Min percent below current price"
                value={minPercent}
                onChange={(e) => setMinPercent(e.target.value)}
              />
              <span className="text-muted-foreground">% below current price</span>
              <Button size="sm" variant="outline" disabled={!selected.size} onClick={setMinsBelow}>
                Set min
              </Button>
              <Button className="ml-auto" size="sm" disabled={!selected.size || applying} onClick={() => apply(Array.from(selected))}>
                {applying ? "Changing…" : `Change ${selected.size || ""} on eBay`}
              </Button>
            </div>

            {listings.length === 0 ? (
              <p className="text-sm text-muted-foreground">No listings yet. They load from eBay every 15 minutes once eBay is connected.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-muted-foreground">
                    <tr className="border-b">
                      <th className="py-2 pr-2">
                        <input
                          type="checkbox"
                          aria-label="Select all shown"
                          checked={allOnPage}
                          onChange={(e) =>
                            setSelected((s) => {
                              const next = new Set(s);
                              for (const l of page) {
                                if (e.target.checked) next.add(l.itemId);
                                else next.delete(l.itemId);
                              }
                              return next;
                            })
                          }
                        />
                      </th>
                      <th className="py-2 pr-3 font-medium">Book</th>
                      <th className="py-2 pr-3 font-medium">Your price</th>
                      <th className="py-2 pr-3 font-medium">Cheapest eBay</th>
                      <th className="py-2 pr-3 font-medium">Cheapest Amazon</th>
                      <th className="py-2 pr-3 font-medium">New price</th>
                      <th className="py-2 pr-3 font-medium">Min</th>
                      <th className="py-2 font-medium">Why</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.map((l) => {
                      const ship = l.shipping ?? settings?.shippingEstimate ?? 0;
                      const typed = prices[l.itemId];
                      return (
                        <tr key={l.itemId} className="border-b align-top">
                          <td className="py-2 pr-2">
                            <input
                              type="checkbox"
                              aria-label={`Select ${l.title}`}
                              checked={selected.has(l.itemId)}
                              onChange={(e) => toggle(l.itemId, e.target.checked)}
                            />
                          </td>
                          <td className="py-2 pr-3">
                            <button
                              type="button"
                              className="line-clamp-2 max-w-xs text-left hover:underline"
                              title="Show price history"
                              onClick={() => openHistory(l)}
                            >
                              {l.title}
                            </button>
                            <div className="text-xs text-muted-foreground">
                              {l.condition ?? "Condition unknown"}
                              {l.sku ? ` · ${l.sku}` : ""}
                            </div>
                          </td>
                          <td className="py-2 pr-3 tabular-nums">
                            {money(l.price)}
                            <div className="text-xs text-muted-foreground">
                              + {money(ship)} ship{l.shipping === null ? " (est.)" : ""}
                            </div>
                            {l.changeCount > 0 && (
                              <button
                                type="button"
                                className={`text-xs hover:underline ${l.netChange < 0 ? "text-red-600" : "text-green-700"}`}
                                onClick={() => openHistory(l)}
                              >
                                {signedMoney(l.netChange)} in {l.changeCount} change{l.changeCount === 1 ? "" : "s"}
                              </button>
                            )}
                          </td>
                          <td className="py-2 pr-3 tabular-nums">
                            {l.ebayPrice === null ? (
                              "—"
                            ) : (
                              <>
                                {l.ebayUrl ? (
                                  <a className="hover:underline" href={l.ebayUrl} target="_blank" rel="noreferrer">
                                    {money(l.ebayPrice)}
                                  </a>
                                ) : (
                                  money(l.ebayPrice)
                                )}
                                <div className="text-xs text-muted-foreground">{l.ebayLabel}, with shipping</div>
                              </>
                            )}
                          </td>
                          <td className="py-2 pr-3 tabular-nums">
                            {l.amazonPrice === null ? (
                              "—"
                            ) : (
                              <>
                                {money(l.amazonPrice)}
                                <div className="text-xs text-muted-foreground">{l.amazonLabel}, with shipping</div>
                              </>
                            )}
                          </td>
                          <td className="py-2 pr-3">
                            <Input
                              className={`h-8 w-24 tabular-nums ${
                                typed ? "border-primary" : l.held ? "border-amber-500" : l.targetPrice !== null ? "text-red-600" : ""
                              }`}
                              type="number"
                              step="0.01"
                              min="0.99"
                              aria-label={`New price for ${l.title}`}
                              placeholder={l.targetPrice !== null ? l.targetPrice.toFixed(2) : "—"}
                              value={typed ?? ""}
                              onChange={(e) => {
                                setPrices((p) => ({ ...p, [l.itemId]: e.target.value }));
                                if (e.target.value) toggle(l.itemId, true);
                              }}
                            />
                            {(typed || l.targetPrice !== null) && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="mt-1 h-auto px-1 py-0.5 text-xs text-primary underline-offset-2 hover:underline"
                                disabled={applying}
                                onClick={() => apply([l.itemId])}
                              >
                                {l.held && !typed ? "Approve" : "Change now"}
                              </Button>
                            )}
                          </td>
                          <td className="py-2 pr-3">
                            {settings && <MinEditor listing={l} settings={settings} onSave={(mn) => saveMin(l.itemId, mn)} />}
                          </td>
                          <td className={`py-2 ${l.held ? "text-amber-700" : "text-muted-foreground"}`}>{l.status ?? "Not checked yet"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {shown.length > SHOWN && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Showing {SHOWN} of {shown.length}. Search to find a book.
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <div className="grid gap-6 lg:grid-cols-2">
          {draft && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Rules</CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  className="space-y-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveSettings({ ...draft, enabled: settings!.enabled });
                  }}
                >
                  <p className="text-sm text-muted-foreground">
                    Each listing matches the cheapest other copy in the same or better condition, on eBay or on Amazon,
                    shipping included. Your shipping is taken off, so buyers pay the same in total. Against Amazon, the price
                    then goes a further percent lower.
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <NumberField
                      id="shippingEstimate"
                      label="Your shipping (estimate)"
                      value={draft.shippingEstimate}
                      onChange={(n) => set("shippingEstimate", n)}
                      hint="what buyers usually pay you; your listings use calculated shipping"
                    />
                    <NumberField
                      id="defaultMin"
                      label="Default min"
                      value={draft.defaultMin}
                      onChange={(n) => set("defaultMin", n)}
                      hint="never below this; set a min per book in the table"
                    />
                    <NumberField
                      id="minPercentBelow"
                      label="Min: % below starting price"
                      step="1"
                      value={draft.minPercentBelow}
                      onChange={(n) => set("minPercentBelow", n)}
                      hint="0 turns this off. Starting price = listed price, or the last price you set by hand"
                    />
                    <NumberField
                      id="undercut"
                      label="Go below the cheapest by"
                      value={draft.undercut}
                      onChange={(n) => set("undercut", n)}
                      hint="$0 matches it"
                    />
                    <NumberField
                      id="amazonDiscount"
                      label="Under Amazon by %"
                      step="1"
                      value={draft.amazonDiscountPercent}
                      onChange={(n) => set("amazonDiscountPercent", n)}
                      hint="after taking off your shipping; 0 matches Amazon"
                    />
                    <NumberField
                      id="holdPercent"
                      label="Ask me first for drops over %"
                      step="1"
                      value={draft.holdPercent}
                      onChange={(n) => set("holdPercent", n)}
                      hint="often a different edition"
                    />
                    <NumberField
                      id="interval"
                      label="Check every (hours)"
                      step="1"
                      value={draft.intervalHours}
                      onChange={(n) => set("intervalHours", n)}
                      hint="when switched on; at least 1. Each run re-searches eBay for 180 books"
                    />
                  </div>
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <Switch id="compareAmazon" checked={draft.compareAmazon} onCheckedChange={(v) => set("compareAmazon", v)} />
                      <Label htmlFor="compareAmazon">Compare with Amazon too</Label>
                    </div>
                    <div className="flex items-center gap-3">
                      <Switch id="fba" checked={draft.competeWithFba} onCheckedChange={(v) => set("competeWithFba", v)} />
                      <Label htmlFor="fba">Include Amazon FBA sellers</Label>
                    </div>
                    <div className="flex items-center gap-3">
                      <Switch id="holdListed" checked={draft.holdListedPrice} onCheckedChange={(v) => set("holdListedPrice", v)} />
                      <Label htmlFor="holdListed">Never go below the price I listed it at</Label>
                    </div>
                    <div className="flex items-center gap-3">
                      <Switch id="raise" checked={draft.allowRaise} onCheckedChange={(v) => set("allowRaise", v)} />
                      <Label htmlFor="raise">Raise prices up to the cheapest copy when I'm below it</Label>
                    </div>
                  </div>
                  <Button type="submit" disabled={!dirty}>
                    Save rules
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Price changes</CardTitle>
            </CardHeader>
            <CardContent>
              {changes.length === 0 ? (
                <p className="text-sm text-muted-foreground">None yet. Every price changed here or automatically shows up here.</p>
              ) : (
                <ul className="max-h-[32rem] space-y-2 overflow-y-auto text-sm">
                  {changes.map((c) => (
                    <li key={c.id} className="border-b pb-2">
                      <div className="flex justify-between gap-3">
                        {(() => {
                          const l = listings.find((x) => x.itemId === c.itemId);
                          return l ? (
                            <button type="button" className="truncate text-left hover:underline" onClick={() => openHistory(l)}>
                              {c.title}
                            </button>
                          ) : (
                            <span className="truncate">{c.title}</span>
                          );
                        })()}
                        <span className="shrink-0 tabular-nums">
                          {money(c.oldPrice)} → {money(c.newPrice)}
                        </span>
                      </div>
                      <div className={`text-xs ${c.error ? "text-destructive" : "text-muted-foreground"}`}>
                        {c.error ?? c.reason} ·{" "}
                        {formatDistanceToNow(new Date(`${c.createdAt.replace(" ", "T")}${c.createdAt.endsWith("Z") ? "" : "Z"}`), {
                          addSuffix: true,
                        })}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      <PriceHistoryDialog book={historyBook} onClose={() => setHistoryBook(null)} load={loadHistory} />
    </main>
  );
}
