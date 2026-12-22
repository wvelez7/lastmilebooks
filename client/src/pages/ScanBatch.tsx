import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  BOOK_CONDITIONS,
  buildSku,
  itemProblem,
  listingSettingsSchema,
  researchLinks,
  SKU_TOKENS,
} from "@shared/listing";
import type {
  AmazonBook,
  Batch,
  BatchDefaults,
  BatchDetail,
  BatchItem,
  BatchItemPatch,
  BookCondition,
  ListingSettings,
  ListResult,
  SkuCheck,
} from "@shared/listing";
import type { ScanSettings } from "@shared/profit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { amazonSale, CostFields, ebaySaleProfit, ItemPhotos, NotePhrases, PresetPicker } from "@/components/BatchFields";
import { useAdmin } from "@/lib/admin";
import { printLabels } from "@/lib/labels";
import type { LabelSize, PrintLabel } from "@/lib/labels";
import { DEFAULT_PRINTER, dymoConnected, dymoPrinters, previewBookLabel, printBookLabel } from "@/lib/dymo";

// The Batch tab of the scanner, Accelerlist style: books scanned into a batch
// start at Amazon's lowest used price, get checked and adjusted here, then are
// listed together.

export type Api = (method: string, url: string, body?: unknown) => Promise<any>;

export interface BatchesResponse {
  batches: Batch[];
  settings: ListingSettings;
  canList: { amazon: boolean; ebay: boolean; abebooks: boolean };
}

export function money(n: number): string {
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
}

const selectClass = "flex h-9 w-full rounded-md border border-input bg-background px-2 text-base md:text-sm";

function conditionLabel(value: string): string {
  return BOOK_CONDITIONS.find((c) => c.value === value)?.label ?? value.replace(/_/g, " ");
}

function priceOrNull(draft: string): number | null {
  const n = Number(draft);
  return draft.trim() !== "" && Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

// ---- SKU labels (DYMO) --------------------------------------------------------
// Printing settings belong to the computer the printer is plugged into, so they
// live in this browser, not on the server.

const LABEL_AUTO_STORAGE = "lmb-label-auto";
const LABEL_PRINTER_STORAGE = "lmb-label-printer";
const LABEL_WAY_STORAGE = "lmb-label-way";
const LABEL_SIZE_STORAGE = "lmb-label-size";

export const LABEL_SIZES = [
  { value: "2.25x1.25", label: '2-1/4" x 1-1/4"' },
  { value: "2.625x1", label: '2-5/8" x 1"' },
  { value: "3x1", label: '3" x 1"' },
  { value: "2x1", label: '2" x 1"' },
];

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export function labelAutoPrint(): boolean {
  return readStored(LABEL_AUTO_STORAGE) === "on";
}

export function labelPrinterName(): string {
  return readStored(LABEL_PRINTER_STORAGE) || DEFAULT_PRINTER;
}

// With a DYMO, labels go straight to it. With any other printer they go
// through the browser's print window.
export function labelWay(): "dymo" | "browser" {
  return readStored(LABEL_WAY_STORAGE) === "browser" ? "browser" : "dymo";
}

function labelSize(): LabelSize {
  const [width, height] = (readStored(LABEL_SIZE_STORAGE) ?? LABEL_SIZES[0].value).split("x").map(Number);
  return { width, height };
}

export async function printCodeLabels(labels: PrintLabel[]): Promise<void> {
  if (labelWay() === "browser") return printLabels(labels, labelSize());
  for (const l of labels) await printBookLabel({ sku: l.code, title: l.title }, labelPrinterName());
}

// Prints the book's label and records it, which fixes its SKU as printed.
export async function printItemLabel(item: BatchItem, api: Api): Promise<BatchItem> {
  await printCodeLabels([{ code: item.sku, title: item.title }]);
  return api("POST", `/api/batch-items/${item.id}/label-printed`);
}

export function LabelPrinterSettings() {
  const { toast } = useToast();
  const [auto, setAuto] = useState(labelAutoPrint);
  const [printer, setPrinter] = useState(labelPrinterName);
  const [way, setWay] = useState(labelWay);
  const [size, setSize] = useState(() => readStored(LABEL_SIZE_STORAGE) ?? LABEL_SIZES[0].value);
  const [status, setStatus] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sample = { sku: "Box32-1126-32-9780140449136-01", title: "Crime and Punishment (Penguin Classics)" };

  async function run(what: string, fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast({ title: what, description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-md border p-3 text-sm" data-testid="section-label-printer">
      <div className="font-medium">Labels</div>
      <div className="space-y-1">
        <Label htmlFor="label-way" className="text-xs text-muted-foreground">Printer</Label>
        <select
          id="label-way"
          className={selectClass}
          value={way}
          onChange={(e) => {
            setWay(e.target.value as "dymo" | "browser");
            writeStored(LABEL_WAY_STORAGE, e.target.value);
          }}
          data-testid="select-label-way"
        >
          <option value="dymo">DYMO, with DYMO Connect</option>
          <option value="browser">Any other label printer</option>
        </select>
      </div>
      <p className="text-xs text-muted-foreground">
        {way === "dymo"
          ? `Prints on 2-1/4" x 1-1/4" labels (DYMO 30334): title, a barcode of the SKU, and the SKU. Works on the computer the DYMO is plugged into, with DYMO Connect running.`
          : "Opens the browser's print window for each print. Pick your label printer there, with margins set to none."}{" "}
        These settings are for this computer only.
      </p>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={auto}
          onChange={(e) => {
            setAuto(e.target.checked);
            writeStored(LABEL_AUTO_STORAGE, e.target.checked ? "on" : "off");
          }}
          data-testid="checkbox-label-auto"
        />
        Print a label for each book added to a batch
      </label>
      {way === "browser" && (
        <div className="space-y-1">
          <Label htmlFor="label-size" className="text-xs text-muted-foreground">Label size</Label>
          <select
            id="label-size"
            className={selectClass}
            value={size}
            onChange={(e) => {
              setSize(e.target.value);
              writeStored(LABEL_SIZE_STORAGE, e.target.value);
            }}
          >
            {LABEL_SIZES.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </div>
      )}
      <div className={way === "dymo" ? "space-y-1" : "hidden"}>
        <Label htmlFor="label-printer" className="text-xs text-muted-foreground">Printer name</Label>
        <Input
          id="label-printer"
          value={printer}
          onChange={(e) => setPrinter(e.target.value)}
          onBlur={() => writeStored(LABEL_PRINTER_STORAGE, printer.trim() || DEFAULT_PRINTER)}
          data-testid="input-label-printer"
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={way === "dymo" ? undefined : "hidden"}
          disabled={busy}
          onClick={() =>
            void run("Couldn't check the printer", async () => {
              if (!(await dymoConnected())) {
                setStatus("DYMO Connect isn't answering on this computer.");
                return;
              }
              const names = await dymoPrinters().catch(() => null);
              setStatus(
                names === null
                  ? "DYMO Connect is running, but it can't see a printer. Is the DYMO on and plugged in?"
                  : names.length
                    ? `DYMO Connect sees: ${names.join(", ")}`
                    : "DYMO Connect is running but sees no printers.",
              );
            })
          }
          data-testid="button-label-check"
        >
          Check printer
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={way === "dymo" ? undefined : "hidden"}
          disabled={busy}
          onClick={() => void run("Couldn't make a preview", async () => setPreview(await previewBookLabel(sample, labelPrinterName())))}
          data-testid="button-label-preview"
        >
          Preview label
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run("Test label didn't print", async () => {
              await printCodeLabels([{ code: sample.sku, title: sample.title }]);
              if (way === "dymo") toast({ title: "Test label sent to the printer" });
            })
          }
          data-testid="button-label-test"
        >
          Print test label
        </Button>
      </div>
      {status && <p className="text-xs" data-testid="text-label-status">{status}</p>}
      {preview && <img src={preview} alt="Label preview" className="max-w-full border" data-testid="img-label-preview" />}
    </div>
  );
}

// Shown when a SKU label is scanned, e.g. while packing an order: which book it
// is, where it's stored, and whether a sale was recorded for it.
export function SkuCheckCard({ check }: { check: SkuCheck }) {
  const sold = check.status === "sold";
  const when = check.lastSale ? new Date(check.lastSale.at).toLocaleString() : null;
  return (
    <Card className={sold ? "border-green-700" : "border-amber-500"} data-testid="card-sku-check">
      <CardContent className="space-y-2 p-4">
        <div
          className={`text-lg font-semibold ${sold ? "text-green-700 dark:text-green-400" : "text-amber-700 dark:text-amber-400"}`}
          data-testid="text-sku-check-status"
        >
          {sold ? "✓ Sold: this is the book" : check.status === "listed" ? "Not sold yet" : "Not listed yet"}
        </div>
        <div className="flex gap-3">
          {check.imageUrl && <img src={check.imageUrl} alt="" className="h-16 w-12 flex-none rounded object-cover" />}
          <div className="min-w-0 text-sm">
            <div className="font-medium leading-snug">{check.title}</div>
            <div className="font-mono text-xs">{check.sku}</div>
            {check.box && <div className="text-xs">Box {check.box}</div>}
          </div>
        </div>
        {check.lastSale && (
          <p className="text-sm">
            {check.lastSale.message.replace(/ on (\w+)/, (_m, p: string) => ` on ${p.charAt(0).toUpperCase()}${p.slice(1)}`)} ·{" "}
            {when}
          </p>
        )}
        {!sold && (
          <p className="text-sm text-muted-foreground">
            {check.where.length ? `Listed on ${check.where.join(" and ")}, ` : ""}no sale recorded for this SKU. Check the
            order's SKU before shipping.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// The box new scans go into. Change it when you start filling a new box; books
// already scanned keep theirs.
export function BoxField({
  batch,
  api,
  onBatchChange,
}: {
  batch: BatchDetail;
  api: Api;
  onBatchChange: (batch: BatchDetail) => void;
}) {
  const { toast } = useToast();
  const [draft, setDraft] = useState(batch.defaults.box);
  useEffect(() => setDraft(batch.defaults.box), [batch.defaults.box]);

  async function save() {
    const box = draft.trim().toUpperCase();
    if (box === batch.defaults.box) return;
    try {
      const updated = await api("PUT", `/api/batches/${batch.id}`, { defaults: { ...batch.defaults, box } });
      onBatchChange({ ...batch, ...updated, items: batch.items });
      toast({ title: box ? `Now scanning into box ${box}` : "No box set" });
    } catch (e) {
      setDraft(batch.defaults.box);
      toast({ title: "Couldn't change box", description: (e as Error).message, variant: "destructive" });
    }
  }

  return (
    <label className="flex flex-none items-center gap-2 text-sm">
      Box
      <Input
        value={draft}
        maxLength={8}
        placeholder="—"
        onChange={(e) => setDraft(e.target.value.toUpperCase())}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        className="h-8 w-20 font-mono uppercase"
        data-testid="input-box"
      />
    </label>
  );
}

// What other sellers ask, and where to look further.
export function Research({ isbn13, book }: { isbn13: string; book: AmazonBook | null }) {
  return (
    <div className="space-y-2 text-sm">
      {book && book.offers.length > 0 && (
        <table className="w-full text-left text-xs">
          <thead className="text-muted-foreground">
            <tr>
              <th className="font-normal">Used offers</th>
              <th className="font-normal">Price + ship</th>
              <th className="font-normal">Total</th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {book.offers.map((o, i) => (
              <tr key={i}>
                <td>
                  {conditionLabel(o.condition)}
                  {o.fba && <span className="ml-1 text-muted-foreground">FBA</span>}
                </td>
                <td>
                  {money(o.price)} + {money(o.shipping)}
                </td>
                <td>{money(o.price + o.shipping)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {researchLinks(isbn13, book?.asin ?? null).map((l) => (
          <a key={l.label} href={l.url} target="_blank" rel="noreferrer" className="underline">
            {l.label}
          </a>
        ))}
      </div>
    </div>
  );
}

function ResultLine({ where, result }: { where: string; result: ListResult }) {
  return (
    <p className={`text-xs ${result.ok ? "text-green-700 dark:text-green-400" : "text-destructive"}`}>
      {where}: {result.ok ? "✓ " : "✗ "}
      {result.message}{" "}
      {result.url && (
        <a href={result.url} target="_blank" rel="noreferrer" className="underline">
          View
        </a>
      )}
    </p>
  );
}

// One book: price on each marketplace with its profit, condition, note and
// quantity. Saves each change as soon as it's made.
export function BatchItemEditor({
  item,
  settings,
  ebayShipping,
  canList,
  api,
  onChange,
  onDelete,
}: {
  item: BatchItem;
  settings: ScanSettings;
  ebayShipping: number | null;
  canList: { amazon: boolean; ebay: boolean; abebooks: boolean };
  api: Api;
  onChange: (item: BatchItem) => void;
  onDelete: (id: number) => void;
}) {
  const { toast } = useToast();
  const { prefs } = useAdmin().basics;
  const [amazonDraft, setAmazonDraft] = useState(item.amazonPrice?.toFixed(2) ?? "");
  const [abeDraft, setAbeDraft] = useState(item.abebooksPrice?.toFixed(2) ?? "");
  const [ebayDraft, setEbayDraft] = useState(item.ebayPrice?.toFixed(2) ?? "");
  const [noteDraft, setNoteDraft] = useState(item.note);
  const [qtyDraft, setQtyDraft] = useState(String(item.quantity));
  const [boxDraft, setBoxDraft] = useState(item.box);
  const locked = item.status === "listed";

  useEffect(() => {
    setAmazonDraft(item.amazonPrice?.toFixed(2) ?? "");
    setEbayDraft(item.ebayPrice?.toFixed(2) ?? "");
    setAbeDraft(item.abebooksPrice?.toFixed(2) ?? "");
    setNoteDraft(item.note);
    setQtyDraft(String(item.quantity));
    setBoxDraft(item.box);
  }, [item.amazonPrice, item.ebayPrice, item.abebooksPrice, item.note, item.quantity, item.box]);

  async function save(patch: BatchItemPatch) {
    try {
      const saved: BatchItem = await api("PUT", `/api/batch-items/${item.id}`, patch);
      onChange(saved);
      // Amazon's own FBA fee for the book, once it's going to FBA.
      if (patch.fulfillment === "fba" && saved.fbaFee === null && saved.amazon) {
        onChange(await api("POST", `/api/batch-items/${item.id}/fba-fee`));
      }
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
    }
  }

  const amazonPrice = priceOrNull(amazonDraft);
  const ebayPrice = priceOrNull(ebayDraft);
  const abePrice = priceOrNull(abeDraft);
  const sale = amazonPrice === null ? null : amazonSale(item, amazonPrice, settings, prefs);
  const amazonProfit = sale?.profit ?? null;
  const ebayProfit = ebayPrice === null ? null : ebaySaleProfit(item, ebayPrice, ebayShipping, settings);
  const profitClass = (p: number | null) =>
    `text-sm font-semibold tabular-nums ${p !== null && p < 0 ? "text-destructive" : "text-green-700 dark:text-green-400"}`;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>
          SKU <span className="font-mono font-medium" data-testid={`text-sku-${item.id}`}>{item.sku}</span>
          {item.labelPrintedAt && <span className="ml-2 text-xs text-muted-foreground">label printed</span>}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={async () => {
            try {
              onChange(await printItemLabel(item, api));
              toast({ title: `Label printed: ${item.sku}` });
            } catch (e) {
              toast({ title: "Label didn't print", description: (e as Error).message, variant: "destructive" });
            }
          }}
          data-testid={`button-print-label-${item.id}`}
        >
          {item.labelPrintedAt ? "Reprint label" : "Print label"}
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={item.listAmazon}
              disabled={locked || !item.amazon || !canList.amazon}
              onChange={(e) => void save({ listAmazon: e.target.checked })}
              data-testid={`checkbox-amazon-${item.id}`}
            />
            Amazon
          </label>
          <Input
            inputMode="decimal"
            value={amazonDraft}
            disabled={locked || !item.amazon}
            placeholder={item.amazon ? "Price" : "Not on Amazon"}
            onChange={(e) => setAmazonDraft(e.target.value)}
            onBlur={() => amazonPrice !== item.amazonPrice && void save({ amazonPrice })}
            data-testid={`input-amazon-price-${item.id}`}
          />
          <div className={profitClass(amazonProfit)}>{amazonProfit === null ? "" : `${money(amazonProfit)} profit${sale?.roi != null ? `, ${sale.roi}% return` : ""}`}</div>
        </div>
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={item.listEbay}
              disabled={locked || !canList.ebay}
              onChange={(e) => void save({ listEbay: e.target.checked })}
              data-testid={`checkbox-ebay-${item.id}`}
            />
            eBay
          </label>
          <Input
            inputMode="decimal"
            value={ebayDraft}
            disabled={locked}
            placeholder="Price"
            onChange={(e) => setEbayDraft(e.target.value)}
            onBlur={() => ebayPrice !== item.ebayPrice && void save({ ebayPrice })}
            data-testid={`input-ebay-price-${item.id}`}
          />
          <div className={profitClass(ebayProfit)}>{ebayProfit === null ? "" : `${money(ebayProfit)} profit`}</div>
        </div>
        {canList.abebooks && (
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={item.listAbebooks}
                disabled={locked}
                onChange={(e) => void save({ listAbebooks: e.target.checked })}
                data-testid={`checkbox-abebooks-${item.id}`}
              />
              AbeBooks
            </label>
            <Input
              inputMode="decimal"
              value={abeDraft}
              disabled={locked}
              placeholder="Price"
              aria-label="AbeBooks price"
              onChange={(e) => setAbeDraft(e.target.value)}
              onBlur={() => abePrice !== item.abebooksPrice && void save({ abebooksPrice: abePrice })}
            />
          </div>
        )}
      </div>
      <CostFields value={item} disabled={locked} onChange={(patch) => void save(patch)} />
      {item.restock && <p className="text-xs text-muted-foreground">Restocking a book you already have in FBA, under its SKU.</p>}
      <div className="grid grid-cols-[5.5rem_1fr_4.5rem] gap-3">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Box</Label>
          <Input
            value={boxDraft}
            maxLength={8}
            disabled={locked}
            onChange={(e) => setBoxDraft(e.target.value.toUpperCase())}
            onBlur={() => boxDraft.trim() !== item.box && void save({ box: boxDraft.trim() })}
            className="font-mono uppercase"
            data-testid={`input-box-${item.id}`}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Condition</Label>
          <select
            value={item.condition}
            disabled={locked}
            onChange={(e) => void save({ condition: e.target.value as BookCondition })}
            className={selectClass}
            data-testid={`select-condition-${item.id}`}
          >
            {BOOK_CONDITIONS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Qty</Label>
          <Input
            inputMode="numeric"
            value={qtyDraft}
            disabled={locked}
            onChange={(e) => setQtyDraft(e.target.value)}
            onBlur={() => {
              const q = Number(qtyDraft);
              if (Number.isInteger(q) && q >= 1 && q !== item.quantity) void save({ quantity: q });
              else setQtyDraft(String(item.quantity));
            }}
          />
        </div>
      </div>
      <div className="space-y-1">
        <Label className="text-xs text-muted-foreground">Condition note</Label>
        <textarea
          rows={2}
          value={noteDraft}
          disabled={locked}
          onChange={(e) => setNoteDraft(e.target.value)}
          onBlur={() => noteDraft.trim() !== item.note && void save({ note: noteDraft })}
          className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm"
        />
        {!locked && <NotePhrases note={noteDraft} onChange={(note) => { setNoteDraft(note); void save({ note }); }} />}
      </div>
      {item.listEbay && <ItemPhotos item={item} disabled={locked} />}
      {!locked && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Expires on
          <Input type="date" className="h-8 w-40" value={item.expiresAt ?? ""} onChange={(e) => void save({ expiresAt: e.target.value || null })} />
        </label>
      )}
      {item.amazon?.restriction && (
        <p className="text-xs text-destructive">Restricted on Amazon: {item.amazon.restriction}</p>
      )}
      {item.onEbayAlready > 0 && (
        <p className="text-xs text-muted-foreground">You already have {item.onEbayAlready} on eBay.</p>
      )}
      {item.amazonResult && <ResultLine where="Amazon" result={item.amazonResult} />}
      {item.ebayResult && <ResultLine where="eBay" result={item.ebayResult} />}
      {item.abebooksResult && <ResultLine where="AbeBooks" result={item.abebooksResult} />}
      <Research isbn13={item.isbn13} book={item.amazon} />
      {!locked && (
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive"
          onClick={async () => {
            try {
              await api("DELETE", `/api/batch-items/${item.id}`);
              onDelete(item.id);
            } catch (e) {
              toast({ title: "Couldn't remove", description: (e as Error).message, variant: "destructive" });
            }
          }}
          data-testid={`button-remove-${item.id}`}
        >
          Remove from batch
        </Button>
      )}
    </div>
  );
}

function statusBadge(item: BatchItem, requireBuyCost: boolean) {
  if (item.status === "listed") return <Badge className="bg-green-700">Listed</Badge>;
  if (item.status === "failed") return <Badge variant="destructive">Failed</Badge>;
  const problem = itemProblem(item, requireBuyCost);
  return problem ? <Badge variant="outline">{problem}</Badge> : null;
}

// A row in the batch: the summary line opens the editor.
function BatchRow(props: Parameters<typeof BatchItemEditor>[0]) {
  const { item, settings } = props;
  const { prefs } = useAdmin().basics;
  const [open, setOpen] = useState(false);
  const shown = [item.listAmazon && item.amazonPrice !== null && `A ${money(item.amazonPrice)}`, item.listEbay && item.ebayPrice !== null && `E ${money(item.ebayPrice)}`, item.listAbebooks && item.abebooksPrice !== null && `AB ${money(item.abebooksPrice)}`]
    .filter(Boolean)
    .join(" · ");
  const profit = item.listAmazon && item.amazonPrice !== null ? amazonSale(item, item.amazonPrice, settings, prefs).profit : null;
  return (
    <li className="py-2" data-testid={`row-item-${item.id}`}>
      <button type="button" className="flex w-full items-start gap-3 text-left" onClick={() => setOpen(!open)}>
        {item.amazon?.imageUrl ? (
          <img src={item.amazon.imageUrl} alt="" className="h-12 w-9 flex-none rounded object-cover" />
        ) : (
          <div className="h-12 w-9 flex-none rounded bg-muted" />
        )}
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm font-medium">{item.title}</span>
          <span className="block text-xs text-muted-foreground">
            {item.box && <span className="font-medium text-foreground">Box {item.box} · </span>}
            {item.sku} · {conditionLabel(item.condition)}
            {item.amazon?.salesRank ? ` · #${item.amazon.salesRank.toLocaleString()}` : ""}
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-2">{statusBadge(item, prefs.requireBuyCost)}
            {item.fulfillment === "fba" && item.listAmazon && <Badge variant="secondary">FBA</Badge>}</span>
        </span>
        <span className="flex-none text-right text-sm tabular-nums">
          <span className="block">{shown || "—"}</span>
          {profit !== null && (
            <span className={`block text-xs ${profit < 0 ? "text-destructive" : "text-muted-foreground"}`}>
              {money(profit)} profit
            </span>
          )}
        </span>
      </button>
      {open && <div className="mt-3 rounded-md border p-3">{<BatchItemEditor {...props} />}</div>}
    </li>
  );
}

function DefaultsForm({
  defaults,
  canList,
  onSave,
}: {
  defaults: BatchDefaults;
  canList: { amazon: boolean; ebay: boolean; abebooks: boolean };
  onSave: (d: BatchDefaults) => Promise<void>;
}) {
  const [note, setNote] = useState(defaults.note);
  useEffect(() => setNote(defaults.note), [defaults.note]);
  return (
    <details className="rounded-md border p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        New books: {defaults.box ? `box ${defaults.box}, ` : ""}
        {conditionLabel(defaults.condition)}, qty {defaults.quantity},{" "}
        {[defaults.amazon && (defaults.fulfillment === "fba" ? "Amazon FBA" : "Amazon"), defaults.ebay && "eBay", defaults.abebooks && "AbeBooks"].filter(Boolean).join(" + ") || "nowhere"}
      </summary>
      <div className="mt-3 space-y-3">
        <div className="grid grid-cols-[1fr_4.5rem] gap-3">
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Condition</Label>
            <select
              value={defaults.condition}
              onChange={(e) => void onSave({ ...defaults, condition: e.target.value as BookCondition })}
              className={selectClass}
              data-testid="select-default-condition"
            >
              {BOOK_CONDITIONS.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Qty</Label>
            <select
              value={defaults.quantity}
              onChange={(e) => void onSave({ ...defaults, quantity: Number(e.target.value) })}
              className={selectClass}
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Condition note</Label>
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onBlur={() => note.trim() !== defaults.note && void onSave({ ...defaults, note: note.trim() })}
            className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm"
            data-testid="input-default-note"
          />
          <NotePhrases note={note} onChange={(next) => { setNote(next); void onSave({ ...defaults, note: next }); }} />
        </div>
        <CostFields value={defaults} onChange={(patch) => void onSave({ ...defaults, ...patch })} />
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={defaults.amazon}
              disabled={!canList.amazon}
              onChange={(e) => void onSave({ ...defaults, amazon: e.target.checked })}
            />
            List on Amazon
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={defaults.ebay}
              disabled={!canList.ebay}
              onChange={(e) => void onSave({ ...defaults, ebay: e.target.checked })}
              data-testid="checkbox-default-ebay"
            />
            List on eBay
          </label>
          {canList.abebooks && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={defaults.abebooks} onChange={(e) => void onSave({ ...defaults, abebooks: e.target.checked })} />
              List on AbeBooks
            </label>
          )}
        </div>
        <p className="text-xs text-muted-foreground">Changes apply to books scanned from now on.</p>
        <PresetPicker defaults={defaults} onUse={(d) => void onSave(d)} />
      </div>
    </details>
  );
}

export function BatchTab({
  overview,
  batch,
  settings,
  ebayShipping,
  api,
  onSelect,
  onNewBatch,
  onBatchChange,
}: {
  overview: BatchesResponse;
  batch: BatchDetail | null;
  settings: ScanSettings;
  ebayShipping: number | null;
  api: Api;
  onSelect: (id: number) => void;
  onNewBatch: () => Promise<void>;
  onBatchChange: (batch: BatchDetail) => void;
}) {
  const { toast } = useToast();
  const { prefs } = useAdmin().basics;
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState(false);

  if (!batch) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">Start a batch, then scan books into it on the Scan tab.</p>
        <Button className="w-full" onClick={() => void onNewBatch()} data-testid="button-new-batch">
          New batch
        </Button>
      </div>
    );
  }

  const listing = batch.status === "listing";
  const todo = batch.items.filter((i) => i.status !== "listed");
  const ready = todo.filter((i) => !itemProblem(i, prefs.requireBuyCost));
  const listed = batch.items.filter((i) => i.status === "listed").length;
  const unlabeled = batch.items.filter((i) => !i.labelPrintedAt && i.status !== "listed");
  const amazonTotal = ready.reduce((s, i) => s + (i.listAmazon && i.amazonPrice ? i.amazonPrice * i.quantity : 0), 0);
  const profitTotal = ready.reduce(
    (s, i) => s + (i.listAmazon && i.amazonPrice ? amazonSale(i, i.amazonPrice, settings, prefs).profit * i.quantity : 0),
    0,
  );

  const replaceItem = (item: BatchItem) =>
    onBatchChange({ ...batch, items: batch.items.map((i) => (i.id === item.id ? item : i)) });
  const removeItem = (id: number) =>
    onBatchChange({ ...batch, items: batch.items.filter((i) => i.id !== id), itemCount: batch.itemCount - 1 });

  const id = batch.id;
  async function listAll() {
    if (!window.confirm(`List ${ready.length} book${ready.length === 1 ? "" : "s"} now? They go live on the marketplaces.`)) return;
    setBusy(true);
    try {
      const res: { ready: number; problems: { sku: string; problem: string }[] } = await api(
        "POST",
        `/api/batches/${id}/list`,
      );
      toast({
        title: `Listing ${res.ready} book${res.ready === 1 ? "" : "s"}`,
        description: res.problems.length ? `${res.problems.length} need fixing first.` : "Progress shows below.",
      });
      onBatchChange(await api("GET", `/api/batches/${id}`));
    } catch (e) {
      toast({ title: "Couldn't list", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <select
          value={batch.id}
          onChange={(e) => onSelect(Number(e.target.value))}
          className={selectClass}
          data-testid="select-batch"
        >
          {overview.batches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name} ({b.itemCount}){b.status === "done" ? " ✓" : ""}
            </option>
          ))}
        </select>
        <Button variant="outline" onClick={() => void onNewBatch()} data-testid="button-new-batch">
          New
        </Button>
      </div>

      {!listing && <BoxField batch={batch} api={api} onBatchChange={onBatchChange} />}

      <DefaultsForm
        defaults={batch.defaults}
        canList={overview.canList}
        onSave={async (defaults) => {
          try {
            onBatchChange({ ...batch, ...(await api("PUT", `/api/batches/${batch.id}`, { defaults })) });
          } catch (e) {
            toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
          }
        }}
      />

      <div className="rounded-md bg-muted/50 p-3 text-sm" data-testid="text-batch-summary">
        {batch.items.length} books · {ready.length} ready · {listed} listed
        {amazonTotal > 0 && (
          <span className="block text-xs text-muted-foreground">
            Amazon total {money(amazonTotal)}, about {money(profitTotal)} profit
          </span>
        )}
      </div>

      {listing && (
        <p className="text-sm font-medium" data-testid="text-listing-progress">
          Listing… {listed} of {listed + todo.length} done
        </p>
      )}
      {!listing && ready.length > 0 && (
        <Button className="w-full" disabled={busy} onClick={() => void listAll()} data-testid="button-list-batch">
          List {ready.length} book{ready.length === 1 ? "" : "s"}
        </Button>
      )}
      {unlabeled.length > 0 && (
        <Button
          variant="outline"
          className="w-full"
          disabled={printing}
          onClick={async () => {
            setPrinting(true);
            let current = batch;
            try {
              // One print window for the lot, not one a book.
              const together = labelWay() === "browser";
              if (together) await printCodeLabels(unlabeled.map((i) => ({ code: i.sku, title: i.title })));
              for (const item of unlabeled) {
                const printed: BatchItem = together ? await api("POST", `/api/batch-items/${item.id}/label-printed`) : await printItemLabel(item, api);
                current = { ...current, items: current.items.map((i) => (i.id === printed.id ? printed : i)) };
                onBatchChange(current);
              }
              toast({ title: `Printed ${unlabeled.length} label${unlabeled.length === 1 ? "" : "s"}` });
            } catch (e) {
              toast({ title: "Labels stopped printing", description: (e as Error).message, variant: "destructive" });
            } finally {
              setPrinting(false);
            }
          }}
          data-testid="button-print-missing-labels"
        >
          {printing ? "Printing labels…" : `Print ${unlabeled.length} missing label${unlabeled.length === 1 ? "" : "s"}`}
        </Button>
      )}
      {!listing && todo.length > ready.length && (
        <p className="text-xs text-muted-foreground">
          {todo.length - ready.length} book{todo.length - ready.length === 1 ? " needs" : "s need"} a fix before listing.
        </p>
      )}

      <ul className="divide-y">
        {[...batch.items].reverse().map((item) => (
          <BatchRow
            key={item.id}
            item={item}
            settings={settings}
            ebayShipping={ebayShipping}
            canList={overview.canList}
            api={api}
            onChange={replaceItem}
            onDelete={removeItem}
          />
        ))}
      </ul>
    </div>
  );
}

export function SkuSettingsForm({
  settings,
  onSave,
}: {
  settings: ListingSettings;
  onSave: (s: ListingSettings, applyToUnlisted: boolean) => Promise<void>;
}) {
  const [draft, setDraft] = useState(settings.skuTemplate);
  const [applyToUnlisted, setApplyToUnlisted] = useState(true);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(settings.skuTemplate), [settings.skuTemplate]);
  const parsed = listingSettingsSchema.safeParse({ skuTemplate: draft });
  const example = parsed.success
    ? buildSku(parsed.data.skuTemplate, {
        seq: 1,
        scannedAt: new Date().toISOString(),
        condition: "good",
        amazonPrice: 32.35,
        isbn13: "9780140449136",
        asin: "0140449132",
        batchId: 1,
        box: "32",
        buyCost: 1.5,
        salesRank: 250_000,
        supplierCode: "SALE",
        purchasedAt: "2026-11-09",
        listedBy: "Sam Lee",
        fulfillment: "mf",
      })
    : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!parsed.success) return;
    setSaving(true);
    try {
      await onSave(parsed.data, applyToUnlisted);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="space-y-2" onSubmit={submit}>
      <Label htmlFor="sku-template">SKU pattern</Label>
      <Input id="sku-template" value={draft} onChange={(e) => setDraft(e.target.value)} data-testid="input-sku-template" />
      {!parsed.success && <p className="text-xs text-destructive">{parsed.error.issues[0]?.message}</p>}
      {example && (
        <p className="text-sm" data-testid="text-sku-example">
          Example: <span className="font-mono font-medium">{example}</span>
          <span className="block text-xs text-muted-foreground">Box 32, $32.35, first book</span>
        </p>
      )}
      <ul className="space-y-0.5 text-xs text-muted-foreground">
        {SKU_TOKENS.map((t) => (
          <li key={t.token}>
            <button type="button" className="font-mono underline" onClick={() => setDraft(draft + t.token)}>
              {t.token}
            </button>{" "}
            {t.meaning}
          </li>
        ))}
      </ul>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={applyToUnlisted}
          onChange={(e) => setApplyToUnlisted(e.target.checked)}
          data-testid="checkbox-apply-unlisted"
        />
        Also change the SKUs of books not listed yet
      </label>
      <p className="text-xs text-muted-foreground">
        If the pattern has {"{COND}"}, {"{PRICE}"} or {"{BOX}"}, changing a book's condition, price or box before listing
        updates its SKU too.
      </p>
      <Button type="submit" className="w-full" disabled={!parsed.success || saving} data-testid="button-save-sku">
        {saving ? "Saving…" : "Save SKU pattern"}
      </Button>
    </form>
  );
}
