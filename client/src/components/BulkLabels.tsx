import { useEffect, useRef, useState } from "react";
import type { LabelPackage, LabelRate, LabelSetup, MarketOrder, OrderLabel } from "@shared/selling";
import { Choice, NumberField } from "@/components/AdminUi";
import { arrival, labelApi, openLabels, PackageFields, packageReady } from "@/components/VeeqoLabel";
import { Button } from "@/components/ui/button";
import { money, useAction } from "@/lib/admin";

// Pricing, buying and printing labels for several orders at once. Labels are
// bought one after another from here, so closing the page stops the rest.

interface Line {
  order: MarketOrder;
  working: "" | "Getting prices…" | "Buying…";
  shipTo: string | null;
  pack: LabelPackage | null; // null until Veeqo has told us
  rates: LabelRate[] | null;
  pick: string; // the chosen rate's ID
  problem: string;
  label: OrderLabel | null;
}

// Media Mail suits books and discs. Bound Printed Matter is often cheaper but
// doesn't take discs, so it's never picked for you.
const usual = (rates: LabelRate[]) => rates.find((r) => /media mail/i.test(r.title)) ?? rates[0];
const picked = (l: Line) => l.rates?.find((r) => r.id === l.pick);
const plural = (n: number) => `${n} ${n === 1 ? "label" : "labels"}`;

export function BulkLabels({ orders, onDone, onClose }: { orders: MarketOrder[]; onDone: () => Promise<void>; onClose: () => void }) {
  const { busy: printing, run } = useAction();
  const [lines, setLines] = useState<Line[]>(() => orders.map((order) => ({ order, working: "", shipTo: null, pack: null, rates: null, pick: "", problem: "", label: null })));
  const [busy, setBusy] = useState<"" | "prices" | "buying">("");
  const [progress, setProgress] = useState("");
  const [box, setBox] = useState<{ length: number | null; width: number | null; height: number | null }>({ length: null, width: null, height: null });
  const gone = useRef(false);

  const set = (key: string, p: Partial<Line>) => setLines((all) => all.map((l) => (l.order.key === key ? { ...l, ...p } : l)));

  async function price(line: Line) {
    const key = line.order.key;
    set(key, { working: "Getting prices…", problem: "", rates: null });
    try {
      let pack = line.pack;
      if (!pack) {
        const s = await labelApi<LabelSetup>(line.order, "GET");
        if (s.label) return set(key, { label: s.label });
        pack = s.package!;
        set(key, { pack, shipTo: s.shipTo });
      }
      if (!packageReady(pack)) return set(key, { problem: "Enter the weight and size" });
      const { rates } = await labelApi<{ rates: LabelRate[] }>(line.order, "POST", "/rates", pack);
      // Keeps a service already chosen for this order when it's still offered.
      set(key, { rates, pick: (rates.find((r) => r.id === line.pick) ?? usual(rates)).id });
    } catch (e) {
      set(key, { problem: (e as Error).message });
    } finally {
      set(key, { working: "" });
    }
  }

  async function priceAll(which: Line[]) {
    setBusy("prices");
    const queue = [...which];
    // Two at a time keeps within what Veeqo allows.
    await Promise.all([1, 2].map(async () => {
      for (let l = queue.shift(); l && !gone.current; l = queue.shift()) await price(l);
    }));
    setBusy("");
  }

  useEffect(() => {
    gone.current = false;
    void priceAll(lines);
    return () => { gone.current = true; };
    // Once, for the orders it was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ready = lines.filter((l) => !l.label && !l.working && picked(l));
  const unpriced = lines.filter((l) => !l.label && !l.rates);
  const bought = lines.filter((l) => l.label);
  const total = ready.reduce((n, l) => n + Math.round(picked(l)!.price * 100), 0) / 100;
  const services = Array.from(new Set(lines.flatMap((l) => (l.label ? [] : (l.rates ?? []).map((r) => r.title)))));
  const same = ready.length > 0 && ready.every((l) => picked(l)!.title === picked(ready[0])!.title) ? picked(ready[0])!.title : "";
  const tiny = lines.some((l) => !l.label && l.pack && l.pack.length === 1 && l.pack.width === 1 && l.pack.height === 1);

  async function buyAll() {
    if (!window.confirm(`Buy ${plural(ready.length)} for ${money(total)} in total? Veeqo charges your account.`)) return;
    const queue = ready.map((l) => ({ order: l.order, rate: picked(l)! }));
    setBusy("buying");
    let done = 0;
    let failedInARow = 0;
    let stopped = false;
    for (let i = 0; i < queue.length; i++) {
      if (gone.current) return;
      const { order, rate } = queue[i];
      setProgress(`Buying ${i + 1} of ${queue.length}. Keep this page open.`);
      set(order.key, { working: "Buying…", problem: "" });
      try {
        const label = await labelApi<OrderLabel>(order, "POST", "/buy", { rateId: rate.id, price: rate.price });
        set(order.key, { label, working: "" });
        done++;
        failedInARow = 0;
      } catch (e) {
        // Each price is good for one try.
        set(order.key, { problem: (e as Error).message, rates: null, working: "" });
        // Two in a row is more likely Veeqo than the orders.
        if (++failedInARow === 2 && i < queue.length - 1) { stopped = true; break; }
      }
    }
    setProgress(
      done === queue.length ? `Bought ${plural(done)}. Print them now.`
        : `Bought ${done} of ${queue.length}. ${stopped ? "Stopped after two problems in a row; the rest weren't tried." : "The others are marked below."}`,
    );
    setBusy("");
    await onDone().catch(() => {});
  }

  const change = (key: string, pack: LabelPackage) => set(key, { pack, rates: null, problem: "" });

  return (
    <section aria-label="Buy labels" className="space-y-4 rounded-lg border bg-background p-4 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Buy labels for {lines.length} {lines.length === 1 ? "order" : "orders"}</h2>
          <p className="text-xs text-muted-foreground">Nothing is charged until you confirm the total.</p>
        </div>
        <Button size="sm" variant="ghost" disabled={busy === "buying"} onClick={onClose}>Close</Button>
      </div>

      {bought.length < lines.length && (
        <div className="space-y-3 rounded-md border p-3">
          {tiny && <p className="text-xs">Some packages are 1 × 1 × 1 inches in Veeqo. Enter the real size if you pick a service other than Media Mail.</p>}
          <div className="grid grid-cols-3 items-end gap-2 sm:grid-cols-[repeat(3,5rem)_auto_1fr]">
            <NumberField label="Length (in)" value={box.length} onSave={(length) => setBox((b) => ({ ...b, length }))} />
            <NumberField label="Width (in)" value={box.width} onSave={(width) => setBox((b) => ({ ...b, width }))} />
            <NumberField label="Height (in)" value={box.height} onSave={(height) => setBox((b) => ({ ...b, height }))} />
            <Button size="sm" variant="outline" className="col-span-3 sm:col-span-1" disabled={Boolean(busy) || !Object.values(box).every((n) => n !== null && n > 0)}
              onClick={() => setLines((all) => all.map((l) => (l.label || !l.pack ? l : { ...l, pack: { ...l.pack, ...box }, rates: null, problem: "" })))}>
              Use this size for all
            </Button>
            {services.length > 0 && (
              <div className="col-span-3 sm:col-span-1">
                <Choice label="Service for all" value={same} disabled={Boolean(busy)} options={[...(same ? [] : [{ value: "", label: "Mixed" }]), ...services.map((s) => ({ value: s, label: s }))]}
                  onChange={(title) => setLines((all) => all.map((l) => ({ ...l, pick: l.rates?.find((r) => r.title === title)?.id ?? l.pick })))} />
              </div>
            )}
          </div>
        </div>
      )}

      <ul className="divide-y">
        {lines.map((l) => (
          <li key={l.order.key} className="space-y-2 py-3">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{l.order.items.map((i) => `${i.quantity > 1 ? `${i.quantity} × ` : ""}${i.title}`).join("; ")}</div>
                <div className="text-xs text-muted-foreground">
                  {l.order.items.some((i) => i.box) && <span className="font-medium text-foreground">Box {Array.from(new Set(l.order.items.flatMap((i) => i.box ?? []))).join(", ")} · </span>}
                  {l.order.orderId}{l.shipTo ? `, going to ${l.shipTo}` : ""}
                </div>
              </div>
              {!l.label && <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setLines((all) => all.filter((x) => x !== l))}>Leave out</Button>}
            </div>
            {l.label ? (
              <p className="text-xs">Label bought: {l.label.carrier}{l.label.cost !== null ? ` · ${money(l.label.cost)}` : ""}{l.label.tracking ? ` · ${l.label.tracking}` : ""}</p>
            ) : (
              <fieldset disabled={Boolean(busy)} className="space-y-2">
                {l.pack && <PackageFields pack={l.pack} onChange={(p) => change(l.order.key, { ...l.pack!, ...p })} />}
                {l.rates && (
                  <Choice label="Service" value={l.pick} onChange={(pick) => set(l.order.key, { pick })}
                    options={l.rates.map((r) => ({ value: r.id, label: [`${money(r.price)} ${r.title}`, arrival(r).replace(/^A/, "a")].filter(Boolean).join(", ") }))} />
                )}
                {l.working && <p className="text-xs text-muted-foreground">{l.working}</p>}
                {l.problem && <p className="text-sm text-destructive">{l.problem}</p>}
              </fieldset>
            )}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        {unpriced.length > 0 && <Button variant={ready.length ? "outline" : "default"} disabled={Boolean(busy)} onClick={() => void priceAll(unpriced)}>{busy === "prices" ? "Getting prices…" : `Get prices for ${unpriced.length}`}</Button>}
        {ready.length > 0 && <Button disabled={Boolean(busy)} onClick={() => void buyAll()}>Buy {plural(ready.length)} for {money(total)}</Button>}
        {bought.length > 0 && <Button variant={ready.length ? "outline" : "default"} disabled={Boolean(busy) || printing} onClick={() => openLabels(run, bought.map((l) => l.order.key))}>Print {plural(bought.length)}</Button>}
        <p role="status" className="text-sm">{progress}</p>
      </div>
    </section>
  );
}
