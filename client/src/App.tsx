import { Switch, Route, Router } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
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

function AppRouter() {
  return (
    <Switch>
      <Route path="/" component={Home} />
      <Route path="/admin" component={Dashboard} />
      <Route path="/inventory" component={Inventory} />
      <Route path="/scan" component={Scan} />
      <Route path="/supplies" component={Supplies} />
      <Route path="/returns" component={Returns} />
      <Route path="/repricer" component={Repricer} />
      <Route path="/ebay-repricer" component={EbayRepricer} />
      <Route path="/profit" component={Profit} />
      <Route path="/goodwill" component={Goodwill} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <Router hook={useHashLocation}>
          <AppRouter />
        </Router>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
