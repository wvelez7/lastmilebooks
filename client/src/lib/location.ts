import { useLocationProperty } from "wouter/use-browser-location";
import { navigate as hashNavigate } from "wouter/use-hash-location";

// The shop has real addresses (/shop/book/12), which search engines can read. The
// rest of the site is one page whose screens follow a "#" (/#/orders).

const inShop = (path: string) => /^\/shop(\/|$)/.test(path);

function current(): string {
  const { hash, pathname } = window.location;
  return inShop(pathname) && !hash.startsWith("#/") ? pathname : `/${hash.replace(/^#?\/?/, "")}`;
}

function navigate(to: string, options: { replace?: boolean; state?: unknown } = {}): void {
  if (!inShop(to) && !inShop(window.location.pathname)) return hashNavigate(to, options as never);
  window.history[options.replace ? "replaceState" : "pushState"](options.state ?? null, "", hrefOf(to));
}

const hrefOf = (to: string) => (inShop(to) ? to : `/#${to}`);

export const useSiteLocation = Object.assign(
  (): [string, typeof navigate] => [useLocationProperty(current, () => "/"), navigate],
  { hrefs: hrefOf },
);

// Shop links from before it had real addresses: /#/shop/all is now /shop/all.
export function tidyAddress(): void {
  const { hash, pathname, search } = window.location;
  if (hash.startsWith("#/") && inShop(hash.slice(1))) window.history.replaceState(null, "", hash.slice(1).split("?")[0] + search);
  else if (!hash && !inShop(pathname)) window.location.hash = "#/";
}
