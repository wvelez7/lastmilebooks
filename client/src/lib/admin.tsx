import { createContext, useCallback, useContext, useState } from "react";
import type { BatchPreset } from "@shared/listing";
import type { ScanSettings } from "@shared/profit";
import type { ListingPrefs, Me, NotePhrase, Supplier } from "@shared/selling";
import { useToast } from "@/hooks/use-toast";
import { forgetAdminKey, readAdminKey } from "@/lib/adminKey";

// What every admin page shares once someone is signed in (see AdminGate).

export interface Basics {
  prefs: ListingPrefs;
  suppliers: Supplier[];
  phrases: NotePhrase[];
  presets: BatchPreset[];
  scan: ScanSettings;
  abebooks: boolean; // connected on the server
}

export const AdminContext = createContext<{ me: Me; basics: Basics; reloadBasics: () => Promise<void>; signOut: () => void } | null>(null);

export function useAdmin() {
  const ctx = useContext(AdminContext);
  if (!ctx) throw new Error("useAdmin is for pages inside AdminGate");
  return ctx;
}

export async function adminApi<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "x-admin-key": readAdminKey(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    forgetAdminKey();
    throw new Error("Sign in again");
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(typeof json?.error === "string" ? json.error : `Request failed (${res.status})`);
  return json as T;
}

// Runs something the person pressed: one at a time, with a message either way.
export function useAction() {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
      setBusy(true);
      try {
        await fn();
        if (done) toast({ title: done });
        return true;
      } catch (e) {
        toast({ title: "That didn't work", description: (e as Error).message, variant: "destructive" });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );
  return { busy, run };
}

export function money(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function shortDate(iso: string): string {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00`) : new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function downloadCsv(name: string, rows: (string | number | null)[][]): void {
  // A leading = + - @ would run as a formula in Excel; numbers are left alone.
  const cell = (v: string | number | null) => {
    if (v === null) return "";
    if (typeof v === "number") return String(v);
    return `"${(/^[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
  };
  const url = URL.createObjectURL(new Blob([rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
