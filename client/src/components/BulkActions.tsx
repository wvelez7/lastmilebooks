import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { planBulk, SIDE_NAMES } from "@shared/bulk";
import type { BulkAction, BulkBook, BulkJob, BulkKind, BulkSideName } from "@shared/bulk";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";

// Ticking books and changing them all at once: the checkboxes, the bar at the
// bottom of the screen, and the confirm step that shows every new price first.

type Api = (method: string, url: string, body?: unknown) => Promise<any>;

const money = (n: number) => `$${n.toFixed(2)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function useSelection() {
  const [keys, setKeys] = useState<Set<string>>(new Set());
  const set = useCallback((which: string[], on: boolean) => {
    setKeys((old) => {
      const next = new Set(old);
      for (const k of which) on ? next.add(k) : next.delete(k);
      return next;
    });
  }, []);
  const clear = useCallback(() => setKeys(new Set()), []);
  return { keys, set, clear };
}
type Selection = ReturnType<typeof useSelection>;

// The label makes the whole 44px square tappable on a phone.
export function SelectBox({ label, keys, selection }: { label: string; keys: string[]; selection: Selection }) {
  const count = keys.filter((k) => selection.keys.has(k)).length;
  const all = keys.length > 0 && count === keys.length;
  return (
    <label className="flex h-11 w-11 cursor-pointer items-center">
      <input
        type="checkbox"
        className="h-5 w-5 accent-primary"
        aria-label={label}
        checked={all}
        ref={(el) => {
          if (el) el.indeterminate = count > 0 && !all;
        }}
        onChange={() => selection.set(keys, !all)}
      />
    </label>
  );
}

// Selects everything the search and filter show, not only this page of it.
export function SelectRow({ selection, picked, shown }: { selection: Selection; picked: number; shown: string[] }) {
  const all = shown.length > 0 && shown.every((k) => selection.keys.has(k));
  return (
    <div className="sticky left-0 mb-1 flex flex-wrap items-center gap-2 text-sm">
      <Button size="sm" variant="outline" className="min-h-11" disabled={shown.length === 0 || all} onClick={() => selection.set(shown, true)}>
        Select all {shown.length.toLocaleString()} shown
      </Button>
      {picked > 0 ? (
        <Button size="sm" variant="ghost" className="min-h-11" onClick={selection.clear}>
          Clear {picked.toLocaleString()} selected
        </Button>
      ) : (
        <span className="text-xs text-muted-foreground">Tick books to change them together</span>
      )}
    </div>
  );
}

function Choices<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map(([v, text]) => (
        <Button key={v} type="button" size="sm" className="min-h-11" variant={value === v ? "default" : "outline"} aria-pressed={value === v} onClick={() => onChange(v)}>
          {text}
        </Button>
      ))}
    </div>
  );
}

function Amount({ value, unit, onChange }: { value: string; unit: "%" | "$"; onChange: (v: string) => void }) {
  return (
    <div className="flex items-center gap-1">
      {unit === "$" && <span className="text-muted-foreground">$</span>}
      <Input aria-label={unit === "$" ? "Dollars" : "Percent"} className="h-11 w-24 text-base tabular-nums" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
      {unit === "%" && <span className="text-muted-foreground">%</span>}
    </div>
  );
}

type PlannedKind = Exclude<BulkKind, "whatnot">; // Whatnot has its own page and confirm step
const TITLES: Record<PlannedKind, string> = { list: "List on eBay", price: "Change listed prices", min: "Lower minimum prices" };

function ConfirmDialog({ kind, books, onStart, onClose }: { kind: PlannedKind; books: BulkBook[]; onStart: (kind: PlannedKind, items: unknown[]) => Promise<void>; onClose: () => void }) {
  const present = (["ebay", "amazon"] as BulkSideName[]).filter((s) => books.some((b) => b[s]));
  const [where, setWhere] = useState<"all" | BulkSideName>("all");
  const [direction, setDirection] = useState<"lower" | "raise">("lower");
  const [unit, setUnit] = useState<"%" | "$">("%");
  const [how, setHow] = useState<"match" | "%" | "$">("match");
  const [listAt, setListAt] = useState<"same" | "lower" | "raise">("same");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);

  const n = amount.trim() === "" ? NaN : Number(amount);
  const needsAmount = kind === "list" ? listAt !== "same" : kind === "min" ? how !== "match" : true;
  const amountUnit = kind === "list" ? "%" : kind === "min" ? (how === "$" ? "$" : "%") : unit;
  const lowering = kind === "min" || (kind === "price" && direction === "lower") || (kind === "list" && listAt === "lower");
  const amountOk = !needsAmount || (n > 0 && !(amountUnit === "%" && lowering && n >= 100));

  const plan = useMemo(() => {
    if (!amountOk) return { items: [], skipped: [] };
    const sides = where === "all" ? present : [where];
    const action: BulkAction =
      kind === "list"
        ? { kind, percent: listAt === "same" ? 0 : listAt === "raise" ? n : -n }
        : kind === "price"
          ? { kind, sides, direction, unit, amount: n }
          : { kind, sides, how, amount: how === "match" ? 0 : n };
    return planBulk(books, action);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [books, kind, where, direction, unit, how, listAt, n, amountOk]);

  const count = plan.items.length;
  const go =
    kind === "list"
      ? `List ${plural(count, "book")} on eBay`
      : kind === "price"
        ? `${direction === "lower" ? "Lower" : "Raise"} ${plural(count, "price")}`
        : `Lower ${plural(count, "minimum")}`;

  let fields: ReactNode;
  if (kind === "list") {
    fields = <Choices label="eBay price" value={listAt} onChange={setListAt} options={[["same", "Same as Amazon"], ["lower", "Lower"], ["raise", "Higher"]]} />;
  } else if (kind === "price") {
    fields = (
      <>
        <Choices label="Direction" value={direction} onChange={setDirection} options={[["lower", "Lower"], ["raise", "Raise"]]} />
        <Choices label="Unit" value={unit} onChange={setUnit} options={[["%", "By percent"], ["$", "By dollars"]]} />
      </>
    );
  } else {
    fields = <Choices label="How" value={how} onChange={setHow} options={[["match", "To match the lowest seller"], ["%", "By percent"], ["$", "By dollars"]]} />;
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-y-auto p-4 sm:p-6">
        <DialogHeader className="text-left">
          <DialogTitle>{TITLES[kind]}</DialogTitle>
          <DialogDescription>
            {kind === "list"
              ? "Uses each book's Amazon condition, note and quantity. eBay may charge a fee for listings past your free ones."
              : kind === "price"
                ? "Goes live right away. A minimum or maximum moves only if it would block the new price. The repricers can still change prices later."
                : "The repricers use the new minimums from their next check. Your prices don't change right now."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {kind !== "list" && present.length > 1 && (
            <Choices label="Marketplace" value={where} onChange={setWhere} options={[["all", "eBay and Amazon"], ["ebay", "eBay"], ["amazon", "Amazon"]]} />
          )}
          {fields}
          {needsAmount && <Amount value={amount} unit={amountUnit} onChange={setAmount} />}
        </div>
        {!amountOk ? (
          <p className="text-sm text-muted-foreground">
            {amount.trim() === "" ? "Enter an amount to see the new prices." : `Enter ${amountUnit === "%" && lowering ? "a percent between 0 and 100" : "an amount above 0"}.`}
          </p>
        ) : (
          <ul className="max-h-[35dvh] min-h-24 divide-y overflow-y-auto rounded border text-sm">
            {plan.items.map((i) => (
              <li key={`${i.side}:${i.id}`} className="flex items-baseline justify-between gap-3 px-3 py-2">
                <span className="min-w-0 truncate">{i.title}</span>
                <span className="shrink-0 tabular-nums">
                  <span className="text-xs text-muted-foreground">{SIDE_NAMES[i.side]}</span>{" "}
                  {kind !== "list" && <span className="text-muted-foreground">{money(i.from)} → </span>}
                  <span className="font-medium">{money(i.to)}</span>
                </span>
              </li>
            ))}
            {count === 0 && <li className="px-3 py-4 text-muted-foreground">Nothing to change with these choices.</li>}
          </ul>
        )}
        {plan.skipped.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer py-1 text-muted-foreground">{plan.skipped.length.toLocaleString()} left out, and why</summary>
            <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-xs">
              {plan.skipped.map((s, i) => (
                <li key={i}>
                  <span className="font-medium">{s.title}</span>: {s.reason}
                </li>
              ))}
            </ul>
          </details>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-11"
            disabled={count === 0 || busy}
            onClick={async () => {
              setBusy(true);
              await onStart(kind, plan.items);
              setBusy(false);
            }}
          >
            {busy ? "Starting…" : count ? go : TITLES[kind]}
          </Button>
          <Button className="min-h-11" variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export const SEEN_KEY = "lmb-bulk-seen"; // the last finished job closed on this device

export function JobStatus({ job, onStop, onClose }: { job: BulkJob; onStop: () => void; onClose: () => void }) {
  const ok = job.done - job.failures.length;
  const what = { list: "listed on eBay", price: `price${ok === 1 ? "" : "s"} changed`, min: `minimum${ok === 1 ? "" : "s"} lowered`, whatnot: "listed on Whatnot" }[job.kind];
  if (job.running) {
    const doing = { list: "Listing on eBay", price: "Changing prices", min: "Lowering minimums", whatnot: "Listing on Whatnot" }[job.kind];
    return (
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1" role="status">
          <div className="font-medium tabular-nums">
            {doing}: {job.done.toLocaleString()} of {job.total.toLocaleString()}
          </div>
          <progress className="h-2 w-full accent-primary" value={job.done} max={job.total} aria-label={doing} />
          <div className="text-xs text-muted-foreground">You can close this page. It keeps going.</div>
        </div>
        <Button size="sm" variant="outline" className="min-h-11" onClick={onStop}>
          Stop
        </Button>
      </div>
    );
  }
  const left = job.total - job.done;
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1" role="status">
        <div className="font-medium">
          {ok.toLocaleString()} {what}
          {job.failures.length > 0 && <span className="text-destructive">, {job.failures.length.toLocaleString()} failed</span>}
        </div>
        {job.stopped && left > 0 && (
          <div className="text-muted-foreground">
            {job.stopped === "restart" ? "The app restarted" : "Stopped"} before the last {left.toLocaleString()}. Select them again to finish.
          </div>
        )}
        {job.failures.length > 0 && (
          <details>
            <summary className="cursor-pointer py-1 text-muted-foreground">What failed, and why</summary>
            <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
              {job.failures.map((f, i) => (
                <li key={i}>
                  <span className="font-medium">{f.title}</span> ({SIDE_NAMES[f.side]}): {f.error}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <Button size="sm" variant="ghost" className="min-h-11" onClick={onClose}>
        Close
      </Button>
    </div>
  );
}

export default function BulkActions({
  api,
  books,
  canList,
  onClear,
  onFinished,
}: {
  api: Api;
  books: BulkBook[]; // the ticked ones
  canList: boolean;
  onClear: () => void;
  onFinished: () => void;
}) {
  const { toast } = useToast();
  const [job, setJob] = useState<BulkJob | null>(null);
  const [seen, setSeen] = useState(() => localStorage.getItem(SEEN_KEY));
  const [open, setOpen] = useState<{ kind: PlannedKind; books: BulkBook[] } | null>(null);
  const running = job?.running ?? false;

  const check = useCallback(async () => {
    try {
      setJob((await api("GET", "/api/inventory/bulk")).job);
    } catch {
      // the next check tries again
    }
  }, [api]);

  useEffect(() => {
    void check();
  }, [check]);

  // While one runs, follow it, then show the new prices once it's done.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void check(), 2000);
    return () => {
      clearInterval(t);
      onFinished();
    };
  }, [running, check, onFinished]);

  async function start(kind: BulkKind, items: unknown[]) {
    try {
      setJob((await api("POST", `/api/inventory/bulk/${kind}`, { items })).job);
      setOpen(null);
      onClear();
    } catch (e) {
      toast({ title: "Couldn't start", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function stop() {
    try {
      await api("POST", "/api/inventory/bulk/stop");
    } catch (e) {
      toast({ title: "Couldn't stop it", description: (e as Error).message, variant: "destructive" });
    }
  }

  const showJob = job && (running || job.id !== seen);
  if (!showJob && books.length === 0) return null;
  const listable = books.filter((b) => b.amazon && !b.ebay).length;
  const action = (kind: PlannedKind, text: string, disabled = false) => (
    <Button size="sm" className="min-h-11" disabled={disabled || running} onClick={() => setOpen({ kind, books })}>
      {text}
    </Button>
  );

  return (
    <>
      <div className="h-36" aria-hidden />
      <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-background shadow-lg" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="mx-auto max-w-6xl space-y-3 px-4 py-3 text-sm">
          {showJob && (
            <JobStatus
              job={job}
              onStop={() => void stop()}
              onClose={() => {
                localStorage.setItem(SEEN_KEY, job.id);
                setSeen(job.id);
              }}
            />
          )}
          {books.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-1 font-medium tabular-nums">{books.length.toLocaleString()} selected</span>
              {canList && action("list", `List ${listable || ""} on eBay`.replace("  ", " "), listable === 0)}
              {action("price", "Change price")}
              {action("min", "Lower min")}
              <Button size="sm" variant="ghost" className="min-h-11" onClick={onClear}>
                Clear
              </Button>
            </div>
          )}
        </div>
      </div>
      {open && <ConfirmDialog kind={open.kind} books={open.books} onStart={start} onClose={() => setOpen(null)} />}
    </>
  );
}
