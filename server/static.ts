import express from 'express';
import type { Express } from 'express';
import fs from "node:fs";
import path from "node:path";
import { withPage } from "./inventory/shopPages";

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  app.use(express.static(distPath));

  // fall through to index.html if the file doesn't exist
  const index = fs.readFileSync(path.resolve(distPath, "index.html"), "utf-8");
  app.use("/{*path}", (_req, res) => {
    if (!res.locals.page) return res.sendFile(path.resolve(distPath, "index.html"));
    res.set("Cache-Control", "no-cache").type("html").send(withPage(index, res.locals.page));
  });
}
