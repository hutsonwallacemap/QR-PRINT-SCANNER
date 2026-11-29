// Cloudflare Worker entry point.
// Secrets (Cloudflare dashboard -> Workers -> qr-print-platform -> Settings -> Variables and Secrets):
//   DATABASE_URL            Supabase Postgres, transaction pooler URL (port 6543)
//   SUPERADMIN_PASSWORD     password for /super
//   SUPERADMIN_TOTP_SECRET  optional 2-step login key
//   SUPERADMIN_SECRET       optional; signs login cookies (default: derived from the password)

import postgres from "postgres";
import { handle } from "./api.js";
import { ensureSchema, fromPostgres, NUMERIC_PARSERS } from "./db.js";

let schemaChecked = false; // once per Worker instance

export default {
  async fetch(request, env, ctx) {
    if (!env.DATABASE_URL) {
      return new Response(JSON.stringify({ detail: "DATABASE_URL secret is not set" }), {
        status: 500, headers: { "Content-Type": "application/json" },
      });
    }
    const sql = postgres(env.DATABASE_URL, {
      prepare: false,          // required by Supabase's transaction pooler
      max: 1,
      fetch_types: false,
      connect_timeout: 10,
      idle_timeout: 5,
      ssl: env.DATABASE_SSL === "disable" ? false : "require",   // "disable" only for the local test database
      types: {
        bigint: { to: 20, from: [20], serialize: String, parse: NUMERIC_PARSERS[20] },
        numeric: { to: 1700, from: [1700], serialize: String, parse: NUMERIC_PARSERS[1700] },
      },
    });
    const db = fromPostgres(sql);
    try {
      if (!schemaChecked) { await ensureSchema(db); schemaChecked = true; }
      return await handle(request, { db, env, assets: env.ASSETS, storage: "postgres" });
    } finally {
      ctx.waitUntil(sql.end({ timeout: 5 }));
    }
  },
};
