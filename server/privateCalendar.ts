import type { Request, Response, NextFunction } from "express";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/**
 * Serves the private calendar in calendar/ at its own address.
 *
 * It stays off until CALENDAR_HOST is set (e.g. home.example.com). It runs as a
 * separate process so a crash or memory leak there can't stop the site, gets
 * none of the site's keys except the Google service account and Plaid's, and answers only
 * on its own address, so neither side's pages can read the other's.
 */
const HOST = (process.env.CALENDAR_HOST || "").trim().toLowerCase();
const socketPath = path.join(os.tmpdir(), `calendar-${process.pid}.sock`);
let child: ChildProcess | undefined;
let wait = 1000;

function start() {
  const began = Date.now();
  const data = process.env.DATABASE_PATH ? path.dirname(path.resolve(process.env.DATABASE_PATH)) : process.cwd();
  child = spawn(process.execPath, ["--max-old-space-size=96", path.join(process.cwd(), "calendar", "server.js")], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: process.env.NODE_ENV,
      SOCKET: socketPath,
      DATA_DIR: path.join(data, "calendar"),
      SETUP_CODE: process.env.CALENDAR_SETUP_CODE,
      GOOGLE_KEY: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
      PLAID_CLIENT_ID: process.env.PLAID_CLIENT_ID,
      PLAID_SECRET: process.env.PLAID_SECRET,
    },
  });
  child.on("error", (e) => console.error("[calendar]", e.message));
  child.on("close", () => {
    // Restart, waiting longer each time if it keeps failing straight away.
    wait = Date.now() - began > 60_000 ? 1000 : Math.min(wait * 2, 300_000);
    console.error(`[calendar] stopped, starting again in ${Math.round(wait / 1000)}s`);
    setTimeout(start, wait).unref();
  });
}

export function startPrivateCalendar() {
  if (HOST) start();
}

export function privateCalendar(req: Request, res: Response, next: NextFunction) {
  const host = (req.headers.host || "").toLowerCase().replace(/:\d+$/, "");
  // Render's health check is about the site, whichever address it uses.
  if (!HOST || host !== HOST || /^Render\//.test(req.headers["user-agent"] || "")) return next();

  const out = http.request({ socketPath, method: req.method, path: req.originalUrl, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
    r.on("error", () => res.destroy());
  });
  out.on("error", () => {
    if (res.headersSent) return res.destroy();
    res.status(503).set("Retry-After", "5").json({ error: "The calendar is restarting. Try again in a moment." });
  });
  res.on("close", () => out.destroy());
  req.pipe(out);
}
