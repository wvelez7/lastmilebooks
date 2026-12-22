import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import AdminNav from "@/components/AdminNav";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// Small pieces the newer admin pages share.

export const selectClass = "flex h-9 w-full rounded-md border border-input bg-background px-2 text-base disabled:opacity-60 md:text-sm";

export function AdminPageFrame({ title, about, actions, children }: { title: string; about?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <main className="min-h-screen bg-muted/30 px-4 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <AdminNav />
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">{title}</h1>
            {about && <p className="text-sm text-muted-foreground">{about}</p>}
          </div>
          {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
        </header>
        {children}
      </div>
    </main>
  );
}

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border bg-background p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">{label}</Label>
      {children(id)}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function TextField({ label, hint, value, onChange, ...rest }: { label: string; hint?: string; value: string; onChange: (v: string) => void } & Omit<
  React.ComponentProps<typeof Input>,
  "value" | "onChange"
>) {
  return <Field label={label} hint={hint}>{(id) => <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} {...rest} />}</Field>;
}

// A number box. Blank is null; anything that isn't a number stays as typed and
// goes back to the last good value on leaving the box.
export function NumberBox({ value, onSave, id, ...rest }: { value: number | null; onSave: (n: number | null) => void } & Omit<
  React.ComponentProps<typeof Input>,
  "value" | "onChange" | "onBlur"
>) {
  const text = value === null ? "" : String(value);
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  return (
    <Input
      id={id}
      inputMode="decimal"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const n = draft.trim() === "" ? null : Number(draft.replace(/[$,]/g, ""));
        if (n !== null && !Number.isFinite(n)) setDraft(text);
        else if (n !== value) onSave(n);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      {...rest}
    />
  );
}

export function NumberField({ label, hint, value, onSave, ...rest }: { label: string; hint?: string } & React.ComponentProps<typeof NumberBox>) {
  return <Field label={label} hint={hint}>{(id) => <NumberBox id={id} value={value} onSave={onSave} {...rest} />}</Field>;
}

export function Choice<T extends string>({ label, hint, value, options, onChange, disabled }: {
  label: string;
  hint?: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <select id={id} className={selectClass} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      )}
    </Field>
  );
}

export function Check({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </label>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>;
}
