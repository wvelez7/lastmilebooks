import { createRoot } from "react-dom/client";
import App from "./App";
import { tidyAddress } from "./lib/location";
import "./index.css";

tidyAddress();

createRoot(document.getElementById("root")!).render(<App />);
