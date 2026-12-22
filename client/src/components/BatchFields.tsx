import { useCallback, useEffect, useState } from "react";
import type { BatchDefaults, BatchItem, BatchPreset } from "@shared/listing";
import { computeProfit } from "@shared/profit";
import type { ScanSettings } from "@shared/profit";
import { estimateAmazonSale, inboundCostPerBook, toggleNotePhrase } from "@shared/selling";
import type { ListingPrefs, SaleEstimate } from "@shared/selling";
import { Check, Choice, NumberField, TextField } from "@/components/AdminUi";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { adminApi, useAction, useAdmin } from "@/lib/admin";

// Listing options shared by a batch's defaults and each book in it.

export function amazonSale(item: Pick<BatchItem, "fulfillment" | "buyCost" | "fbaFee">, price: number, settings: ScanSettings, prefs: ListingPrefs): SaleEstimate {
  return estimateAmazonSale(price, {
    fulfillment: item.fulfillment, buyCost: item.buyCost, fbaFee: item.fbaFee ?? prefs.fbaFeeEstimate, inboundCost: inboundCostPerBook(prefs),
  }, settings);
}

export function ebaySaleProfit(item: Pick<BatchItem, "buyCost">, price: number, shipping: number | null, settings: ScanSettings): number {
  return computeProfit(price, shipping, { ...settings, bookCost: item.buyCost ?? settings.bookCost }).profit;
}

type Common = Pick<BatchDefaults, "fulfillment" | "buyCost" | "supplierId" | "purchasedAt">;

export function CostFields({ value, onChange, disabled }: { value: Common; onChange: (patch: Partial<Common>) => void; disabled?: boolean }) {
  const { basics } = useAdmin();
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Choice label="Amazon copies" value={value.fulfillment} disabled={disabled} options={[{ value: "mf", label: "I ship" }, { value: "fba", label: "FBA" }]} onChange={(fulfillment) => onChange({ fulfillment })} />
      <NumberField label="Buy cost ($)" disabled={disabled} value={value.buyCost} onSave={(n) => onChange({ buyCost: n === null ? null : Math.max(0, n) })} />
      <Choice label="Supplier" value={String(value.supplierId ?? "")} disabled={disabled} options={[{ value: "", label: "Not set" }, ...basics.suppliers.map((s) => ({ value: String(s.id), label: s.name }))]} onChange={(v) => onChange({ supplierId: v ? Number(v) : null })} />
      <TextField label="Bought on" type="date" disabled={disabled} value={value.purchasedAt ?? ""} onChange={(v) => onChange({ purchasedAt: v || null })} />
    </div>
  );
}

export function NotePhrases({ note, onChange }: { note: string; onChange: (note: string) => void }) {
  const { basics } = useAdmin();
  const sections = Array.from(new Set(basics.phrases.map((p) => p.section)));
  if (sections.length === 0) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">Build the note from phrases</summary>
      <div className="mt-2 space-y-2">
        {sections.map((s) => (
          <div key={s} className="flex flex-wrap items-center gap-1.5">
            <span className="w-16 text-xs text-muted-foreground">{s}</span>
            {basics.phrases.filter((p) => p.section === s).map((p) => {
              const on = note.includes(p.text);
              return (
                <button key={p.id} type="button" aria-pressed={on} onClick={() => onChange(toggleNotePhrase(note, p.text))}
                  className={`rounded-full border px-2.5 py-1 text-xs ${on ? "border-primary bg-primary text-primary-foreground" : "bg-background hover:bg-muted"}`}>
                  {p.text}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </details>
  );
}

// Phone photos are far bigger than eBay needs, so they're shrunk before upload.
async function shrink(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

export function ItemPhotos({ item, disabled }: { item: BatchItem; disabled: boolean }) {
  const { busy, run } = useAction();
  const [photos, setPhotos] = useState<{ id: number; photo: string }[]>([]);
  const url = `/api/batch-items/${item.id}/photos`;
  const load = useCallback(async () => setPhotos(await adminApi("GET", url)), [url]);
  useEffect(() => { void load().catch(() => {}); }, [load]);
  if (disabled && photos.length === 0) return null;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap gap-2">
        {photos.map((p) => (
          <div key={p.id} className="space-y-1 text-center">
            <img src={p.photo} alt="Your photo of the book" className="h-20 w-16 rounded border object-cover" />
            {!disabled && <button type="button" className="text-xs underline" disabled={busy} onClick={() => void run(async () => setPhotos(await adminApi("DELETE", `${url}/${p.id}`)))}>Remove</button>}
          </div>
        ))}
      </div>
      {!disabled && photos.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {item.amazon ? "Without your own photo, eBay gets Amazon's photo of this book." : "Not on Amazon, so eBay's stock photo is used unless you add your own."}
        </p>
      )}
      {!disabled && photos.length < 12 && (
        <label className="inline-block cursor-pointer text-muted-foreground underline">
          {busy ? "Uploading…" : "Add your own photos for eBay"}
          <Input type="file" accept="image/*" multiple className="sr-only" disabled={busy}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              void run(async () => { for (const f of files) setPhotos(await adminApi("POST", url, { photo: await shrink(f) })); });
            }} />
        </label>
      )}
    </div>
  );
}

export function PresetPicker({ defaults, onUse }: { defaults: BatchDefaults; onUse: (d: BatchDefaults) => void }) {
  const { basics, reloadBasics } = useAdmin();
  const { busy, run } = useAction();
  const [name, setName] = useState("");
  const save = (presets: BatchPreset[], done: string) => run(async () => { await adminApi("PUT", "/api/selling/presets", { presets }); await reloadBasics(); }, done);
  return (
    <div className="space-y-2 border-t pt-3">
      {basics.presets.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {basics.presets.map((p) => (
            <span key={p.name} className="inline-flex items-center rounded-full border text-xs">
              {/* The box and buy date are about today's stack, so they stay as set. */}
              <button type="button" className="px-3 py-1 hover:underline" onClick={() => onUse({ ...p.defaults, box: defaults.box, purchasedAt: defaults.purchasedAt })}>{p.name}</button>
              <button type="button" className="pr-2.5 text-muted-foreground" aria-label={`Delete preset ${p.name}`} disabled={busy} onClick={() => window.confirm(`Delete the preset "${p.name}"?`) && void save(basics.presets.filter((x) => x.name !== p.name), "Preset deleted")}>×</button>
            </span>
          ))}
        </div>
      )}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void save([...basics.presets.filter((p) => p.name !== name.trim()), { name: name.trim(), defaults }], "Preset saved").then((ok) => ok && setName("")); }}>
        <Input className="h-8" placeholder="Save these as a preset" aria-label="Preset name" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !name.trim()}>Save</Button>
      </form>
    </div>
  );
}

