// Platform HTTP API (port of cloud/api.py) - framework-free so it runs on Cloudflare
// Workers and in Node tests. handle(request, { db, env, assets, now }) -> Response.

import qrcode from "qrcode-generator";
import * as billing from "./billing.js";
import { getSetting, setSetting } from "./db.js";
import { newest, releases, releasesRepo } from "./releases.js";
import {
  checkPassword, hashPassword, hmacSha256Hex, newTotpSecret, randomHex, safeEqual, sha256Hex, totpUri, totpVerify,
} from "./crypto.js";

export const ONLINE_AFTER = 900;   // shop app syncs every 5 min (and at once when its link changes)
const SESSION_HOURS = 12;
const COOKIE = "qp_super";
const SHOP_ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const USER_RE = /^[a-z0-9][a-z0-9._-]{2,30}$/;
const NO_STORE = { "Cache-Control": "no-store" };
const ROLES = { viewer: 1, staff: 2, owner: 3 };
const OWNER = "owner";

class HttpError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...headers } });
const html = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE, ...headers } });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const validTarget = (url) => {
  try { const u = new URL(url); return u.protocol === "https:" && !!u.hostname && !u.username; } catch { return false; }
};
const clientIp = (req) =>
  req.headers.get("cf-connecting-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
const cookie = (req, name) => {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
};
const str = (v, max) => String(v ?? "").slice(0, max);
const int = (v) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? n : 0; };
const rupees = (paise) => "₹" + (Number(paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const OFFLINE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shop offline</title><meta http-equiv="refresh" content="15"></head>
<body style="font-family:system-ui,sans-serif;background:#f6f7fb;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center">
<div style="max-width:380px;background:#fff;border-radius:18px;padding:32px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
<div style="font-size:44px">&#128424;</div><h2 style="margin:8px 0">The print shop is offline</h2>
<p style="color:#555">The shop's computer is switched off or not connected to the internet. Please ask at the
counter. This page retries by itself.</p></div></body></html>`;

const HOME = "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>" +
  "<title>QR Print Shop</title><body style='font-family:system-ui;padding:40px;text-align:center'>" +
  "<h2>QR Print Shop</h2><p>Scan the QR code at your print shop to print from your phone.</p></body>";

export async function handle(req, ctx) {
  try {
    return await route(req, ctx);
  } catch (e) {
    if (e instanceof HttpError) return json({ detail: e.message }, e.status);
    console.error(e);
    return json({ detail: "Server error" }, 500);
  }
}

async function body(req) {
  try { return (await req.json()) || {}; } catch { throw new HttpError(400, "Invalid JSON body"); }
}

/** Optional lock: SUPER_ALLOWED_IPS="1.2.3.4, 5.6.7.8" lets only those addresses reach the admin panel. */
function allowedIp(req, env) {
  const list = String(env.SUPER_ALLOWED_IPS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return !list.length || list.includes(clientIp(req));
}

async function route(req, ctx) {
  const { db, env } = ctx;
  const now = ctx.now ? ctx.now() : Date.now() / 1000;
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const M = req.method;
  let m;

  // ── public ──
  if (M === "GET" && path === "/") return html(HOME);
  if (M === "GET" && path === "/healthz") {
    return json({ ok: true, role: "registry", platform: true, host: "cloudflare", storage: ctx.storage || "postgres" });
  }
  if (M === "GET" && (m = path.match(/^\/s\/([^/]+)$/))) {
    const row = await db.one("SELECT target_url, url_updated_at FROM shops WHERE shop_id=$1", [m[1].toLowerCase()]);
    if (row && row.target_url && now - row.url_updated_at < ONLINE_AFTER) {
      return new Response(null, { status: 307, headers: { Location: row.target_url, ...NO_STORE } });
    }
    return html(OFFLINE, 503);
  }
  if (M === "GET" && (m = path.match(/^\/invoice\/([^/]+)\/(\d{4}-\d{2})$/))) {
    // shop's own invoice / receipt link (signed, so nobody can read another shop's bill)
    const [shopId, period] = [decodeURIComponent(m[1]), m[2]];
    if (!safeEqual(url.searchParams.get("t") || "", await invoiceToken(db, shopId, period))) {
      return html("<h3>Invoice link is not valid.</h3>", 404);
    }
    return invoicePage(db, shopId, period);
  }

  if (M === "GET" && (path === "/download" || path === "/download/zip")) {
    const cfg = await billing.settings(db);
    const list = await releases(db, env, now, { repo: releasesRepo(env, cfg) });
    const rel = list.find((r) => r.version === cfg.latest_version) || newest(list);
    const target = path === "/download/zip" ? (rel && rel.zip_url) : (cfg.update_url && (!rel || rel.version === cfg.latest_version)
      ? cfg.update_url : rel && rel.url);
    if (!target) return html("<h3>No download is published yet.</h3>", 404);
    return new Response(null, { status: 302, headers: { Location: target, ...NO_STORE } });
  }

  // ── shop app ──
  if (M === "POST" && path === "/api/registry/heartbeat") return heartbeat(await body(req), db, now);
  if (M === "POST" && path === "/api/shop/sync") return sync(await body(req), db, env, now, url.origin);
  if (M === "POST" && path === "/api/shop/claim-paid") return claimPaid(await body(req), db, now);
  if (M === "POST" && path === "/api/shop/bill-order") return billOrder(await body(req), db, env, now);
  if (M === "POST" && path === "/api/shop/bill-paid") return billPaid(await body(req), db, env, now, clientIp(req));

  // ── super admin ──
  if (path === "/super" || path.startsWith("/api/super/")) {
    if (!allowedIp(req, env)) return json({ detail: "Not allowed from this network." }, 403);
  }
  if (M === "GET" && path === "/super") {
    if (!ctx.assets) return html("<h1>Admin panel files missing</h1>", 500);
    const page = await ctx.assets.fetch(new URL("/super-static/super.html", url));
    return new Response(page.body, {
      status: page.status,
      headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE, "X-Frame-Options": "DENY",
        "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "same-origin" },
    });
  }
  if (path.startsWith("/api/super/")) return superApi(req, ctx, path, M, now);

  return json({ detail: "Not Found" }, 404);
}

// ── shops: identity ───────────────────────────────────────────────────

async function claimShop(db, shopId, secret, now) {
  const sid = String(shopId || "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!SHOP_ID_RE.test(sid)) throw new HttpError(400, "Invalid shop ID (3-40 letters, numbers, hyphens).");
  if (String(secret || "").length < 16) throw new HttpError(400, "Missing shop secret. Please update QR Print Shop.");
  const hash = await sha256Hex(secret);
  let shop = await db.one("SELECT * FROM shops WHERE shop_id=$1", [sid]);
  if (shop) {
    if (!safeEqual(shop.secret_hash, hash)) {
      throw new HttpError(403, "This shop ID belongs to another shop. Choose a different shop ID.");
    }
    return shop;
  }
  const cfg = await billing.settings(db);
  await db.run(
    "INSERT INTO shops(shop_id, secret_hash, first_seen, last_seen, trial_ends) VALUES($1,$2,$3,$4,$5) " +
    "ON CONFLICT (shop_id) DO NOTHING",
    [sid, hash, now, now, now + Number(cfg.trial_days) * billing.DAY]);
  shop = await db.one("SELECT * FROM shops WHERE shop_id=$1", [sid]);
  if (!shop || !safeEqual(shop.secret_hash, hash)) throw new HttpError(403, "This shop ID belongs to another shop.");
  return shop;
}

async function heartbeat(b, db, now) {
  if (!validTarget(b.target_url)) throw new HttpError(400, "Target must be an https:// address.");
  const shop = await claimShop(db, b.shop_id, b.secret, now);
  const name = str(b.shop_name, 80);
  await db.run(
    "UPDATE shops SET target_url=$1, url_updated_at=$2, last_seen=$2, name=CASE WHEN $3<>'' THEN $3 ELSE name END " +
    "WHERE shop_id=$4", [String(b.target_url).replace(/\/+$/, ""), now, name, shop.shop_id]);
  return json({ ok: true });
}

async function sync(b, db, env, now, origin) {
  let shop = await claimShop(db, b.shop_id, b.secret, now);
  const sets = ["name=$1", "phone=$2", "address=$3", "version=$4", "info=$5", "last_seen=$6"];
  const params = [str(b.name, 80), str(b.phone, 30), str(b.address, 120), str(b.version, 20),
    JSON.stringify(b.info || {}).slice(0, 20000), now];
  if (b.target_url && validTarget(b.target_url)) {
    sets.push("target_url=$7", "url_updated_at=$6");
    params.push(String(b.target_url).replace(/\/+$/, ""));
  }
  params.push(shop.shop_id);
  await db.run(`UPDATE shops SET ${sets.join(", ")} WHERE shop_id=$${params.length}`, params);

  const orders = Array.isArray(b.orders) ? b.orders.slice(0, 500) : [];
  if (orders.length) {
    // One multi-row upsert (one round trip) instead of one query per order.
    const cols = 14, values = [], p = [];
    orders.forEach((o, i) => {
      values.push(`(${Array.from({ length: cols }, (_, j) => `$${i * cols + j + 1}`).join(",")})`);
      p.push(shop.shop_id, str(o.order_id, 40), int(o.token), str(o.day, 10), Number(o.created_at) || 0,
        str(o.status, 20), str(o.pay_method, 20), o.paid ? 1 : 0, Math.max(0, int(o.amount_paise)),
        Math.max(0, int(o.bw_sides)), Math.max(0, int(o.color_sides)), Math.max(0, int(o.sheets)),
        Math.max(0, int(o.files)), o.two_sided ? 1 : 0);
    });
    await db.run(
      "INSERT INTO shop_orders(shop_id, order_id, token, day, created_at, status, pay_method, paid, amount_paise, " +
      `bw_sides, color_sides, sheets, files, two_sided) VALUES ${values.join(",")} ` +
      "ON CONFLICT (shop_id, order_id) DO UPDATE SET status=excluded.status, paid=excluded.paid, " +
      "amount_paise=excluded.amount_paise, bw_sides=excluded.bw_sides, color_sides=excluded.color_sides, " +
      "sheets=excluded.sheets, files=excluded.files, two_sided=excluded.two_sided, pay_method=excluded.pay_method", p);
  }
  const cfg = await billing.settings(db);
  shop = await db.one("SELECT * FROM shops WHERE shop_id=$1", [shop.shop_id]);
  shop = await billing.applyDefaultPlan(db, shop, cfg, now);
  await billing.ensureBills(db, shop, cfg, now);
  const lic = await billing.licence(db, shop, cfg, now);
  lic.received = orders.length;
  lic.online_bill_pay = platformRazorpay(env) !== null;
  if (shop.channel === "beta") {          // pilot shop: newest release straight from GitHub
    const rel = newest(await releases(db, env, now, { repo: releasesRepo(env, cfg) }));
    if (rel && billing.versionLess(shop.version, rel.version)) {
      lic.update = { version: rel.version, url: rel.url, sha256: rel.sha256, notes: rel.notes, auto: cfg.auto_update === "1" };
    }
  }
  // invoices / receipts for the shop's dashboard (unpaid bills + the last 6 months)
  for (const bl of lic.bills) bl.invoice_url = origin + await invoicePath(db, shop.shop_id, bl.period);
  const recent = await db.all("SELECT period, amount_paise, status, paid_at FROM bills WHERE shop_id=$1 " +
    "ORDER BY period DESC LIMIT 6", [shop.shop_id]);
  for (const r of recent) r.invoice_url = origin + await invoicePath(db, shop.shop_id, r.period);
  lic.recent_bills = recent;
  return json(lic);
}

async function claimPaid(b, db, now) {
  const shop = await claimShop(db, b.shop_id, b.secret, now);
  const ref = String(b.ref || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 30) || "claimed";
  const n = await db.run("UPDATE bills SET claimed_ref=$1, claimed_at=$2 WHERE shop_id=$3 AND period=$4 AND status='due'",
    [ref, now, shop.shop_id, str(b.period, 7)]);
  if (!n) throw new HttpError(404, "No unpaid bill for that month.");
  return json({ ok: true });
}

// ── shops pay their bill online (the platform owner's Razorpay account) ──

function platformRazorpay(env) {
  const id = String(env.PLATFORM_RAZORPAY_KEY_ID || "").trim();
  const secret = String(env.PLATFORM_RAZORPAY_KEY_SECRET || "").trim();
  return id && secret ? { id, secret } : null;
}

async function razorpayCall(rz, method, path, payload) {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { Authorization: "Basic " + btoa(`${rz.id}:${rz.secret}`), "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(502, `Razorpay: ${(data.error && data.error.description) || res.status}`);
  return data;
}

async function billOrder(b, db, env, now) {
  const shop = await claimShop(db, b.shop_id, b.secret, now);
  const rz = platformRazorpay(env);
  if (!rz) throw new HttpError(400, "Online bill payment is not set up. Please pay by UPI.");
  const bill = await db.one("SELECT * FROM bills WHERE shop_id=$1 AND period=$2", [shop.shop_id, str(b.period, 7)]);
  if (!bill || bill.status !== "due") throw new HttpError(404, "No unpaid bill for that month.");
  const order = await razorpayCall(rz, "POST", "/orders", {
    amount: Number(bill.amount_paise), currency: "INR", receipt: `bill-${shop.shop_id}-${bill.period}`.slice(0, 40),
    notes: { shop_id: shop.shop_id, period: bill.period },
  });
  await db.run("UPDATE bills SET pay_order_id=$1 WHERE shop_id=$2 AND period=$3", [order.id, shop.shop_id, bill.period]);
  const cfg = await billing.settings(db);
  return json({ key_id: rz.id, order_id: order.id, amount: Number(bill.amount_paise),
    name: cfg.biz_name || "QR Print Shop", description: `Bill for ${bill.period}` });
}

async function billPaid(b, db, env, now, ip) {
  const shop = await claimShop(db, b.shop_id, b.secret, now);
  const rz = platformRazorpay(env);
  if (!rz) throw new HttpError(400, "Online bill payment is not set up.");
  const bill = await db.one("SELECT * FROM bills WHERE shop_id=$1 AND period=$2", [shop.shop_id, str(b.period, 7)]);
  if (!bill) throw new HttpError(404, "Bill not found.");
  if (bill.status === "paid") return json({ ok: true, status: "paid" });
  const orderId = str(b.razorpay_order_id, 60), paymentId = str(b.razorpay_payment_id, 60);
  if (!bill.pay_order_id || orderId !== bill.pay_order_id) throw new HttpError(400, "This payment is not for this bill.");
  const expected = await hmacSha256Hex(rz.secret, `${orderId}|${paymentId}`);
  if (!safeEqual(expected, String(b.razorpay_signature || ""))) throw new HttpError(400, "Payment could not be verified.");
  await db.run("UPDATE bills SET status='paid', paid_at=$1, ref=$2 WHERE shop_id=$3 AND period=$4 AND status='due'",
    [now, paymentId, shop.shop_id, bill.period]);
  await audit(db, `shop:${shop.shop_id}`, ip, "bill_paid_online", `${shop.shop_id}/${bill.period}`,
    `${rupees(bill.amount_paise)} ${paymentId}`, now);
  return json({ ok: true, status: "paid" });
}

// ── invoices ──────────────────────────────────────────────────────────

async function invoiceKey(db) {
  let key = await getSetting(db, "invoice_key", "");
  if (!key) { key = randomHex(24); await setSetting(db, "invoice_key", key); }
  return key;
}
async function invoiceToken(db, shopId, period) {
  return (await hmacSha256Hex(await invoiceKey(db), `${shopId}|${period}`)).slice(0, 32);
}
async function invoicePath(db, shopId, period) {
  return `/invoice/${encodeURIComponent(shopId)}/${period}?t=${await invoiceToken(db, shopId, period)}`;
}

async function invoicePage(db, shopId, period) {
  const bill = await db.one("SELECT * FROM bills WHERE shop_id=$1 AND period=$2", [shopId, period]);
  const shop = await db.one("SELECT shop_id, name, phone, address FROM shops WHERE shop_id=$1", [shopId]);
  if (!bill || !shop) return html("<h3>Bill not found.</h3>", 404);
  const cfg = await billing.settings(db);
  const details = JSON.parse(bill.details || "{}");
  const lines = (details.lines || []).map((l) => `<tr><td>${esc(l.label)}</td><td class=r>${rupees(l.paise)}</td></tr>`).join("");
  const adjusted = bill.original_amount_paise !== null && bill.original_amount_paise !== undefined &&
    Number(bill.original_amount_paise) !== Number(bill.amount_paise);
  const date = (ts) => ts ? new Date(ts * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "—";
  const paid = bill.status === "paid";
  const title = paid ? "RECEIPT" : "INVOICE";
  const no = `INV-${period.replace("-", "")}-${shopId}`;
  const upi = !paid && cfg.upi_id ? billing.upiUri(cfg, Number(bill.amount_paise), `QRPrint ${shopId} ${period}`) : "";
  return html(`<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<meta name=robots content=noindex><title>${title} ${esc(no)}</title><style>
body{font:14px/1.5 system-ui,Segoe UI,Arial,sans-serif;color:#111;background:#f3f4f6;margin:0;padding:24px}
.sheet{max-width:760px;margin:0 auto;background:#fff;padding:36px;border-radius:10px;box-shadow:0 4px 20px rgba(0,0,0,.06)}
h1{margin:0;font-size:26px;letter-spacing:2px} .muted{color:#666} table{width:100%;border-collapse:collapse;margin:18px 0}
td,th{padding:8px;border-bottom:1px solid #e5e7eb;text-align:left} .r{text-align:right} .tot td{font-weight:700;font-size:16px;border-bottom:0}
.top{display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap} .stamp{display:inline-block;border:3px solid #16a34a;color:#16a34a;
padding:4px 14px;font-weight:800;border-radius:6px;transform:rotate(-6deg)} .due{border-color:#d97706;color:#d97706}
.bar{max-width:760px;margin:0 auto 12px;text-align:right} button{font:inherit;padding:8px 16px;border-radius:8px;border:0;background:#2563eb;color:#fff;cursor:pointer}
@media print{body{background:#fff;padding:0}.sheet{box-shadow:none}.bar{display:none}}
</style></head><body>
<div class=bar><button onclick="window.print()">Print / Save as PDF</button></div>
<div class=sheet>
<div class=top><div><h1>${title}</h1><div class=muted>${esc(no)}</div></div>
<div class=r><b>${esc(cfg.biz_name || "QR Print Shop")}</b><br>${esc(cfg.biz_address)}${cfg.biz_phone ? "<br>" + esc(cfg.biz_phone) : ""}
${cfg.biz_gstin ? "<br>GSTIN: " + esc(cfg.biz_gstin) : ""}</div></div>
<hr style="border:0;border-top:1px solid #e5e7eb;margin:20px 0">
<div class=top><div><div class=muted>Billed to</div><b>${esc(shop.name || shop.shop_id)}</b><br>${esc(shop.address)}
${shop.phone ? "<br>" + esc(shop.phone) : ""}<br><span class=muted>Shop ID: ${esc(shop.shop_id)}</span></div>
<div class=r><div class=muted>Month</div><b>${esc(period)}</b><div class=muted style="margin-top:6px">Invoice date</div>${date(bill.created_at)}
<div class=muted style="margin-top:6px">Due date</div>${date(bill.due_at)}</div></div>
<table><tr><th>Description</th><th class=r>Amount</th></tr>${lines}
${adjusted ? `<tr><td>Adjustment${bill.note ? " - " + esc(bill.note) : ""}</td><td class=r>${rupees(Number(bill.amount_paise) - Number(bill.original_amount_paise))}</td></tr>` : ""}
<tr class=tot><td>Total</td><td class=r>${rupees(bill.amount_paise)}</td></tr></table>
${paid ? `<p><span class=stamp>PAID</span> &nbsp; on ${date(bill.paid_at)}${bill.ref ? " · Ref " + esc(bill.ref) : ""}</p>`
    : bill.status === "waived" ? `<p><span class="stamp due">WAIVED</span></p>`
    : `<p><span class="stamp due">UNPAID</span></p>${cfg.upi_id ? `<p>Pay by UPI to <b>${esc(cfg.upi_id)}</b> (${esc(cfg.upi_name || "")}).<br>
<a href="${esc(upi)}">Open UPI app</a></p>` : ""}`}
<p class=muted style="margin-top:28px;font-size:12px">QR Print Shop platform subscription. This is a computer-generated document.</p>
</div></body></html>`, 200, { "X-Robots-Tag": "noindex" });
}

// ── super admin: logins, roles, sessions, audit ───────────────────────

async function signingSecret(env) {
  return env.SUPERADMIN_SECRET || (await sha256Hex("qp-super:" + (env.SUPERADMIN_PASSWORD || "")));
}

async function audit(db, username, ip, action, target = "", detail = "", now = Date.now() / 1000) {
  try {
    await db.run("INSERT INTO admin_audit(at, username, ip, action, target, detail) VALUES($1,$2,$3,$4,$5,$6)",
      [now, str(username, 60), str(ip, 60), str(action, 60), str(target, 120), str(detail, 500)]);
  } catch (e) { console.error("audit failed", e && e.message); }
}

async function startSession(db, env, username, ip, now) {
  const id = randomHex(24);
  await db.run("INSERT INTO admin_sessions(id, username, created_at, expires_at, ip) VALUES($1,$2,$3,$4,$5)",
    [id, username, now, now + SESSION_HOURS * 3600, str(ip, 60)]);
  await db.run("DELETE FROM admin_sessions WHERE expires_at<$1", [now - 86400]);
  return `${id}.${await hmacSha256Hex(await signingSecret(env), id)}`;
}

/** The logged-in admin, or null. The cookie is signed AND must match a live (not logged-out) session. */
async function currentAdmin(req, db, env, now) {
  if (!env.SUPERADMIN_PASSWORD) return null;
  const [id, sig] = cookie(req, COOKIE).split(".");
  if (!id || !sig || !safeEqual(sig, await hmacSha256Hex(await signingSecret(env), id))) return null;
  const s = await db.one("SELECT * FROM admin_sessions WHERE id=$1", [id]);
  if (!s || Number(s.revoked) || !(Number(s.expires_at) > now)) return null;
  if (s.username === OWNER) return { username: OWNER, name: "Owner", role: "owner", session: id };
  const u = await db.one("SELECT username, name, role, active FROM admins WHERE username=$1", [s.username]);
  if (!u || !Number(u.active)) return null;
  return { username: u.username, name: u.name, role: u.role, session: id };
}

async function requireAdmin(req, ctx, now, minRole = "viewer") {
  const me = await currentAdmin(req, ctx.db, ctx.env, now);
  if (!me) throw new HttpError(401, "Please log in.");
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers.get("x-admin") !== "1") {
    throw new HttpError(403, "Missing admin header.");
  }
  if ((ROLES[me.role] || 0) < ROLES[minRole]) throw new HttpError(403, "Your role can't do this. Ask the owner.");
  return me;
}

async function ownerTotp(db, env) {
  return (env.SUPERADMIN_TOTP_SECRET || "").trim() || (await getSetting(db, "owner_totp_secret", ""));
}

const sessionCookie = (req, value, maxAge) => {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure}`;
};

function shopRow(shop, lic, now, cfg) {
  return {
    shop_id: shop.shop_id, name: shop.name, phone: shop.phone, address: shop.address,
    version: shop.version, first_seen: shop.first_seen, last_seen: shop.last_seen, channel: shop.channel || "stable",
    outdated: Boolean(cfg && cfg.latest_version && billing.versionLess(shop.version, cfg.latest_version)),
    online: now - shop.last_seen < ONLINE_AFTER,
    mobile_link: Boolean(shop.target_url) && now - shop.url_updated_at < ONLINE_AFTER,
    status: lic.status, message: lic.message, plan: lic.plan, this_month: lic.this_month,
    unpaid_paise: lic.bills.reduce((a, b) => a + b.amount_paise, 0),
    claimed: lic.bills.some((b) => b.claimed),
    override: shop.override, notes: shop.notes, info: JSON.parse(shop.info || "{}"),
  };
}

/** Every shop with its licence, in 4 queries total (fast with hundreds of shops). */
async function allShops(db, now) {
  const cfg = await billing.settings(db);
  const shops = await db.all("SELECT * FROM shops ORDER BY last_seen DESC");
  const unpaid = await db.all("SELECT * FROM bills WHERE status='due' ORDER BY period");
  const [start, end] = billing.monthBounds(billing.periodOf(now));
  const used = await billing.usageByShop(db, start, end);
  const bills = {};
  for (const b of unpaid) (bills[b.shop_id] ||= []).push(b);
  const out = [];
  for (let s of shops) {
    s = await billing.applyDefaultPlan(db, s, cfg, now); // writes only when a trial just ended
    out.push(shopRow(s, billing.licenceFrom(s, cfg, now, bills[s.shop_id] || [], used[s.shop_id]), now, cfg));
  }
  return out;
}

async function series(db, shopId, days, now) {
  const start = billing.dayOf(now - (days - 1) * billing.DAY);
  const params = [start];
  let where = "day>=$1";
  if (shopId) { where += " AND shop_id=$2"; params.push(shopId); }
  const rows = await db.all(
    "SELECT day, COUNT(*)::float8 AS orders, " +
    "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides+color_sides ELSE 0 END),0)::float8 AS sides, " +
    "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0)::float8 AS paid_paise " +
    `FROM shop_orders WHERE ${where} GROUP BY day ORDER BY day`, params);
  const by = Object.fromEntries(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = billing.dayOf(now - (days - 1 - i) * billing.DAY);
    const r = by[d] || {};
    out.push({ day: d, orders: r.orders || 0, sides: r.sides || 0, paid_paise: r.paid_paise || 0 });
  }
  return out;
}

const csvCell = (v) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;              // spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (name, header, rows) => new Response(
  "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n"),
  { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, ...NO_STORE } });
const istDate = (ts) => ts ? new Date((Number(ts) + 19800) * 1000).toISOString().slice(0, 16).replace("T", " ") : "";

async function superApi(req, ctx, path, M, now) {
  const { db, env } = ctx;
  const ip = clientIp(req);
  let m;

  if (M === "GET" && path === "/api/super/session") {
    const me = await currentAdmin(req, db, env, now);
    let two = false;
    if (me) two = me.username === OWNER ? Boolean(await ownerTotp(db, env))
      : Boolean((await db.one("SELECT totp_secret FROM admins WHERE username=$1", [me.username]) || {}).totp_secret);
    return json({
      logged_in: Boolean(me), configured: Boolean(env.SUPERADMIN_PASSWORD), two_step: two,
      two_step_in_cloudflare: Boolean((env.SUPERADMIN_TOTP_SECRET || "").trim()),
      me: me ? { username: me.username, name: me.name, role: me.role } : null,
    });
  }

  if (M === "POST" && path === "/api/super/login") {
    const b = await body(req);
    const pw = env.SUPERADMIN_PASSWORD || "";
    if (!pw) throw new HttpError(400, "Set SUPERADMIN_PASSWORD in Cloudflare → Worker → Settings → Variables and Secrets.");
    const username = String(b.username || "").trim().toLowerCase() || OWNER;
    await db.run("DELETE FROM login_attempts WHERE at<$1", [now - 3600]);
    const byIp = await db.one("SELECT COUNT(*)::float8 AS n FROM login_attempts WHERE ip=$1 AND at>$2", [ip, now - 600]);
    const byUser = await db.one("SELECT COUNT(*)::float8 AS n FROM login_attempts WHERE ip=$1 AND at>$2", [`u:${username}`, now - 900]);
    if ((byIp && byIp.n >= 6) || (byUser && byUser.n >= 10)) throw new HttpError(429, "Too many wrong attempts. Wait 10 minutes.");
    const fail = async (msg, reason) => {
      await db.run("INSERT INTO login_attempts(ip, at) VALUES($1,$2), ($3,$2)", [ip, now, `u:${username}`]);
      await audit(db, username, ip, "login_failed", "", reason, now);
      throw new HttpError(401, msg);
    };
    let totp = "";
    if (username === OWNER) {
      if (!safeEqual(String(b.password || ""), pw)) await fail("Wrong username or password.", "password");
      totp = await ownerTotp(db, env);
    } else {
      const u = await db.one("SELECT * FROM admins WHERE username=$1", [username]);
      if (!u || !Number(u.active) || !(await checkPassword(b.password, u.pw_hash))) {
        await fail("Wrong username or password.", "password");
      }
      totp = u.totp_secret;
    }
    if (totp) {
      if (!b.code) throw new HttpError(401, "totp_required");
      if (!(await totpVerify(totp, b.code, now))) await fail("Wrong 6-digit code.", "2-step code");
    }
    if (username !== OWNER) await db.run("UPDATE admins SET last_login=$1 WHERE username=$2", [now, username]);
    const value = await startSession(db, env, username, ip, now);
    await audit(db, username, ip, "login", "", req.headers.get("user-agent") || "", now);
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(req, value, SESSION_HOURS * 3600) });
  }

  if (M === "POST" && path === "/api/super/logout") {
    const me = await currentAdmin(req, db, env, now);
    if (me) {
      await db.run("UPDATE admin_sessions SET revoked=1 WHERE id=$1", [me.session]);
      await audit(db, me.username, ip, "logout", "", "", now);
    }
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  const me = await requireAdmin(req, ctx, now, "viewer");
  const log = (action, target = "", detail = "") => audit(db, me.username, ip, action, target, detail, now);

  // ── my account ──
  if (M === "POST" && path === "/api/super/logout-all") {
    const b = await body(req);
    if (b.everyone && me.role === "owner") {
      await db.run("UPDATE admin_sessions SET revoked=1 WHERE revoked=0", []);
      await log("logout_everyone");
    } else {
      await db.run("UPDATE admin_sessions SET revoked=1 WHERE username=$1", [me.username]);
      await log("logout_all_devices");
    }
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(req, "", 0) });
  }
  if (M === "POST" && path === "/api/super/me/password") {
    if (me.username === OWNER) throw new HttpError(400, "The owner's password is changed in Cloudflare (SUPERADMIN_PASSWORD).");
    const b = await body(req);
    const u = await db.one("SELECT pw_hash FROM admins WHERE username=$1", [me.username]);
    if (!(await checkPassword(b.current, u.pw_hash))) throw new HttpError(400, "Current password is wrong.");
    if (String(b.new || "").length < 10) throw new HttpError(400, "New password: at least 10 characters.");
    await db.run("UPDATE admins SET pw_hash=$1 WHERE username=$2", [await hashPassword(b.new), me.username]);
    await db.run("UPDATE admin_sessions SET revoked=1 WHERE username=$1 AND id<>$2", [me.username, me.session]);
    await log("password_changed");
    return json({ ok: true });
  }
  if (M === "GET" && path === "/api/super/two-step-setup") {
    const secret = newTotpSecret();
    const qr = qrcode(0, "M");
    qr.addData(totpUri(secret, me.username === OWNER ? "Super admin" : `Admin ${me.username}`));
    qr.make();
    return json({ secret, qr: qr.createDataURL(6, 2), enabled: Boolean((env.SUPERADMIN_TOTP_SECRET || "").trim()) });
  }
  if (M === "POST" && path === "/api/super/two-step") {
    const b = await body(req);
    if (b.off) {
      if (me.username === OWNER) {
        if ((env.SUPERADMIN_TOTP_SECRET || "").trim()) throw new HttpError(400, "2-step is set in Cloudflare; remove SUPERADMIN_TOTP_SECRET there.");
        if (!safeEqual(String(b.password || ""), env.SUPERADMIN_PASSWORD)) throw new HttpError(400, "Password is wrong.");
        await setSetting(db, "owner_totp_secret", "");
      } else {
        const u = await db.one("SELECT pw_hash FROM admins WHERE username=$1", [me.username]);
        if (!(await checkPassword(b.password, u.pw_hash))) throw new HttpError(400, "Password is wrong.");
        await db.run("UPDATE admins SET totp_secret='' WHERE username=$1", [me.username]);
      }
      await log("two_step_off");
      return json({ ok: true, two_step: false });
    }
    const secret = String(b.secret || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
    if (secret.length < 16 || !(await totpVerify(secret, b.code, now))) {
      throw new HttpError(400, "That code doesn't match. Check the phone's time and try the newest code.");
    }
    if (me.username === OWNER) await setSetting(db, "owner_totp_secret", secret);
    else await db.run("UPDATE admins SET totp_secret=$1 WHERE username=$2", [secret, me.username]);
    await log("two_step_on");
    return json({ ok: true, two_step: true });
  }

  // ── team (owner only) ──
  if (path === "/api/super/admins" || path.startsWith("/api/super/admins/")) {
    await requireAdmin(req, ctx, now, "owner");
    if (M === "GET" && path === "/api/super/admins") {
      const rows = await db.all("SELECT username, name, role, active, created_at, last_login, totp_secret<>'' AS two_step " +
        "FROM admins ORDER BY username");
      const live = await db.all("SELECT username, COUNT(*)::float8 AS n FROM admin_sessions WHERE revoked=0 AND expires_at>$1 " +
        "GROUP BY username", [now]);
      const n = Object.fromEntries(live.map((r) => [r.username, r.n]));
      return json({ admins: rows.map((r) => ({ ...r, active: Boolean(Number(r.active)), two_step: Boolean(r.two_step), sessions: n[r.username] || 0 })),
        owner_sessions: n[OWNER] || 0 });
    }
    if (M === "POST" && path === "/api/super/admins") {
      const b = await body(req);
      const username = String(b.username || "").trim().toLowerCase();
      if (!USER_RE.test(username) || username === OWNER) throw new HttpError(400, "Username: 3-31 letters/numbers (not 'owner').");
      if (!(b.role in ROLES) || b.role === "owner") throw new HttpError(400, "Role must be staff or viewer.");
      if (String(b.password || "").length < 10) throw new HttpError(400, "Password: at least 10 characters.");
      const n = await db.run("INSERT INTO admins(username, name, role, pw_hash, created_at) VALUES($1,$2,$3,$4,$5) " +
        "ON CONFLICT (username) DO NOTHING", [username, str(b.name, 60), b.role, await hashPassword(b.password), now]);
      if (!n) throw new HttpError(400, "That username already exists.");
      await log("admin_added", username, b.role);
      return json({ ok: true });
    }
    if ((m = path.match(/^\/api\/super\/admins\/([^/]+)$/))) {
      const username = decodeURIComponent(m[1]);
      const u = await db.one("SELECT * FROM admins WHERE username=$1", [username]);
      if (!u) throw new HttpError(404, "No such team member.");
      if (M === "DELETE") {
        await db.run("DELETE FROM admins WHERE username=$1", [username]);
        await db.run("UPDATE admin_sessions SET revoked=1 WHERE username=$1", [username]);
        await log("admin_removed", username);
        return json({ ok: true });
      }
      if (M === "POST") {
        const b = await body(req);
        const changes = [];
        if ("name" in b) { await db.run("UPDATE admins SET name=$1 WHERE username=$2", [str(b.name, 60), username]); changes.push("name"); }
        if ("role" in b) {
          if (!(b.role in ROLES) || b.role === "owner") throw new HttpError(400, "Role must be staff or viewer.");
          await db.run("UPDATE admins SET role=$1 WHERE username=$2", [b.role, username]); changes.push(`role=${b.role}`);
        }
        let endSessions = false;
        if ("active" in b) {
          await db.run("UPDATE admins SET active=$1 WHERE username=$2", [b.active ? 1 : 0, username]);
          changes.push(b.active ? "enabled" : "disabled"); endSessions = !b.active;
        }
        if (b.password) {
          if (String(b.password).length < 10) throw new HttpError(400, "Password: at least 10 characters.");
          await db.run("UPDATE admins SET pw_hash=$1 WHERE username=$2", [await hashPassword(b.password), username]);
          changes.push("password reset"); endSessions = true;
        }
        if (b.reset_two_step) { await db.run("UPDATE admins SET totp_secret='' WHERE username=$1", [username]); changes.push("2-step reset"); }
        if (b.logout || endSessions) await db.run("UPDATE admin_sessions SET revoked=1 WHERE username=$1", [username]);
        await log("admin_changed", username, changes.join(", ") || "logged out");
        return json({ ok: true });
      }
    }
  }

  if (M === "GET" && path === "/api/super/audit") {
    await requireAdmin(req, ctx, now, "staff");
    const limit = Math.max(10, Math.min(int(new URL(req.url).searchParams.get("limit")) || 200, 1000));
    return json({ events: await db.all("SELECT * FROM admin_audit ORDER BY at DESC LIMIT $1", [limit]) });
  }

  // ── CSV exports (Excel) ──
  if (M === "GET" && (m = path.match(/^\/api\/super\/export\/(shops|bills|orders)\.csv$/))) {
    await log("export", m[1]);
    if (m[1] === "shops") {
      const shops = await allShops(db, now);
      return csv("shops.csv", ["Shop ID", "Name", "Phone", "Address", "Status", "Plan", "Version", "Last seen (IST)",
        "Orders this month", "Sides this month", "Sales this month (Rs)", "Unpaid (Rs)"],
        shops.map((s) => [s.shop_id, s.name, s.phone, s.address, s.status, s.plan.plan_type, s.version, istDate(s.last_seen),
          s.this_month.orders, s.this_month.bw_sides + s.this_month.color_sides, (s.this_month.paid_paise / 100).toFixed(2),
          (s.unpaid_paise / 100).toFixed(2)]));
    }
    if (m[1] === "bills") {
      const rows = await db.all("SELECT b.*, s.name FROM bills b JOIN shops s ON s.shop_id=b.shop_id ORDER BY b.period DESC, b.shop_id");
      return csv("bills.csv", ["Invoice", "Shop ID", "Shop", "Month", "Amount (Rs)", "Original (Rs)", "Status", "Due (IST)",
        "Paid (IST)", "Ref", "Note"],
        rows.map((b) => [`INV-${b.period.replace("-", "")}-${b.shop_id}`, b.shop_id, b.name, b.period,
          (b.amount_paise / 100).toFixed(2), b.original_amount_paise == null ? "" : (b.original_amount_paise / 100).toFixed(2),
          b.status, istDate(b.due_at), istDate(b.paid_at), b.ref, b.note]));
    }
    const q = new URL(req.url).searchParams;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(q.get("from") || "") ? q.get("from") : billing.dayOf(now - 30 * billing.DAY);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(q.get("to") || "") ? q.get("to") : billing.dayOf(now);
    const rows = await db.all("SELECT o.*, s.name FROM shop_orders o JOIN shops s ON s.shop_id=o.shop_id " +
      "WHERE o.day>=$1 AND o.day<=$2 ORDER BY o.created_at DESC LIMIT 50000", [from, to]);
    return csv(`orders-${from}-to-${to}.csv`, ["Shop ID", "Shop", "Day", "Time (IST)", "Token", "Status", "Payment", "Paid",
      "Amount (Rs)", "B&W sides", "Colour sides", "Sheets", "Files"],
      rows.map((o) => [o.shop_id, o.name, o.day, istDate(o.created_at), o.token, o.status, o.pay_method, o.paid ? "yes" : "no",
        (o.amount_paise / 100).toFixed(2), o.bw_sides, o.color_sides, o.sheets, o.files]));
  }

  if (M === "GET" && path === "/api/super/releases") {
    const cfg = await billing.settings(db);
    const repo = releasesRepo(env, cfg);
    const list = await releases(db, env, now, { force: new URL(req.url).searchParams.get("refresh") === "1", repo });
    const shops = await db.all("SELECT shop_id, name, version, channel, last_seen FROM shops ORDER BY name");
    let cache = {};
    try { cache = JSON.parse((await getSetting(db, "releases_cache", "{}")) || "{}"); } catch { cache = {}; }
    return json({ repo, releases: list, stable: cfg.latest_version, auto_update: cfg.auto_update === "1",
      shops: shops.map((s) => ({ ...s, online: now - s.last_seen < ONLINE_AFTER })), checked_at: cache.at || 0, error: cache.error || "" });
  }
  if (M === "POST" && path === "/api/super/releases/promote") {
    await requireAdmin(req, ctx, now, "owner");
    const b = await body(req);
    const cfg = await billing.settings(db);
    const rel = (await releases(db, env, now, { force: true, repo: releasesRepo(env, cfg) })).find((r) => r.version === String(b.version || ""));
    if (!rel) throw new HttpError(404, "That version is not published on GitHub (with QRPrintShop.exe and its SHA-256).");
    for (const [k, v] of [["latest_version", rel.version], ["update_url", rel.url], ["update_sha256", rel.sha256], ["update_notes", rel.notes]]) {
      await setSetting(db, k, v);
    }
    await log("release_to_all", rel.version, rel.url);
    return json({ ok: true, version: rel.version });
  }

  if (M === "GET" && path === "/api/super/overview") {
    const shops = await allShops(db, now);
    const [ps, pe] = billing.monthBounds(billing.periodOf(now));
    const totals = async (where, params) => {
      const r = await db.one("SELECT COUNT(*)::float8 AS orders, " +
        "COALESCE(SUM(CASE WHEN status='printed' THEN bw_sides+color_sides ELSE 0 END),0)::float8 AS sides, " +
        "COALESCE(SUM(CASE WHEN paid=1 THEN amount_paise ELSE 0 END),0)::float8 AS paid_paise " +
        `FROM shop_orders WHERE ${where}`, params);
      return { orders: 0, sides: 0, paid_paise: 0, ...(r || {}) };
    };
    const earned = await db.one("SELECT COALESCE(SUM(amount_paise),0)::float8 AS p FROM bills " +
      "WHERE status='paid' AND paid_at>=$1 AND paid_at<$2", [ps, pe]);
    const due = await db.one("SELECT COALESCE(SUM(amount_paise),0)::float8 AS p, COUNT(*)::float8 AS n FROM bills WHERE status='due'");
    const count = (st) => shops.filter((s) => s.status === st).length;
    const cfg = await billing.settings(db);
    return json({
      shops: { total: shops.length, online: shops.filter((s) => s.online).length, trial: count("trial"),
        active: count("active"), bill_due: count("bill_due") + count("grace"), suspended: count("suspended"),
        outdated: shops.filter((s) => s.outdated).length },
      latest_version: cfg.latest_version,
      today: await totals("day=$1", [billing.dayOf(now)]),
      month: await totals("created_at>=$1 AND created_at<$2", [ps, pe]),
      earned_month_paise: earned?.p || 0, due_paise: due?.p || 0, due_bills: due?.n || 0,
      claimed: shops.filter((s) => s.claimed),
      attention: shops.filter((s) => s.status === "grace" || s.status === "suspended" || s.outdated),
      series: await series(db, null, 30, now),
      me: { username: me.username, name: me.name, role: me.role },
    });
  }

  if (M === "GET" && path === "/api/super/shops") return json({ shops: await allShops(db, now) });

  if ((m = path.match(/^\/api\/super\/shops\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1]);
    if (M === "GET") {
      let s = await db.one("SELECT * FROM shops WHERE shop_id=$1", [id]);
      if (!s) throw new HttpError(404, "Shop not found");
      const cfg = await billing.settings(db);
      s = await billing.applyDefaultPlan(db, s, cfg, now);
      await billing.ensureBills(db, s, cfg, now);
      const bills = await db.all("SELECT * FROM bills WHERE shop_id=$1 ORDER BY period DESC", [id]);
      for (const b of bills) { b.details = JSON.parse(b.details || "{}"); b.invoice_path = await invoicePath(db, id, b.period); }
      const orders = await db.all("SELECT * FROM shop_orders WHERE shop_id=$1 ORDER BY created_at DESC LIMIT 60", [id]);
      return json({ shop: shopRow(s, await billing.licence(db, s, cfg, now), now, cfg), bills, orders,
        series: await series(db, id, 30, now), upi_id: cfg.upi_id });
    }
    if (M === "POST") {
      await requireAdmin(req, ctx, now, "staff");
      if (!(await db.one("SELECT 1 AS x FROM shops WHERE shop_id=$1", [id]))) throw new HttpError(404, "Shop not found");
      const b = await body(req);
      const ch = {};
      if ("plan_type" in b) {
        if (!billing.PLAN_TYPES.includes(b.plan_type)) throw new HttpError(400, "Unknown plan.");
        ch.plan_type = b.plan_type;
      }
      for (const k of ["monthly_fee_paise", "per_side_bw_paise", "per_side_color_paise", "commission_bp"]) {
        if (k in b) {
          const v = Number(b[k]);
          if (!Number.isFinite(v)) throw new HttpError(400, `${k} must be a whole number.`);
          ch[k] = Math.max(0, Math.min(Math.trunc(v), 10_000_000));
        }
      }
      if ("override" in b) {
        if (!["", "active", "suspended"].includes(b.override)) throw new HttpError(400, "Unknown override.");
        ch.override = b.override;
      }
      if ("notes" in b) ch.notes = str(b.notes, 2000);
      if ("channel" in b) {
        if (!["stable", "beta"].includes(b.channel)) throw new HttpError(400, "Unknown update group.");
        ch.channel = b.channel;
      }
      if ("trial_days_from_now" in b) {
        ch.trial_ends = now + Math.max(0, Math.min(int(b.trial_days_from_now), 365)) * billing.DAY;
        ch.plan_type = "trial";
      }
      const keys = Object.keys(ch);
      if (keys.length) {
        await db.run(`UPDATE shops SET ${keys.map((k, i) => `${k}=$${i + 1}`).join(", ")} WHERE shop_id=$${keys.length + 1}`,
          [...keys.map((k) => ch[k]), id]);
        await log("shop_changed", id, keys.map((k) => (k === "notes" ? "notes" : `${k}=${ch[k]}`)).join(", "));
      }
      return json({ ok: true });
    }
    if (M === "DELETE") {
      await requireAdmin(req, ctx, now, "owner");
      for (const t of ["shop_orders", "bills", "shops"]) await db.run(`DELETE FROM ${t} WHERE shop_id=$1`, [id]);
      await log("shop_removed", id);
      return json({ ok: true });
    }
  }

  if (M === "GET" && path === "/api/super/bills") {
    const status = new URL(req.url).searchParams.get("status") || "";
    let q = "SELECT b.*, s.name, s.phone FROM bills b JOIN shops s ON s.shop_id=b.shop_id";
    const params = [];
    if (["due", "paid", "waived"].includes(status)) { q += " WHERE b.status=$1"; params.push(status); }
    const rows = await db.all(q + " ORDER BY b.period DESC, b.shop_id", params);
    for (const b of rows) { b.details = JSON.parse(b.details || "{}"); b.invoice_path = await invoicePath(db, b.shop_id, b.period); }
    const cfg = await billing.settings(db);
    return json({ bills: rows, now, grace_days: Number(cfg.grace_days), upi_id: cfg.upi_id });
  }

  if (M === "GET" && (m = path.match(/^\/api\/super\/bills\/([^/]+)\/(\d{4}-\d{2})\/invoice$/))) {
    return invoicePage(db, decodeURIComponent(m[1]), m[2]);
  }

  if (M === "POST" && (m = path.match(/^\/api\/super\/bills\/([^/]+)\/([^/]+)$/))) {
    const [id, period] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
    const b = await body(req);
    if (b.action === "reminded") {        // WhatsApp / SMS reminder opened from the panel
      await log("bill_reminder", `${id}/${period}`, str(b.via, 20));
      return json({ ok: true });
    }
    await requireAdmin(req, ctx, now, "staff");
    let n;
    if (b.action === "paid") {
      n = await db.run("UPDATE bills SET status='paid', paid_at=$1, ref=$2 WHERE shop_id=$3 AND period=$4",
        [now, str(b.ref, 60), id, period]);
    } else if (b.action === "waive") {
      n = await db.run("UPDATE bills SET status='waived', paid_at=$1 WHERE shop_id=$2 AND period=$3", [now, id, period]);
    } else if (b.action === "reopen") {
      n = await db.run("UPDATE bills SET status='due', paid_at=NULL WHERE shop_id=$1 AND period=$2", [id, period]);
    } else if (b.action === "edit") {
      const amount = Math.trunc(Number(b.amount_paise));
      if (!Number.isFinite(amount) || amount < 0 || amount > 100_000_000) throw new HttpError(400, "Enter a valid amount.");
      if (!str(b.note, 300).trim()) throw new HttpError(400, "Write why the amount changed (it shows on the invoice).");
      n = await db.run("UPDATE bills SET original_amount_paise=COALESCE(original_amount_paise, amount_paise), " +
        "amount_paise=$1, note=$2 WHERE shop_id=$3 AND period=$4 AND status='due'", [amount, str(b.note, 300), id, period]);
      if (!n) throw new HttpError(400, "Only an unpaid bill can be changed. Reopen it first.");
    } else {
      throw new HttpError(400, "Unknown action.");
    }
    if (!n) throw new HttpError(404, "Bill not found.");
    await log(`bill_${b.action}`, `${id}/${period}`,
      b.action === "edit" ? `${rupees(b.amount_paise)} - ${str(b.note, 200)}` : str(b.ref, 60));
    return json({ ok: true });
  }

  if (path === "/api/super/settings") {
    if (M === "GET") return json(await billing.settings(db));
    if (M === "POST") {
      await requireAdmin(req, ctx, now, "owner");
      const b = await body(req);
      const changed = [];
      for (let [k, v] of Object.entries(b)) {
        if (!(k in billing.DEFAULTS)) continue;
        v = String(v ?? "").trim();
        if (/(_paise|_bp|_days)$/.test(k)) {
          const n = Number(v);
          if (!Number.isFinite(n)) throw new HttpError(400, `${k} must be a number.`);
          v = String(Math.max(0, Math.min(Math.trunc(n), 10_000_000)));
        }
        if (k === "default_plan_type" && !["monthly", "per_print", "free"].includes(v)) {
          throw new HttpError(400, "Unknown default plan.");
        }
        if (k === "upi_id" && v && !v.includes("@")) throw new HttpError(400, "UPI ID looks wrong (e.g. yourname@okaxis).");
        if (k === "update_url" && v && !/^https:\/\/[^\s]+$/i.test(v)) throw new HttpError(400, "Download link must start with https://");
        if (k === "update_sha256" && v && !/^[0-9a-fA-F]{64}$/.test(v)) throw new HttpError(400, "SHA-256 must be 64 letters/numbers.");
        if (k === "latest_version" && v && !/^\d+(\.\d+){1,3}$/.test(v)) throw new HttpError(400, "Version looks like 4.2.0");
        if (k === "auto_update") v = v === "1" || v === "true" ? "1" : "0";
        if (k === "releases_repo" && v && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)) throw new HttpError(400, "Repository looks like owner/name");
        if (k === "update_sha256") v = v.toLowerCase();
        await setSetting(db, k, v.slice(0, 500));
        changed.push(k);
      }
      if (changed.length) await log("settings_changed", "", changed.join(", "));
      return json(await billing.settings(db));
    }
  }

  return json({ detail: "Not Found" }, 404);
}

export { getSetting }; // re-export for tests
