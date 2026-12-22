import { useCallback, useEffect, useRef, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { Link, useLocation, useRoute } from "wouter";
import { toIsbn13 } from "@shared/profit";
import { packingProblem } from "@shared/selling";
import type { FbaSettings, FbaShipment, PackedBox, PackingGroup, PlanItem, ShipmentStep } from "@shared/selling";
import { AdminPageFrame, Check, Empty, NumberField, Stat, TextField } from "@/components/AdminUi";
import CameraScanner from "@/components/CameraScanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminApi, downloadCsv, money, shortDate, today, useAction, useAdmin } from "@/lib/admin";
import { playTone } from "@/lib/sound";
import { printCodeLabels } from "./ScanBatch";

// Sending books to Amazon's warehouses, start to finish, and what's sitting
// there too long.

const STEPS: { key: ShipmentStep; label: string }[] = [
  { key: "plan", label: "Books" },
  { key: "packing", label: "Packing" },
  { key: "boxes", label: "Boxes" },
  { key: "placement", label: "Warehouses" },
  { key: "transport", label: "Shipping" },
  { key: "labels", label: "Labels" },
];

interface Overview {
  batches: { id: number; name: string; books: number; sentIn: string | null }[];
  shipments: { id: number; name: string; step: ShipmentStep; busy: string | null; error: string | null; createdAt: string; copies: number }[];
}

function stepName(step: ShipmentStep): string {
  if (step === "done") return "Done";
  if (step === "cancelled") return "Cancelled";
  return STEPS.find((s) => s.key === step)!.label;
}

function printFnskus(items: PlanItem[], one = false) {
  return printCodeLabels(items.flatMap((i) => (i.fnsku ? Array.from({ length: one ? 1 : i.quantity }, () => ({ code: i.fnsku!, title: i.title, note: "Used" })) : [])));
}

// ---- Packing ----------------------------------------------------------------------

function GroupPacker({ group, number, boxes, settings, onChange }: {
  group: PackingGroup;
  number: number | null;
  boxes: PackedBox[]; // every box; this group's are the ones with its id
  settings: FbaSettings;
  onChange: (boxes: PackedBox[]) => void;
}) {
  const mine = boxes.map((b, index) => ({ b, index })).filter(({ b }) => b.groupId === group.id);
  const [active, setActive] = useState<number | null>(mine[0]?.index ?? null);
  const [typed, setTyped] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [print, setPrint] = useState(settings.printFnskuWhilePacking);
  const last = useRef({ code: "", at: 0 });
  const packed = (sku: string) => mine.reduce((n, { b }) => n + (b.items[sku] ?? 0), 0);
  const left = group.items.reduce((n, i) => n + i.quantity - packed(i.sku), 0);

  const setCount = (index: number, sku: string, count: number) => {
    const items = { ...boxes[index].items };
    if (count > 0) items[sku] = count;
    else delete items[sku];
    onChange(boxes.map((b, i) => (i === index ? { ...b, items } : b)));
  };
  const addBox = () => {
    onChange([...boxes, { groupId: group.id, ...settings.box, weight: 0, items: {} }]);
    setActive(boxes.length);
  };

  const scan = (raw: string, camera = false) => {
    const code = raw.trim();
    if (!code || (camera && code === last.current.code && Date.now() - last.current.at < 2500)) return;
    last.current = { code, at: Date.now() };
    const isbn = toIsbn13(code);
    const matches = group.items.filter((i) => i.sku === code || i.fnsku === code || i.asin === code || (isbn !== null && i.isbn13 === isbn));
    // The same book can be here in two conditions; take the one still unpacked.
    const item = matches.find((i) => packed(i.sku) < i.quantity);
    const say = (ok: boolean, text: string) => { setMessage({ ok, text }); playTone(ok ? "ok" : "bad"); };
    if (active === null) return say(false, "Add a box first");
    if (matches.length === 0) return say(false, `${code} isn't in this group`);
    if (!item) return say(false, `All copies of ${matches[0].title} are packed`);
    if (new Set(matches.filter((i) => packed(i.sku) < i.quantity).map((i) => i.sku)).size > 1) {
      return say(false, `${item.title} is here under more than one SKU. Scan its SKU label, or use the buttons below.`);
    }
    setCount(active, item.sku, (boxes[active].items[item.sku] ?? 0) + 1);
    say(true, `${item.title}: box ${mine.findIndex((m) => m.index === active) + 1}`);
    if (print) void printFnskus([item], true).catch((e) => say(false, `Packed, but the label didn't print: ${(e as Error).message}`));
  };

  return (
    <Card>
      <CardHeader><CardTitle className="text-lg">{number === null ? "Pack the boxes" : `Group ${number}: pack these together`}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          {mine.map(({ b, index }, n) => (
            <Button key={index} size="sm" variant={active === index ? "default" : "outline"} onClick={() => setActive(index)}>
              Box {n + 1} ({Object.values(b.items).reduce((a, c) => a + c, 0)})
            </Button>
          ))}
          <Button size="sm" variant="outline" onClick={addBox} data-testid="button-add-box">Add a box</Button>
        </div>
        {active !== null && boxes[active] && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <NumberField label="Weight (lb)" value={boxes[active].weight || null} onSave={(n) => onChange(boxes.map((b, i) => (i === active ? { ...b, weight: Math.max(0, n ?? 0) } : b)))} data-testid="input-box-weight" />
            {(["length", "width", "height"] as const).map((k) => (
              <NumberField key={k} label={`${k[0].toUpperCase()}${k.slice(1)} (in)`} value={boxes[active][k]} onSave={(n) => n && n > 0 && onChange(boxes.map((b, i) => (i === active ? { ...b, [k]: n } : b)))} />
            ))}
            <Button variant="ghost" size="sm" className="self-end" onClick={() => { onChange(boxes.filter((_, i) => i !== active)); setActive(null); }}>Remove box</Button>
          </div>
        )}
        <div className="space-y-2">
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); scan(typed); setTyped(""); }}>
            <Input placeholder="Scan each book into the box: ISBN, SKU or FNSKU" aria-label="Scan a book" value={typed} onChange={(e) => setTyped(e.target.value)} data-testid="input-pack-scan" />
            <Button type="submit" variant="secondary">Pack</Button>
          </form>
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Use the camera</summary>
            <div className="mt-2 max-w-sm"><CameraScanner onCode={(c) => scan(c, true)} /></div>
          </details>
          <Check label="Print each book's Amazon label as it's packed" checked={print} onChange={setPrint} />
          {message && <p className={`text-sm ${message.ok ? "text-green-700" : "text-destructive"}`} role="status">{message.text}</p>}
        </div>
        <p className="text-sm font-medium">{left === 0 ? "Everything is packed" : `${left} ${left === 1 ? "copy" : "copies"} left to pack`}</p>
        <ul className="max-h-[32rem] divide-y overflow-y-auto">
          {group.items.map((i) => {
            const here = active === null || !boxes[active] ? 0 : (boxes[active].items[i.sku] ?? 0);
            const done = packed(i.sku) === i.quantity;
            return (
              <li key={i.sku} className="flex items-center gap-3 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="line-clamp-1">{i.title}</div>
                  <div className="text-xs text-muted-foreground">{i.sku}{i.fnsku ? ` · ${i.fnsku}` : ""}</div>
                </div>
                <span className={`tabular-nums ${done ? "text-green-700" : ""}`}>{packed(i.sku)} of {i.quantity}</span>
                <Button size="sm" variant="outline" aria-label={`Take ${i.title} out`} disabled={active === null || here === 0} onClick={() => setCount(active!, i.sku, here - 1)}>−</Button>
                <Button size="sm" variant="outline" aria-label={`Pack ${i.title}`} disabled={active === null || done} onClick={() => setCount(active!, i.sku, here + 1)}>+</Button>
              </li>
            );
          })}
        </ul>
        <Button size="sm" variant="outline" onClick={() => void printFnskus(group.items)}>Print all Amazon labels ({group.items.reduce((n, i) => n + i.quantity, 0)})</Button>
      </CardContent>
    </Card>
  );
}

// ---- One shipment ----------------------------------------------------------------------

function ShipmentView({ id }: { id: number }) {
  const { me } = useAdmin();
  const { busy: acting, run } = useAction();
  const [, go] = useLocation();
  const [s, setS] = useState<FbaShipment | null>(null);
  const [settings, setSettings] = useState<FbaSettings | null>(null);
  const [placementId, setPlacementId] = useState<string | null>(null);
  const [ready, setReady] = useState(today());
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [tracking, setTracking] = useState<Record<string, string>>({});
  const url = `/api/fba/shipments/${id}`;

  useEffect(() => {
    void run(async () => {
      const [one, set] = await Promise.all([adminApi("GET", url), adminApi("GET", "/api/fba/settings")]);
      setS(one);
      setSettings(set);
    });
  }, [url, run]);
  const working = s?.busy ?? null;
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => void adminApi("GET", url).then(setS).catch(() => {}), 2500);
    return () => clearInterval(t);
  }, [working, url]);

  // Boxes save as they're packed. One save at a time, always the newest boxes,
  // so a slow one can't undo a later scan.
  const pending = useRef<PackedBox[] | null>(null);
  const saving = useRef(false);
  const saveBoxes = useCallback((boxes: PackedBox[]) => {
    setS((old) => (old ? { ...old, boxes } : old));
    pending.current = boxes;
    if (saving.current) return;
    saving.current = true;
    void run(async () => {
      try {
        while (pending.current) {
          const next = pending.current;
          pending.current = null;
          await adminApi("PUT", `${url}/boxes`, { boxes: next });
        }
      } finally {
        saving.current = false;
      }
    });
  }, [url, run]);

  if (!s || !settings) return <Empty>Loading…</Empty>;
  const act = (path: string, body?: unknown) => void run(async () => setS(await adminApi("POST", `${url}/${path}`, body ?? {})));
  const blocked = acting || Boolean(s.busy);
  const at = STEPS.findIndex((x) => x.key === s.step);
  const placement = s.placements.find((p) => p.id === (placementId ?? s.placementId)) ?? s.placements[0];
  const confirmed = s.placements.find((p) => p.id === s.placementId);
  // The cheapest carrier for each box shipment unless another is picked.
  const chosen = (confirmed?.shipmentIds ?? []).map((sid) => s.transports.find((t) => t.shipmentId === sid && t.id === picks[sid]) ?? s.transports.find((t) => t.shipmentId === sid));
  const total = Math.round((Math.max(0, confirmed?.fee ?? 0) + chosen.reduce((n, t) => n + (t?.partnered ? (t.cost ?? 0) : 0), 0)) * 100) / 100;
  const problem = packingProblem(s.groups, s.boxes);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/fba" className="text-sm underline">All shipments</Link>
          <h2 className="text-xl font-semibold">{s.name}</h2>
          <p className="text-sm text-muted-foreground">{s.items.reduce((n, i) => n + i.quantity, 0)} copies of {s.items.length} books · started {shortDate(s.createdAt)}</p>
        </div>
        <div className="flex gap-2">
          {s.step !== "done" && s.step !== "cancelled" && (
            <>
              <Button variant="ghost" size="sm" disabled={blocked} onClick={() => window.confirm("Mark this finished? Use this if you finished it in Seller Central.") && act("done")}>Mark finished</Button>
              <Button variant="ghost" size="sm" className="text-destructive" disabled={blocked}
                onClick={() => window.confirm("Cancel this shipment with Amazon? Shipping labels can only be refunded for a day or so after booking.") && act("cancel")}>Cancel shipment</Button>
            </>
          )}
        </div>
      </div>
      {at >= 0 && (
        <ol className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {STEPS.map((x, i) => (
            <li key={x.key} aria-current={i === at ? "step" : undefined} className={i === at ? "font-semibold text-primary" : i < at ? "text-foreground" : "text-muted-foreground"}>
              {i < at ? "✓ " : `${i + 1}. `}{x.label}
            </li>
          ))}
        </ol>
      )}
      {s.busy && <p className="rounded-md border bg-background p-3 text-sm" role="status">{s.busy}… This can take a few minutes. You can leave this page.</p>}
      {s.error && <p className="rounded-md border border-destructive/40 p-3 text-sm text-destructive" role="alert">{s.error}</p>}

      {s.step === "plan" && !s.busy && (
        <Card><CardContent className="space-y-4 p-4">
          <ul className="max-h-96 divide-y overflow-y-auto text-sm">
            {s.items.map((i) => <li key={i.sku} className="flex justify-between gap-3 py-2"><span className="line-clamp-1">{i.title}</span><span className="tabular-nums">{i.quantity}</span></li>)}
          </ul>
          <Button disabled={blocked} onClick={() => act("plan")}>Send this list to Amazon</Button>
          <p className="text-xs text-muted-foreground">Nothing is charged until you book the shipping.</p>
        </CardContent></Card>
      )}

      {s.step === "packing" && !s.busy && (
        <Card><CardHeader><CardTitle className="text-lg">How to pack</CardTitle></CardHeader><CardContent className="space-y-3">
          {s.packingChoices.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
              <span>{c.groups === 1 ? "Everything can be packed together" : `${c.groups} groups, each in its own boxes`}{c.fee > 0 ? ` · ${money(c.fee)} fee` : ""}</span>
              <Button size="sm" disabled={blocked} onClick={() => act("packing", { optionId: c.id })}>Pack this way</Button>
            </div>
          ))}
          <Button size="sm" variant="outline" disabled={blocked} onClick={() => act("packing", { optionId: null })}>Ask Amazon again</Button>
        </CardContent></Card>
      )}

      {s.step === "boxes" && !s.busy && (
        <>
          {s.groups.map((g, i) => <GroupPacker key={g.id} group={g} number={s.groups.length > 1 ? i + 1 : null} boxes={s.boxes} settings={settings} onChange={saveBoxes} />)}
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={blocked || Boolean(problem)} onClick={() => act("boxes/send")} data-testid="button-send-boxes">Send boxes to Amazon</Button>
            {problem && <span className="text-sm text-muted-foreground">{problem}</span>}
          </div>
        </>
      )}

      {(s.step === "placement" || (s.step === "transport" && !s.placementConfirmed)) && !s.busy && (
        <Card><CardHeader><CardTitle className="text-lg">Where it goes</CardTitle></CardHeader><CardContent className="space-y-3">
          {s.placements.map((p) => (
            <label key={p.id} className="flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm">
              <input type="radio" name="placement" className="mt-1" checked={placement?.id === p.id} onChange={() => setPlacementId(p.id)} />
              <span className="flex-1">
                <span className="font-medium">{p.destinations.length === 1 ? "One warehouse" : `${p.destinations.length} warehouses`}</span>
                <span className="block text-muted-foreground">{p.destinations.join("; ")}</span>
              </span>
              <span className="tabular-nums">{p.fee > 0 ? `${money(p.fee)} fee` : p.fee < 0 ? `${money(-p.fee)} back` : "No fee"}</span>
            </label>
          ))}
          <div className="flex flex-wrap items-end gap-3">
            <TextField label="Ready to ship on" type="date" min={today()} value={ready} onChange={setReady} />
            <Button disabled={blocked || !placement} onClick={() => { setPicks({}); act("quote", { placementId: placement!.id, readyDate: ready }); }} data-testid="button-quote">Get shipping prices</Button>
            <Button variant="outline" disabled={blocked} onClick={() => act("placements")}>Ask Amazon again</Button>
          </div>
        </CardContent></Card>
      )}

      {s.step === "transport" && !s.busy && confirmed && (
        <Card><CardHeader><CardTitle className="text-lg">Shipping</CardTitle></CardHeader><CardContent className="space-y-4">
          {confirmed.shipmentIds.map((sid, n) => (
            <div key={sid} className="space-y-2">
              <div className="text-sm font-medium">{confirmed.destinations[n]}</div>
              {s.transports.filter((t) => t.shipmentId === sid).map((t) => (
                <label key={t.id} className="flex cursor-pointer items-center gap-3 rounded-md border p-3 text-sm">
                  <input type="radio" name={sid} checked={chosen[n]?.id === t.id} onChange={() => setPicks({ ...picks, [sid]: t.id })} />
                  <span className="flex-1">{t.carrier}{t.partnered ? ", bought through Amazon" : ", your own account"}</span>
                  <span className="tabular-nums">{t.partnered ? money(t.cost) : "You pay the carrier"}</span>
                </label>
              ))}
            </div>
          ))}
          <div className="space-y-1 border-t pt-3 text-sm">
            {confirmed.fee > 0 && <div className="flex justify-between"><span>Placement fee</span><span className="tabular-nums">{money(confirmed.fee)}</span></div>}
            <div className="flex justify-between text-base font-semibold"><span>Amazon will charge</span><span className="tabular-nums" data-testid="text-total">{money(total)}</span></div>
          </div>
          <Button disabled={blocked || chosen.some((t) => !t)} data-testid="button-book"
            onClick={() => {
              if (window.confirm(`Book this shipment? Amazon charges ${money(total)} to your seller account.`)) {
                act("confirm", { picks: Object.fromEntries(confirmed.shipmentIds.map((sid, n) => [sid, chosen[n]!.id])), total });
              }
            }}>
            {total > 0 ? `Pay ${money(total)} and book` : "Book this shipment"}
          </Button>
        </CardContent></Card>
      )}

      {(s.step === "labels" || s.step === "done") && !s.busy && (
        <>
          {s.shipments.map((sh) => (
            <Card key={sh.id}><CardHeader><CardTitle className="text-lg">{sh.destination}</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
              <p>{sh.confirmationId ? <>Shipment <span className="font-mono">{sh.confirmationId}</span> · </> : "Waiting for Amazon's shipment number · "}{sh.boxIds.length} {sh.boxIds.length === 1 ? "box" : "boxes"}</p>
              <Button disabled={acting || !sh.confirmationId} onClick={() => {
                // Opened before the wait, or the browser treats it as a pop-up.
                const tab = window.open("", "_blank");
                void run(async () => {
                  try {
                    const { url: pdf } = await adminApi("GET", `${url}/labels/${encodeURIComponent(sh.id)}`);
                    if (tab) { tab.opener = null; tab.location.href = pdf; } else window.location.href = pdf;
                  } catch (e) {
                    tab?.close();
                    throw e;
                  }
                });
              }}>Open box labels</Button>
              {!sh.partnered && sh.boxIds.length > 0 && (
                <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); act(`tracking/${encodeURIComponent(sh.id)}`, { tracking: Object.fromEntries(sh.boxIds.map((b) => [b, tracking[b] ?? ""])) }); }}>
                  {sh.boxIds.map((b, n) => <TextField key={b} label={`Tracking number, box ${n + 1}`} value={tracking[b] ?? ""} onChange={(v) => setTracking({ ...tracking, [b]: v })} />)}
                  <Button size="sm" variant="outline" type="submit" disabled={blocked}>Send tracking to Amazon</Button>
                </form>
              )}
            </CardContent></Card>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={blocked} onClick={() => act("refresh")}>Refresh box numbers</Button>
            <Button variant="outline" onClick={() => void run(() => printFnskus(s.groups.flatMap((g) => g.items)))}>Print Amazon book labels</Button>
            {s.step === "labels" && <Button disabled={blocked} onClick={() => act("done")}>Boxes are on their way</Button>}
          </div>
        </>
      )}
      {s.step === "cancelled" && <Empty>This shipment was cancelled. <button type="button" className="underline" onClick={() => go("/fba")}>Back to shipments</button></Empty>}
      {me.owner && settings.addresses.length === 0 && <p className="text-sm">Add your ship-from address under <Link href="/settings" className="underline">Settings</Link>.</p>}
    </div>
  );
}

// ---- The list -------------------------------------------------------------------------------

function Shipments() {
  const { busy, run } = useAction();
  const [, go] = useLocation();
  const [data, setData] = useState<Overview | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [name, setName] = useState(`Books ${new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" })}`);
  useEffect(() => { void run(async () => setData(await adminApi("GET", "/api/fba/shipments"))); }, [run]);
  if (!data) return <Empty>Loading…</Empty>;
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
      <div className="rounded-lg border bg-background px-4">
        {data.shipments.length === 0 ? <Empty>No shipments yet.</Empty> : (
          <ul className="divide-y">
            {data.shipments.map((s) => (
              <li key={s.id}>
                <Link href={`/fba/${s.id}`} className="flex items-center justify-between gap-3 py-3 text-sm hover:underline">
                  <span><span className="font-medium">{s.name}</span><span className="block text-xs text-muted-foreground">{s.copies} copies · {shortDate(s.createdAt)}</span></span>
                  <Badge variant={s.error ? "destructive" : s.step === "done" || s.step === "cancelled" ? "secondary" : "default"}>{s.busy ? "Working" : s.error ? "Needs a look" : stepName(s.step)}</Badge>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Card><CardHeader><CardTitle className="text-lg">New shipment</CardTitle></CardHeader><CardContent className="space-y-3">
        {data.batches.length === 0 ? <p className="text-sm text-muted-foreground">Set books to FBA in a batch and list them. The batch then shows here.</p> : (
          <>
            <TextField label="Name" value={name} maxLength={40} onChange={setName} />
            <div className="max-h-64 space-y-2 overflow-y-auto">
              {data.batches.map((b) => (
                <Check key={b.id} label={`${b.name}: ${b.books} FBA ${b.books === 1 ? "book" : "books"}${b.sentIn ? `, already in "${b.sentIn}"` : ""}`} checked={picked.includes(b.id)}
                  onChange={(on) => setPicked(on ? [...picked, b.id] : picked.filter((x) => x !== b.id))} />
              ))}
            </div>
            <Button className="w-full" disabled={busy || picked.length === 0} data-testid="button-new-shipment"
              onClick={() => void run(async () => { const s = await adminApi<FbaShipment>("POST", "/api/fba/shipments", { name, batchIds: picked }); go(`/fba/${s.id}`); })}>
              Start shipment
            </Button>
          </>
        )}
      </CardContent></Card>
    </div>
  );
}

interface StockData {
  job: { running: boolean; notes: string[]; checkedAt: string | null };
  aged: { sku: string; title: string; available: number; days181: number; days271: number; days365: number; storageNextMonth: number | null }[];
  expiring: { sku: string; title: string; expiresAt: string }[];
  copies: number;
  costBasis: { value: number; missing: number } | null;
}

function Stock() {
  const { run } = useAction();
  const [data, setData] = useState<StockData | null>(null);
  const load = useCallback(async () => setData(await adminApi("GET", "/api/stock")), []);
  useEffect(() => { void run(load); }, [run, load]);
  const running = data?.job.running ?? false;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [running, load]);
  if (!data) return <Empty>Loading…</Empty>;
  const soon = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  const sum = (k: "days181" | "days271" | "days365") => data.aged.reduce((n, r) => n + r[k], 0);
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
        <span>{running ? "Getting Amazon's reports. This takes a few minutes…" : data.job.checkedAt ? `Amazon's reports are from ${formatDistanceToNow(new Date(data.job.checkedAt), { addSuffix: true })}.` : "Amazon's reports haven't been read yet."}</span>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={!data.aged.length} onClick={() => downloadCsv("aged-stock.csv", [["SKU", "Title", "Available", "181-270 days", "271-365 days", "Over a year", "Storage next month"], ...data.aged.map((r) => [r.sku, r.title, r.available, r.days181, r.days271, r.days365, r.storageNextMonth])])}>Download CSV</Button>
          <Button size="sm" disabled={running} onClick={() => void run(async () => { await adminApi("POST", "/api/stock/refresh"); await load(); })}>Check now</Button>
        </div>
      </div>
      {data.job.notes.map((n) => <p key={n} className="text-sm text-destructive">{n}</p>)}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Copies in stock" value={data.copies.toLocaleString()} hint="everywhere" />
        {data.costBasis && <Stat label="What they cost you" value={money(data.costBasis.value)} hint={data.costBasis.missing ? `${data.costBasis.missing} books have no buy cost` : "every book has a buy cost"} />}
        <Stat label="At Amazon over 180 days" value={String(sum("days181") + sum("days271") + sum("days365"))} hint="copies" />
        <Stat label="Over a year" value={String(sum("days365"))} hint="copies" />
      </div>
      <Card><CardHeader><CardTitle className="text-lg">Aging at Amazon</CardTitle></CardHeader><CardContent>
        {data.aged.length === 0 ? <Empty>Nothing over 180 days old.</Empty> : (
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-left text-muted-foreground"><tr className="border-b">{["Book", "181–270 days", "271–365 days", "Over a year", "Storage next month"].map((h) => <th key={h} className="py-2 pr-3 font-medium">{h}</th>)}</tr></thead>
            <tbody className="tabular-nums">{data.aged.slice(0, 500).map((r) => (
              <tr key={r.sku} className="border-b align-top last:border-0"><td className="py-2 pr-3"><span className="line-clamp-1">{r.title}</span><span className="text-xs text-muted-foreground">{r.sku}</span></td><td>{r.days181 || ""}</td><td>{r.days271 || ""}</td><td>{r.days365 || ""}</td><td>{r.storageNextMonth === null ? "" : money(r.storageNextMonth)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </CardContent></Card>
      <Card><CardHeader><CardTitle className="text-lg">Expiry dates</CardTitle></CardHeader><CardContent>
        {data.expiring.length === 0 ? <Empty>No items have an expiry date.</Empty> : (
          <ul className="divide-y text-sm">{data.expiring.map((e) => (
            <li key={e.sku} className="flex justify-between gap-3 py-2"><span className="line-clamp-1">{e.title}</span><span className={e.expiresAt <= soon ? "text-destructive" : ""}>{e.expiresAt < today() ? "Expired " : ""}{shortDate(e.expiresAt)}</span></li>
          ))}</ul>
        )}
      </CardContent></Card>
    </div>
  );
}

export default function Fba() {
  const [, params] = useRoute("/fba/:id?");
  const id = Number(params?.id);
  return (
    <AdminPageFrame title="FBA" about="Send books to Amazon's warehouses and watch what's sitting there.">
      {id ? <ShipmentView key={id} id={id} /> : (
        <Tabs defaultValue="shipments">
          <TabsList><TabsTrigger value="shipments">Shipments</TabsTrigger><TabsTrigger value="stock">Aging stock</TabsTrigger></TabsList>
          <TabsContent value="shipments"><Shipments /></TabsContent>
          <TabsContent value="stock"><Stock /></TabsContent>
        </Tabs>
      )}
    </AdminPageFrame>
  );
}
