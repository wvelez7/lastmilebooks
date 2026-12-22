import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { DEFAULT_FBA_SETTINGS, describeRule, PERMISSIONS, PRICE_REFERENCES } from "@shared/selling";
import type { FbaSettings, ListingPrefs, Member, Permission, PricingRule, RankAlert, ScoutTrigger, ShipFrom } from "@shared/selling";
import { AdminPageFrame, Check, Choice, Empty, NumberField, TextField } from "@/components/AdminUi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminApi, shortDate, useAction, useAdmin } from "@/lib/admin";

// Owner's settings: who can sign in, and the rules listing, scouting and FBA
// shipments follow.

function Section({ title, about, children }: { title: string; about?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader><CardTitle className="text-lg">{title}</CardTitle>{about && <p className="text-sm text-muted-foreground">{about}</p>}</CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

// ---- Team --------------------------------------------------------------------------

interface ApiKey { id: number; name: string; ending: string; createdAt: string; lastUsedAt: string | null }
const NEW_MEMBER = { name: "", email: "", permissions: ["scan", "list"] as Permission[], active: true, password: "" };

function Team() {
  const { busy, run } = useAction();
  const [data, setData] = useState<{ members: Member[]; keys: ApiKey[] } | null>(null);
  const [form, setForm] = useState(NEW_MEMBER);
  const [editing, setEditing] = useState<number | null>(null);
  const [keyName, setKeyName] = useState("");
  const [newKey, setNewKey] = useState<string | null>(null);
  const load = useCallback(async () => setData(await adminApi("GET", "/api/team/members")), []);
  useEffect(() => { void run(load); }, [run, load]);
  if (!data) return <Empty>Loading…</Empty>;
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Section title={editing === null ? "Add someone" : `Change ${form.name}`}>
        <form className="space-y-3" onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const { password, ...rest } = form;
            await adminApi(editing === null ? "POST" : "PUT", `/api/team/members${editing === null ? "" : `/${editing}`}`, password ? form : rest);
            await load();
            setForm(NEW_MEMBER);
            setEditing(null);
          }, "Saved");
        }}>
          <TextField label="Name" value={form.name} onChange={(name) => setForm({ ...form, name })} data-testid="input-member-name" />
          <TextField label="Email" type="email" autoComplete="off" value={form.email} onChange={(email) => setForm({ ...form, email })} data-testid="input-member-email" />
          <TextField label={editing === null ? "Password" : "New password (blank keeps the old one)"} hint="At least 10 characters. Tell them yourself; the app doesn't email it." type="password" autoComplete="new-password" value={form.password} onChange={(password) => setForm({ ...form, password })} data-testid="input-member-password" />
          <fieldset className="space-y-2">
            <legend className="text-xs text-muted-foreground">What they can do</legend>
            {PERMISSIONS.map((p) => (
              <Check key={p.value} label={p.label} hint={p.meaning} checked={form.permissions.includes(p.value)}
                onChange={(on) => setForm({ ...form, permissions: on ? [...form.permissions, p.value] : form.permissions.filter((x) => x !== p.value) })} />
            ))}
          </fieldset>
          {editing !== null && <Check label="Can sign in" checked={form.active} onChange={(active) => setForm({ ...form, active })} />}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>{editing === null ? "Add" : "Save"}</Button>
            {editing !== null && <Button type="button" variant="ghost" onClick={() => { setEditing(null); setForm(NEW_MEMBER); }}>Cancel</Button>}
          </div>
        </form>
      </Section>
      <div className="space-y-6">
        <Section title="Team">
          {data.members.length === 0 ? <Empty>Just you so far.</Empty> : (
            <ul className="divide-y text-sm">{data.members.map((m) => (
              <li key={m.id} className="space-y-1 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span><span className="font-medium">{m.name}</span> <span className="text-muted-foreground">{m.email}</span></span>
                  {!m.active && <Badge variant="secondary">Off</Badge>}
                </div>
                <div className="text-xs text-muted-foreground">{m.permissions.map((p) => PERMISSIONS.find((x) => x.value === p)!.label).join(", ") || "Nothing turned on"} · {m.lastSeenAt ? `last here ${shortDate(m.lastSeenAt)}` : "hasn't signed in"}</div>
                <Button size="sm" variant="ghost" onClick={() => { const { id, lastSeenAt: _seen, ...rest } = m; setForm({ ...rest, password: "" }); setEditing(id); }}>Change</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm(`Remove ${m.name}? They're signed out everywhere.`) && void run(async () => { await adminApi("DELETE", `/api/team/members/${m.id}`); await load(); })}>Remove</Button>
              </li>
            ))}</ul>
          )}
        </Section>
        <Section title="API keys" about="Let your own tools read batches: GET /api/v1/batches and /api/v1/batches/{id}, with the header Authorization: Bearer <key>. Keys can't change anything.">
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void run(async () => { setNewKey((await adminApi("POST", "/api/api-keys", { name: keyName })).key); setKeyName(""); await load(); }); }}>
            <Input placeholder="What it's for" aria-label="Key name" value={keyName} onChange={(e) => setKeyName(e.target.value)} />
            <Button type="submit" variant="secondary" disabled={busy || !keyName.trim()}>Make a key</Button>
          </form>
          {newKey && <p className="rounded-md border p-3 text-sm">Copy this now; it isn't shown again.<code className="mt-1 block break-all">{newKey}</code></p>}
          <ul className="divide-y text-sm">{data.keys.map((k) => (
            <li key={k.id} className="flex items-center justify-between gap-3 py-2">
              <span>{k.name} <span className="text-xs text-muted-foreground">ends {k.ending} · {k.lastUsedAt ? `used ${shortDate(k.lastUsedAt)}` : "never used"}</span></span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm(`Delete the key "${k.name}"? Tools using it stop working.`) && void run(async () => { await adminApi("DELETE", `/api/api-keys/${k.id}`); await load(); })}>Delete</Button>
            </li>
          ))}</ul>
        </Section>
      </div>
    </div>
  );
}

// ---- Listing rules ------------------------------------------------------------------------

const RULE_KINDS = [
  { value: "market", label: "Follow other sellers" },
  { value: "roi", label: "Return on what I paid" },
  { value: "margin", label: "Profit margin" },
  { value: "fixed", label: "Fixed price" },
] as const;

function RuleEditor({ rule, onChange }: { rule: PricingRule; onChange: (r: PricingRule) => void }) {
  return (
    <div className="space-y-2">
      <div className="grid gap-3 sm:grid-cols-2">
        <Choice label="Price by" value={rule.kind} options={RULE_KINDS} onChange={(kind) =>
          onChange(kind === "market" ? { kind, reference: "lowest", direction: "match", amount: 0, unit: "$" } : kind === "roi" ? { kind, percent: 100 } : kind === "margin" ? { kind, percent: 30 } : { kind, price: 9.99 })} />
        {rule.kind === "market" && <Choice label="Compare with" value={rule.reference} options={PRICE_REFERENCES} onChange={(reference) => onChange({ ...rule, reference })} />}
        {rule.kind === "market" && <Choice label="Then" value={rule.direction} options={[{ value: "match", label: "Match it" }, { value: "above", label: "Go above it" }, { value: "below", label: "Go below it" }]} onChange={(direction) => onChange({ ...rule, direction })} />}
        {rule.kind === "market" && rule.direction !== "match" && (
          <div className="grid grid-cols-2 gap-2">
            <NumberField label="By" value={rule.amount} onSave={(n) => onChange({ ...rule, amount: Math.max(0, n ?? 0) })} />
            <Choice label="In" value={rule.unit} options={[{ value: "$", label: "dollars" }, { value: "%", label: "percent" }]} onChange={(unit) => onChange({ ...rule, unit })} />
          </div>
        )}
        {(rule.kind === "roi" || rule.kind === "margin") && <NumberField label="Percent" value={rule.percent} onSave={(n) => onChange({ ...rule, percent: Math.max(0, n ?? 0) })} />}
        {rule.kind === "fixed" && <NumberField label="Price ($)" value={rule.price} onSave={(n) => n && onChange({ ...rule, price: n })} />}
      </div>
      <p className="text-xs text-muted-foreground">{describeRule(rule)}{rule.kind === "market" ? ", shipping included" : ", after fees and postage"}.</p>
    </div>
  );
}

function Listing() {
  const { basics, reloadBasics } = useAdmin();
  const { busy, run } = useAction();
  const [p, setP] = useState<ListingPrefs>(basics.prefs);
  const set = (patch: Partial<ListingPrefs>) => setP({ ...p, ...patch });
  const setAlert = (i: number, patch: Partial<RankAlert>) => set({ rankAlerts: p.rankAlerts.map((a, n) => (n === i ? { ...a, ...patch } : a)) });
  const dirty = JSON.stringify(p) !== JSON.stringify(basics.prefs);
  return (
    <div className="space-y-6">
      <Section title="Price for new books" about="Sets the Amazon price when a book is scanned into a batch. You can still change each one.">
        <RuleEditor rule={p.pricingRule} onChange={(pricingRule) => set({ pricingRule })} />
        <Check label="Use a second rule when the first has nothing to go on" checked={p.backupRule !== null} onChange={(on) => set({ backupRule: on ? { kind: "market", reference: "buy_box", direction: "match", amount: 0, unit: "$" } : null })} />
        {p.backupRule && <RuleEditor rule={p.backupRule} onChange={(backupRule) => set({ backupRule })} />}
        <div className="grid gap-3 sm:grid-cols-3">
          <NumberField label="If neither works, price at ($)" hint="Blank leaves it for you to fill in" value={p.fallbackPrice} onSave={(fallbackPrice) => set({ fallbackPrice })} />
          <NumberField label="Never below ($)" value={p.minPrice} onSave={(minPrice) => set({ minPrice })} />
          <NumberField label="Never above ($)" value={p.maxPrice} onSave={(maxPrice) => set({ maxPrice })} />
        </div>
      </Section>
      <Section title="While scanning">
        <Check label="Every book needs a buy cost before it can be listed" checked={p.requireBuyCost} onChange={(requireBuyCost) => set({ requireBuyCost })} />
        <Check label="Send books Amazon restricts to eBay instead" checked={p.restrictedToEbay} onChange={(restrictedToEbay) => set({ restrictedToEbay })} />
        <Check label="Use the same SKU when restocking a book in FBA" hint="Same ISBN and condition as one already sent in." checked={p.reuseFbaSku} onChange={(reuseFbaSku) => set({ reuseFbaSku })} />
        <Check label="Also list FBA books on eBay" checked={p.autoCrosslistFba} onChange={(autoCrosslistFba) => set({ autoCrosslistFba })} />
        <Check label="Have Amazon ship those eBay sales by itself" hint="Amazon charges its Multi-Channel Fulfillment fee on each one. Off: you press a button on the Orders page." checked={p.autoFulfilFromFba} onChange={(autoFulfilFromFba) => set({ autoFulfilFromFba })} />
        <Check label="Leave sentences about Amazon, Prime or FBA out of eBay and AbeBooks notes" checked={p.cleanEbayNotes} onChange={(cleanEbayNotes) => set({ cleanEbayNotes })} />
        <fieldset className="space-y-2">
          <legend className="text-sm">Open in a new tab on every scan (allow pop-ups for this site)</legend>
          {([["amazon", "Amazon offers"], ["keepa", "Keepa"], ["ebay_sold", "eBay sold listings"]] as const).map(([v, label]) => (
            <Check key={v} label={label} checked={p.openResearch.includes(v)} onChange={(on) => set({ openResearch: on ? [...p.openResearch, v] : p.openResearch.filter((x) => x !== v) })} />
          ))}
        </fieldset>
      </Section>
      <Section title="Sales rank alerts" about="Shown on each scan. A book gets the first label its rank fits under.">
        {p.rankAlerts.map((a, i) => (
          <div key={i} className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[1fr_1fr_8rem_auto_auto]">
            <NumberField label="Rank up to" value={a.maxRank} onSave={(n) => n && setAlert(i, { maxRank: Math.max(1, Math.round(n)) })} />
            <TextField label="Label" maxLength={30} value={a.label} onChange={(label) => setAlert(i, { label })} />
            <Choice label="Color" value={a.tone} options={[{ value: "good", label: "Green" }, { value: "ok", label: "Gray" }, { value: "bad", label: "Red" }]} onChange={(tone) => setAlert(i, { tone })} />
            <div className="pb-2"><Check label="Sound" checked={a.sound} onChange={(sound) => setAlert(i, { sound })} /></div>
            <Button variant="ghost" size="sm" onClick={() => set({ rankAlerts: p.rankAlerts.filter((_, n) => n !== i) })}>Remove</Button>
          </div>
        ))}
        {p.rankAlerts.length < 6 && <Button size="sm" variant="outline" onClick={() => set({ rankAlerts: [...p.rankAlerts, { maxRank: 500_000, label: "New alert", tone: "ok", sound: false }] })}>Add an alert</Button>}
      </Section>
      <Section title="FBA costs" about="Used to work out profit on books you send to Amazon.">
        <div className="grid gap-3 sm:grid-cols-3">
          <NumberField label="Amazon's fulfillment fee ($)" hint="Until Amazon's own figure for the book comes back" value={p.fbaFeeEstimate} onSave={(n) => set({ fbaFeeEstimate: n ?? 0 })} />
          <NumberField label="Shipping to Amazon per pound ($)" value={p.inboundPerPound} onSave={(n) => set({ inboundPerPound: n ?? 0 })} />
          <NumberField label="Average book weight (lb)" value={p.bookWeightLb} onSave={(n) => n && set({ bookWeightLb: n })} />
        </div>
      </Section>
      <Button disabled={busy || !dirty} data-testid="button-save-prefs" onClick={() => void run(async () => { await adminApi("PUT", "/api/selling/prefs", p); await reloadBasics(); }, "Saved")}>Save listing rules</Button>
    </div>
  );
}

function Phrases() {
  const { basics, reloadBasics } = useAdmin();
  const { busy, run } = useAction();
  const [rows, setRows] = useState(basics.phrases.map(({ section, text }) => ({ section, text })));
  const set = (i: number, patch: Partial<(typeof rows)[number]>) => setRows(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  return (
    <Section title="Condition note phrases" about="Buttons for building a condition note while listing.">
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-[7rem_1fr_auto] gap-2">
          <Input aria-label="Section" value={r.section} onChange={(e) => set(i, { section: e.target.value })} />
          <Input aria-label="Phrase" value={r.text} onChange={(e) => set(i, { text: e.target.value })} />
          <Button variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, n) => n !== i))}>Remove</Button>
        </div>
      ))}
      <div className="flex gap-2">
        <Button variant="outline" onClick={() => setRows([...rows, { section: rows.at(-1)?.section ?? "Overall", text: "" }])}>Add a phrase</Button>
        <Button disabled={busy} onClick={() => void run(async () => { await adminApi("PUT", "/api/note-phrases", { phrases: rows }); await reloadBasics(); }, "Saved")}>Save phrases</Button>
      </div>
    </Section>
  );
}

// ---- Scouting --------------------------------------------------------------------------------

function Scouting() {
  const { busy, run } = useAction();
  const [rows, setRows] = useState<ScoutTrigger[] | null>(null);
  useEffect(() => { void run(async () => setRows(await adminApi("GET", "/api/scout/triggers"))); }, [run]);
  if (!rows) return <Empty>Loading…</Empty>;
  const set = (i: number, patch: Partial<ScoutTrigger>) => setRows(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  return (
    <Section title="When to buy a book" about="A scan says buy when a book passes any one of these. Leave a box blank to ignore it.">
      {rows.map((t, i) => (
        <div key={t.id} className="space-y-3 rounded-md border p-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <TextField label="Name" value={t.name} maxLength={40} onChange={(name) => set(i, { name })} />
            <Choice label="Selling by" value={t.fulfillment} options={[{ value: "mf", label: "Amazon, shipped by you" }, { value: "fba", label: "FBA" }, { value: "ebay", label: "eBay" }]} onChange={(fulfillment) => set(i, { fulfillment })} />
            <NumberField label="Profit at least ($)" value={t.minProfit} onSave={(n) => set(i, { minProfit: n ?? 0 })} />
            <NumberField label="Sales rank up to" value={t.maxRank} onSave={(n) => set(i, { maxRank: n === null ? null : Math.max(1, Math.round(n)) })} />
            <NumberField label="Return at least (%)" value={t.minRoi} onSave={(minRoi) => set(i, { minRoi })} />
            <NumberField label="Costs me up to ($)" value={t.maxBuyCost} onSave={(maxBuyCost) => set(i, { maxBuyCost })} />
            <NumberField label="Used offers up to" value={t.maxUsedOffers} onSave={(n) => set(i, { maxUsedOffers: n === null ? null : Math.max(0, Math.round(n)) })} />
          </div>
          <Button variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, n) => n !== i))}>Remove</Button>
        </div>
      ))}
      <div className="flex gap-2">
        <Button variant="outline" onClick={() => setRows([...rows, { id: `t${Date.now()}`, name: "New rule", fulfillment: "mf", maxRank: 1_000_000, minProfit: 5, minRoi: null, maxBuyCost: null, maxUsedOffers: null }])}>Add a rule</Button>
        <Button disabled={busy} onClick={() => void run(() => adminApi("PUT", "/api/scout/triggers", { triggers: rows }), "Saved")}>Save</Button>
      </div>
    </Section>
  );
}

// ---- FBA --------------------------------------------------------------------------------------

const BLANK_ADDRESS: ShipFrom = { name: "", companyName: "", addressLine1: "", addressLine2: "", city: "", stateOrProvinceCode: "", postalCode: "", countryCode: "US", phoneNumber: "", email: "" };
const ADDRESS_FIELDS: [keyof ShipFrom, string][] = [
  ["name", "Contact name"], ["companyName", "Company (optional)"], ["addressLine1", "Street address"], ["addressLine2", "Unit (optional)"],
  ["city", "City"], ["stateOrProvinceCode", "State"], ["postalCode", "ZIP code"], ["phoneNumber", "Phone"], ["email", "Email (optional)"],
];

function Shipments() {
  const { busy, run } = useAction();
  const [s, setS] = useState<FbaSettings | null>(null);
  useEffect(() => { void run(async () => setS({ ...DEFAULT_FBA_SETTINGS, ...(await adminApi("GET", "/api/fba/settings")) })); }, [run]);
  if (!s) return <Empty>Loading…</Empty>;
  const setAddress = (i: number, patch: Partial<ShipFrom>) => setS({ ...s, addresses: s.addresses.map((a, n) => (n === i ? { ...a, ...patch } : a)) });
  return (
    <div className="space-y-6">
      <Section title="Where you ship from">
        {s.addresses.map((a, i) => (
          <div key={i} className="space-y-3 rounded-md border p-3">
            <div className="grid gap-3 sm:grid-cols-3">
              {ADDRESS_FIELDS.map(([k, label]) => <TextField key={k} label={label} value={a[k]} onChange={(v) => setAddress(i, { [k]: v })} />)}
            </div>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-sm"><input type="radio" name="default-address" checked={s.defaultAddress === i} onChange={() => setS({ ...s, defaultAddress: i })} /> Ship from here</label>
              <Button variant="ghost" size="sm" onClick={() => setS({ ...s, addresses: s.addresses.filter((_, n) => n !== i), defaultAddress: 0 })}>Remove</Button>
            </div>
          </div>
        ))}
        <Button size="sm" variant="outline" onClick={() => setS({ ...s, addresses: [...s.addresses, BLANK_ADDRESS] })}>Add an address</Button>
      </Section>
      <Section title="Boxes and labels">
        <div className="grid grid-cols-3 gap-3">
          {(["length", "width", "height"] as const).map((k) => <NumberField key={k} label={`Usual box ${k} (in)`} value={s.box[k]} onSave={(n) => n && setS({ ...s, box: { ...s.box, [k]: n } })} />)}
        </div>
        <Choice label="Telling Amazon what's in each box" value={s.boxContents} options={[{ value: "BOX_CONTENT_PROVIDED", label: "Send it from the app" }, { value: "BARCODE_2D", label: "2D barcodes on the boxes" }]} onChange={(boxContents) => setS({ ...s, boxContents })} />
        <Choice label="Box label paper" value={s.labelPage} options={[{ value: "PackageLabel_Thermal", label: "4 x 6 thermal" }, { value: "PackageLabel_Letter_2", label: "Letter, 2 a page" }, { value: "PackageLabel_Letter_6", label: "Letter, 6 a page" }, { value: "PackageLabel_Plain_Paper", label: "Plain paper, 1 a page" }]} onChange={(labelPage) => setS({ ...s, labelPage })} />
        <Check label="Print each book's Amazon label while packing" checked={s.printFnskuWhilePacking} onChange={(printFnskuWhilePacking) => setS({ ...s, printFnskuWhilePacking })} />
      </Section>
      <Button disabled={busy} data-testid="button-save-fba" onClick={() => void run(() => adminApi("PUT", "/api/fba/settings", s), "Saved")}>Save FBA settings</Button>
    </div>
  );
}

export default function Settings() {
  const { basics } = useAdmin();
  return (
    <AdminPageFrame title="Settings" about="SKU pattern, fees and the label printer are on the Scanner page, under Settings.">
      {!basics.abebooks && <p className="text-sm text-muted-foreground">AbeBooks isn't connected. Add ABEBOOKS_USERNAME and ABEBOOKS_API_KEY to the server to list there.</p>}
      <Tabs defaultValue="team">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="team">Team</TabsTrigger><TabsTrigger value="listing">Listing rules</TabsTrigger><TabsTrigger value="phrases">Condition notes</TabsTrigger><TabsTrigger value="scouting">Scouting</TabsTrigger><TabsTrigger value="fba">FBA shipments</TabsTrigger>
        </TabsList>
        <TabsContent value="team"><Team /></TabsContent>
        <TabsContent value="listing"><Listing /></TabsContent>
        <TabsContent value="phrases"><Phrases /></TabsContent>
        <TabsContent value="scouting"><Scouting /></TabsContent>
        <TabsContent value="fba"><Shipments /></TabsContent>
      </Tabs>
    </AdminPageFrame>
  );
}
