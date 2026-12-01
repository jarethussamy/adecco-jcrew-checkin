// Netlify Function for the Adecco at J.Crew Check-In shared backend.
// Database = Netlify Blobs: the whole DB (employees + records) is one JSON
// document in a blob store named "adecco-checkin", key "db".
// Routing: netlify.toml redirects /api/* to this function.

import { getStore } from "@netlify/blobs";
import { routeApi, normalizeDb, emptyDb, CORS_HEADERS } from "../../lib/api.mjs";

export default async function handler(req) {
  if (req.method === "OPTIONS") {
    return new Response("", { status: 204, headers: CORS_HEADERS });
  }
  const url = new URL(req.url);
  let body = null;
  if (req.method === "POST") {
    try { body = await req.json(); } catch { body = {}; }
  }

  // Strong consistency: with the default (eventual) reads, a manager
  // session written by the login call could stay invisible to the next
  // request for up to a minute, so the console bounced straight back to
  // the PIN screen. Strong reads make a fresh login visible immediately.
  const blobs = getStore({ name: "adecco-checkin", consistency: "strong" });
  let db = null;
  try { db = await blobs.get("db", { type: "json", consistency: "strong" }); } catch { db = null; }
  const store = {
    data: normalizeDb(db || emptyDb()),
    async persist() { await blobs.setJSON("db", store.data); },
  };

  try {
    const out = await routeApi(store, req.method, url.pathname, body, {
      query: url.searchParams,
      auth: req.headers.get("authorization"),
    });
    if (out.type === "csv") {
      return new Response("﻿" + out.payload, {
        status: out.status,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="adecco-jcrew-checkin-export.csv"',
          ...CORS_HEADERS,
        },
      });
    }
    return new Response(JSON.stringify(out.payload), {
      status: out.status,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
    });
  }
}
