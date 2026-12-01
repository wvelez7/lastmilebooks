import { useEffect, useState } from "react";
import { format } from "date-fns";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// A book's price-change history on a repricer page: every change, newest
// first, with failed attempts shown in red. Used by the Amazon and eBay pages.

export interface HistoryEntry {
  id: number;
  oldPrice: number;
  newPrice: number;
  competitorPrice: number | null;
  reason: string;
  error: string | null;
  createdAt: string;
}

export interface HistoryBook {
  title: string;
  detail: string; // condition, SKU and so on
  price: number;
  link: { href: string; label: string };
  historyUrl: string;
}

function money(n: number | null | undefined): string {
  return n === null || n === undefined ? "—" : `$${n.toFixed(2)}`;
}

export function signedMoney(n: number): string {
  if (Math.abs(n) < 0.005) return "$0.00";
  return `${n < 0 ? "−" : "+"}$${Math.abs(n).toFixed(2)}`;
}

// SQLite's datetime('now') has no zone and a space; both mean UTC.
function when(s: string): Date {
  return new Date(`${s.replace(" ", "T")}${/Z|[+-]\d\d:?\d\d$/.test(s) ? "" : "Z"}`);
}

export default function PriceHistoryDialog({
  book,
  onClose,
  load,
}: {
  book: HistoryBook | null;
  onClose: () => void;
  load: (url: string) => Promise<HistoryEntry[]>;
}) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setEntries(null);
    setError(null);
    if (!book) return;
    let cancelled = false;
    load(book.historyUrl)
      .then((e) => !cancelled && setEntries(e))
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [book, load]);

  const done = (entries ?? []).filter((e) => !e.error);
  const net = done.reduce((n, e) => n + e.newPrice - e.oldPrice, 0);
  const first = done.length ? done[done.length - 1].oldPrice : null;

  return (
    <Dialog open={book !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        {book && (
          <>
            <DialogHeader>
              <DialogTitle className="pr-6 leading-snug">{book.title}</DialogTitle>
              <DialogDescription>
                {book.detail} ·{" "}
                <a className="underline underline-offset-2" href={book.link.href} target="_blank" rel="noreferrer">
                  {book.link.label}
                </a>
              </DialogDescription>
            </DialogHeader>

            <div className="grid grid-cols-3 gap-3 text-sm">
              <div className="rounded-md border p-3">
                <div className="text-muted-foreground">Now</div>
                <div className="text-lg font-semibold tabular-nums">{money(book.price)}</div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-muted-foreground">Before changes</div>
                <div className="text-lg font-semibold tabular-nums">{money(first)}</div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-muted-foreground">Total change</div>
                <div className={`text-lg font-semibold tabular-nums ${net < -0.005 ? "text-red-600" : net > 0.005 ? "text-green-700" : ""}`}>
                  {signedMoney(net)}
                </div>
                <div className="text-xs text-muted-foreground">
                  {done.length} change{done.length === 1 ? "" : "s"}
                </div>
              </div>
            </div>

            {error ? (
              <p className="text-sm text-destructive">Couldn't load the history: {error}</p>
            ) : entries === null ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : entries.length === 0 ? (
              <p className="text-sm text-muted-foreground">No price changes yet.</p>
            ) : (
              <ol className="space-y-2 text-sm">
                {entries.map((e) => {
                  const diff = e.newPrice - e.oldPrice;
                  return (
                    <li key={e.id} className="rounded-md border p-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="tabular-nums">
                          {money(e.oldPrice)} → <span className="font-medium">{money(e.newPrice)}</span>
                          {!e.error && (
                            <span className={`ml-2 text-xs ${diff < 0 ? "text-red-600" : "text-green-700"}`}>{signedMoney(diff)}</span>
                          )}
                        </span>
                        <span className="text-xs text-muted-foreground">{format(when(e.createdAt), "MMM d, yyyy h:mm a")}</span>
                      </div>
                      <div className={`mt-1 text-xs ${e.error ? "text-destructive" : "text-muted-foreground"}`}>
                        {e.error ? `Failed: ${e.error}` : e.reason}
                        {e.competitorPrice !== null && !e.error ? ` · cheapest copy ${money(e.competitorPrice)}` : ""}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
