import {
  BadgeDollarSign, BookOpen, Boxes, LayoutDashboard, Package, PackageCheck, Radio, RefreshCcw, ScanBarcode, Search, Settings, ShoppingBag, ShoppingCart, Tag, Tags, Truck,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Me, Permission } from "@shared/selling";

export interface AdminPage {
  href: string;
  label: string;
  icon: LucideIcon;
  needs: Permission[] | "owner"; // any one of these; the server checks too
}

export const ADMIN_PAGES: AdminPage[] = [
  { href: "/admin", label: "Dashboard", icon: LayoutDashboard, needs: ["money"] },
  { href: "/scout", label: "Scout", icon: Search, needs: ["scan"] },
  { href: "/scan", label: "Scanner", icon: ScanBarcode, needs: ["list"] },
  { href: "/inventory", label: "Inventory", icon: Boxes, needs: ["inventory"] },
  { href: "/finder", label: "Book finder", icon: BookOpen, needs: ["inventory"] },
  { href: "/whatnot", label: "Whatnot", icon: Radio, needs: ["inventory"] },
  { href: "/orders", label: "Orders", icon: ShoppingCart, needs: ["orders"] },
  { href: "/fba", label: "FBA", icon: Truck, needs: ["shipments"] },
  { href: "/profit", label: "Profit", icon: BadgeDollarSign, needs: ["money"] },
  { href: "/money", label: "Costs and P&L", icon: PackageCheck, needs: ["money"] },
  { href: "/repricer", label: "Amazon repricer", icon: Tags, needs: ["pricing"] },
  { href: "/ebay-repricer", label: "eBay repricer", icon: Tag, needs: ["pricing"] },
  { href: "/goodwill", label: "ShopGoodwill", icon: ShoppingBag, needs: ["scan"] },
  { href: "/returns", label: "Returns", icon: RefreshCcw, needs: ["orders"] },
  { href: "/supplies", label: "Supplies", icon: Package, needs: ["inventory"] },
  { href: "/settings", label: "Settings", icon: Settings, needs: "owner" },
];

export function canOpen(me: Me, page: AdminPage): boolean {
  return me.owner || (page.needs !== "owner" && page.needs.some((p) => me.permissions.includes(p)));
}
