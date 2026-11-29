// Local test server for the Cloudflare version: same code (src/api.js), real Postgres
// engine in-process (PGlite, saved in .devdb/), admin panel files from ./public.
// Run:  npm run dev   ->  http://localhost:8702/super
// Dev-only super admin password: dev-super-482915 (never use it in production).

import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "./src/api.js";
import { ensureSchema, fromPGlite, NUMERIC_PARSERS } from "./src/db.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8702);
const pg = new PGlite(process.env.DEV_DB === "memory" ? undefined : path.join(here, ".devdb"), { parsers: NUMERIC_PARSERS });
const db = fromPGlite(pg);
await ensureSchema(db);

const env = {
  SUPERADMIN_PASSWORD: process.env.SUPERADMIN_PASSWORD || "dev-super-482915",
  SUPERADMIN_TOTP_SECRET: process.env.SUPERADMIN_TOTP_SECRET || "",
};
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript" };
const assets = {
  async fetch(url) {
    const file = path.join(here, "public", decodeURIComponent(new URL(url).pathname));
    if (!file.startsWith(path.join(here, "public"))) return new Response("Not found", { status: 404 });
    try {
      return new Response(await readFile(file), { headers: { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" } });
    } catch { return new Response("Not found", { status: 404 }); }
  },
};

http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = `http://localhost:${PORT}${req.url}`;
  let response;
  if (req.url.startsWith("/super-static/")) {
    response = await assets.fetch(url);       // Cloudflare serves these files directly
  } else {
    response = await handle(new Request(url, {
      method: req.method, headers: req.headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
    }), { db, env, assets, storage: "pglite (local dev)" });
  }
  const headers = {};
  response.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(PORT, "127.0.0.1", () => console.log(`Cloudflare platform (local) on http://localhost:${PORT}/super`));
