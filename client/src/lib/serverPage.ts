// The server sends each shop page with its words already in it, for search engines
// and link previews (server/inventory/shopPages.ts). They stay up until the page is ready.
const root = document.getElementById("root");
const path = window.location.pathname;

export const serverPage = root?.innerHTML ?? "";
const main = root?.querySelector("main")?.innerHTML ?? "";
export const serverMain = (): string => (window.location.pathname === path ? main : "");
