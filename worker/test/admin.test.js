// Team logins, roles, server-side sessions, 2-step, audit log, bill edits, invoices,
// CSV export, app versions and online bill payment - on real Postgres (PGlite).
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/api.js";
import * as billing from "../src/billing.js";
import { hmacSha256Hex, totpCode } from "../src/crypto.js";
import { ensureSchema, fromPGlite, NUMERIC_PARSERS } from "../src/db.js";

const SECRET = "s".repeat(48);
const PW = "owner-password-123";
let db, env, clock;

function client() {
  let jar = "";
  const call = async function (method, path, body, { admin = true, headers = {} } = {}) {
    const h = { ...headers };
    if (body !== undefined) h["Content-Type"] = "application/json";
    if (admin) h["X-Admin"] = "1";
    if (jar) h.Cookie = jar;
    const res = await handle(new Request("https://platform.test" + path, {
      method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual",
    }), { db, env, now: () => clock, storage: "pglite" });
    const sc = res.headers.get("set-cookie");
    if (sc) jar = sc.split(";")[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  call.cookie = () => jar;
  return call;
}

const owner = async () => {
  const c = client();
  expect((await c("POST", "/api/super/login", { password: PW })).status).toBe(200);
  return c;
};
const shopSync = (c, extra = {}) =>
  c("POST", "/api/shop/sync", { shop_id: "ravi-print", secret: SECRET, name: "Ravi Print", phone: "98765 43210",
    version: "4.0.0", ...extra }, { admin: false });

async function makeDueBill() {
  const c = client();
  await shopSync(c);
  await db.run("INSERT INTO bills(shop_id, period, amount_paise, details, status, created_at, due_at) " +
    "VALUES('ravi-print','2026-01',49900,'{\"lines\":[{\"label\":\"Monthly plan\",\"paise\":49900}]}','due',$1,$2)",
    [clock, clock + 5 * 86400]);
}

beforeEach(async () => {
  db = fromPGlite(new PGlite({ parsers: NUMERIC_PARSERS }));
  await ensureSchema(db);
  env = { SUPERADMIN_PASSWORD: PW };
  clock = Date.now() / 1000;
});
afterEach(() => vi.unstubAllGlobals());

describe("team, roles and sessions", () => {
  it("owner adds staff and viewer; roles limit what they can do", async () => {
    const o = await owner();
    expect((await o("POST", "/api/super/admins", { username: "ravi", name: "Ravi", role: "staff", password: "short" })).status).toBe(400);
    expect((await o("POST", "/api/super/admins", { username: "ravi", name: "Ravi", role: "staff", password: "staff-pass-123" })).status).toBe(200);
    expect((await o("POST", "/api/super/admins", { username: "meena", role: "viewer", password: "viewer-pass-123" })).status).toBe(200);
    expect((await o("POST", "/api/super/admins", { username: "boss", role: "owner", password: "x".repeat(12) })).status).toBe(400);
    await makeDueBill();

    const staff = client();
    expect((await staff("POST", "/api/super/login", { username: "ravi", password: "wrong-pass-1" })).status).toBe(401);
    expect((await staff("POST", "/api/super/login", { username: "ravi", password: "staff-pass-123" })).status).toBe(200);
    expect((await staff("GET", "/api/super/session")).data.me).toEqual({ username: "ravi", name: "Ravi", role: "staff" });
    expect((await staff("POST", "/api/super/shops/ravi-print", { notes: "called" })).status).toBe(200);   // staff can
    expect((await staff("POST", "/api/super/settings", { grace_days: 2 })).status).toBe(403);           // owner only
    expect((await staff("GET", "/api/super/admins")).status).toBe(403);
    expect((await staff("DELETE", "/api/super/shops/ravi-print")).status).toBe(403);

    const viewer = client();
    await viewer("POST", "/api/super/login", { username: "meena", password: "viewer-pass-123" });
    expect((await viewer("GET", "/api/super/overview")).status).toBe(200);                             // can look
    expect((await viewer("POST", "/api/super/bills/ravi-print/2026-01", { action: "paid" })).status).toBe(403);
    expect((await viewer("POST", "/api/super/shops/ravi-print", { override: "suspended" })).status).toBe(403);

    // owner disables the viewer: her open session stops working at once
    expect((await o("POST", "/api/super/admins/meena", { active: false })).status).toBe(200);
    expect((await viewer("GET", "/api/super/overview")).status).toBe(401);
    const list = (await o("GET", "/api/super/admins")).data.admins;
    expect(list.map((a) => [a.username, a.role, a.active])).toEqual([["meena", "viewer", false], ["ravi", "staff", true]]);
    expect(JSON.stringify(list)).not.toContain("pbkdf2");                                               // no hashes out
  });

  it("logout really ends the session, even for a stolen cookie copy", async () => {
    const o = await owner();
    const stolen = o.cookie();
    expect((await o("POST", "/api/super/logout")).status).toBe(200);
    const thief = client();
    const r = await thief("GET", "/api/super/overview", undefined, { headers: { Cookie: stolen } });
    expect(r.status).toBe(401);
    // a forged cookie (right shape, wrong signature) is refused too
    const forged = client();
    expect((await forged("GET", "/api/super/overview", undefined, { headers: { Cookie: "qp_super=abc.def" } })).status).toBe(401);
  });

  it("log out on all devices; changing the owner password ends every session", async () => {
    const a = await owner(), b = await owner();
    expect((await a("POST", "/api/super/logout-all", {})).status).toBe(200);
    expect((await b("GET", "/api/super/overview")).status).toBe(401);
    const c = await owner();
    env.SUPERADMIN_PASSWORD = "new-owner-password-456";
    expect((await c("GET", "/api/super/overview")).status).toBe(401);
  });

  it("owner turns on 2-step from the panel; then a code is needed", async () => {
    const o = await owner();
    const setup = (await o("GET", "/api/super/two-step-setup")).data;
    expect((await o("POST", "/api/super/two-step", { secret: setup.secret, code: "000000" })).status).toBe(400);
    const code = await totpCode(setup.secret, clock);
    expect((await o("POST", "/api/super/two-step", { secret: setup.secret, code })).data.two_step).toBe(true);
    const fresh = client();
    const r = await fresh("POST", "/api/super/login", { password: PW });
    expect(r.status).toBe(401);
    expect(r.data.detail).toBe("totp_required");
    clock += 31;                       // the same code can't be used twice (replay protection)
    expect((await fresh("POST", "/api/super/login", { password: PW, code: await totpCode(setup.secret, clock) })).status).toBe(200);
    expect((await fresh("GET", "/api/super/session")).data.two_step).toBe(true);
  });

  it("audit log records who did what; failed logins too", async () => {
    const c = client();
    await c("POST", "/api/super/login", { password: "nope" });
    const o = await owner();
    await makeDueBill();
    await o("POST", "/api/super/shops/ravi-print", { override: "suspended" });
    await o("POST", "/api/super/bills/ravi-print/2026-01", { action: "paid", ref: "UTR123" });
    const ev = (await o("GET", "/api/super/audit")).data.events.map((e) => `${e.username}:${e.action}:${e.target}`);
    expect(ev).toEqual(expect.arrayContaining(["owner:login_failed:", "owner:login:", "owner:shop_changed:ravi-print",
      "owner:bill_paid:ravi-print/2026-01"]));
  });

  it("SUPER_ALLOWED_IPS locks the panel to chosen addresses", async () => {
    env.SUPER_ALLOWED_IPS = "1.2.3.4";
    const c = client();
    expect((await c("POST", "/api/super/login", { password: PW }, { headers: { "cf-connecting-ip": "9.9.9.9" } })).status).toBe(403);
    expect((await c("POST", "/api/super/login", { password: PW }, { headers: { "cf-connecting-ip": "1.2.3.4" } })).status).toBe(200);
  });
});

describe("bills: edit, invoice, CSV, reminders", () => {
  it("edit an unpaid bill with a reason; invoice shows the adjustment; paid bill can't be edited", async () => {
    const o = await owner();
    await makeDueBill();
    expect((await o("POST", "/api/super/bills/ravi-print/2026-01", { action: "edit", amount_paise: 39900 })).status).toBe(400);
    expect((await o("POST", "/api/super/bills/ravi-print/2026-01", { action: "edit", amount_paise: 39900, note: "Festival discount" })).status).toBe(200);
    const bill = await db.one("SELECT * FROM bills WHERE shop_id='ravi-print'");
    expect([Number(bill.amount_paise), Number(bill.original_amount_paise), bill.note]).toEqual([39900, 49900, "Festival discount"]);

    const inv = await o("GET", "/api/super/bills/ravi-print/2026-01/invoice");
    expect(inv.status).toBe(200);
    expect(inv.data).toContain("INVOICE");
    expect(inv.data).toContain("Festival discount");
    expect(inv.data).toContain("399.00");

    // the shop gets its own signed invoice link; a guessed link is refused
    const lic = (await shopSync(client())).data;
    const link = new URL(lic.bills[0].invoice_url);
    const pub = client();
    expect((await pub("GET", link.pathname + link.search, undefined, { admin: false })).status).toBe(200);
    expect((await pub("GET", link.pathname + "?t=guess", undefined, { admin: false })).status).toBe(404);
    expect(lic.recent_bills[0].invoice_url).toContain("/invoice/ravi-print/2026-01");

    await o("POST", "/api/super/bills/ravi-print/2026-01", { action: "paid", ref: "UTR9" });
    expect((await o("POST", "/api/super/bills/ravi-print/2026-01", { action: "edit", amount_paise: 1, note: "x" })).status).toBe(400);
    expect((await o("GET", "/api/super/bills/ravi-print/2026-01/invoice")).data).toContain("RECEIPT");
    expect((await o("POST", "/api/super/bills/ravi-print/2026-01", { action: "reminded", via: "whatsapp" })).status).toBe(200);
  });

  it("CSV exports open in Excel and can't run formulas", async () => {
    const o = await owner();
    await makeDueBill();
    await shopSync(client(), { name: "=HYPERLINK(\"x\")" });
    const shops = await o("GET", "/api/super/export/shops.csv");
    expect(shops.status).toBe(200);
    expect(shops.headers.get("content-type")).toContain("text/csv");
    expect(shops.data).toContain("'=HYPERLINK");                 // neutralised
    expect((await o("GET", "/api/super/export/bills.csv")).data).toContain("INV-202601-ravi-print");
    expect((await o("GET", "/api/super/export/orders.csv")).status).toBe(200);
  });
});

describe("app versions and updates", () => {
  it("old versions are flagged and get the update; new ones don't", async () => {
    const o = await owner();
    const sha = "a".repeat(64);
    expect((await o("POST", "/api/super/settings", { latest_version: "4.2.0", update_url: "http://x" })).status).toBe(400);
    expect((await o("POST", "/api/super/settings", { latest_version: "4.2.0", update_url: "https://example.com/QRPrintShop.exe",
      update_sha256: sha, auto_update: "1" })).status).toBe(200);
    const old = (await shopSync(client(), { version: "4.0.0" })).data;
    expect(old.update).toEqual({ version: "4.2.0", url: "https://example.com/QRPrintShop.exe", sha256: sha, notes: "", auto: true });
    const ov = (await o("GET", "/api/super/overview")).data;
    expect(ov.shops.outdated).toBe(1);
    expect((await o("GET", "/api/super/shops")).data.shops[0].outdated).toBe(true);
    const fresh = (await shopSync(client(), { version: "4.2.0" })).data;
    expect(fresh.update).toBeNull();
    expect(billing.versionLess("4.10.0", "4.9.9")).toBe(false);
    expect(billing.versionLess("", "4.0.0")).toBe(true);
  });
});

describe("shops pay their bill online", () => {
  it("only a payment signed by Razorpay for THIS bill marks it paid", async () => {
    await makeDueBill();
    const shop = client();
    expect((await shop("POST", "/api/shop/bill-order", { shop_id: "ravi-print", secret: SECRET, period: "2026-01" }, { admin: false })).status).toBe(400);
    env.PLATFORM_RAZORPAY_KEY_ID = "rzp_test_k";
    env.PLATFORM_RAZORPAY_KEY_SECRET = "rzp_secret";
    expect((await shopSync(client())).data.online_bill_pay).toBe(true);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      expect(String(url)).toBe("https://api.razorpay.com/v1/orders");
      expect(JSON.parse(init.body).amount).toBe(49900);
      return new Response(JSON.stringify({ id: "order_ABC", amount: 49900 }), { status: 200 });
    }));
    const ord = (await shop("POST", "/api/shop/bill-order", { shop_id: "ravi-print", secret: SECRET, period: "2026-01" }, { admin: false })).data;
    expect(ord).toMatchObject({ key_id: "rzp_test_k", order_id: "order_ABC", amount: 49900 });

    const pay = { shop_id: "ravi-print", secret: SECRET, period: "2026-01", razorpay_order_id: "order_ABC", razorpay_payment_id: "pay_1" };
    expect((await shop("POST", "/api/shop/bill-paid", { ...pay, razorpay_signature: "forged" }, { admin: false })).status).toBe(400);
    expect((await shop("POST", "/api/shop/bill-paid", { ...pay, razorpay_order_id: "order_OTHER",
      razorpay_signature: await hmacSha256Hex("rzp_secret", "order_OTHER|pay_1") }, { admin: false })).status).toBe(400);
    expect((await shop("POST", "/api/shop/bill-paid", { ...pay, secret: "x".repeat(48),
      razorpay_signature: await hmacSha256Hex("rzp_secret", "order_ABC|pay_1") }, { admin: false })).status).toBe(403);
    const ok = await shop("POST", "/api/shop/bill-paid", { ...pay,
      razorpay_signature: await hmacSha256Hex("rzp_secret", "order_ABC|pay_1") }, { admin: false });
    expect(ok.data).toEqual({ ok: true, status: "paid" });
    const bill = await db.one("SELECT status, ref FROM bills WHERE shop_id='ravi-print'");
    expect(bill).toEqual({ status: "paid", ref: "pay_1" });
  });
});

describe("releases from GitHub: pilots first, then everyone, and /download", () => {
  const SHA = "b".repeat(64);
  const gh = [
    { tag_name: "v4.3.0", draft: false, prerelease: false, published_at: "2026-12-10T10:00:00Z",
      body: `SHA256: ${SHA}\n\nCard photos fixed`,
      assets: [{ name: "QRPrintShop.exe", browser_download_url: "https://github.com/o/r/releases/download/v4.3.0/QRPrintShop.exe" },
        { name: "QRPrintShop.zip", browser_download_url: "https://github.com/o/r/releases/download/v4.3.0/QRPrintShop.zip" }] },
    { tag_name: "v4.2.0", draft: false, published_at: "2026-12-03T10:00:00Z", body: "first",
      assets: [{ name: "QRPrintShop.exe", digest: `sha256:${"c".repeat(64)}`, browser_download_url: "https://github.com/o/r/releases/download/v4.2.0/QRPrintShop.exe" }] },
    { tag_name: "v9.9.9", draft: true, body: `SHA256: ${SHA}`, assets: [] },
    { tag_name: "v5.0.0", draft: false, body: "no exe, no checksum", assets: [] },
  ];

  it("pilot shop gets the newest; others only after 'Send to all'; /download follows", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls++;
      expect(String(url)).toContain("api.github.com/repos/");
      return new Response(JSON.stringify(gh), { status: 200 });
    }));
    const pilot = client(), other = client();
    await pilot("POST", "/api/shop/sync", { shop_id: "pilot-shop", secret: SECRET, version: "4.2.0" }, { admin: false });
    await other("POST", "/api/shop/sync", { shop_id: "other-shop", secret: SECRET, version: "4.2.0" }, { admin: false });
    const o = await owner();
    expect((await o("POST", "/api/super/shops/pilot-shop", { channel: "beta" })).status).toBe(200);

    const rel = (await o("GET", "/api/super/releases")).data;
    expect(rel.releases.map((r) => r.version)).toEqual(["4.3.0", "4.2.0"]);          // drafts / no checksum ignored
    expect(rel.releases[1].sha256).toBe("c".repeat(64));                               // from GitHub's asset digest

    const p = (await pilot("POST", "/api/shop/sync", { shop_id: "pilot-shop", secret: SECRET, version: "4.2.0" }, { admin: false })).data;
    expect(p.update).toMatchObject({ version: "4.3.0", sha256: SHA });
    const x = (await other("POST", "/api/shop/sync", { shop_id: "other-shop", secret: SECRET, version: "4.2.0" }, { admin: false })).data;
    expect(x.update).toBeNull();                                                        // not yet for everyone

    expect((await o("POST", "/api/super/releases/promote", { version: "7.0.0" })).status).toBe(404);
    expect((await o("POST", "/api/super/releases/promote", { version: "4.3.0" })).status).toBe(200);
    const y = (await other("POST", "/api/shop/sync", { shop_id: "other-shop", secret: SECRET, version: "4.2.0" }, { admin: false })).data;
    expect(y.update).toMatchObject({ version: "4.3.0", url: gh[0].assets[0].browser_download_url, sha256: SHA });

    const dl = await client()("GET", "/download", undefined, { admin: false });
    expect(dl.status).toBe(302);
    expect(dl.headers.get("location")).toBe(gh[0].assets[0].browser_download_url);
    expect((await client()("GET", "/download/zip", undefined, { admin: false })).headers.get("location")).toContain("QRPrintShop.zip");
    expect(calls).toBeLessThanOrEqual(3);                                               // cached, not every sync
    const staff = client();
    await o("POST", "/api/super/admins", { username: "ravi", role: "staff", password: "staff-pass-123" });
    await staff("POST", "/api/super/login", { username: "ravi", password: "staff-pass-123" });
    expect((await staff("POST", "/api/super/releases/promote", { version: "4.2.0" })).status).toBe(403);
  });

  it("GitHub down: keeps working with what it had", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 403 })));
    const o = await owner();
    const rel = (await o("GET", "/api/super/releases?refresh=1")).data;
    expect(rel.releases).toEqual([]);
    expect(rel.error).toContain("GitHub API 403");
    expect((await client()("GET", "/download", undefined, { admin: false })).status).toBe(404);
  });

  it("API refused (shared Cloudflare address): release.json from github.com still works", async () => {
    const sha = "d".repeat(64);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("api.github.com")) return new Response("rate limited", { status: 403 });
      expect(String(url)).toBe("https://github.com/hutsonwallacemap/QR-PRINT-SCANNER/releases/latest/download/release.json");
      return new Response("﻿" + JSON.stringify({ version: "4.3.1", sha256: sha, notes: "Fix", exe: "QRPrintShop.exe", zip: "QRPrintShop.zip" }));
    }));
    const pilot = client();
    await pilot("POST", "/api/shop/sync", { shop_id: "pilot-shop", secret: SECRET, version: "4.2.0" }, { admin: false });
    const o = await owner();
    await o("POST", "/api/super/shops/pilot-shop", { channel: "beta" });
    const rel = (await o("GET", "/api/super/releases?refresh=1")).data;
    expect(rel.releases.map((r) => [r.version, r.sha256])).toEqual([["4.3.1", sha]]);
    expect(rel.releases[0].url).toBe("https://github.com/hutsonwallacemap/QR-PRINT-SCANNER/releases/download/v4.3.1/QRPrintShop.exe");
    const p = (await pilot("POST", "/api/shop/sync", { shop_id: "pilot-shop", secret: SECRET, version: "4.2.0" }, { admin: false })).data;
    expect(p.update).toMatchObject({ version: "4.3.1", sha256: sha });
    expect((await o("POST", "/api/super/releases/promote", { version: "4.3.1" })).status).toBe(200);
    const dl = await client()("GET", "/download", undefined, { admin: false });
    expect(dl.headers.get("location")).toBe(rel.releases[0].url);
  });
});
