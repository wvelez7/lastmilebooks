import { useEffect } from "react";
import { isOurDevice } from "./adminKey";

// Tells the server that a person opened the shop (server/inventory/visits.ts).

// Read once, when the site first opens: moving around the site changes the address.
const source = ((): string => {
  const params = new URLSearchParams(window.location.search);
  const tagged = params.get("utm_source") || (params.get("fbclid") ? "facebook" : params.get("gclid") ? "google" : "");
  if (tagged) return tagged;
  try {
    const host = new URL(document.referrer).hostname.replace(/^www\./, "");
    if (host === window.location.hostname.replace(/^www\./, "")) return "our website";
    // Coming back from the payment page isn't a new way in.
    if (host.endsWith("stripe.com")) return "direct";
    const known = host.match(/(?:^|\.)(google|bing|duckduckgo|yahoo|facebook|instagram|pinterest|nextdoor|whatnot|youtube|tiktok|reddit)\./);
    return known ? known[1] : host || "direct";
  } catch {
    return "direct";
  }
})();

const TOUCHES = ["pointerdown", "pointermove", "touchstart", "wheel", "keydown"] as const;
let sent = false;

// Waits for a touch, scroll, mouse move or key, which bots that only load pages never make.
export function useCountVisit(): void {
  useEffect(() => {
    if (sent || navigator.webdriver) return;
    const stop = () => TOUCHES.forEach((t) => window.removeEventListener(t, count));
    const count = (e: Event) => {
      if (!e.isTrusted) return;
      stop();
      if (sent || isOurDevice()) return;
      sent = true;
      fetch("/api/shop/visit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: source.slice(0, 60) }),
        keepalive: true,
      }).catch(() => {});
    };
    TOUCHES.forEach((t) => window.addEventListener(t, count, { passive: true }));
    return stop;
  }, []);
}
