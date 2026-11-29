// Cloudflare Worker entry point.
// Database: the HYPERDRIVE binding in wrangler.toml (made by setup-db-login.js).
// Secrets (Cloudflare dashboard -> Workers -> qr-print-platform -> Settings -> Variables and Secrets):
//   DATABASE_URL            Supabase transaction pooler URL (port 6543); fallback without Hyperdrive
//   SUPERADMIN_PASSWORD     password for /super
//   SUPERADMIN_TOTP_SECRET  optional 2-step login key
//   SUPERADMIN_SECRET       optional; signs login cookies (default: derived from the password)

import postgres from "postgres";
import { databaseUrlProblem, normalizeDatabaseUrl } from "./diag.js";
import { handle } from "./api.js";
import { fromPostgres, NUMERIC_PARSERS } from "./db.js";

const setupError = (detail) => new Response(JSON.stringify({ detail }), {
  status: 500, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});

export default {
  async fetch(request, env, ctx) {
    // Production goes through Cloudflare Hyperdrive: Workers check TLS certificates and Supabase's
    // pooler uses Supabase's own certificate authority, so a direct connection is refused.
    // DATABASE_URL is used only without Hyperdrive (local testing).
    const hyperdrive = env.HYPERDRIVE && env.HYPERDRIVE.connectionString;
    const problem = hyperdrive ? "" : databaseUrlProblem(env.DATABASE_URL);
    if (problem) {   // don't even try: a bad address makes the driver retry until Cloudflare kills the request
      console.error(problem);
      return setupError(problem);
    }
    const sql = postgres(hyperdrive || normalizeDatabaseUrl(env.DATABASE_URL), {
      prepare: false,          // required by Supabase's transaction pooler
      max: 1,
      fetch_types: false,
      connect_timeout: 10,
      idle_timeout: 5,
      ssl: hyperdrive || env.DATABASE_SSL === "disable" ? false : "require",   // "disable" only for the local test database
      types: {
        bigint: { to: 20, from: [20], serialize: String, parse: NUMERIC_PARSERS[20] },
        numeric: { to: 1700, from: [1700], serialize: String, parse: NUMERIC_PARSERS[1700] },
      },
    });
    const db = fromPostgres(sql);
    try {
      // Tables are not created here: they already exist in Supabase, and the Worker's login
      // (qrprint_platform) may only read and write rows. A failed CREATE would also use up the
      // free plan's connection budget for the request.
      return await handle(request, { db, env, assets: env.ASSETS, storage: "postgres" });
    } catch (e) {
      console.error("database error:", e && e.message);
      return setupError("Cannot reach the database. Check the DATABASE_URL secret (password and pooler address).");
    } finally {
      ctx.waitUntil(sql.end({ timeout: 5 }));
    }
  },
};
