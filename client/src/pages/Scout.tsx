import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import type { AmazonBook, Batch } from "@shared/listing";
import { computeProfit } from "@shared/profit";
import { estimateAmazonSale, inboundCostPerBook, priceBook, rankAlertFor, scoutVerdict } from "@shared/selling";
import type { Fulfillment, ScoutTrigger } from "@shared/selling";
import { AdminPageFrame, Choice, Empty, NumberField, selectClass, Stat } from "@/components/AdminUi";
import CameraScanner from "@/components/CameraScanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminApi, money, shortDate, useAction, useAdmin } from "@/lib/admin";
import { playTone } from "@/lib/sound";
import { Research } from "./ScanBatch";

// Deciding what to buy at a sale or thrift store: scan, see whether it's worth
// it, and keep a buy list that turns into a listing batch later.

interface Lookup {
  code: string;
  listings: { title: string; price: number; shipping: number | null; quantity: number }[];
  market: { title: string; price: number; shipping: number | null }[];
  similar: { title: string; price: number; shipping: number | null; url: string | null }[]; // same title, maybe another edition
  marketError: string | null;
  amazon: AmazonBook | null;
  amazonError: string | null;
}

interface ScoutedBook {
  id: number;
  isbn13: string;
  title: string;
  triggerName: string | null;
  profit: number | null;
  buyCost: number;
  supplierId: number | null;
  quantity: number;
  scoutedBy: string;
  createdAt: string;
}

interface Summary { name: string; searches: number; bought: number; profit: number; spent: number }

const WAYS = { mf: "Ship it yourself", fba: "FBA", ebay: "eBay" } as const;

function Verdict({ lookup, triggers, buyCost, quantity, supplierId, onSaved }: {
  lookup: Lookup;
  triggers: ScoutTrigger[];
  buyCost: number;
  quantity: number;
  supplierId: number | null;
  onSaved: () => void;
}) {
  const { basics } = useAdmin();
  const { busy, run } = useAction();
  const { prefs, scan } = basics;
  const book = lookup.amazon;

  const amazonSale = (fulfillment: Fulfillment) => {
    const costs = { fulfillment, buyCost, fbaFee: prefs.fbaFeeEstimate, inboundCost: inboundCostPerBook(prefs) };
    const price = book ? priceBook(prefs, book, costs, scan) : null;
    return price === null ? null : { price, profit: estimateAmazonSale(price, costs, scan).profit };
  };
  const cheapest = lookup.market[0] ?? lookup.listings[0] ?? null;
  const ebay = cheapest ? { price: cheapest.price, profit: computeProfit(cheapest.price, cheapest.shipping, { ...scan, bookCost: buyCost }).profit } : null;
  const sales = { mf: amazonSale("mf"), fba: amazonSale("fba"), ebay };
  // Shown as a guide only: it may be another edition, so it can't make a book a buy.
  const lookalike = cheapest ? null : lookup.similar[0] ?? null;
  const ebayBlank = lookup.marketError ? "check failed" : "none found";
  const verdict = scoutVerdict(triggers, {
    rank: book?.salesRank ?? null,
    buyCost,
    usedOffers: book?.usedOffers ?? 0,
    profit: { mf: sales.mf?.profit ?? null, fba: sales.fba?.profit ?? null, ebay: sales.ebay?.profit ?? null },
    restricted: book?.restriction != null,
  });
  const best = verdict.best?.trigger.fulfillment ?? null;
  const rank = rankAlertFor(book?.salesRank ?? null, prefs.rankAlerts);

  const played = useRef(false);
  useEffect(() => {
    if (played.current) return;
    played.current = true;
    playTone(verdict.buy ? "good" : "bad");
  }, [verdict.buy]);

  const save = (decision: "buy" | "skip") =>
    run(async () => {
      const known = Object.values(sales).flatMap((s) => (s ? [s.profit] : []));
      await adminApi("POST", "/api/scout/books", {
        code: lookup.code,
        lookup: {
          amazon: book,
          ebayLowest: cheapest?.price ?? null,
          onEbayAlready: lookup.listings.reduce((n, l) => n + l.quantity, 0),
          title: lookup.listings[0]?.title ?? lookup.market[0]?.title ?? null,
        },
        verdict: verdict.buy ? "buy" : "skip",
        decision,
        triggerName: verdict.best?.trigger.name ?? null,
        profit: best ? sales[best]!.profit : known.length ? Math.max(...known) : null,
        buyCost, supplierId, quantity,
      });
      onSaved();
    }, decision === "buy" ? "On the buy list" : undefined);

  return (
    <Card className={verdict.buy ? "border-green-700" : "border-destructive"}>
      <CardContent className="space-y-4 p-4">
        <div className={`rounded-md p-3 text-center text-2xl font-semibold ${verdict.buy ? "bg-green-700 text-white" : "bg-destructive text-destructive-foreground"}`} data-testid="text-verdict">
          {verdict.buy ? `Buy: ${verdict.best!.trigger.name}` : "Leave it"}
        </div>
        <div className="flex gap-3">
          {book?.imageUrl && <img src={book.imageUrl} alt="" className="h-20 w-14 flex-none rounded object-cover" />}
          <div className="min-w-0 text-sm">
            <div className="font-medium leading-snug">{book?.title || lookup.market[0]?.title || lookup.listings[0]?.title || lookup.code}</div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {book?.salesRank ? `Rank #${book.salesRank.toLocaleString()}` : "No sales rank"}
              {rank && <Badge variant={rank.tone === "bad" ? "destructive" : rank.tone === "good" ? "default" : "secondary"}>{rank.label}</Badge>}
            </div>
            {book?.restriction && <div className="text-destructive">Restricted for you on Amazon</div>}
            {lookup.amazonError && <div className="text-destructive">{lookup.amazonError}</div>}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-2 text-sm">
          {(Object.keys(WAYS) as (keyof typeof WAYS)[]).map((w) => (
            <div key={w} className={`rounded-md border p-2 ${best === w ? "border-green-700" : ""}`}>
              <div className="text-xs text-muted-foreground">{WAYS[w]}</div>
              <div className={`text-lg font-semibold tabular-nums ${(sales[w]?.profit ?? 0) < 0 ? "text-destructive" : ""}`}>{money(sales[w]?.profit)}</div>
              <div className="text-xs text-muted-foreground">{sales[w] ? `profit at ${money(sales[w]!.price)}` : w === "ebay" ? ebayBlank : "no price"}</div>
            </div>
          ))}
        </div>
        {lookup.marketError && <p className="text-sm text-destructive" data-testid="text-ebay-error">Couldn't check eBay prices just now. Look the book up again.</p>}
        {lookalike && (
          <div className="rounded-md border p-3 text-sm" data-testid="text-similar">
            <div className="font-medium">
              Similar on eBay from {money(lookalike.price)}
              {lookalike.shipping === null ? " + shipping" : lookalike.shipping > 0 ? ` + ${money(lookalike.shipping)} shipping` : ", free shipping"}
            </div>
            <div className="text-muted-foreground">Matched by title, so check the edition. Not counted in the verdict.</div>
            <ul className="mt-2 space-y-1">
              {lookup.similar.map((s, i) => (
                <li key={i} className="flex justify-between gap-3">
                  {s.url ? <a href={s.url} target="_blank" rel="noreferrer" className="line-clamp-1 underline">{s.title}</a> : <span className="line-clamp-1">{s.title}</span>}
                  <span className="tabular-nums">{money(s.price)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <ul className="space-y-1 text-sm">
          {verdict.all.map((r) => (
            <li key={r.trigger.id} className="flex justify-between gap-3">
              <span>{r.pass ? "✓" : "✗"} {r.trigger.name}</span>
              <span className="text-right text-muted-foreground">{r.why}</span>
            </li>
          ))}
        </ul>
        <div className="grid grid-cols-2 gap-2">
          <Button disabled={busy} variant={verdict.buy ? "default" : "outline"} onClick={() => void save("buy")} data-testid="button-buy">Buy{quantity > 1 ? ` ${quantity}` : ""}</Button>
          <Button disabled={busy} variant={verdict.buy ? "outline" : "default"} onClick={() => void save("skip")} data-testid="button-skip">Skip</Button>
        </div>
        <Research isbn13={lookup.code} book={book} />
      </CardContent>
    </Card>
  );
}

function BuyList({ books, onChange }: { books: ScoutedBook[]; onChange: () => Promise<void> }) {
  const { me, basics } = useAdmin();
  const { busy, run } = useAction();
  const [, go] = useLocation();
  const canList = me.owner || me.permissions.includes("list");
  const [left, setLeft] = useState<Set<number>>(new Set()); // unticked
  const [batches, setBatches] = useState<Batch[]>([]);
  const [target, setTarget] = useState("new");
  const picked = books.filter((b) => !left.has(b.id));

  useEffect(() => {
    if (canList) void adminApi("GET", "/api/batches").then((r) => setBatches(r.batches.filter((b: Batch) => b.status === "open"))).catch(() => {});
  }, [canList]);

  if (books.length === 0) return <Empty>Nothing on the buy list. Books you buy on the Scan tab wait here until they're moved to a batch.</Empty>;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-3">
        <Stat label="Copies" value={String(picked.reduce((n, b) => n + b.quantity, 0))} />
        <Stat label="Cost" value={money(picked.reduce((n, b) => n + b.buyCost * b.quantity, 0))} />
        <Stat label="Est. profit" value={money(picked.reduce((n, b) => n + (b.profit ?? 0) * b.quantity, 0))} />
      </div>
      {canList && (
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Batch" className={`${selectClass} w-auto`} value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="new">New batch</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.itemCount})</option>)}
          </select>
          <Button
            disabled={busy || picked.length === 0}
            onClick={() =>
              void run(async () => {
                const r = await adminApi("POST", "/api/scout/to-batch", { ids: picked.map((b) => b.id), batchId: target === "new" ? null : Number(target) });
                await onChange();
                if (r.failed.length) throw new Error(`${r.failed.length} stayed on the list. ${r.failed[0]}`);
                go("/scan");
              }, "Moved. Pick the batch on the Batch tab.")
            }
          >
            Move {picked.length} to batch
          </Button>
        </div>
      )}
      <ul className="divide-y rounded-lg border bg-background px-4">
        {books.map((b) => (
          <li key={b.id} className="flex items-center gap-3 py-3 text-sm">
            <input
              type="checkbox"
              aria-label={b.title}
              checked={!left.has(b.id)}
              onChange={() => setLeft((s) => { const n = new Set(s); if (!n.delete(b.id)) n.add(b.id); return n; })}
            />
            <div className="min-w-0 flex-1">
              <div className="line-clamp-2 font-medium">{b.title}</div>
              <div className="text-xs text-muted-foreground">
                {b.quantity > 1 ? `${b.quantity} copies · ` : ""}paid {money(b.buyCost)}
                {b.supplierId ? ` · ${basics.suppliers.find((s) => s.id === b.supplierId)?.name ?? ""}` : ""} · {b.scoutedBy}, {shortDate(b.createdAt)}
              </div>
            </div>
            <span className="tabular-nums">{money(b.profit)}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => { await adminApi("DELETE", `/api/scout/books/${b.id}`); await onChange(); })}>Remove</Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Results() {
  const [days, setDays] = useState("30");
  const [rows, setRows] = useState<Summary[] | null>(null);
  const { run } = useAction();
  useEffect(() => {
    void run(async () => setRows(await adminApi("GET", `/api/scout/summary?days=${days}`)));
  }, [days, run]);
  const total = (k: "searches" | "bought" | "profit" | "spent") => (rows ?? []).reduce((n, r) => n + r[k], 0);
  const rate = (bought: number, searches: number) => (searches ? `${Math.round((bought / searches) * 100)}%` : "—");
  return (
    <div className="space-y-4">
      <div className="w-40">
        <Choice label="Show" value={days} onChange={setDays} options={[{ value: "1", label: "Last 24 hours" }, { value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }, { value: "365", label: "Last year" }]} />
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Searches" value={String(total("searches"))} />
        <Stat label="Bought" value={String(total("bought"))} hint={`${rate(total("bought"), total("searches"))} of searches`} />
        <Stat label="Spent" value={money(total("spent"))} />
        <Stat label="Est. profit" value={money(total("profit"))} />
      </div>
      {rows?.length ? (
        <div className="overflow-x-auto rounded-lg border bg-background px-4">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr className="border-b">{["Who", "Searches", "Bought", "Rate", "Spent", "Est. profit"].map((h) => <th key={h} className="py-2 pr-3 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody className="tabular-nums">
              {rows.map((r) => (
                <tr key={r.name} className="border-b last:border-0">
                  <td className="py-2 pr-3">{r.name}</td><td>{r.searches}</td><td>{r.bought}</td><td>{rate(r.bought, r.searches)}</td><td>{money(r.spent)}</td><td>{money(r.profit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>No scouting in this time.</Empty>
      )}
    </div>
  );
}

export default function Scout() {
  const { basics, me } = useAdmin();
  const { busy, run } = useAction();
  const [triggers, setTriggers] = useState<ScoutTrigger[] | null>(null);
  const [books, setBooks] = useState<ScoutedBook[]>([]);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [typed, setTyped] = useState("");
  const [buyCost, setBuyCost] = useState<number | null>(basics.scan.bookCost);
  const [quantity, setQuantity] = useState<number | null>(1);
  const [supplier, setSupplier] = useState("");
  const [count, setCount] = useState(0);
  const last = useRef({ code: "", at: 0 });

  const loadBooks = useCallback(async () => setBooks(await adminApi("GET", "/api/scout/books")), []);
  useEffect(() => {
    void run(async () => {
      setTriggers(await adminApi("GET", "/api/scout/triggers"));
      await loadBooks();
    });
  }, [run, loadBooks]);

  const scan = (raw: string) => {
    const code = raw.trim();
    // The camera sees the same barcode many times a second.
    if (!code || (code === last.current.code && Date.now() - last.current.at < 3000)) return;
    last.current = { code, at: Date.now() };
    navigator.vibrate?.(60);
    void run(async () => {
      setLookup(await adminApi("GET", `/api/scan/lookup/${encodeURIComponent(code)}`));
      setQuantity(1);
      setCount((n) => n + 1);
    });
  };

  return (
    <AdminPageFrame title="Scout" about="Scan books before you buy them.">
      <Tabs defaultValue="scan">
        <TabsList>
          <TabsTrigger value="scan">Scan</TabsTrigger>
          <TabsTrigger value="list">Buy list{books.length ? ` (${books.length})` : ""}</TabsTrigger>
          <TabsTrigger value="results">Results</TabsTrigger>
        </TabsList>
        <TabsContent value="scan" className="grid gap-6 md:grid-cols-2">
          <div className="space-y-4">
            <CameraScanner onCode={scan} />
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); last.current.code = ""; scan(typed); setTyped(""); }}>
              <Input placeholder="Or type the ISBN" aria-label="ISBN" inputMode="numeric" value={typed} onChange={(e) => setTyped(e.target.value)} data-testid="input-scout-code" />
              <Button type="submit" variant="secondary" disabled={!typed.trim()}>Look up</Button>
            </form>
            <div className="grid grid-cols-2 gap-3">
              <NumberField label="Price to buy ($)" value={buyCost} onSave={(n) => setBuyCost(n === null ? null : Math.max(0, n))} />
              <NumberField label="Copies" value={quantity} onSave={(n) => setQuantity(n === null ? 1 : Math.min(99, Math.max(1, Math.round(n))))} />
            </div>
            <Choice label="Buying from" value={supplier} onChange={setSupplier} options={[{ value: "", label: "Not set" }, ...basics.suppliers.map((s) => ({ value: String(s.id), label: s.name }))]} />
            {me.owner && <p className="text-xs text-muted-foreground">What counts as a buy is set under Settings, Scouting.</p>}
          </div>
          <div>
            {busy && !lookup && <Empty>Looking it up…</Empty>}
            {!busy && !lookup && <Empty>Scan a book to see if it's worth buying.</Empty>}
            {lookup && triggers && (
              <Verdict key={count} lookup={lookup} triggers={triggers} buyCost={buyCost ?? 0} quantity={quantity ?? 1} supplierId={supplier ? Number(supplier) : null}
                onSaved={() => { setLookup(null); void loadBooks(); }} />
            )}
          </div>
        </TabsContent>
        <TabsContent value="list"><BuyList books={books} onChange={loadBooks} /></TabsContent>
        <TabsContent value="results"><Results /></TabsContent>
      </Tabs>
    </AdminPageFrame>
  );
}
