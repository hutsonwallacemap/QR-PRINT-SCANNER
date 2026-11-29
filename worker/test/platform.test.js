// Same checks as tests/test_platform.py, against the Cloudflare version, on real Postgres (PGlite).
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src/api.js";
import * as billing from "../src/billing.js";
import { totpCode } from "../src/crypto.js";
import { ensureSchema, fromPGlite, NUMERIC_PARSERS } from "../src/db.js";

const SECRET = "s".repeat(48);
const PW = "test-super-password-123";
let db, env, clock, cookieJar;

async function call(method, path, body, { admin = false, cookies = true, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (admin) h["X-Admin"] = "1";
  if (cookies && cookieJar) h.Cookie = cookieJar;
  const res = await handle(new Request("https://platform.test" + path, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual",
  }), { db, env, now: () => clock, storage: "pglite" });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookieJar = setCookie.split(";")[0];
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

const sync = (extra = {}, shop_id = "ravi-print", secret = SECRET) =>
  call("POST", "/api/shop/sync", { shop_id, secret, name: "Ravi Print", version: "4.0.0", ...extra });

const order = (id, ts, { status = "printed", paid = true, amount = 1000, bw = 5, color = 0 } = {}) => ({
  order_id: id, token: 101, day: billing.dayOf(ts), created_at: ts, status, pay_method: "upi", paid,
  amount_paise: amount, bw_sides: bw, color_sides: color, sheets: bw + color, files: 1,
});

async function login() {
  const r = await call("POST", "/api/super/login", { password: PW });
  expect(r.status).toBe(200);
}

beforeEach(async () => {
  const pg = new PGlite({ parsers: NUMERIC_PARSERS });
  db = fromPGlite(pg);
  await ensureSchema(db);
  env = { SUPERADMIN_PASSWORD: PW };
  clock = Date.now() / 1000;
  cookieJar = "";
});

describe("platform on Cloudflare", () => {
  it("new shop gets a trial and a permanent QR link; IDs can't be stolen; old heartbeat works", async () => {
    const r = await sync({ target_url: "https://a-b.trycloudflare.com" });
    expect(r.status).toBe(200);
    expect(r.data.status).toBe("trial");
    expect(r.data.can_take_orders).toBe(true);
    let g = await call("GET", "/s/ravi-print");
    expect(g.status).toBe(307);
    expect(g.headers.get("location")).toBe("https://a-b.trycloudflare.com");
    expect((await sync({}, "ravi-print", "x".repeat(48))).status).toBe(403);
    const hb = await call("POST", "/api/registry/heartbeat",
      { shop_id: "ravi-print", target_url: "https://c-d.trycloudflare.com", secret: SECRET });
    expect(hb.status).toBe(200);
    g = await call("GET", "/s/ravi-print");
    expect(g.headers.get("location")).toBe("https://c-d.trycloudflare.com");
    expect((await call("GET", "/s/nobody-here")).status).toBe(503);
    expect((await call("POST", "/api/registry/heartbeat",
      { shop_id: "abc", target_url: "javascript:alert(1)", secret: SECRET })).status).toBe(400);
  });

  it("link is kept for 15 minutes between 5-minute syncs, then shows offline", async () => {
    await sync({ target_url: "https://a-b.trycloudflare.com" });
    clock += 14 * 60;
    expect((await call("GET", "/s/ravi-print")).status).toBe(307);
    clock += 2 * 60;
    expect((await call("GET", "/s/ravi-print")).status).toBe(503);
  });

  it("orders are upserted, many in one sync", async () => {
    const t = clock;
    await sync({ orders: [order("o1", t, { status: "queued", paid: false }), order("o2", t)] });
    await sync({ orders: [order("o1", t, { status: "printed", paid: true })] });
    const rows = await db.all("SELECT * FROM shop_orders ORDER BY order_id");
    expect(rows.length).toBe(2);
    expect(rows[0].status).toBe("printed");
    expect(rows[0].paid).toBe(1);
    expect(typeof rows[0].amount_paise).toBe("number");
  });

  it("per-print bill is correct, then grace, then pause", async () => {
    await sync();
    const now = clock;
    await db.run("UPDATE shops SET first_seen=$1, trial_ends=$2, plan_type='per_print', per_side_bw_paise=20, " +
      "per_side_color_paise=50, commission_bp=100 WHERE shop_id='ravi-print'", [now - 95 * 86400, now - 70 * 86400]);
    const periods = billing.prevPeriods(now, now - 40 * 86400);
    const last = periods[periods.length - 1];
    const [start] = billing.monthBounds(last);
    await sync({ orders: [order("a", start + 86400, { bw: 100, color: 10, amount: 30000 }),
      order("b", start + 86460, { status: "cancelled", bw: 50, amount: 0, paid: false })] });
    const bill = await db.one("SELECT * FROM bills WHERE shop_id='ravi-print' AND period=$1", [last]);
    // 100 B&W x 20p + 10 colour x 50p + 1% of Rs 300
    expect(bill.amount_paise).toBe(2800);
    const cfg = await billing.settings(db);
    const shop = await db.one("SELECT * FROM shops WHERE shop_id='ravi-print'");
    expect((await billing.licence(db, shop, cfg, bill.due_at - 3600)).status).toBe("bill_due");
    expect((await billing.licence(db, shop, cfg, bill.due_at + 3600)).status).toBe("grace");
    const paused = await billing.licence(db, shop, cfg, bill.due_at + 8 * 86400);
    expect(paused.status).toBe("suspended");
    expect(paused.can_take_orders).toBe(false);
    expect(paused.bills[0].upi).toBe("");
  });

  it("monthly plan is prorated after the trial", async () => {
    await sync();
    const now = clock;
    const periods = billing.prevPeriods(now, now - 40 * 86400);
    const last = periods[periods.length - 1];
    const [start, , days] = billing.monthBounds(last);
    await db.run("UPDATE shops SET first_seen=$1, trial_ends=$2, plan_type='monthly', monthly_fee_paise=49900 " +
      "WHERE shop_id='ravi-print'", [start - 20 * 86400, start + 10 * 86400]);
    await sync();
    const bill = await db.one("SELECT * FROM bills WHERE period=$1", [last]);
    expect(bill.amount_paise).toBe(Math.round(49900 * (days - 10) / days));
  });

  it("trial switches to the default plan", async () => {
    await sync();
    await db.run("UPDATE shops SET trial_ends=$1 WHERE shop_id='ravi-print'", [clock - 10]);
    const r = await sync();
    expect(r.data.plan.plan_type).toBe("per_print");
    expect(r.data.plan.per_side_bw_paise).toBe(20);
  });

  it("super admin: login, CSRF guard, settings, pause a shop from the panel", async () => {
    await sync();
    expect((await call("GET", "/api/super/overview")).status).toBe(401);
    expect((await call("POST", "/api/super/login", { password: "wrong" })).status).toBe(401);
    await login();
    expect((await call("POST", "/api/super/settings", { upi_id: "owner@okaxis" })).status).toBe(403);
    expect((await call("POST", "/api/super/settings", { upi_id: "owner@okaxis", grace_days: 3 }, { admin: true })).status).toBe(200);
    expect((await call("POST", "/api/super/settings", { upi_id: "bad" }, { admin: true })).status).toBe(400);
    const ov = await call("GET", "/api/super/overview");
    expect(ov.data.shops.total).toBe(1);
    expect(ov.data.series.length).toBe(30);
    expect((await call("POST", "/api/super/shops/ravi-print", { override: "suspended" }, { admin: true })).status).toBe(200);
    const r = await sync();
    expect(r.data.status).toBe("suspended");
    expect(r.data.can_take_orders).toBe(false);
    await call("POST", "/api/super/shops/ravi-print", { override: "" }, { admin: true });
    const detail = await call("GET", "/api/super/shops/ravi-print");
    expect(detail.data.shop.status).toBe("trial");
    const list = await call("GET", "/api/super/shops");
    expect(list.data.shops[0].shop_id).toBe("ravi-print");
  });

  it("bill claim by the shop, then marked paid by the owner", async () => {
    await sync();
    await db.run("INSERT INTO bills(shop_id, period, amount_paise, details, status, created_at, due_at) " +
      "VALUES('ravi-print','2026-01',5000,'{}','due',$1,$2)", [clock, clock - 86400]);
    expect((await call("POST", "/api/shop/claim-paid",
      { shop_id: "ravi-print", secret: SECRET, period: "2026-01", ref: "UTR 1234" })).status).toBe(200);
    await login();
    const due = await call("GET", "/api/super/bills?status=due");
    expect(due.data.bills[0].claimed_ref).toBe("UTR1234");
    expect((await call("POST", "/api/super/bills/ravi-print/2026-01", { action: "paid" }, { admin: true })).status).toBe(200);
    expect((await sync()).data.bills).toEqual([]);
  });

  it("login is rate limited", async () => {
    let last;
    for (let i = 0; i < 8; i++) last = await call("POST", "/api/super/login", { password: "nope" }, { cookies: false });
    expect(last.status).toBe(429);
  });

  it("optional 2-step login for the super admin", async () => {
    env.SUPERADMIN_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const r = await call("POST", "/api/super/login", { password: PW });
    expect(r.status).toBe(401);
    expect(r.data.detail).toBe("totp_required");
    const code = await totpCode(env.SUPERADMIN_TOTP_SECRET, clock);
    expect((await call("POST", "/api/super/login", { password: PW, code })).status).toBe(200);
    const setup = await call("GET", "/api/super/two-step-setup");
    expect(setup.data.secret.length).toBe(32);
    expect(setup.data.qr.startsWith("data:image/gif;base64,")).toBe(true);
  });

  it("authenticator codes match the RFC 6238 test values", async () => {
    const s = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(await totpCode(s, 59)).toBe("287082");
    expect(await totpCode(s, 1111111109)).toBe("081804");
    expect(await totpCode(s, 2000000000)).toBe("279037");
  });

  it("dates use India time", () => {
    // 2026-11-30 20:00 UTC is already 1 Dec 01:30 in India
    const ts = Date.UTC(2026, 10, 30, 20, 0) / 1000;
    expect(billing.periodOf(ts)).toBe("2026-12");
    expect(billing.dayOf(ts)).toBe("2026-12-01");
    const [start, end, days] = billing.monthBounds("2026-02");
    expect(days).toBe(28);
    expect(end - start).toBe(28 * 86400);
    expect(new Date((start + 5.5 * 3600) * 1000).toISOString().startsWith("2026-02-01T00:00")).toBe(true);
  });
});

describe("trial countdown", () => {
  it("a new shop sees exactly 30 days, and the last partial day counts as 1", async () => {
    expect((await sync()).data.message).toBe("Free trial: 30 day(s) left.");
    clock += 29.5 * 86400;
    expect((await sync()).data.message).toBe("Free trial: 1 day(s) left.");
  });
});
