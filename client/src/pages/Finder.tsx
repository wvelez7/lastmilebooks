import { Camera } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { customerList, findBooks, matchPhoto, readRequest, searchWords } from "@shared/finder";
import type { BookSize, FinderData, GarageBook, PhotoMatch, SheetStatus, SizeWanted } from "@shared/finder";
import { AdminPageFrame, Empty, NumberBox, TextField } from "@/components/AdminUi";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { adminApi, downloadCsv, money, shortDate, useAction } from "@/lib/admin";
import { readAdminKey } from "@/lib/adminKey";

// Type what a customer wants; see which garage boxes to open.

const EXAMPLES = ["World War 2, not pocket-sized", "Michael Connelly", "Tudor novels", "true crime hardcovers", "submarines"];
const SIZES: Record<SizeWanted, string> = { any: "", notPocket: "not pocket-sized", hardcover: "hardcover", paperback: "paperback", pocket: "pocket-sized" };
const WORDS: Record<string, string> = { wwii: "WWII", wwi: "WWI", scifi: "sci-fi", youngadult: "young adult", truecrime: "true crime", selfhelp: "self-help", west: "American West" };
const show = (w: string) => WORDS[w] ?? w;
const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? "book" : "books"}`;

function describe(b: GarageBook): string {
  const size = b.size === "pocket" ? "Pocket-sized" : b.size === "full" ? "Full-sized" : "";
  return [size, b.format && (size ? b.format.toLowerCase() : b.format)].filter(Boolean).join(" ") || "Format not recorded";
}

function BookList({ books, picked, onPick }: { books: GarageBook[]; picked: Set<number>; onPick: (ids: number[], on: boolean) => void }) {
  const boxes = new Map<string, GarageBook[]>();
  for (const b of books) boxes.set(b.box, [...(boxes.get(b.box) ?? []), b]);
  return (
    <div className="space-y-5">
      {Array.from(boxes, ([box, inBox]) => {
        const all = inBox.every((b) => picked.has(b.id));
        return (
          <section key={box} aria-label={`Box ${box}`}>
            <div className="flex items-center justify-between gap-3 border-b pb-1">
              <h3 className="font-semibold">
                {box} <span className="text-sm font-normal text-muted-foreground">{count(inBox.length)}</span>
              </h3>
              <button type="button" className="min-h-11 px-2 text-sm underline" onClick={() => onPick(inBox.map((b) => b.id), !all)}>
                {all ? "Untick box" : "Tick box"}
              </button>
            </div>
            <ul className="divide-y">
              {inBox.map((b) => (
                <li key={b.id}>
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2 text-sm">
                    <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={picked.has(b.id)} onChange={(e) => onPick([b.id], e.target.checked)} />
                    <span className="min-w-0">
                      <span className="font-medium">{b.title}</span>
                      {b.author && <span className="text-muted-foreground"> by {b.author}</span>}
                      <span className="block text-xs text-muted-foreground">
                        {[describe(b), b.quantity > 1 && `${b.quantity} copies`, b.notes].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function SellDialog({ books, onSell, onClose }: { books: GarageBook[]; onSell: (books: { id: number; price: number | null }[]) => Promise<boolean>; onClose: () => void }) {
  const [prices, setPrices] = useState<Record<number, number | null>>({});
  const [busy, setBusy] = useState(false);
  const bad = Object.values(prices).some((p) => p !== null && (p < 0 || p > 100_000));
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-y-auto p-4 sm:p-6">
        <DialogHeader className="text-left">
          <DialogTitle>Mark {count(books.length)} sold</DialogTitle>
          <DialogDescription>Prices are optional. You can undo this from the Sold tab.</DialogDescription>
        </DialogHeader>
        <ul className="max-h-[50dvh] divide-y overflow-y-auto rounded border text-sm">
          {books.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="min-w-0">{b.title}</span>
              <span className="flex shrink-0 items-center gap-1">
                $
                <NumberBox aria-label={`Price for ${b.title}`} className="h-11 w-24 tabular-nums" value={prices[b.id] ?? null} onSave={(p) => setPrices({ ...prices, [b.id]: p })} />
              </span>
            </li>
          ))}
        </ul>
        <div className="flex gap-2">
          <Button
            className="min-h-11"
            disabled={busy || bad}
            onClick={async () => {
              setBusy(true);
              if (!(await onSell(books.map((b) => ({ id: b.id, price: prices[b.id] ?? null }))))) setBusy(false);
            }}
          >
            {busy ? "Saving…" : "Mark sold"}
          </Button>
          <Button className="min-h-11" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// Big enough to read a spine, small enough to send.
async function shrinkPhoto(file: File): Promise<string> {
  const image = await createImageBitmap(file).catch(() => {
    throw new Error("Your browser can't open that photo");
  });
  const scale = Math.min(1, 2400 / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return canvas.toDataURL("image/jpeg", 0.85);
}

function PhotoDialog({ matches, onSell, onClose }: { matches: PhotoMatch[]; onSell: (books: { id: number; price: number | null }[]) => Promise<boolean>; onClose: () => void }) {
  const [rows, setRows] = useState(() => matches.map((m) => ({ on: m.options.length > 0 && m.seen.sure, id: m.options[0]?.id ?? 0, price: null as number | null })));
  const [busy, setBusy] = useState(false);
  const change = (i: number, patch: Partial<(typeof rows)[number]>) => setRows(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const chosen = rows.filter((r) => r.on);
  const copies = new Map(matches.flatMap((m) => m.options.map((o) => [o.id, o.quantity] as const)));
  const twice = chosen.some((r) => chosen.filter((x) => x.id === r.id).length > (copies.get(r.id) ?? 0));
  const bad = chosen.some((r) => r.price !== null && (r.price < 0 || r.price > 100_000));
  const missing = matches.filter((m) => m.options.length === 0);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-y-auto p-4 sm:p-6">
        <DialogHeader className="text-left">
          <DialogTitle>Check what sold</DialogTitle>
          <DialogDescription>Nothing changes until you press Mark sold. Prices are optional.</DialogDescription>
        </DialogHeader>
        <ul className="divide-y rounded border text-sm">
          {matches.map((m, i) =>
            m.options.length === 0 ? null : (
              <li key={i} className="space-y-2 px-3 py-3">
                <div className="flex items-start justify-between gap-3">
                  <label className="flex min-w-0 cursor-pointer items-start gap-3">
                    <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0" checked={rows[i].on} onChange={(e) => change(i, { on: e.target.checked })} />
                    <span className="min-w-0">
                      <span className="font-medium">{m.options.find((o) => o.id === rows[i].id)?.title}</span>
                      {!m.seen.sure && <span className="block text-xs text-amber-700">Hard to read. The photo looks like "{m.seen.title}".</span>}
                    </span>
                  </label>
                  <span className="flex shrink-0 items-center gap-1">
                    $
                    <NumberBox aria-label={`Price for ${m.seen.title}`} className="h-11 w-20 tabular-nums" value={rows[i].price} onSave={(price) => change(i, { price })} />
                  </span>
                </div>
                {m.options.length > 1 ? (
                  <select aria-label={`Which copy of ${m.seen.title}`} className="h-11 w-full rounded-md border border-input bg-background px-2 text-base md:text-sm" value={rows[i].id} onChange={(e) => change(i, { id: Number(e.target.value) })}>
                    {m.options.map((o) => (
                      <option key={o.id} value={o.id}>{[o.box, o.title, o.format].filter(Boolean).join(" · ")}</option>
                    ))}
                  </select>
                ) : (
                  <p className="pl-8 text-xs text-muted-foreground">{[m.options[0].box, m.options[0].format].filter(Boolean).join(" · ")}</p>
                )}
              </li>
            ),
          )}
        </ul>
        {missing.length > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-medium">Not in your inventory:</p>
            <ul className="list-disc pl-5">{missing.map((m, i) => <li key={i}>{m.seen.title}{m.seen.author && ` by ${m.seen.author}`}</li>)}</ul>
          </div>
        )}
        {twice && <p className="text-sm text-destructive">The same copy is picked twice. Choose another copy or untick one.</p>}
        <div className="flex gap-2">
          <Button
            className="min-h-11"
            disabled={busy || bad || twice || chosen.length === 0}
            onClick={async () => {
              setBusy(true);
              if (!(await onSell(chosen.map(({ id, price }) => ({ id, price }))))) setBusy(false);
            }}
          >
            {busy ? "Saving…" : `Mark ${count(chosen.length)} sold`}
          </Button>
          <Button className="min-h-11" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ConnectSheet({ sheet, busy, onConnect, onUpload }: { sheet: SheetStatus; busy: boolean; onConnect: (link: string) => void; onUpload: () => void }) {
  const [link, setLink] = useState("");
  return (
    <Card>
      <CardHeader><CardTitle className="text-lg">Connect your inventory sheet</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        {sheet.shareWith ? (
          <>
            <ol className="list-decimal space-y-1 pl-5">
              <li>Put the "Whatnot book inventory" in Google Sheets.</li>
              <li className="[overflow-wrap:anywhere]">Share it, as an Editor, with <strong>{sheet.shareWith}</strong></li>
              <li>Paste its link here.</li>
            </ol>
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onConnect(link); }}>
              <TextField label="Google Sheet link" className="h-11" inputMode="url" placeholder="https://docs.google.com/spreadsheets/…" value={link} onChange={setLink} />
              <Button type="submit" className="min-h-11" disabled={busy || !link.trim()}>{busy ? "Connecting…" : "Connect"}</Button>
            </form>
          </>
        ) : (
          <p>To sync by itself, the site needs a Google sign-in. Set GOOGLE_SERVICE_ACCOUNT_JSON on Render, then come back here.</p>
        )}
        <p className="text-muted-foreground">
          Not ready? <button type="button" className="min-h-11 underline" disabled={busy} onClick={onUpload}>Upload the list as a file</button> for now.
        </p>
      </CardContent>
    </Card>
  );
}

export default function Finder() {
  const { toast } = useToast();
  const { busy, run } = useAction();
  const file = useRef<HTMLInputElement>(null);
  const [data, setData] = useState<FinderData | null>(null);
  const [tab, setTab] = useState<"find" | "sold">("find");
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [selling, setSelling] = useState(false);
  const camera = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [matches, setMatches] = useState<PhotoMatch[] | null>(null);
  const [connecting, setConnecting] = useState(false);

  const load = useCallback(async () => setData(await adminApi("GET", "/api/finder")), []);
  useEffect(() => {
    void run(load);
    const t = setInterval(() => void load().catch(() => {}), 30_000);
    return () => clearInterval(t);
  }, [load, run]);

  const sell = (books: { id: number; price: number | null }[]) =>
    run(async () => {
      const { waiting } = await adminApi<{ waiting: number }>("POST", "/api/finder/sold", { books });
      await load();
      setSelling(false);
      setMatches(null);
      setPicked(new Set());
      toast({
        title: `${count(books.length)} marked sold`,
        description: !data?.sheet.url ? undefined : waiting ? "Your sheet couldn't be updated yet. It will keep trying." : "Your sheet is updated.",
      });
    });
  const readPhotos = async (files: File[]) => {
    setReading(true);
    await run(async () => {
      const seen = [];
      for (const f of files) seen.push(...(await adminApi("POST", "/api/finder/photo", { photo: await shrinkPhoto(f) })).seen);
      if (seen.length === 0) throw new Error("No titles could be read. Try again closer, with the spines facing you.");
      setMatches(matchPhoto(data?.books ?? [], seen));
    });
    setReading(false);
  };

  const indexed = useMemo(() => (data?.books ?? []).map((book) => ({ book, words: searchWords(book) })), [data]);
  const request = useMemo(() => readRequest(text), [text]);
  const asked = request.want.length > 0 || request.avoid.length > 0 || request.size !== "any";
  const found = useMemo(() => (asked ? findBooks(indexed, request) : { fits: [], check: [], close: false }), [asked, indexed, request]);
  const ticked = (data?.books ?? []).filter((b) => picked.has(b.id));

  const pick = (ids: number[], on: boolean) => {
    const next = new Set(picked);
    for (const id of ids) on ? next.add(id) : next.delete(id);
    setPicked(next);
  };
  const search = (t: string) => {
    setText(t);
    setPicked(new Set());
  };
  const copy = async (books: GarageBook[]) => {
    try {
      await navigator.clipboard.writeText(customerList(books));
      toast({ title: "List copied", description: "Titles, authors and formats only. No boxes or notes." });
    } catch {
      toast({ title: "Couldn't copy", description: "Your browser blocked it. Try again.", variant: "destructive" });
    }
  };
  const setSize = (size: BookSize) =>
    void run(async () => {
      await adminApi("PUT", "/api/finder/size", { ids: ticked.filter((b) => b.format !== "Hardcover").map((b) => b.id), size });
      await load();
      setPicked(new Set());
    }, "Size saved");
  const upload = (f: File) =>
    void run(async () => {
      const res = await fetch("/api/finder/upload", { method: "POST", headers: { "x-admin-key": readAdminKey(), "Content-Type": "application/octet-stream" }, body: f });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `Upload failed (${res.status})`);
      await load();
      setPicked(new Set());
      toast({
        title: `${count(json.books)} loaded`,
        description: [json.added && `${json.added} new`, json.removed && `${json.removed} gone`, json.heldBack && `${json.heldBack} kept as sold`].filter(Boolean).join(", ") || "Nothing changed",
      });
    });

  const understood = [...request.want.map(show), SIZES[request.size], ...request.avoid.map((w) => `no ${show(w)}`)].filter(Boolean);
  const total = (data?.books ?? []).reduce((n, b) => n + b.quantity, 0);

  return (
    <AdminPageFrame
      title="Book finder"
      about={
        !data?.uploadedAt ? "Type what a customer wants and see which boxes to open."
          : `${count(total)} in your boxes. ${data.sheet.url && data.sheet.syncedAt ? `Synced ${formatDistanceToNow(new Date(data.sheet.syncedAt), { addSuffix: true })}.` : `List uploaded ${shortDate(data.uploadedAt)}.`}`
      }
      actions={
        <>
          <input
            ref={file}
            type="file"
            accept=".xlsx,.csv"
            className="hidden"
            aria-label="Inventory file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) upload(f);
            }}
          />
          <input
            ref={camera}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            aria-label="Photo of sold books"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length > 0) void readPhotos(files);
            }}
          />
          {data?.uploadedAt && data.photos && (
            <Button className="min-h-11" disabled={busy || reading} onClick={() => camera.current?.click()}>
              <Camera className="mr-2 h-4 w-4" aria-hidden />
              {reading ? "Reading photo…" : "Photo of sold books"}
            </Button>
          )}
          {data?.uploadedAt && <Button asChild variant="outline" className="min-h-11"><a href="/#/live" target="_blank" rel="noreferrer">Stream display</a></Button>}
          {data?.sheet.url ? (
            <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => void run(async () => { try { await adminApi("POST", "/api/finder/sync"); } finally { await load(); } }, "Synced")}>Sync now</Button>
          ) : data?.uploadedAt ? (
            <>
              <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => file.current?.click()}>Update list</Button>
              <Button variant="outline" className="min-h-11" onClick={() => setConnecting(!connecting)}>Connect sheet</Button>
            </>
          ) : null}
        </>
      }
    >
      {!data ? (
        <Empty>Loading…</Empty>
      ) : !data.uploadedAt || (connecting && !data.sheet.url) ? (
        <ConnectSheet
          sheet={data.sheet}
          busy={busy}
          onUpload={() => file.current?.click()}
          onConnect={(link) => void run(async () => { await adminApi("PUT", "/api/finder/sheet", { link }); await load(); setConnecting(false); }, "Sheet connected")}
        />
      ) : (
        <>
          {data.sheet.problem && (
            <p className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 [overflow-wrap:anywhere]">
              Your sheet isn't syncing. {data.sheet.problem}{data.sheet.waiting > 0 && ` ${count(data.sheet.waiting)} sold here will be moved once it's back.`}
            </p>
          )}
          {data.sheet.url && (
            <a className="inline-flex min-h-11 items-center text-sm underline" href={data.sheet.url} target="_blank" rel="noreferrer">Open the sheet</a>
          )}
          <div className="flex gap-2" role="group" aria-label="Show">
            <Button className="min-h-11" variant={tab === "find" ? "default" : "outline"} aria-pressed={tab === "find"} onClick={() => setTab("find")}>Find</Button>
            <Button className="min-h-11" variant={tab === "sold" ? "default" : "outline"} aria-pressed={tab === "sold"} onClick={() => setTab("sold")}>Sold ({data.sales.length.toLocaleString()})</Button>
          </div>

          {tab === "find" ? (
            <Card>
              <CardContent className="space-y-4 pt-6">
                <div className="space-y-2">
                  <label htmlFor="finder-request" className="font-medium">What are they looking for?</label>
                  <Input id="finder-request" className="h-12 text-base" placeholder="World War 2 books, not pocket-sized" value={text} onChange={(e) => search(e.target.value)} autoComplete="off" />
                  {!asked && (
                    <div className="flex flex-wrap gap-2">
                      {EXAMPLES.map((e) => (
                        <button key={e} type="button" className="min-h-11 rounded-full border px-4 text-sm hover:bg-muted" onClick={() => search(e)}>{e}</button>
                      ))}
                    </div>
                  )}
                  {asked && <p className="text-sm text-muted-foreground">Looking for: {understood.join(" + ")}</p>}
                </div>

                {asked && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2" aria-live="polite">
                      <p className="text-lg font-semibold">
                        {found.close && found.fits.length + found.check.length > 0 ? `Nothing matches all of that. Closest: ${count(found.fits.length + found.check.length)}` : `${count(found.fits.length)}${found.check.length ? `, plus ${found.check.length} to check` : ""}`}
                      </p>
                      {found.fits.length > 0 && <Button variant="outline" className="min-h-11" onClick={() => void copy(found.fits)}>Copy list for customer</Button>}
                    </div>
                    {found.fits.length > 0 && <BookList books={found.fits} picked={picked} onPick={pick} />}
                    {found.check.length > 0 && (
                      <details className="rounded-lg border p-3" open={found.fits.length === 0}>
                        <summary className="min-h-11 cursor-pointer py-2 font-medium">Check the size of these {found.check.length}</summary>
                        <p className="mb-3 text-sm text-muted-foreground">Their size isn't recorded. Tick books and set the size once, and they'll sort themselves next time.</p>
                        <BookList books={found.check} picked={picked} onPick={pick} />
                      </details>
                    )}
                    {found.fits.length + found.check.length === 0 && <Empty>No books match. Try fewer words.</Empty>}
                  </>
                )}
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="space-y-3 pt-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="font-medium">Total: {money(data.sales.reduce((n, s) => n + (s.price ?? 0), 0))}</p>
                  {data.sales.length > 0 && (
                    <Button
                      variant="outline"
                      className="min-h-11"
                      onClick={() => downloadCsv("sold-books.csv", [["Title", "Author", "Box", "Qty", "Sale price", "Date sold"], ...data.sales.map((s) => [s.title, s.author, s.box, 1, s.price, s.soldAt.slice(0, 10)])])}
                    >
                      Download
                    </Button>
                  )}
                </div>
                <ul className="divide-y">
                  {data.sales.map((s) => (
                    <li key={s.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                      <div className="min-w-0">
                        <div className="font-medium">{s.title}</div>
                        <div className="text-xs text-muted-foreground">{s.box} · {shortDate(s.soldAt)}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 tabular-nums">
                        {money(s.price)}
                        <Button variant="ghost" className="min-h-11" disabled={busy} aria-label={`Undo sale of ${s.title}`} onClick={() => void run(async () => { await adminApi("DELETE", `/api/finder/sold/${s.id}`); await load(); }, "Sale undone")}>Undo</Button>
                      </div>
                    </li>
                  ))}
                </ul>
                {data.sales.length === 0 && <Empty>Nothing sold yet.</Empty>}
              </CardContent>
            </Card>
          )}
        </>
      )}

      {tab === "find" && ticked.length > 0 && (
        <>
          <div className="h-28" aria-hidden />
          <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-background shadow-lg" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
            <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-4 py-3 text-sm">
              <span className="w-full font-medium sm:w-auto">{ticked.length} ticked</span>
              <Button className="min-h-11" disabled={busy} onClick={() => setSelling(true)}>Mark sold</Button>
              <Button variant="outline" className="min-h-11" onClick={() => void copy(ticked)}>Copy</Button>
              {ticked.some((b) => b.format !== "Hardcover") && (
                <>
                  <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => setSize("pocket")}>Pocket</Button>
                  <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => setSize("full")}>Full size</Button>
                </>
              )}
              <Button variant="ghost" className="min-h-11" onClick={() => setPicked(new Set())}>Clear</Button>
            </div>
          </div>
        </>
      )}
      {selling && ticked.length > 0 && <SellDialog books={ticked} onClose={() => setSelling(false)} onSell={sell} />}
      {matches && <PhotoDialog matches={matches} onClose={() => setMatches(null)} onSell={sell} />}
    </AdminPageFrame>
  );
}
