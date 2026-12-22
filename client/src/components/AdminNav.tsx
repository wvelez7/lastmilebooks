import { Link, useLocation } from "wouter";
import { LogOut } from "lucide-react";
import { useAdmin } from "@/lib/admin";
import { ADMIN_PAGES, canOpen } from "@/lib/adminPages";

// Menu linking the admin pages to each other, shown at the top of each one.
// Lists only what this person's login covers.
export default function AdminNav() {
  const [location] = useLocation();
  const { me, signOut } = useAdmin();
  const pill = "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-sm transition-colors";
  return (
    <nav aria-label="Admin pages" className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <ul className="flex w-max gap-2 lg:w-auto lg:flex-wrap">
        {ADMIN_PAGES.filter((p) => canOpen(me, p)).map(({ href, label, icon: Icon }) => {
          const current = location === href || location.startsWith(`${href}/`);
          return (
            <li key={href}>
              <Link
                href={href}
                aria-current={current ? "page" : undefined}
                className={`${pill} ${current ? "border-primary bg-primary text-primary-foreground" : "bg-background text-foreground hover:bg-muted"}`}
              >
                <Icon className="h-4 w-4" aria-hidden />
                {label}
              </Link>
            </li>
          );
        })}
        <li>
          <button type="button" className={`${pill} border-transparent text-muted-foreground hover:bg-muted`} onClick={signOut}>
            <LogOut className="h-4 w-4" aria-hidden />
            Sign out{me.owner ? "" : ` ${me.name}`}
          </button>
        </li>
      </ul>
    </nav>
  );
}
