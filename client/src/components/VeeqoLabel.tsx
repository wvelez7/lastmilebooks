import { useEffect, useState } from "react";
import type { LabelPackage, LabelRate, LabelSetup, MarketOrder, OrderLabel } from "@shared/selling";
import { NumberField, TextField } from "@/components/AdminUi";
import { Button } from "@/components/ui/button";
import { adminApi, money, useAction } from "@/lib/admin";

// Buying and printing a label for one order through Veeqo.

export const labelApi = <T,>(o: MarketOrder, method: string, step = "", body?: unknown) =>
  adminApi<T>(method, `/api/orders/${encodeURIComponent(o.key)}/label${step}`, body);

// One PDF with a label for each order.
export function openLabels(run: ReturnType<typeof useAction>["run"], keys: string[]) {
  // Opened before the wait, or the browser treats it as a pop-up.
  const tab = window.open("", "_blank");
  void run(async () => {
    try {
      const { url } = await adminApi<{ url: string }>("POST", "/api/orders/bulk/label-link", { keys });
      if (tab) { tab.opener = null; tab.location.href = url; } else window.location.href = url;
    } catch (e) {
      tab?.close();
      throw e;
    }
  });
}

export function PrintLabel({ order, onDone }: { order: MarketOrder; onDone: () => Promise<void> }) {
  const { busy, run } = useAction();
  const label = order.label!;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy} onClick={() => openLabels(run, [order.key])}>Print label</Button>
      <span className="text-xs text-muted-foreground">
        {label.carrier}{label.cost !== null ? ` · ${money(label.cost)}` : ""}{label.tracking ? ` · ${label.tracking}` : ""}
      </span>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
        const { label: still } = await labelApi<{ label: OrderLabel | null }>(order, "POST", "/recheck");
        await onDone();
        if (still) throw new Error("Veeqo still has this label. To cancel it, open the order in Veeqo and delete the shipment, then try again");
      }, "Label cleared. You can buy another")}>I canceled it in Veeqo</Button>
    </div>
  );
}

export const arrival = (r: LabelRate) =>
  r.arrives ? `Arrives by ${new Date(r.arrives).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}` : r.days !== null ? `About ${r.days} days` : "";

// Pounds, ounces and inches for one package.
export function PackageFields({ pack, onChange }: { pack: LabelPackage; onChange: (p: Partial<LabelPackage>) => void }) {
  const pounds = pack.weight === null ? null : Math.floor(pack.weight / 16);
  const ounces = pack.weight === null ? null : Math.round((pack.weight % 16) * 100) / 100;
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      <NumberField label="Pounds" value={pounds} onSave={(n) => onChange({ weight: (n ?? 0) * 16 + (ounces ?? 0) })} />
      <NumberField label="Ounces" value={ounces} onSave={(n) => onChange({ weight: (pounds ?? 0) * 16 + (n ?? 0) })} />
      <NumberField label="Length (in)" value={pack.length} onSave={(length) => onChange({ length })} />
      <NumberField label="Width (in)" value={pack.width} onSave={(width) => onChange({ width })} />
      <NumberField label="Height (in)" value={pack.height} onSave={(height) => onChange({ height })} />
    </div>
  );
}

export const packageReady = (pack: LabelPackage) => Object.values(pack).every((n) => n !== null && n > 0);

export function BuyLabel({ order, onDone, onClose }: { order: MarketOrder; onDone: () => Promise<void>; onClose: () => void }) {
  const { busy, run } = useAction();
  const [setup, setSetup] = useState<LabelSetup | null>(null);
  const [failed, setFailed] = useState("");
  const [pack, setPack] = useState<LabelPackage>({ weight: null, length: null, width: null, height: null });
  const [rates, setRates] = useState<LabelRate[] | null>(null);

  useEffect(() => {
    let gone = false;
    labelApi<LabelSetup>(order, "GET")
      .then(async (s) => {
        if (gone) return;
        if (s.label) return await onDone(); // already bought in Veeqo
        setSetup(s);
        setPack(s.package!);
      })
      .catch((e: Error) => !gone && setFailed(e.message));
    return () => { gone = true; };
    // Once each time it's opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.key]);

  const change = (p: Partial<LabelPackage>) => { setPack({ ...pack, ...p }); setRates(null); };
  const ready = packageReady(pack);

  if (failed) {
    return <div className="flex flex-wrap items-center gap-2"><p className="text-sm text-destructive">{failed}</p><Button size="sm" variant="ghost" onClick={onClose}>Close</Button></div>;
  }
  if (!setup) return <p className="text-sm text-muted-foreground">Finding this order in Veeqo…</p>;
  return (
    <div className="space-y-3 rounded-md border p-3">
      <p className="text-xs text-muted-foreground">Veeqo order {setup.veeqoNumber}{setup.shipTo ? `, going to ${setup.shipTo}` : ""}</p>
      <PackageFields pack={pack} onChange={change} />
      <div className="flex gap-2">
        <Button size="sm" variant={rates ? "outline" : "default"} disabled={busy || !ready} onClick={() => void run(async () => setRates((await labelApi<{ rates: LabelRate[] }>(order, "POST", "/rates", pack)).rates))}>
          {busy && !rates ? "Getting rates…" : rates ? "Get rates again" : "Get rates"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Close</Button>
      </div>
      {rates && (
        <ul className="divide-y rounded-md border">
          {rates.map((r) => (
            <li key={r.id} className="flex items-center gap-3 p-2">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{r.title}</div>
                {arrival(r) && (
                  <div className="text-xs text-muted-foreground">
                    {arrival(r)}
                  </div>
                )}
              </div>
              <Button size="sm" disabled={busy} onClick={() => {
                if (!window.confirm(`Buy this ${r.title} label for ${money(r.price)}? Veeqo charges your account.`)) return;
                void run(async () => {
                  try {
                    await labelApi(order, "POST", "/buy", { rateId: r.id, price: r.price });
                  } catch (e) {
                    setRates(null); // each price is good for one try
                    throw e;
                  }
                  await onDone();
                }, "Label bought. Print it now");
              }}>Buy {money(r.price)}</Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ConnectVeeqo({ onDone }: { onDone: () => Promise<void> }) {
  const { busy, run } = useAction();
  const [key, setKey] = useState("");
  return (
    <form className="flex flex-wrap items-end gap-2 rounded-lg border bg-background p-4" onSubmit={(e) => {
      e.preventDefault();
      void run(async () => { await adminApi("PUT", "/api/veeqo/key", { key }); setKey(""); await onDone(); }, "Veeqo is connected");
    }}>
      <div className="min-w-0 flex-1 basis-64">
        <TextField label="Connect Veeqo to buy and print labels here" hint="In Veeqo: Settings, Users, edit a user, Generate API key. If there's no such button, ask Veeqo support to turn on API keys." type="password" autoComplete="off" placeholder="Veeqo API key" value={key} onChange={setKey} />
      </div>
      <Button type="submit" disabled={busy || !key.trim()}>Connect</Button>
    </form>
  );
}
