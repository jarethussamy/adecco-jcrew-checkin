// Zero-dependency local / self-host server for Adecco at J.Crew Check-In.
//
//   node server.mjs            (PORT env, default 8080; DB_PATH env optional)
//
// Serves the site (index.html + static files) from this folder AND implements
// the same /api/* routes as the Netlify Function, backed by a local JSON
// file database (data/db.json by default) so records survive restarts.

import http from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { routeApi, normalizeDb, emptyDb, CORS_HEADERS } from "./lib/api.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;
const DB_PATH = process.env.DB_PATH || path.join(ROOT, "data", "db.json");

/* ---------------- file-backed store ---------------- */
function loadDb() {
  try {
    if (existsSync(DB_PATH)) return normalizeDb(JSON.parse(readFileSync(DB_PATH, "utf8")));
  } catch (e) {
    console.error("DB read failed, starting empty:", e.message);
  }
  return emptyDb();
}
const store = {
  data: loadDb(),
  persist() {
    return mkdir(path.dirname(DB_PATH), { recursive: true })
      .then(() => writeFile(DB_PATH, JSON.stringify(store.data, null, 2)));
  },
};

/* ---------------- http server ---------------- */
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
    return send(res, 204, CORS_HEADERS, "");
  }

  if (pathname.startsWith("/api/")) {
    let body = null;
    if (req.method === "POST") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      try { body = raw ? JSON.parse(raw) : {}; }
      catch { return send(res, 400, { "Content-Type": "application/json", ...CORS_HEADERS }, JSON.stringify({ error: "invalid JSON body" })); }
    }
    try {
      const out = await routeApi(store, req.method, pathname, body, {
        query: url.searchParams,
        auth: req.headers.authorization || null,
      });
      if (out.type === "csv") {
        return send(res, out.status, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="adecco-jcrew-checkin-export.csv"',
          ...CORS_HEADERS,
        }, "﻿" + out.payload);
      }
      return send(res, out.status, { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS }, JSON.stringify(out.payload));
    } catch (e) {
      return send(res, 500, { "Content-Type": "application/json", ...CORS_HEADERS }, JSON.stringify({ error: e.message }));
    }
  }

  // Static site. Never serve the DB, the server itself, or the functions.
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.join(ROOT, rel);
  if (!filePath.startsWith(ROOT) || rel === "server.mjs" || rel.startsWith("data/") || rel.startsWith("netlify/") || rel.startsWith("lib/")) {
    return send(res, 404, { "Content-Type": "text/plain" }, "Not found");
  }
  try {
    const data = await readFile(filePath);
    send(res, 200, { "Content-Type": TYPES[path.extname(filePath)] || "application/octet-stream" }, data);
  } catch {
    send(res, 404, { "Content-Type": "text/plain" }, "Not found");
  }
});

server.listen(PORT, () => {
  console.log("Adecco at J.Crew Check-In running at http://localhost:" + PORT + "  (DB: " + DB_PATH + ")");
});
