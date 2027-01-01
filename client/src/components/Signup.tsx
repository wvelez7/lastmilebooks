import { useState } from "react";
import type { FormEvent } from "react";
import { SIGNUP_CONSENT } from "@shared/shop";
import { Button } from "@/components/ui/button";

export async function send(path: string, body: object): Promise<void> {
  let res: Response;
  try {
    res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("We couldn't reach the shop. Check your connection and try again.");
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Something went wrong. Please try again.");
}

// The "Get new arrivals" form above the shop's footer.
export function Signup() {
  const [email, setEmail] = useState("");
  const [website, setWebsite] = useState("");
  const [state, setState] = useState<"" | "sending" | "done">("");
  const [message, setMessage] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setState("sending");
    setMessage("");
    try {
      await send("/api/shop/signup", { email, website });
      setState("done");
    } catch (e) {
      setMessage((e as Error).message);
      setState("");
    }
  };
  return (
    <section aria-labelledby="signup" className="mt-16 bg-[#F9C64C]">
      <div className="mx-auto grid max-w-7xl items-center gap-x-12 gap-y-4 px-4 py-9 sm:px-6 md:grid-cols-2">
        <div>
          <h2 id="signup" className="font-serif text-2xl font-extrabold tracking-tight md:text-3xl">Get new arrivals</h2>
          <p className="mt-1 font-medium">Most of our books are the only copy, so it helps to hear first.</p>
        </div>
        {state === "done" ? <p role="status" className="font-semibold">You're on the list. We'll email you when new books come in.</p> : (
          <form onSubmit={submit}>
            <div className="flex gap-2">
              <input type="email" required maxLength={254} autoComplete="email" aria-label="Email address" placeholder="Email address" value={email} onChange={(e) => setEmail(e.target.value)}
                className="h-12 min-w-0 flex-1 rounded-md border-2 border-foreground bg-background px-4 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring" data-testid="input-signup" />
              <Button type="submit" size="lg" className="min-h-12 font-bold" disabled={state === "sending"} data-testid="button-signup">Sign up</Button>
            </div>
            <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden value={website} onChange={(e) => setWebsite(e.target.value)} className="sr-only" />
            {message && <p role="alert" className="mt-2 text-sm font-semibold">{message}</p>}
            <p className="mt-2 text-sm">{SIGNUP_CONSENT} <a href="/privacy.html" className="underline">Privacy</a></p>
          </form>
        )}
      </div>
    </section>
  );
}
