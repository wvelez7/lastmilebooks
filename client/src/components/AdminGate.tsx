import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Redirect, useLocation } from "wouter";
import type { Me } from "@shared/selling";
import AdminNav from "@/components/AdminNav";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { AdminContext, adminApi, useAction } from "@/lib/admin";
import type { Basics } from "@/lib/admin";
import { forgetAdminKey, KEY_FORGOTTEN, readAdminKey, saveAdminKey } from "@/lib/adminKey";
import { ADMIN_PAGES, canOpen } from "@/lib/adminPages";

// Everything behind the sign-in. Team members use their email and password;
// the owner uses the ADMIN_KEY. Either is remembered on the device.

function SignIn({ onDone }: { onDone: () => void }) {
  const [owner, setOwner] = useState(false);
  const [email, setEmail] = useState("");
  const [secret, setSecret] = useState("");
  const { busy, run } = useAction();
  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Last Mile Books tools</CardTitle>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                if (owner) saveAdminKey(secret);
                else saveAdminKey((await adminSignIn(email, secret)).token);
                onDone();
              });
            }}
          >
            {!owner && (
              <Input type="email" autoComplete="username" placeholder="Email" aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
            )}
            <Input
              key={owner ? "key" : "password"}
              type="password"
              autoComplete="current-password"
              placeholder={owner ? "Admin key" : "Password"}
              aria-label={owner ? "Admin key" : "Password"}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoFocus={owner}
            />
            <Button type="submit" className="w-full" disabled={busy || !secret || (!owner && !email)}>
              Sign in
            </Button>
            <button type="button" className="w-full text-center text-sm text-muted-foreground underline" onClick={() => { setOwner(!owner); setSecret(""); }}>
              {owner ? "Sign in with email" : "I'm the owner: use the admin key"}
            </button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}

async function adminSignIn(email: string, password: string): Promise<{ token: string }> {
  // Not adminApi: a wrong password isn't an expired sign-in.
  const res = await fetch("/api/team/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.error ?? "Couldn't sign in");
  return json;
}

export default function AdminGate({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const [key, setKey] = useState(readAdminKey);
  const [me, setMe] = useState<Me | null>(null);
  const [basics, setBasics] = useState<Basics | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadBasics = useCallback(async () => setBasics(await adminApi<Basics>("GET", "/api/selling/basics")), []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [who, b] = await Promise.all([adminApi<Me>("GET", "/api/team/me"), adminApi<Basics>("GET", "/api/selling/basics")]);
      setMe(who);
      setBasics(b);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    const signedOut = () => {
      setKey("");
      setMe(null);
      setBasics(null);
    };
    window.addEventListener(KEY_FORGOTTEN, signedOut);
    return () => window.removeEventListener(KEY_FORGOTTEN, signedOut);
  }, []);

  useEffect(() => {
    if (key) void load();
  }, [key, load]);

  if (!key) return <SignIn onDone={() => setKey(readAdminKey())} />;
  if (!me || !basics) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-3 px-4 text-sm text-muted-foreground">
        {error ? (
          <>
            <p>Couldn't open the tools: {error}</p>
            <Button variant="outline" onClick={() => void load()}>Try again</Button>
          </>
        ) : (
          "Opening…"
        )}
      </main>
    );
  }

  const page = ADMIN_PAGES.find((p) => location === p.href || location.startsWith(`${p.href}/`));
  const first = ADMIN_PAGES.find((p) => canOpen(me, p));
  const blocked = page && !canOpen(me, page);
  // The dashboard is where links land, so go somewhere useful instead.
  if (blocked && location === "/admin" && first) return <Redirect to={first.href} />;

  const signOut = () => {
    void adminApi("POST", "/api/team/sign-out").catch(() => {}).finally(forgetAdminKey);
  };
  return (
    <AdminContext.Provider value={{ me, basics, reloadBasics, signOut }}>
      {blocked ? (
        <main className="min-h-screen space-y-6 bg-muted/30 px-4 py-8">
          <AdminNav />
          <p className="text-sm">Your login doesn't cover this page. Ask the owner to turn it on.</p>
        </main>
      ) : (
        children
      )}
    </AdminContext.Provider>
  );
}
