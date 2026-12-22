import { useCallback, useEffect, useMemo, useState } from "react";
import { profitStatement, summarizeProfit } from "@shared/profitReport";
import type { AccountCharge, OtherSale, ProfitRow, ProfitSettings, StatementColumn, StatementPeriod } from "@shared/profitReport";
import { EXPENSE_CATEGORIES, expenseDates } from "@shared/selling";
import type { Expense, ExpenseInput, RefundLead, SkuCost, Supplier } from "@shared/selling";
import { AdminPageFrame, Choice, Empty, NumberBox, NumberField, selectClass, Stat, TextField } from "@/components/AdminUi";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminApi, downloadCsv, money, shortDate, today, useAction, useAdmin } from "@/lib/admin";

// What books cost, what running the business costs, and the profit and loss
// statement that comes out of it.

interface MoneyData {
  rows: ProfitRow[];
  charges: AccountCharge[];
  settings: ProfitSettings;
  suppliesPerOrder: number | null;
  skuCosts: Record<string, number>;
  costs: SkuCost[];
  suppliers: Supplier[];
  expenses: Expense[];
  otherSales: OtherSale[];
}
type TabProps = { data: MoneyData; reload: () => Promise<void> };

const th = "py-2 pr-3 text-left font-medium";

// ---- Statement -----------------------------------------------------------------------

function Statement({ data }: TabProps) {
  const thisYear = new Date().getFullYear();
  const first = [...data.rows.map((r) => r.date), ...data.expenses.map((e) => e.date), ...data.otherSales.map((o) => o.date)].reduce((a, d) => (d && d < a ? d : a), today());
  const years = Array.from({ length: thisYear - Math.min(thisYear, Number(first.slice(0, 4))) + 1 }, (_, i) => String(thisYear - i));
  const [year, setYear] = useState(String(thisYear));
  const [period, setPeriod] = useState<StatementPeriod>("quarter");
  const input = useMemo(() => ({ ...data, suppliesPerOrder: data.settings.suppliesPerOrder ?? data.suppliesPerOrder ?? 0 }), [data]);
  const columns = useMemo(() => {
    const parts = profitStatement(input, Number(year), period);
    return period === "year" ? parts : [...parts, ...profitStatement(input, Number(year), "year").map((c) => ({ ...c, label: "Total" }))];
  }, [input, year, period]);
  const categories = EXPENSE_CATEGORIES.filter((c) => columns.some((col) => col.expenses[c]));
  const lines: { label: string; get: (c: StatementColumn) => number; bold?: boolean; minus?: boolean }[] = [
    { label: "Amazon and eBay sales", get: (c) => c.sales },
    { label: "AbeBooks and Whatnot sales", get: (c) => c.otherSales },
    { label: "Refunds", get: (c) => c.refunds, minus: true },
    { label: "Cost of books sold", get: (c) => c.bookCost, minus: true },
    { label: "Gross profit", get: (c) => c.grossProfit, bold: true },
    { label: "Marketplace fees", get: (c) => c.fees, minus: true },
    { label: "Postage", get: (c) => c.postage, minus: true },
    { label: "Shipping supplies used", get: (c) => c.supplies, minus: true },
    { label: "Other marketplace charges", get: (c) => c.otherCharges, minus: true },
    ...categories.map((cat) => ({ label: cat, get: (c: StatementColumn) => c.expenses[cat] ?? 0, minus: true })),
    { label: "Net profit", get: (c) => c.net, bold: true },
  ];
  const value = (l: (typeof lines)[number], c: StatementColumn) => (l.minus ? -l.get(c) || 0 : l.get(c));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Choice label="Year" value={year} onChange={setYear} options={years.map((y) => ({ value: y, label: y }))} />
        <Choice label="Columns" value={period} onChange={setPeriod} options={[{ value: "month", label: "Monthly" }, { value: "quarter", label: "Quarterly" }, { value: "year", label: "Whole year" }]} />
        <Button variant="outline" onClick={() => downloadCsv(`profit-and-loss-${year}.csv`, [["", ...columns.map((c) => c.label)], ...lines.map((l) => [l.label, ...columns.map((c) => value(l, c))])])}>Download CSV</Button>
      </div>
      <div className="overflow-x-auto rounded-lg border bg-background px-4">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-muted-foreground"><th className={th}></th>{columns.map((c) => <th key={c.label} className="py-2 pl-4 text-right font-medium">{c.label}</th>)}</tr></thead>
          <tbody>{lines.map((l) => (
            <tr key={l.label} className={l.bold ? "border-y font-semibold" : ""}>
              <td className="whitespace-nowrap py-1.5 pr-3">{l.label}</td>
              {columns.map((c) => { const v = value(l, c); return <td key={c.label} className={`py-1.5 pl-4 text-right tabular-nums ${l.bold && v < 0 ? "text-destructive" : ""}`}>{money(v)}</td>; })}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Books with no buy cost use your average of {money(data.settings.bookCost)}. AbeBooks and Whatnot don't send their fees or your postage here, so add those as expenses. If you enter supplies you buy as expenses, set supplies per order to $0 on the Profit page, or they count twice.
      </p>
    </div>
  );
}

// ---- Expenses ---------------------------------------------------------------------------

const BLANK: ExpenseInput = { date: today(), category: "Software", description: "", amount: 0, repeats: "no", until: null };

function Expenses({ data, reload }: TabProps) {
  const { busy, run } = useAction();
  const [form, setForm] = useState<ExpenseInput>(BLANK);
  const [editing, setEditing] = useState<number | null>(null);
  const year = today().slice(0, 4);
  const spent = data.expenses.reduce((n, e) => n + e.amount * expenseDates(e, `${year}-01-01`, today()).length, 0);
  const clear = () => { setForm({ ...BLANK, category: form.category, date: form.date }); setEditing(null); };
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[20rem_1fr]">
      <Card><CardHeader><CardTitle className="text-lg">{editing === null ? "Add an expense" : "Change expense"}</CardTitle></CardHeader><CardContent>
        <form className="space-y-3" onSubmit={(e) => {
          e.preventDefault();
          void run(async () => { await adminApi(editing === null ? "POST" : "PUT", `/api/money/expenses${editing === null ? "" : `/${editing}`}`, form); await reload(); clear(); });
        }}>
          <NumberField label="Amount ($)" value={form.amount || null} onSave={(n) => setForm({ ...form, amount: n ?? 0 })} data-testid="input-expense-amount" />
          <Choice label="Category" value={form.category} onChange={(category) => setForm({ ...form, category })} options={EXPENSE_CATEGORIES.map((c) => ({ value: c, label: c }))} />
          <TextField label="What for" value={form.description} maxLength={200} onChange={(description) => setForm({ ...form, description })} />
          <TextField label="Date" type="date" value={form.date} onChange={(date) => setForm({ ...form, date })} />
          <Choice label="Repeats" value={form.repeats} onChange={(repeats) => setForm({ ...form, repeats, until: repeats === "no" ? null : form.until })} options={[{ value: "no", label: "Just once" }, { value: "monthly", label: "Every month" }]} />
          {form.repeats === "monthly" && <TextField label="Until (blank = keeps going)" type="date" value={form.until ?? ""} onChange={(v) => setForm({ ...form, until: v || null })} />}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>{editing === null ? "Add" : "Save"}</Button>
            {editing !== null && <Button type="button" variant="ghost" onClick={clear}>Cancel</Button>}
          </div>
        </form>
      </CardContent></Card>
      <div className="space-y-3">
        <Stat label={`Spent so far in ${year}`} value={money(spent)} />
        <div className="rounded-lg border bg-background px-4">
          {data.expenses.length === 0 ? <Empty>No expenses yet.</Empty> : <ul className="divide-y text-sm">{data.expenses.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1"><div className="font-medium">{e.description || e.category}</div>
                <div className="text-xs text-muted-foreground">{e.category} · {e.repeats === "monthly" ? `monthly from ${shortDate(e.date)}${e.until ? ` to ${shortDate(e.until)}` : ""}` : shortDate(e.date)}</div></div>
              <span className="tabular-nums">{money(e.amount)}</span>
              <Button size="sm" variant="ghost" onClick={() => { const { id, ...rest } = e; setForm(rest); setEditing(id); }}>Change</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm("Delete this expense?") && void run(async () => { await adminApi("DELETE", `/api/money/expenses/${e.id}`); await reload(); })}>Delete</Button>
            </li>
          ))}</ul>}
        </div>
      </div>
    </div>
  );
}

// ---- Book costs --------------------------------------------------------------------------------

function Costs({ data, reload }: TabProps) {
  const { busy, run } = useAction();
  const [search, setSearch] = useState("");
  const [missing, setMissing] = useState(false);
  const [paste, setPaste] = useState("");
  const [skipped, setSkipped] = useState<string[]>([]);
  const q = search.trim().toLowerCase();
  // SKUs that sold but were listed before costs were kept have no line of their own yet.
  const all = useMemo(() => {
    const known = new Set(data.costs.map((c) => c.sku));
    const sold = new Map(data.rows.filter((r) => r.kind === "sale" && r.sku && !known.has(r.sku)).map((r) => [r.sku, r.title]));
    return [...data.costs.map((c) => ({ sku: c.sku, title: c.title, cost: c })), ...Array.from(sold, ([sku, title]) => ({ sku, title, cost: null as SkuCost | null }))];
  }, [data]);
  const shown = all.filter((r) => (!q || `${r.title} ${r.sku}`.toLowerCase().includes(q)) && (!missing || (r.cost?.buyCost ?? null) === null));
  const save = (sku: string, title: string, patch: Partial<SkuCost>) => void run(async () => { await adminApi("PUT", `/api/money/costs/${encodeURIComponent(sku)}`, { title, ...patch }); await reload(); });
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <Input className="w-full sm:w-72" placeholder="Search title or SKU" aria-label="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={missing} onChange={(e) => setMissing(e.target.checked)} /> Only books with no cost</label>
        <Button variant="outline" onClick={() => downloadCsv("book-costs.csv", [["SKU", "Buy cost", "Title", "Supplier", "Bought"], ...shown.map((r) => [r.sku, r.cost?.buyCost ?? null, r.title, data.suppliers.find((s) => s.id === r.cost?.supplierId)?.name ?? "", r.cost?.purchasedAt ?? ""])])}>Download CSV</Button>
      </div>
      <div className="overflow-x-auto rounded-lg border bg-background px-4">
        {shown.length === 0 ? <Empty>No books here. Costs are kept as you list books.</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b text-muted-foreground"><th className={th}>Book</th><th className={th}>Buy cost</th><th className={th}>Supplier</th><th className={th}>Bought</th><th className={th}>Expires</th></tr></thead>
            <tbody>{shown.slice(0, 200).map((r) => (
              <tr key={r.sku} className="border-b align-top last:border-0">
                <td className="py-2 pr-3"><span className="line-clamp-1">{r.title || r.sku}</span><span className="text-xs text-muted-foreground">{r.sku}{r.cost?.listedBy ? ` · listed by ${r.cost.listedBy}` : ""}</span></td>
                <td className="py-2 pr-3"><NumberBox aria-label={`Buy cost of ${r.sku}`} className="h-8 w-24" value={r.cost?.buyCost ?? null} onSave={(buyCost) => save(r.sku, r.title, { buyCost })} /></td>
                <td className="py-2 pr-3"><select aria-label={`Supplier of ${r.sku}`} className={`${selectClass} h-8 w-36`} value={r.cost?.supplierId ?? ""} onChange={(e) => save(r.sku, r.title, { supplierId: e.target.value ? Number(e.target.value) : null })}><option value="">—</option>{data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></td>
                {(["purchasedAt", "expiresAt"] as const).map((k) => <td key={k} className="py-2 pr-3"><Input aria-label={`${k === "purchasedAt" ? "Date bought" : "Expiry date"} of ${r.sku}`} type="date" className="h-8 w-36" value={r.cost?.[k] ?? ""} onChange={(e) => save(r.sku, r.title, { [k]: e.target.value || null })} /></td>)}
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>
      {shown.length > 200 && <p className="text-xs text-muted-foreground">Showing 200 of {shown.length}. Search to find a book.</p>}
      <Card><CardHeader><CardTitle className="text-lg">Paste costs from a spreadsheet</CardTitle></CardHeader><CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">One book a line: SKU, then cost.</p>
        <textarea rows={5} aria-label="SKU and cost lines" className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm" placeholder={"32-261109-G-01, 1.50"} value={paste} onChange={(e) => setPaste(e.target.value)} />
        <Button disabled={busy || !paste.trim()} onClick={() => void run(async () => { const r = await adminApi("POST", "/api/money/costs/import", { text: paste }); setSkipped(r.skipped); setPaste(""); await reload(); }, "Costs saved")}>Save costs</Button>
        {skipped.length > 0 && <p className="text-sm text-destructive">Left out {skipped.length} lines with no SKU or cost: {skipped.slice(0, 5).join(" | ")}</p>}
      </CardContent></Card>
    </div>
  );
}

// ---- Suppliers ------------------------------------------------------------------------------------

function Suppliers({ data, reload }: TabProps) {
  const { reloadBasics } = useAdmin();
  const { busy, run } = useAction();
  const [form, setForm] = useState({ name: "", code: "", notes: "" });
  const [editing, setEditing] = useState<number | null>(null);
  const results = useMemo(() => {
    const costOf = new Map(data.costs.map((c) => [c.sku, c]));
    const books = summarizeProfit(data.rows, data.charges, data.settings, data.settings.suppliesPerOrder ?? data.suppliesPerOrder ?? 0, "2000-01-01", today(), "all", data.skuCosts).books;
    return new Map(data.suppliers.map((s) => {
      const bought = data.costs.filter((c) => c.supplierId === s.id);
      const sold = books.filter((b) => costOf.get(b.sku)?.supplierId === s.id);
      const cost = sold.reduce((n, b) => n + (data.skuCosts[b.sku] ?? 0) * b.units, 0);
      const profit = sold.reduce((n, b) => n + b.profit, 0);
      return [s.id, { listed: bought.length, sold: sold.reduce((n, b) => n + b.units, 0), sales: sold.reduce((n, b) => n + b.sales, 0), profit, roi: cost > 0 ? `${Math.round((profit / cost) * 100)}%` : "—" }];
    }));
  }, [data]);
  const done = async () => { await Promise.all([reload(), reloadBasics()]); };
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[20rem_1fr]">
      <Card><CardHeader><CardTitle className="text-lg">{editing === null ? "Add a supplier" : "Change supplier"}</CardTitle></CardHeader><CardContent>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void run(async () => { await adminApi(editing === null ? "POST" : "PUT", `/api/money/suppliers${editing === null ? "" : `/${editing}`}`, form); await done(); setForm({ name: "", code: "", notes: "" }); setEditing(null); }); }}>
          <TextField label="Name" value={form.name} onChange={(name) => setForm({ ...form, name })} data-testid="input-supplier-name" />
          <TextField label="Short code for SKUs" value={form.code} maxLength={6} onChange={(code) => setForm({ ...form, code: code.toUpperCase() })} />
          <TextField label="Notes" value={form.notes} onChange={(notes) => setForm({ ...form, notes })} />
          <div className="flex gap-2"><Button type="submit" disabled={busy || !form.name.trim()}>{editing === null ? "Add" : "Save"}</Button>{editing !== null && <Button type="button" variant="ghost" onClick={() => { setEditing(null); setForm({ name: "", code: "", notes: "" }); }}>Cancel</Button>}</div>
        </form>
      </CardContent></Card>
      <div className="overflow-x-auto rounded-lg border bg-background px-4">
        {data.suppliers.length === 0 ? <Empty>No suppliers yet. Add the sales, stores and libraries you buy from to see which ones pay off.</Empty> : (
          <table className="w-full text-sm">
            <thead><tr className="border-b text-muted-foreground">{["Supplier", "SKUs", "Copies sold", "Sales", "Profit", "Return", ""].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
            <tbody className="tabular-nums">{data.suppliers.map((s) => { const r = results.get(s.id)!; return (
              <tr key={s.id} className="border-b last:border-0"><td className="py-2 pr-3"><span className="font-medium">{s.name}</span>{s.code && <span className="text-xs text-muted-foreground"> {s.code}</span>}{s.notes && <div className="text-xs text-muted-foreground">{s.notes}</div>}</td><td>{r.listed}</td><td>{r.sold}</td><td>{money(r.sales)}</td><td>{money(r.profit)}</td><td>{r.roi}</td>
                <td className="whitespace-nowrap text-right"><Button size="sm" variant="ghost" onClick={() => { setForm({ name: s.name, code: s.code, notes: s.notes }); setEditing(s.id); }}>Change</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => window.confirm(`Delete ${s.name}?`) && void run(async () => { await adminApi("DELETE", `/api/money/suppliers/${s.id}`); await done(); })}>Delete</Button></td></tr>
            ); })}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ---- Refund finder -----------------------------------------------------------------------------------

const KINDS = { lost: "Lost in the warehouse", damaged: "Damaged in the warehouse", not_returned: "Refunded, never returned" } as const;

function Refunds() {
  const { busy, run } = useAction();
  const [data, setData] = useState<{ job: { running: boolean; notes: string[]; checkedAt: string | null }; leads: RefundLead[] } | null>(null);
  const [status, setStatus] = useState<RefundLead["status"]>("open");
  const load = useCallback(async () => setData(await adminApi("GET", "/api/refunds")), []);
  useEffect(() => { void run(load); }, [run, load]);
  const running = data?.job.running ?? false;
  useEffect(() => { if (!running) return; const t = setInterval(() => void load().catch(() => {}), 5000); return () => clearInterval(t); }, [running, load]);
  if (!data) return <Empty>Loading…</Empty>;
  const leads = data.leads.filter((l) => l.status === status);
  const mark = (key: string, to: RefundLead["status"]) => void run(async () => { await adminApi("PUT", "/api/refunds/status", { key, status: to }); await load(); });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">FBA copies Amazon lost, damaged or refunded without paying you back, as far as its reports show. Check each one in Seller Central before you file a claim there.{data.job.checkedAt ? ` Last checked ${shortDate(data.job.checkedAt)}.` : ""}</p>
        <Button disabled={running} onClick={() => void run(async () => { await adminApi("POST", "/api/refunds/refresh"); await load(); })}>{running ? "Checking…" : "Check now"}</Button>
      </div>
      {data.job.notes.map((n) => <p key={n} className="text-sm text-destructive">{n}</p>)}
      <div className="flex flex-wrap items-end gap-3">
        <Choice label="Show" value={status} onChange={setStatus} options={[{ value: "open", label: "To look into" }, { value: "filed", label: "Claim filed" }, { value: "dismissed", label: "Dismissed" }]} />
        <Button variant="outline" disabled={!leads.length} onClick={() => downloadCsv("refund-leads.csv", [["What happened", "SKU", "Title", "Copies", "Since", "Estimate", "Evidence"], ...leads.map((l) => [KINDS[l.kind], l.sku, l.title, l.quantity, l.since, l.estimate, l.evidence])])}>Download CSV</Button>
      </div>
      <div className="rounded-lg border bg-background px-4">
        {leads.length === 0 ? <Empty>Nothing here.</Empty> : <ul className="divide-y text-sm">{leads.map((l) => (
          <li key={l.key} className="flex flex-wrap items-center gap-3 py-3">
            <div className="min-w-0 flex-1 basis-64"><div className="font-medium">{l.title}</div><div className="text-xs text-muted-foreground">{KINDS[l.kind]}, {shortDate(l.since)} · {l.sku}</div><div className="text-xs">{l.evidence}</div></div>
            <div className="text-right tabular-nums">{l.quantity} {l.quantity === 1 ? "copy" : "copies"}<div className="text-xs text-muted-foreground">{l.estimate === null ? "no buy cost" : `cost you ${money(l.estimate)}`}</div></div>
            {status === "open" ? <><Button size="sm" variant="outline" disabled={busy} onClick={() => mark(l.key, "filed")}>Claim filed</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => mark(l.key, "dismissed")}>Dismiss</Button></> : <Button size="sm" variant="ghost" disabled={busy} onClick={() => mark(l.key, "open")}>Move back</Button>}
          </li>
        ))}</ul>}
      </div>
    </div>
  );
}

export default function Money() {
  const { run } = useAction();
  const [data, setData] = useState<MoneyData | null>(null);
  const reload = useCallback(async () => setData(await adminApi("GET", "/api/money")), []);
  useEffect(() => { void run(reload); }, [run, reload]);
  return (
    <AdminPageFrame title="Costs and P&L">
      {!data ? <Empty>Loading…</Empty> : (
        <Tabs defaultValue="statement">
          <TabsList className="h-auto flex-wrap justify-start">
            <TabsTrigger value="statement">Profit and loss</TabsTrigger><TabsTrigger value="expenses">Expenses</TabsTrigger><TabsTrigger value="costs">Book costs</TabsTrigger><TabsTrigger value="suppliers">Suppliers</TabsTrigger><TabsTrigger value="refunds">Refund finder</TabsTrigger>
          </TabsList>
          <TabsContent value="statement"><Statement data={data} reload={reload} /></TabsContent>
          <TabsContent value="expenses"><Expenses data={data} reload={reload} /></TabsContent>
          <TabsContent value="costs"><Costs data={data} reload={reload} /></TabsContent>
          <TabsContent value="suppliers"><Suppliers data={data} reload={reload} /></TabsContent>
          <TabsContent value="refunds"><Refunds /></TabsContent>
        </Tabs>
      )}
    </AdminPageFrame>
  );
}
