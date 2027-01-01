import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { BulkItem, BulkJob } from "@shared/bulk";
import { wholeDollars } from "@shared/whatnot";
import type { WhatnotCandidate, WhatnotListing, WhatnotOverview, WhatnotSettings } from "@shared/whatnot";
import { AdminPageFrame, Check, Choice, Empty, NumberBox, TextField } from "@/components/AdminUi";
import { JobStatus, SEEN_KEY, SelectBox, SelectRow, useSelection } from "@/components/BulkActions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { adminApi, money, useAction } from "@/lib/admin";

// Puts books from eBay and Amazon on Whatnot, in every show, and shows what's there.

const PAGE_SIZE = 50;
const keyOf = (c: WhatnotCandidate) => `${c.side}:${c.id}`;
const books = (n: number) => `${n.toLocaleString()} ${n === 1 ? "book" : "books"}`;

function showTime(iso: string | null): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return "No start time";
  return new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function Cover({ url }: { url: string | null }) {
  return url ? (
    <img src={url} alt="" loading="lazy" className="h-14 w-10 shrink-0 rounded object-contain" />
  ) : (
    <div className="h-14 w-10 shrink-0 rounded bg-muted" aria-hidden />
  );
}

type PriceFrom = "ebay" | "amazon";
type Change = "same" | "lower" | "raise";

function ListDialog({ chosen, showCount, onStart, onClose }: { chosen: WhatnotCandidate[]; showCount: number; onStart: (items: BulkItem[]) => Promise<boolean>; onClose: () => void }) {
  const [from, setFrom] = useState<PriceFrom>("ebay");
  const [change, setChange] = useState<Change>("same");
  const [percent, setPercent] = useState<number | null>(10);
  const [own, setOwn] = useState<Record<string, number>>({}); // prices typed in for one book
  const [busy, setBusy] = useState(false);
  const both = chosen.some((c) => c.ebayPrice !== null && c.amazonPrice !== null);

  const items: BulkItem[] = chosen.map((c) => {
    const base = (from === "ebay" ? (c.ebayPrice ?? c.amazonPrice) : (c.amazonPrice ?? c.ebayPrice))!;
    const factor = change === "same" ? 1 : 1 + ((change === "raise" ? 1 : -1) * (percent ?? 0)) / 100;
    return { side: c.side, id: c.id, title: c.title, from: base, to: own[keyOf(c)] ?? wholeDollars(base * factor) };
  });
  const bad = items.filter((i) => !(i.to >= 1 && i.to <= 10000)).length;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-y-auto p-4 sm:p-6">
        <DialogHeader className="text-left">
          <DialogTitle>List {books(chosen.length)} on Whatnot</DialogTitle>
          <DialogDescription>
            Buy It Now, using each book's photos, condition and quantity. Whatnot prices are in whole dollars.{" "}
            {showCount ? `They go in your ${showCount === 1 ? "open show" : `${showCount} open shows`} and every show you schedule later.` : "They go in every show you schedule."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-3">
          {both && (
            <Choice label="Start from" value={from} onChange={setFrom} options={[{ value: "ebay", label: "eBay price" }, { value: "amazon", label: "Amazon price" }]} />
          )}
          <Choice label="Whatnot price" value={change} onChange={setChange} options={[{ value: "same", label: "Same" }, { value: "lower", label: "Lower by" }, { value: "raise", label: "Higher by" }]} />
          {change !== "same" && (
            <div className="flex items-end gap-1">
              <NumberBox aria-label="Percent" className="h-9 w-24" value={percent} onSave={setPercent} />
              <span className="pb-2 text-sm text-muted-foreground">%</span>
            </div>
          )}
        </div>
        <ul className="max-h-[40dvh] min-h-24 divide-y overflow-y-auto rounded border text-sm">
          {items.map((i, n) => (
            <li key={`${i.side}:${i.id}`} className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="min-w-0 truncate">{i.title}</span>
              <span className="flex shrink-0 items-center gap-1">
                $
                <NumberBox
                  aria-label={`Whatnot price for ${i.title}`}
                  className="h-9 w-24 tabular-nums"
                  value={i.to}
                  onSave={(v) => v !== null && setOwn({ ...own, [keyOf(chosen[n])]: wholeDollars(v) })}
                />
              </span>
            </li>
          ))}
        </ul>
        {bad > 0 && <p className="text-sm text-destructive">{books(bad)} priced outside $1 to $10,000.</p>}
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-11"
            disabled={busy || bad > 0}
            onClick={async () => {
              setBusy(true);
              if (!(await onStart(items))) setBusy(false);
            }}
          >
            {busy ? "Starting…" : `List ${books(items.length)}`}
          </Button>
          <Button className="min-h-11" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ListedRow({ listing: l, showCount, reload }: { listing: WhatnotListing; showCount: number; reload: () => Promise<void> }) {
  const { busy, run } = useAction();
  const url = `/api/inventory/whatnot/listings/${encodeURIComponent(l.productId)}`;
  return (
    <li className="flex flex-wrap items-center gap-3 py-3 text-sm">
      <Cover url={l.imageUrl} />
      <div className="min-w-0 flex-1 basis-56">
        <div className="font-medium">{l.title}</div>
        <div className="text-xs text-muted-foreground">{l.sku} · {l.quantity} left</div>
        {l.error && <div className={`text-xs [overflow-wrap:anywhere] ${l.stuck || l.status === "live" ? "text-destructive" : "text-muted-foreground"}`}>{l.error}</div>}
        {!l.offers && l.status === "live" && (
          <div className="flex flex-wrap items-center gap-x-3 text-xs text-amber-700">
            <a className="inline-flex min-h-11 items-center underline" href={l.editUrl} target="_blank" rel="noreferrer">Turn on Accept Offers in Whatnot</a>
            <button type="button" className="min-h-11 underline" disabled={busy} onClick={() => void run(async () => { await adminApi("POST", `${url}/offers-on`); }, "Marked as taking offers").then(reload)}>
              It's on
            </button>
          </div>
        )}
      </div>
      <Badge variant={l.stuck ? "destructive" : l.status === "live" ? "default" : "secondary"}>
        {l.status === "removing" ? "Coming off" : l.stuck ? "Not on sale" : l.status === "draft" ? "Being put on sale" : showCount ? `In ${l.shows} of ${showCount} ${showCount === 1 ? "show" : "shows"}` : "Waiting for a show"}
      </Badge>
      {l.status !== "removing" && (
        <div className="flex items-center gap-1">
          $
          <NumberBox
            aria-label={`Whatnot price for ${l.title}`}
            className="h-9 w-24 tabular-nums"
            value={l.price}
            disabled={busy}
            onSave={(price) => price !== null && void run(async () => { await adminApi("PUT", `${url}/price`, { price: wholeDollars(price) }); }, "Price changed on Whatnot").then(reload)}
          />
        </div>
      )}
      {l.stuck && (
        <Button size="sm" variant="outline" className="min-h-11" disabled={busy} onClick={() => void run(async () => { await adminApi("POST", `${url}/retry`); }, "On sale").then(reload)}>
          Try again
        </Button>
      )}
      {l.status !== "removing" && (
        <Button
          size="sm"
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Take "${l.title}" off Whatnot? It stays up everywhere else.`)) void run(() => adminApi("DELETE", url), "Taken off Whatnot").then(reload);
          }}
        >
          Take off
        </Button>
      )}
    </li>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">{children}</p>;
}

export default function Whatnot() {
  const { run } = useAction();
  const selection = useSelection();
  const [data, setData] = useState<WhatnotOverview | null>(null);
  const [tab, setTab] = useState<"add" | "listed">("add");
  const [search, setSearch] = useState("");
  const [where, setWhere] = useState<"all" | "both" | "ebay" | "amazon" | "problem">("all");
  const [shown, setShown] = useState(PAGE_SIZE);
  const [listing, setListing] = useState<WhatnotCandidate[] | null>(null);
  const [job, setJob] = useState<BulkJob | null>(null);
  const [seen, setSeen] = useState(() => localStorage.getItem(SEEN_KEY));

  const load = useCallback(async () => setData(await adminApi("GET", "/api/inventory/whatnot")), []);
  const check = useCallback(async () => setJob((await adminApi("GET", "/api/inventory/bulk")).job), []);
  useEffect(() => {
    void run(load);
    void check().catch(() => {});
    const t = setInterval(() => void load().catch(() => {}), 30_000);
    return () => clearInterval(t);
  }, [load, check, run]);
  const running = job?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void check().catch(() => {}), 2000);
    return () => {
      clearInterval(t);
      void load().catch(() => {});
    };
  }, [running, check, load]);
  useEffect(() => setShown(PAGE_SIZE), [tab, search, where]);

  const q = search.trim().toLowerCase();
  const matches = (b: { title: string; sku: string | null }) => !q || `${b.title} ${b.sku ?? ""}`.toLowerCase().includes(q);
  const candidates = useMemo(
    () =>
      (data?.candidates ?? []).filter(
        (c) =>
          matches(c) &&
          (where === "problem"
            ? c.problem !== null
            : c.problem === null &&
              (where === "all" ||
                (where === "both" && c.ebayPrice !== null && c.amazonPrice !== null) ||
                (where === "ebay" && c.amazonPrice === null) ||
                (where === "amazon" && c.ebayPrice === null))),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, q, where],
  );
  if (!data) return <AdminPageFrame title="Whatnot"><Empty>Loading…</Empty></AdminPageFrame>;

  const ready = data.candidates.filter((c) => c.problem === null);
  const ticked = ready.filter((c) => selection.keys.has(keyOf(c)));
  const problems = data.candidates.length - ready.length;
  const listed = data.listings.filter(matches);
  const { settings } = data;
  const noOffers = data.listings.filter((l) => !l.offers && l.status === "live").length;
  const packageGone = settings.packageId !== null && !data.packages.some((p) => p.id === settings.packageId);
  const canList = data.configured && !data.problem && settings.packageId !== null && !packageGone;
  const save = (patch: Partial<WhatnotSettings>) =>
    void run(async () => { await adminApi("PUT", "/api/inventory/whatnot/settings", { ...settings, ...patch }); await load(); }, "Saved");
  const showJob = job && (running || (job.id !== seen && job.kind === "whatnot"));

  return (
    <AdminPageFrame
      title="Whatnot"
      about="Cross-list your books to Whatnot. They join every show, and come off when they sell anywhere else."
      actions={<Button asChild variant="outline" className="min-h-11"><a href="/#/live" target="_blank" rel="noreferrer">Stream display</a></Button>}
    >
      {!data.configured && (
        <Notice>
          Whatnot isn't connected yet. At whatnot.com/dashboard/developer, make a personal access token that can read orders and shows, and write inventory and merchandising. Then set it as WHATNOT_API_TOKEN on Render.
        </Notice>
      )}
      {data.problem && <Notice>{data.problem}</Notice>}
      {noOffers > 0 && (
        <Notice>
          {books(noOffers)} on Whatnot may not take offers yet. Whatnot doesn't let apps switch that on, so open each one from On Whatnot below and turn on Accept Offers.
        </Notice>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-lg">Shows</CardTitle></CardHeader>
          <CardContent>
            <p className="mb-2 text-sm text-muted-foreground">New shows are found every minute and get all your cross-listed books.</p>
            <ul className="max-h-64 divide-y overflow-y-auto text-sm">
              {data.shows.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{s.url ? <a className="underline" href={s.url} target="_blank" rel="noreferrer">{s.title}</a> : s.title}</div>
                    <div className="text-xs text-muted-foreground">{s.live ? "Live now" : showTime(s.startsAt)}</div>
                  </div>
                  <span className="shrink-0 tabular-nums">{books(s.books)}</span>
                </li>
              ))}
            </ul>
            {data.shows.length === 0 && data.configured && !data.problem && <Empty>No shows scheduled. Books join when you schedule one.</Empty>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-lg">How they're listed</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <Choice
              label="Package size"
              hint={data.configured && !data.problem && data.packages.length === 0 ? "You have none on Whatnot yet. Add a shipping profile there, then come back." : "Sets what buyers pay for shipping. Used for the books you list from now on."}
              value={packageGone ? "" : (settings.packageId ?? "")}
              disabled={data.packages.length === 0}
              options={[{ value: "", label: "Pick one…" }, ...data.packages.map((p) => ({ value: p.id, label: p.name }))]}
              onChange={(id) => save({ packageId: id || null })}
            />
            <Check
              label="Also sell them in my Whatnot shop between shows"
              hint="Off: buyers can only get them during a show."
              checked={settings.shop}
              onChange={(shop) => save({ shop })}
            />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="space-y-3 pt-6">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex gap-2" role="group" aria-label="Which books">
              <Button className="min-h-11" variant={tab === "add" ? "default" : "outline"} aria-pressed={tab === "add"} onClick={() => setTab("add")}>Not on Whatnot ({ready.length.toLocaleString()})</Button>
              <Button className="min-h-11" variant={tab === "listed" ? "default" : "outline"} aria-pressed={tab === "listed"} onClick={() => setTab("listed")}>On Whatnot ({data.listings.length.toLocaleString()})</Button>
            </div>
            <div className="min-w-48 flex-1"><TextField label="Search" placeholder="Title or SKU" value={search} onChange={setSearch} /></div>
            {tab === "add" && (
              <div className="w-48">
                <Choice label="Show" value={where} onChange={setWhere} options={[
                  { value: "all", label: "All books" }, { value: "both", label: "On eBay and Amazon" }, { value: "ebay", label: "Only on eBay" }, { value: "amazon", label: "Only on Amazon" },
                  { value: "problem", label: `Can't be listed (${problems.toLocaleString()})` },
                ]} />
              </div>
            )}
          </div>

          {tab === "add" ? (
            <>
              {where !== "problem" && <SelectRow selection={selection} picked={ticked.length} shown={candidates.map(keyOf)} />}
              <ul className="divide-y">
                {candidates.slice(0, shown).map((c) => (
                  <li key={keyOf(c)} className="flex items-center gap-3 py-2 text-sm">
                    {c.problem === null && <SelectBox label={`Select ${c.title}`} keys={[keyOf(c)]} selection={selection} />}
                    <Cover url={c.imageUrl} />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{c.title}</div>
                      <div className="text-xs text-muted-foreground">{[c.condition, c.sku, c.quantity > 1 && `${c.quantity} copies`].filter(Boolean).join(" · ")}</div>
                      {c.problem && <div className="text-xs text-amber-700">{c.problem}</div>}
                    </div>
                    <div className="shrink-0 text-right text-xs tabular-nums">
                      {c.ebayPrice !== null && <div>eBay {money(c.ebayPrice)}</div>}
                      {c.amazonPrice !== null && <div>Amazon {money(c.amazonPrice)}</div>}
                    </div>
                  </li>
                ))}
              </ul>
              {candidates.length === 0 && <Empty>No books match.</Empty>}
              {candidates.length > shown && <Button variant="outline" className="min-h-11" onClick={() => setShown(shown + PAGE_SIZE)}>Show more ({(candidates.length - shown).toLocaleString()} left)</Button>}
            </>
          ) : (
            <>
              <ul className="divide-y">{listed.slice(0, shown).map((l) => <ListedRow key={l.productId} listing={l} showCount={data.shows.length} reload={load} />)}</ul>
              {listed.length === 0 && <Empty>{q ? "No books match." : "Nothing cross-listed yet. Tick books under Not on Whatnot to start."}</Empty>}
              {listed.length > shown && <Button variant="outline" className="min-h-11" onClick={() => setShown(shown + PAGE_SIZE)}>Show more ({(listed.length - shown).toLocaleString()} left)</Button>}
            </>
          )}
        </CardContent>
      </Card>

      {(showJob || ticked.length > 0) && (
        <>
          <div className="h-28" aria-hidden />
          <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-background shadow-lg" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
            <div className="mx-auto max-w-6xl space-y-3 px-4 py-3 text-sm">
              {showJob && (
                <JobStatus
                  job={job}
                  onStop={() => void run(async () => setJob((await adminApi("POST", "/api/inventory/bulk/stop")).job))}
                  onClose={() => { localStorage.setItem(SEEN_KEY, job.id); setSeen(job.id); }}
                />
              )}
              {ticked.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button className="min-h-11" disabled={!canList || running} onClick={() => setListing(ticked)}>List {books(ticked.length)} on Whatnot</Button>
                  <Button variant="ghost" className="min-h-11" onClick={selection.clear}>Clear</Button>
                  {!canList && data.configured && !data.problem && <span className="text-muted-foreground">Pick a package size above first.</span>}
                </div>
              )}
            </div>
          </div>
        </>
      )}
      {listing && (
        <ListDialog
          chosen={listing}
          showCount={data.shows.length}
          onClose={() => setListing(null)}
          onStart={(items) =>
            run(async () => {
              setJob((await adminApi("POST", "/api/inventory/bulk/whatnot", { items })).job);
              setListing(null);
              selection.clear();
            })
          }
        />
      )}
    </AdminPageFrame>
  );
}
