import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { forgetAdminKey, readAdminKey, saveAdminKey } from "@/lib/adminKey";
import AdminNav from "@/components/AdminNav";
import { toIsbn13 } from "@shared/profit";
import {
  amazonUrl,
  ebaySoldUrl,
  estimateListing,
  parseListingText,
} from "@shared/goodwill";
import type {
  Confidence,
  GoodwillInput,
  GoodwillListing,
  GoodwillSettings,
  ListingEstimate,
  SellingCosts,
} from "@shared/goodwill";

// Admin page for picking ShopGoodwill book listings worth bidding on. Not
// linked from the site; open /#/goodwill and enter the ADMIN_KEY. Listings are
// pasted in by hand because ShopGoodwill's terms of use forbid apps reading
// the site. Nothing here bids or buys.

function money(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
}

const CONFIDENCE_STYLE: Record<Confidence, string> = {
  high: "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-100",
  medium: "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-100",
  low: "bg-muted text-muted-foreground",
};

const ENDING = [
  { key: "any", label: "Any time", hours: Infinity },
  { key: "6", label: "Within 6 hours", hours: 6 },
  { key: "24", label: "Within 24 hours", hours: 24 },
  { key: "72", label: "Within 3 days", hours: 72 },
] as const;

interface Draft {
  id: string; // ShopGoodwill item number, or "" when unknown
  editing: string | null; // listing being edited
  url: string;
  title: string;
  currentPrice: string;
  buyNow: boolean;
  shipping: string;
  endsAt: string; // datetime-local value
  itemCount: string;
  isbns: string;
  titles: string;
}

const EMPTY: Draft = {
  id: "",
  editing: null,
  url: "",
  title: "",
  currentPrice: "",
  buyNow: false,
  shipping: "",
  endsAt: "",
  itemCount: "1",
  isbns: "",
  titles: "",
};

function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromListing(l: GoodwillListing): Draft {
  return {
    id: /^\d+$/.test(l.id) ? l.id : "",
    editing: l.id,
    url: l.url ?? "",
    title: l.title,
    currentPrice: String(l.currentPrice),
    buyNow: l.buyNow,
    shipping: l.shipping === null ? "" : String(l.shipping),
    endsAt: toLocalInput(l.endsAt),
    itemCount: String(l.itemCount),
    isbns: l.isbns.join("\n"),
    titles: l.titles.join("\n"),
  };
}

function toInput(d: Draft): { input: GoodwillInput; error: string | null } {
  const isbnWords = d.isbns.split(/[\s,;]+/).filter(Boolean);
  const isbns = isbnWords.map(toIsbn13);
  const bad = isbnWords.find((_, i) => isbns[i] === null);
  const input: GoodwillInput = {
    url: d.url.trim() || (d.id ? `https://shopgoodwill.com/item/${d.id}` : null),
    title: d.title.trim(),
    currentPrice: Number(d.currentPrice),
    buyNow: d.buyNow,
    shipping: d.shipping.trim() === "" ? null : Number(d.shipping),
    endsAt: d.endsAt ? new Date(d.endsAt).toISOString() : null,
    itemCount: Math.max(1, Math.round(Number(d.itemCount) || 1)),
    isbns: isbns.filter((i): i is string => i !== null),
    titles: d.titles.split(/\r?\n/).map((t) => t.trim()).filter((t) => t.length >= 2),
  };
  let error: string | null = null;
  if (!input.title) error = "Enter the listing title";
  else if (d.currentPrice.trim() === "" || !Number.isFinite(input.currentPrice)) error = "Enter the current price";
  else if (input.shipping !== null && !Number.isFinite(input.shipping)) error = "Shipping must be a number";
  else if (bad) error = `"${bad}" isn't a valid ISBN`;
  return { input, error };
}

function endsLabel(endsAt: string | null, now: number): string {
  if (!endsAt) return "End time not entered";
  const t = Date.parse(endsAt);
  if (t <= now) return "Ended";
  return `Ends in ${formatDistanceToNowStrict(t)}`;
}

export default function Goodwill() {
  const { toast } = useToast();
  const [adminKey, setAdminKey] = useState(readAdminKey);
  const [keyDraft, setKeyDraft] = useState("");
  const [listings, setListings] = useState<GoodwillListing[]>([]);
  const [settings, setSettings] = useState<GoodwillSettings | null>(null);
  const [costs, setCosts] = useState<SellingCosts | null>(null);
  const [markets, setMarkets] = useState({ amazon: true, ebay: true });
  const [paste, setPaste] = useState("");
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [minProfit, setMinProfit] = useState("");
  const [ending, setEnding] = useState<(typeof ENDING)[number]["key"]>("any");
  const [hideTextbooks, setHideTextbooks] = useState(true);
  const [hideEnded, setHideEnded] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(Date.now());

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

  const apply = useCallback((data: any) => {
    setListings(data.listings);
    setSettings(data.settings);
    setCosts(data.costs);
    setMarkets(data.markets);
  }, []);

  const load = useCallback(async () => {
    if (!adminKey) return;
    try {
      apply(await api("GET", "/api/goodwill"));
    } catch (e) {
      toast({ title: "Couldn't load", description: (e as Error).message, variant: "destructive" });
    }
  }, [adminKey, api, apply, toast]);

  const checking = listings.some((l) => l.status !== "done");
  useEffect(() => {
    void load();
    const t = setInterval(() => {
      setNow(Date.now());
      if (checking) void load();
    }, checking ? 3_000 : 60_000);
    return () => clearInterval(t);
  }, [load, checking]);

  async function call(method: string, url: string, body?: unknown, done?: string) {
    try {
      apply(await api(method, url, body));
      if (done) toast({ title: done });
      return true;
    } catch (e) {
      toast({ title: "Something went wrong", description: (e as Error).message, variant: "destructive" });
      return false;
    }
  }

  function readPaste() {
    const p = parseListingText(paste);
    setDraft((d) => ({
      ...d,
      id: p.id ?? d.id,
      url: p.url ?? d.url,
      title: p.title ?? d.title,
      currentPrice: p.currentPrice !== null ? String(p.currentPrice) : d.currentPrice,
      buyNow: p.currentPrice !== null ? p.buyNow : d.buyNow,
      shipping: p.shipping !== null ? String(p.shipping) : d.shipping,
      endsAt: p.endsAt ? toLocalInput(p.endsAt) : d.endsAt,
      itemCount: p.itemCount !== null ? String(p.itemCount) : d.itemCount,
      isbns: p.isbns.length ? p.isbns.join("\n") : d.isbns,
    }));
    const found = [
      p.title && "title",
      p.currentPrice !== null && "price",
      p.shipping !== null && "shipping",
      p.endsAt && "end time",
      p.itemCount !== null && "book count",
      p.isbns.length && `${p.isbns.length} ISBN${p.isbns.length === 1 ? "" : "s"}`,
    ].filter(Boolean);
    toast({
      title: found.length ? `Found ${found.join(", ")}` : "Couldn't find anything to fill in",
      description: "Check the boxes below and fix anything that's off.",
    });
  }

  async function save() {
    const { input, error } = toInput(draft);
    if (error) {
      toast({ title: error, variant: "destructive" });
      return;
    }
    setSaving(true);
    const ok = draft.editing
      ? await call("PUT", `/api/goodwill/listings/${draft.editing}`, input, "Listing updated")
      : await call("POST", "/api/goodwill/listings", { ...input, id: draft.id || null }, "Listing added. Checking prices…");
    setSaving(false);
    if (ok) {
      setDraft(EMPTY);
      setPaste("");
    }
  }

  const estimates = useMemo(() => {
    if (!costs || !settings) return [] as { listing: GoodwillListing; est: ListingEstimate }[];
    return listings
      .map((listing) => ({ listing, est: estimateListing(listing, costs, settings, now) }))
      .sort((a, b) => b.est.profit - a.est.profit);
  }, [listings, costs, settings, now]);

  const shown = useMemo(() => {
    const min = minProfit.trim() === "" ? -Infinity : Number(minProfit);
    const hours = ENDING.find((e) => e.key === ending)!.hours;
    return estimates.filter(({ listing, est }) => {
      if (hideEnded && est.ended) return false;
      if (hideTextbooks && est.textbook) return false;
      if (est.profit < min) return false;
      if (hours !== Infinity) {
        if (!listing.endsAt) return false;
        if (Date.parse(listing.endsAt) - now > hours * 3_600_000) return false;
      }
      return true;
    });
  }, [estimates, minProfit, ending, hideTextbooks, hideEnded, now]);

  if (!adminKey) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-muted/30 px-4">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>ShopGoodwill finder</CardTitle>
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

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const endedCount = estimates.filter((e) => e.est.ended).length;

  return (
    <main className="min-h-screen bg-muted/30 px-4 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <AdminNav />
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold">ShopGoodwill finder</h1>
          <p className="text-sm text-muted-foreground">
            Paste a ShopGoodwill book listing to see what it could make on Amazon or eBay and the most you can bid. Suggestions
            only: nothing here bids or buys.
          </p>
        </header>

        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
          ShopGoodwill's terms of use don't allow robots, scrapers or outside apps to read its site, so this page never contacts
          ShopGoodwill. Open a listing yourself, select all (Ctrl+A), copy, and paste it below, or type in the ISBNs. Only
          Amazon and eBay are asked about the books, one at a time, and answers are kept for a day.
          {(!markets.amazon || !markets.ebay) && (
            <span className="mt-1 block font-medium">
              {!markets.amazon && "Amazon isn't connected here, so Amazon prices are skipped. "}
              {!markets.ebay && "eBay isn't connected here, so eBay prices are skipped."}
            </span>
          )}
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">{draft.editing ? "Edit listing" : "Add a listing"}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {!draft.editing && (
              <div className="space-y-2">
                <Label htmlFor="paste">Paste the listing page (or its link and details)</Label>
                <Textarea
                  id="paste"
                  rows={4}
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                  placeholder="Open the item on shopgoodwill.com, press Ctrl+A then Ctrl+C, and paste here."
                />
                <Button variant="outline" onClick={readPaste} disabled={!paste.trim()}>
                  Fill in from what I pasted
                </Button>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="g-title">Listing title</Label>
                <Input id="g-title" value={draft.title} onChange={(e) => set("title", e.target.value)} />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="g-url">ShopGoodwill link</Label>
                <Input
                  id="g-url"
                  value={draft.url}
                  placeholder="https://shopgoodwill.com/item/…"
                  onChange={(e) => {
                    const v = e.target.value;
                    setDraft((d) => ({ ...d, url: v, id: v.match(/\/item\/(\d+)/)?.[1] ?? d.id }));
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="g-price">{draft.buyNow ? "Buy It Now price" : "Current bid"}</Label>
                <Input id="g-price" type="number" inputMode="decimal" step="0.01" min="0" value={draft.currentPrice} onChange={(e) => set("currentPrice", e.target.value)} />
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Switch checked={draft.buyNow} onCheckedChange={(v) => set("buyNow", v)} aria-label="Buy It Now" />
                  Buy It Now
                </label>
              </div>
              <div className="space-y-1">
                <Label htmlFor="g-ship">Shipping & handling</Label>
                <Input id="g-ship" type="number" inputMode="decimal" step="0.01" min="0" value={draft.shipping} placeholder="Not known yet" onChange={(e) => set("shipping", e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="g-ends">Ends</Label>
                <Input id="g-ends" type="datetime-local" value={draft.endsAt} onChange={(e) => set("endsAt", e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="g-count">Books in the lot</Label>
                <Input id="g-count" type="number" inputMode="numeric" min="1" step="1" value={draft.itemCount} onChange={(e) => set("itemCount", e.target.value)} />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="g-isbns">ISBNs (one per line)</Label>
                <Textarea id="g-isbns" rows={3} value={draft.isbns} onChange={(e) => set("isbns", e.target.value)} placeholder="From the photos or description" />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="g-titles">Titles without an ISBN (one per line)</Label>
                <Textarea id="g-titles" rows={3} value={draft.titles} onChange={(e) => set("titles", e.target.value)} placeholder="Title and author, e.g. The Hobbit Tolkien" />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={save} disabled={saving}>
                {draft.editing ? "Save changes" : "Add and check prices"}
              </Button>
              {(draft.editing || draft.title || paste) && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setDraft(EMPTY);
                    setPaste("");
                  }}
                >
                  {draft.editing ? "Cancel" : "Clear"}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>

        {settings && costs && (
          <Card>
            <CardContent className="flex flex-wrap items-end gap-4 pt-6">
              <div className="space-y-1">
                <Label htmlFor="g-tax">Tax ShopGoodwill charges you (%)</Label>
                <Input
                  id="g-tax"
                  className="w-32"
                  type="number"
                  step="0.01"
                  min="0"
                  defaultValue={settings.buyTaxPercent}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v !== settings.buyTaxPercent) void call("PUT", "/api/goodwill/settings", { ...settings, buyTaxPercent: v }, "Saved");
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="g-target">Profit to keep at the highest bid ($)</Label>
                <Input
                  id="g-target"
                  className="w-32"
                  type="number"
                  step="0.5"
                  min="0"
                  defaultValue={settings.targetProfit}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v !== settings.targetProfit) void call("PUT", "/api/goodwill/settings", { ...settings, targetProfit: v }, "Saved");
                  }}
                />
              </div>
              <p className="max-w-md text-xs text-muted-foreground">
                Selling costs come from <a className="underline" href="#/profit">Profit</a> and{" "}
                <a className="underline" href="#/supplies">Supplies</a>: postage {money(costs.amazonPostage)} Amazon /{" "}
                {money(costs.ebayPostage)} eBay, supplies {money(costs.suppliesPerOrder)} a book, Amazon referral{" "}
                {costs.scan.amazonReferralPercent}% + {money(costs.scan.amazonClosingFee)}, eBay fee {costs.scan.feePercent}%. Set
                tax to 0 once ShopGoodwill has your resale certificate.
              </p>
            </CardContent>
          </Card>
        )}

        <section className="space-y-3">
          <div className="flex flex-wrap items-end gap-4">
            <div className="space-y-1">
              <Label htmlFor="f-min">Minimum profit ($)</Label>
              <Input id="f-min" className="w-28" type="number" step="1" value={minProfit} placeholder="Any" onChange={(e) => setMinProfit(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="f-end">Ending</Label>
              <select
                id="f-end"
                className="h-10 rounded-md border bg-background px-3 text-sm"
                value={ending}
                onChange={(e) => setEnding(e.target.value as typeof ending)}
              >
                {ENDING.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-2 pb-2 text-sm">
              <Switch checked={hideTextbooks} onCheckedChange={setHideTextbooks} aria-label="Hide textbooks" /> Hide textbooks
            </label>
            <label className="flex items-center gap-2 pb-2 text-sm">
              <Switch checked={hideEnded} onCheckedChange={setHideEnded} aria-label="Hide ended" /> Hide ended
            </label>
            {endedCount > 0 && (
              <Button variant="ghost" size="sm" className="mb-1" onClick={() => void call("POST", "/api/goodwill/clear-ended", undefined, "Ended listings removed")}>
                Remove {endedCount} ended
              </Button>
            )}
          </div>

          <p className="text-sm text-muted-foreground">
            {shown.length} of {listings.length} listing{listings.length === 1 ? "" : "s"}, best first.
            {checking && " Checking prices…"}
          </p>

          {shown.length === 0 ? (
            <div className="rounded-lg border bg-background p-6 text-center text-sm text-muted-foreground">
              {listings.length ? "No listings match these filters." : "No listings yet. Paste one above."}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border bg-background">
              <table className="w-full min-w-[860px] text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="p-3">Listing</th>
                    <th className="p-3 text-right">Price + ship</th>
                    <th className="p-3 text-right">Resale (net)</th>
                    <th className="p-3 text-right">Est. profit</th>
                    <th className="p-3 text-right">Highest bid</th>
                    <th className="p-3">Sells</th>
                    <th className="p-3">Confidence</th>
                    <th className="p-3" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map(({ listing: l, est }) => {
                    const expanded = open.has(l.id);
                    const toggle = () =>
                      setOpen((s) => {
                        const n = new Set(s);
                        if (n.has(l.id)) n.delete(l.id);
                        else n.add(l.id);
                        return n;
                      });
                    return (
                      <Fragment key={l.id}>
                        <tr className="border-b align-top">
                          <td className="p-3">
                            <button type="button" className="flex items-start gap-1 text-left font-medium hover:underline" onClick={toggle} aria-expanded={expanded}>
                              {expanded ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0" />}
                              {l.title}
                            </button>
                            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 pl-5 text-xs text-muted-foreground">
                              <span className={est.ended ? "text-destructive" : ""}>{endsLabel(l.endsAt, now)}</span>
                              <span>
                                {l.itemCount} book{l.itemCount === 1 ? "" : "s"}
                                {l.itemCount > 1 && `, ${est.identified} priced`}
                              </span>
                              {l.status !== "done" && <span>Checking… {l.books.length}/{l.isbns.length + l.titles.length}</span>}
                              {est.textbook && <Badge variant="outline" className="px-1.5 py-0 text-[10px]">Textbook?</Badge>}
                              {l.url && (
                                <a className="inline-flex items-center gap-0.5 underline" href={l.url} target="_blank" rel="noreferrer">
                                  ShopGoodwill <ExternalLink className="h-3 w-3" />
                                </a>
                              )}
                            </div>
                          </td>
                          <td className="p-3 text-right tabular-nums">
                            {money(l.currentPrice)}
                            {l.buyNow && <span className="block text-xs text-muted-foreground">Buy It Now</span>}
                            <span className="block text-xs text-muted-foreground">+ {l.shipping === null ? "ship ?" : money(l.shipping)}</span>
                          </td>
                          <td className="p-3 text-right tabular-nums">{money(est.resale)}</td>
                          <td className={`p-3 text-right font-semibold tabular-nums ${est.profit > 0 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>
                            {money(est.profit)}
                            <span className="block text-xs font-normal text-muted-foreground">cost {money(est.cost)}</span>
                          </td>
                          <td className="p-3 text-right tabular-nums">
                            {l.buyNow ? (
                              <span className="text-xs text-muted-foreground">{est.profit >= settings!.targetProfit ? "Worth buying" : "Too much"}</span>
                            ) : est.maxBid === null ? (
                              "—"
                            ) : (
                              <>
                                ${est.maxBid}
                                {est.maxBid < l.currentPrice && <span className="block text-xs text-destructive">already above</span>}
                              </>
                            )}
                          </td>
                          <td className="p-3">
                            {est.speed.label}
                            {est.speed.rank !== null && <span className="block text-xs text-muted-foreground">#{est.speed.rank.toLocaleString()}</span>}
                          </td>
                          <td className="p-3">
                            <span className={`rounded px-2 py-0.5 text-xs font-medium capitalize ${CONFIDENCE_STYLE[est.confidence]}`}>{est.confidence}</span>
                            {est.reasons.length > 0 && (
                              <ul className="mt-1 max-w-[220px] list-disc pl-4 text-xs text-muted-foreground">
                                {est.reasons.map((r) => (
                                  <li key={r}>{r}</li>
                                ))}
                              </ul>
                            )}
                          </td>
                          <td className="p-3">
                            <div className="flex flex-col items-end gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setDraft(fromListing(l));
                                  window.scrollTo({ top: 0, behavior: "smooth" });
                                }}
                              >
                                Edit
                              </Button>
                              <Button size="sm" variant="ghost" disabled={l.status !== "done"} onClick={() => void call("POST", `/api/goodwill/listings/${l.id}/recheck`, undefined, "Checking prices again")}>
                                Recheck
                              </Button>
                              <Button size="sm" variant="ghost" onClick={() => void call("DELETE", `/api/goodwill/listings/${l.id}`)}>
                                Remove
                              </Button>
                            </div>
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="border-b bg-muted/20">
                            <td colSpan={8} className="p-3">
                              {est.values.length === 0 ? (
                                <p className="text-sm text-muted-foreground">
                                  {l.isbns.length + l.titles.length === 0
                                    ? "No ISBNs or titles entered. Edit the listing and add the ones you can read from the photos."
                                    : "Checking…"}
                                </p>
                              ) : (
                                <table className="w-full text-xs">
                                  <thead className="text-left text-muted-foreground">
                                    <tr>
                                      <th className="py-1 pr-2">Book</th>
                                      <th className="py-1 pr-2 text-right">Amazon price</th>
                                      <th className="py-1 pr-2 text-right">Amazon net</th>
                                      <th className="py-1 pr-2 text-right">eBay price</th>
                                      <th className="py-1 pr-2 text-right">eBay net</th>
                                      <th className="py-1 pr-2">Rank</th>
                                      <th className="py-1 pr-2">Confidence</th>
                                      <th className="py-1">Links</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {est.values.map((v) => {
                                      const b = v.book;
                                      const az = amazonUrl(b);
                                      return (
                                        <tr key={b.query} className="border-t align-top">
                                          <td className="py-1.5 pr-2">
                                            <div className="font-medium">{b.title ?? b.query}</div>
                                            <div className="text-muted-foreground">
                                              {b.isbn13 ?? "no ISBN"}
                                              {b.by === "title" && ` · matched from "${b.query}"`}
                                            </div>
                                            {b.restriction && <div className="text-destructive">Amazon: {b.restriction}</div>}
                                            {b.error && <div className="text-destructive">{b.error}</div>}
                                          </td>
                                          <td className="py-1.5 pr-2 text-right tabular-nums">
                                            {money(b.amazonPrice)}
                                            <span className="block text-muted-foreground">{b.amazonUsedOffers} used offers</span>
                                          </td>
                                          <td className={`py-1.5 pr-2 text-right tabular-nums ${v.best === "amazon" ? "font-semibold" : ""}`}>{money(v.amazonNet)}</td>
                                          <td className="py-1.5 pr-2 text-right tabular-nums">
                                            {money(b.ebayPrice)}
                                            {b.ebayPrice !== null && <span className="block text-muted-foreground">+ {b.ebayShipping === null ? "calc. ship" : money(b.ebayShipping)}</span>}
                                            <span className="block text-muted-foreground">{b.ebayListings === 20 ? "20+" : b.ebayListings} listed</span>
                                          </td>
                                          <td className={`py-1.5 pr-2 text-right tabular-nums ${v.best === "ebay" ? "font-semibold" : ""}`}>{money(v.ebayNet)}</td>
                                          <td className="py-1.5 pr-2">{b.salesRank === null ? "—" : `#${b.salesRank.toLocaleString()}`}</td>
                                          <td className="py-1.5 pr-2 capitalize">{v.confidence}</td>
                                          <td className="py-1.5">
                                            <div className="flex flex-col gap-0.5">
                                              {az && (
                                                <a className="underline" href={az} target="_blank" rel="noreferrer">
                                                  Amazon
                                                </a>
                                              )}
                                              <a className="underline" href={ebaySoldUrl(b)} target="_blank" rel="noreferrer">
                                                eBay sold
                                              </a>
                                            </div>
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              )}
                              <p className="mt-2 text-xs text-muted-foreground">
                                Net = what you keep from one sale after marketplace fees, your postage and supplies. Books that
                                wouldn't pay count as $0. Highest bid leaves {money(settings!.targetProfit)} after ShopGoodwill
                                shipping and {settings!.buyTaxPercent}% tax; bids go up in whole dollars.
                              </p>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
