import { lazy, Suspense, useEffect, useRef } from "react";
import { Switch, Route, Router, useLocation } from "wouter";
import { useSiteLocation } from "./lib/location";
import { queryClient } from "./lib/queryClient";
import { serverPage } from "./lib/serverPage";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import AdminGate from "@/components/AdminGate";
import { ADMIN_PAGES } from "@/lib/adminPages";
import NotFound from "@/pages/not-found";
import Home from "@/pages/Home";
import Inventory from "@/pages/Inventory";
import Scan from "@/pages/Scan";
import Supplies from "@/pages/Supplies";
import Returns from "@/pages/Returns";
import Repricer from "@/pages/Repricer";
import EbayRepricer from "@/pages/EbayRepricer";
import Profit from "@/pages/Profit";
import Dashboard from "@/pages/Dashboard";
import Goodwill from "@/pages/Goodwill";

// Loaded only when opened, so the public site stays light.
const Shop = lazy(() => import("@/pages/Shop"));
const ShopOrder = lazy(() => import("@/pages/ShopOrder"));
const ShopUnsubscribe = lazy(() => import("@/pages/ShopUnsubscribe"));
const Live = lazy(() => import("@/pages/Live"));
const Scout = lazy(() => import("@/pages/Scout"));
const Finder = lazy(() => import("@/pages/Finder"));
const Whatnot = lazy(() => import("@/pages/Whatnot"));
const Orders = lazy(() => import("@/pages/Orders"));
const Fba = lazy(() => import("@/pages/Fba"));
const Money = lazy(() => import("@/pages/Money"));
const Settings = lazy(() => import("@/pages/Settings"));

function AdminRouter() {
  return (
    <AdminGate>
      <Suspense fallback={null}>
        <Switch>
          <Route path="/admin" component={Dashboard} />
          <Route path="/scout" component={Scout} />
          <Route path="/inventory" component={Inventory} />
          <Route path="/finder" component={Finder} />
          <Route path="/whatnot" component={Whatnot} />
          <Route path="/scan" component={Scan} />
          <Route path="/orders" component={Orders} />
          <Route path="/fba/:id?" component={Fba} />
          <Route path="/supplies" component={Supplies} />
          <Route path="/returns" component={Returns} />
          <Route path="/repricer" component={Repricer} />
          <Route path="/ebay-repricer" component={EbayRepricer} />
          <Route path="/profit" component={Profit} />
          <Route path="/money" component={Money} />
          <Route path="/goodwill" component={Goodwill} />
          <Route path="/settings" component={Settings} />
        </Switch>
      </Suspense>
    </AdminGate>
  );
}

function AppRouter() {
  const [location] = useLocation();
  const first = useRef(true);
  useEffect(() => {
    // Moving between the home page and the shop starts at the top, like a new page.
    if (!first.current) window.scrollTo(0, 0);
    first.current = false;
  }, [location]);
  if (ADMIN_PAGES.some((p) => location === p.href || location.startsWith(`${p.href}/`))) return <AdminRouter />;
  return (
    <Suspense fallback={<div dangerouslySetInnerHTML={{ __html: serverPage }} />}>
      <Switch>
        <Route path="/" component={Home} />
        <Route path="/live/:show?" component={Live} />
        <Route path="/shop/order/:token" component={ShopOrder} />
        <Route path="/shop/unsubscribe/:token?" component={ShopUnsubscribe} />
        <Route path="/shop/*?" component={Shop} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <Router hook={useSiteLocation}>
          <AppRouter />
        </Router>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
