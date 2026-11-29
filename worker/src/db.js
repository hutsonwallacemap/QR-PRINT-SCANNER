// Database access for the platform.
// Production: Supabase Postgres through its transaction pooler (port 6543), one
// short connection per request. Tests/dev: PGlite (real Postgres in WebAssembly).
// SQL uses $1, $2 placeholders. Aggregates are cast (::float8) so both drivers
// return plain JS numbers.

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS shops (
    shop_id        TEXT PRIMARY KEY,
    secret_hash    TEXT NOT NULL,
    name           TEXT NOT NULL DEFAULT '',
    phone          TEXT NOT NULL DEFAULT '',
    address        TEXT NOT NULL DEFAULT '',
    target_url     TEXT NOT NULL DEFAULT '',
    url_updated_at DOUBLE PRECISION NOT NULL DEFAULT 0,
    version        TEXT NOT NULL DEFAULT '',
    info           TEXT NOT NULL DEFAULT '{}',
    first_seen     DOUBLE PRECISION NOT NULL,
    last_seen      DOUBLE PRECISION NOT NULL,
    plan_type      TEXT NOT NULL DEFAULT 'trial',
    monthly_fee_paise    BIGINT NOT NULL DEFAULT 0,
    per_side_bw_paise    BIGINT NOT NULL DEFAULT 0,
    per_side_color_paise BIGINT NOT NULL DEFAULT 0,
    commission_bp  BIGINT NOT NULL DEFAULT 0,
    trial_ends     DOUBLE PRECISION NOT NULL DEFAULT 0,
    override       TEXT NOT NULL DEFAULT '',
    notes          TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS shop_orders (
    shop_id      TEXT NOT NULL,
    order_id     TEXT NOT NULL,
    token        BIGINT NOT NULL,
    day          TEXT NOT NULL,
    created_at   DOUBLE PRECISION NOT NULL,
    status       TEXT NOT NULL,
    pay_method   TEXT NOT NULL,
    paid         BIGINT NOT NULL,
    amount_paise BIGINT NOT NULL,
    bw_sides     BIGINT NOT NULL,
    color_sides  BIGINT NOT NULL,
    sheets       BIGINT NOT NULL,
    files        BIGINT NOT NULL,
    two_sided    BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (shop_id, order_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_shop_orders_day ON shop_orders(shop_id, day)`,
  `CREATE TABLE IF NOT EXISTS bills (
    shop_id      TEXT NOT NULL,
    period       TEXT NOT NULL,
    amount_paise BIGINT NOT NULL,
    details      TEXT NOT NULL DEFAULT '{}',
    status       TEXT NOT NULL DEFAULT 'due',
    created_at   DOUBLE PRECISION NOT NULL,
    due_at       DOUBLE PRECISION NOT NULL,
    paid_at      DOUBLE PRECISION,
    ref          TEXT NOT NULL DEFAULT '',
    claimed_ref  TEXT NOT NULL DEFAULT '',
    claimed_at   DOUBLE PRECISION,
    PRIMARY KEY (shop_id, period)
  )`,
  `CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS login_attempts (ip TEXT NOT NULL, at DOUBLE PRECISION NOT NULL)`,
];

// BIGINT (20) and NUMERIC (1700) arrive as strings by default; we want numbers.
const toNum = (v) => (v === null || v === undefined ? v : Number(v));

/** Wrap the `postgres` (porsager) client. */
export function fromPostgres(sql) {
  return {
    async all(text, params = []) { return [...(await sql.unsafe(text, params))]; },
    async one(text, params = []) { return (await sql.unsafe(text, params))[0] || null; },
    async run(text, params = []) { return (await sql.unsafe(text, params)).count || 0; },
  };
}

/** Wrap a PGlite instance (tests and local dev). */
export function fromPGlite(pg) {
  return {
    async all(text, params = []) { return (await pg.query(text, params)).rows; },
    async one(text, params = []) { return (await pg.query(text, params)).rows[0] || null; },
    async run(text, params = []) { return (await pg.query(text, params)).affectedRows || 0; },
  };
}

export const NUMERIC_PARSERS = { 20: toNum, 1700: toNum };

/** Create missing tables/indexes (no-op on an existing database). */
export async function ensureSchema(db) {
  for (const stmt of SCHEMA) await db.run(stmt);
}

export async function getSetting(db, key, fallback = "") {
  const r = await db.one("SELECT value FROM platform_settings WHERE key=$1", [key]);
  return r ? r.value : fallback;
}

export async function setSetting(db, key, value) {
  await db.run(
    "INSERT INTO platform_settings(key, value) VALUES($1, $2) ON CONFLICT (key) DO UPDATE SET value=excluded.value",
    [key, value],
  );
}
