import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import type { MarketOrder, OrderPlatform, OrderStatus } from "@shared/selling";
import { AdminPageFrame, Choice, Empty, Stat, TextField } from "@/components/AdminUi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BulkLabels } from "@/components/BulkLabels";
import { BuyLabel, ConnectVeeqo, openLabels, PrintLabel } from "@/components/VeeqoLabel";
import { adminApi, downloadCsv, money, shortDate, useAction, useAdmin } from "@/lib/admin";

// Every order from every marketplace in one list.

interface Data {
  orders: MarketOrder[];
  job: { running: boolean; finishedAt: string | null; notes: string[] };
  connections: Record<OrderPlatform, boolean>;
  veeqo: boolean;
}

const PLATFORMS: Record<OrderPlatform, string> = { amazon: "Amazon", ebay: "eBay", abebooks: "AbeBooks", whatnot: "Whatnot", website: "Website shop" };
const STATUSES: Record<OrderStatus, string> = { needs_action: "Needs shipping", pending: "Pending", shipped: "Shipped", cancelled: "Cancelled" };
const CARRIERS = ["USPS", "UPS", "FedEx", "DHL", "Other"];

// A label bought here is as good as shipped, until the marketplace hears from Veeqo.
const needsShipping = (o: MarketOrder) => o.status === "needs_action" && !o.label;

const canLabel = (o: MarketOrder) => needsShipping(o) && !o.fba && !o.mcf;
const canPrint = (o: MarketOrder) => o.status === "needs_action" && Boolean(o.label);

// Still on the shelf: a bought label doesn't mean the book has been pulled.
const toPull = (o: MarketOrder) => o.status === "needs_action" && !o.fba && !o.mcf;

interface BoxGroup {
  box: string | null;
  orders: MarketOrder[];
  // Books here that belong to an order shown under another box.
  extras: { order: MarketOrder; title: string; quantity: number; under: string }[];
  books: number;
}

// Box 2 before box 10, and orders with no known box last. An order shows once,
// under its first box; its other boxes get a line saying what else to take.
function byBox(orders: MarketOrder[]): BoxGroup[] {
  const groups = new Map<string | null, BoxGroup>();
  const at = (box: string | null) => {
    if (!groups.has(box)) groups.set(box, { box, orders: [], extras: [], books: 0 });
    return groups.get(box)!;
  };
  const order = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a.localeCompare(b, "en", { numeric: true }));
  for (const o of orders) {
    const first = o.items.map((i) => i.box).sort(order)[0] ?? null;
    at(first).orders.push(o);
    for (const i of o.items) {
      at(i.box).books += i.quantity;
      if (i.box !== first) at(i.box).extras.push({ order: o, title: i.title, quantity: i.quantity, under: first! });
    }
  }
  return Array.from(groups.values()).sort((a, b) => order(a.box, b.box));
}

const howMany = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function orderUrl(o: MarketOrder): string | null {
  if (o.platform === "amazon") return `https://sellercentral.amazon.com/orders-v3/order/${encodeURIComponent(o.orderId)}`;
  if (o.platform === "ebay") return `https://www.ebay.com/sh/ord/details?orderid=${encodeURIComponent(o.orderId)}`;
  return null;
}

function OrderRow({ order: o, veeqo, ticked, onTick, onDone }: { order: MarketOrder; veeqo: boolean; ticked: boolean; onTick: (on: boolean) => void; onDone: () => Promise<void> }) {
  const { busy, run } = useAction();
  const [open, setOpen] = useState(false);
  const [buying, setBuying] = useState(false);
  const [carrier, setCarrier] = useState("USPS");
  const [tracking, setTracking] = useState("");
  const url = orderUrl(o);
  const waiting = needsShipping(o) && !o.fba;
  const canBuyLabel = canLabel(o) && veeqo;
  const canShipHere = waiting && !o.mcf && (o.platform === "ebay" || o.platform === "abebooks" || o.platform === "website");
  const canHandOver = waiting && !o.mcf && o.platform === "ebay" && o.items.every((i) => i.fbaStock);
  return (
    <li className="space-y-2 py-3 text-sm">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
          {veeqo && (canBuyLabel || canPrint(o)) && (
            <input type="checkbox" className="mt-0.5 size-5 shrink-0" aria-label={`Select ${o.items[0]?.title ?? o.orderId}`} checked={ticked} onChange={(e) => onTick(e.target.checked)} />
          )}
          <div className="min-w-0 flex-1">
          {o.items.map((i, n) => (
            <div key={n}>
              <span className="font-medium">{i.quantity > 1 ? `${i.quantity} × ` : ""}{i.title}</span>
              <div className="text-xs text-muted-foreground">
                {i.box && <span className="font-medium text-foreground">Box {i.box} · </span>}
                {i.sku ?? (o.platform === "website" ? "" : "No SKU")}
              </div>
            </div>
          ))}
          </div>
        </div>
        <div className="text-xs text-muted-foreground">
          <div>{PLATFORMS[o.platform]}{o.fba ? ", FBA" : ""} · {shortDate(o.placedAt)}</div>
          {url ? <a href={url} target="_blank" rel="noreferrer" className="underline">{o.orderId}</a> : o.orderId}
        </div>
        <Badge variant={waiting ? "destructive" : "secondary"}>{o.mcf && o.status === "needs_action" ? "Amazon is shipping it" : o.label && o.status === "needs_action" ? "Label bought" : STATUSES[o.status]}</Badge>
        <span className="w-20 text-right font-medium tabular-nums">{money(o.total)}</span>
      </div>
      {o.label && veeqo && <PrintLabel order={o} onDone={onDone} />}
      {canBuyLabel && buying && <BuyLabel order={o} onDone={onDone} onClose={() => setBuying(false)} />}
      {!buying && (canBuyLabel || canShipHere || canHandOver) && (
        <div className="flex flex-wrap items-center gap-2">
          {canBuyLabel && !open && <Button size="sm" onClick={() => setBuying(true)}>Buy label</Button>}
          {canShipHere && !open && <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Add tracking</Button>}
          {canHandOver && (
            <Button size="sm" variant="outline" disabled={busy}
              onClick={() => {
                if (window.confirm("Have Amazon ship this from your FBA stock? Amazon charges its Multi-Channel Fulfillment fee.")) {
                  void run(async () => { await adminApi("POST", `/api/orders/${encodeURIComponent(o.key)}/amazon-ships`); await onDone(); }, "Amazon is shipping it");
                }
              }}>
              Ship from FBA stock
            </Button>
          )}
          {open && (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
              e.preventDefault();
              void run(async () => { await adminApi("POST", `/api/orders/${encodeURIComponent(o.key)}/ship`, { carrier, tracking }); await onDone(); }, `Marked shipped on ${PLATFORMS[o.platform]}`);
            }}>
              <select aria-label="Carrier" className="h-9 rounded-md border border-input bg-background px-2 text-sm" value={carrier} onChange={(e) => setCarrier(e.target.value)}>
                {CARRIERS.map((c) => <option key={c}>{c}</option>)}
              </select>
              <Input className="h-9 w-56" placeholder="Tracking number" aria-label="Tracking number" value={tracking} onChange={(e) => setTracking(e.target.value)} autoFocus />
              <Button size="sm" type="submit" disabled={busy || !tracking.trim()}>Mark shipped</Button>
              <Button size="sm" type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            </form>
          )}
        </div>
      )}
      {waiting && !o.mcf && !canShipHere && !canBuyLabel && <p className="text-xs text-muted-foreground">Ship this one on {PLATFORMS[o.platform]}; it updates here after.</p>}
    </li>
  );
}

export default function Orders() {
  const { busy, run } = useAction();
  const { me } = useAdmin();
  const [data, setData] = useState<Data | null>(null);
  const [days, setDays] = useState("30");
  const [platform, setPlatform] = useState("");
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [arrange, setArrange] = useState<"box" | "newest">("box");
  const [shown, setShown] = useState(100);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<MarketOrder[] | null>(null);

  const load = useCallback(async () => setData(await adminApi("GET", `/api/orders?days=${days}`)), [days]);
  useEffect(() => {
    void run(load);
    const t = setInterval(() => void load().catch(() => {}), 30_000);
    return () => clearInterval(t);
  }, [load, run]);
  const running = data?.job.running ?? false;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [running, load]);

  const orders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.orders ?? []).filter(
      (o) =>
        (!platform || o.platform === platform) &&
        (!status || (status === "needs_action" ? needsShipping(o) : o.status === status)) &&
        (!q || o.orderId.toLowerCase().includes(q) || o.items.some((i) => `${i.title} ${i.sku ?? ""}`.toLowerCase().includes(q))),
    );
  }, [data, platform, status, search]);

  const veeqo = Boolean(data?.veeqo) && (me.owner || me.permissions.includes("labels"));
  const boxes = arrange === "box" ? byBox(orders.filter(toPull)) : [];
  const rest = arrange === "box" ? orders.filter((o) => !toPull(o)) : orders;
  // Labels are priced and printed in the order shown, so they match the pile of books.
  const inOrder = arrange === "box" ? [...boxes.flatMap((g) => g.orders), ...rest] : orders;
  // Only orders in the list as filtered now, so nothing out of sight is bought.
  const toShip = inOrder.filter(canLabel);
  const toBuy = toShip.filter((o) => ticked.has(o.key));
  const toPrint = inOrder.filter((o) => canPrint(o) && ticked.has(o.key));
  const tick = (keys: string[], on: boolean) => setTicked((was) => {
    const next = new Set(was);
    keys.forEach((k) => (on ? next.add(k) : next.delete(k)));
    return next;
  });

  const row = (o: MarketOrder) => <OrderRow key={o.key} order={o} veeqo={veeqo} ticked={ticked.has(o.key)} onTick={(on) => tick([o.key], on)} onDone={load} />;

  const sold = orders.filter((o) => o.status !== "cancelled" && o.total !== null);
  const revenue = sold.reduce((n, o) => n + o.total!, 0);
  const count = (s: OrderStatus) => orders.filter((o) => o.status === s).length;
  const off = data ? (Object.keys(PLATFORMS) as OrderPlatform[]).filter((p) => !data.connections[p]) : [];

  return (
    <AdminPageFrame
      title="Orders"
      about={running ? "Getting orders…" : data?.job.finishedAt ? `Updated ${formatDistanceToNow(new Date(data.job.finishedAt), { addSuffix: true })}. Checks every 20 minutes.` : "Not checked yet."}
      actions={
        <>
          <Button variant="outline" disabled={!orders.length} onClick={() => downloadCsv("orders.csv", [
            ["Date", "Marketplace", "Order", "Status", "Total", "SKUs", "Titles", "Copies"],
            ...orders.map((o) => [o.placedAt.slice(0, 10), PLATFORMS[o.platform], o.orderId, STATUSES[o.status], o.total, o.items.map((i) => i.sku ?? "").join("; "), o.items.map((i) => i.title).join("; "), o.items.reduce((n, i) => n + i.quantity, 0)]),
          ])}>Download CSV</Button>
          <Button disabled={running} onClick={() => void run(async () => { await adminApi("POST", "/api/orders/refresh"); await load(); })}>Get new orders</Button>
        </>
      }
    >
      {off.length > 0 && <p className="text-sm text-muted-foreground">Not connected: {off.map((p) => PLATFORMS[p]).join(", ")}.</p>}
      {data?.job.notes.map((n) => <p key={n} className="text-sm text-destructive">{n}</p>)}
      {data && !data.veeqo && me.owner && <ConnectVeeqo onDone={load} />}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Revenue" value={money(revenue)} hint={`${orders.length} orders`} />
        <Stat label="Needs shipping" value={String(toShip.length)} hint="by you" />
        <Stat label="Shipped" value={String(count("shipped"))} />
        <Stat label="Average order" value={sold.length ? money(revenue / sold.length) : "—"} />
      </div>
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Choice label="Marketplace" value={platform} onChange={setPlatform} options={[{ value: "", label: "All" }, ...Object.entries(PLATFORMS).map(([value, label]) => ({ value, label }))]} />
        <Choice label="Status" value={status} onChange={setStatus} options={[{ value: "", label: "All" }, ...Object.entries(STATUSES).map(([value, label]) => ({ value, label }))]} />
        <Choice label="Placed in" value={days} onChange={setDays} options={[["1", "Last 24 hours"], ["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"], ["365", "Last year"]].map(([value, label]) => ({ value, label }))} />
        <Choice label="Arrange by" value={arrange} onChange={setArrange} options={[{ value: "box", label: "Box" }, { value: "newest", label: "Newest first" }]} />
        <TextField label="Search" placeholder="Title, SKU or order number" value={search} onChange={setSearch} />
      </div>
      {veeqo && !bulk && (toShip.length > 0 || toPrint.length > 0) && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-background px-4 py-3 text-sm">
          {toShip.length > 0 && (
            <label className="flex flex-1 basis-64 items-center gap-3">
              <input type="checkbox" className="size-5 shrink-0" checked={toBuy.length === toShip.length} onChange={(e) => tick(toShip.map((o) => o.key), e.target.checked)} />
              Select all that need shipping ({toShip.length})
            </label>
          )}
          {toBuy.length > 0 && <Button size="sm" onClick={() => setBulk(toBuy)}>Get prices for {toBuy.length} {toBuy.length === 1 ? "label" : "labels"}</Button>}
          {toPrint.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => openLabels(run, toPrint.map((o) => o.key))}>Print {toPrint.length} {toPrint.length === 1 ? "label" : "labels"}</Button>}
        </div>
      )}
      {bulk && <BulkLabels orders={bulk} onDone={load} onClose={() => setBulk(null)} />}
      {boxes.map((g) => {
        const name = g.box ? `Box ${g.box}` : "No box number";
        const tickable = veeqo ? g.orders.filter((o) => canLabel(o) || canPrint(o)) : [];
        return (
          <section key={g.box ?? ""} aria-label={name} className="overflow-hidden rounded-lg border bg-background">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted px-4 py-3">
              {tickable.length > 0 && (
                <input type="checkbox" className="size-5 shrink-0" aria-label={`Select every order in ${name}`} checked={tickable.every((o) => ticked.has(o.key))} onChange={(e) => tick(tickable.map((o) => o.key), e.target.checked)} />
              )}
              <h2 className="text-base font-semibold">{name}</h2>
              <span className="text-sm text-muted-foreground">{[howMany(g.orders.length + new Set(g.extras.map((x) => x.order.key)).size, "order"), g.books > 0 && howMany(g.books, "book")].filter(Boolean).join(", ")}</span>
            </div>
            <ul className="divide-y px-4">
              {g.orders.map(row)}
              {g.extras.map((x, n) => (
                <li key={`${x.order.key}:${n}`} className="py-3 text-sm">
                  <span className="font-medium">{x.quantity > 1 ? `${x.quantity} × ` : ""}{x.title}</span>
                  <div className="text-xs text-muted-foreground">Goes with order {x.order.orderId}, under Box {x.under}</div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {boxes.length > 0 && rest.length > 0 && <h2 className="pt-2 text-base font-semibold">Other orders</h2>}
      {(rest.length > 0 || boxes.length === 0) && <div className="rounded-lg border bg-background px-4">
        {orders.length === 0 ? <Empty>{data ? "No orders match." : "Loading…"}</Empty> : (
          <ul className="divide-y">{rest.slice(0, shown).map(row)}</ul>
        )}
      </div>}
      {rest.length > shown && <Button variant="outline" onClick={() => setShown(shown + 200)}>Show more ({rest.length - shown} left)</Button>}
    </AdminPageFrame>
  );
}
