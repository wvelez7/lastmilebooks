import { useState } from "react";
import { CONDITION_LABELS, CONDITION_ORDER } from "@shared/repricer";
import type { RepricerTemplate, RepricerTemplateInput } from "@shared/selling";
import { Check, Choice, NumberField, TextField } from "@/components/AdminUi";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { adminApi, money, useAction } from "@/lib/admin";

// Rules for some of your books only: FBA stock, old stock, one condition, or
// certain hours. Books no template fits follow the main rules.

export interface TemplateReport {
  name: string;
  books: number;
  withBuyBox: number;
  atFloor: number;
  changes30Days: number;
  averagePrice: number | null;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const BLANK: RepricerTemplateInput = {
  name: "", enabled: true, channel: "fba", conditions: [], skuContains: "", minAgeDays: 0, maxAgeDays: null,
  compareWith: "lowest_fba", direction: "match", amount: 0, unit: "$", floor: "none", floorValue: 0, minPrice: null, maxPrice: null,
  days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24,
};
const hour = (h: number) => (h === 0 || h === 24 ? "midnight" : h === 12 ? "noon" : `${h % 12} ${h < 12 ? "AM" : "PM"}`);

function Editor({ start, onSave, onCancel }: { start: RepricerTemplateInput; onSave: (t: RepricerTemplateInput) => void; onCancel: () => void }) {
  const [t, setT] = useState(start);
  const set = (patch: Partial<RepricerTemplateInput>) => setT({ ...t, ...patch });
  return (
    <form className="space-y-4 rounded-md border p-3" onSubmit={(e) => { e.preventDefault(); onSave(t); }}>
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField label="Name" value={t.name} maxLength={60} onChange={(name) => set({ name })} data-testid="input-template-name" />
        <Choice label="Books" value={t.channel} options={[{ value: "fba", label: "FBA" }, { value: "mf", label: "Shipped by you" }]} onChange={(channel) => set({ channel })} />
        <TextField label="SKU contains (optional)" value={t.skuContains} onChange={(skuContains) => set({ skuContains })} />
        <NumberField label="Listed at least (days)" value={t.minAgeDays} onSave={(n) => set({ minAgeDays: Math.max(0, Math.round(n ?? 0)) })} />
        <NumberField label="Listed at most (days)" value={t.maxAgeDays} onSave={(n) => set({ maxAgeDays: n === null ? null : Math.max(0, Math.round(n)) })} />
      </div>
      <fieldset className="flex flex-wrap gap-x-4 gap-y-2">
        <legend className="mb-1 text-xs text-muted-foreground">Conditions (none ticked = all)</legend>
        {CONDITION_ORDER.map((c) => <Check key={c} label={CONDITION_LABELS[c]} checked={t.conditions.includes(c)} onChange={(on) => set({ conditions: on ? [...t.conditions, c] : t.conditions.filter((x) => x !== c) })} />)}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-4">
        <Choice label="Compare with" value={t.compareWith} options={[{ value: "lowest", label: "Lowest offer" }, { value: "lowest_fba", label: "Lowest FBA offer" }, { value: "lowest_mf", label: "Lowest seller-shipped" }, { value: "buy_box", label: "Buy Box" }]} onChange={(compareWith) => set({ compareWith })} />
        <Choice label="Then" value={t.direction} options={[{ value: "match", label: "Match it" }, { value: "above", label: "Go above it" }, { value: "below", label: "Go below it" }]} onChange={(direction) => set({ direction })} />
        {t.direction !== "match" && <NumberField label="By" value={t.amount} onSave={(n) => set({ amount: Math.max(0, n ?? 0) })} />}
        {t.direction !== "match" && <Choice label="In" value={t.unit} options={[{ value: "$", label: "dollars" }, { value: "%", label: "percent" }]} onChange={(unit) => set({ unit })} />}
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        <Choice label="Never sell under" value={t.floor} options={[{ value: "none", label: "No extra limit" }, { value: "profit", label: "A profit in dollars" }, { value: "roi", label: "A return on cost" }, { value: "margin", label: "A profit margin" }]} onChange={(floor) => set({ floor })} hint={t.floor === "none" ? undefined : "Skips books with no buy cost"} />
        {t.floor !== "none" && <NumberField label={t.floor === "profit" ? "Profit ($)" : "Percent"} value={t.floorValue} onSave={(n) => set({ floorValue: Math.max(0, n ?? 0) })} />}
        <NumberField label="Min price ($)" hint="Blank uses the usual min" value={t.minPrice} onSave={(minPrice) => set({ minPrice })} />
        <NumberField label="Max price ($)" hint="Blank uses the usual max" value={t.maxPrice} onSave={(maxPrice) => set({ maxPrice })} />
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-xs text-muted-foreground">When it runs (Pacific time)</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">{DAYS.map((d, i) => <Check key={d} label={d} checked={t.days.includes(i)} onChange={(on) => set({ days: on ? [...t.days, i] : t.days.filter((x) => x !== i) })} />)}</div>
        <div className="grid max-w-sm grid-cols-2 gap-3">
          <Choice label="From" value={String(t.startHour)} options={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: hour(h) }))} onChange={(v) => set({ startHour: Number(v) })} />
          <Choice label="To" value={String(t.endHour)} options={Array.from({ length: 24 }, (_, h) => ({ value: String(h + 1), label: hour(h + 1) }))} onChange={(v) => set({ endHour: Number(v) })} />
        </div>
      </fieldset>
      <div className="flex gap-2"><Button type="submit" disabled={!t.name.trim()} data-testid="button-save-template">Save template</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
    </form>
  );
}

export default function RepricerTemplates({ templates, report, onChanged }: { templates: RepricerTemplate[]; report: TemplateReport[]; onChanged: () => Promise<void> }) {
  const { busy, run } = useAction();
  const [editing, setEditing] = useState<number | null>(null); // place in the list; its length = a new one
  const save = async (next: RepricerTemplateInput[]) => {
    if (await run(async () => { await adminApi("PUT", "/api/repricer/templates", { templates: next }); await onChanged(); }, "Templates saved")) setEditing(null);
  };
  const move = (i: number, by: number) => { const next = [...templates]; [next[i], next[i + by]] = [next[i + by], next[i]]; void save(next); };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">Templates</CardTitle>
        <p className="text-sm text-muted-foreground">Different rules for some of your books, like FBA or old stock. Each book uses the first template it fits; the rest follow the rules below. FBA books are only repriced by an FBA template.</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {templates.map((t, i) => {
          if (editing === i) return <Editor key={t.id} start={t} onSave={(n) => void save(templates.map((x, k) => (k === i ? n : x)))} onCancel={() => setEditing(null)} />;
          const r = report.find((x) => x.name === t.name);
          return (
            <div key={t.id} className="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm">
              <input type="checkbox" aria-label={`Use ${t.name}`} checked={t.enabled} disabled={busy} onChange={(e) => void save(templates.map((x, k) => (k === i ? { ...x, enabled: e.target.checked } : x)))} />
              <div className="min-w-0 flex-1 basis-64">
                <div className="font-medium">{t.name}</div>
                <div className="text-xs text-muted-foreground">
                  {r && r.books > 0 ? `${r.books} books, ${r.withBuyBox} with the Buy Box, ${r.atFloor} at the floor, average ${money(r.averagePrice)}, ${r.changes30Days} price changes in 30 days` : "No books yet. Fills in after the next check."}
                </div>
              </div>
              <Button size="sm" variant="ghost" aria-label={`Move ${t.name} up`} disabled={busy || i === 0} onClick={() => move(i, -1)}>↑</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(i)}>Change</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm(`Delete "${t.name}"?`) && void save(templates.filter((_, k) => k !== i))}>Delete</Button>
            </div>
          );
        })}
        {editing === templates.length ? <Editor start={BLANK} onSave={(n) => void save([...templates, n])} onCancel={() => setEditing(null)} /> : (
          <Button size="sm" variant="outline" onClick={() => setEditing(templates.length)} data-testid="button-add-template">Add a template</Button>
        )}
      </CardContent>
    </Card>
  );
}
