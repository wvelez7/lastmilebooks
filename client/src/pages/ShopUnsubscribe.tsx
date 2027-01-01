import { useState } from "react";
import type { FormEvent } from "react";
import { useParams } from "wouter";
import { send } from "@/components/Signup";
import { ShopFrame } from "@/components/ShopFrame";
import { Button } from "@/components/ui/button";

// Leaves the "Get new arrivals" list. A button, because mail programs open links by themselves.
export default function ShopUnsubscribe() {
  const { token } = useParams();
  const [email, setEmail] = useState("");
  const [done, setDone] = useState(false);
  const [message, setMessage] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setMessage("");
    try {
      await send("/api/shop/unsubscribe", token ? { token } : { email });
      setDone(true);
    } catch (e) {
      setMessage((e as Error).message);
    }
  };
  return (
    <ShopFrame signup={false}>
      <div className="mx-auto min-h-[50vh] max-w-xl px-4 py-14 sm:px-6">
        <h1 className="font-serif text-3xl font-extrabold tracking-tight">{done ? "You're unsubscribed." : "Stop new arrivals emails"}</h1>
        {done ? <p className="mt-3">We won't send you any more new arrivals emails.</p> : (
          <form onSubmit={submit} className="mt-5 space-y-4">
            {!token && <input type="email" required aria-label="Email address" placeholder="Email address" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)}
              className="h-12 w-full rounded-md border-2 border-foreground bg-background px-4 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring" />}
            {message && <p role="alert" className="text-sm font-semibold">{message}</p>}
            <Button type="submit" size="lg" className="min-h-12 font-bold">Unsubscribe</Button>
          </form>
        )}
      </div>
    </ShopFrame>
  );
}
