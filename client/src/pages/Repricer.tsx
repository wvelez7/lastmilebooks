import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { forgetAdminKey, readAdminKey, saveAdminKey } from "@/lib/adminKey";
import { CONDITION_LABELS, effectiveMinMax, lowerMinOption, lowestSellerPrice, normalizeCondition } from "@shared/repricer";
import type { MinMaxSource, RepricerChange, RepricerJob, RepricerListing, RepricerSettings } from "@shared/repricer";
import type { RepricerTemplate } from "@shared/selling";
import BulkActions, { SelectBox, SelectRow, useSelection } from "@/components/BulkActions";
import type { BulkBook } from "@shared/bulk";
import AdminNav from "@/components/AdminNav";
import RepricerTemplates from "@/components/RepricerTemplates";
import type { TemplateReport } from "@/components/RepricerTemplates";
import PriceHistoryDialog, { signedMoney } from "@/components/PriceHistoryDialog";
import type { HistoryBook, HistoryEntry } from "@/components/PriceHistoryDialog";

// Admin page for the Amazon repricer. Not linked from the site; open
// /#/repricer and enter the ADMIN_KEY (shared with the other admin pages).

const SHOWN = 200;

// The headings sort by their column; the menu lists the same sorts, plus total
// price change, which has no column of its own.
const SORTS = [
  { value: "title:asc", label: "Title, A to Z" },
  { value: "title:desc", label: "Title, Z to A" },
  { value: "price:asc", label: "Your price, low to high" },
  { value: "price:desc", label: "Your price, high to low" },
  { value: "lowest:asc", label: "Lowest seller, low to high" },
  { value: "lowest:desc", label: "Lowest seller, high to low" },
  { value: "newPrice:asc", label: "New price, low to high" },
  { value: "newPrice:desc", label: "New price, high to low" },
  { value: "min:asc", label: "Min, low to high" },
  { value: "min:desc", label: "Min, high to low" },
  { value: "why:asc", label: "Why, A to Z" },
  { value: "why:desc", label: "Why, Z to A" },
  { value: "netChange:asc", label: "Total price change: most lowered" },
  { value: "netChange:desc", label: "Total price change: most raised" },
] as const;
type Sort = (typeof SORTS)[number]["value"];
type SortColumn = Sort extends `${infer C}:${string}` ? C : never;

const COLUMNS: { key: SortColumn; label: string }[] = [
  { key: "title", label: "Book" },
  { key: "price", label: "Your price" },
  { key: "lowest", label: "Lowest seller" },
  { key: "newPrice", label: "New price" },
  { key: "min", label: "Min–max" },
  { key: "why", label: "Why" },
];

const FILTERS = [
  { key: "all", label: "All" },
  { key: "change", label: "Will change" },
  { key: "atMin", label: "Held at min" },
  { key: "none", label: "No competition" },
  { key: "buyBox", label: "Have Buy Box" },
  { key: "problem", label: "Problems" },
] as const;
type FilterKey = (typeof FILTERS)[number]["key"];

const SOURCE_LABELS: Record<MinMaxSource, string> = {
  manual: "set by hand",
  new: "new listing",
  file: "from file",
  default: "default",
  listed: "your listed price",
  percent: "under your listed price",
};

function money(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : `$${n.toFixed(2)}`;
}

const willChange = (l: RepricerListing) => l.targetPrice !== null && Math.abs(l.targetPrice - l.price) >= 0.01;
const isProblem = (l: RepricerListing) =>
  l.status !== null && /failed|isn't repriced|is above max/i.test(l.status);

// What the table shows in the Why column.
const whyText = (l: RepricerListing) => `${l.templateName ? `${l.templateName}: ` : ""}${l.status ?? "Not checked yet"}`;

// Null means the cell has nothing to sort by, such as "no change".
function sortValue(l: RepricerListing, column: Exclude<SortColumn, "title">, settings: RepricerSettings | null): number | string | null {
  switch (column) {
    case "price":
      return l.price;
    case "lowest":
      return l.competitorPrice;
    case "newPrice":
      return willChange(l) ? l.targetPrice : null;
    case "min":
      return settings && effectiveMinMax(l, settings).min;
    case "why":
      return whyText(l);
    case "netChange":
      return l.netChange;
  }
}

// Listings come sorted by title, and equal rows keep that order. Rows with
// nothing to sort by go last in both directions.
function sortListings(listings: RepricerListing[], sort: Sort, settings: RepricerSettings | null): RepricerListing[] {
  const [column, direction] = sort.split(":") as [SortColumn, "asc" | "desc"];
  if (column === "title") return direction === "asc" ? listings : [...listings].reverse();
  const sign = direction === "asc" ? 1 : -1;
  return listings
    .map((l) => ({ l, v: sortValue(l, column, settings) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return Number(a.v === null) - Number(b.v === null);
      if (typeof a.v === "string" || typeof b.v === "string") return sign * String(a.v).localeCompare(String(b.v));
      return sign * (a.v - b.v);
    })
    .map(({ l }) => l);
}

function SortHeader({ column, label, sort, onSort }: { column: SortColumn; label: string; sort: Sort; onSort: (s: Sort) => void }) {
  const direction = sort === `${column}:asc` ? "asc" : sort === `${column}:desc` ? "desc" : null;
  const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ChevronsUpDown;
  return (
    <th
      className="pr-3 font-medium last:pr-0"
      aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined}
    >
      <button
        type="button"
        className={`flex min-h-11 w-full items-center gap-1 py-2 text-left hover:text-foreground ${direction ? "text-foreground" : ""}`}
        onClick={() => onSort(direction === "asc" ? `${column}:desc` : `${column}:asc`)}
      >
        {label}
        <Icon className={`h-3.5 w-3.5 shrink-0 ${direction ? "" : "opacity-50"}`} aria-hidden />
      </button>
    </th>
  );
}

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

function MinMaxEditor({
  listing,
  settings,
  onSave,
}: {
  listing: RepricerListing;
  settings: RepricerSettings;
  onSave: (min: number | null, max: number | null) => Promise<void>;
}) {
  const range = effectiveMinMax(listing, settings);
  const [editing, setEditing] = useState(false);
  const [min, setMin] = useState(String(range.min));
  const [max, setMax] = useState(String(range.max));

  if (!editing) {
    return (
      <button
        type="button"
        className="text-left hover:underline"
        onClick={() => {
          setMin(String(range.min));
          setMax(String(range.max));
          setEditing(true);
        }}
      >
        <span className="tabular-nums">
          {money(range.min)}–{money(range.max)}
        </span>
        <span className="block text-xs text-muted-foreground">{SOURCE_LABELS[range.source]}</span>
      </button>
    );
  }
  return (
    <form
      className="flex flex-wrap items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(Number(min), Number(max)).then(() => setEditing(false));
      }}
    >
      <Input className="h-8 w-20" type="number" step="0.01" aria-label="Min" value={min} onChange={(e) => setMin(e.target.value)} />
      <Input className="h-8 w-20" type="number" step="0.01" aria-label="Max" value={max} onChange={(e) => setMax(e.target.value)} />
      <Button size="sm" type="submit">
        Save
      </Button>
      {listing.minMaxSource === "manual" && (
        <Button size="sm" type="button" variant="ghost" onClick={() => void onSave(null, null).then(() => setEditing(false))}>
          Automatic
        </Button>
      )}
      <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(false)}>
        Cancel
      </Button>
    </form>
  );
}

// One tap to let a book held at its min match the lowest seller.
function LowerMinButton({
  listing,
  settings,
  onSave,
}: {
  listing: RepricerListing;
  settings: RepricerSettings;
  onSave: (min: number, max: number) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const option = lowerMinOption(listing, settings);
  if (!option) return null;
  if (option.kind === "saved") return <p className="mt-1 text-xs text-muted-foreground">Min lowered: used from the next check</p>;
  if (option.kind === "blocked") {
    return <p className="mt-1 text-xs text-muted-foreground">Seller Central's min is {money(option.amazonMin)}: lower it there first</p>;
  }
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="mt-1 flex min-h-11 whitespace-nowrap"
      disabled={saving}
      title="Sets this book's min to the lowest seller's price, less your shipping"
      onClick={() => {
        setSaving(true);
        // A failed save has already shown its message.
        void onSave(option.min, option.max)
          .catch(() => {})
          .finally(() => setSaving(false));
      }}
    >
      Lower min to {money(option.min)}
    </Button>
  );
}

export default function Repricer() {
  const { toast } = useToast();
  const [adminKey, setAdminKey] = useState(readAdminKey);
  const [keyDraft, setKeyDraft] = useState("");
  const [configured, setConfigured] = useState(true);
  const [settings, setSettings] = useState<RepricerSettings | null>(null);
  const [draft, setDraft] = useState<RepricerSettings | null>(null);
  const [job, setJob] = useState<RepricerJob | null>(null);
  const [listings, setListings] = useState<RepricerListing[]>([]);
  const [changes, setChanges] = useState<RepricerChange[]>([]);
  const [templates, setTemplates] = useState<RepricerTemplate[]>([]);
  const [templateReport, setTemplateReport] = useState<TemplateReport[]>([]);
  const [listingsAt, setListingsAt] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort>("title:asc");
  const [historyBook, setHistoryBook] = useState<HistoryBook | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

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
      const data = await api("GET", "/api/repricer");
      setConfigured(data.configured);
      setSettings(data.settings);
      setDraft((d) => d ?? data.settings);
      setJob(data.job);
      setListings(data.listings);
      setListingsAt(data.listingsAt ?? null);
      setChanges(data.changes);
      setTemplates(data.templates);
      setTemplateReport(data.templateReport);
    } catch (e) {
      toast({ title: "Couldn't load the repricer", description: (e as Error).message, variant: "destructive" });
    }
  }, [adminKey, api, toast]);

  // Checks every 10 seconds during a run.
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), job?.running ? 10_000 : 60_000);
    return () => clearInterval(t);
  }, [load, job?.running]);

  const loadHistory = useCallback((url: string) => api("GET", url) as Promise<HistoryEntry[]>, [api]);

  function openHistory(l: RepricerListing) {
    const cond = normalizeCondition(l.condition);
    setHistoryBook({
      title: l.title,
      detail: `${cond ? CONDITION_LABELS[cond] : "Other condition"} · ${l.sku}`,
      price: l.price,
      link: { href: `https://www.amazon.com/dp/${l.asin}`, label: "Open on Amazon" },
      historyUrl: `/api/repricer/listings/${encodeURIComponent(l.sku)}/history`,
    });
  }

  async function runNow() {
    try {
      setJob(await api("POST", "/api/repricer/run"));
    } catch (e) {
      toast({ title: "Couldn't start", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function saveSettings(next: RepricerSettings, message?: string) {
    try {
      const saved = await api("PUT", "/api/repricer/settings", next);
      setSettings(saved);
      setDraft(saved);
      toast({ title: message ?? "Settings saved" });
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function saveMinMax(sku: string, min: number | null, max: number | null) {
    try {
      const updated: RepricerListing = await api("PUT", `/api/repricer/listings/${encodeURIComponent(sku)}/minmax`, { min, max });
      setListings((ls) => ls.map((l) => (l.sku === sku ? updated : l)));
      toast({ title: min === null ? "Back to the automatic min/max" : "Min/max saved", description: "Used from the next check." });
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
      throw e;
    }
  }

  async function upload(file: File) {
    setUploading(true);
    try {
      const res = await fetch("/api/repricer/minmax", {
        method: "POST",
        headers: { "x-admin-key": adminKey, "Content-Type": "application/octet-stream" },
        body: await file.arrayBuffer(),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      toast({
        title: `Min/max loaded for ${json.updated + json.added} books`,
        description: [
          json.keptManual ? `${json.keptManual} set by hand were kept.` : "",
          json.skipped ? `${json.skipped} rows had no usable min/max.` : "",
        ]
          .filter(Boolean)
          .join(" ") || undefined,
      });
      await load();
    } catch (e) {
      toast({ title: "Upload failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setUploading(false);
    }
  }

  const counts = useMemo(
    () => ({
      change: listings.filter(willChange).length,
      atMin: listings.filter((l) => l.status?.startsWith("At min")).length,
      none: listings.filter((l) => l.status?.startsWith("No competition")).length,
      buyBox: listings.filter((l) => l.hasBuyBox).length,
      problem: listings.filter(isProblem).length,
    }),
    [listings],
  );

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = listings
      .filter((l) => {
        if (filter === "change") return willChange(l);
        if (filter === "atMin") return l.status?.startsWith("At min");
        if (filter === "none") return l.status?.startsWith("No competition");
        if (filter === "buyBox") return l.hasBuyBox;
        if (filter === "problem") return isProblem(l);
        return true;
      })
      .filter((l) => !q || l.title.toLowerCase().includes(q) || l.sku.toLowerCase().includes(q) || l.asin.toLowerCase().includes(q));
    return sortListings(out, sort, settings);
  }, [listings, filter, search, sort, settings]);

  // Books you've ticked, for the bulk actions.
  const selection = useSelection();
  const picked = useMemo(
    (): BulkBook[] =>
      settings
        ? listings
            .filter((l) => selection.keys.has(l.sku))
            .map((l) => ({
              key: l.sku,
              title: l.title,
              ebay: null,
              amazon: {
                id: l.sku,
                price: l.price,
                min: effectiveMinMax(l, settings).min,
                matchPrice: lowestSellerPrice(l, settings),
                allowedMin: l.amazonMin,
                allowedMax: l.amazonMax,
              },
              ebayTwin: false,
            }))
        : [],
    [listings, settings, selection.keys],
  );

  if (!adminKey) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-muted/30 px-4">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>Amazon repricer</CardTitle>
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
  const set = <K extends keyof RepricerSettings>(k: K, v: RepricerSettings[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));
  const dirty = draft && settings && JSON.stringify({ ...draft, enabled: settings.enabled }) !== JSON.stringify(settings);

  return (
    <main className="min-h-screen bg-muted/30 px-4 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <AdminNav />
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">Amazon repricer</h1>
            <p className="text-sm text-muted-foreground">
              {job?.running
                ? `${job.step ?? "Working"}… started ${formatDistanceToNow(new Date(job.startedAt!), { addSuffix: true })}.`
                : lastChecked
                  ? `Last checked ${formatDistanceToNow(new Date(lastChecked), { addSuffix: true })}.`
                  : "Not checked yet. A check takes about 10 minutes for 1,000 books."}
            </p>
          </div>
          <Button onClick={runNow} disabled={!configured || job?.running}>
            {job?.running ? "Checking…" : on ? "Check and reprice now" : "Check now"}
          </Button>
        </header>

        {!configured && (
          <p className="text-sm text-destructive">Amazon listing isn't set up on the server (AMAZON_SELLER_ID and the Amazon keys).</p>
        )}
        {job?.error && <p className="text-sm text-destructive">Last check failed: {job.error}</p>}

        <Card className={on ? "border-primary" : undefined}>
          <CardContent className="flex flex-wrap items-center justify-between gap-4 pt-6">
            <div className="text-sm">
              <div className="font-medium">{on ? "On: changing prices on Amazon" : "Off: showing what it would do"}</div>
              <div className="text-muted-foreground">
                {on
                  ? `Checks every ${settings!.intervalHours} hour${settings!.intervalHours === 1 ? "" : "s"} and sends new prices to Amazon.`
                  : "Turn off SmartRepricer before switching this on, or the two will keep changing each other's prices."}
              </div>
            </div>
            <Switch
              checked={on}
              disabled={!settings || !configured}
              aria-label="Change prices on Amazon"
              onCheckedChange={(v) =>
                settings && void saveSettings({ ...settings, enabled: v }, v ? "Repricer is on" : "Repricer is off")
              }
            />
          </CardContent>
        </Card>

        {job?.finishedAt && !job.running && !job.error && (
          <p className="text-sm text-muted-foreground">
            Last run checked {job.checked} books and {on ? `changed ${job.changed - job.failed}` : `would change ${job.changed}`}
            {job.failed ? `; ${job.failed} failed` : ""}.
          </p>
        )}

        <div className="grid gap-3 grid-cols-2 md:grid-cols-5">
          <Stat
            label="Books"
            value={String(listings.length)}
            hint={
              listingsAt
                ? `for sale, from Amazon ${formatDistanceToNow(new Date(listingsAt), { addSuffix: true })}`
                : "you ship yourself, for sale"
            }
          />
          <Stat label={on ? "Changing next" : "Would change"} value={String(counts.change)} />
          <Stat label="Held at min" value={String(counts.atMin)} hint="a seller is below your min" />
          <Stat label="No competition" value={String(counts.none)} />
          <Stat
            label="Buy Box"
            value={listings.length ? `${Math.round((counts.buyBox / listings.length) * 100)}%` : "—"}
            hint={`${counts.buyBox} books`}
          />
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Books</CardTitle>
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
                placeholder="Search title, SKU or ASIN"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select
                aria-label="Sort"
                className="flex h-10 rounded-md border border-input bg-background px-3 text-sm"
                value={sort}
                onChange={(e) => setSort(e.target.value as Sort)}
              >
                {SORTS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            {listings.length === 0 ? (
              <p className="text-sm text-muted-foreground">No books yet. Press Check now to read your listings from Amazon.</p>
            ) : (
              <div className="overflow-x-auto">
                <SelectRow selection={selection} picked={picked.length} shown={shown.map((l) => l.sku)} />
                <table className="w-full text-sm">
                  <thead className="text-left text-muted-foreground">
                    <tr className="border-b">
                      <th className="w-11">
                        <SelectBox label="Select the books below" keys={shown.slice(0, SHOWN).map((l) => l.sku)} selection={selection} />
                      </th>
                      {COLUMNS.map((c) => (
                        <SortHeader key={c.key} column={c.key} label={c.label} sort={sort} onSort={setSort} />
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {shown.slice(0, SHOWN).map((l) => {
                      const cond = normalizeCondition(l.condition);
                      return (
                        <tr key={l.sku} className="border-b align-top">
                          <td>
                            <SelectBox label={`Select ${l.title}`} keys={[l.sku]} selection={selection} />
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
                              {l.fba ? "FBA · " : ""}{cond ? CONDITION_LABELS[cond] : "Other condition"} · {l.sku}
                            </div>
                          </td>
                          <td className="py-2 pr-3 tabular-nums">
                            {money(l.price)}
                            <div className="text-xs text-muted-foreground">{l.fba ? "ships free" : `+ ${money(l.myShipping ?? settings?.myShipping)} ship`}</div>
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
                            {l.competitorPrice === null ? (
                              "—"
                            ) : (
                              <>
                                {money(l.competitorPrice)}
                                <div className="text-xs text-muted-foreground">
                                  {l.competitorLabel}, with shipping
                                  {l.competitors && l.competitors > 1 ? ` · ${l.competitors} sellers` : ""}
                                </div>
                              </>
                            )}
                          </td>
                          <td className="py-2 pr-3 tabular-nums">
                            {willChange(l) ? (
                              <span className={l.targetPrice! < l.price ? "text-red-600" : "text-green-700"}>
                                {money(l.targetPrice)}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">no change</span>
                            )}
                            {l.hasBuyBox && <div className="text-xs text-green-700">Buy Box</div>}
                          </td>
                          <td className="py-2 pr-3">
                            {settings && (
                              <>
                                <MinMaxEditor listing={l} settings={settings} onSave={(mn, mx) => saveMinMax(l.sku, mn, mx)} />
                                <LowerMinButton listing={l} settings={settings} onSave={(mn, mx) => saveMinMax(l.sku, mn, mx)} />
                              </>
                            )}
                          </td>
                          <td className="py-2 text-muted-foreground">{whyText(l)}</td>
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

        <BulkActions api={api} books={picked} canList={false} onClear={selection.clear} onFinished={load} />

        <RepricerTemplates templates={templates} report={templateReport} onChanged={load} />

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
                    Each book matches the cheapest other copy in {draft.sameConditionOnly ? "the same" : "the same or better"}{" "}
                    condition{draft.competeWithFba ? "" : " that the seller ships"}, shipping included, and stays within its min and max.
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <NumberField id="defaultMin" label="Default min" value={draft.defaultMin} onChange={(n) => set("defaultMin", n)} />
                    <NumberField id="defaultMax" label="Default max" value={draft.defaultMax} onChange={(n) => set("defaultMax", n)} />
                    <NumberField
                      id="minPercentBelow"
                      label="Min: % under listed price"
                      step="1"
                      value={draft.minPercentBelow}
                      onChange={(n) => set("minPercentBelow", n)}
                      hint="never under the default min; 0 turns this off"
                    />
                    <NumberField
                      id="newBookDays"
                      label="New listings: days"
                      step="1"
                      value={draft.newBookDays}
                      onChange={(n) => set("newBookDays", n)}
                      hint="0 turns this off"
                    />
                    <NumberField
                      id="newBookPercent"
                      label="New listings: stay within %"
                      step="1"
                      value={draft.newBookPercent}
                      onChange={(n) => set("newBookPercent", n)}
                      hint="of the price it was listed at"
                    />
                    <NumberField
                      id="myShipping"
                      label="Your shipping charge"
                      value={draft.myShipping}
                      onChange={(n) => set("myShipping", n)}
                      hint="used when Amazon doesn't show your offer"
                    />
                    <NumberField
                      id="minFeedback"
                      label="Ignore sellers rated below %"
                      step="1"
                      value={draft.minFeedbackPercent}
                      onChange={(n) => set("minFeedbackPercent", n)}
                      hint="0 compares with everyone"
                    />
                    <NumberField
                      id="interval"
                      label="Check every (hours)"
                      step="1"
                      value={draft.intervalHours}
                      onChange={(n) => set("intervalHours", n)}
                    />
                    <div className="space-y-1">
                      <Label htmlFor="noCompetition">With no competition</Label>
                      <select
                        id="noCompetition"
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                        value={draft.noCompetition}
                        onChange={(e) => set("noCompetition", e.target.value as RepricerSettings["noCompetition"])}
                      >
                        <option value="keep">Keep the price</option>
                        <option value="max">Go to max</option>
                      </select>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <Switch id="fba" checked={draft.competeWithFba} onCheckedChange={(v) => set("competeWithFba", v)} />
                    <Label htmlFor="fba">Also match FBA sellers</Label>
                  </div>
                  <div className="flex items-center gap-3">
                    <Switch id="sameCondition" checked={draft.sameConditionOnly} onCheckedChange={(v) => set("sameConditionOnly", v)} />
                    <Label htmlFor="sameCondition">Only match copies in the same condition</Label>
                  </div>
                  <div className="flex items-center gap-3">
                    <Switch id="holdListed" checked={draft.holdListedPrice} onCheckedChange={(v) => set("holdListedPrice", v)} />
                    <Label htmlFor="holdListed">Never go below the price I listed it at</Label>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Order used for each book's min/max: set by hand here, then the new-listing range, then the SmartRepricer
                    file, then the defaults. Unless set by hand, the min is never lower than the percent under your listed price.
                  </p>
                  <Button type="submit" disabled={!dirty}>
                    Save rules
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}

          <div className="space-y-6">
            <Card>
              <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-6">
                <div className="text-sm">
                  <div className="font-medium">Min/max from SmartRepricer</div>
                  <div className="text-muted-foreground">
                    Upload SmartRepricer's inventory export (.xlsx or .csv) to copy each book's min and max. A min/max
                    you set by hand here is kept.
                  </div>
                </div>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".xlsx,.csv,.tsv,.txt"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void upload(file);
                  }}
                />
                <Button variant="secondary" disabled={uploading} onClick={() => fileRef.current?.click()}>
                  {uploading ? "Uploading…" : "Upload file"}
                </Button>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Price changes</CardTitle>
              </CardHeader>
              <CardContent>
                {changes.length === 0 ? (
                  <p className="text-sm text-muted-foreground">None yet. Changes appear here once the repricer is on.</p>
                ) : (
                  <ul className="max-h-96 space-y-2 overflow-y-auto text-sm">
                    {changes.map((c) => (
                      <li key={c.id} className="border-b pb-2">
                        <div className="flex justify-between gap-3">
                          {(() => {
                            const l = listings.find((x) => x.sku === c.sku);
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
                          {c.error ?? c.reason} · {formatDistanceToNow(new Date(`${c.createdAt.replace(" ", "T")}${c.createdAt.endsWith("Z") ? "" : "Z"}`), { addSuffix: true })}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
      <PriceHistoryDialog book={historyBook} onClose={() => setHistoryBook(null)} load={loadHistory} />
    </main>
  );
}
